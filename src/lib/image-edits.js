// Validate and bound multipart before using the runtime's form-data parser. The
// parser handles dispositions and File parsing; the preflight limits allocations
// from untrusted part counts/headers, not just the size of file contents.
import { GatewayRequestBodyError } from './http.js';
import { IMAGE_PARAMETERS } from './image-generation.js';
import { readBoundedMultipart } from './multipart.js';

const EDIT_UPLOAD_DEADLINE_MS = 30_000;
const EDIT_FILE_LIMIT = 4_000_000;
const EDIT_MAX_SIDE = 4096;
const EDIT_MAX_PARTS = IMAGE_PARAMETERS.size + 2;
const EDIT_JPEG_HEADER_LIMIT = 256 * 1024;
const editUploadError = (status, code, message) => new GatewayRequestBodyError(status, code, message);
const editBadMultipart = () => editUploadError(400, 'invalid_image_edit_multipart', '图片编辑请求的 multipart 边界、分段或头部无效。');
const editBodyTooLarge = () => editUploadError(413, 'body_too_large', '图片编辑的整个 multipart 请求超过大小限制。');
const editBadFile = (message) => editUploadError(400, 'invalid_image_edit_file', message);

const editUploadErrors = {
  invalid: editBadMultipart,
  large: editBodyTooLarge,
  media: () => editUploadError(415, 'unsupported_image_edit_media_type', '图片编辑只接受未压缩的 multipart/form-data 文件上传。'),
  cancelled: () => editUploadError(408, 'image_edit_upload_cancelled', '客户端已取消上传，尚未提交图片编辑。'),
  timeout: () => editUploadError(408, 'image_edit_upload_timeout', '图片上传超时，尚未提交图片编辑。'),
  parts: () => editUploadError(400, 'too_many_image_edit_parts', '图片编辑上传包含过多分段。'),
};

const EDIT_PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const EDIT_JPEG_SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
function imageEditPng(bytes, view) {
  if (bytes.length < 33 || !EDIT_PNG_SIGNATURE.every((value, i) => bytes[i] === value) || view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return null;
  return { mime: 'image/png', ext: 'png', width: view.getUint32(16), height: view.getUint32(20), alpha: bytes[25] === 4 || bytes[25] === 6 };
}

function imageEditJpeg(bytes, view) {
  if (bytes[0] !== 255 || bytes[1] !== 216) return null;
  let i = 2;
  while (i + 3 < bytes.length && bytes[i] === 255) {
    while (bytes[i] === 255) i++;
    const marker = bytes[i++];
    if (marker === 0xda || marker === 0xd9 || i + 2 > bytes.length) return null;
    const length = view.getUint16(i);
    if (length < 2 || i + length > bytes.length) return null;
    if (EDIT_JPEG_SOF.has(marker) && length >= 8) return { mime: 'image/jpeg', ext: 'jpg', width: view.getUint16(i + 5), height: view.getUint16(i + 3) };
    i += length;
  }
  return null;
}

function imageEditWebp(bytes, view) {
  if (bytes.length < 25 || view.getUint32(0) !== 0x52494646 || view.getUint32(8) !== 0x57454250) return null;
  const type = view.getUint32(12), length = view.getUint32(16, true), size = (width, height) => ({ mime: 'image/webp', ext: 'webp', width, height });
  if (length >= 10 && bytes.length >= 30) {
    if (type === 0x56503858) { // VP8X
      const le24 = (i) => bytes[i] + (bytes[i + 1] << 8) + (bytes[i + 2] << 16);
      return size(le24(24) + 1, le24(27) + 1);
    }
    if (type === 0x56503820 && bytes[23] === 0x9d && bytes[24] === 1 && bytes[25] === 0x2a) { // VP8
      return size(view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff);
    }
  }
  if (type === 0x5650384c && length >= 5 && bytes[20] === 0x2f) { // VP8L
    const bits = view.getUint32(21, true);
    return size((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  }
  return null;
}

async function inspectImageEditFile(field, file) {
  const mask = field === 'mask';
  if (!(file instanceof Blob) || !file.size) throw editBadFile(mask ? 'mask 必须是非空 PNG 文件。' : 'image 必须是非空 PNG、JPEG 或 WebP 文件。');
  if (file.size > EDIT_FILE_LIMIT || (mask && file.size === EDIT_FILE_LIMIT)) {
    throw editUploadError(413, 'image_edit_file_too_large', mask ? '蒙版必须小于 4,000,000 字节。' : '原图最多 4,000,000 字节。');
  }
  const head = new Uint8Array(await file.slice(0, 33).arrayBuffer());
  const view = new DataView(head.buffer);
  let info = imageEditPng(head, view);
  if (!info && !mask) {
    if (head[0] === 255 && head[1] === 216) {
      const jpeg = new Uint8Array(await file.slice(0, EDIT_JPEG_HEADER_LIMIT).arrayBuffer());
      info = imageEditJpeg(jpeg, new DataView(jpeg.buffer));
    } else info = imageEditWebp(head, view);
  }
  if (!info || !info.width || !info.height || info.width > EDIT_MAX_SIDE || info.height > EDIT_MAX_SIDE ||
    (file.type && file.type !== 'application/octet-stream' && file.type !== info.mime) || (mask && !info.alpha)) {
    throw editBadFile(mask ? '蒙版必须是带 Alpha 通道的 PNG，且文件类型和尺寸必须有效。' : '仅接受有效文件头、MIME 匹配且宽高各不超过 4096 像素的 PNG、JPEG 或 WebP。');
  }
  return { ...info, field, name: field + '.' + info.ext, blob: file.slice(0, file.size, info.mime) };
}

export async function readImageEditForm(request, limitBytes, { timeoutMs = EDIT_UPLOAD_DEADLINE_MS } = {}) {
  const form = await readBoundedMultipart(request, { limitBytes, timeoutMs, maxParts: EDIT_MAX_PARTS, errors: editUploadErrors });
  const body = Object.create(null);
  let source, mask;
  for (const [inputField, value] of form) {
    const field = inputField === 'image[]' ? 'image' : inputField;
    if (field === 'image') {
      if (source !== undefined) throw editBadFile('只能上传一张原图，image 与 image[] 不能同时使用。');
      source = value;
    } else if (field === 'mask') {
      if (mask !== undefined) throw editBadFile('最多上传一张蒙版。');
      mask = value;
    } else {
      if (!IMAGE_PARAMETERS.has(field) || typeof value !== 'string' || Object.hasOwn(body, field)) {
        throw editUploadError(400, 'unsupported_image_edit_request', '图片编辑的字段不受支持、类型错误或重复。');
      }
      body[field] = field === 'n' && value === '1' ? 1 : field === 'stream' && value === 'false' ? false : value;
    }
  }
  const image = await inspectImageEditFile('image', source);
  if (mask === undefined) return { body, imageUploads: [image] };
  const checkedMask = await inspectImageEditFile('mask', mask);
  if (image.width !== checkedMask.width || image.height !== checkedMask.height) throw editBadFile('蒙版宽高必须与原图一致。');
  return { body, imageUploads: [image, checkedMask] };
}
