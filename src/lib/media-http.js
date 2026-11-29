// Single-dispatch HTTP media requests. A timeout or broken response does not
// imply the provider failed to accept the work, so there is never a retry here.
import { readBoundedResponse } from './http.js';
import { buildAuthHeaders, joinUrl } from './presets.js';
import { isGeminiNative, isWorkersAI, providerAvailabilityError } from './providers.js';
import { normalizeProviderProtocol } from './responses-bridge.js';

export function mediaProviderUrl(provider, env, path) {
  if (providerAvailabilityError(provider, env) || isWorkersAI(provider) || isGeminiNative(provider)) return null;
  const protocol = normalizeProviderProtocol(provider.protocol);
  if (protocol === 'responses' && path !== 'images/generations' && path !== 'images/edits') return null;
  try {
    const base = new URL(provider.baseUrl);
    if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.href.includes('?') || base.href.includes('#')) return null;
    base.pathname = joinUrl(base.pathname, protocol === 'responses' ? 'responses' : path);
    return base.href;
  } catch { return null; }
}

export function validImageToolModel(value) {
  return value === undefined || (typeof value === 'string' && value.trim().length <= 256 && !/[\x00-\x1f\x7f]/.test(value));
}

export function findMediaModel(config, requested) {
  const target = requested.trim().toLowerCase();
  for (const field of ['alias', 'model', 'id']) {
    const matches = config.models.filter((model) => String(model[field] || '').toLowerCase() === target);
    if (matches.length) return matches.length === 1 ? { model: matches[0] } : { ambiguous: true };
  }
  return {};
}

// Stored references use internal IDs only; never resolve them through mutable aliases.
export const MEDIA_MODEL_SETTINGS = [
  { key: 'imageModelId', kind: 'image', label: '生图模型选择', path: 'images/generations' },
  { key: 'sttModelId', kind: 'transcription', label: 'STT 模型选择', path: 'audio/transcriptions' },
];

export function mediaSettingError(config, setting, id = config.settings?.[setting.key]) {
  if (id === '' || id === undefined) return '';
  const prefix = setting.label + '无效：';
  if (typeof id !== 'string') return prefix + '必须使用模型内部 ID 字符串，或空字符串（Disabled）。';
  const model = config.models.find((item) => item.id === id);
  if (!model) return prefix + '模型不存在，请重新选择或设为 Disabled。';
  if (model.enabled === false) return prefix + '模型已停用，请重新启用或设为 Disabled。';
  if (model.kind !== setting.kind) return prefix + '必须选择 kind=' + setting.kind + ' 的专用模型。';
  if (typeof model.model !== 'string' || !model.model.trim()) return prefix + '模型缺少上游 ID。';
  const provider = config.providers.find((item) => item.id === model.providerId);
  if (!mediaProviderUrl(provider, undefined, setting.path)) return prefix + '提供商不存在、已停用或不是兼容的 HTTP 接口（需有效 Base URL）。';
  return '';
}

export function resolveMediaModel(config, requested, kind, allowGlobal = true) {
  const target = requested?.trim().toLowerCase();
  const selected = target && target !== 'auto' ? findMediaModel(config, target) : {};
  // Explicit dedicated models (including unavailable ones) and ambiguous/unknown
  // names never silently become a different paid task. Only chat names delegate.
  const setting = MEDIA_MODEL_SETTINGS.find((item) => item.kind === kind);
  const id = config.settings?.[setting.key];
  if (allowGlobal && id !== undefined && id !== '' && (!target || target === 'auto' || selected.model?.kind === 'chat')) {
    return { model: config.models.find((item) => item.id === id), delegated: true,
      invalidGlobal: Boolean(mediaSettingError(config, setting, id)) };
  }
  return selected;
}

export async function singleMediaPost({ url, provider, body, signal, traffic, timeoutMs, limitBytes }) {
  if (signal?.aborted) return { kind: 'not_sent' };
  const headers = new Headers(buildAuthHeaders(provider));
  for (const key of ['Content-Type', 'Content-Length', 'Transfer-Encoding', 'Content-Encoding']) headers.delete(key);
  headers.set('Accept', 'application/json');
  if (typeof body === 'string') headers.set('Content-Type', 'application/json');
  const controller = new AbortController();
  const timeout = new Error('media upstream timeout');
  const abort = () => controller.abort(new Error('media client cancelled'));
  signal?.addEventListener('abort', abort, { once: true });
  let timer;
  const interrupted = new Promise((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    timer = setTimeout(() => controller.abort(timeout), timeoutMs);
  });
  const attempt = async () => {
    traffic?.record('http');
    // workerd accepts manual/follow; do not forward credentials/files to redirect targets.
    const response = await fetch(url, { method: 'POST', headers, body, signal: controller.signal, redirect: 'manual' });
    if (controller.signal.aborted || !response.ok || Number(response.headers.get('content-length')) > limitBytes) {
      response.body?.cancel().catch(() => {});
      controller.signal.throwIfAborted();
      return response.ok ? { kind: 'invalid' } : { kind: 'http', status: response.status };
    }
    const text = await readBoundedResponse(response, { limitBytes, timeoutMs, signal: controller.signal });
    return { kind: 'ok', data: JSON.parse(text) };
  };
  try { return await Promise.race([interrupted, attempt()]); }
  catch (error) {
    if (error === timeout || error?.code === 'upstream_body_timeout') return { kind: 'timeout' };
    if (error instanceof SyntaxError || error?.code === 'upstream_body_too_large') return { kind: 'invalid' };
    return { kind: 'failed' };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}
