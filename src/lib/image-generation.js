// Synchronous GPT Image-style HTTP generation and edits only. One selected model, one POST: after
// dispatch we cannot know whether a failed request already generated an image.
import { apiError, jsonResponse, publicErrorResponse } from './http.js';
import { resolveMediaModel, mediaProviderUrl, singleMediaPost } from './media-http.js';
import { normalizeProviderProtocol } from './responses-bridge.js';
import { gatewayHeaders } from './proxy.js';
import { recordUsage } from './usage.js';

const IMAGE_RESPONSE_LIMIT = 8 * 1024 * 1024;
const IMAGE_DEADLINE_MS = 90_000;
export const IMAGE_PARAMETERS = new Set(['model', 'prompt', 'n', 'size', 'quality', 'output_format', 'response_format', 'stream']);
const IMAGE_SIZES = new Set(['auto', '1024x1024', '1536x1024', '1024x1536']);
const IMAGE_QUALITY = new Set(['auto', 'low', 'medium', 'high']);

function imageParametersError(body) {
  if (Object.keys(body).some((key) => !IMAGE_PARAMETERS.has(key))) return '首版仅支持 model、prompt、n、size、quality、output_format、response_format、stream。';
  if (typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > 16000) return 'prompt 必须是非空字符串，且最多 16000 字符。';
  if (body.model !== undefined && (typeof body.model !== 'string' || body.model.length > 256 || !body.model.trim())) return 'model 必须是非空字符串，且最多 256 字符；也可省略。';
  if (body.n !== undefined && body.n !== 1) return '首版每次只生成一张图片（n=1）。';
  if (body.size !== undefined && !IMAGE_SIZES.has(body.size)) return 'size 仅支持 auto、1024x1024、1536x1024、1024x1536。';
  if (body.quality !== undefined && !IMAGE_QUALITY.has(body.quality)) return 'quality 仅支持 auto、low、medium、high。';
  if (body.output_format !== undefined && body.output_format !== 'png') return '首版仅支持 PNG（output_format=png）。';
  if (body.response_format !== undefined && body.response_format !== 'b64_json') return '首版仅支持 Base64（response_format=b64_json）。';
  if (body.stream !== undefined && body.stream !== false) return '首版仅支持同步生成（stream=false）。';
  return '';
}

function selectImageModel(config, env, requested, path, allowGlobal) {
  const target = requested?.trim().toLowerCase();
  const providers = new Map(config.providers.map((provider) => [provider.id, provider]));
  const available = (model) => {
    if (model.enabled === false) return null;
    const provider = providers.get(model.providerId);
    const url = mediaProviderUrl(provider, env, path);
    return url ? { model, provider, url } : null;
  };
  const selection = resolveMediaModel(config, requested, 'image', allowGlobal);
  if (selection.delegated) {
    if (!selection.invalidGlobal) {
      const selected = available(selection.model);
      if (selected) return selected;
    }
    return { error: apiError(503, '全局生图模型不可用，请在设置中重新选择；未改用其他模型。', 'server_error', 'image_model_unavailable') };
  }
  if (!target || target === 'auto') {
    for (const model of config.models) {
      if (model.kind !== 'image') continue;
      const selected = available(model);
      if (selected) return selected;
    }
    return { error: apiError(503, '没有启用且兼容的 HTTP 图片生成模型。', 'server_error', 'no_image_models_configured') };
  }
  // Preserve configured-name precedence, including disabled and non-image hits;
  // never silently substitute a different model for an explicit request.
  const { model, ambiguous } = selection;
  if (ambiguous) return { error: apiError(400, '模型名不唯一，请使用网关模型别名。', 'invalid_request_error', 'ambiguous_image_model') };
  if (model) {
    if (model.kind !== 'image') return { error: apiError(400, '此接口需要 kind=image 的模型。', 'invalid_request_error', 'incompatible_image_model') };
    return available(model) || { error: apiError(503, '指定的图片模型已停用，或其提供商不支持当前图片接口接入格式。', 'server_error', 'image_model_unavailable') };
  }
  return { error: apiError(404, '未配置指定的图片模型。', 'invalid_request_error', 'image_model_not_found') };
}

const imageTokenCount = (value) => Number.isSafeInteger(value) && value >= 0;
function imageUsage(raw) {
  if (!imageTokenCount(raw?.input_tokens) || !imageTokenCount(raw?.output_tokens)) return undefined;
  const total = raw.input_tokens + raw.output_tokens;
  if (!imageTokenCount(total)) return undefined;
  const usage = { input_tokens: raw.input_tokens, output_tokens: raw.output_tokens };
  if (imageTokenCount(raw.total_tokens)) usage.total_tokens = raw.total_tokens;
  for (const key of ['input_tokens_details', 'output_tokens_details']) {
    const detail = {};
    for (const field of ['image_tokens', 'text_tokens']) {
      if (imageTokenCount(raw[key]?.[field])) detail[field] = raw[key][field];
    }
    if (Object.keys(detail).length) usage[key] = detail;
  }
  return usage;
}

function imageResponsePayload(raw) {
  const b64 = Array.isArray(raw?.data) && raw.data.length === 1 ? raw.data[0]?.b64_json : undefined;
  // Strict Base64 alphabet/padding shape and PNG magic; do not decode/retain a second full image.
  if (!imageTokenCount(raw?.created) || typeof b64 !== 'string' || b64.length < 12 || b64.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || !atob(b64.slice(0, 12)).startsWith('\x89PNG\r\n\x1a\n')) return null;
  const usage = imageUsage(raw.usage);
  return { created: raw.created, data: [{ b64_json: b64 }], ...(usage ? { usage } : {}) };
}

async function imageUploadDataUrl({ blob, mime }) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 16384) binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
  return 'data:' + mime + ';base64,' + btoa(binary);
}

async function imageResponsesBody(model, payload, uploads) {
  const tool = { type: 'image_generation', output_format: 'png' };
  if (typeof model.imageToolModel === 'string' && model.imageToolModel.trim()) tool.model = model.imageToolModel.trim();
  for (const key of ['quality', 'size']) if (payload[key] !== undefined) tool[key] = payload[key];
  let input = payload.prompt;
  if (uploads) {
    const [image, mask] = uploads;
    tool.action = 'edit';
    input = [{ role: 'user', content: [
      { type: 'input_text', text: payload.prompt },
      { type: 'input_image', detail: 'auto', image_url: await imageUploadDataUrl(image) },
    ] }];
    if (mask) tool.input_image_mask = { image_url: await imageUploadDataUrl(mask) };
  }
  return JSON.stringify({ model: payload.model, input, stream: false, store: false, tools: [tool], tool_choice: { type: 'image_generation' } });
}

function imageResponsesResult(raw) {
  if (raw?.error || raw?.incomplete_details || (raw?.status != null && raw.status !== 'completed') || !Array.isArray(raw?.output)) return null;
  const pictures = raw.output.filter((item) => item?.type === 'image_generation_call');
  if (pictures.length !== 1) return null;
  const [picture] = pictures;
  if (picture.error || (picture.status != null && picture.status !== 'completed') || (picture.output_format != null && picture.output_format !== 'png')) return null;
  return imageResponsePayload({ created: raw.created_at, data: [{ b64_json: picture.result }], usage: raw.usage });
}

export async function handleImageRequest({ body, imageUploads, config, env, ctx, signal, traffic, path, requestId, auth, timeoutMs = IMAGE_DEADLINE_MS }) {
  const validation = imageParametersError(body);
  if (validation) return apiError(400, validation, 'invalid_request_error', 'unsupported_image_request');
  const useGlobalEditModel = Boolean(imageUploads && body.model?.trim().toLowerCase() === 'auto');
  if (imageUploads && (!body.model || (useGlobalEditModel && !config.settings?.imageModelId))) {
    return apiError(400, '图片编辑需要指定支持编辑的模型，或配置全局生图模型后传 model=auto。', 'invalid_request_error', 'image_edit_model_required');
  }
  // For edits only an explicit auto may send the reference image to the global provider.
  // Omission and named chat models must never use the generation route's fallback rules.
  const selected = selectImageModel(config, env, body.model, path, !imageUploads || useGlobalEditModel);
  if (selected.error) return selected.error;
  const { model, provider, url } = selected;
  const responses = normalizeProviderProtocol(provider.protocol) === 'responses';
  if (signal?.aborted) return apiError(408, '客户端已取消，尚未向上游提交。', 'invalid_request_error', 'image_request_cancelled');

  const headers = gatewayHeaders({ res: new Response(), model, provider, attempts: [] }, requestId);
  headers.set('Cache-Control', 'no-store');
  headers.append('Access-Control-Expose-Headers', 'X-Gateway-Model, X-Gateway-Request-Id');
  const fail = (status, code, message) => publicErrorResponse('openai', status, message,
    status === 429 ? 'rate_limit_error' : 'server_error', code, { headers });
  const uncertain = '上游可能已受理，网关未自动重试。请确认后再提交。';
  const payload = { model: model.model, prompt: body.prompt, n: 1, output_format: 'png' };
  for (const key of ['size', 'quality']) if (body[key] !== undefined) payload[key] = body[key];
  let requestBody;
  if (responses) {
    requestBody = await imageResponsesBody(model, payload, imageUploads);
  } else if (imageUploads) {
    // Re-encode using gateway-controlled filenames, MIME types and boundary.
    requestBody = new FormData();
    for (const [key, value] of Object.entries(payload)) requestBody.set(key, String(value));
    for (const { field, blob, name } of imageUploads) requestBody.set(field, blob, name);
  } else requestBody = JSON.stringify(payload);
  const result = await singleMediaPost({ url, provider, body: requestBody, signal, traffic, timeoutMs, limitBytes: IMAGE_RESPONSE_LIMIT });
  if (result.kind === 'not_sent') return apiError(408, '客户端已取消，尚未向上游提交。', 'invalid_request_error', 'image_request_cancelled');
  const output = result.kind === 'ok' ? (responses ? imageResponsesResult(result.data) : imageResponsePayload(result.data)) : null;
  recordUsage({ keyId: auth.id, name: auth.name, endpoint: imageUploads ? 'images/edits' : 'images/generations', model: model.alias,
    prompt: output?.usage?.input_tokens, completion: output?.usage?.output_tokens }, env, ctx, config.settings);
  if (output) return jsonResponse(output, { headers });
  if (result.status === 429) return fail(429, 'image_upstream_rate_limited', '上游图片服务返回限流，网关未重试。');
  if (responses && result.status === 400) return fail(502, 'image_upstream_error', 'Responses 上游拒绝了生图请求，请检查上游模型 ID 和 image_generation 工具配置。' + uncertain);
  if (result.kind === 'http') return fail(502, 'image_upstream_error', '上游图片服务返回错误。' + uncertain);
  if (result.kind === 'timeout') return fail(504, 'image_upstream_timeout', '上游图片处理超时。' + uncertain);
  if (result.kind === 'failed') return fail(502, 'image_upstream_failed', uncertain);
  return fail(502, 'image_upstream_invalid_response', '上游未返回受支持的单张 PNG Base64 图片，或响应超过限制。' + uncertain);
}
