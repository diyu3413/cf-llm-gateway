// 对外的 OpenAI 兼容接口。
// 客户端把 base_url 指到 https://你的域名/v1 就能直接用。

import { jsonResponse, apiError, readPublicJsonObject } from '../lib/http.js';
import { verifyGatewayKey, checkKeyRate } from '../lib/auth.js';
import { loadConfig, loadKeys } from '../lib/config.js';
import { proxyOpenAI, buildModelList } from '../lib/proxy.js';
import { handleImageRequest } from '../lib/image-generation.js';
import { readImageEditForm } from '../lib/image-edits.js';
import { readTranscriptionForm, handleTranscription } from '../lib/audio-transcription.js';
import { randomToken } from '../lib/crypto.js';
import { recordUsage, maybeFlushUsage } from '../lib/usage.js';

export async function handleOpenAI(request, env, ctx, endpoint, pathname, traffic) {
  const config = await loadConfig(env);
  // 顺手看一眼要不要把内存里的用量批量落一次 KV（有间隔限制，不会每次都写）
  maybeFlushUsage(env, ctx, config.settings);

  // ---- 模型列表 ----
  if (endpoint.task === 'local') {
    if (!config.settings.allowAnonymousModels) {
      const auth = await verifyGatewayKey(request, env);
      if (!auth.ok) return unauthorized(auth.reason);
      if (config.settings.trackUsage !== false) {
        recordUsage({ keyId: auth.key.id, name: auth.key.name, endpoint: 'models' }, env, ctx, config.settings);
      }
    }
    const list = buildModelList(config, { includeOwner: config.settings.exposeProviderInList !== false });

    // 单个模型详情：GET /v1/models/{id}
    if (endpoint.id === 'model') {
      const id = decodeURIComponent(pathname.slice('/v1/models/'.length));
      const hit = list.data.find((m) => m.id === id);
      if (!hit) return apiError(404, '没有这个模型：' + id, 'invalid_request_error', 'model_not_found');
      return jsonResponse(hit);
    }
    // 让客户端缓存一分钟，少打几次 Worker。
    return jsonResponse(list, { headers: { 'Cache-Control': 'private, max-age=60' } });
  }

  // ---- 推理类接口 ----
  const keys = await loadKeys(env);
  if (!keys.length) {
    return apiError(
      403,
      '网关还没有创建任何 API 密钥，请先到 /admin 创建一个再调用。',
      'no_api_keys',
      'no_keys'
    );
  }
  const auth = await verifyGatewayKey(request, env);
  if (!auth.ok) return unauthorized(auth.reason);
  const rate = checkKeyRate(auth.key.id, config.settings.keyRpmLimit);
  if (!rate.ok) {
    return jsonResponse(
      { error: { message: '这把密钥触发了每分钟请求数上限，请稍后再试。', type: 'rate_limit_error', param: null, code: 'rate_limited' } },
      { status: 429, headers: { 'Retry-After': String(rate.retryAfter) } }
    );
  }

  if (endpoint.task === 'transcription') {
    const input = await readTranscriptionForm(request, endpoint.bodyLimitBytes);
    return handleTranscription({ input, config, env, ctx, signal: request.signal, traffic, path: endpoint.upstreamPath,
      requestId: 'gw_' + randomToken(16), auth: { id: auth.key.id, name: auth.key.name } });
  }
  if (endpoint.task === 'image') {
    const image = endpoint.id === 'image_edits' ? await readImageEditForm(request, endpoint.bodyLimitBytes)
      : { body: await readPublicJsonObject(request, endpoint) };
    return handleImageRequest({ ...image, config, env, ctx, signal: request.signal, traffic, path: endpoint.upstreamPath,
      requestId: 'gw_' + randomToken(16), auth: { id: auth.key.id, name: auth.key.name } });
  }
  const body = await readPublicJsonObject(request, endpoint);
  if (endpoint.id === 'responses') {
    if (body.background === true) return apiError(400, '当前网关不提供 Responses 后台任务轮询，请使用同步或流式请求。', 'invalid_request_error', 'unsupported_responses_request');
    if (body.stream != null && typeof body.stream !== 'boolean') return apiError(400, 'stream 必须是布尔值。', 'invalid_request_error', 'invalid_request_parameter');
    if (body.input != null && typeof body.input !== 'string' && !Array.isArray(body.input)) return apiError(400, 'input 必须是字符串或数组。', 'invalid_request_error', 'invalid_request_parameter');
    if (body.input == null && !body.previous_response_id && !body.conversation && !body.prompt) return apiError(400, 'Responses 请求缺少 input。', 'invalid_request_error', 'invalid_request_parameter');
    if (body.tools != null && !Array.isArray(body.tools)) return apiError(400, 'tools 必须是数组。', 'invalid_request_error', 'invalid_request_parameter');
  }
  if (endpoint.id === 'chat' && !Array.isArray(body.messages)) {
    return apiError(400, 'messages 字段缺失或不是数组。', 'invalid_request_error', 'invalid_request_parameter');
  }

  return proxyOpenAI({
    env,
    ctx,
    config,
    path: endpoint.upstreamPath,
    traffic,
    body,
    embedding: endpoint.task === 'embedding',
    allowVisionDelegation: endpoint.id === 'chat',
    signal: request.signal,
    requestId: 'gw_' + randomToken(16),
    auth: { id: auth.key.id, name: auth.key.name },
  });
}

function unauthorized(reason) {
  const message =
    reason === 'missing'
      ? '缺少 API 密钥。请在请求头里带上 Authorization: Bearer sk-gw-...'
      : reason === 'no_keys'
        ? '网关尚未创建 API 密钥。'
        : 'API 密钥无效或已被吊销。';
  return apiError(401, message, 'authentication_error', 'invalid_api_key');
}
