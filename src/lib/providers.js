// Native Workers AI providers use the current Worker account binding.
import { modelCapability } from './caps.js';
import { GEMINI_NATIVE_BASE } from './presets.js';

export const WORKERS_AI_PROVIDER_TYPE = 'workers-ai';

export function isWorkersAI(provider) {
  return Boolean(provider && (provider.transport === 'workers_ai' || (!provider.transport && provider.type === WORKERS_AI_PROVIDER_TYPE)));
}

export function isGeminiNative(provider) {
  return !isWorkersAI(provider) && (provider?.protocol === 'gemini-native' || provider?.type === 'gemini-native');
}

export function normalizeProvider(provider) {
  const p = { ...(provider || {}) };
  p.transport = p.transport === 'workers_ai' || (!p.transport && p.type === WORKERS_AI_PROVIDER_TYPE) ? 'workers_ai' : 'http';
  if (p.transport === 'http' && p.type === WORKERS_AI_PROVIDER_TYPE) p.type = 'custom';
  if (p.transport === 'workers_ai') {
    p.type = WORKERS_AI_PROVIDER_TYPE;
    p.protocol = 'chat';
    p.baseUrl = '';
    p.apiKey = '';
    p.authStyle = 'bearer';
    p.authHeaderName = '';
    p.authHeaderPrefix = '';
    p.extraHeaders = {};
    p.streamUsage = false;
  } else if (isGeminiNative(p)) {
    p.protocol = 'gemini-native';
    p.baseUrl = GEMINI_NATIVE_BASE;
    p.authStyle = 'x-goog-api-key';
    p.authHeaderName = '';
    p.authHeaderPrefix = '';
    p.extraHeaders = {};
  }
  return p;
}

export function hasAIBinding(env) {
  return Boolean(env && env.AI && typeof env.AI.run === 'function');
}

export function providerAvailabilityError(provider, env) {
  if (!provider) return '提供商不存在。';
  if (provider.enabled === false) return '提供商已停用。';
  if (isWorkersAI(provider)) {
    return hasAIBinding(env) ? '' : '此 Workers AI 提供商需要当前 Worker 绑定 AI；请在 wrangler.toml 配置 [ai] binding = "AI" 并重新部署。';
  }
  if (isGeminiNative(provider) && !provider.apiKey) return 'Gemini 原生提供商缺少 API Key。';
  if (!String(provider.baseUrl || '').trim()) return '请填写 Base URL。';
  return '';
}

export function workersAIModelError(model, path, body) {
  if (!model || !isWorkersAI(model.provider || model)) return '';
  if (path === 'completions') return 'Workers AI 原生绑定不支持旧式 Completions 接口。';
  if (path === 'responses') return 'Workers AI 原生绑定使用 Chat 语义，不能作为上游 Responses transport。';
  if (Array.isArray(body && body.messages) && body.messages.some((message) => Array.isArray(message && message.content) && message.content.some((part) => part && part.type !== 'text'))) {
    return 'Workers AI provider 当前只接受纯文本消息；图片、音频等输入不支持。';
  }
  if (body?.tools?.length && !modelCapability(model, 'tools')) return '此 Workers AI 模型尚未确认工具能力，请先明确标注。';
  if (path === 'embeddings' && model.kind !== 'embedding') return 'Workers AI embedding 请求需要 embedding 类型模型。';
  if (model.kind === 'embedding' && path !== 'embeddings') return 'Workers AI embedding 模型不能用于聊天请求。';
  if (model.kind !== 'chat' && model.kind !== 'embedding') return '此 Workers AI 模型任务尚未接入 chat / embeddings。';
  return '';
}

export function providerModelAvailable(provider, model, env, path) {
  if (providerAvailabilityError(provider, env)) return false;
  return !workersAIModelError({ ...model, provider }, path);
}
