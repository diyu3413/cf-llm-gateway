// 真 SQLite（node:sqlite）事务/UPSERT/trigger 测试，不用 JS Map 假装 D1 原子性。
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as usage from '../src/lib/usage.js';
import { DEFAULT_SETTINGS, loadConfig, saveConfig, loadKeys, CONFIG_KEY, invalidateCaches } from '../src/lib/config.js';
import { handleAdminApi } from '../src/routes/admin.js';
import { createSession, sessionCookieHeader } from '../src/lib/auth.js';
import gateway from '../src/index.js';
import { buildFetchChat } from '../src/agent/lib/fetchchat.js';

class SQLiteD1 {
  constructor(database = new DatabaseSync(':memory:')) {
    this.database = database; this.before = null; this.after = null; this.batches = 0; this.sessions = [];
  }
  prepare(sql) {
    const owner = this;
    return { sql, args: [], bind(...args) { return { ...this, args }; },
      async first() { return owner.database.prepare(this.sql).get(...this.args) || null; },
      async all() { return { success: true, results: owner.database.prepare(this.sql).all(...this.args) }; },
      async run() { const r = owner.database.prepare(this.sql).run(...this.args); return { success: true, meta: { changes: Number(r.changes) } }; },
    };
  }
  withSession(mode) { this.sessions.push(mode); return this; }
  async batch(statements) {
    this.batches++;
    if (this.before) await this.before(statements);
    this.database.exec('BEGIN IMMEDIATE');
    const results = [];
    try {
      for (const input of statements) {
        const statement = this.database.prepare(input.sql);
        if (statement.columns().length) results.push({ success: true, results: statement.all(...input.args), meta: { changes: 0 } });
        else { const r = statement.run(...input.args); results.push({ success: true, results: [], meta: { changes: Number(r.changes) } }); }
      }
      this.database.exec('COMMIT');
    } catch (err) { this.database.exec('ROLLBACK'); throw err; }
    if (this.after) await this.after(statements);
    return results;
  }
}
class MemKV {
  constructor() { this.m = new Map(); this.writes = 0; this.reads = 0; }
  async get(key, opts) { this.reads++; const v = this.m.get(key); return v === undefined ? null : opts?.type === 'json' ? JSON.parse(v) : v; }
  async put(key, value) { this.writes++; this.m.set(key, String(value)); }
  async delete(key) { this.m.delete(key); }
}
const d1 = { ...DEFAULT_SETTINGS, usageBackend: 'd1' };
const records = [{ id: 'k', name: 'current key', prefix: 'gw', tail: '1234' }, { id: 'never', name: 'unused' }];
const event = (id, extra = {}) => ({ eventId: id, keyId: 'k', name: 'key', model: 'model-a', endpoint: 'chat', prompt: 5, completion: 3, ...extra });
const isEventBatch = (s) => s[0]?.sql.includes('INSERT OR IGNORE INTO gw_usage_events');
let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log('PASS ' + name); }
const isolate = () => import('../src/lib/usage.js?isolate=' + crypto.randomUUID());

await test('上游合法零 token 真值不误标 estimated，缺失 / 非法字段仍估算', async () => {
  assert.deepEqual(usage.usageFromJson({ usage: { prompt_tokens: 0, completion_tokens: 0 } }), { prompt: 0, completion: 0 });
  assert.deepEqual(usage.usageFromJson({ usage: { input_tokens: 0, output_tokens: 0 } }), { prompt: 0, completion: 0 });
  assert.equal(usage.usageFromJson({ usage: {} }), null);
  assert.equal(usage.usageFromJson({ usage: { prompt_tokens: null, completion_tokens: -1 } }), null);
  const DB = new SQLiteD1();
  const measured = usage.usageFromJson({ usage: { prompt_tokens: 0, completion_tokens: 0 } });
  await usage.recordUsage(event('zero-true-usage', { ...measured, estimated: !measured }), { DB }, null, d1);
  const snapshot = await usage.usageSnapshot({ DB }, records, d1);
  assert.equal(snapshot.totals.calls, 1); assert.equal(snapshot.totals.total, 0); assert.equal(snapshot.totals.estimatedCalls, 0);
});

await test('旧配置默认 KV，Agent DB 不触发 schema 或历史搬运；显式非法 backend 被拒绝', async () => {
  const KV = new MemKV(), DB = new SQLiteD1(), env = { KV, DB };
  invalidateCaches(); const config = await loadConfig(env, { fresh: true });
  assert.equal(config.settings.usageBackend, 'kv');
  await usage.recordUsage(event('default-kv'), env, null, config.settings);
  const snapshot = await usage.usageSnapshot(env, records, config.settings);
  assert.equal(snapshot.backend, 'kv'); assert.equal(snapshot.totals.calls, 1); assert.equal(DB.batches, 0);
  assert.equal((await usage.flushUsage(env, { force: true, settings: config.settings })).flushed, true);
  assert.equal(KV.writes, 1); assert.throws(() => usage.usageBackend({ usageBackend: 'auto' }), /kv 或 d1/);
  const invalid = await usage.recordUsage(event('bad-backend'), env, null, { usageBackend: 'auto' });
  assert.equal(invalid.recorded, false); assert.equal(DB.batches, 0);
  await usage.resetUsage(env, config.settings);
});

await test('显式 D1 缺绑定有明确错误，不读 / 写 KV；USAGE_DB 优先于 Agent DB', async () => {
  const KV = new MemKV();
  await assert.rejects(usage.initializeUsageStorage({ KV }, d1), /USAGE_DB.*DB/);
  const result = await usage.recordUsage(event('missing'), { KV }, null, d1);
  assert.equal(result.recorded, false); assert.match(result.error, /未回退/);
  const snapshot = await usage.usageSnapshot({ KV }, records, d1);
  assert.equal(snapshot.storage.state, 'error'); assert.equal(snapshot.totals.calls, 0); assert.equal(KV.reads, 0);
  const USAGE_DB = new SQLiteD1(), DB = new SQLiteD1();
  await usage.recordUsage(event('binding'), { KV, USAGE_DB, DB }, null, d1);
  assert.equal(DB.batches, 0); assert.equal((await usage.usageSnapshot({ USAGE_DB, DB }, records, d1)).storage.binding, 'USAGE_DB');
});

await test('多 isolate 并发原子累加真实 SQL，保留 key/model/endpoint/day 联合维度及 estimated', async () => {
  const DB = new SQLiteD1(), KV = new MemKV(), env = { DB, KV };
  const other = await isolate();
  const requests = Array.from({ length: 80 }, (_, i) => (i % 2 ? usage : other).recordUsage(event('concurrent-' + i, {
    model: i % 2 ? 'model-a' : 'model-b', endpoint: i % 3 ? 'chat' : 'embedding', estimated: i % 4 === 0,
    occurredAt: Date.UTC(2026, 10, 14 + (i % 2)),
  }), env, null, d1));
  assert.ok((await Promise.all(requests)).every((x) => x.recorded));
  const snapshot = await other.usageSnapshot(env, records, d1);
  assert.equal(snapshot.totals.calls, 80); assert.equal(snapshot.totals.prompt, 400);
  assert.equal(snapshot.totals.completion, 240); assert.equal(snapshot.totals.estimatedCalls, 20);
  assert.equal(snapshot.keys.find((x) => x.id === 'never').calls, 0);
  const rows = DB.database.prepare('SELECT * FROM gw_usage_totals').all();
  assert.equal(rows.reduce((a, x) => a + x.calls, 0), 80);
  assert.equal(new Set(rows.map((x) => [x.model, x.endpoint, x.day].join('/'))).size, rows.length);
  assert.equal(snapshot.keys.find((x) => x.id === 'k').byModel.find((x) => x.name === 'model-a').calls, 40);
  assert.equal(snapshot.keys.find((x) => x.id === 'k').byEndpoint.find((x) => x.name === 'embedding').calls, 27);
  assert.equal(KV.reads, 0); assert.ok(DB.sessions.every((x) => x === 'first-primary'));
});

await test('同事件 ID 并发 / 网络提交成功后报错有限重试不重复计费', async () => {
  const DB = new SQLiteD1(), env = { DB }; const other = await isolate();
  await usage.initializeUsageStorage(env, d1);
  let ambiguous = 0;
  DB.after = async (s) => { if (isEventBatch(s) && ambiguous++ === 0) throw new Error('network response lost after COMMIT'); };
  const results = await Promise.all([usage.recordUsage(event('same'), env, null, d1), other.recordUsage(event('same'), env, null, d1)]);
  assert.ok(results.every((x) => x.recorded));
  assert.equal((await usage.usageSnapshot(env, records, d1)).totals.calls, 1);
  assert.equal(DB.database.prepare('SELECT count(*) n FROM gw_usage_events').get().n, 1);
});

await test('ctx.waitUntil 立即注册，流完成前不记账，流完成后下一刷新跨 isolate 可见', async () => {
  const DB = new SQLiteD1(), env = { DB }; await usage.initializeUsageStorage(env, d1);
  let release, entered; const gate = new Promise((r) => { release = r; });
  const waiting = new Promise((r) => { entered = r; });
  DB.before = async (s) => { if (isEventBatch(s)) { entered(); await gate; } };
  const tasks = [], ctx = { waitUntil(p) { tasks.push(p); } };
  const task = usage.recordUsage(event('background'), env, ctx, d1);
  assert.equal(tasks[0], task); await waiting;
  assert.equal((await usage.usageSnapshot(env, records, d1)).totals.calls, 0);
  release(); await task;
  const other = await isolate(); assert.equal((await other.usageSnapshot(env, records, d1)).totals.calls, 1);
  DB.before = null;
  let finish; const body = new ReadableStream({ start(c) { finish = () => c.close(); c.enqueue(new TextEncoder().encode('data: {"usage":{"prompt_tokens":9,"completion_tokens":4}}\n\n')); } });
  const metered = usage.meterBody(body, { stream: true, onDone: ({ usage: measured }) => usage.recordUsage(event('stream', measured), env, ctx, d1) });
  const reader = metered.getReader(); await reader.read();
  assert.equal((await usage.usageSnapshot(env, records, d1)).totals.calls, 1);
  finish(); await reader.read(); await Promise.all(tasks);
  const snapshot = await other.usageSnapshot(env, records, d1);
  assert.equal(snapshot.totals.calls, 2); assert.equal(snapshot.totals.prompt, 14); assert.equal(snapshot.totals.completion, 7);
});

await test('D1 失败不回 KV，不无限缓存；同 / 跨 isolate 可见 storage error', async () => {
  const DB = new SQLiteD1(), KV = new MemKV(), env = { DB, KV }; await usage.initializeUsageStorage(env, d1);
  let attempts = 0;
  DB.before = async (s) => { if (isEventBatch(s)) { attempts++; throw new Error('quota exhausted'); } };
  const result = await usage.recordUsage(event('failure'), env, { waitUntil() {} }, d1);
  assert.equal(result.recorded, false); assert.equal(attempts, 2); assert.equal(KV.writes, 0);
  const snapshot = await (await isolate()).usageSnapshot(env, records, d1);
  assert.equal(snapshot.storage.state, 'error'); assert.match(snapshot.storage.error, /quota exhausted/);
  assert.equal(snapshot.storage.pending, 0); assert.equal(snapshot.storage.failedEvents, 1);
  assert.equal(snapshot.totals.calls, 0);
});

await test('有界在途 D1 事件，溢出不无限排队且显式告警', async () => {
  const DB = new SQLiteD1(), env = { DB }; await usage.initializeUsageStorage(env, d1);
  let release; const gate = new Promise((r) => { release = r; });
  DB.before = async (s) => { if (isEventBatch(s)) await gate; };
  const tasks = Array.from({ length: 128 }, (_, i) => usage.recordUsage(event('limit-' + i), env, null, d1));
  const overflow = await usage.recordUsage(event('limit-overflow'), env, null, d1);
  assert.equal(overflow.recorded, false); assert.match(overflow.error, /上限/);
  release(); await Promise.all(tasks);
  assert.equal((await usage.usageSnapshot(env, records, d1)).totals.calls, 128);
});

await test('lazy schema / migration一致，版本冲突 / 列缺失 / 数据库错误受控', async () => {
  const DB = new SQLiteD1(); await usage.initializeUsageStorage({ DB }, d1);
  const migrated = new SQLiteD1(); migrated.database.exec(await readFile(new URL('../migrations/0003_gateway_usage.sql', import.meta.url), 'utf8'));
  migrated.database.exec(await readFile(new URL('../migrations/0005_audio_transcription_usage.sql', import.meta.url), 'utf8'));
  const structure = (db) => db.database.prepare("SELECT name, replace(replace(replace(sql, char(10), ''), ' ', ''), char(13), '') sql FROM sqlite_master WHERE name LIKE 'gw_usage_%' ORDER BY name").all();
  assert.deepEqual(structure(DB), structure(migrated));
  const bad = new SQLiteD1(); bad.database.exec('CREATE TABLE gw_usage_meta(id INTEGER PRIMARY KEY, schema_version INTEGER); INSERT INTO gw_usage_meta VALUES(1,99)');
  await assert.rejects(usage.initializeUsageStorage({ DB: bad }, d1), /版本不兼容/);
  assert.equal(bad.database.prepare("SELECT count(*) n FROM sqlite_master WHERE name = 'gw_usage_events'").get().n, 0);
  const broken = new SQLiteD1(); broken.database.exec('CREATE TABLE gw_usage_events(event_id TEXT PRIMARY KEY)');
  const snapshot = await usage.usageSnapshot({ DB: broken }, records, d1);
  assert.equal(snapshot.storage.state, 'error'); assert.match(snapshot.storage.error, /schema|column/i);
  DB.database.exec('DROP TABLE gw_usage_totals');
  assert.equal((await usage.usageSnapshot({ DB }, records, d1)).storage.state, 'error');
  assert.equal((await usage.recordUsage(event('missing-schema'), { DB }, null, d1)).recorded, false);
});

await test('转写仅累计上游已报时长；真实零、幂等重试、重置、KV 及历史导入', async () => {
  const DB = new SQLiteD1(), KV = new MemKV(), env = { DB, KV };
  const audio = (id, audioMs) => event(id, { endpoint: 'audio/transcriptions', prompt: 0, completion: 0, audioMs });
  const endpoint = (snap) => snap.keys.find((key) => key.id === 'k').byEndpoint.find((item) => item.name === 'audio/transcriptions');
  let lost = false;
  DB.after = async (statements) => { if (isEventBatch(statements) && !lost) { lost = true; throw new Error('lost commit response'); } };
  await usage.recordUsage(audio('reported', 1250), env, null, d1);
  await usage.recordUsage(audio('reported', 7000), env, null, d1);
  await usage.recordUsage(audio('missing'), env, null, d1);
  await usage.recordUsage(audio('missing', 7000), env, null, d1);
  await usage.recordUsage(audio('zero', 0), env, null, d1);
  await usage.recordUsage(event('not-audio', { audioMs: 6500 }), env, null, d1);
  assert.deepEqual(endpoint(await usage.usageSnapshot(env, records, d1)), { name: 'audio/transcriptions', calls: 3, audioSeconds: 1.25, durationReports: 2 });
  await usage.resetUsage(env, d1);
  await usage.recordUsage(audio('reported', 9000), env, null, d1);
  assert.equal(endpoint(await usage.usageSnapshot(env, records, d1)), undefined);
  assert.equal(DB.database.prepare('SELECT COUNT(*) n FROM gw_usage_audio_duration').get().n, 0);
  const kvUsage = await isolate();
  await kvUsage.recordUsage(audio('kv', 2500), env, null, DEFAULT_SETTINGS);
  await kvUsage.recordUsage(audio('kv-missing', -1), env, null, DEFAULT_SETTINGS);
  await kvUsage.flushUsage(env, { force: true, settings: DEFAULT_SETTINGS });
  const summary = { name: 'audio/transcriptions', calls: 2, audioSeconds: 2.5, durationReports: 1 };
  assert.deepEqual(endpoint(await kvUsage.usageSnapshot(env, records, DEFAULT_SETTINGS)), summary);
  const { digest } = await usage.importUsageHistory(env, d1);
  await usage.importUsageHistory(env, d1, { confirm: true, expectedDigest: digest });
  assert.deepEqual(endpoint(await usage.usageSnapshot(env, records, d1)), summary);
});

await test('D1 reset 全事务跨 isolate清零，不重读 KV，事件墓碑 / generation 防旧重试复活', async () => {
  const DB = new SQLiteD1(), KV = new MemKV(), env = { DB, KV }; const other = await isolate();
  await KV.put(usage.USAGE_KEY, JSON.stringify({ keys: { k: { calls: 900 } } }));
  await usage.recordUsage(event('before-reset'), env, null, d1);
  const reset = await other.resetUsage(env, d1); assert.equal(reset.ok, true);
  assert.equal((await usage.usageSnapshot(env, records, d1)).totals.calls, 0); assert.equal(KV.reads, 0);
  await usage.recordUsage(event('before-reset'), env, null, d1);
  assert.equal((await other.usageSnapshot(env, records, d1)).totals.calls, 0);
  await usage.recordUsage(event('after-reset', { occurredAt: reset.resetAt + 1 }), env, null, d1);
  assert.equal((await other.usageSnapshot(env, records, d1)).totals.calls, 1);
  let triggered = false;
  DB.before = async (s) => {
    if (isEventBatch(s) && !triggered) { triggered = true; DB.before = null; await other.resetUsage(env, d1); throw new Error('request never committed before reset'); }
  };
  await usage.recordUsage(event('racing-reset'), env, null, d1);
  assert.equal((await other.usageSnapshot(env, records, d1)).totals.calls, 0);
});

await test('reset SQL / KV delete失败不是 ok，事务回滚保留统计', async () => {
  const DB = new SQLiteD1(), env = { DB }; await usage.recordUsage(event('reset-fail'), env, null, d1);
  DB.database.exec("CREATE TRIGGER deny_reset BEFORE DELETE ON gw_usage_totals BEGIN SELECT RAISE(ABORT, 'reset denied'); END");
  const reset = await usage.resetUsage(env, d1); assert.equal(reset.ok, false); assert.match(reset.error, /reset denied/);
  assert.equal((await usage.usageSnapshot(env, records, d1)).totals.calls, 1);
  const KV = new MemKV(); const kvUsage = await isolate();
  await kvUsage.recordUsage(event('kv-reset-fail'), { KV }, null, DEFAULT_SETTINGS);
  KV.delete = async () => { throw new Error('KV delete denied'); };
  assert.equal((await kvUsage.resetUsage({ KV }, DEFAULT_SETTINGS)).ok, false);
  assert.equal((await kvUsage.usageSnapshot({ KV }, records, DEFAULT_SETTINGS)).totals.calls, 1);
});

await test('历史显式 preview / digest确认，事务一次导入，不编造 day联合维度；reset不可重导', async () => {
  const DB = new SQLiteD1(), KV = new MemKV(), env = { DB, KV };
  const raw = { updatedAt: 10, keys: { k: { name: 'old', calls: 10, prompt: 70, completion: 30, total: 100, estimatedCalls: 4,
    byModel: { oldModel: { calls: 8, tokens: 80 } }, byEndpoint: { chat: { calls: 10 } }, lastAt: 9 } } };
  await KV.put(usage.USAGE_KEY, JSON.stringify(raw)); await usage.recordUsage(event('new'), env, null, d1);
  assert.equal((await usage.usageSnapshot(env, records, d1)).totals.calls, 1);
  const preview = await usage.importUsageHistory(env, d1); assert.equal(preview.preview, true); assert.equal(preview.totals.calls, 10);
  assert.equal(DB.database.prepare('SELECT count(*) n FROM gw_usage_legacy').get().n, 0);
  await assert.rejects(usage.importUsageHistory(env, d1, { confirm: true, expectedDigest: 'bad' }), /重新预览/);
  await assert.rejects(usage.importUsageHistory(env, DEFAULT_SETTINGS), /先显式选择/);
  const other = await isolate();
  let ambiguous = 0; DB.after = async (s) => { if (s[0]?.sql.includes('gw_usage_imports') && ambiguous++ === 0) throw new Error('lost import commit response'); };
  const options = { confirm: true, expectedDigest: preview.digest };
  await Promise.all([usage.importUsageHistory(env, d1, options), other.importUsageHistory(env, d1, options)]);
  let snapshot = await other.usageSnapshot(env, records, d1);
  assert.equal(snapshot.totals.calls, 11); assert.equal(snapshot.legacyBaseline.calls, 10);
  assert.equal(snapshot.storage.historyImported, true);
  assert.equal(DB.database.prepare('SELECT SUM(calls) n FROM gw_usage_totals').get().n, 1);
  assert.equal(DB.database.prepare('SELECT count(*) n FROM gw_usage_legacy').get().n, 1);
  await usage.resetUsage(env, d1); assert.equal((await usage.importUsageHistory(env, d1, options)).alreadyImported, true);
  snapshot = await other.usageSnapshot(env, records, d1); assert.equal(snapshot.totals.calls, 0); assert.equal(snapshot.legacyBaseline.calls, 0);
});

await test('历史导入中途 SQL错误回滚 marker 与基线，没有半次导入', async () => {
  const DB = new SQLiteD1(), KV = new MemKV(), env = { DB, KV }; await usage.initializeUsageStorage(env, d1);
  await KV.put(usage.USAGE_KEY, JSON.stringify({ keys: { k: { calls: 3 } } }));
  DB.database.exec("CREATE TRIGGER deny_import BEFORE INSERT ON gw_usage_legacy BEGIN SELECT RAISE(ABORT, 'import denied'); END");
  const preview = await usage.importUsageHistory(env, d1);
  await assert.rejects(usage.importUsageHistory(env, d1, { confirm: true, expectedDigest: preview.digest }), /import denied/);
  assert.equal(DB.database.prepare('SELECT count(*) n FROM gw_usage_imports').get().n, 0);
  assert.equal(DB.database.prepare('SELECT count(*) n FROM gw_usage_legacy').get().n, 0);
});

await test('admin显式后端保存 / 导入校验，失败reset非200，历史确认和storage state透出', async () => {
  const KV = new MemKV(), env = { KV, admin_password: 'usage-test-password' };
  await KV.put(CONFIG_KEY, JSON.stringify({ settings: { ...DEFAULT_SETTINGS }, providers: [], models: [] }));
  const cookie = sessionCookieHeader(await createSession(env), true).split(';')[0];
  const admin = async (action, body, method = 'POST') => {
    const url = new URL('https://test.example/admin/api/' + action);
    const request = new Request(url, { method, headers: { cookie, origin: url.origin, 'content-type': 'application/json' }, body: method === 'POST' ? JSON.stringify(body || {}) : undefined });
    return handleAdminApi(request, env, { waitUntil() {} }, url);
  };
  invalidateCaches(); const saved = await admin('settings/save', { settings: d1 });
  assert.equal(saved.status, 400); assert.match((await saved.json()).error.message, /USAGE_DB.*DB/);
  env.USAGE_DB = new SQLiteD1(); assert.equal((await admin('settings/save', { settings: d1 })).status, 200);
  assert.equal((await admin('usage/reset', undefined, 'GET')).status, 405);
  await usage.recordUsage(event('admin'), env, null, d1);
  env.USAGE_DB.database.exec("CREATE TRIGGER deny_admin_reset BEFORE DELETE ON gw_usage_totals BEGIN SELECT RAISE(ABORT, 'admin reset denied'); END");
  assert.equal((await admin('usage/reset')).status, 503);
  const state = await (await admin('state', undefined, 'GET')).json();
  assert.equal(state.usageD1Bound, true); assert.equal(state.usageD1Binding, 'USAGE_DB'); assert.equal(state.usage.backend, 'd1');
  assert.equal(state.usage.totals.calls, 1); assert.equal((await admin('usage/flush')).status, 200);
  const fastResponse = await admin('usage', undefined, 'GET');
  assert.equal(fastResponse.headers.get('cache-control'), 'no-store');
  const fast = await fastResponse.json(); assert.equal(fast.usage.backend, 'd1'); assert.equal(fast.usage.totals.calls, 1);
  assert.equal(fast.config, undefined); assert.ok(fast.refreshedAt);
  await admin('providers/save', { provider: { name: 'provider', type: 'custom', baseUrl: 'https://upstream.example/v1', apiKey: 'test', streamUsage: false } });
  const provider = JSON.parse(KV.m.get(CONFIG_KEY)).providers[0]; assert.equal(provider.streamUsage, false);
  await admin('providers/save', { provider: { ...provider, streamUsage: undefined } });
  assert.equal(JSON.parse(KV.m.get(CONFIG_KEY)).providers[0].streamUsage, false);
});

await test('原生 AI 的流式 / 非流式、embeddings 与内嵌 Agent 用量直接落入真实 D1', async () => {
  const DB = new SQLiteD1(), KV = new MemKV();
  const env = { DB, KV, admin_password: 'native-d1-test', SILENCE_ERRORS: '1', AI: { async run(_name, input) {
    if (input.text) return { shape: [input.text.length, 2], data: input.text.map(() => [0.5, 0.6]) };
    return { choices: [{ message: { content: 'native' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3 } };
  } } };
  const provider = { id: 'native-d1', name: 'Native D1', transport: 'workers_ai', enabled: true };
  const model = { id: 'native-chat', alias: 'native-chat', model: '@cf/mock/chat', kind: 'chat', providerId: provider.id, enabled: true, caps: { tools: true } };
  invalidateCaches();
  await saveConfig(env, { providers: [provider], models: [model, { ...model, id: 'native-embed', alias: 'native-embed', kind: 'embedding' }], defaultModel: model.id, settings: { ...d1, peekStreamErrors: false } });
  const cookie = sessionCookieHeader(await createSession(env), true).split(';')[0];
  const tasks = [], ctx = { waitUntil(p) { tasks.push(p); } };
  const created = await gateway.fetch(new Request('https://native.invalid/admin/api/keys/create', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'native-d1-key' }) }), env, ctx);
  const key = (await created.json()).key;
  for (const stream of [false, true]) {
    const response = await gateway.fetch(new Request('https://native.invalid/v1/chat/completions', { method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: JSON.stringify({ model: model.alias, stream, messages: [{ role: 'user', content: 'hello' }] }) }), env, ctx);
    assert.equal(response.status, 200); await response.text();
  }
  const embed = await gateway.fetch(new Request('https://native.invalid/v1/embeddings', { method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'native-embed', input: 'hello' }) }), env, ctx);
  assert.equal(embed.status, 200); await embed.text();
  await buildFetchChat(env, { model: model.alias })({ messages: [{ role: 'user', content: 'agent' }] });
  while (tasks.length) await Promise.all(tasks.splice(0));
  const snapshot = await usage.usageSnapshot(env, await loadKeys(env), d1);
  const external = snapshot.keys.find(k => k.name === 'native-d1-key');
  const agent = snapshot.keys.find(k => k.id === 'agent-internal');
  assert.equal(external.calls, 3); assert.equal(external.estimatedCalls, 1);
  assert.equal(agent.calls, 1); assert.equal(agent.total, 8);
  assert.equal(DB.database.prepare('SELECT COUNT(*) n FROM gw_usage_events').get().n, 4);
});

await test('UI绑定hydrate、D1保存 / 缺绑定、独立轮询、离页隐藏取消与历史确认（复用DOM stub）', async () => {
  // 复用 test/ui.mjs 的 DOM/计时桩，在内存插入断言，不修改独占范围外的测试文件。
  const base = readFileSync(new URL('./ui.mjs', import.meta.url), 'utf8');
  const extra = `
    console.log('\\n[9] Optional D1 usage UI');
    STATE.usageD1Bound = true; STATE.usageD1Binding = 'USAGE_DB';
    STATE.config.settings.usageBackend = 'kv';
    await pick('#reloadBtn').click(); goTab('settings');
    let backend = pick('#set-usageBackend'); backend.value = 'd1'; backend.onchange();
    ok('Bound D1 hydrate does not falsely report missing database', backend.getAttribute('aria-invalid') === 'false' && pick('#status-usageBackend').textContent.includes('USAGE_DB'));
    responders.set('settings/save', (options) => { STATE.config.settings = { ...STATE.config.settings, ...JSON.parse(options.body).settings }; return jsonRes({ ok: true }); });
    await pick('#saveSet').click();
    ok('D1 backend stays a string and saves after binding hydrate', calls.filter(c => c.path === 'settings/save').at(-1).body.settings.usageBackend === 'd1');
    STATE.usageD1Bound = false; await pick('#reloadBtn').click(); goTab('settings');
    const beforeMissing = countCalls('settings/save'); await pick('#saveSet').click();
    ok('Missing D1 binding blocks save with explicit feedback and focused selector', countCalls('settings/save') === beforeMissing && pick('#status-usageBackend').textContent.includes('不会回退 KV') && document.activeElement === pick('#set-usageBackend'));
    STATE.usageD1Bound = true;
    STATE.usage.backend = 'd1'; STATE.usage.storage = { backend: 'd1', binding: 'USAGE_DB', bound: true, state: 'ready', historyImported: false };
    await pick('#reloadBtn').click(); goTab('usage');
    const pollId = () => [...timers].find(([, timer]) => timer.ms === 10000)?.[0];
    ok('D1 use page schedules ten-second polling and displays refresh semantics', Boolean(pollId()) && pick('#usagePollStatus').textContent.includes('流完成'));
    let usageResponse = defer(), pollSignal;
    responders.set('usage', options => { pollSignal = options.signal; return usageResponse.promise; });
    const stateReads = countCalls('state'), usageReads = countCalls('usage');
    fireTimer(pollId()); await settle();
    ok('Dedicated usage poll avoids full state/config reload and overlapping timer', countCalls('usage') === usageReads + 1 && countCalls('state') === stateReads && !pollId());
    document.visibilityState = 'hidden'; document.dispatch('visibilitychange');
    ok('Hidden page aborts the in-flight usage fetch', pollSignal.aborted && !pollId());
    usageResponse.resolve(jsonRes({ usage: STATE.usage, refreshedAt: 123 })); await settle();
    document.visibilityState = 'visible'; document.dispatch('visibilitychange');
    ok('Foreground resumes polling', Boolean(pollId()));
    responders.set('usage', () => jsonRes({ usage: { ...STATE.usage, totals: { ...STATE.usage.totals, calls: 99 } }, refreshedAt: Date.now() }));
    fireTimer(pollId()); await settle();
    ok('Polling refreshes completed usage totals without reading full state', pick('#pane').innerHTML.includes('99') && countCalls('state') === stateReads);
    goTab('settings'); ok('Leaving usage page stops scheduled polling', !pollId());
    STATE.config.settings.usageBackend = 'kv'; STATE.usage.backend = 'kv'; STATE.usage.storage = { backend: 'kv', state: 'ready' };
    await pick('#reloadBtn').click(); goTab('usage'); ok('Legacy KV has no background poll', !pollId());
    STATE.config.settings.usageBackend = 'd1'; STATE.usage.backend = 'd1'; STATE.usage.storage = { backend: 'd1', binding: 'USAGE_DB', bound: true, state: 'error', error: '<bad SQL>', historyImported: false };
    await pick('#reloadBtn').click(); goTab('usage');
    ok('D1 storage errors are visible and escaped, not a KV fallback', pick('#pane').innerHTML.includes('&lt;bad SQL&gt;') && pick('#pane').innerHTML.includes('未自动回退'));
    responders.set('usage/import', options => JSON.parse(options.body).confirm ? jsonRes({ ok: true, imported: true }) : jsonRes({ ok: true, preview: true, digest: 'confirmed-digest', totals: { calls: 3, total: 50 }, keys: 1, warning: '一次性历史基线' }));
    await pick('#importUsage').click(); dlg = dialog();
    ok('History import opens explicit preview modal, not automatic migration', Boolean(dlg) && dlg.innerHTML.includes('50'));
    await dlg.querySelector('#dlgOk').click(); await settle();
    const imported = calls.filter(c => c.path === 'usage/import').at(-1).body;
    ok('History confirmation sends original preview digest and explicit true', imported.confirm === true && imported.expectedDigest === 'confirmed-digest');
    goTab('providers'); pick('[data-edit="p1"]').click(); dlg = dialog();
    ok('Stream usage defaults enabled in old provider editor', dlg.querySelector('#pStreamUsage').checked);
    dlg.dismiss(); goTab('overview');
  `;
  const source = base.replace(/^import .*;\s*$/gm, '').replace('const here = dirname(fileURLToPath(import.meta.url));', 'const here = TEST_HERE;')
    .replace("writeFileSync('/tmp/ui-panes.json', JSON.stringify(seen, null, 2));", extra)
    .replace('process.exit(fail ? 1 : 0);', "if (fail) throw new Error('D1 UI regression failures: ' + fail);");
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const realFetch = globalThis.fetch, oldTimeout = globalThis.setTimeout, oldClear = globalThis.clearTimeout;
  try {
    await new AsyncFunction('readFileSync', 'writeFileSync', 'dirname', 'join', 'fileURLToPath', 'TEST_HERE', source)(
      readFileSync, writeFileSync, dirname, join, fileURLToPath, dirname(fileURLToPath(import.meta.url)));
  } finally { globalThis.fetch = realFetch; globalThis.setTimeout = oldTimeout; globalThis.clearTimeout = oldClear; }
});

console.log('\n' + passed + ' D1 / KV / admin tests passed using real SQLite.');
