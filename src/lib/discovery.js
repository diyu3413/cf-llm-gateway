import { readBoundedResponse } from './http.js';
// 模型搜索：HTTP 使用上游 /models；Workers AI 使用本账号绑定的可选模型目录。
// 目录仅提供模型元数据，不承诺账号已获授权或推理一定成功。

import { joinUrl } from './presets.js';
import { buildUpstreamHeaders } from './client-profiles.js';
import { guessModelMeta, normalizeCaps } from './caps.js';
import { isWorkersAI, isGeminiNative, providerAvailabilityError, workersAIModelError } from './providers.js';
import { discoverGeminiModels } from './gemini.js';
import { modelContextFromCatalog } from './context-window.js';

const WORKERS_AI_CATALOG_TTL_MS = 30_000;
const WORKERS_AI_CATALOG_CACHE = new Map(); // 最多缓存 8 个绑定；每个绑定最多 5 × 50 条。
const WORKERS_AI_CATALOG_NOTE = 'Workers AI 模型目录不代表当前账号已获使用授权；账号权限、付费要求及退役状态未验证，请核对官方模型页。实际可用性、额度及费用以 Cloudflare 为准。';

function workersAIProperty(properties, names) {
  if (Array.isArray(properties)) return properties.some((p) => p && names.includes(p.property_id || p.name) && (p.value === true || p.value === 'true'));
  return Boolean(properties && typeof properties === 'object' && names.some((name) => properties[name] === true));
}

function normalizeWorkersAIModels(items, provider) {
  const out = [];
  for (const item of items) {
    // Catalog id 是 UUID；run() 必须使用 name。
    const id = item && typeof item.name === 'string' ? item.name.trim() : '';
    const task = item && typeof item.task === 'object' ? item.task?.name : item?.task;
    const kind = task === 'Text Generation' ? 'chat' : task === 'Text Embeddings' ? 'embedding' : '';
    if (!id || !kind) continue;
    const caps = normalizeCaps({
      text: kind === 'chat',
      tools: kind === 'chat' && workersAIProperty(item.properties, ['supports_tools', 'function_calling']),
      json: kind === 'chat' && workersAIProperty(item.properties, ['supports_json', 'json_mode']),
      reasoning: kind === 'chat' && workersAIProperty(item.properties, ['supports_reasoning', 'reasoning']),
    });
    const model = { model: id, kind, caps, provider };
    if (workersAIModelError(model, kind === 'embedding' ? 'embeddings' : 'chat/completions')) continue;
    // A reported positive is useful metadata; an absent property is not a denial.
    const capabilityPolicy = Object.fromEntries(Object.entries(caps).filter(([, enabled]) => enabled).map(([key]) => [key, 'catalog']));
    out.push({ id, ownedBy: 'cloudflare', kind, caps, capabilityPolicy, availability: 'unknown',
      ...modelContextFromCatalog(item) });
  }
  return out;
}

function workersAICatalogPage(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload?.success === false || payload?.error || (Array.isArray(payload?.errors) && payload.errors.length)) {
    throw new Error('模型目录返回错误。');
  }
  for (const value of [payload?.result, payload?.result?.models, payload?.models, payload?.data, payload?.data?.models]) {
    if (Array.isArray(value)) return value;
  }
  throw new Error('未能解析 Workers AI 模型目录。');
}

async function discoverWorkersAIModels(provider, env, timeoutMs) {
  const error = providerAvailabilityError(provider, env);
  if (error) return { ok: false, status: 0, message: error + ' 可先手工添加模型。', models: [] };
  if (typeof env.AI.models !== 'function') {
    return { ok: false, status: 0, message: '当前 AI 绑定未提供 models() 模型目录，可手工添加 Workers AI 模型 name（如 @cf/...）。', models: [] };
  }
  const now = Date.now();
  for (const [key, entry] of WORKERS_AI_CATALOG_CACHE) if (entry.until <= now) WORKERS_AI_CATALOG_CACHE.delete(key);
  const cached = WORKERS_AI_CATALOG_CACHE.get(env.AI);
  if (cached) return cached.promise;
  if (WORKERS_AI_CATALOG_CACHE.size >= 8) WORKERS_AI_CATALOG_CACHE.delete(WORKERS_AI_CATALOG_CACHE.keys().next().value);
  const promise = (async () => {
    let timer, expired = false;
    try {
      const catalog = await Promise.race([
        (async () => {
          const items = [];
          const seen = new Set();
          let truncated = false;
          for (let page = 1; page <= 5; page++) {
            if (expired) break;
            const payload = await env.AI.models({ page, per_page: 50 });
            if (expired) break;
            const rows = workersAICatalogPage(payload);
            const unique = rows.slice(0, 50).filter((row) => row && typeof row.name === 'string' && !seen.has(row.name) && seen.add(row.name));
            if (rows.length && !unique.length) { truncated = true; break; }
            items.push(...unique);
            const info = payload?.result_info || payload?.result?.result_info;
            const totalPages = Number(info?.total_pages);
            if ((Number.isFinite(totalPages) && totalPages > 0 && page >= totalPages) || rows.length < 50) break;
            if (page === 5) truncated = true;
          }
          const models = [...new Map(normalizeWorkersAIModels(items, provider).map((m) => [m.id, m])).values()]
            .sort((a, b) => a.id.localeCompare(b.id));
          return { models, truncated };
        })(),
        new Promise((_, reject) => { timer = setTimeout(() => { expired = true; reject(new Error('模型目录请求超时。')); }, timeoutMs); }),
      ]);
      if (!catalog.models.length) {
        return { ok: false, status: 200, message: '目录中没有首版支持的 Text Generation / Text Embeddings 模型；可手工添加兼容的模型 name。', models: [] };
      }
      return { ok: true, status: 200, ...catalog, message: WORKERS_AI_CATALOG_NOTE + (catalog.truncated ? ' 本次最多读取前 250 条目录记录，可手工添加未列出的模型。' : '') };
    } catch {
      return { ok: false, status: 0, message: 'Workers AI 模型目录读取失败或超时，可手工添加模型 name（如 @cf/...）。', models: [] };
    } finally { clearTimeout(timer); }
  })();
  WORKERS_AI_CATALOG_CACHE.set(env.AI, { until: now + WORKERS_AI_CATALOG_TTL_MS, promise });
  return promise;
}

export function normalizeModelList(payload) {
  let arr = [];
  if (Array.isArray(payload)) arr = payload;
  else if (payload && Array.isArray(payload.data)) arr = payload.data;
  else if (payload && Array.isArray(payload.models)) arr = payload.models;
  else if (payload && payload.data && Array.isArray(payload.data.models)) arr = payload.data.models;

  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const id =
      typeof item === 'string'
        ? item
        : item && (item.id || item.model || item.name || item.model_name);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id: String(id),
      ownedBy: (item && (item.owned_by || item.owner)) || '',
      raw: item && typeof item === 'object' ? { created: item.created } : {},
      ...modelContextFromCatalog(item),
    });
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

export async function discoverModels(provider, { env, timeoutMs = 20000, clientProfile = 'off' } = {}) {
  if (isWorkersAI(provider)) return discoverWorkersAIModels(provider, env, timeoutMs);
  if (isGeminiNative(provider)) {
    const error = providerAvailabilityError(provider, env);
    return error ? { ok: false, status: 0, message: error, models: [] } : discoverGeminiModels(provider, timeoutMs);
  }
  const url = joinUrl(provider.baseUrl, 'models');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: buildUpstreamHeaders(provider, clientProfile, { scene: 'models', protocol: 'openai' }, { Accept: 'application/json' }),
      signal: controller.signal,
    });
    const text = await readBoundedResponse(res, { limitBytes: res.ok ? 2_097_152 : 1600, timeoutMs, truncate: !res.ok });
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        message: '上游 ' + res.status + '：' + text.slice(0, 300),
        models: [],
      };
    }
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      return { ok: false, status: res.status, message: '上游返回的不是 JSON，检查 Base URL 是否指向 OpenAI 兼容端点。', models: [] };
    }
    const list = normalizeModelList(payload).map((m) => {
      const meta = guessModelMeta(m.id, provider.type);
      return { id: m.id, ownedBy: m.ownedBy, kind: meta.kind, caps: meta.caps,
        contextWindow: m.contextWindow, contextWindowSource: m.contextWindowSource };
    });
    if (!list.length) {
      return { ok: false, status: res.status, message: '接口通了，但没解析出模型列表。可以手工填模型名。', models: [] };
    }
    return { ok: true, status: res.status, models: list };
  } catch (err) {
    const aborted = err && (err.name === 'AbortError' || err.name === 'TimeoutError');
    return {
      ok: false,
      status: 0,
      message: aborted ? '连接超时（' + timeoutMs + 'ms）' : '连接失败：' + (err && err.message ? err.message : String(err)),
      models: [],
    };
  } finally {
    clearTimeout(timer);
  }
}
