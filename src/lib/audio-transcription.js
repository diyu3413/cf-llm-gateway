// Synchronous OpenAI-compatible HTTP audio-to-text. Never enters a chat or
// native AI dispatch chain, and the uploaded binary is not stored by the gateway.
import { GatewayRequestBodyError, apiError, jsonResponse, publicErrorResponse } from './http.js';
import { readBoundedMultipart } from './multipart.js';
import { resolveMediaModel, mediaProviderUrl, singleMediaPost } from './media-http.js';
import { gatewayHeaders } from './proxy.js';
import { recordUsage } from './usage.js';

const TRANSCRIPTION_UPLOAD_TIMEOUT = 30_000;
const TRANSCRIPTION_UPSTREAM_TIMEOUT = 90_000;
const TRANSCRIPTION_FILE_LIMIT = 7 * 1024 * 1024;
const TRANSCRIPTION_RESPONSE_LIMIT = 1024 * 1024;
const TRANSCRIPTION_FIELDS = new Set(['file', 'model', 'language', 'prompt', 'response_format', 'stream']);
const transcriptionUploadError = (status, code, message) => new GatewayRequestBodyError(status, code, message);
const transcriptionUploadErrors = {
  invalid: () => transcriptionUploadError(400, 'invalid_transcription_multipart', '音频转写的 multipart 边界、分段或头部无效。'),
  large: () => transcriptionUploadError(413, 'body_too_large', '音频转写的整个上传请求超过 8 MiB。'),
  media: () => transcriptionUploadError(415, 'unsupported_transcription_media_type', '音频转写只接受未压缩的 multipart/form-data 文件上传。'),
  cancelled: () => transcriptionUploadError(408, 'transcription_upload_cancelled', '客户端已取消上传，尚未提交音频。'),
  timeout: () => transcriptionUploadError(408, 'transcription_upload_timeout', '音频上传超时，尚未提交。'),
  parts: () => transcriptionUploadError(400, 'too_many_transcription_parts', '音频转写上传包含过多分段。'),
};
const badTranscriptionParameter = (message) => transcriptionUploadError(400, 'unsupported_transcription_request', message);

// Verify a conventional RIFF/WAVE PCM header and bounded data chunk, not the
// decoded contents and not the provider's billable audio duration.
function isTranscriptionWav(head, fileSize) {
  const view = new DataView(head.buffer);
  if (head.length < 44 || view.getUint32(0) !== 0x52494646 || view.getUint32(8) !== 0x57415645 || view.getUint32(4, true) !== fileSize - 8) return false;
  let alignment = 0;
  for (let offset = 12; offset + 8 <= head.length;) {
    const tag = view.getUint32(offset), length = view.getUint32(offset + 4, true);
    const start = offset + 8, next = start + length + (length % 2);
    if (next > fileSize) return false;
    if (tag === 0x64617461) return alignment > 0 && length > 0 && length % alignment === 0;
    if (tag === 0x666d7420) {
      if (alignment || length < 16 || start + 16 > head.length || view.getUint16(start, true) !== 1) return false;
      const channels = view.getUint16(start + 2, true), hz = view.getUint32(start + 4, true), bits = view.getUint16(start + 14, true);
      const frameSize = channels * bits / 8;
      if (channels < 1 || channels > 8 || hz < 1 || hz > 192000 || ![8, 16, 24, 32].includes(bits) ||
          view.getUint16(start + 12, true) !== frameSize || view.getUint32(start + 8, true) !== hz * frameSize) return false;
      alignment = frameSize;
    }
    offset = next;
  }
  return false;
}

async function isTranscriptionMp3(file, head) {
  let offset = 0;
  if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) {
    if (head.length < 10 || ![2, 3, 4].includes(head[3]) || head[4] === 255 || head.subarray(6, 10).some((v) => v >= 128)) return false;
    offset = 10 + (head[6] << 21) + (head[7] << 14) + (head[8] << 7) + head[9];
    if (head[3] === 4 && (head[5] & 16)) offset += 10;
  }
  if (offset + 4 > file.size) return false;
  const frame = offset + 4 <= head.length ? head.subarray(offset, offset + 4) : new Uint8Array(await file.slice(offset, offset + 4).arrayBuffer());
  const version = (frame[1] >> 3) & 3, layer = (frame[1] >> 1) & 3;
  const rateIndex = frame[2] >> 4, frequencyIndex = (frame[2] >> 2) & 3;
  if (frame[0] !== 255 || (frame[1] & 0xe0) !== 0xe0 || version === 1 || layer !== 1 || rateIndex < 1 || rateIndex > 14 || frequencyIndex === 3) return false;
  const bitrate = (version === 3 ? [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
    : [8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160])[rateIndex - 1];
  const frequency = [44100, 48000, 32000][frequencyIndex] / (version === 3 ? 1 : version === 2 ? 2 : 4);
  const frameLength = Math.floor((version === 3 ? 144000 : 72000) * bitrate / frequency) + ((frame[2] >> 1) & 1);
  return offset + frameLength <= file.size;
}

async function transcriptionFile(file) {
  const invalid = () => transcriptionUploadError(400, 'invalid_transcription_file', 'file 必须是非空的 PCM WAV 或 MP3 文件，声明类型须与文件头一致。');
  if (!(file instanceof Blob) || !file.size) throw invalid();
  if (file.size > TRANSCRIPTION_FILE_LIMIT) throw transcriptionUploadError(413, 'transcription_file_too_large', '音频文件最多 7 MiB。');
  const head = new Uint8Array(await file.slice(0, 64 * 1024).arrayBuffer());
  const wav = isTranscriptionWav(head, file.size);
  const mp3 = !wav && await isTranscriptionMp3(file, head);
  const types = wav ? ['audio/wav', 'audio/wave', 'audio/x-wav', 'audio/vnd.wave'] : ['audio/mpeg', 'audio/mp3', 'audio/x-mp3'];
  if ((!wav && !mp3) || (file.type && file.type !== 'application/octet-stream' && !types.includes(file.type))) throw invalid();
  return { blob: file.slice(0, file.size, types[0]), name: wav ? 'audio.wav' : 'audio.mp3' };
}

export async function readTranscriptionForm(request, limitBytes, { timeoutMs = TRANSCRIPTION_UPLOAD_TIMEOUT } = {}) {
  const form = await readBoundedMultipart(request, { limitBytes, timeoutMs, maxParts: TRANSCRIPTION_FIELDS.size, errors: transcriptionUploadErrors });
  const fields = Object.create(null);
  for (const [key, value] of form) {
    if (!TRANSCRIPTION_FIELDS.has(key) || Object.hasOwn(fields, key) || (key !== 'file' && typeof value !== 'string')) {
      throw badTranscriptionParameter('音频转写包含重复、不支持或类型不正确的字段。');
    }
    fields[key] = value;
  }
  const model = fields.model?.trim();
  if (fields.model !== undefined && (!model || model.length > 256)) {
    throw transcriptionUploadError(400, 'transcription_model_required', 'model 必须是非空字符串，且最多 256 字符。');
  }
  if (fields.language !== undefined && !/^[A-Za-z]{2}$/.test(fields.language)) throw badTranscriptionParameter('language 必须是两字母语言码，例如 zh 或 en。');
  if (fields.prompt !== undefined && fields.prompt.length > 2000) throw badTranscriptionParameter('prompt 最多 2,000 字符。');
  if (fields.response_format !== undefined && fields.response_format !== 'json') throw badTranscriptionParameter('首版仅支持 response_format=json。');
  if (fields.stream !== undefined && fields.stream !== 'false') throw badTranscriptionParameter('首版仅支持同步转写。');
  return { model, language: fields.language?.toLowerCase(), prompt: fields.prompt, file: await transcriptionFile(fields.file) };
}

export async function handleTranscription({ input, config, env, ctx, signal, traffic, path, requestId, auth, timeoutMs = TRANSCRIPTION_UPSTREAM_TIMEOUT }) {
  const selected = resolveMediaModel(config, input.model, 'transcription');
  if (selected.invalidGlobal) return apiError(503, '全局 STT 模型不可用，请在设置中重新选择；未改用其他模型。', 'server_error', 'transcription_model_unavailable');
  if (!selected.delegated && (!input.model || input.model.trim().toLowerCase() === 'auto')) {
    return apiError(400, '请明确指定转写模型，或在设置中启用全局 STT 模型。', 'invalid_request_error', 'transcription_model_required');
  }
  if (selected.ambiguous) return apiError(400, '模型名不唯一，请使用网关模型别名。', 'invalid_request_error', 'ambiguous_transcription_model');
  const model = selected.model;
  if (!model) return apiError(404, '未配置指定的转写模型。', 'invalid_request_error', 'transcription_model_not_found');
  if (model.kind !== 'transcription') return apiError(400, '此端点只接受 kind=transcription 的模型。', 'invalid_request_error', 'incompatible_transcription_model');
  const provider = config.providers.find((item) => item.id === model.providerId);
  const url = model.enabled === false ? null : mediaProviderUrl(provider, env, path);
  if (!url) return apiError(503, '指定的转写模型已停用，或其提供商不支持当前 HTTP 转写接入格式。', 'server_error', 'transcription_model_unavailable');
  const form = new FormData();
  form.set('model', model.model);
  form.set('response_format', 'json');
  if (input.language !== undefined) form.set('language', input.language);
  if (input.prompt !== undefined) form.set('prompt', input.prompt);
  form.set('file', input.file.blob, input.file.name);
  const result = await singleMediaPost({ url, provider, body: form, signal, traffic, timeoutMs, limitBytes: TRANSCRIPTION_RESPONSE_LIMIT });
  if (result.kind === 'not_sent') return apiError(408, '客户端已取消，尚未向上游提交。', 'invalid_request_error', 'transcription_upload_cancelled');
  const headers = gatewayHeaders({ res: new Response(), model, provider, attempts: [] }, requestId);
  headers.set('Cache-Control', 'no-store');
  headers.append('Access-Control-Expose-Headers', 'X-Gateway-Model, X-Gateway-Request-Id');
  const valid = result.kind === 'ok' && typeof result.data?.text === 'string'; // silence can yield text: ""
  const reported = valid && result.data.usage?.type === 'duration' ? result.data.usage.seconds : undefined;
  const seconds = typeof reported === 'number' && Number.isFinite(reported) && reported >= 0 && reported <= 86_400 ? reported : undefined;
  recordUsage({ keyId: auth.id, name: auth.name, endpoint: 'audio/transcriptions', model: model.alias,
    ...(seconds !== undefined ? { audioMs: Math.round(seconds * 1000) } : {}) }, env, ctx, config.settings);
  if (valid) return jsonResponse({ text: result.data.text, ...(seconds !== undefined ? { usage: { type: 'duration', seconds } } : {}) }, { headers });
  const uncertain = '上游可能已受理，网关未自动重试。请确认后再提交。';
  const fail = (status, code, message) => publicErrorResponse('openai', status, message, status === 429 ? 'rate_limit_error' : 'server_error', code, { headers });
  if (result.status === 429) return fail(429, 'transcription_upstream_rate_limited', '上游转写服务返回限流，网关未重试。');
  if (result.kind === 'http') return fail(502, 'transcription_upstream_error', '上游转写服务返回错误。' + uncertain);
  if (result.kind === 'timeout') return fail(504, 'transcription_upstream_timeout', '上游转写超时。' + uncertain);
  if (result.kind === 'failed') return fail(502, 'transcription_upstream_failed', uncertain);
  return fail(502, 'transcription_upstream_invalid_response', '上游没有返回受支持的转写 JSON，或响应超过大小限制。' + uncertain);
}
