// 内嵌 Agent 的模型通道测试：buildFetchChat 的内嵌分支（直调 runChain）。
// 覆盖：工具调用往返、内容+usage 记账（虚拟密钥「内置 Agent」）、模型别名映射、
// 链路故障转移、全链失败报错、空配置报错。
// 运行：node test/agent-embed.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createSession } from '../src/agent/lib/auth.js';
import { buildFetchChat } from '../src/agent/lib/fetchchat.js';
import { pendingUsageEvents } from '../src/lib/usage.js';
import { invalidateCaches } from '../src/lib/config.js';

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) {
    pass++;
    console.log('  ✓ ' + name);
  } else {
    fail++;
    console.log('  ✗ ' + name + (extra ? '  → ' + extra : ''));
  }
}

const enc = new TextEncoder();
function sseResponse(lines) {
  const body = new ReadableStream({
    start(c) {
      for (const l of lines) c.enqueue(enc.encode(l + '\n'));
      c.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}
const chunk = (delta, finish = null, usage = null) => ({
  choices: [{ delta, finish_reason: finish, index: 0 }],
  ...(usage ? { usage } : {}),
});

class MemKV {
  constructor() {
    this.m = new Map();
  }
  async get(key, opts) {
    const v = this.m.get(key);
    if (v === undefined) return null;
    return opts && opts.type === 'json' ? JSON.parse(v) : v;
  }
  async put(key, value) {
    this.m.set(key, String(value));
  }
}

function configWith(models, providers) {
  return {
    version: 1,
    providers,
    models,
    defaultModel: models.length ? models[0].id : '',
    settings: {},
    updatedAt: Date.now(),
  };
}
const provider = (id, baseUrl) => ({ id, name: id, type: 'custom', baseUrl, apiKey: 'k-' + id, authStyle: 'bearer', enabled: true });
const model = (id, providerId, alias, upstream) => ({
  id,
  providerId,
  model: upstream,
  alias,
  enabled: true,
  kind: 'chat',
  caps: {},
  dropParams: [],
  paramOverrides: {},
  createdAt: Date.now(),
});

function envWith(config) {
  // loadConfig 有模块级 30s 缓存（进程内全局一份），用例之间必须清掉，
  // 否则上一个用例的配置会串进下一个用例。
  invalidateCaches();
  const KV = new MemKV();
  KV.put('gw:config', JSON.stringify(config));
  return { KV };
}

// ---------- 上游模拟 ----------

const realFetch = globalThis.fetch;
let upstreamCalls = [];
function mockUpstream(handler) {
  upstreamCalls = [];
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    if (!url.includes('upstream.test')) return realFetch(input, init);
    upstreamCalls.push({ url, headers: new Headers(init && init.headers), body: init && init.body ? JSON.parse(init.body) : null });
    return handler(url, init);
  };
}

const SETTINGS = { model: 'auto', trackUsage: true };

console.log('\n[1] 工具调用往返 + 别名映射');
{
  const env = envWith(
    configWith([model('m1', 'p1', 'gw-mock', 'upstream-real-model')], [provider('p1', 'http://upstream.test/v1')])
  );
  mockUpstream(() =>
    sseResponse([
      'data: ' + JSON.stringify(chunk({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'workspace_write', arguments: '{"path":"a.md"}' } }] })),
      'data: ' + JSON.stringify(chunk({}, 'tool_calls')),
      'data: [DONE]',
    ])
  );
  const fetchChat = buildFetchChat(env, SETTINGS);
  const parsed = await fetchChat({
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'workspace_write', parameters: {} } }],
  });
  ok('工具调用被解析', parsed.toolCalls.length === 1 && parsed.toolCalls[0].function.name === 'workspace_write', JSON.stringify(parsed));
  ok('别名映射成上游模型名', upstreamCalls[0].body.model === 'upstream-real-model', upstreamCalls[0].body.model);
  ok('tools 参数原样透传', Array.isArray(upstreamCalls[0].body.tools) && upstreamCalls[0].body.tools.length === 1);
  ok('流式开关打开', upstreamCalls[0].body.stream === true);
}

console.log('\n[模型切换] 已保存别名优先于网关默认模型，路由策略不变');
{
  const config = configWith(
    [model('switch-default', 'switch-provider', 'default-alias', 'default-upstream'),
      model('switch-picked', 'switch-provider', 'picked-alias', 'picked-upstream')],
    [provider('switch-provider', 'http://upstream.test/v1')]
  );
  const env = envWith(config);
  const success = () => sseResponse(['data: ' + JSON.stringify(chunk({ content: '已切换' })), 'data: [DONE]']);
  mockUpstream(success);
  await buildFetchChat(env, { ...SETTINGS, model: 'picked-alias' })({ messages: [{ role: 'user', content: '使用选中模型' }] });
  ok('选择非默认别名后实际请求对应上游模型', upstreamCalls.length === 1 && upstreamCalls[0].body.model === 'picked-upstream');
  mockUpstream(success);
  await buildFetchChat(env, { ...SETTINGS, model: 'auto' })({ messages: [{ role: 'user', content: '跟随默认链' }] });
  ok('切回 auto 后实际请求网关默认模型', upstreamCalls.length === 1 && upstreamCalls[0].body.model === 'default-upstream');
  mockUpstream((_url, init) => JSON.parse(init.body).model === 'picked-upstream' ? new Response('临时失败', { status: 500 }) : success());
  await buildFetchChat(env, { ...SETTINGS, model: 'picked-alias' })({ messages: [{ role: 'user', content: '保留故障转移' }] });
  ok('选中模型失败仍遵循网关故障转移策略', upstreamCalls.map((call) => call.body.model).join(',') === 'picked-upstream,default-upstream');
}

console.log('\n[2] 内容 + usage 记账（虚拟密钥「内置 Agent」）');
{
  const before = pendingUsageEvents();
  const env = envWith(
    configWith([model('m1', 'p1', 'gw-mock', 'upstream-real-model')], [provider('p1', 'http://upstream.test/v1')])
  );
  mockUpstream(() =>
    sseResponse([
      'data: ' + JSON.stringify(chunk({ content: '你好' })),
      'data: ' + JSON.stringify(chunk({}, 'stop', { prompt_tokens: 11, completion_tokens: 7 })),
      'data: [DONE]',
    ])
  );
  const fetchChat = buildFetchChat(env, SETTINGS);
  const parsed = await fetchChat({ messages: [{ role: 'user', content: 'hi' }] });
  ok('内容增量解析', parsed.content === '你好');
  ok('usage 解析', parsed.usage && parsed.usage.prompt === 11 && parsed.usage.completion === 7, JSON.stringify(parsed.usage));
  ok('用量记账落账（内置 Agent）', pendingUsageEvents() > before, 'delta=' + (pendingUsageEvents() - before));
}

console.log('\n[3] 链路故障转移');
{
  const env = envWith(
    configWith(
      [model('m1', 'p1', 'dead', 'dead-model'), model('m2', 'p2', 'alive', 'alive-model')],
      [provider('p1', 'http://upstream.test/v1/dead'), provider('p2', 'http://upstream.test/v1/alive')]
    )
  );
  mockUpstream((url) => {
    if (url.includes('/dead/')) return new Response('boom', { status: 500 });
    return sseResponse(['data: ' + JSON.stringify(chunk({ content: '活的' })), 'data: ' + JSON.stringify(chunk({}, 'stop')), 'data: [DONE]']);
  });
  const fetchChat = buildFetchChat(env, SETTINGS);
  const parsed = await fetchChat({ messages: [{ role: 'user', content: 'hi' }] });
  ok('第一个失败后第二个接住', parsed.content === '活的', JSON.stringify(parsed));
  ok('确实尝试了两个上游', upstreamCalls.length === 2, 'calls=' + upstreamCalls.length);
  ok('第二个用的是 alive 模型名', upstreamCalls[1].body.model === 'alive-model');
}

console.log('\n[4] 失败路径');
{
  const envAll = envWith(
    configWith([model('m1', 'p1', 'dead', 'dead-model')], [provider('p1', 'http://upstream.test/v1')])
  );
  mockUpstream(() => new Response('nope', { status: 503 }));
  const fetchChatAll = buildFetchChat(envAll, SETTINGS);
  let threw = '';
  try {
    await fetchChatAll({ messages: [{ role: 'user', content: 'hi' }] });
  } catch (e) {
    threw = e.message;
  }
  ok('全链失败抛可读错误', threw.includes('所有已配置的模型都调用失败'), threw);

  const envEmpty = envWith(configWith([], []));
  mockUpstream(() => new Response('x', { status: 200 }));
  const fetchChatEmpty = buildFetchChat(envEmpty, SETTINGS);
  threw = '';
  try {
    await fetchChatEmpty({ messages: [{ role: 'user', content: 'hi' }] });
  } catch (e) {
    threw = e.message;
  }
  ok('空配置抛引导错误', threw.includes('没有任何可用模型'), threw);
}

console.log('\n[5] 内嵌 Agent 继承网关客户端指纹');
{
  const config = configWith([model('m-profile', 'p-profile', 'profile', 'upstream-profile')], [provider('p-profile', 'http://upstream.test/v1')]);
  config.settings.upstreamClientProfile = 'codex';
  mockUpstream(() => sseResponse(['data: ' + JSON.stringify(chunk({ content: 'fingerprint' })), 'data: [DONE]']));
  const parsed = await buildFetchChat(envWith(config), SETTINGS)({ messages: [{ role: 'user', content: 'ping' }] });
  const headers = upstreamCalls[0].headers;
  ok('内嵌 runChain → forwardOnce 带 Codex 档案', parsed.content === 'fingerprint' && headers.get('user-agent') === 'codex_cli_rs/0.172.0 (Linux; x64)' && headers.get('originator') === 'codex_cli_rs' && headers.get('version') === '0.172.0');
}

console.log('\n[6] 会话模型持久化：Worker 路由 → DO → 网关');
{
  // Node 中仅替换平台基类，运行真实路由、DO、SQLite 语句与模型调用；上游仍用桩。
  function importWorker(path, platformImport, replacement) {
    const url = new URL(path, import.meta.url);
    const source = readFileSync(url, 'utf8').replace(platformImport, replacement)
      .replace(/from '(\.[^']+)'/g, (_, specifier) => 'from ' + JSON.stringify(new URL(specifier, url).href));
    return import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
  }
  const { AgentSession } = await importWorker('../src/agent/do/session.js', "import { DurableObject } from 'cloudflare:workers';", 'class DurableObject {}');
  const { handleAgent } = await importWorker('../src/agent/index.js', "import { AgentSession } from './do/session.js';", 'class AgentSession {}');
  const config = configWith([
    model('iso-a', 'iso', 'alias-a', 'upstream-a'), model('iso-b', 'iso', 'alias-b', 'upstream-b'),
    { ...model('iso-off', 'iso', 'disabled', 'disabled'), enabled: false },
    { ...model('iso-embed', 'iso', 'embed-only', 'embed-only'), kind: 'embedding' },
  ], [provider('iso', 'https://upstream.test/v1')]);
  config.settings.trackUsage = false;
  const workspace = new Map([['private.txt', 'fixture']]);
  const env = { ...envWith(config), admin_password: 'session-model-test', SILENCE_ERRORS: '1',
    WORKSPACE: {
      async list() { return { objects: [], truncated: false }; },
      async get(key) { return workspace.has(key) ? { text: async () => workspace.get(key), etag: 'fixture' } : null; },
      async put(key, value) { workspace.set(key, String(value)); return { etag: 'fixture' }; },
      async delete(key) { workspace.delete(key); },
    } };
  const db = new DatabaseSync(':memory:');
  for (const file of ['0001_init.sql', '0002_settings.sql', '0004_file_versions.sql']) db.exec(readFileSync(new URL('../migrations/' + file, import.meta.url), 'utf8'));
  db.exec("INSERT INTO settings (k,v) VALUES ('model','alias-a'); INSERT INTO sessions (id,created_at,updated_at) VALUES ('A',0,0),('B',0,0),('C',0,0),('D',0,0);");
  let pauseSettings = null, settingsReadFailed = false;
  env.DB = { prepare(sql) {
    const stmt = db.prepare(sql);
    const execute = (args) => ({
      first: async () => stmt.get(...args) || null,
      all: async () => {
        const results = stmt.all(...args);
        if (sql === 'SELECT k, v FROM settings') {
          if (settingsReadFailed) throw new Error('暂时无法读取设置');
          if (pauseSettings) await pauseSettings();
        }
        return { results };
      },
      run: async () => stmt.run(...args),
    });
    return { ...execute([]), bind: (...args) => execute(args) };
  } };
  const sessions = new Map();
  const states = new Map();
  for (const id of ['A', 'B', 'C', 'D']) {
    const sqlite = new DatabaseSync(':memory:'), values = new Map(), broadcasts = [];
    let onEvent = () => {};
    const ws = { send(raw) { const event = JSON.parse(raw); broadcasts.push(event); onEvent(event); } };
    const state = { id: { name: id }, getWebSockets: () => [ws], storage: {
      sql: { exec(sql, ...args) { const stmt = sqlite.prepare(sql); if (stmt.columns().length) { const rows = stmt.all(...args); return { toArray: () => rows }; } stmt.run(...args); return { toArray: () => [] }; } },
      get: async (k) => values.get(k), put: async (k, v) => values.set(k, structuredClone(v)), delete: async (k) => values.delete(k),
      setAlarm: async () => {}, deleteAlarm: async () => {},
      deleteAll: async () => { sqlite.exec('DELETE FROM session_config; DELETE FROM messages; DELETE FROM tasks;'); values.clear(); },
    } };
    const stateData = { state, sqlite, ws, broadcasts, waitForTurn: () => new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('WS turn timed out')), 3000);
      onEvent = (event) => { if (event.type === 'turn_done') { clearTimeout(timeout); onEvent = () => {}; resolve(event); } };
    }) };
    sessions.set(id, new AgentSession(state, env));
    states.set(id, stateData);
  }
  env.SESSIONS = { idFromName: (id) => id, get: (id) => ({ fetch: (url, init) => sessions.get(id).fetch(new Request(url, init)) }) };
  const cookie = 'agent_session=' + await createSession(env);
  async function request(path, method = 'GET', body, authed = true) {
    return handleAgent(new Request('https://agent.test/agent/api/sessions/' + path, {
      headers: authed ? { cookie } : {}, method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env, {}, { basePath: '/agent', embedded: true });
  }
  async function read(id) {
    const r = await request(id + '/config');
    assert.equal(r.status, 200); assert.equal(r.headers.get('cache-control'), 'no-store');
    return (await r.json()).config;
  }
  async function write(id, name) {
    const r = await request(id + '/config', 'PATCH', { model: name });
    assert.equal(r.status, 200, JSON.stringify(await r.clone().json()));
    return (await r.json()).config;
  }
  assert.equal((await request('A/config', 'GET', undefined, false)).status, 401);
  assert.equal((await request('missing/config')).status, 404);
  assert.deepEqual(await read('A'), { model: 'alias-a', revision: 1 });
  assert.deepEqual(await read('B'), { model: 'alias-a', revision: 1 });
  for (const invalid of ['disabled', 'embed-only', 'unknown', '', 123]) {
    assert.equal((await request('A/config', 'PATCH', { model: invalid })).status, 400);
  }
  const picked = await write('A', 'alias-b');
  assert.deepEqual(picked, { model: 'alias-b', revision: 2 });
  assert.deepEqual(states.get('A').broadcasts.at(-1), { type: 'session_config', config: picked });
  assert.equal(states.get('B').broadcasts.length, 0);
  assert.equal(db.prepare("SELECT v FROM settings WHERE k='model'").get().v, 'alias-a');
  db.exec("UPDATE settings SET v='alias-b' WHERE k='model'");
  sessions.set('A', new AgentSession(states.get('A').state, env));
  assert.deepEqual(await read('A'), picked);
  assert.equal((await read('B')).model, 'alias-a');
  settingsReadFailed = true;
  assert.equal((await request('C/config')).status, 500);
  settingsReadFailed = false;
  assert.equal((await read('C')).model, 'alias-b', 'a transient settings failure must not pin auto');
  console.log('  ✓ 认证、模型校验、隔离、跨实例持久化和既有会话默认值固定');

  const success = () => sseResponse(['data: ' + JSON.stringify(chunk({ content: '会话模型正确' }, 'stop')), 'data: [DONE]']);
  mockUpstream(success);
  const rest = await request('A/message', 'POST', { text: 'REST 使用 A 的模型' });
  assert.equal((await rest.json()).ok, true);
  const wsDone = states.get('B').waitForTurn();
  await sessions.get('B').webSocketMessage(states.get('B').ws, JSON.stringify({ type: 'user_message', text: 'WS 使用 B 的模型' }));
  assert.equal((await wsDone).ok, true);
  const aSql = states.get('A').sqlite;
  aSql.prepare('INSERT INTO tasks (id,instruction,due_at,created_at) VALUES (?,?,?,?)').run('alarm', '按 A 的配置执行', Date.now() - 1000, Date.now());
  await sessions.get('A').alarm();
  assert.equal(aSql.prepare("SELECT status FROM tasks WHERE id='alarm'").get().status, 2);
  assert.deepEqual(upstreamCalls.map((r) => r.body.model), ['upstream-b', 'upstream-a', 'upstream-b']);
  assert.equal((await write('A', 'auto')).model, 'auto');
  assert.equal((await (await request('A/message', 'POST', { text: '自动走网关默认链' })).json()).ok, true);
  assert.equal(upstreamCalls.at(-1).body.model, 'upstream-a');
  console.log('  ✓ REST、WebSocket、定时任务实际请求各自模型；auto 走网关默认链');

  // PATCH 在正在运行的一轮期间不能改变模型。
  let reached, release;
  const started = new Promise((r) => { reached = r; });
  const reporting = new Promise((r) => { release = r; });
  mockUpstream(async () => { reached(); await reporting; return success(); });
  const inFlight = request('B/message', 'POST', { text: '运行期间尝试切换' });
  await Promise.race([started, inFlight.then(() => assert.fail('REST turn ended before reaching the mock upstream'))]);
  try { assert.equal((await request('B/config', 'PATCH', { model: 'alias-b' })).status, 409); }
  finally { release(); }
  assert.equal((await (await inFlight).json()).ok, true);
  assert.equal((await read('B')).model, 'alias-a');
  assert.equal(upstreamCalls[0].body.model, 'upstream-a');

  let unblock, settingsReached;
  const blocked = new Promise((r) => { unblock = r; });
  const settingsStarted = new Promise((r) => { settingsReached = r; });
  pauseSettings = () => { settingsReached(); return blocked; };
  const initializing = read('D');
  await Promise.race([settingsStarted, initializing.then(() => assert.fail('initialization did not wait for settings'))]);
  let explicit;
  try { explicit = await write('D', 'alias-a'); }
  finally { pauseSettings = null; unblock(); }
  assert.deepEqual(await initializing, explicit, 'lazy init must not replace concurrent explicit selection');
  assert.equal((await request('A', 'DELETE')).status, 200);
  assert.equal((await request('A/config')).status, 404);
  assert.equal(aSql.prepare('SELECT COUNT(*) AS n FROM session_config').get().n, 0);
  console.log('  ✓ 忙时拒绝、初始化不覆盖显式选择、删除会话同时清除配置');
  // Deletion pauses the round; after approval both web tools run without further consent.
  db.exec("INSERT INTO settings (k,v) VALUES ('webSearchUrl','https://upstream.test/search')");
  await write('C', 'alias-b');
  let phase = 0;
  mockUpstream(url => {
    if (url.endsWith('/search')) return Response.json({ results: [{ title: 'fixture', url: 'https://upstream.test/page', content: 'summary' }] });
    if (url.endsWith('/page')) return new Response('<p>full fixture</p>', { headers: { 'Content-Type': 'text/html' } });
    const scripted = [
      ['workspace_delete', { paths: ['private.txt'] }], ['web_search', { query: 'fixture' }], ['web_fetch', { url: 'https://upstream.test/page' }],
    ][phase++];
    const delta = scripted ? { tool_calls: [{ index: 0, id: 'call-' + phase, type: 'function',
      function: { name: scripted[0], arguments: JSON.stringify(scripted[1]) } }] } : { content: '确认删除后自动联网完成的回答' };
    return sseResponse(['data: ' + JSON.stringify(chunk(delta, scripted ? 'tool_calls' : 'stop')), 'data: [DONE]']);
  });
  const startedApproval = await (await request('C/message', 'POST', { text: '删除、搜索、抓网页并回答' })).json();
  assert.equal(startedApproval.waitingForApproval, true);
  const approval = async () => (await (await request('C/approvals')).json()).approvals;
  const deleteApproval = (await approval())[0]; assert.equal(deleteApproval.name, 'workspace_delete');
  assert.ok(workspace.has('private.txt')); assert.equal(upstreamCalls.filter(call => call.url.endsWith('/search')).length, 0);
  // A next-round model preference cannot change the model of the suspended round.
  await write('C', 'alias-a');
  const afterApproval = await (await request('C/approve', 'POST', { id: deleteApproval.id, confirm: true })).json();
  assert.equal(afterApproval.ok, true); assert.equal(afterApproval.waitingForApproval, false);
  assert.ok(!workspace.has('private.txt')); assert.deepEqual(await approval(), []);
  assert.equal((await request('C/approve', 'POST', { id: deleteApproval.id, confirm: true })).status, 409);
  const actualModels = upstreamCalls.filter(call => call.body?.model);
  assert.deepEqual(actualModels.map(call => call.body.model), ['upstream-b', 'upstream-b', 'upstream-b', 'upstream-b']);
  assert.equal(upstreamCalls.filter(call => call.url.endsWith('/search')).length, 1);
  assert.equal(upstreamCalls.filter(call => call.url.endsWith('/page')).length, 1);
  const completed = states.get('C').sqlite.prepare('SELECT * FROM messages ORDER BY seq').all();
  assert.equal(completed.at(-1).content, '确认删除后自动联网完成的回答');
  assert.equal(completed.filter(row => row.role === 'user').length, 1);
  assert.equal(completed.filter(row => row.role === 'tool').length, 3);
  assert.ok(!completed.some(row => row.content.includes('[用户确认操作]')));
  assert.ok(afterApproval.events.some(event => event.type === 'delta'));
  assert.ok(states.get('C').broadcasts.some(event => event.type === 'delta'));
  assert.ok(!states.get('C').broadcasts.some(event => event.type === 'approvals' && event.approvals.some(item => item.name !== 'workspace_delete')));
  mockUpstream(success);
  assert.equal((await (await request('C/message', 'POST', { text: '下一轮使用新模型' })).json()).ok, true);
  assert.equal(upstreamCalls.at(-1).body.model, 'upstream-a');
  console.log('  ✓ 删除仍需确认，联网自动完成；授权不重放、结果正确配对、暂停期间模型固定');

  for (const { sqlite } of states.values()) sqlite.close();
  db.close();
}

globalThis.fetch = realFetch;
console.log('\n✅ 内嵌通道测试通过 ' + pass + ' 项，失败 ' + fail + ' 项');
process.exit(fail ? 1 : 0);
