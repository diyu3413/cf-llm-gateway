// KV 存储层。
//
// 省额度的核心策略都在这里：
//  1. 热路径（/v1/*）只读 KV，永不写 KV —— 免费版每天只有 1000 次写。
//  2. 配置在 isolate 内存里缓存 CONFIG_TTL_MS，同一个 isolate 连续处理请求时 0 次 KV 读。
//  3. KV 读带 cacheTtl，边缘再缓存一层。
//  4. 用量旧部署默认 KV 内存累加 + 300s 写；可显式选择 D1 每个完成事件写入。
//     KV 写频率按 isolate 计算，不能据此保证账号全局免费额度。

import { newId } from './crypto.js';
import { normalizeProvider } from './providers.js';
import { normalizeProviderProtocol } from './responses-bridge.js';
import { normalizeModelContext } from './context-window.js';

export const CONFIG_KEY = 'gw:config';
export const KEYS_KEY = 'gw:apikeys';

const CONFIG_TTL_MS = 30_000;
const KV_CACHE_TTL = 60; // 秒，KV 边缘缓存

let _configCache = null; // { at, value }
let _keysCache = null;

export const DEFAULT_SETTINGS = {
  strictModelRouting: false, // true = 客户端指定的模型失败后不再降级
  maxAttempts: 6, // 单次请求最多尝试几个模型（免费版每次调用最多 50 个外部子请求）
  headerTimeoutMs: 25_000, // 等待上游响应头的超时
  responsesStreamIdleMs: 60_000, // 客户端 Responses 上游流空闲超时
  nativeTimeoutMs: 60_000, // 原生非流式/完整工具调用总等待上限
  nativeStreamIdleMs: 60_000, // 原生流式连续无数据超时
  nativeRejectIfBusy: true, // 容量不足立即进入既有故障转移
  cooldownSeconds: 180, // 某模型失败后冷却多久不再尝试（内存级）
  rewriteModelName: true, // 把响应里的 model 改回客户端请求的名字
  exposeProviderInList: true, // /v1/models 里附带 owned_by
  allowAnonymousModels: false, // /v1/models 是否允许不带 key 访问
  logErrors: true,
  mapDeveloperRole: true, // 把 role:developer 映射成 system，多数兼容接口不认前者
  upstreamClientProfile: 'off', // 上游 HTTP 头层客户端指纹；默认不添加
  imageModelId: '', // 全局生图模型内部 ID；空字符串 = 不委派
  sttModelId: '', // 全局音频转写模型内部 ID；空字符串 = 不委派
  visionModelId: '', // 外部图片请求的辅助视觉模型内部 ID；空字符串 = 关闭
  peekStreamErrors: true, // 流式响应先看一眼首块，识破 200 但错误藏在流里的情况
  trackUsage: true, // 按网关密钥记调用次数与 token 数
  usageBackend: 'kv', // 显式 kv | d1；DB/Agent 绑定不会自动切换或导入历史
  usageFlushSeconds: 300, // 仅 KV 的最小写入间隔，D1 每个完成事件直接写
  keyRpmLimit: 0, // 单把网关密钥每分钟请求数上限，0 = 不限制（内存滑窗，防自动循环的客户端失控）
};

export const DEFAULT_CONFIG = {
  version: 1,
  providers: [],
  models: [],
  defaultModel: '',
  settings: { ...DEFAULT_SETTINGS },
  updatedAt: 0,
};

function ensureShape(cfg) {
  const out = { ...DEFAULT_CONFIG, ...(cfg || {}) };
  out.providers = Array.isArray(out.providers) ? out.providers.map((p) => normalizeProvider({
    ...p,
    protocol: normalizeProviderProtocol(p && p.protocol),
    streamUsage: p?.streamUsage !== false,
  })) : [];
  out.models = Array.isArray(out.models) ? out.models.map((model) => ({ ...model, ...normalizeModelContext(model) })) : [];
  out.settings = { ...DEFAULT_SETTINGS, ...(out.settings || {}) };
  return out;
}

export function hasKv(env) {
  return Boolean(env && env.KV && typeof env.KV.get === 'function');
}

export async function loadConfig(env, { fresh = false } = {}) {
  const now = Date.now();
  if (!fresh && _configCache && _configCache.binding === env?.KV && now - _configCache.at < CONFIG_TTL_MS) {
    return structuredClone(_configCache.value);
  }
  if (!hasKv(env)) {
    // 没绑 KV 时不至于整个挂掉，但配置无法持久化，面板会红字提示。
    const value = ensureShape(null);
    _configCache = { binding: env?.KV, at: now, value };
    return structuredClone(value);
  }
  let raw;
  try {
    raw = await env.KV.get(CONFIG_KEY, { type: 'json', cacheTtl: KV_CACHE_TTL });
    if (raw !== null && (typeof raw !== 'object' || Array.isArray(raw) ||
        ['providers', 'models'].some((key) => raw[key] !== undefined && (!Array.isArray(raw[key]) || raw[key].some((item) => !item || typeof item !== 'object' || Array.isArray(item)))) ||
        (raw.settings !== undefined && (!raw.settings || typeof raw.settings !== 'object' || Array.isArray(raw.settings))))) throw new Error('invalid config');
  } catch {
    throw Object.assign(new Error('无法读取网关配置，已阻止写入；请稍后重试。'), { status: 503, code: 'config_read_failed' });
  }
  const value = ensureShape(raw);
  _configCache = { binding: env?.KV, at: now, value };
  return structuredClone(value);
}

export async function saveConfig(env, cfg) {
  if (!hasKv(env)) throw new Error('未绑定 KV 命名空间，无法保存。请在 Worker/Pages 设置里添加名为 KV 的绑定。');
  const value = ensureShape(structuredClone(cfg));
  value.updatedAt = Math.max(Date.now(), Number(cfg?.updatedAt || 0) + 1);
  value.revision = crypto.randomUUID();
  await env.KV.put(CONFIG_KEY, JSON.stringify(value));
  _configCache = { binding: env?.KV, at: Date.now(), value };
  return structuredClone(value);
}

export async function loadKeys(env, { fresh = false } = {}) {
  const now = Date.now();
  if (!fresh && _keysCache && _keysCache.binding === env?.KV && now - _keysCache.at < CONFIG_TTL_MS) return structuredClone(_keysCache.value);
  if (!hasKv(env)) {
    const value = [];
    _keysCache = { binding: env?.KV, at: now, value };
    return value;
  }
  let raw;
  try {
    raw = await env.KV.get(KEYS_KEY, { type: 'json', cacheTtl: KV_CACHE_TTL });
    if (raw !== null && !Array.isArray(raw)) throw new Error('invalid keys');
  } catch {
    throw Object.assign(new Error('无法读取 API 密钥列表，已阻止写入；请稍后重试。'), { status: 503, code: 'keys_read_failed' });
  }
  const value = Array.isArray(raw) ? raw : [];
  _keysCache = { binding: env?.KV, at: now, value };
  return structuredClone(value);
}

export async function saveKeys(env, keys) {
  if (!hasKv(env)) throw new Error('未绑定 KV 命名空间，无法保存 API 密钥。');
  const value = Array.isArray(keys) ? structuredClone(keys) : [];
  await env.KV.put(KEYS_KEY, JSON.stringify(value));
  _keysCache = { binding: env?.KV, at: Date.now(), value };
  return value;
}

export function invalidateCaches() {
  _configCache = null;
  _keysCache = null;
}

export function makeProviderId() {
  return newId('prov');
}

export function makeModelId() {
  return newId('mdl');
}

export function makeKeyId() {
  return newId('key');
}

// 面板永远拿不到明文上游 key，只能看到掩码。
export function redactProvider(p) {
  const key = p.apiKey || '';
  return {
    ...p,
    apiKey: undefined,
    hasKey: Boolean(key),
    keyMask: key ? key.slice(0, 4) + '****' + key.slice(-4) : '',
  };
}
