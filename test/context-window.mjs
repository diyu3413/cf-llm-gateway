// Context metadata and local storage roundtrips. Every upstream and AI call is mocked.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import gateway from '../src/index.js';
import bundledGateway from '../dist/_worker.js';
import { createSession } from '../src/lib/auth.js';
import { CONFIG_KEY, DEFAULT_SETTINGS, invalidateCaches, loadConfig, saveConfig } from '../src/lib/config.js';
import { contextWindowFromMetadata, modelContextFromCatalog, normalizeModelContext, validContextWindow, fitAgentContext } from '../src/lib/context-window.js';
import { indexContextRegistry, matchContextRegistry, createContextRegistryReader } from '../src/lib/context-registry.js';
import { discoverModels } from '../src/lib/discovery.js';
import { buildFetchChat } from '../src/agent/lib/fetchchat.js';
import { agentFeatures } from '../src/agent/lib/features.js';
import { clearAllFailures, getCooldown } from '../src/lib/chain.js';
import { runChain, chainFailureResponse } from '../src/lib/proxy.js';
import { runAgentTurn, contextCharBudget } from '../src/agent/lib/agentloop.js';

let passed = 0;
async function check(name, fn) { await fn(); passed++; console.log('  ✓ ' + name); }
const provider = { id: 'p-context', name: 'Context fixture', type: 'custom', transport: 'http', baseUrl: 'https://context-upstream.invalid/v1', apiKey: 'fixture-only', enabled: true };
const fixture = (models = []) => ({ providers: [provider], models, defaultModel: models[0]?.id || '', settings: { ...DEFAULT_SETTINGS, cooldownSeconds: 0, peekStreamErrors: false, trackUsage: false } });
const model = (id, contextWindow, source = 'manual') => ({ id, alias: id, model: id, providerId: provider.id, kind: 'chat', enabled: true, caps: {}, contextWindow, contextWindowSource: source });
const completion = { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] };
class FileKV {
  constructor(path) { this.path = path; }
  async get(key, options) { const data = JSON.parse(readFileSync(this.path)); const raw = data[key]; return raw === undefined ? null : options?.type === 'json' ? JSON.parse(raw) : raw; }
  async put(key, value) { const data = JSON.parse(readFileSync(this.path)); data[key] = value; writeFileSync(this.path, JSON.stringify(data, null, 2)); }
}
const directory = mkdtempSync(join(tmpdir(), 'wangguan-context-selfcheck-'));
const storagePath = join(directory, 'kv.json'); writeFileSync(storagePath, '{}');
const env = { KV: new FileKV(storagePath), admin_password: 'context-local-test', SILENCE_ERRORS: '1', url: 'off' };
const cookie = 'gw_session=' + encodeURIComponent(await createSession(env));
const tasks = [], ctx = { waitUntil(p) { tasks.push(p); } };
async function call(action, body, worker = gateway) {
  const response = await worker.fetch(new Request('https://context-local.invalid/admin/api/' + action, { method: body === undefined ? 'GET' : 'POST', headers: { cookie, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env, ctx);
  while (tasks.length) await Promise.all(tasks.splice(0));
  return { status: response.status, value: await response.json() };
}
async function seed(models = []) { invalidateCaches(); clearAllFailures(); await saveConfig(env, fixture(models)); }
const originalFetch = globalThis.fetch;
const catalog = [
  { id: 'auto-128k', context_length: 128000 },
  { id: 'auto-nested', top_provider: { context_length: '65536' } },
  { id: 'no-window' },
  { id: 'invalid-window', context_length: -1 },
];
globalThis.fetch = async (url) => { assert.equal(String(url), provider.baseUrl + '/models', 'No real upstream requests are allowed'); return Response.json({ data: catalog }); };
try {
  await check('Recognize documented/common context keys, including Workers AI UUID/name properties', async () => {
    for (const key of ['context_length', 'context_window', 'contextLength', 'contextWindow', 'max_context_length', 'max_context_window', 'context_size']) assert.equal(contextWindowFromMetadata({ [key]: '65536' }), 65536);
    for (const field of ['architecture', 'config', 'properties', 'model_config', 'limits', 'meta']) assert.equal(contextWindowFromMetadata({ [field]: { context_length: 65536 } }), 65536);
    assert.equal(contextWindowFromMetadata({ properties: [{ property_id: 'uuid', name: 'Context Window', value: '65536' }] }), 65536);
    assert.equal(contextWindowFromMetadata({ properties: [{ name: 'context_length', value: 'unknown' }, { property_id: 'context_length', value: 65536 }] }), 65536);
    assert.equal(contextWindowFromMetadata({ max_input_tokens: 1024, max_completion_tokens: 8192 }), null, 'Input/output-only limits are not total context windows');
  });
  await check('Missing and invalid upstream values get actual 128000 default metadata', async () => {
    for (const value of [0, -1, 1.2, '', true, [], null, '128k', 'Infinity', '0x10000', '1e5', 10000001]) assert.equal(validContextWindow(value), null);
    for (const value of [null, {}, { context_length: 'unknown' }]) assert.deepEqual(modelContextFromCatalog(value), { contextWindow: 128000, contextWindowSource: 'default' });
    assert.deepEqual(normalizeModelContext({ contextWindow: 65536, contextWindowSource: 'default' }), { contextWindow: 65536, contextWindowSource: 'manual' });
    assert.deepEqual(normalizeModelContext({ contextWindow: 272000, contextWindowSource: 'default' }), { contextWindow: 128000, contextWindowSource: 'default' });
    for (const source of ['manual', 'upstream']) assert.deepEqual(normalizeModelContext({ contextWindow: 272000, contextWindowSource: source }), { contextWindow: 272000, contextWindowSource: source });
  });
  await check('Real discover/add routes persist automatic/default values in file-backed KV', async () => {
    await seed();
    const discovered = await call('providers/discover', { id: provider.id }); assert.equal(discovered.status, 200); assert.equal(discovered.value.ok, true);
    const rows = discovered.value.models;
    assert.equal(rows.find(m => m.id === 'auto-128k').contextWindow, 128000);
    assert.equal(rows.find(m => m.id === 'auto-nested').contextWindow, 65536);
    assert.equal(rows.find(m => m.id === 'no-window').contextWindow, 128000);
    assert.equal(rows.find(m => m.id === 'invalid-window').contextWindowSource, 'default');
    const saved = await call('models/add', { providerId: provider.id, models: rows }); assert.equal(saved.status, 200);
    const disk = JSON.parse(JSON.parse(readFileSync(storagePath))[CONFIG_KEY]);
    assert.equal(disk.models.find(m => m.model === 'auto-128k').contextWindowSource, 'upstream');
    assert.equal(disk.models.find(m => m.model === 'no-window').contextWindow, 128000);
    assert.equal(disk.models.find(m => m.model === 'no-window').contextWindowSource, 'default');
  });
  await check('Clearing memory and reopening persisted storage retains both values and sources', async () => {
    env.KV = new FileKV(storagePath); invalidateCaches();
    const state = await call('state'); assert.equal(state.status, 200);
    assert.equal(state.value.config.models.find(m => m.model === 'auto-128k').contextWindow, 128000);
    assert.equal(state.value.config.models.find(m => m.model === 'no-window').contextWindowSource, 'default');
  });
  await check('Manual edit saves numerically, survives refresh and overrides stale automatic source', async () => {
    const old = (await call('state')).value.config.models.find(m => m.model === 'auto-128k');
    let result = await call('models/save', { model: { ...old, contextWindow: 96000, contextWindowSource: 'manual' } }); assert.equal(result.status, 200);
    env.KV = new FileKV(storagePath); invalidateCaches();
    const edited = (await call('state')).value.config.models.find(m => m.id === old.id);
    assert.equal(edited.contextWindow, 96000); assert.equal(edited.contextWindowSource, 'manual');
    result = await call('models/save', { model: { id: old.id, contextWindow: 64000, contextWindowSource: 'upstream' } });
    assert.equal(result.value.model.contextWindowSource, 'upstream');
    result = await call('models/save', { model: { id: old.id, alias: 'renamed-context' } });
    assert.equal(result.value.model.contextWindow, 64000); assert.equal(result.value.model.contextWindowSource, 'upstream');
  });
  await check('Bad add/edit/import values fail atomically; duplicate discovery leaves manual edit intact', async () => {
    const disk = readFileSync(storagePath, 'utf8');
    const old = (await call('state')).value.config.models[0];
    for (const value of [null, false, {}, [], 0, -1, 1.1, 10000001, '128k']) {
      assert.equal((await call('models/save', { model: { id: old.id, contextWindow: value } })).status, 400);
      assert.equal((await call('models/add', { providerId: provider.id, models: [{ id: 'invalid-new', contextWindow: value }] })).status, 400);
      const invalid = (await call('export')).value.config; invalid.models[0].contextWindow = value;
      assert.equal((await call('import', { config: invalid })).status, 400);
    }
    assert.equal(readFileSync(storagePath, 'utf8'), disk);
    const before = old.contextWindow;
    await call('models/add', { providerId: provider.id, models: [{ id: old.model, contextWindow: 88888, contextWindowSource: 'upstream' }] });
    assert.equal((await call('state')).value.config.models.find(m => m.id === old.id).contextWindow, before);
  });
  await check('Import/export and generated Pages worker return identical context metadata', async () => {
    const exported = (await call('export')).value.config;
    assert.equal((await call('import', { config: exported })).status, 200);
    const moduleState = (await call('state')).value.config.models;
    const bundleState = (await call('state', undefined, bundledGateway)).value.config.models;
    assert.deepEqual(bundleState.map(m => [m.model, m.contextWindow, m.contextWindowSource]), moduleState.map(m => [m.model, m.contextWindow, m.contextWindowSource]));
    const key = (await call('keys/create', { name: 'context-test-only' })).value.key;
    await call('state', undefined, bundledGateway); // Refresh this independent bundle's key cache.
    for (const worker of [gateway, bundledGateway]) {
      const response = await worker.fetch(new Request('https://context-local.invalid/v1/models', { headers: { authorization: 'Bearer ' + key } }), env, ctx);
      assert.equal(response.status, 200); const payload = await response.json();
      assert.ok(payload.data.every(m => Number.isInteger(m.context_length) && m.context_length === m.gateway.context_window));
      assert.ok(payload.data.some(m => m.gateway.context_window_source === 'default' && m.context_length === 128000));
    }
  });
  await check('Missing and previous defaults become 128000 while explicit values survive read/save', async () => {
    const legacy = fixture([model('legacy', undefined), model('previous-default', 272000, 'default'), model('manual-272k', 272000, 'manual'), model('upstream-272k', 272000, 'upstream')]);
    delete legacy.models[0].contextWindow; delete legacy.models[0].contextWindowSource;
    await env.KV.put(CONFIG_KEY, JSON.stringify(legacy)); invalidateCaches();
    const rows = (await call('state')).value.config.models;
    assert.deepEqual(rows.map(m => [m.contextWindow, m.contextWindowSource]), [[128000, 'default'], [128000, 'default'], [272000, 'manual'], [272000, 'upstream']]);
    const added = await call('models/add', { providerId: provider.id, models: [{ id: 'manual-missing' }] }); assert.equal(added.status, 200);
    const disk = JSON.parse(JSON.parse(readFileSync(storagePath))[CONFIG_KEY]);
    assert.deepEqual(disk.models.map(m => [m.contextWindow, m.contextWindowSource]), [[128000, 'default'], [128000, 'default'], [272000, 'manual'], [272000, 'upstream'], [128000, 'default']]);
  });
  await check('Workers AI catalog uses declared properties without running inference', async () => {
    let runs = 0;
    const native = { ...provider, id: 'native', type: 'workers-ai', transport: 'workers_ai' };
    const result = await discoverModels(native, { env: { AI: { async run() { runs++; throw new Error('forbidden'); }, async models() { return [
      { name: '@cf/mock/known', task: { name: 'Text Generation' }, properties: [{ property_id: 'uuid', name: 'Context Length', value: '32768' }] },
      { name: '@cf/mock/default', task: 'Text Generation' },
    ]; } } } });
    assert.equal(runs, 0); assert.equal(result.ok, true);
    assert.equal(result.models.find(m => m.id.endsWith('/known')).contextWindow, 32768);
    assert.equal(result.models.find(m => m.id.endsWith('/default')).contextWindow, 128000);
  });
  const registryId = 'gpt-6.1-sol';
  const registryModel = { id: registryId, canonical_model_id: 'openai/' + registryId, limit: { context: 1050000, input: 922000, output: 128000 } };
  const registryFixture = { openai: { id: 'openai', models: { [registryId]: registryModel } } };
  await check('Exact endpoints keep full context; only unambiguous publisher fallback caps GPT', async () => {
    const index = indexContextRegistry(registryFixture);
    const exact = matchContextRegistry(index, {baseUrl:'https://api.openai.com/v1/'}, registryId, 1);
    assert.equal(exact.value, 1050000); assert.equal(exact.match, 'provider');
    const fallback = matchContextRegistry(index, {...provider, type:'openai'}, registryId, 1);
    assert.equal(fallback.value, 272000); assert.equal(fallback.context, 1050000); assert.equal(fallback.input, 922000);
    assert.equal(matchContextRegistry(index, provider, registryId + '-made-up', 1), null);
    assert.equal(matchContextRegistry(index, { transport: 'workers_ai' }, registryId, 1), null);
    const ambiguous = indexContextRegistry({...registryFixture, other:{id:'other',models:{[registryId]:{...registryModel,canonical_model_id:'other/'+registryId}}}});
    assert.equal(matchContextRegistry(ambiguous, provider, registryId, 1), null);
  });
  await check('Registry TTL, 304 and stale-on-error preserve validated metadata without credentials', async () => {
    const savedFetch = globalThis.fetch, savedNow = Date.now, reader = createContextRegistryReader();
    let now = Date.now(), requests = 0, sent = [];
    try {
      Date.now = () => now;
      globalThis.fetch = async (url,opts) => { assert.equal(opts.redirect, 'manual'); sent.push([url, opts.headers]); requests++; return requests === 1 ? Response.json(registryFixture,{headers:{etag:'"v1"'}}) : requests === 2 ? new Response(null,{status:304}) : Response.json({error:'bad'}); };
      const first = await reader(); assert.equal((await reader()).index, first.index); assert.equal(requests,1);
      now += 7*3600000; assert.equal((await reader()).index,first.index); assert.equal(requests,2);
      now += 7*3600000; assert.equal((await reader()).updatedAt, now - 7*3600000); assert.equal((await reader()).index,first.index); assert.equal(requests,3);
      assert.deepEqual(sent[0],['https://models.dev/api.json',{}]); assert.deepEqual(sent[1][1],{'If-None-Match':'"v1"'});
    } finally { Date.now = savedNow; globalThis.fetch = savedFetch; }
  });
  await check('Discover, save, refresh preview and Pages readback keep reference separate from manual limit', async () => {
    const savedFetch = globalThis.fetch; let registryCalls = 0;
    try {
      await seed(); globalThis.fetch = async (url,opts) => {
        if (String(url) === provider.baseUrl + '/models') return Response.json({data:[{id:registryId},{id:'explicit',context_length:42000},{id:'unknown'}]});
        assert.equal(String(url),'https://models.dev/api.json'); assert.deepEqual(opts.headers,{}); registryCalls++; return Response.json(registryFixture);
      };
      const {value:{models:rows}} = await call('providers/discover',{id:provider.id,includeContextReferences:true});
      const picked = rows.find(m=>m.id===registryId);
      assert.equal(picked.contextWindow,272000); assert.equal(rows.find(m=>m.id==='explicit').contextWindowSource,'upstream'); assert.equal(rows.find(m=>m.id==='unknown').contextWindow,128000);
      const added = (await call('models/add',{providerId:provider.id,models:[picked]})).value.models[0]; assert.equal(added.contextReference.context,1050000);
      await call('models/save',{model:{id:added.id,contextWindow:128000,contextWindowSource:'manual'}});
      const before = readFileSync(storagePath,'utf8'); const preview = await call('models/context-reference',{id:added.id});
      assert.equal(preview.value.reference.value,272000); assert.equal(readFileSync(storagePath,'utf8'),before); assert.equal(registryCalls,1);
      const saved = (await call('state',undefined,bundledGateway)).value.config.models[0];
      assert.equal(saved.contextWindow,128000); assert.equal(saved.contextWindowSource,'manual'); assert.equal(saved.contextReference.source,'models.dev');
      const adopted = (await call('models/save',{model:{id:added.id,contextWindow:272000,contextWindowSource:'models.dev',contextReference:preview.value.reference}})).value.model;
      assert.equal(adopted.contextWindowSource,'models.dev'); assert.equal(adopted.contextReference.context,1050000);
      const renamed = (await call('models/save',{model:{id:added.id,model:'different'}})).value.model; assert.equal(renamed.contextWindowSource,'default'); assert.equal(renamed.contextReference,undefined);
    } finally { globalThis.fetch = savedFetch; }
  });
  await check('Agent reads the saved metadata and fits each fallback candidate independently', async () => {
    await seed([model('large', 50000), model('small', 4000), model('disabled', 1)]);
    const cfg = await loadConfig(env); cfg.models[2].enabled = false; await saveConfig(env, cfg);
    const channel = buildFetchChat(env, { model: 'large' }); assert.equal(await channel.contextWindowPromise, 50000);
    const info = await agentFeatures(env); assert.equal(info.models.find(m => m.id === 'small').contextWindow, 4000);
    const messages = [{ role: 'system', content: 'keep me' }, { role: 'user', content: 'old'.repeat(1500) }, { role: 'assistant', content: 'old answer' },
      { role: 'user', content: 'new question' }];
    const snapshot = structuredClone(messages), received = [];
    globalThis.fetch = async (_url, options) => { const body = JSON.parse(options.body); received.push(body); return received.length === 1 ? new Response('busy', { status: 503 }) : new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }); };
    const response = await channel({ messages }); assert.equal(response.content, 'ok'); assert.equal(received.length, 2);
    assert.equal(received[0].messages.length, 4); assert.deepEqual(received[1].messages, [messages[0], messages[3]]);
    assert.deepEqual(messages, snapshot); assert.ok(received.every(b => b.contextWindow === undefined && b.context_window === undefined));
  });
  await check('Single overlong turn/output reserve is rejected before inference without cooling the model', async () => {
    await seed([model('small', 512)]); let calls = 0;
    globalThis.fetch = async () => { calls++; return Response.json(completion); };
    const cfg = await loadConfig(env);
    for (const body of [{ model: 'small', messages: [{ role: 'user', content: 'x'.repeat(600) }] }, { model: 'small', messages: [{ role: 'user', content: 'hi' }], max_tokens: 600 }]) {
      const rejected = await runChain({ env, config: cfg, body, path: 'chat/completions', agentContext: true });
      assert.equal(rejected.reason, 'context_window_exceeded'); assert.equal(chainFailureResponse(rejected).status, 400);
    }
    assert.equal(calls, 0); assert.equal(getCooldown('small'), null);
    const body = { model: 'small', messages: [{ role: 'user', content: 'x'.repeat(600) }] };
    const external = await runChain({ env, config: cfg, body, path: 'chat/completions' });
    assert.equal(external.ok, true); assert.equal(calls, 1); await external.res.text();
  });
  await check('Trimming keeps instructions and complete tool turns, counting tool schemas in the input budget', async () => {
    const messages = [{ role: 'system', content: 'system' }, { role: 'user', content: 'x'.repeat(2000) },
      { role: 'assistant', content: '', tool_calls: [{ id: 'tool1', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'tool1', content: 'old result' }, { role: 'developer', content: 'instructions must stay' },
      { role: 'user', content: 'latest' }];
    const fitted = fitAgentContext({ messages }, 1000); assert.deepEqual(fitted.messages.map(m => m.role), ['system', 'developer', 'user']);
    assert.equal(fitAgentContext({ messages, tools: [{ description: 't'.repeat(1000) }] }, 1000), null);
    assert.equal(contextCharBudget(1000, 96000), 800); assert.equal(contextCharBudget(128000, 96000), 96000);
    assert.equal(contextCharBudget(0, 96000), 96000);
  });
  await check('Shared Agent loop and actual session resolve metadata without undefined runtime bindings', async () => {
    const captured = [];
    const history = [{ role: 'user', content: 'old'.repeat(600) }, { role: 'assistant', content: 'answer' }];
    const result = await runAgentTurn({ history, userText: 'new question', contextWindow: 1000, emit() {}, async fetchChat({ messages }) { captured.push(messages); return { content: 'ok', toolCalls: [], complete: true }; }, async execTool() { throw new Error('unexpected'); } });
    assert.equal(result.ok, true); assert.equal(captured[0].length, 2);
    // Match the DO test host: replace only the Worker superclass, use real SQLite.
    const require = createRequire(import.meta.url);
    const { DatabaseSync } = require('node:sqlite');
    const sessionUrl = new URL('../src/agent/do/session.js', import.meta.url);
    const source = readFileSync(sessionUrl, 'utf8').replace("import { DurableObject } from 'cloudflare:workers';", 'class DurableObject {}')
      .replace(/from '(\.\.[^']+)'/g, (_m, relative) => 'from ' + JSON.stringify(new URL(relative, sessionUrl).href));
    const { AgentSession } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
    const database = new DatabaseSync(':memory:'), storage = new Map();
    const state = { id: { name: 'context-session' }, getWebSockets: () => [], storage: { sql: { exec(sql, ...args) { const statement = database.prepare(sql); return { toArray() { if (statement.columns().length) return statement.all(...args); statement.run(...args); return []; } }; } },
      async get(k) { return storage.get(k); }, async put(k, v) { storage.set(k, v); }, async delete(k) { storage.delete(k); }, async deleteAlarm() {}, async setAlarm() {} } };
    // sql writes in the actual DO happen immediately, not on toArray().
    state.storage.sql.exec = (sql, ...args) => { const statement = database.prepare(sql); if (statement.columns().length) return { toArray: () => statement.all(...args) }; statement.run(...args); return { toArray: () => [] }; };
    const settingsDb = { prepare(sql) { return { async all() { return { results: [] }; }, bind() { return { async run() {} }; } }; } };
    await seed([model('session-model', 20000)]);
    env.DB = settingsDb; env.WORKSPACE = { async get() { return null; }, async list() { return { objects: [], truncated: false }; } };
    globalThis.fetch = async () => new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: 'session ok' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    const session = new AgentSession(state, env), events = [];
    const done = await session.runTurn('test context wiring', event => events.push(event));
    assert.equal(done.ok, true, done.error); assert.ok(events.some(e => e.type === 'turn_done' && e.ok));
    assert.equal(database.prepare("SELECT content FROM messages WHERE role='assistant' ORDER BY seq DESC LIMIT 1").get().content, 'session ok');
    database.close();
  });
} finally { globalThis.fetch = originalFetch; }
console.log(`Context windows: ${passed} groups passed; persisted self-check KV: ${storagePath}`);
