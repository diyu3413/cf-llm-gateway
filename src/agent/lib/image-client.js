// The Agent consumes the gateway's normalized, single-image response, never a URL
// supplied by the upstream. Limit actual bytes as well as declared length.
import { normalizeBaseUrl } from './llm.js';
import { readTextBody } from './http.js';

const IMAGE_JSON_LIMIT = 8 * 1024 * 1024;
export const IMAGE_TIMEOUT_MS = 100_000;
const SOURCE_FILE_LIMIT = 4_000_000;
const SOURCE_UPLOAD_LIMIT = SOURCE_FILE_LIMIT + 128 * 1024;

export function agentImageEditForm(body, source) {
  const form = new FormData();
  form.set('prompt', body.prompt);
  form.set('model', body.model || 'auto');
  form.set('image', source, 'source');
  return form;
}

export async function requestGatewayImage(settings, body, signal, source) {
  let base;
  try {
    base = new URL(normalizeBaseUrl(settings.gatewayBaseUrl));
    if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.href.includes('?') || base.href.includes('#')) throw new Error();
  } catch { throw new Error('请先在 Agent「设置」中填写有效的网关地址。'); }
  if (!settings.gatewayKey?.trim()) throw new Error('请先在 Agent「设置」中填写网关密钥。');
  return fetch(base.href.replace(/\/+$/, '') + '/v1/images/' + (source ? 'edits' : 'generations'), {
    method: 'POST', redirect: 'manual', signal,
    headers: { Authorization: 'Bearer ' + settings.gatewayKey, Accept: 'application/json', ...(source ? {} : { 'Content-Type': 'application/json' }) },
    body: source ? agentImageEditForm(body, source) : JSON.stringify(body),
  });
}

function uploadError(message, status = 400) { return Object.assign(new Error(message), { status }); }

// Bound the actual bytes before invoking formData(); the upload is never written to R2.
export async function readAgentImageUpload(request) {
  const type = request.headers.get('Content-Type') || '';
  const encoding = request.headers.get('Content-Encoding');
  const tooLarge = () => uploadError('原图最多 4,000,000 字节。', 413);
  if (Number(request.headers.get('Content-Length')) > SOURCE_UPLOAD_LIMIT || (encoding && encoding.toLowerCase() !== 'identity')) {
    request.body?.cancel().catch(() => {});
    throw encoding && encoding.toLowerCase() !== 'identity' ? uploadError('图片上传不接受压缩请求。') : tooLarge();
  }
  const reader = request.body?.getReader();
  if (!reader) throw uploadError('没有收到原图。');
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(uploadError('上传超时，请重新提交。'));
      reader.cancel().catch(() => {});
    }, 30_000);
  });
  let bytes = new Uint8Array(16 * 1024);
  let size = 0;
  const read = async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      const end = size + value.byteLength;
      if (end > SOURCE_UPLOAD_LIMIT) { reader.cancel().catch(() => {}); throw tooLarge(); }
      if (end > bytes.length) {
        const buffer = new Uint8Array(Math.min(SOURCE_UPLOAD_LIMIT, Math.max(end, bytes.length * 2)));
        buffer.set(bytes.subarray(0, size)); bytes = buffer;
      }
      bytes.set(value, size); size = end;
    }
  };
  try { await Promise.race([read(), deadline]); }
  finally { clearTimeout(timer); reader.releaseLock(); }
  let form;
  try { form = await new Response(bytes.subarray(0, size), { headers: { 'Content-Type': type } }).formData(); }
  catch { throw uploadError('图片上传格式不正确。'); }
  const body = Object.create(null);
  let source;
  for (const [field, value] of form) {
    if (field === 'image' && source === undefined && value instanceof Blob) source = value;
    else if (['id', 'model', 'prompt'].includes(field) && !Object.hasOwn(body, field) && typeof value === 'string') body[field] = value;
    else throw uploadError('图片编辑仅接受一张原图，上传字段不能重复。');
  }
  if (!source?.size) throw uploadError('请上传一张 PNG、JPEG 或 WebP 原图。');
  if (source.size > SOURCE_FILE_LIMIT) throw tooLarge();
  const head = new Uint8Array(await source.slice(0, 12).arrayBuffer());
  const starts = (signature, offset = 0) => signature.every((byte, i) => head[offset + i] === byte);
  const mime = starts([137, 80, 78, 71, 13, 10, 26, 10]) ? 'image/png'
    : starts([255, 216, 255]) ? 'image/jpeg'
    : starts([82, 73, 70, 70]) && starts([87, 69, 66, 80], 8) ? 'image/webp' : '';
  if (!mime || (source.type && source.type !== mime && source.type !== 'application/octet-stream')) throw uploadError('原图必须是有效的 PNG、JPEG 或 WebP。');
  return { body, source: source.slice(0, source.size, mime) };
}

export async function readGatewayImage(response, editing = false) {
  if (!response.ok) {
    response.body?.cancel().catch(() => {});
    const status = response.status;
    const action = editing ? '修图' : '生图';
    const hint = status === 401 || status === 403 ? '请检查网关密钥和模型权限。'
      : editing && [400, 404, 413, 415].includes(status) ? '请确认网关支持图片编辑、原图每边不超过 4096 像素，并填写支持编辑的模型别名或在网关选好全局生图模型。'
      : status === 400 || status === 404 ? '请检查网关版本和生图模型别名。'
      : status === 503 ? '请检查网关的生图模型选择和提供商状态。'
      : '如果上游已受理，可能已经计费。';
    throw new Error('网关' + action + '失败（HTTP ' + status + '）。' + hint + ' 未自动重试。');
  }
  let bytes, width, height;
  try {
    const result = JSON.parse(await readTextBody(response, IMAGE_JSON_LIMIT));
    if (!Array.isArray(result.data) || result.data.length !== 1) throw new Error();
    const b64 = result.data[0]?.b64_json;
    // atob validates the whole payload; check PNG magic and IHDR before serving it inline.
    if (typeof b64 !== 'string' || b64.length % 4 !== 0) throw new Error();
    const binary = atob(b64);
    if (!binary.startsWith('\x89PNG\r\n\x1a\n\0\0\0\rIHDR') || binary.length < 33) throw new Error();
    bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const view = new DataView(bytes.buffer);
    width = view.getUint32(16); height = view.getUint32(20);
    if (!width || !height || width > 4096 || height > 4096) throw new Error();
  } catch { throw new Error('网关没有返回受支持的单张 PNG，或响应超过大小限制。未自动重试。'); }
  const rawModel = (response.headers.get('X-Gateway-Model') || '').slice(0, 2048);
  let model = rawModel;
  try { if (/%[89A-Fa-f][0-9A-Fa-f]/.test(rawModel)) model = decodeURIComponent(rawModel); } catch { /* preserve header */ }
  return { bytes, width, height, model: model.slice(0, 256) };
}
