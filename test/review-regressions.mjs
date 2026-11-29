// Regression contracts from the source review. No real network, credentials or cloud writes.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import gateway from '../src/index.js';
import { CONFIG_KEY, KEYS_KEY, DEFAULT_SETTINGS, loadConfig, loadKeys, saveConfig, saveKeys, invalidateCaches } from '../src/lib/config.js';
import { createSession } from '../src/lib/auth.js';
import { buildCandidates, clearAllFailures } from '../src/lib/chain.js';
import { runChain, chainFailureResponse } from '../src/lib/proxy.js';
import { readBoundedResponse } from '../src/lib/http.js';
import { discoverModels, normalizeModelList } from '../src/lib/discovery.js';
import { contextWindowFromMetadata, DEFAULT_CONTEXT_WINDOW } from '../src/lib/context-window.js';

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log('  ✓ ' + name); };
class KV {
  values = new Map(); writes = 0; failed = '';
  async get(key, options) { if (this.failed === key) throw new Error('private storage failure'); const v = this.values.get(key); return v === undefined ? null : options?.type === 'json' ? JSON.parse(v) : v; }
  async put(key, value) { if (this.failed === 'write') throw new Error('write failed'); this.writes++; this.values.set(key, value); }
}
const env = { KV: new KV(), admin_password: 'regression-local', SILENCE_ERRORS: '1' };
const cookie = 'gw_session=' + encodeURIComponent(await createSession(env));
const provider = { id: 'p', name: 'HTTP', transport: 'http', baseUrl: 'https://mock.invalid/v1', apiKey: 'mock', enabled: true };
const model = (id, kind) => ({ id, alias: id, model: id, providerId: 'p', kind, enabled: true });
const fixture = () => ({ providers: [provider], models: [model('chat','chat'), model('embed','embedding'),model('image','image')], defaultModel: 'chat', settings: { ...DEFAULT_SETTINGS, strictModelRouting: true, maxAttempts: 2, trackUsage: false } });
async function seed() { env.KV.failed = ''; invalidateCaches(); return saveConfig(env, fixture()); }
async function call(action, payload, raw = false, method) {
  return gateway.fetch(new Request('https://test.invalid/admin/api/' + action, { method: method || (payload === undefined ? 'GET' : 'POST'), headers: { cookie, 'content-type': 'application/json' }, ...(payload === undefined ? {} : { body: raw ? payload : JSON.stringify(payload) }) }), env, { waitUntil() {} });
}
await check('Config read failure rejects mutation and preserves stored models', async () => {
  await seed(); const before = env.KV.values.get(CONFIG_KEY), writes = env.KV.writes;
  env.KV.failed = CONFIG_KEY;
  const r = await call('providers/save', { provider: { name: 'new', baseUrl: 'https://new.invalid', apiKey: 'mock' } });
  assert.equal(r.status, 503); assert.equal(env.KV.values.get(CONFIG_KEY), before); assert.equal(env.KV.writes, writes);
  assert.doesNotMatch(await r.text(), /private/); env.KV.failed = '';
});
await check('Key read failure never clears previous keys or creates a replacement list', async () => {
  await seed(); await saveKeys(env, [{ id: 'old-key', name: 'old', hash: 'mock' }]);
  const before = env.KV.values.get(KEYS_KEY), writes = env.KV.writes;
  invalidateCaches(); env.KV.failed = KEYS_KEY;
  const r = await call('keys/create', { name: 'new' });
  assert.equal(r.status, 503); assert.equal(env.KV.values.get(KEYS_KEY), before); assert.equal(env.KV.writes, writes); env.KV.failed = '';
});
await check('Absent configuration is valid; corrupted shapes fail closed', async () => {
  const empty = { KV: new KV() }; invalidateCaches(); assert.deepEqual((await loadConfig(empty)).models, []);
  for (const value of [[], 'bad', { models: [null] }, { providers: false }, { settings: [] }]) {
    env.KV.values.set(CONFIG_KEY, JSON.stringify(value)); invalidateCaches(); await assert.rejects(loadConfig(env), { code: 'config_read_failed' });
  }
});
await check('Returned config is isolated from cache and failed persistence cannot poison it', async () => {
  await seed(); const local = await loadConfig(env); local.models = []; env.KV.failed = 'write';
  await assert.rejects(saveConfig(env, local)); env.KV.failed = '';
  assert.equal((await loadConfig(env)).models.length, 3);
});
await check('Malformed/null/array bodies and wrong method do not alter settings', async () => {
  await seed(); const before = env.KV.values.get(CONFIG_KEY);
  for (const raw of ['{"settings":', 'null', '[]', '{"settings":null}', '{"settings":[]}', '{}']) {
    const r = await call('settings/save', raw, true); assert.equal(r.status, 400, raw);
    assert.equal(env.KV.values.get(CONFIG_KEY), before);
  }
  const wrong = await call('settings/save', undefined, false, 'GET'); assert.equal(wrong.status, 405); assert.equal(env.KV.values.get(CONFIG_KEY), before);
});
await check('Partial settings preserve omitted fields; wrong numeric/bool types rejected', async () => {
  await seed(); let r = await call('settings/save', { settings: { maxAttempts: 3 } }); assert.equal(r.status, 200);
  const settings = (await loadConfig(env,{fresh:true})).settings;
  assert.equal(settings.strictModelRouting, true); assert.equal(settings.trackUsage, false); assert.equal(settings.maxAttempts,3);
  for (const settings of [{ maxAttempts:'3' }, { strictModelRouting:'false' }, { bogus:true }]) {
    r = await call('settings/save',{settings}); assert.equal(r.status,400);
  }
});
await check('Stale page revision is rejected without losing the newer change', async () => {
  await seed(); const state = await (await call('state')).json(); const old = state.config.revision;
  let r = await call('settings/save', { expectedRevision:old,settings:{ maxAttempts:4 } }); assert.equal(r.status,200);
  r = await call('settings/save', { expectedRevision:old,settings:{ maxAttempts:8 } }); assert.equal(r.status,409);
  assert.equal((await loadConfig(env,{fresh:true})).settings.maxAttempts,4);
});
await check('Upstream model metadata auto-fills known context fields and defaults unknown models', async () => {
  const rows=normalizeModelList({data:[
    {id:'openrouter',context_length:128000},
    {id:'nested',top_provider:{context_window:64000}},
    {id:'unknown'},
  ]});
  assert.equal(rows.find((item) => item.id === 'openrouter').contextWindow,128000);
  assert.equal(rows.find((item) => item.id === 'nested').contextWindow,64000);
  assert.equal(rows.find((item) => item.id === 'unknown').contextWindow,128000);
  assert.equal(rows.find((item) => item.id === 'unknown').contextWindowSource,'default');
  const original=globalThis.fetch;
  globalThis.fetch=async()=>Response.json({data:[{id:'openrouter',context_length:128000},{id:'unknown'}]});
  try {
    const result=await discoverModels(provider,{env:{}});
    assert.equal(result.models[0].contextWindow,128000);assert.equal(result.models[0].contextWindowSource,'upstream');
    assert.equal(result.models[1].contextWindow,DEFAULT_CONTEXT_WINDOW);assert.equal(result.models[1].contextWindowSource,'default');
  } finally {globalThis.fetch=original;}
});
await check('Model matching stays within endpoint kind, including strict/auto/empty sets', async () => {
  const cfg = fixture();
  for (const embedding of [true,false]) {
    const incompatible = buildCandidates(cfg, embedding ? 'chat' : 'embed', { embedding }); assert.equal(incompatible.incompatibleModel,true); assert.deepEqual(incompatible.list,[]);
    const result = await runChain({ env:{}, config:cfg, body:{model:embedding?'chat':'embed',messages:[]}, path:embedding?'embeddings':'chat/completions',embedding });
    assert.equal(chainFailureResponse(result).status,400);
  }
  assert.deepEqual(buildCandidates(cfg,'auto').list.map(m=>m.kind),['chat']);
  assert.deepEqual(buildCandidates(cfg,'auto',{embedding:true}).list.map(m=>m.kind),['embedding']);
  assert.deepEqual(buildCandidates({...cfg,models:[]},'auto').list,[]);
});
const encode = s => new TextEncoder().encode(s);
const stream = parts => new ReadableStream({start(c){for(const part of parts)c.enqueue(encode(part));c.close();}});
const originalFetch=globalThis.fetch;
try {
  await check('First SSE error may span arbitrary transport chunks and still fall back', async () => {
    clearAllFailures(); let count=0;
    globalThis.fetch=async()=>++count===1?new Response(stream(['data: {"err','or":{"message":"bad"}}\r','\n\r\n']),{headers:{'content-type':'text/event-stream'}}):new Response(stream(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n','data: [DONE]\n\n']));
    const cfg=fixture();cfg.models=[model('one','chat'),model('two','chat')];cfg.settings={...DEFAULT_SETTINGS,cooldownSeconds:0};
    const result=await runChain({env:{},config:cfg,body:{model:'auto',messages:[],stream:true},path:'chat/completions'});
    assert.equal(result.model.id,'two');assert.equal(count,2);assert.match(await new Response(result.body).text(),/ok/);
  });
  await check('SSE comments, role-only records and multiline error JSON do not hide initial failure', async () => {
    clearAllFailures(); let count=0;
    globalThis.fetch=async()=>++count===1?new Response(stream([': keepalive\n\n','data: {"choices":[{"delta":{"role":"assistant","content":""}}]}\n\n','data: {\ndata: "error": {"message": "bad"}\ndata: }\n\n'])):new Response(stream(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n','data: [DONE]\n\n']));
    const cfg=fixture();cfg.models=[model('one','chat'),model('two','chat')];cfg.settings={...DEFAULT_SETTINGS,cooldownSeconds:0};
    const result=await runChain({env:{},config:cfg,body:{model:'auto',messages:[],stream:true},path:'chat/completions'});
    assert.equal(result.model.id,'two');assert.equal(count,2);await new Response(result.body).text();
  });
  await check('HTTP error prefix is bounded and cancels the remaining body', async () => {
    clearAllFailures();let bytes=0,cancelled=false;
    globalThis.fetch=async()=>new Response(new ReadableStream({pull(c){bytes+=1000;c.enqueue(new Uint8Array(1000).fill(65));},cancel(){cancelled=true;}},{highWaterMark:0}),{status:400});
    const cfg=fixture();cfg.models=[model('chat','chat')];
    const result=await runChain({env:{},config:cfg,body:{model:'chat',messages:[]},path:'chat/completions'});
    assert.equal(result.ok,false);assert.equal(cancelled,true);assert.ok(bytes<=2000);
  });
  await check('HTTP catalog responses use a byte bound instead of unbounded text()', async () => {
    let cancelled=false;
    globalThis.fetch=async()=>new Response(new ReadableStream({pull(c){c.enqueue(new Uint8Array(1_048_576).fill(65));},cancel(){cancelled=true;}},{highWaterMark:0}));
    const result=await discoverModels(provider);assert.equal(result.ok,false);assert.equal(cancelled,true);
  });
} finally {globalThis.fetch=originalFetch;}
await check('Bounded reader enforces body deadline and cancels stalled body', async () => {
  let cancelled=false;
  const response=new Response(new ReadableStream({cancel(){cancelled=true;}},{highWaterMark:0}));
  await assert.rejects(readBoundedResponse(response,{timeoutMs:5}),{code:'upstream_body_timeout'});assert.equal(cancelled,true);
});
await check('Build always emits a matching deterministic ZIP', async () => {
  const bundle=readFileSync(new URL('../dist/_worker.js',import.meta.url));
  const zip=readFileSync(new URL('../dist/_worker.zip',import.meta.url));
  const nameLength=zip.readUInt16LE(26),extraLength=zip.readUInt16LE(28),size=zip.readUInt32LE(18),start=30+nameLength+extraLength;
  assert.equal(zip.subarray(30,30+nameLength).toString(),'_worker.js');
  assert.deepEqual(inflateRawSync(zip.subarray(start,start+size)),bundle);
  await import('../build.mjs?repeat-build=' + crypto.randomUUID());
  assert.deepEqual(readFileSync(new URL('../dist/_worker.zip',import.meta.url)),zip);
  assert.deepEqual(readFileSync(new URL('../dist/_worker.js',import.meta.url)),bundle);
});
console.log(`Review regressions: ${passed} groups passed.`);
