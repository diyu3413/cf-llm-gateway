// Only inline media in user messages. Never fetch a user URL or turn it into
// Gemini fileData: that would change the upstream/network trust boundary.
const GEMINI_IMAGE_LIMITS = Object.freeze({ count: 8, bytes: 4 * 1024 * 1024, totalBytes: 12 * 1024 * 1024 });
const GEMINI_IMAGE_DATA_HEADER = /^data:(image\/(?:png|jpeg|webp));base64,/i;
const GEMINI_IMAGE_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function geminiImageMagic(mimeType, data) {
  // Inspect at most 12 decoded bytes; do not decode or re-encode the image.
  const prefix = atob(data.slice(0, 16));
  if (mimeType === 'image/png') return prefix.startsWith('\x89PNG\r\n\x1a\n');
  if (mimeType === 'image/jpeg') return prefix.startsWith('\xff\xd8\xff');
  return prefix.startsWith('RIFF') && prefix.slice(8, 12) === 'WEBP';
}

export function geminiImageMapper(unsupported) {
  let count = 0, total = 0;
  return (part, role) => {
    if (role !== 'user') unsupported('图片位置（仅接受普通用户消息中的图片）');
    const image = part.image_url;
    if (!image || typeof image !== 'object' || Array.isArray(image) || Object.keys(image).some(key => !['url', 'detail'].includes(key)) ||
      typeof image.url !== 'string') unsupported('图片输入格式');
    if (image.detail != null && image.detail !== 'auto') unsupported('图片 detail（仅支持 auto 或省略）');
    if (++count > GEMINI_IMAGE_LIMITS.count) unsupported('图片数量（最多 8 张）');
    const header = GEMINI_IMAGE_DATA_HEADER.exec(image.url);
    if (!header) unsupported('图片地址或格式（仅支持 PNG/JPEG/WebP 的 base64 data URI，不支持 URL 或文件 ID）');
    const length = image.url.length - header[0].length;
    if (length > Math.ceil(GEMINI_IMAGE_LIMITS.bytes / 3) * 4) unsupported('图片大小（单张最多 4 MiB）');
    const data = image.url.slice(header[0].length);
    if (!length || length % 4 !== 0 || !GEMINI_IMAGE_BASE64.test(data) ||
      (data.endsWith('=') && btoa(atob(data.slice(-4))) !== data.slice(-4))) unsupported('图片 base64 编码');
    const bytes = length / 4 * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
    if (bytes > GEMINI_IMAGE_LIMITS.bytes) unsupported('图片大小（单张最多 4 MiB）');
    total += bytes;
    if (total > GEMINI_IMAGE_LIMITS.totalBytes) unsupported('图片总大小（最多 12 MiB）');
    const mimeType = header[1].toLowerCase();
    if (!geminiImageMagic(mimeType, data)) unsupported('图片文件头（与声明的 MIME 类型不符）');
    return { inlineData: { mimeType, data } };
  };
}
