// Public metadata only: never forward provider credentials, model IDs or user requests.
import { PROVIDER_PRESETS } from './presets.js';
import { validContextWindow } from './context-window.js';
import { readBoundedResponse } from './http.js';
import { isWorkersAI } from './providers.js';

const REGISTRY_URL = 'https://models.dev/api.json';
const REGISTRY_TTL = 6 * 3600_000;
const registryPresetIds = { gemini: 'google', qwen: 'alibaba-cn', 'qwen-intl': 'alibaba', mimo: 'xiaomi', moonshot: 'moonshotai-cn', zhipu: 'zhipuai', minimax: 'minimax-cn', 'minimax-intl': 'minimax', together: 'togetherai' };
function registryEndpoint(value) {
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || String(value).includes('${')) return '';
    return u.origin + u.pathname.replace(/\/+$/, '');
  } catch { return ''; }
}

const registryPresetEndpoints = new Map(PROVIDER_PRESETS.filter(p => p.baseUrl).map(p => [registryEndpoint(p.baseUrl), registryPresetIds[p.id] || p.id]));

export function indexContextRegistry(catalog) {
  const providers = new Map(), endpoints = new Map(), origins = new Map();
  for (const [id, p] of Object.entries(catalog || {})) {
    if (!p?.models || p.id !== id || Array.isArray(p.models)) continue;
    const models = new Map();
    for (const [key, m] of Object.entries(p.models)) {
      const context = validContextWindow(m?.limit?.context);
      if (!context || m.id !== key) continue;
      const ref = { provider: id, model: key, context, input: validContextWindow(m.limit.input), output: validContextWindow(m.limit.output) };
      models.set(key, ref);
      // Only the original publisher's own record can be a cross-provider fallback.
      // For older entries without canonical metadata use a small explicit family allowlist.
      if (m.canonical_model_id === id + '/' + key || (!m.canonical_model_id && (
        (id === 'openai' && /^(gpt-|o[1-9](?:-|$))/.test(key)) || (id === 'anthropic' && /^claude-/.test(key)) ||
        (id === 'google' && /^gemini-/.test(key)) || (id === 'deepseek' && /^deepseek-/.test(key))))) {
        for (const name of new Set([key, id + '/' + key])) origins.set(name, origins.has(name) ? null : ref);
      }
    }
    if (!models.size) continue;
    providers.set(id, models);
    const ep = registryEndpoint(p.api);
    if (ep) endpoints.set(ep, endpoints.has(ep) ? null : id);
  }
  if (!providers.size) throw new Error('无有效模型目录');
  return { providers, endpoints, origins };
}

export function matchContextRegistry(index, provider, model, updatedAt) {
  if (!index || !provider) return null;
  const url = registryEndpoint(provider.baseUrl);
  const id = isWorkersAI(provider) ? 'cloudflare-workers-ai' : registryPresetEndpoints.get(url) || index.endpoints.get(url);
  const exact = index.providers.get(id)?.get(model);
  const ref = exact || (!id && !index.endpoints.has(url) ? index.origins.get(model) : null);
  if (!ref) return null;
  const value = !exact && ref.provider === 'openai' && /^gpt-/i.test(ref.model) ? Math.min(ref.context, 272000) : ref.context;
  return { ...ref, source: 'models.dev', match: exact ? 'provider' : 'publisher', value, updatedAt };
}

// Cache only completed, compact indexes in an isolate, never a pending request's I/O.
export function createContextRegistryReader() {
  let index, etag, stale = false, updatedAt = 0, next = 0, lastAttempt = -Infinity;
  return async function read(refresh = false) {
    if (Date.now() >= next || (refresh && Date.now() - lastAttempt >= 60_000)) {
      lastAttempt = Date.now();
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 6000);
      try {
        const res = await fetch(REGISTRY_URL, { redirect: 'manual', signal: controller.signal, headers: etag ? { 'If-None-Match': etag } : {} });
        if (res.status !== 304 || !index) {
          if (!res.ok) {
            res.body?.cancel().catch(() => {});
            throw new Error('目录不可用');
          }
          const text = await readBoundedResponse(res, { limitBytes: 16 * 1024 * 1024, timeoutMs: 6000 });
          index = indexContextRegistry(JSON.parse(text));
          etag = res.headers.get('etag');
        }
        updatedAt = Date.now(); next = updatedAt + REGISTRY_TTL; stale = false;
      } catch { stale = true; next = Date.now() + 60_000; } finally { clearTimeout(timer); }
    }
    return { index, updatedAt, stale };
  };
}
const readContextRegistry = createContextRegistryReader();

export async function referenceContexts(provider, rows, { refresh = false } = {}) {
  const needRegistry = rows.some(m => m.contextWindowSource !== 'upstream');
  const snapshot = needRegistry ? await readContextRegistry(refresh) : {};
  return rows.map(m => {
    const ref = m.contextWindowSource === 'upstream'
      ? { source: 'upstream', model: m.id, context: m.contextWindow, value: m.contextWindow, updatedAt: Date.now() }
      : matchContextRegistry(snapshot.index, provider, m.id, snapshot.updatedAt);
    if (ref && ref.source === 'models.dev' && snapshot.stale) ref.stale = true;
    return ref ? { ...m, contextWindow: ref.value, contextWindowSource: ref.source, contextReference: ref } : m;
  });
}
