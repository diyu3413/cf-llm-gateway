// 按网关密钥统计调用次数与 token 数。
// KV 保留旧的 isolate 内 delta + 默认 300s 合并机制：跨 isolate 弱一致，
// 并发读改写可能覆盖，实例回收会丢未落盘数据；288 次/天仅是单个活跃
// isolate 在 300s 间隔下的理论写频率，不是账号全局写数上限。
// 可选 D1 在请求/响应流完成时直接原子记账，waitUntil 不阻塞响应。
// D1 的“实时”指写入完成后的下一次面板刷新，不是逐 token 直播或账单保证。
// usage 真值与 estimatedCalls 始终分开保留；失败不偷偷降级到 KV。

import { hasKv } from './config.js';
import { sha256Hex } from './crypto.js';

export const USAGE_KEY = 'gw:usage';

const BASE_TTL_MS = 30_000;
const MAX_MODELS_PER_KEY = 40;
const MIN_FLUSH_SECONDS = 30;
const DEFAULT_FLUSH_SECONDS = 300;
const MAX_D1_IN_FLIGHT = 128;
const D1_SCHEMA_VERSION = 1;
const TRANSCRIPTION_ENDPOINT = 'audio/transcriptions';
const d1States = new WeakMap();
let kvError = '';
let kvFlushInFlight = null;
let kvGeneration = 0;

// 与 migrations/0003_gateway_usage.sql 和 0005_audio_transcription_usage.sql 保持一致。
// 事件 ID 账本在 reset 后保留，避免「提交成功但网络报错」的重试复活旧统计。
export const USAGE_D1_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS gw_usage_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1), schema_version INTEGER NOT NULL,
    generation INTEGER NOT NULL DEFAULT 0, reset_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0, last_error TEXT NOT NULL DEFAULT '',
    last_error_at INTEGER NOT NULL DEFAULT 0, failed_events INTEGER NOT NULL DEFAULT 0
  )`,
  `INSERT OR IGNORE INTO gw_usage_meta (id, schema_version) VALUES (1, 1)`,
  `CREATE TABLE IF NOT EXISTS gw_usage_events (
    event_id TEXT PRIMARY KEY, generation INTEGER NOT NULL, occurred_at INTEGER NOT NULL,
    key_id TEXT NOT NULL, name TEXT NOT NULL, model TEXT NOT NULL, endpoint TEXT NOT NULL,
    day TEXT NOT NULL, prompt INTEGER NOT NULL, completion INTEGER NOT NULL,
    estimated INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS gw_usage_audio_duration (
    key_id TEXT PRIMARY KEY, audio_ms INTEGER NOT NULL CHECK (audio_ms >= 0),
    duration_reports INTEGER NOT NULL CHECK (duration_reports > 0)
  )`,
  `CREATE TABLE IF NOT EXISTS gw_usage_totals (
    key_id TEXT NOT NULL, model TEXT NOT NULL, endpoint TEXT NOT NULL, day TEXT NOT NULL,
    name TEXT NOT NULL, calls INTEGER NOT NULL, prompt INTEGER NOT NULL,
    completion INTEGER NOT NULL, total INTEGER NOT NULL, estimated_calls INTEGER NOT NULL,
    last_at INTEGER NOT NULL, PRIMARY KEY (key_id, model, endpoint, day)
  )`,
  `CREATE INDEX IF NOT EXISTS gw_usage_totals_day ON gw_usage_totals(day)`,
  `CREATE TABLE IF NOT EXISTS gw_usage_legacy (
    key_id TEXT PRIMARY KEY, name TEXT NOT NULL, calls INTEGER NOT NULL,
    prompt INTEGER NOT NULL, completion INTEGER NOT NULL, total INTEGER NOT NULL,
    estimated_calls INTEGER NOT NULL, last_at INTEGER NOT NULL,
    by_model TEXT NOT NULL, by_endpoint TEXT NOT NULL, imported_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS gw_usage_imports (
    import_id TEXT PRIMARY KEY, token TEXT NOT NULL, generation INTEGER NOT NULL,
    applied INTEGER NOT NULL DEFAULT 0, imported_at INTEGER NOT NULL
  )`,
  `CREATE TRIGGER IF NOT EXISTS gw_usage_event_insert AFTER INSERT ON gw_usage_events
    WHEN NEW.generation = (SELECT generation FROM gw_usage_meta WHERE id = 1)
      AND NEW.occurred_at >= (SELECT reset_at FROM gw_usage_meta WHERE id = 1)
    BEGIN
      INSERT INTO gw_usage_totals
        (key_id, model, endpoint, day, name, calls, prompt, completion, total, estimated_calls, last_at)
      VALUES (NEW.key_id, NEW.model, NEW.endpoint, NEW.day, NEW.name, 1,
        NEW.prompt, NEW.completion, NEW.prompt + NEW.completion, NEW.estimated, NEW.occurred_at)
      ON CONFLICT (key_id, model, endpoint, day) DO UPDATE SET
        name = CASE WHEN excluded.last_at >= last_at AND excluded.name != '' THEN excluded.name ELSE name END,
        calls = calls + excluded.calls, prompt = prompt + excluded.prompt,
        completion = completion + excluded.completion, total = total + excluded.total,
        estimated_calls = estimated_calls + excluded.estimated_calls, last_at = MAX(last_at, excluded.last_at);
      UPDATE gw_usage_meta SET updated_at = MAX(updated_at, NEW.occurred_at) WHERE id = 1;
    END`,
];

export function usageBackend(settings) {
  const backend = settings && settings.usageBackend;
  if (backend === undefined || backend === null || backend === '') return 'kv';
  if (backend === 'kv' || backend === 'd1') return backend;
  throw new Error('用量存储后端必须是 kv 或 d1；不会根据 Agent DB 绑定自动切换。');
}

export function usageDbBinding(env) {
  const name = env && env.USAGE_DB ? 'USAGE_DB' : env && env.DB ? 'DB' : '';
  const db = name && env[name];
  return { name, db: db && typeof db.prepare === 'function' && typeof db.batch === 'function' ? db : null };
}

function errorText(err) {
  return String((err && err.message) || err || '未知存储错误').slice(0, 400);
}

function checked(results) {
  for (const r of results || []) {
    if (r && r.success === false) throw new Error(r.error || 'D1 SQL 执行失败');
  }
  return results;
}

function dbState(db) {
  let state = d1States.get(db);
  if (!state) {
    state = { schema: null, retryAt: 0, pending: 0, error: '', errorAt: 0, failed: 0, reporting: false };
    d1States.set(db, state);
  }
  return state;
}

function primaryDb(db) {
  // Read replication 开启时也从 primary 开始，不能用旧 replica 快照伪装实时。
  return typeof db.withSession === 'function' ? db.withSession('first-primary') : db;
}

async function ensureD1(db) {
  const state = dbState(db);
  if (state.schema) return state.schema;
  if (Date.now() < state.retryAt) throw new Error(state.error || 'D1 schema 初始化失败，请稍后重试。');
  const task = (async () => {
    const sql = primaryDb(db);
    let existing;
    try { existing = await sql.prepare('SELECT schema_version FROM gw_usage_meta WHERE id = 1').first(); }
    catch (err) {
      if (!/no such table/i.test(errorText(err))) throw err;
    }
    if (existing && Number(existing.schema_version) !== D1_SCHEMA_VERSION) {
      throw new Error('D1 用量 schema 版本不兼容，请检查 0003_gateway_usage.sql；不会覆盖现有表。');
    }
    checked(await sql.batch(USAGE_D1_SCHEMA.map((s) => sql.prepare(s))));
    const meta = await sql.prepare('SELECT * FROM gw_usage_meta WHERE id = 1').first();
    if (!meta || Number(meta.schema_version) !== D1_SCHEMA_VERSION) throw new Error('D1 用量 schema 初始化不完整。');
    // 提前检测同名但列结构不同的旧表，错误受控且不会降级到 KV。
    checked(await sql.batch([
      sql.prepare('SELECT event_id, generation, occurred_at, day FROM gw_usage_events LIMIT 0'),
      sql.prepare('SELECT key_id, audio_ms, duration_reports FROM gw_usage_audio_duration LIMIT 0'),
      sql.prepare('SELECT key_id, model, endpoint, day, estimated_calls FROM gw_usage_totals LIMIT 0'),
      sql.prepare('SELECT key_id, by_model, by_endpoint FROM gw_usage_legacy LIMIT 0'),
      sql.prepare('SELECT import_id, token, generation, applied FROM gw_usage_imports LIMIT 0'),
    ]));
    return true;
  })();
  state.schema = task;
  try { return await task; }
  catch (err) {
    state.schema = null;
    state.retryAt = Date.now() + 5000;
    state.error = 'D1 用量 schema/绑定错误：' + errorText(err);
    state.errorAt = Date.now();
    throw new Error(state.error);
  }
}

/** 设置保存时验证所选后端。旧部署不会因为已有 DB 自动初始化或切数据。 */
export async function initializeUsageStorage(env, settings) {
  const backend = usageBackend(settings);
  if (backend === 'kv') return { backend, bound: hasKv(env) };
  const { db, name } = usageDbBinding(env);
  if (!db) throw new Error('已选择 D1 用量存储，但未绑定可用 D1 数据库。请添加 USAGE_DB（优先）或 DB 绑定。');
  await ensureD1(db);
  return { backend, bound: true, binding: name };
}

async function reportD1Failure(db, state, message) {
  state.error = message;
  state.errorAt = Date.now();
  state.failed += 1;
  // 无无限重试/内存队列。错误尽力写入共享元数据，DB 全不可用时只能本 isolate 可见。
  if (state.reporting || !state.schema) return;
  state.reporting = true;
  try {
    const sql = primaryDb(db);
    await sql.prepare(`UPDATE gw_usage_meta SET last_error = ?, last_error_at = ?,
      failed_events = failed_events + 1 WHERE id = 1`).bind(message, state.errorAt).run();
  } catch { /* 当前请求/面板仍返回错误；不能用另一个失败的存储假装持久化成功。 */ }
  finally { state.reporting = false; }
}

function tokenCount(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(n))) : 0;
}

function transcriptionMs(entry) {
  return entry.endpoint === TRANSCRIPTION_ENDPOINT && Number.isSafeInteger(entry.audioMs) &&
    entry.audioMs >= 0 && entry.audioMs <= 86_400_000 ? entry.audioMs : null;
}

function addDuration(target, source) {
  const reports = source?.durationReports, ms = source?.audioMs;
  if (!Number.isSafeInteger(reports) || reports <= 0 || !Number.isSafeInteger(ms) || ms < 0) return;
  target.durationReports = (target.durationReports || 0) + reports;
  target.audioMs = (target.audioMs || 0) + ms;
}

function normalizedEntry(entry) {
  const at = tokenCount(entry.occurredAt || Date.now());
  return {
    eventId: String(entry.eventId || crypto.randomUUID()).slice(0, 128),
    keyId: String(entry.keyId).slice(0, 128), name: String(entry.name || '').slice(0, 60),
    model: String(entry.model || '').slice(0, 80), endpoint: String(entry.endpoint || 'chat').slice(0, 32),
    prompt: tokenCount(entry.prompt), completion: tokenCount(entry.completion),
    estimated: entry.estimated ? 1 : 0, audioMs: transcriptionMs(entry), at, day: new Date(at).toISOString().slice(0, 10),
  };
}

async function recordD1(entry, env) {
  const { db } = usageDbBinding(env);
  if (!db) return { recorded: false, backend: 'd1', error: '已选择 D1 用量存储，但缺少 USAGE_DB 或 DB 绑定；未回退到 KV。' };
  const state = dbState(db);
  if (state.pending >= MAX_D1_IN_FLIGHT) {
    const error = 'D1 用量写入繁忙，本 isolate 在途记账已达上限；此事件未排队，统计可能缺失。';
    await reportD1Failure(db, state, error);
    return { recorded: false, backend: 'd1', error };
  }
  state.pending += 1;
  try {
    const r = normalizedEntry(entry);
    await ensureD1(db);
    const generation = Number((await primaryDb(db).prepare('SELECT generation FROM gw_usage_meta WHERE id = 1').first()).generation);
    const write = async () => {
      const sql = primaryDb(db);
      // batch 是事务；触发器只在首次 INSERT 时原子 UPSERT 联合维度。
      // 固定 eventId 重试不会重复累加，reset 的 generation/时间栅栏不会复活旧事件。
      const results = checked(await sql.batch([
        sql.prepare(`INSERT OR IGNORE INTO gw_usage_events
          (event_id, generation, occurred_at, key_id, name, model, endpoint, day, prompt, completion, estimated)
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM gw_usage_meta WHERE id = 1`)
          .bind(r.eventId, generation, r.at, r.keyId, r.name, r.model, r.endpoint, r.day, r.prompt, r.completion, r.estimated),
        // Only the first event insert can contribute duration (including an authoritative zero).
        ...(r.audioMs === null ? [] : [sql.prepare(`INSERT INTO gw_usage_audio_duration (key_id, audio_ms, duration_reports)
          SELECT e.key_id, ?, 1 FROM gw_usage_events e JOIN gw_usage_meta m ON m.id = 1
          WHERE changes() > 0 AND e.event_id = ? AND e.generation = m.generation AND e.occurred_at >= m.reset_at
          ON CONFLICT (key_id) DO UPDATE SET audio_ms = audio_ms + excluded.audio_ms,
            duration_reports = duration_reports + excluded.duration_reports`)
          .bind(r.audioMs, r.eventId)]),
        sql.prepare('SELECT generation, updated_at FROM gw_usage_meta WHERE id = 1'),
      ]));
      return { recorded: true, backend: 'd1', eventId: r.eventId, duplicate: !Number(results[0]?.meta?.changes || 0) };
    };
    try { return await write(); }
    catch { return await write(); } // 最多一次幂等重试，网络模糊成功也安全。
  } catch (err) {
    const error = 'D1 用量写入失败（未回退 KV，统计可能缺失）：' + errorText(err);
    await reportD1Failure(db, state, error);
    return { recorded: false, backend: 'd1', error };
  } finally { state.pending -= 1; }
}

let delta = Object.create(null);
let deltaEvents = 0;
let lastFlushAt = 0;
let baseCache = null; // { at, value }

function blank() {
  return {
    calls: 0,
    prompt: 0,
    completion: 0,
    total: 0,
    estimatedCalls: 0,
    lastAt: 0,
    name: '',
    byModel: Object.create(null),
    byEndpoint: Object.create(null),
  };
}

// ---------- token 估算 ----------

// CJK 统一表意文字、假名、谚文、全角符号：这些在主流分词器里大约 1.5 字/token；
// 其余按经典的 4 字符/token 算。用正则一次性数出来，避免逐字符循环吃满 CPU 配额。
const CJK_RE = /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\u3000-\u303F\uFF00-\uFFEF]/g;
const ESTIMATE_CHAR_CAP = 400_000;

export function countCjk(str) {
  const m = String(str || '').match(CJK_RE);
  return m ? m.length : 0;
}

export function estimateFromCounts(chars, cjk) {
  const c = Math.max(0, Number(chars) || 0);
  const k = Math.min(c, Math.max(0, Number(cjk) || 0));
  return Math.ceil(k / 1.5 + (c - k) / 4);
}

export function estimateTokens(input) {
  if (!input) return 0;
  let str = typeof input === 'string' ? input : JSON.stringify(input);
  if (!str) return 0;
  if (str.length > ESTIMATE_CHAR_CAP) str = str.slice(0, ESTIMATE_CHAR_CAP);
  return estimateFromCounts(str.length, countCjk(str));
}

// ---------- 记账 ----------

/**
 * 新调用必须传 recordUsage(entry, env, ctx, settings)。返回永不 reject 的记账 Promise；
 * D1 自行注册 waitUntil，不需要等待数据库后再发响应。eventId 可由调用者提供，
 * 同一调用的重试必须复用；缺省在本次调用内生成并用于有限网络重试。
 * 旧单参数签名只保留 KV 内存行为，绝不根据 env.DB 自动改数据来源。
 */
export function recordUsage(entry, env, ctx, settings) {
  let task;
  try {
    if (!entry || !entry.keyId || settings?.trackUsage === false) {
      return Promise.resolve({ recorded: false, reason: 'disabled_or_no_key' });
    }
    const backend = usageBackend(settings);
    if (backend === 'd1') task = recordD1(entry, env);
    else { recordKv(entry); task = Promise.resolve({ recorded: true, backend: 'kv' }); }
  } catch (err) { task = Promise.resolve({ recorded: false, error: errorText(err) }); }
  task = task.catch((err) => ({ recorded: false, backend: settings?.usageBackend || 'kv', error: errorText(err) }));
  if (ctx && typeof ctx.waitUntil === 'function') {
    try { ctx.waitUntil(task); } catch { /* 某些调用者需自行 await；不能让计量影响响应。 */ }
  }
  return task;
}

function recordKv(entry) {
  const rec = delta[entry.keyId] || (delta[entry.keyId] = blank());
  const p = tokenCount(entry.prompt);
  const c = tokenCount(entry.completion);

  rec.calls += 1;
  rec.prompt += p;
  rec.completion += c;
  rec.total += p + c;
  if (entry.estimated) rec.estimatedCalls += 1;
  rec.lastAt = Date.now();
  if (entry.name) rec.name = String(entry.name).slice(0, 60);

  if (entry.model) {
    const key = String(entry.model).slice(0, 80);
    const m = rec.byModel[key] || (rec.byModel[key] = { calls: 0, tokens: 0 });
    m.calls += 1;
    m.tokens += p + c;
  }
  const ep = String(entry.endpoint || 'chat').slice(0, 32);
  const e = rec.byEndpoint[ep] || (rec.byEndpoint[ep] = { calls: 0 });
  e.calls += 1;
  const ms = transcriptionMs(entry);
  if (ms !== null) addDuration(e, { audioMs: ms, durationReports: 1 });

  deltaEvents += 1;
}

export function pendingUsageEvents() {
  return deltaEvents;
}

// ---------- 合并与裁剪 ----------

function mergeInto(target, src) {
  for (const id of Object.keys(src || {})) {
    const r = src[id];
    const t = target[id] || (target[id] = blank());
    t.calls += r.calls || 0;
    t.prompt += r.prompt || 0;
    t.completion += r.completion || 0;
    t.total += r.total || 0;
    t.estimatedCalls += r.estimatedCalls || 0;
    t.lastAt = Math.max(t.lastAt || 0, r.lastAt || 0);
    if (r.name) t.name = r.name;
    for (const k of Object.keys(r.byModel || {})) {
      const x = t.byModel[k] || (t.byModel[k] = { calls: 0, tokens: 0 });
      x.calls += r.byModel[k].calls || 0;
      x.tokens += r.byModel[k].tokens || 0;
    }
    for (const k of Object.keys(r.byEndpoint || {})) {
      const x = t.byEndpoint[k] || (t.byEndpoint[k] = { calls: 0 });
      x.calls += r.byEndpoint[k].calls || 0;
      if (k === TRANSCRIPTION_ENDPOINT) addDuration(x, r.byEndpoint[k]);
    }
  }
  return target;
}

function cloneKeys(src) {
  const out = Object.create(null);
  for (const id of Object.keys(src || {})) {
    const r = src[id];
    out[id] = {
      calls: r.calls || 0,
      prompt: r.prompt || 0,
      completion: r.completion || 0,
      total: r.total || 0,
      estimatedCalls: r.estimatedCalls || 0,
      lastAt: r.lastAt || 0,
      name: r.name || '',
      byModel: Object.fromEntries(Object.entries(r.byModel || {}).map(([k, v]) => [k, { ...v }])),
      byEndpoint: Object.fromEntries(Object.entries(r.byEndpoint || {}).map(([k, v]) => [k, { ...v }])),
    };
  }
  return out;
}

// KV 单值有大小上限，模型多了别让它无限膨胀：每把 key 只留调用最多的前 N 个模型。
function trimAll(keys) {
  for (const id of Object.keys(keys)) {
    const bm = keys[id].byModel || {};
    const names = Object.keys(bm);
    if (names.length <= MAX_MODELS_PER_KEY) continue;
    names.sort((a, b) => (bm[b].calls || 0) - (bm[a].calls || 0));
    const kept = Object.create(null);
    for (const n of names.slice(0, MAX_MODELS_PER_KEY)) kept[n] = bm[n];
    keys[id].byModel = kept;
  }
  return keys;
}

// ---------- KV ----------

async function loadBase(env, fresh) {
  const now = Date.now();
  if (!fresh && baseCache && now - baseCache.at < BASE_TTL_MS) return baseCache.value;
  if (!hasKv(env)) {
    const value = { updatedAt: 0, keys: Object.create(null) };
    baseCache = { at: now, value };
    return value;
  }
  const raw = await env.KV.get(USAGE_KEY, { type: 'json', cacheTtl: 60 });
  const value = {
    updatedAt: (raw && raw.updatedAt) || 0,
    keys: raw && raw.keys && typeof raw.keys === 'object' ? raw.keys : Object.create(null),
  };
  baseCache = { at: now, value };
  return value;
}

export async function flushUsage(env, { force = false, intervalSeconds = DEFAULT_FLUSH_SECONDS, settings } = {}) {
  let backend;
  try { backend = usageBackend(settings); }
  catch (err) { return { flushed: false, reason: 'error', error: errorText(err) }; }
  if (backend === 'd1') {
    try {
      await initializeUsageStorage(env, settings);
      return { flushed: false, backend, reason: 'per_event', message: 'D1 每个完成事件直接写入，无 KV delta 可 flush。' };
    } catch (err) { return { flushed: false, backend, reason: 'error', error: errorText(err) }; }
  }
  if (kvFlushInFlight) return kvFlushInFlight;
  const task = flushKv(env, { force, intervalSeconds });
  kvFlushInFlight = task;
  try { return await task; } finally { if (kvFlushInFlight === task) kvFlushInFlight = null; }
}

async function flushKv(env, { force, intervalSeconds }) {
  if (!deltaEvents) return { flushed: false, reason: 'empty' };
  if (!hasKv(env)) return { flushed: false, reason: 'no_kv' };
  const now = Date.now();
  const generation = kvGeneration;
  const wait = Math.max(MIN_FLUSH_SECONDS, Number(intervalSeconds) || DEFAULT_FLUSH_SECONDS) * 1000;
  if (!force && now - lastFlushAt < wait) return { flushed: false, reason: 'too_soon' };
  const pending = delta;
  const count = deltaEvents;
  delta = Object.create(null);
  deltaEvents = 0;
  lastFlushAt = now;
  try {
    const base = await loadBase(env, true);
    if (generation !== kvGeneration) return { flushed: false, reason: 'reset' };
    const value = { updatedAt: now, keys: trimAll(mergeInto(cloneKeys(base.keys), pending)) };
    await env.KV.put(USAGE_KEY, JSON.stringify(value));
    baseCache = { at: now, value };
    kvError = '';
    return { flushed: true, backend: 'kv', events: count };
  } catch (err) {
    if (generation === kvGeneration) { mergeInto(delta, pending); deltaEvents += count; }
    kvError = errorText(err);
    return { flushed: false, reason: 'error', error: kvError };
  }
}

export function maybeFlushUsage(env, ctx, settings) {
  if (settings?.trackUsage === false || !deltaEvents) return;
  try { if (usageBackend(settings) !== 'kv') return; } catch { return; }
  const interval = Math.max(MIN_FLUSH_SECONDS, Number(settings?.usageFlushSeconds) || DEFAULT_FLUSH_SECONDS);
  if (Date.now() - lastFlushAt < interval * 1000) return;
  const p = flushUsage(env, { intervalSeconds: interval, settings }).catch(() => {});
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(p);
}

export async function resetUsage(env, settings) {
  try {
    const backend = usageBackend(settings);
    if (backend === 'd1') {
      await initializeUsageStorage(env, settings);
      const { db } = usageDbBinding(env);
      const sql = primaryDb(db);
      const at = Date.now();
      checked(await sql.batch([
        sql.prepare(`UPDATE gw_usage_meta SET generation = generation + 1, reset_at = ?, updated_at = ?,
          last_error = '', last_error_at = 0, failed_events = 0 WHERE id = 1`).bind(at, at),
        sql.prepare('DELETE FROM gw_usage_totals'),
        sql.prepare('DELETE FROM gw_usage_audio_duration'),
        sql.prepare('DELETE FROM gw_usage_legacy'),
        // imports/event ID 墓碑不删除：同一历史不能再次导入，同一完成事件不能复活。
      ]));
      const state = dbState(db);
      state.error = ''; state.errorAt = 0; state.failed = 0;
      return { ok: true, backend, resetAt: at };
    }
    // 同 isolate 的在途 flush 先结束，再删 KV；删除失败时保留内存统计并返回失败。
    if (kvFlushInFlight) await kvFlushInFlight;
    if (hasKv(env)) await env.KV.delete(USAGE_KEY);
    kvGeneration += 1;
    delta = Object.create(null); deltaEvents = 0; lastFlushAt = Date.now(); kvError = '';
    const value = { updatedAt: Date.now(), keys: Object.create(null) };
    baseCache = { at: Date.now(), value };
    return { ok: true, backend, warning: 'KV reset 无法清空其他 isolate 的未落盘 delta，弱一致副本可能暂时显示旧值；强一致重置请使用 D1。' };
  } catch (err) { return { ok: false, error: errorText(err) }; }
}

function addD1Rows(rows) {
  const keys = Object.create(null);
  for (const row of rows) {
    const r = keys[row.key_id] || (keys[row.key_id] = blank());
    r.calls += Number(row.calls) || 0; r.prompt += Number(row.prompt) || 0;
    r.completion += Number(row.completion) || 0; r.total += Number(row.total) || 0;
    r.estimatedCalls += Number(row.estimated_calls) || 0;
    if (Number(row.last_at) >= r.lastAt) { r.lastAt = Number(row.last_at) || 0; if (row.name) r.name = row.name; }
    if (row.model) {
      const m = r.byModel[row.model] || (r.byModel[row.model] = { calls: 0, tokens: 0 });
      m.calls += Number(row.calls) || 0; m.tokens += Number(row.total) || 0;
    }
    const e = r.byEndpoint[row.endpoint] || (r.byEndpoint[row.endpoint] = { calls: 0 });
    e.calls += Number(row.calls) || 0;
  }
  return keys;
}

function legacyRows(rows) {
  const keys = Object.create(null);
  for (const row of rows) {
    let byModel, byEndpoint;
    try { byModel = JSON.parse(row.by_model); byEndpoint = JSON.parse(row.by_endpoint); }
    catch { throw new Error('D1 历史基线内容损坏，未将其静默当作零。'); }
    keys[row.key_id] = { ...blank(), calls: Number(row.calls), prompt: Number(row.prompt),
      completion: Number(row.completion), total: Number(row.total), estimatedCalls: Number(row.estimated_calls),
      lastAt: Number(row.last_at), name: row.name, byModel, byEndpoint };
  }
  return keys;
}

async function d1Snapshot(env) {
  await initializeUsageStorage(env, { usageBackend: 'd1' });
  const { db, name } = usageDbBinding(env);
  const sql = primaryDb(db);
  const result = checked(await sql.batch([
    sql.prepare(`SELECT key_id, model, endpoint, name, SUM(calls) calls, SUM(prompt) prompt,
      SUM(completion) completion, SUM(total) total, SUM(estimated_calls) estimated_calls, MAX(last_at) last_at
      FROM gw_usage_totals GROUP BY key_id, model, endpoint`),
    sql.prepare('SELECT * FROM gw_usage_legacy'),
    sql.prepare('SELECT * FROM gw_usage_meta WHERE id = 1'),
    sql.prepare("SELECT import_id, imported_at FROM gw_usage_imports WHERE import_id = 'kv-v1' AND applied = 1"),
    sql.prepare('SELECT key_id, audio_ms, duration_reports FROM gw_usage_audio_duration'),
  ]));
  const current = addD1Rows(result[0].results || []);
  for (const row of result[4].results || []) {
    const endpoint = current[row.key_id]?.byEndpoint[TRANSCRIPTION_ENDPOINT];
    if (endpoint) addDuration(endpoint, { audioMs: Number(row.audio_ms), durationReports: Number(row.duration_reports) });
  }
  const baseline = legacyRows(result[1].results || []);
  const meta = result[2].results?.[0] || {};
  const state = dbState(db);
  const error = state.error || meta.last_error || '';
  return {
    keys: mergeInto(cloneKeys(current), baseline), updatedAt: Number(meta.updated_at) || 0,
    legacy: baseline,
    storage: { backend: 'd1', binding: name, bound: true, state: error ? 'error' : state.pending ? 'pending' : 'ready',
      error, errorAt: state.errorAt || Number(meta.last_error_at) || 0,
      failedEvents: Math.max(state.failed, Number(meta.failed_events) || 0), pending: state.pending,
      consistency: 'primary', resetAt: Number(meta.reset_at) || 0,
      historyImported: Boolean(result[3].results?.length), historyImportedAt: Number(result[3].results?.[0]?.imported_at) || 0 },
  };
}

/** 面板始终只读取显式所选后端，失败不使用 KV 数字冒充 D1。 */
export async function usageSnapshot(env, keyRecords, settings) {
  let backend = settings?.usageBackend || 'kv';
  let base = { updatedAt: 0, keys: Object.create(null) };
  let legacy = Object.create(null);
  let storage;
  try {
    backend = usageBackend(settings);
    if (backend === 'd1') {
      base = await d1Snapshot(env); legacy = base.legacy; storage = base.storage;
    } else {
      base = await loadBase(env, true);
      base = { ...base, keys: mergeInto(cloneKeys(base.keys), delta) };
      storage = { backend, bound: hasKv(env), state: kvError ? 'error' : hasKv(env) ? 'ready' : 'memory',
        error: kvError, pending: deltaEvents, consistency: 'eventual-isolate-delta' };
    }
  } catch (err) {
    storage = { backend, bound: backend === 'd1' ? Boolean(usageDbBinding(env).db) : hasKv(env),
      state: 'error', error: errorText(err), pending: 0, consistency: backend === 'd1' ? 'primary' : 'eventual-isolate-delta' };
  }
  const merged = base.keys;
  const known = new Map((keyRecords || []).map((k) => [k.id, k]));
  const rows = [];
  for (const id of Object.keys(merged)) {
    const r = merged[id];
    const k = known.get(id);
    rows.push({
      id,
      name: (k && k.name) || r.name || '已删除的密钥',
      prefix: k ? k.prefix : '',
      tail: k ? k.tail : '',
      exists: Boolean(k),
      calls: r.calls,
      prompt: r.prompt,
      completion: r.completion,
      total: r.total,
      estimatedCalls: r.estimatedCalls,
      lastAt: r.lastAt,
      byModel: Object.keys(r.byModel || {})
        .map((n) => ({ name: n, calls: r.byModel[n].calls || 0, tokens: r.byModel[n].tokens || 0 }))
        .sort((a, b) => b.calls - a.calls),
      byEndpoint: Object.keys(r.byEndpoint || {})
        .map((name) => {
          const endpoint = r.byEndpoint[name], duration = {};
          if (name === TRANSCRIPTION_ENDPOINT) addDuration(duration, endpoint);
          return { name, calls: endpoint.calls || 0, ...(duration.durationReports
            ? { audioSeconds: duration.audioMs / 1000, durationReports: duration.durationReports } : {}) };
        })
        .sort((a, b) => b.calls - a.calls),
    });
  }
  // 还没被调用过的密钥也列出来，省得用户以为漏了
  for (const k of keyRecords || []) {
    if (merged[k.id]) continue;
    rows.push({
      id: k.id,
      name: k.name,
      prefix: k.prefix,
      tail: k.tail,
      exists: true,
      calls: 0,
      prompt: 0,
      completion: 0,
      total: 0,
      estimatedCalls: 0,
      lastAt: 0,
      byModel: [],
      byEndpoint: [],
    });
  }
  rows.sort((a, b) => b.calls - a.calls || b.total - a.total);

  const totals = rows.reduce(
    (acc, r) => {
      acc.calls += r.calls;
      acc.prompt += r.prompt;
      acc.completion += r.completion;
      acc.total += r.total;
      acc.estimatedCalls += r.estimatedCalls;
      return acc;
    },
    { calls: 0, prompt: 0, completion: 0, total: 0, estimatedCalls: 0 }
  );

  return {
    keys: rows,
    totals,
    storage,
    backend,
    legacyBaseline: Object.values(legacy).reduce((acc, r) => ({
      calls: acc.calls + r.calls, prompt: acc.prompt + r.prompt, completion: acc.completion + r.completion,
      total: acc.total + r.total, estimatedCalls: acc.estimatedCalls + r.estimatedCalls,
    }), { calls: 0, prompt: 0, completion: 0, total: 0, estimatedCalls: 0 }),
    persisted: storage.bound && storage.state !== 'error',
    tracking: !settings || settings.trackUsage !== false,
    flushSeconds: backend === 'd1' ? 0 : Math.max(MIN_FLUSH_SECONDS, Number(settings?.usageFlushSeconds) || DEFAULT_FLUSH_SECONDS),
    updatedAt: base.updatedAt,
    pending: storage.pending || 0,
  };
}

function sanitizeLegacy(raw) {
  const keys = Object.create(null);
  for (const id of Object.keys(raw?.keys || {}).sort()) {
    const r = raw.keys[id];
    if (!r || typeof r !== 'object') continue;
    const out = { ...blank(), name: String(r.name || '').slice(0, 60), calls: tokenCount(r.calls),
      prompt: tokenCount(r.prompt), completion: tokenCount(r.completion), total: tokenCount(r.total),
      estimatedCalls: tokenCount(r.estimatedCalls), lastAt: tokenCount(r.lastAt) };
    for (const model of Object.keys(r.byModel || {}).sort()) out.byModel[model] = {
      calls: tokenCount(r.byModel[model]?.calls), tokens: tokenCount(r.byModel[model]?.tokens),
    };
    for (const endpoint of Object.keys(r.byEndpoint || {}).sort()) {
      const value = r.byEndpoint[endpoint];
      const summary = out.byEndpoint[endpoint] = { calls: tokenCount(value?.calls) };
      if (endpoint === TRANSCRIPTION_ENDPOINT) addDuration(summary, value);
    }
    keys[id] = out;
  }
  return { updatedAt: tokenCount(raw?.updatedAt), keys };
}

/** 显式 KV 历史预览/确认。只读 KV 已持久化基线，不编造联合 day/model/endpoint。 */
export async function importUsageHistory(env, settings, { confirm = false, expectedDigest = '' } = {}) {
  if (usageBackend(settings) !== 'd1') throw new Error('请先显式选择 D1 后端，再导入 KV 历史基线。');
  if (!hasKv(env)) throw new Error('未绑定 KV，无法读取旧用量基线。');
  await initializeUsageStorage(env, settings);
  const { db } = usageDbBinding(env);
  const sql = primaryDb(db);
  const meta = await sql.prepare('SELECT generation FROM gw_usage_meta WHERE id = 1').first();
  const old = await sql.prepare("SELECT applied, imported_at FROM gw_usage_imports WHERE import_id = 'kv-v1'").first();
  if (old?.applied) return { ok: true, imported: false, alreadyImported: true, importedAt: Number(old.imported_at) };
  const source = sanitizeLegacy(await env.KV.get(USAGE_KEY, { type: 'json', cacheTtl: 60 }));
  const digest = await sha256Hex(JSON.stringify(source));
  const totals = Object.values(source.keys).reduce((a, r) => {
    for (const field of ['calls', 'prompt', 'completion', 'total', 'estimatedCalls']) a[field] += r[field];
    return a;
  }, { calls: 0, prompt: 0, completion: 0, total: 0, estimatedCalls: 0 });
  if (!confirm) return { ok: true, preview: true, digest, totals, keys: Object.keys(source.keys).length,
    sourceUpdatedAt: source.updatedAt,
    warning: '仅导入 KV 已落盘的弱一致历史（不包含各 isolate 未落盘 delta）。独立历史基线不具有日期/模型/端点联合维度；每个 D1 数据库仅能导入一次，reset 后也不能重复导入。' };
  if (!expectedDigest || expectedDigest !== digest) throw new Error('KV 历史已变化或尚未确认预览，请重新预览后使用 digest 确认导入。');
  if (!Object.keys(source.keys).length) return { ok: true, imported: false, reason: 'empty' };
  const token = crypto.randomUUID();
  const at = Date.now();
  const generation = Number(meta.generation);
  const statements = [
    sql.prepare(`INSERT OR IGNORE INTO gw_usage_imports (import_id, token, generation, applied, imported_at)
      SELECT 'kv-v1', ?, generation, 0, ? FROM gw_usage_meta WHERE id = 1 AND generation = ?`)
      .bind(token, at, generation),
  ];
  for (const [id, r] of Object.entries(source.keys)) {
    statements.push(sql.prepare(`INSERT OR IGNORE INTO gw_usage_legacy
      (key_id, name, calls, prompt, completion, total, estimated_calls, last_at, by_model, by_endpoint, imported_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM gw_usage_imports WHERE import_id = 'kv-v1' AND token = ? AND applied = 0
        AND generation = (SELECT generation FROM gw_usage_meta WHERE id = 1))`)
      .bind(id, r.name, r.calls, r.prompt, r.completion, r.total, r.estimatedCalls, r.lastAt,
        JSON.stringify(r.byModel), JSON.stringify(r.byEndpoint), at, token));
  }
  statements.push(sql.prepare("UPDATE gw_usage_imports SET applied = 1 WHERE import_id = 'kv-v1' AND token = ? AND generation = (SELECT generation FROM gw_usage_meta WHERE id = 1)").bind(token));
  statements.push(sql.prepare(`UPDATE gw_usage_meta SET updated_at = MAX(updated_at, ?) WHERE id = 1
    AND EXISTS (SELECT 1 FROM gw_usage_imports WHERE import_id = 'kv-v1' AND token = ? AND applied = 1)`)
    .bind(at, token));
  const apply = () => sql.batch(statements).then(checked);
  try { await apply(); } catch { await apply(); } // 同 token 全事务重试不会二次插入。
  const marker = await sql.prepare("SELECT token, applied FROM gw_usage_imports WHERE import_id = 'kv-v1'").first();
  if (!marker?.applied) throw new Error('导入与 reset 冲突，未应用历史；请重新预览。');
  return { ok: true, imported: marker.token === token, alreadyImported: marker.token !== token, totals, importedAt: at };
}

// ---------- 响应体计量 ----------

function numOr(a, b) {
  const x = Number(a);
  if (Number.isFinite(x) && x > 0) return x;
  const y = Number(b);
  return Number.isFinite(y) && y > 0 ? y : 0;
}

export function usageFromJson(obj) {
  const u = obj && (obj.usage || obj.response?.usage);
  if (!u || typeof u !== 'object') return null;
  const valid = (value) => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value)) && Number(value) >= 0;
  if (!['prompt_tokens', 'input_tokens', 'completion_tokens', 'output_tokens'].some((key) => valid(u[key]))) return null;
  const prompt = numOr(u.prompt_tokens, u.input_tokens);
  const completion = numOr(u.completion_tokens, u.output_tokens);
  // 合法 0/0 也是上游真值，不能因为总数为零就改成 estimated。
  return { prompt, completion };
}

function usageFromLine(line) {
  const s = String(line || '').trim();
  if (!s || s.indexOf('"usage"') < 0) return null;
  const payload = s.startsWith('data:') ? s.slice(5).trim() : s;
  if (!payload || payload === '[DONE]') return null;
  try {
    return usageFromJson(JSON.parse(payload));
  } catch {
    return null;
  }
}

function jsonContent(obj) {
  let text = '';
  for (const item of Array.isArray(obj?.output) ? obj.output : []) {
    for (const part of item.content || item.summary || []) if (typeof part.text === 'string') text += part.text;
    if (typeof item.arguments === 'string') text += item.arguments;
    if (typeof item.input === 'string') text += item.input;
  }
  const choices = obj && obj.choices;
  if (Array.isArray(choices)) {
    for (const c of choices) {
      const msg = (c && (c.message || c.delta)) || {};
      if (typeof msg.content === 'string') text += msg.content;
      if (typeof msg.reasoning_content === 'string') text += msg.reasoning_content;
      if (typeof c.text === 'string') text += c.text;
    }
  }
  return text;
}

/**
 * 把上游响应体原样透传，同时顺手把 usage / 输出字符数数出来。
 * 不缓冲、不改内容，chunk 进来就 enqueue 出去，流式体验完全不受影响。
 */
export function meterBody(readable, { stream, responses = false, onDone }) {
  const dec = new TextDecoder();
  const CONTENT_RE = /"(?:content|text|reasoning_content)"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
  let usage = null;
  let outChars = 0;
  let outCjk = 0;
  let buf = '';

  function handleLine(line) {
    if (!line) return;
    const u = usageFromLine(line);
    if (u) usage = u;
    try {
      const event = JSON.parse(line.startsWith('data:') ? line.slice(5).trim() : line);
      if (event.type?.startsWith('response.') || event.type === 'error') {
        if (typeof event.delta === 'string') { outChars += event.delta.length; outCjk += countCjk(event.delta); }
        return; // done/completed snapshots repeat deltas and must not be counted twice.
      }
    } catch { /* Existing Chat metering below handles its wire format. */ }
    CONTENT_RE.lastIndex = 0;
    let m;
    while ((m = CONTENT_RE.exec(line))) {
      const t = m[1];
      outChars += t.length;
      outCjk += countCjk(t);
    }
  }

  return readable.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        controller.enqueue(chunk);
        try {
          buf += dec.decode(chunk, { stream: true });
          if (!stream) {
            // 非流式响应体通常几 KB，整体攒起来最后一次 JSON.parse 最准。
            // 万一遇到超大响应（比如一次要几千条 embedding），改成只留尾部窗口：
            // OpenAI 格式里 usage 在 JSON 末尾，留尾巴仍然能扫到，也不会把内存和 CPU 吃穿。
            if (buf.length > (responses ? 8_388_608 : 1_048_576)) buf = buf.slice(-262_144);
            return;
          }
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            handleLine(buf.slice(0, i));
            buf = buf.slice(i + 1);
          }
          // 上游一直不发换行时别让缓冲无限涨
          if (buf.length > (responses ? 8_388_608 : 262_144)) {
            handleLine(buf);
            buf = '';
          }
        } catch {
          /* 计量出错绝不能影响转发 */
        }
      },
      flush() {
        try {
          buf += dec.decode();
          if (stream) {
            handleLine(buf);
          } else {
            let parsed = null;
            try {
              parsed = JSON.parse(buf);
            } catch {
              parsed = null;
            }
            if (parsed) {
              usage = usageFromJson(parsed);
              const t = jsonContent(parsed);
              outChars = t.length;
              outCjk = countCjk(t);
            } else {
              handleLine(buf);
            }
          }
          onDone({ usage, outChars, outCjk });
        } catch {
          /* 同上 */
        }
      },
    })
  );
}
