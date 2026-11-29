import { MEDIA_MODEL_SETTINGS, mediaSettingError, validImageToolModel } from '../lib/media-http.js';
// 后台接口。所有路径都在 /admin/api/ 下，除登录外一律要求会话 Cookie。

import { jsonResponse, apiError, preflight, readJsonBody, readBoundedResponse, clientIp } from '../lib/http.js';
import {
  getAdminPassword,
  createSession,
  isAdmin,
  sessionCookieHeader,
  clearCookieHeader,
  checkLoginRate,
  noteLoginFailure,
  clearLoginFailures,
  generateApiKey,
  hashApiKey,
  makeKeyRecord,
} from '../lib/auth.js';
import {
  loadConfig,
  saveConfig,
  loadKeys,
  saveKeys,
  hasKv,
  makeProviderId,
  makeModelId,
  redactProvider,
  DEFAULT_SETTINGS,
} from '../lib/config.js';
import { PROVIDER_PRESETS, findPreset, joinUrl } from '../lib/presets.js';
import { buildUpstreamHeaders, normalizeClientProfile } from '../lib/client-profiles.js';
import { referenceContexts } from '../lib/context-registry.js';
import { discoverModels } from '../lib/discovery.js';
import { guessModelMeta, modelCapability, normalizeCaps, validCapabilityPolicy } from '../lib/caps.js';
import { cooldownSnapshot, clearAllFailures, providerOf } from '../lib/chain.js';
import { gatewayTrafficTotals } from '../lib/gateway-traffic.js';
import { runtimeStats } from '../lib/proxy.js';
import { invokeWorkersAI } from '../lib/workers-ai.js';
import { geminiModelId, invokeGemini } from '../lib/gemini.js';
import { timingSafeEqual } from '../lib/crypto.js';
import { usageSnapshot, resetUsage, flushUsage, maybeFlushUsage, initializeUsageStorage, importUsageHistory, usageDbBinding, usageBackend } from '../lib/usage.js';
import { disguiseInfo } from '../lib/disguise.js';
import { normalizeProviderProtocol, chatToResponses, bridgeResponsesResponse } from '../lib/responses-bridge.js';
import { normalizeProvider, isWorkersAI, isGeminiNative, hasAIBinding, providerAvailabilityError, workersAIModelError } from '../lib/providers.js';
import { MAX_CONTEXT_WINDOW, validContextWindow, normalizeModelContext } from '../lib/context-window.js';

export async function handleAdminApi(request, env, ctx, url) {
  if (request.method === 'OPTIONS') return preflight();

  const action = url.pathname.replace(/^\/admin\/api\/?/, '');
  const secure = url.protocol === 'https:';

  const readActions = new Set(['session', 'state', 'usage', 'export']);
  if (readActions.has(action) ? !['GET', 'POST'].includes(request.method) : request.method !== 'POST') return apiError(405, '此管理操作需要 POST；读取仅接受 GET 或 POST。');

  // ---- 登录/登出 ----
  if (action === 'login') {
    const password = getAdminPassword(env);
    if (!password) {
      return apiError(
        500,
        '还没有设置管理员密码。请在 Worker/Pages 的环境变量里添加纯文本变量 admin_password。',
        'server_error',
        'no_admin_password'
      );
    }
    const ip = clientIp(request);
    const rate = checkLoginRate(ip);
    if (!rate.ok) return apiError(429, '尝试次数过多，请等 10 分钟再试。');
    let body = {};
    try {
      body = await readJsonBody(request);
    } catch {
      body = {};
    }
    if (!timingSafeEqual(String(body.password || ''), password)) {
      noteLoginFailure(ip);
      return apiError(401, '密码不对。', 'authentication_error');
    }
    clearLoginFailures(ip);
    const token = await createSession(env);
    return jsonResponse({ ok: true }, { headers: { 'Set-Cookie': sessionCookieHeader(token, secure) } });
  }

  if (action === 'logout') {
    return jsonResponse({ ok: true }, { headers: { 'Set-Cookie': clearCookieHeader(secure) } });
  }

  if (action === 'session') {
    return jsonResponse({ authed: await isAdmin(request, env), hasPassword: Boolean(getAdminPassword(env)) });
  }

  // ---- 以下全部要登录 ----
  if (!(await isAdmin(request, env))) {
    return apiError(401, '未登录或会话已过期。', 'authentication_error', 'not_authenticated');
  }

  let body;
  try { body = request.method === 'POST' ? await readJsonBody(request) : {}; }
  catch (err) { return apiError(err.status || 400, err.message, 'invalid_request_error', err.code || 'invalid_json'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return apiError(400, '请求体必须是 JSON 对象。');
  for (const field of ['settings', 'provider', 'model', 'config']) {
    if (field === 'model' && action !== 'models/save') continue;
    if (body[field] !== undefined && (!body[field] || typeof body[field] !== 'object' || Array.isArray(body[field]))) return apiError(400, field + ' 必须是对象。');
  }
  if (['settings/save', 'providers/save', 'models/save', 'import'].includes(action)) {
    const field = { 'settings/save': 'settings', 'providers/save': 'provider', 'models/save': 'model', import: 'config' }[action];
    if (!body[field]) return apiError(400, '缺少 ' + field + ' 对象。');
  }
  if (action.startsWith('providers/') && body.provider?.transport !== undefined && !['http', 'workers_ai'].includes(body.provider.transport)) return apiError(400, '连接方式必须为 http 或 workers_ai。');
  const config = await loadConfig(env, { fresh: action !== 'usage' });
  const expected = request.headers.get('If-Match') || body.expectedRevision;
  const revision = config.revision || String(config.updatedAt || 0);
  if (expected !== undefined && expected !== null && expected !== revision) return apiError(409, '配置已被其他页面更新，请刷新后检查并重新提交。', 'conflict_error', 'config_conflict');
  maybeFlushUsage(env, ctx, config.settings);

  switch (action) {
    case 'state':
      return stateResponse(env, config);

    case 'usage': {
      if (request.method !== 'GET') return apiError(405, '该接口只接受 GET。');
      const keys = await loadKeys(env);
      return jsonResponse({ ok: true, usage: await usageSnapshot(env, keys, config.settings), refreshedAt: Date.now() },
        { headers: { 'Cache-Control': 'no-store' } });
    }

    case 'usage/reset': {
      if (request.method !== 'POST') return apiError(405, '该接口只接受 POST。');
      const result = await resetUsage(env, config.settings);
      return result.ok ? jsonResponse(result) : apiError(503, result.error, 'storage_error', 'usage_reset_failed');
    }

    case 'usage/flush': {
      if (request.method !== 'POST') return apiError(405, '该接口只接受 POST。');
      const result = await flushUsage(env, { force: true, settings: config.settings });
      return result.error ? apiError(503, result.error, 'storage_error', 'usage_flush_failed') : jsonResponse(result);
    }

    case 'usage/import': {
      if (request.method !== 'POST') return apiError(405, '该接口只接受 POST。');
      try {
        return jsonResponse(await importUsageHistory(env, config.settings, {
          confirm: body.confirm === true, expectedDigest: String(body.expectedDigest || ''),
        }));
      } catch (err) { return apiError(409, err.message || String(err), 'storage_error', 'usage_import_failed'); }
    }

    case 'providers/save':
      return saveProvider(env, config, body);

    case 'providers/delete':
      return deleteProvider(env, config, body);

    case 'providers/discover':
      return discover(env, config, body);

    case 'providers/test':
      return testProvider(env, config, body);

    case 'models/context-reference': {
      const m = config.models.find(m => m.id === body.id);
      const provider = m && providerOf(config, m);
      if (!provider) return apiError(404, '模型或提供商不存在。');
      const result = await discoverModels(provider, { env, clientProfile: config.settings.upstreamClientProfile });
      const row = result.models?.find(row => row.id === m.model);
      // Don't replace a known upstream declaration with a lower-priority source during an outage.
      if ((!row || row.contextWindowSource !== 'upstream') && (m.contextReference?.source === 'upstream' || m.contextWindowSource === 'upstream')) {
        return jsonResponse({ reference: null, message: '本次未读取到上游窗口，保留原有配置。' });
      }
      const [entry] = await referenceContexts(provider, [row || { id: m.model }], { refresh: true });
      if (entry.contextReference?.stale && (m.contextReference || m.contextWindowSource !== 'default')) {
        return jsonResponse({ reference: null, message: '公共目录暂不可用，保留已保存的窗口和参考值。' });
      }
      return jsonResponse({ reference: entry.contextReference || null, message: entry.contextReference ? '' : '无可靠匹配或目录暂不可用，保留原有配置。' });
    }
    case 'models/add':
      return addModels(env, config, body);

    case 'models/save':
      return saveModel(env, config, body);

    case 'models/delete':
      return deleteModel(env, config, body);

    case 'models/reorder':
      return reorderModels(env, config, body);

    case 'models/default':
      return setDefaultModel(env, config, body);

    case 'models/test':
      return testModel(env, config, body);

    case 'settings/save':
      return saveSettings(env, config, body);

    case 'keys/create':
      return createKey(env, body);

    case 'keys/delete':
      return deleteKey(env, body);

    case 'keys/toggle':
      return toggleKey(env, body);

    case 'cooldown/clear':
      clearAllFailures();
      return jsonResponse({ ok: true });

    case 'export':
      return exportConfig(env, config);

    case 'import':
      return importConfig(env, body);

    default:
      return apiError(404, '未知的后台接口：' + action);
  }
}

// ---------- 状态 ----------

async function stateResponse(env, config) {
  const keys = await loadKeys(env, { fresh: true });
  const usage = await usageSnapshot(env, keys, config.settings);
  return jsonResponse({
    ok: true,
    kvBound: hasKv(env),
    aiBound: hasAIBinding(env),
    aiModelsAvailable: Boolean(env.AI && typeof env.AI.models === 'function'),
    usageD1Bound: Boolean(usageDbBinding(env).db),
    usageD1Binding: usageDbBinding(env).name,
    // 合并部署（Workers 版）绑定了 DO/D1/R2，管理台才会显示「Agent」入口；
    // Pages 纯网关产物没有这些绑定，恒为 false。注意 D1 绑定名是 DB（agent 侧惯用名）。
    agent: Boolean(env.SESSIONS && env.DB && env.WORKSPACE),
    presets: PROVIDER_PRESETS,
    config: {
      providers: config.providers.map(redactProvider),
      models: config.models,
      defaultModel: config.defaultModel,
      settings: config.settings,
      updatedAt: config.updatedAt,
      revision: config.revision || String(config.updatedAt || 0),
    },
    keys: keys.map((k) => ({
      id: k.id,
      name: k.name,
      prefix: k.prefix,
      tail: k.tail,
      createdAt: k.createdAt,
      enabled: k.enabled !== false,
    })),
    cooldown: cooldownSnapshot(),
    usage,
    disguise: disguiseInfo(env),
    stats: {
      startedAt: runtimeStats.startedAt,
      requests: runtimeStats.requests,
      success: runtimeStats.success,
      failed: runtimeStats.failed,
      byModel: runtimeStats.byModel,
      traffic: gatewayTrafficTotals,
    },
    defaults: DEFAULT_SETTINGS,
  });
}

// ---------- 提供商 ----------

function normalizeConfigProviders(config) {
  return {
    ...config,
    providers: Array.isArray(config.providers) ? config.providers.map((provider) => {
      const normalized = normalizeProvider({ ...provider, protocol: normalizeProviderProtocol(provider && provider.protocol), streamUsage: provider?.streamUsage !== false });
      if (isWorkersAI(normalized) || normalized.type !== 'workers-ai') return normalized;
      return { ...normalized, type: 'custom' };
    }) : [],
  };
}

function sanitizeProviderInput(input, existing) {
  const preset = findPreset(input.type);
  const transport = input.transport || (preset && preset.transport) || (existing && existing.transport) || 'http';
  const p = normalizeProvider({
    id: existing ? existing.id : makeProviderId(),
    name: String(input.name || (preset && preset.name) || '未命名提供商').slice(0, 60),
    type: String(transport === 'http' && input.type === 'workers-ai' ? 'custom' : input.type || 'custom'),
    transport,
    baseUrl: String(input.baseUrl || (preset && preset.baseUrl) || '').trim(),
    protocol: input.type === 'gemini-native' ? 'gemini-native' : normalizeProviderProtocol(input.protocol ?? existing?.protocol ?? preset?.protocol),
    streamUsage: Object.prototype.hasOwnProperty.call(input, 'streamUsage') ? input.streamUsage !== false : existing?.streamUsage !== false,
    authStyle: input.authStyle || (preset && preset.authStyle) || 'bearer',
    authHeaderName: String(input.authHeaderName || '').trim(),
    authHeaderPrefix: String(input.authHeaderPrefix || ''),
    enabled: input.enabled !== false,
    extraHeaders: input.extraHeaders && typeof input.extraHeaders === 'object' ? input.extraHeaders : {},
    apiKey: existing ? existing.apiKey : '',
    createdAt: existing ? existing.createdAt : Date.now(),
  });
  // 原生与兼容端点可能属于不同账户。换协议时不能复用之前保存的密钥。
  if (existing && isGeminiNative(existing) !== isGeminiNative(p)) p.apiKey = '';
  // 只有真正填了新 key 才覆盖；面板回传掩码时保持原值不动。
  if (!isWorkersAI(p) && typeof input.apiKey === 'string' && input.apiKey && !input.apiKey.includes('****')) {
    p.apiKey = input.apiKey.trim();
  }
  return normalizeProvider(p);
}

async function saveProvider(env, config, body) {
  const input = body.provider || {};
  if (input.transport !== undefined && !['http', 'workers_ai'].includes(input.transport)) return apiError(400, '连接方式必须为 http 或 workers_ai。');
  const existing = input.id ? config.providers.find((p) => p.id === input.id) : null;
  const provider = sanitizeProviderInput(input, existing);
  if (!isWorkersAI(provider) && !isGeminiNative(provider) && !input.baseUrl && !findPreset(input.type)) {
    return apiError(400, '请填写 Base URL。');
  }
  if (!isWorkersAI(provider) && !provider.baseUrl) return apiError(400, '请填写 Base URL。');
  if (!isWorkersAI(provider) && !provider.apiKey) return apiError(400, '请填写 API Key。');

  if (existing) {
    config.providers = config.providers.map((p) => (p.id === provider.id ? provider : p));
  } else {
    config.providers.push(provider);
  }
  await saveConfig(env, config);
  return jsonResponse({ ok: true, provider: redactProvider(provider), warning: isWorkersAI(provider) && !hasAIBinding(env)
    ? providerAvailabilityError({ ...provider, enabled: true }, env) : modelSelectionWarning(config) });
}

async function deleteProvider(env, config, body) {
  const id = body.id;
  config.providers = config.providers.filter((p) => p.id !== id);
  const removed = config.models.filter((m) => m.providerId === id).map((m) => m.id);
  config.models = config.models.filter((m) => m.providerId !== id);
  if (removed.includes(config.defaultModel)) config.defaultModel = firstDefaultChat(config);
  for (const key of ['visionModelId', ...MEDIA_MODEL_SETTINGS.map((item) => item.key)]) {
    if (removed.includes(config.settings[key])) config.settings[key] = '';
  }
  await saveConfig(env, config);
  return jsonResponse({ ok: true, removedModels: removed.length });
}

function resolveProviderForProbe(config, body) {
  if (body.id) {
    const existing = config.providers.find((p) => p.id === body.id);
    if (!existing) return null;
    // 草稿的连接方式、URL、鉴权和新 key 一起生效；native 由 normalizeProvider 清掉 HTTP 凭据。
    const draft = body.provider || {};
    return sanitizeProviderInput({ ...existing, ...draft, apiKey: draft.apiKey || '' }, existing);
  }
  return { ...sanitizeProviderInput(body.provider || {}, null), id: 'draft' };
}

async function discover(env, config, body) {
  const provider = resolveProviderForProbe(config, body);
  if (!provider) return apiError(404, '提供商不存在。');
  if (isWorkersAI(provider)) {
    const error = providerAvailabilityError(provider, env);
    if (error) return apiError(400, error, 'invalid_request_error', 'workers_ai_unavailable');
  } else {
    if (!provider.baseUrl) return apiError(400, '请先填写 Base URL。');
    if (!provider.apiKey) return apiError(400, '请先填写 API Key。');
  }
  const result = await discoverModels(provider, { env, timeoutMs: 20000, clientProfile: config.settings.upstreamClientProfile });
  if (!result.ok) return jsonResponse({ ...result, models: undefined }, { status: 200 });
  const known = new Set(config.models.filter((m) => m.providerId === provider.id).map((m) => isGeminiNative(provider) ? geminiModelId(m.model) : m.model));
  return jsonResponse({
    ...result,
    count: result.models.length,
    models: (body.includeContextReferences === true ? await referenceContexts(provider, result.models) : result.models).map((m) => ({ ...m, added: known.has(m.id) })),
  });
}

async function testProvider(env, config, body) {
  const provider = resolveProviderForProbe(config, body);
  if (!provider) return apiError(404, '提供商不存在。');
  const started = Date.now();
  if (isWorkersAI(provider)) {
    const error = providerAvailabilityError(provider, env);
    if (error) return apiError(400, error, 'invalid_request_error', 'workers_ai_unavailable');
    const requested = typeof body.model === 'string' ? body.model.trim() : '';
    const known = config.models.filter((m) => m.providerId === provider.id && m.enabled !== false);
    const selected = requested
      ? known.find((m) => m.model === requested || m.id === requested || m.alias === requested) || { model: requested, ...modelInputMeta(provider, requested, {}) }
      : known.find((m) => !m.kind || m.kind === 'chat');
    if (selected) {
      if (body.confirmInference !== true) return apiError(400, '原生推理测试会消耗账号用量，请明确确认。', 'invalid_request_error', 'inference_confirmation_required');
      return probeModel(env, config, provider, { ...selected, kind: selected.kind || 'chat' }, started);
    }
    const discovered = await discoverModels(provider, { env, timeoutMs: 15000, clientProfile: config.settings.upstreamClientProfile });
    return jsonResponse({
      ok: false,
      needsModel: true,
      ms: Date.now() - started,
      message: (discovered.ok ? '已读取 Workers AI 目录（' + discovered.models.length + ' 个兼容模型）。' : discovered.message + ' ') +
        '请先添加或明确指定要测试的模型；尚未执行推理。',
    });
  }
  if (normalizeProviderProtocol(provider.protocol) === 'responses') {
    // Chat 模式沿用 /models 连通测试；Responses 还必须实际验证协议桥接。
    const requested = typeof body.model === 'string' ? body.model.trim() : '';
    if (requested) {
      const named = config.models.filter((m) => m.providerId === provider.id &&
        [m.model, m.alias, m.id].some((name) => String(name || '').toLowerCase() === requested.toLowerCase()));
      const guessed = guessModelMeta(requested, provider.type).kind;
      if (named.some((m) => m.kind === 'image') || guessed === 'image') return imageProbeError();
      if (named.some((m) => m.kind === 'transcription') || guessed === 'transcription') return transcriptionProbeError();
    }
    const model = body.model || config.models.find((m) => m.providerId === provider.id && m.enabled !== false && (!m.kind || m.kind === 'chat'))?.model;
    let selected = model;
    if (!selected) {
      const discovered = await discoverModels(provider, { env, timeoutMs: 15000, clientProfile: config.settings.upstreamClientProfile });
      if (!discovered.ok) return jsonResponse({ ok: false, ms: Date.now() - started, message: discovered.message });
      selected = discovered.models.find((m) => m.kind === 'chat')?.id;
    }
    if (!selected) return jsonResponse({ ok: false, ms: Date.now() - started, message: '没有可用于 Responses 测试的聊天模型，请先添加模型或指定 model。' });
    return probeModel(env, config, provider, { model: selected, kind: 'chat' }, started);
  }
  const result = await discoverModels(provider, { env, timeoutMs: 15000, clientProfile: config.settings.upstreamClientProfile });
  return jsonResponse({
    ok: result.ok,
    ms: Date.now() - started,
    message: result.ok ? '连通，发现 ' + result.models.length + ' 个模型。' : result.message,
  });
}

// ---------- 模型链 ----------

function firstDefaultChat(config) {
  return config.models.find((m) => (!m.kind || m.kind === 'chat') && m.enabled !== false)?.id || '';
}

function uniqueAlias(config, wanted, selfId) {
  let alias = wanted;
  let n = 2;
  const taken = (a) => config.models.some((m) => m.id !== selfId && m.alias.toLowerCase() === a.toLowerCase());
  while (taken(alias)) {
    alias = wanted + '-' + n;
    n += 1;
  }
  return alias;
}

function workersAIAdminModelError(provider, model) {
  if (!isWorkersAI(provider)) return '';
  if (model.nativeToolsFormat && !['openai', 'legacy'].includes(model.nativeToolsFormat)) return '原生工具格式必须为 openai 或 legacy。';
  const error = workersAIModelError({ ...model, provider }, model.kind === 'embedding' ? 'embeddings' : 'chat/completions');
  if (error) return error;
  if (['vision', 'audio', 'video'].some((key) => modelCapability(model, key))) {
    return 'Workers AI 原生绑定首版仅支持文本聊天和 embeddings，模型能力不能标记为图片、音频或视频。';
  }
  return '';
}

function geminiAdminModelError(provider, model) {
  if (!isGeminiNative(provider)) return null;
  if (!geminiModelId(model.model) || (model.kind && model.kind !== 'chat')) {
    return apiError(400, 'Gemini 原生仅支持 chat 模型，ID 请填写短名或 models/短名。', 'invalid_request_error', 'unsupported_gemini_model');
  }
  return null;
}

function modelInputMeta(provider, upstream, item) {
  const guessed = guessModelMeta(upstream, provider.type);
  const kind = item.kind || (isGeminiNative(provider) ? 'chat' : guessed.kind);
  return { kind,
    caps: normalizeCaps(item.caps || (isWorkersAI(provider) || isGeminiNative(provider) ? { text: kind === 'chat' } : guessed.caps)),
    capabilityPolicy: item.capabilityPolicy,
    ...normalizeModelContext(item),
  };
}

function cleanContextReference(r, model) {
  if (!r || !['upstream', 'models.dev'].includes(r.source) || !validContextWindow(r.context) || !validContextWindow(r.value)) return undefined;
  if (r.source === 'upstream') return r.model === model ? { model, source: r.source, context: r.context, value: r.context, updatedAt: Number(r.updatedAt) || 0 } : undefined;
  if (typeof r.provider !== 'string' || typeof r.model !== 'string' || !['publisher','provider'].includes(r.match) ||
      !(model === r.model || model === r.provider + '/' + r.model)) return undefined;
  return { source: r.source, match: r.match, provider: r.provider, model: r.model, context: r.context, value: r.value,
    input: validContextWindow(r.input), output: validContextWindow(r.output), updatedAt: Number(r.updatedAt) || 0 };
}

function invalidContextWindow(input) {
  return input?.contextWindow !== undefined && validContextWindow(input.contextWindow) === null;
}

function contextWindowError() {
  return apiError(400, '上下文窗口必须是 1 至 ' + MAX_CONTEXT_WINDOW + ' 的整数 token 数。', 'invalid_request_error', 'invalid_context_window');
}

function invalidCapabilityPolicy(item) {
  return !validCapabilityPolicy(item.capabilityPolicy);
}

function capabilityPolicyError() {
  return apiError(400, '能力确认必须是已知能力到 supported、unsupported 或 catalog 的映射。', 'invalid_request_error', 'invalid_capability_policy');
}

function imageToolModelError() {
  return apiError(400, 'Responses 图片工具模型 ID 须为字符串（最多 256 字符，不允许控制字符），留空使用上游默认。', 'invalid_request_error', 'invalid_image_tool_model');
}

async function addModels(env, config, body) {
  const providerId = body.providerId;
  const provider = config.providers.find((p) => p.id === providerId);
  if (!provider) return apiError(404, '提供商不存在。');
  const items = Array.isArray(body.models) ? body.models : [];
  if (!items.length) return apiError(400, '没有选择任何模型。');
  if (items.some((item) => !item || typeof item !== 'object' || Array.isArray(item))) return apiError(400, '模型列表中的每项都必须是对象。');
  if (items.some(invalidContextWindow)) return contextWindowError();
  if (items.some(invalidCapabilityPolicy)) return capabilityPolicyError();
  if (items.some((item) => !validImageToolModel(item.imageToolModel))) return imageToolModelError();

  if (isWorkersAI(provider)) {
    for (const item of items) {
      const upstream = String(item.id || '').trim();
      if (!upstream) continue;
      const error = workersAIAdminModelError(provider, { model: upstream, ...modelInputMeta(provider, upstream, item), nativeToolsFormat: item.nativeToolsFormat });
      if (error) return apiError(400, error, 'invalid_request_error', 'unsupported_workers_ai_model');
    }
  }
  if (isGeminiNative(provider)) for (const item of items) {
    const error = geminiAdminModelError(provider, { model: item.id, kind: item.kind });
    if (error) return error;
  }
  let added = 0;
  for (const item of items) {
    const upstream = String(item.id || '').trim();
    if (!upstream) continue;
    if (config.models.some((m) => m.providerId === providerId && (isGeminiNative(provider) ? geminiModelId(m.model) === geminiModelId(upstream) : m.model === upstream))) continue;
    const meta = modelInputMeta(provider, upstream, item);
    const model = {
      id: makeModelId(),
      providerId,
      model: upstream,
      alias: uniqueAlias(config, String(item.alias || upstream).trim() || upstream, null),
      enabled: true,
      kind: meta.kind,
      ...(item.imageToolModel?.trim() ? { imageToolModel: item.imageToolModel.trim() } : {}),
      caps: meta.caps,
      ...(meta.capabilityPolicy ? { capabilityPolicy: meta.capabilityPolicy } : {}),
      contextWindow: meta.contextWindow, contextWindowSource: meta.contextWindowSource,
      contextReference: cleanContextReference(item.contextReference, upstream),
      ...(isWorkersAI(provider) ? { nativeToolsFormat: item.nativeToolsFormat || 'openai' } : {}),
      dropParams: [],
      paramOverrides: {},
      createdAt: Date.now(),
    };
    config.models.push(model);
    added += 1;
  }
  if (!config.defaultModel) config.defaultModel = firstDefaultChat(config);
  await saveConfig(env, config);
  return jsonResponse({ ok: true, added, models: config.models });
}

async function saveModel(env, config, body) {
  const input = body.model || {};
  const existing = config.models.find((m) => m.id === input.id);
  if (!existing) return apiError(404, '模型不存在。');
  const provider = providerOf(config, existing);
  if (invalidContextWindow(input)) return contextWindowError();
  if (invalidCapabilityPolicy(input)) return capabilityPolicyError();
  if (!validImageToolModel(input.imageToolModel)) return imageToolModelError();
  const upstream = String(input.model || existing.model).trim();
  const window = validContextWindow(input.contextWindow);
  const context = window === null
    ? normalizeModelContext(upstream !== existing.model && existing.contextWindowSource !== 'manual' ? null : existing)
    : normalizeModelContext({ contextWindow: window, contextWindowSource: input.contextWindowSource ??
      (window === existing.contextWindow ? existing.contextWindowSource : 'manual') });
  const next = {
    ...existing,
    alias: uniqueAlias(config, String(input.alias || existing.alias).trim() || existing.alias, existing.id),
    model: upstream,
    enabled: input.enabled !== false,
    kind: input.kind || existing.kind,
    ...(input.imageToolModel !== undefined ? { imageToolModel: input.imageToolModel.trim() || undefined } : {}),
    caps: normalizeCaps(input.caps || existing.caps),
    // Confirmations apply to this upstream model ID, not to a repointed alias.
    capabilityPolicy: upstream === existing.model ? input.capabilityPolicy ?? existing.capabilityPolicy : undefined,
    ...context,
    contextReference: cleanContextReference(input.contextReference, upstream) || (upstream === existing.model ? existing.contextReference : undefined),
    ...(isWorkersAI(provider) ? { nativeToolsFormat: input.nativeToolsFormat || existing.nativeToolsFormat || 'openai' } : {}),
    dropParams: Array.isArray(input.dropParams) ? input.dropParams.filter(Boolean).map(String) : existing.dropParams || [],
    paramOverrides:
      input.paramOverrides && typeof input.paramOverrides === 'object' ? input.paramOverrides : existing.paramOverrides || {},
  };
  const geminiError = geminiAdminModelError(provider, next);
  if (geminiError) return geminiError;
  const error = workersAIAdminModelError(provider, next);
  if (error) return apiError(400, error, 'invalid_request_error', 'unsupported_workers_ai_model');
  config.models = config.models.map((m) => (m.id === next.id ? next : m));
  if (['image', 'transcription'].includes(next.kind) && config.defaultModel === next.id) config.defaultModel = firstDefaultChat(config);
  await saveConfig(env, config);
  return jsonResponse({ ok: true, model: next, warning: modelSelectionWarning(config) });
}

async function deleteModel(env, config, body) {
  config.models = config.models.filter((m) => m.id !== body.id);
  for (const key of ['visionModelId', ...MEDIA_MODEL_SETTINGS.map((item) => item.key)]) {
    if (config.settings[key] === body.id) config.settings[key] = '';
  }
  if (config.defaultModel === body.id) config.defaultModel = firstDefaultChat(config);
  await saveConfig(env, config);
  return jsonResponse({ ok: true });
}

async function reorderModels(env, config, body) {
  const ids = Array.isArray(body.ids) ? body.ids : [];
  const map = new Map(config.models.map((m) => [m.id, m]));
  const next = [];
  for (const id of ids) {
    if (map.has(id)) {
      next.push(map.get(id));
      map.delete(id);
    }
  }
  for (const left of map.values()) next.push(left);
  config.models = next;
  await saveConfig(env, config);
  return jsonResponse({ ok: true, models: config.models });
}

async function setDefaultModel(env, config, body) {
  const model = body.id && config.models.find((m) => m.id === body.id);
  if (body.id && !model) return apiError(404, '模型不存在。');
  if (model?.kind === 'image') return apiError(400, '图片生成按图片模型顺序选取，不使用全局默认模型。', 'invalid_request_error', 'image_default_unsupported');
  if (model?.kind === 'transcription') return apiError(400, '音频转写必须显式选择模型，不使用全局默认模型。', 'invalid_request_error', 'transcription_default_unsupported');
  config.defaultModel = body.id || '';
  await saveConfig(env, config);
  return jsonResponse({ ok: true });
}

async function testModel(env, config, body) {
  const model = config.models.find((m) => m.id === body.id);
  if (!model) return apiError(404, '模型不存在。');
  if (model.kind === 'image') return imageProbeError();
  if (model.kind === 'transcription') return transcriptionProbeError();
  const provider = providerOf(config, model);
  if (!provider) return apiError(404, '模型所属的提供商已被删除。');

  if ((isWorkersAI(provider) || isGeminiNative(provider)) && body.confirmInference !== true) return apiError(400, '原生推理测试会消耗账号用量，请明确确认。', 'invalid_request_error', 'inference_confirmation_required');
  return probeModel(env, config, provider, model);
}

function imageProbeError() {
  return apiError(400, '后台不发起付费图片测试。请通过 POST /v1/images/generations 或 /v1/images/edits 主动验证。', 'invalid_request_error', 'image_probe_unsupported');
}

function transcriptionProbeError() {
  return apiError(400, '后台不发起音频转写测试。请通过 POST /v1/audio/transcriptions 显式上传文件验证。', 'invalid_request_error', 'transcription_probe_unsupported');
}

async function probeModel(env, config, provider, model, started = Date.now()) {
  if (model.kind === 'image') return imageProbeError();
  if (model.kind === 'transcription') return transcriptionProbeError();
  const native = isWorkersAI(provider);
  const gemini = isGeminiNative(provider);
  const geminiError = geminiAdminModelError(provider, model);
  if (geminiError) return geminiError;
  const isEmbedding = model.kind === 'embedding';
  const modelName = model.model;
  if (native) {
    const error = providerAvailabilityError(provider, env) || workersAIAdminModelError(provider, model);
    if (error) return apiError(400, error, 'invalid_request_error', 'workers_ai_unavailable');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  let release;
  try {
    const bridge = !isEmbedding && normalizeProviderProtocol(provider.protocol) === 'responses';
    const payload = isEmbedding
      ? { model: modelName, input: 'ping' }
      : { model: modelName, messages: [{ role: 'user', content: gemini ? 'Reply with OK.' : 'ping' }], max_tokens: gemini ? 64 : 1, stream: false };
    let res;
    if (native) {
      const budget = { remaining: 1, consume() { if (this.remaining-- <= 0) throw new Error('探针调用预算已用尽。'); } };
      const result = await invokeWorkersAI({ env, provider, model, path: isEmbedding ? 'embeddings' : 'chat/completions',
        body: payload, signal: controller.signal, budget, headerTimeoutMs: 20000 });
      release = result.release;
      if (result.error || !result.res) {
        return jsonResponse({ ok: false, status: 0, ms: Date.now() - started, message: result.error || 'Workers AI 探针没有返回有效响应。' });
      }
      res = result.res;
    } else if (gemini) {
      const unavailable = providerAvailabilityError(provider, env);
      if (unavailable) return jsonResponse({ ok: false, status: 0, ms: Date.now() - started, message: unavailable });
      const result = await invokeGemini({ provider, model, path: 'chat/completions', body: payload, signal: controller.signal, headerTimeoutMs: 20000 });
      if (!result.res) return jsonResponse({ ok: false, status: result.status || 0, ms: Date.now() - started, message: result.error });
      res = result.res;
    } else {
      const url = joinUrl(provider.baseUrl, isEmbedding ? 'embeddings' : bridge ? 'responses' : 'chat/completions');
      res = await fetch(url, {
        method: 'POST',
        headers: buildUpstreamHeaders(provider, config.settings.upstreamClientProfile,
          { scene: 'chat', protocol: 'openai', model: modelName }, { 'Content-Type': 'application/json' }),
        body: JSON.stringify(bridge ? chatToResponses(payload) : payload),
        signal: controller.signal,
      });
    }
    const text = await readBoundedResponse(bridge ? bridgeResponsesResponse(res, { model: modelName }) : res, { limitBytes: 1_048_576, timeoutMs: 15000 });
    let valid = res.ok;
    if ((native || gemini || bridge) && res.ok) {
      const converted = JSON.parse(text);
      valid = !converted.error && (isEmbedding
        ? Array.isArray(converted.data) && converted.data.length > 0 && converted.data.every((row) => Array.isArray(row.embedding) && row.embedding.length > 0 && row.embedding.every(Number.isFinite))
        : Array.isArray(converted.choices) && converted.choices.length > 0 && converted.choices.some((choice) => choice && choice.message));
    }
    return jsonResponse({
      ok: valid,
      status: res.status,
      ms: Date.now() - started,
      message: valid ? '调用成功。' : native ? 'Workers AI 返回失败或无效的兼容响应。' : text.slice(0, 300),
    });
  } catch (err) {
    const aborted = err && (err.name === 'AbortError' || err.name === 'TimeoutError');
    return jsonResponse({
      ok: false,
      status: 0,
      ms: Date.now() - started,
      message: aborted ? '超时（20s）' : native || gemini ? '原生推理探针失败，请检查模型兼容性、账号权限或额度。' : String((err && err.message) || err),
    });
  } finally {
    clearTimeout(timer);
    if (release) release();
  }
}

// ---------- 设置 ----------

// 与请求时校验保持一致；存储的能力标注是权威值，不按模型名称猜测。
function visionSettingError(config, id = config.settings.visionModelId) {
  if (id === '') return '';
  if (typeof id !== 'string') return '视觉模型选择必须是模型内部 ID 字符串，或空字符串（Disabled）。';
  const model = config.models.find((m) => m.id === id);
  if (!model) return '视觉模型选择无效：模型不存在，请重新选择或设为 Disabled。';
  if (model.enabled === false) return '视觉模型选择无效：模型已停用，请重新启用或设为 Disabled。';
  if (model.kind !== 'chat') return '视觉模型选择无效：必须选择 chat 类型的图片理解模型，不是图片生成模型。';
  if (!modelCapability(model, 'vision')) return '视觉模型选择无效：模型未标注视觉能力，请在模型编辑中确认视觉能力或设为 Disabled。';
  if (typeof model.model !== 'string' || !model.model.trim()) return '视觉模型选择无效：模型缺少上游 ID。';
  const provider = config.providers.find((p) => p.id === model.providerId);
  if (!provider) return '视觉模型选择无效：提供商不存在，请重新选择或设为 Disabled。';
  if (provider.enabled === false) return '视觉模型选择无效：提供商已停用，请重新启用或设为 Disabled。';
  if (isWorkersAI(provider)) return '视觉模型选择无效：Workers AI 原生提供商首版不支持视觉委派，请设为 Disabled。';
  if (isGeminiNative(provider)) return '视觉模型选择无效：Gemini 原生支持图片直连，不作为视觉委派模型。';
  try {
    const url = new URL(provider.baseUrl);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('unsupported URL');
  } catch {
    return '视觉模型选择无效：提供商缺少有效的 HTTP(S) Base URL。';
  }
  return '';
}

function modelSelectionWarning(config) {
  return [visionSettingError(config), ...MEDIA_MODEL_SETTINGS.map((setting) => mediaSettingError(config, setting))].filter(Boolean).join(' ');
}

function invalidMediaSettings(config) {
  for (const setting of MEDIA_MODEL_SETTINGS) {
    const error = mediaSettingError(config, setting, config.settings[setting.key]);
    if (error) return apiError(400, error, 'invalid_request_error', 'invalid_' + setting.key.replace('ModelId', '') + '_model');
  }
  return null;
}

async function saveSettings(env, config, body) {
  const s = { ...config.settings, ...body.settings };
  for (const [key, value] of Object.entries(body.settings)) {
    if (!(key in DEFAULT_SETTINGS)) return apiError(400, '未知设置字段：' + key);
    const expectedType = typeof DEFAULT_SETTINGS[key];
    if (key === 'upstreamClientProfile' || key === 'visionModelId' || MEDIA_MODEL_SETTINGS.some((item) => item.key === key)) continue; // Existing dedicated normalization/ID errors stay compatible.
    if (typeof value !== expectedType || (expectedType === 'number' && !Number.isFinite(value))) return apiError(400, '设置字段类型不正确：' + key);
  }
  const visionModelId = Object.prototype.hasOwnProperty.call(s, 'visionModelId') ? s.visionModelId : config.settings.visionModelId;
  const error = visionSettingError(config, visionModelId);
  if (error) return apiError(400, error, 'invalid_request_error', 'invalid_vision_model');
  if (visionModelId) {
    const selected = config.models.find((m) => m.id === visionModelId);
    const selectedProvider = selected && providerOf(config, selected);
    if (isWorkersAI(selectedProvider)) return apiError(400, 'Workers AI 原生绑定尚未适配视觉委派；请选择 HTTP 视觉提供商或设为 Disabled。', 'invalid_request_error', 'unsupported_workers_ai_vision');
  }
  const mediaError = invalidMediaSettings({ ...config, settings: s });
  if (mediaError) return mediaError;
  const backend = Object.prototype.hasOwnProperty.call(s, 'usageBackend') ? s.usageBackend : config.settings.usageBackend;
  try { await initializeUsageStorage(env, { usageBackend: backend }); }
  catch (err) { return apiError(400, err.message || String(err), 'storage_error', 'invalid_usage_backend'); }
  config.settings = {
    ...config.settings,
    upstreamClientProfile: normalizeClientProfile(s.upstreamClientProfile),
    visionModelId,
    imageModelId: s.imageModelId,
    sttModelId: s.sttModelId,
    strictModelRouting: Boolean(s.strictModelRouting),
    rewriteModelName: s.rewriteModelName !== false,
    exposeProviderInList: s.exposeProviderInList !== false,
    allowAnonymousModels: Boolean(s.allowAnonymousModels),
    logErrors: s.logErrors !== false,
    mapDeveloperRole: s.mapDeveloperRole !== false,
    peekStreamErrors: s.peekStreamErrors !== false,
    trackUsage: s.trackUsage !== false,
    usageBackend: usageBackend({ usageBackend: backend }),
    maxAttempts: clampInt(s.maxAttempts, 1, 20, DEFAULT_SETTINGS.maxAttempts),
    responsesStreamIdleMs: clampInt(s.responsesStreamIdleMs, 3000, 180000, DEFAULT_SETTINGS.responsesStreamIdleMs),
    nativeTimeoutMs: clampInt(s.nativeTimeoutMs ?? config.settings.nativeTimeoutMs, 3000, 180000, DEFAULT_SETTINGS.nativeTimeoutMs),
    nativeStreamIdleMs: clampInt(s.nativeStreamIdleMs ?? config.settings.nativeStreamIdleMs, 3000, 180000, DEFAULT_SETTINGS.nativeStreamIdleMs),
    nativeRejectIfBusy: (s.nativeRejectIfBusy ?? config.settings.nativeRejectIfBusy) !== false,
    headerTimeoutMs: clampInt(s.headerTimeoutMs, 3000, 120000, DEFAULT_SETTINGS.headerTimeoutMs),
    cooldownSeconds: clampInt(s.cooldownSeconds, 0, 86400, DEFAULT_SETTINGS.cooldownSeconds),
    usageFlushSeconds: clampInt(s.usageFlushSeconds, 30, 86400, DEFAULT_SETTINGS.usageFlushSeconds),
    keyRpmLimit: clampInt(s.keyRpmLimit, 0, 600, DEFAULT_SETTINGS.keyRpmLimit),
  };
  await saveConfig(env, config);
  return jsonResponse({ ok: true, settings: config.settings });
}

function clampInt(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

// ---------- 网关密钥 ----------

async function createKey(env, body) {
  // 备注必填。用量页是按备注名认人的，一堆"未命名"根本没法管。
  const name = String(body.name || '').trim();
  if (!name) return apiError(400, '请输入密钥备注。');
  const keys = await loadKeys(env, { fresh: true });
  if (keys.length >= 50) return apiError(400, '密钥数量已达上限（50）。');
  const plain = generateApiKey();
  const hash = await hashApiKey(plain);
  const record = makeKeyRecord(name, plain, hash);
  keys.push(record);
  await saveKeys(env, keys);
  // 明文只在这里出现一次，KV 里只有 SHA-256。
  return jsonResponse({
    ok: true,
    key: plain,
    record: { id: record.id, name: record.name, prefix: record.prefix, tail: record.tail, createdAt: record.createdAt, enabled: true },
  });
}

async function deleteKey(env, body) {
  const keys = await loadKeys(env, { fresh: true });
  await saveKeys(env, keys.filter((k) => k.id !== body.id));
  return jsonResponse({ ok: true });
}

async function toggleKey(env, body) {
  const keys = await loadKeys(env, { fresh: true });
  await saveKeys(env, keys.map((k) => (k.id === body.id ? { ...k, enabled: Boolean(body.enabled) } : k)));
  return jsonResponse({ ok: true });
}

// ---------- 导入导出 ----------

async function exportConfig(env, config) {
  return jsonResponse({
    ok: true,
    exportedAt: Date.now(),
    // 上游 key 一并导出，请当作密码文件保管。
    config,
  });
}

async function importConfig(env, body) {
  const incoming = body.config;
  if (!incoming || typeof incoming !== 'object') return apiError(400, '导入内容不是合法配置。');
  if (Array.isArray(incoming.providers) && incoming.providers.some((p) => p?.transport !== undefined && !['http', 'workers_ai'].includes(p.transport))) return apiError(400, '导入的连接方式必须为 http 或 workers_ai。');
  const config = normalizeConfigProviders({
    version: 1,
    providers: Array.isArray(incoming.providers) ? incoming.providers : [],
    models: Array.isArray(incoming.models) ? incoming.models : [],
    defaultModel: incoming.defaultModel || '',
    settings: { ...DEFAULT_SETTINGS, ...(incoming.settings || {}) },
  });
  if (config.models.some((model) => !model || typeof model !== 'object' || Array.isArray(model))) return apiError(400, '模型列表中的每项都必须是对象。');
  if (config.models.some(invalidContextWindow)) return contextWindowError();
  if (config.models.some(invalidCapabilityPolicy)) return capabilityPolicyError();
  if (config.models.some((model) => !validImageToolModel(model.imageToolModel))) return imageToolModelError();
  for (const model of config.models) {
    const provider = config.providers.find((p) => p.id === model.providerId);
    const geminiError = geminiAdminModelError(provider, model);
    if (geminiError) return geminiError;
    const error = workersAIAdminModelError(provider, model);
    if (error) return apiError(400, error, 'invalid_request_error', 'unsupported_workers_ai_model');
  }
  const error = visionSettingError(config);
  if (error) return apiError(400, error, 'invalid_request_error', 'invalid_vision_model');
  const mediaError = invalidMediaSettings(config);
  if (mediaError) return mediaError;
  try { await initializeUsageStorage(env, config.settings); }
  catch (err) { return apiError(400, err.message || String(err), 'storage_error', 'invalid_usage_backend'); }
  await saveConfig(env, config);
  return jsonResponse({ ok: true, providers: config.providers.length, models: config.models.length });
}
