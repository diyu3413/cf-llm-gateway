// Real gateway/Admin routes + optional catalog + protocol/accounting integration. All offline.
import assert from 'node:assert/strict';
import gateway from '../src/index.js';
import { createSession } from '../src/lib/auth.js';
import { DEFAULT_SETTINGS, invalidateCaches, saveConfig, loadConfig, loadKeys } from '../src/lib/config.js';
import { usageSnapshot, flushUsage } from '../src/lib/usage.js';
import { buildFetchChat } from '../src/agent/lib/fetchchat.js';
import { runAgentTurn } from '../src/agent/lib/agentloop.js';
import { discoverModels } from '../src/lib/discovery.js';
import { clearAllFailures } from '../src/lib/chain.js';

let passed = 0, inference = 0, catalog = 0;
async function check(name, fn) { await fn(); passed++; console.log('  ✓ ' + name); }
class MemKV {
  values = new Map();
  async get(key, options) { const raw = this.values.get(key); return raw === undefined ? null : options?.type === 'json' ? JSON.parse(raw) : raw; }
  async put(key, value) { this.values.set(key, value); }
}
const env = { admin_password: 'offline-native-admin', KV: new MemKV(), SILENCE_ERRORS: '1', url: 'off' };
const cookie = 'gw_session=' + encodeURIComponent(await createSession(env));
const provider = { id: 'native', name: 'Workers AI', transport: 'workers_ai', type: 'workers-ai', enabled: true };
const http = { id: 'http', name: 'HTTP', transport: 'http', type: 'custom', baseUrl: 'https://upstream.invalid/v1', apiKey: 'private-key', enabled: true };
const model = { id: 'native-chat', alias: 'native-chat', model: '@cf/google/gemma-4-26b-a4b-it', providerId: provider.id, kind: 'chat', enabled: true, caps: { text: true, tools: true }, contextWindow: 128000, contextWindowSource: 'default' };
const embedding = { ...model, id: 'native-embedding', alias: 'native-embedding', model: '@cf/baai/bge-base-en-v1.5', kind: 'embedding', caps: {} };
const fixture = (extra = {}) => ({ providers: [structuredClone(provider)], models: [structuredClone(model)], settings: { ...DEFAULT_SETTINGS, cooldownSeconds: 0, peekStreamErrors: false }, defaultModel: model.id, ...extra });
const completion = { choices: [{ message: { role: 'assistant', content: 'native reply' }, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 2 } };
const tasks = [];
const ctx = { waitUntil(p) { tasks.push(p); } };
const settle = async () => { while (tasks.length) await Promise.all(tasks.splice(0)); };
const tools = [{ type: 'function', function: { name: 'workspace_read', parameters: { type: 'object', properties: {} } } }];
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('Unexpected real HTTP request'); };
function binding(run, models) {
  return { run: async (...args) => { inference++; return run ? run(...args) : structuredClone(completion); }, models: async (query) => { catalog++; return models ? models(query) : []; } };
}
async function seed(config = fixture(), ai = binding()) {
  clearAllFailures(); invalidateCaches();
  if (ai) env.AI = ai; else delete env.AI;
  await saveConfig(env, config);
}
async function call(action, body) {
  const response = await gateway.fetch(new Request('https://gateway.invalid/admin/api/' + action, {
    method: body === undefined ? 'GET' : 'POST', headers: { cookie, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env, ctx);
  await settle();
  return { status: response.status, data: await response.json() };
}
const stored = () => loadConfig(env, { fresh: true });
try {
  await check('Native save/read is credential-free and state/save never infer', async () => {
    await seed(fixture({ providers: [], models: [], defaultModel: '' })); const before = inference;
    const saved = await call('providers/save', { provider: { ...provider, id: undefined, baseUrl: 'https://ignored.invalid', apiKey: 'do-not-persist', extraHeaders: { Authorization: 'private' }, protocol: 'responses' } });
    assert.equal(saved.status, 200);
    const p = (await stored()).providers[0];
    assert.equal(p.baseUrl, ''); assert.equal(p.apiKey, ''); assert.equal(p.protocol, 'chat'); assert.deepEqual(p.extraHeaders, {});
    const state = await call('state'); assert.equal(state.data.aiBound, true); assert.equal(state.data.aiModelsAvailable, true);
    assert.doesNotMatch(JSON.stringify(state.data), /do-not-persist|ignored.invalid/); assert.equal(inference, before);
  });
  await check('Missing binding permits save/import, but a probe returns actionable failure', async () => {
    await seed(fixture(), null); const before = inference;
    const saved = await call('providers/save', { provider }); assert.equal(saved.status, 200); assert.match(saved.data.warning, /绑定/);
    const imported = await call('import', { config: fixture() }); assert.equal(imported.status, 200);
    const state = await call('state'); assert.equal(state.data.aiBound, false);
    const probe = await call('models/test', { id: model.id, confirmInference: true }); assert.equal(probe.status, 400); assert.match(probe.data.error.message, /绑定/);
    assert.equal(inference, before);
  });
  await check('Unknown transport rejected; explicit HTTP overrides legacy type without clearing credentials', async () => {
    await seed();
    let r = await call('providers/save', { provider: { transport: 'unknown', type: 'workers-ai' } }); assert.equal(r.status, 400);
    const invalid = fixture(); invalid.providers[0].transport = 'unknown';
    r = await call('import', { config: invalid }); assert.equal(r.status, 400);
    r = await call('providers/save', { provider: { ...http, type: 'workers-ai', transport: 'http', id: undefined } });
    assert.equal(r.status, 200); const p = (await stored()).providers.find((p) => p.id !== provider.id);
    assert.equal(p.transport, 'http'); assert.equal(p.apiKey, 'private-key');
    const old = fixture(); delete old.providers[0].transport;
    r = await call('import', { config: old }); assert.equal(r.status, 200); assert.equal((await stored()).providers[0].transport, 'workers_ai');
  });
  await check('Manual models work without a catalog; tools unknown stays false and embeddings is separate', async () => {
    await seed(fixture({ models: [], defaultModel: '' }), { run: async () => { throw new Error('must not infer'); } });
    let r = await call('providers/discover', { id: provider.id }); assert.equal(r.data.ok, false); assert.match(r.data.message, /手工/);
    r = await call('models/add', { providerId: provider.id, models: [{ id: '@cf/mock/instruct' }, { id: embedding.model }] });
    assert.equal(r.status, 200); const models = (await stored()).models;
    assert.equal(models[0].caps.tools, false); assert.equal(models[1].kind, 'embedding'); assert.equal(models[0].nativeToolsFormat, 'openai');
    assert.equal(models[0].contextWindow, 128000); assert.equal(models[0].contextWindowSource, 'default');
  });
  await check('Array catalog pagination uses model name, filters tasks and caches without inference', async () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({ id: 'uuid-' + i, name: '@cf/mock/chat-' + i, task: { name: 'Text Generation' }, properties: [], context_length: i === 0 ? 65536 : undefined }));
    const ai = binding(undefined, ({ page }) => page === 1 ? rows : [
      { id: 'uuid-embed', name: '@cf/mock/embed', task: { name: 'Text Embeddings' } },
      { name: '@cf/mock/image', task: { name: 'Text-to-Image' } },
    ]);
    await seed(fixture(), ai); const before = { catalog, inference };
    const r = await call('providers/discover', { id: provider.id });
    assert.equal(r.data.ok, true); assert.equal(r.data.count, 51); assert.equal(r.data.models[0].availability, 'unknown'); assert.ok(r.data.models.every((m) => m.id.startsWith('@cf/')));
    assert.equal(r.data.models.find((m) => m.id.endsWith('chat-0')).caps.tools, false);
    assert.equal(r.data.models.find((m) => m.id.endsWith('chat-0')).contextWindow, 65536);
    assert.equal(r.data.models.find((m) => m.id.endsWith('chat-1')).contextWindow, 128000);
    await call('providers/discover', { id: provider.id });
    assert.equal(catalog - before.catalog, 2); assert.equal(inference, before.inference);
  });
  await check('Repeated catalog page is bounded and errors never echo private details', async () => {
    let pages = 0;
    const rows = Array.from({ length: 50 }, (_, i) => ({ name: '@cf/mock/' + i, task: 'Text Generation' }));
    const r = await discoverModels(provider, { env: { AI: binding(undefined, () => { pages++; return rows; }) } });
    assert.equal(pages, 2); assert.equal(r.truncated, true);
    const failed = await discoverModels(provider, { env: { AI: binding(undefined, () => { throw new Error('private key https://internal.invalid'); }) } });
    assert.equal(failed.ok, false); assert.doesNotMatch(failed.message, /private|internal.invalid/);
  });
  await check('Native tools schema roundtrips; invalid formats and multimodal caps are rejected', async () => {
    await seed();
    let r = await call('models/save', { model: { ...model, nativeToolsFormat: 'legacy' } });
    assert.equal(r.status, 200); assert.equal((await stored()).models[0].nativeToolsFormat, 'legacy');
    r = await call('models/save', { model: { ...model, contextWindow: 65536, contextWindowSource: 'default' } });
    assert.equal(r.status, 200); assert.equal((await stored()).models[0].contextWindow, 65536); assert.equal((await stored()).models[0].contextWindowSource, 'manual');
    const list = await gateway.fetch(new Request('https://gateway.invalid/v1/models', { headers: { authorization: 'Bearer ' + (await call('keys/create', { name: 'ctx-list' })).data.key } }), env, ctx);
    const listData = await list.json(); assert.equal(listData.data.find((item) => item.id === model.alias).context_length, 65536);
    r = await call('models/save', { model: { ...model, nativeToolsFormat: 'unknown' } }); assert.equal(r.status, 400);
    r = await call('models/save', { model: { ...model, contextWindow: -1 } }); assert.equal(r.status, 400);
    r = await call('models/save', { model: { ...model, caps: { vision: true } } }); assert.equal(r.status, 400);
    r = await call('models/add', { providerId: provider.id, models: [{ id: '@cf/mock/image', kind: 'image' }] }); assert.equal(r.status, 400);
  });
  await check('Stale native vision selection is visible and can be explicitly cleared', async () => {
    await seed(fixture({ settings: { ...DEFAULT_SETTINGS, visionModelId: model.id } }));
    const r = await call('settings/save', { settings: { visionModelId: '' } }); assert.equal(r.status, 200); assert.equal((await stored()).settings.visionModelId, '');
    const rejected = await call('settings/save', { settings: { visionModelId: model.id } }); assert.equal(rejected.status, 400);
  });
  await check('Unrelated HTTP vision warning does not block a native model edit', async () => {
    await seed(fixture({ settings: { ...DEFAULT_SETTINGS, visionModelId: 'deleted-http-model' } }));
    const r = await call('models/save', { model: { ...model, alias: 'renamed' } }); assert.equal(r.status, 200); assert.ok(r.data.warning);
  });
  await check('Native model and provider probes require explicit confirmation and run exactly once', async () => {
    await seed(); let before = inference;
    let r = await call('models/test', { id: model.id }); assert.equal(r.status, 400); assert.equal(inference, before);
    r = await call('providers/test', { id: provider.id }); assert.equal(r.status, 400); assert.equal(inference, before);
    r = await call('models/test', { id: model.id, confirmInference: true }); assert.equal(r.data.ok, true); assert.equal(inference, ++before);
    r = await call('providers/test', { id: provider.id, confirmInference: true }); assert.equal(r.data.ok, true); assert.equal(inference, ++before);
  });
  await check('Inference timeout settings persist, clamp and survive partial settings updates', async () => {
    await seed();
    let r = await call('settings/save', { settings: { nativeTimeoutMs: 90000, nativeStreamIdleMs: 2000, nativeRejectIfBusy: false } });
    assert.equal(r.data.settings.nativeTimeoutMs, 90000); assert.equal(r.data.settings.nativeStreamIdleMs, 3000); assert.equal(r.data.settings.nativeRejectIfBusy, false);
    r = await call('settings/save', { settings: { maxAttempts: 4 } }); assert.equal(r.data.settings.nativeTimeoutMs, 90000); assert.equal(r.data.settings.nativeRejectIfBusy, false);
  });
  await check('OpenAI, Anthropic and embedded Agent all use the native chain and account usage', async () => {
    await seed(fixture({ models: [structuredClone(model), structuredClone(embedding)] }), binding(async (_, input) => input.text ? { shape: [input.text.length, 2], data: input.text.map(() => [0.1, 0.2]) } : structuredClone(completion)));
    const created = await call('keys/create', { name: 'native-integration' }); const key = created.data.key;
    const api = async (path, payload) => {
      const response = await gateway.fetch(new Request('https://gateway.invalid' + path, { method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: JSON.stringify(payload) }), env, ctx);
      const value = await response.json(); await settle(); assert.equal(response.status, 200, JSON.stringify(value)); return value;
    };
    let value = await api('/v1/chat/completions', { model: model.alias, messages: [{ role: 'user', content: 'hello' }] }); assert.equal(value.choices[0].message.content, 'native reply');
    value = await api('/v1/messages', { model: model.alias, max_tokens: 20, messages: [{ role: 'user', content: 'hello' }] }); assert.equal(value.content[0].text, 'native reply');
    value = await api('/v1/embeddings', { model: embedding.alias, input: 'one' }); assert.deepEqual(value.data[0].embedding, [0.1, 0.2]);
    const selected = buildFetchChat(env, { model: model.alias });
    assert.equal(await selected.contextWindowPromise, 128000);
    const agent = await selected({ messages: [{ role: 'user', content: 'agent' }], tools });
    assert.equal(agent.content, 'native reply');
    await flushUsage(env, { force: true, settings: (await stored()).settings });
    const usage = await usageSnapshot(env, await loadKeys(env), (await stored()).settings);
    assert.equal(usage.keys.find((k) => k.name === 'native-integration').calls, 3);
    assert.equal(usage.keys.find((k) => k.id === 'agent-internal').calls, 1);
    assert.equal(usage.keys.find((k) => k.name === 'native-integration').estimatedCalls, 1);
  });
  await check('Embedded Agent executes a complete native tool round and returns paired history', async () => {
    let rounds = 0, writes = 0;
    await seed(fixture(), binding(async (_, input) => {
      assert.equal(input.stream, false); // complete tools first, then emit compatibility SSE
      if (++rounds === 1) return { choices: [{ message: { content: null, tool_calls: [{ id: 'native-write', type: 'function', function: { name: 'workspace_write', arguments: '{"path":"note.md","content":"hello"}' } }] }, finish_reason: 'tool_calls' }] };
      const result = input.messages.find(m => m.role === 'tool');
      assert.equal(result.tool_call_id, 'native-write'); assert.match(result.content, /note.md/);
      return structuredClone(completion);
    }));
    const result = await runAgentTurn({ history: [], userText: 'write note', emit() {},
      fetchChat: buildFetchChat(env, { model: model.alias }),
      async execTool(name, args) { assert.equal(name, 'workspace_write'); assert.equal(args.content, 'hello'); writes++; return { ok: true, path: args.path }; },
    });
    assert.equal(result.ok, true); assert.equal(rounds, 2); assert.equal(writes, 1); assert.deepEqual(result.filesTouched, ['note.md']);
  });
  await check('External request abort reaches the native binding and stops the HTTP route', async () => {
    let resolveStarted; const started = new Promise(r => { resolveStarted = r; }); let receivedSignal;
    await seed(fixture(), binding(async (_, __, options) => { receivedSignal = options.signal; resolveStarted(); return new Promise(() => {}); }));
    const created = await call('keys/create', { name: 'abort-native-route' });
    const controller = new AbortController();
    const response = gateway.fetch(new Request('https://gateway.invalid/v1/chat/completions', { method: 'POST', signal: controller.signal,
      headers: { authorization: 'Bearer ' + created.data.key, 'content-type': 'application/json' },
      body: JSON.stringify({ model: model.alias, messages: [{ role: 'user', content: 'stop' }] }) }), env, ctx);
    await started; controller.abort();
    const result = await response; assert.equal(result.status, 429); assert.equal((await result.json()).error.code, 'aborted'); assert.equal(receivedSignal.aborted, true);
  });
} finally { globalThis.fetch = originalFetch; await settle(); }
console.log(`Workers AI Admin/integration: ${passed} passed; ${inference} simulated calls, zero real inference.`);
