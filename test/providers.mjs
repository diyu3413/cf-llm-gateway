import assert from 'node:assert/strict';
import { contextWindowFromMetadata, DEFAULT_CONTEXT_WINDOW, normalizeModelContext, validContextWindow } from '../src/lib/context-window.js';
import {
  hasAIBinding,
  isWorkersAI,
  normalizeProvider,
  providerAvailabilityError,
  providerModelAvailable,
  workersAIModelError,
} from '../src/lib/providers.js';

assert.equal(isWorkersAI({ type: 'workers-ai', transport: 'workers_ai' }), true);
assert.equal(normalizeProvider({ type: 'custom', baseUrl: 'https://old.test/v1', apiKey: 'secret' }).transport, 'http');
const native = normalizeProvider({ transport: 'workers_ai', baseUrl: 'https://ignored', apiKey: 'ignored', protocol: 'responses', extraHeaders: { Authorization: 'x' } });
assert.equal(native.type, 'workers-ai');
assert.equal(native.protocol, 'chat');
assert.equal(native.baseUrl, '');
assert.equal(native.apiKey, '');
assert.deepEqual(native.extraHeaders, {});
assert.equal(providerAvailabilityError(native, {}), '此 Workers AI 提供商需要当前 Worker 绑定 AI；请在 wrangler.toml 配置 [ai] binding = "AI" 并重新部署。');
const env = { AI: { run() {}, models() {} } };
assert.equal(hasAIBinding(env), true);
assert.equal(providerAvailabilityError(native, env), '');
assert.equal(workersAIModelError({ ...native, kind: 'chat', model: '@cf/meta/llama-3.1-8b-instruct' }, 'chat/completions'), '');
assert.equal(workersAIModelError({ ...native, kind: 'image', model: '@cf/black-forest-labs/flux-1-schnell' }, 'chat/completions'), '此 Workers AI 模型任务尚未接入 chat / embeddings。');
assert.equal(workersAIModelError({ ...native, kind: 'chat' }, 'completions'), 'Workers AI 原生绑定不支持旧式 Completions 接口。');
assert.equal(workersAIModelError({ ...native, kind: 'chat' }, 'responses'), 'Workers AI 原生绑定使用 Chat 语义，不能作为上游 Responses transport。');
assert.match(workersAIModelError({ ...native, kind: 'chat' }, 'chat/completions', { messages: [{ role: 'user', content: [{ type: 'image_url' }] }] }), /图片、音频/);
assert.equal(workersAIModelError({ ...native, kind: 'embedding' }, 'embeddings'), '');
assert.match(workersAIModelError({ ...native, kind: 'chat' }, 'embeddings'), /需要 embedding 类型/);
assert.equal(providerModelAvailable(native, { model: '@cf/model', kind: 'chat' }, env, 'chat/completions'), true);
console.log('✓ provider transport helpers: legacy compatibility, native binding, availability and supported task guards');

// Explicit transport is authoritative; legacy type only migrates missing transport.
assert.equal(isWorkersAI({ transport: 'http', type: 'workers-ai' }), false);
assert.equal(normalizeProvider({ transport: 'http', type: 'workers-ai', apiKey: 'keep', baseUrl: 'https://keep.invalid' }).apiKey, 'keep');
assert.equal(normalizeProvider({ transport: 'unknown', type: 'workers-ai' }).transport, 'http');
assert.equal(normalizeProvider({ type: 'workers-ai' }).transport, 'workers_ai');
assert.match(workersAIModelError({ provider: native, kind: 'chat', caps: {} }, 'chat/completions', { tools: [{}] }), /工具能力/);

assert.equal(DEFAULT_CONTEXT_WINDOW, 128000);
for (const row of [
  { context_length: 65536 }, { context_window: 65536 }, { top_provider: { context_length: 65536 } },
  { limits: { context: 65536 } }, { properties: [{ property_id: 'context_length', value: 65536 }] },
]) assert.equal(contextWindowFromMetadata(row), 65536);
for (const value of [0, -1, 1.5, 'unknown', 10_000_001]) assert.equal(validContextWindow(value), null);
assert.deepEqual(normalizeModelContext({}), { contextWindow: 128000, contextWindowSource: 'default' });
console.log('✓ context-window helpers: provider metadata paths, validation and 128000 fallback');
