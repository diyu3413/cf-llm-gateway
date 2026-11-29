// AgentSession：每个会话对应一个 Durable Object 实例。
//
// 职责：
//  - 消息历史的唯一事实源（DO 自带 SQLite，D1 只存会话列表的标题/时间戳）
//  - WebSocket（可休眠式）：打字机增量、工具卡片事件实时推给浏览器
//  - 工具循环：接 agentloop.js，把 R2/D1 能力注入进去
//  - 定时任务：schedule_task 落本实例存储，用 alarm 到点唤醒自己继续干活
//
// 单飞约束：一个会话同一时刻只跑一轮回复（busy 锁），后来的消息直接拒绝，
// 前端在 busy 期间把输入框换成停止按钮 —— 简单、可预期，比排队好解释。

import { DurableObject } from 'cloudflare:workers';
import { getSettings } from '../lib/settings.js';
import { agentFeatures, supportsSessionModels } from '../lib/features.js';
import { runAgentTurn, chatTools, contextCharBudget } from '../lib/agentloop.js';
import { buildFetchChat } from '../lib/fetchchat.js';
import { SessionImages } from '../lib/session-images.js';
import { buildSystemPrompt, fileOverviewText } from '../lib/prompts.js';
import { wsList, wsRead, wsWrite, wsEdit, wsDelete, wsSearch } from '../lib/workspace.js';
import { webToolsSchema, webFetchEnabled, webSearchEnabled, execWebTool } from '../lib/webtools.js';
import { normalizeWorkspacePath, truncateChars } from '../lib/textutil.js';
import { readJsonBody, agentServerError, apiError } from '../lib/http.js';

const TASK_PENDING = 1, TASK_DONE = 2, TASK_CANCELLED = 3, TASK_RUNNING = 4, TASK_FAILED = 5, TASK_WAITING = 6;
const MAX_TASK_ATTEMPTS = 3;
const AUTO_MODELS = new Set(['', 'auto', 'default', 'gateway', 'gw', 'any']);

export class AgentSession extends DurableObject {
  constructor(state, env) {
    super(state, env);
    this.state = state;
    this.env = env;
    // index.js 用 idFromName(会话id) 定位实例，这里把名字记下来，
    // alarm 唤醒时没有请求上下文也能更新 D1 里的会话时间戳。
    this._sessionId = (state.id && state.id.name) || '';
    this.busy = false;
    this.abortCtl = null;
    this.sql = state.storage.sql;
    if (supportsSessionModels(env)) {
      this.sql.exec('CREATE TABLE IF NOT EXISTS session_config (id INTEGER PRIMARY KEY CHECK (id = 1), model TEXT NOT NULL, revision INTEGER NOT NULL)');
    }
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS messages (' +
        'seq INTEGER PRIMARY KEY AUTOINCREMENT, ' +
        'role TEXT NOT NULL, ' +
        'content TEXT NOT NULL DEFAULT "", ' +
        'tool_calls TEXT NOT NULL DEFAULT "", ' +
        'tool_call_id TEXT NOT NULL DEFAULT "", ' +
        'created_at INTEGER NOT NULL, ' +
        'reasoning TEXT NOT NULL DEFAULT ""' +
        ')'
    );
    this.images = new SessionImages(state, env);
    // 旧库补列：SQLite 的 ADD COLUMN 没有 IF NOT EXISTS，靠异常吞掉重复执行
    try {
      this.sql.exec('ALTER TABLE messages ADD COLUMN reasoning TEXT NOT NULL DEFAULT ""');
    } catch {
      /* 列已存在 */
    }
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS tasks (' +
        'id TEXT PRIMARY KEY, ' +
        'instruction TEXT NOT NULL, ' +
        'due_at INTEGER NOT NULL, ' +
        'status INTEGER NOT NULL DEFAULT 1, ' + // 1 待执行 2 已执行 3 已取消
        'created_at INTEGER NOT NULL' +
        ')'
    );
    // 兼容已有 DO SQLite，无需外部 migration。
    const cols = new Set(this.sql.exec('PRAGMA table_info(tasks)').toArray().map((c) => c.name));
    for (const [name, type] of [
      ['attempts', 'INTEGER NOT NULL DEFAULT 0'], ['last_error', 'TEXT NOT NULL DEFAULT ""'],
      ['started_at', 'INTEGER NOT NULL DEFAULT 0'], ['finished_at', 'INTEGER NOT NULL DEFAULT 0'],
      ['retryable', 'INTEGER NOT NULL DEFAULT 0'],
    ]) {
      if (!cols.has(name)) this.sql.exec('ALTER TABLE tasks ADD COLUMN ' + name + ' ' + type);
    }
    // 实例在执行中重启：副作用完成度未知，不交给平台无限重跑。
    this.sql.exec('UPDATE tasks SET status = 5, retryable = 0, last_error = ?1, finished_at = ?2 WHERE status = 4',
      '执行中断，副作用状态未知；请检查工作区后手动重试。', Date.now());
  }

  // ---------- 对内 HTTP ----------

  async fetch(request) {
    const url = new URL(request.url);
    try {
      switch (url.pathname) {
        case '/stream':
          return this.upgradeStream(request);
        case '/config':
          return await this.handleSessionConfig(request);
        case '/image':
        case '/imagefile':
          return await this.images.handle(request, { closing: () => this.deleting || this.resetting, sessionId: this._sessionId, waitUntil: (work) => this.state.waitUntil(work) });
        case '/history':
          return this.json(this.messagePage(url.searchParams.get('before'), url.searchParams.get('limit')));
        case '/tasks':
          return this.json({ tasks: this.pendingTasks() });
        case '/usage':
          return this.json({ usage: (await this.state.storage.get('session_usage')) || null });
        case '/message':
          return await this.restMessage(request);
        case '/approvals':
          return this.json({ approvals: await this.activeApprovals() });
        case '/approve':
          return await this.approveTool(request);
        case '/retry-task':
          return await this.retryTask(request);
        case '/stop':
          if (this.abortCtl) this.abortCtl.abort(new Error('stopped'));
          else if (!this.busy) await this.cancelPausedTurn('用户已停止，待确认操作未执行。');
          return this.json({ ok: true });
        case '/reset':
        case '/delete': {
          if (url.pathname === '/delete' && this.deleting && !this.resetting) return this.json({ ok: true });
          if (this.busy || this.images.active || this.resetting || this.deleting) return this.json({ error: '会话忙，请等待聊天或生图结束。' }, 409);
          const deleting = url.pathname === '/delete';
          this.resetting = true;
          let complete = false;
          if (deleting) this.deleting = true;
          try {
            try { await this.images.clear(); }
            catch { return apiError(503, '未能清理 R2 中的会话图片，请稍后重试。'); }
            if (deleting) {
              await this.state.storage.deleteAlarm();
              await this.state.storage.deleteAll();
            } else {
              await this.state.storage.delete('tool_approvals');
              await this.state.storage.delete('tool_continuation');
              this.sql.exec('DELETE FROM messages');
              this.sql.exec('UPDATE tasks SET status = 3 WHERE status IN (1, 6)');
              await this.state.storage.deleteAlarm();
              this.broadcast({ type: 'tasks', tasks: [] });
            }
            complete = true;
            return this.json({ ok: true });
          } finally {
            this.resetting = false;
            if (deleting && !complete) this.deleting = false;
          }
        }
        default:
          return this.json({ error: 'DO 里没有这个路径：' + url.pathname }, 404);
      }
    } catch (err) {
      if (err.status === 413 || err.status === 400) return this.json({ error: err.message }, err.status);
      return agentServerError(err, this.env);
    }
  }

  json(data, status = 200) {
    return new Response(JSON.stringify(data), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  upgradeStream() {
    const pair = new WebSocketPair();
    this.state.acceptWebSocket(pair[1]);
    // 连上先报个到，让前端确认会话还活着、当前是否在忙
    const config = supportsSessionModels(this.env) && !this.deleting ? this.readSessionConfig() : null;
    this.send(pair[1], { type: 'hello', busy: this.busy && !this.approvalMaintenance, ...(config ? { config } : {}) });
    this.send(pair[1], { type: 'tasks', tasks: this.pendingTasks() });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async restMessage(request) {
    let body = {};
    try {
      body = await readJsonBody(request);
    } catch (err) {
      if (err.status === 413) throw err;
      /* 空体按参数缺失处理 */
    }
    const text = String(body.text || '').trim();
    if (!text) return this.json({ ok: false, error: '消息不能为空。' }, 400);
    if (this.busy) return this.json({ ok: false, error: '会话正在处理上一条消息。', busy: true }, 409);
    const events = [];
    const result = await this.runTurn(text, (e) => events.push(e));
    return this.json({ ok: result.ok, waitingForApproval: Boolean(result.waitingForApproval), events, result: { usage: result.usage, filesTouched: result.filesTouched, error: result.error || '' } });
  }

  // ---------- WebSocket（可休眠） ----------

  async webSocketMessage(ws, raw) {
    let msg = null;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : String(raw));
    } catch {
      return;
    }
    if (msg.type === 'ping') {
      this.send(ws, { type: 'pong', t: Date.now() });
      return;
    }
    if (msg.type === 'stop') {
      if (this.abortCtl) this.abortCtl.abort(new Error('已手动停止。'));
      else if (!this.busy) await this.cancelPausedTurn('用户已停止，待确认操作未执行。');
      return;
    }
    if (msg.type === 'user_message') {
      const text = String(msg.text || '').trim();
      if (!text) return;
      if (this.busy) {
        this.send(ws, { type: 'error', message: '上一条还没处理完，先等它说完，或点停止。' });
        return;
      }
      // 不 await：轮次可能跑几分钟，WebSocket 消息处理必须立刻返回
      this.runTurn(text, (e) => this.broadcast(e)).catch(() => {});
    }
  }

  webSocketClose() {
    /* 回合不因断线而中断：模型调用继续跑，结果照常入库，重连后看得到 */
  }

  webSocketError() {
    /* 同上 */
  }

  send(ws, event) {
    try {
      ws.send(JSON.stringify(event));
    } catch {
      /* 连接已死，忽略 */
    }
  }

  broadcast(event) {
    for (const ws of this.state.getWebSockets()) this.send(ws, event);
  }

  // ---------- 会话模型 ----------

  readSessionConfig() {
    return this.sql.exec('SELECT model, revision FROM session_config WHERE id = 1').toArray()[0] || null;
  }

  initSessionConfig(defaultModel) {
    const model = String(defaultModel || '').trim();
    // 读取默认值期间可能已有另一个请求初始化或更新；绝不覆盖已经保存的模型。
    this.sql.exec('INSERT OR IGNORE INTO session_config (id, model, revision) VALUES (1, ?1, 1)',
      AUTO_MODELS.has(model.toLowerCase()) ? 'auto' : model);
    return this.readSessionConfig();
  }

  async handleSessionConfig(request) {
    if (!supportsSessionModels(this.env)) return apiError(404, '此部署未启用会话模型配置。');
    if (this.deleting) return apiError(404, '会话不存在。');
    if (request.method === 'GET') {
      let config = this.readSessionConfig();
      if (!config) {
        const settings = await getSettings(this.env.DB, { strict: true });
        if (this.deleting) return apiError(404, '会话不存在。');
        config = this.initSessionConfig(settings.model);
      }
      return this.json({ config });
    }
    if (request.method !== 'PATCH') return apiError(405, '不支持此请求方法。');
    if (this.busy) return apiError(409, '会话正在运行，请在本轮结束后切换模型。');
    const body = await readJsonBody(request, 4096);
    const model = body && typeof body.model === 'string' ? body.model.trim() : '';
    if (!model) return apiError(400, '请选择聊天模型或 auto。');
    if (model !== 'auto') {
      const { models } = await agentFeatures(this.env);
      if (AUTO_MODELS.has(model.toLowerCase()) || !models.some((item) => item.id === model && item.kind === 'chat')) {
        return apiError(400, '该模型未启用或不适用于对话，请重新选择。');
      }
    }
    // 等请求体和网关配置时可能有对话/闹钟启动；提交前重新检查，此后同步写入。
    if (this.deleting) return apiError(404, '会话不存在。');
    if (this.busy) return apiError(409, '会话正在运行，请在本轮结束后切换模型。');
    const config = this.sql.exec(
      'INSERT INTO session_config (id, model, revision) VALUES (1, ?1, 1) ' +
      'ON CONFLICT(id) DO UPDATE SET model = excluded.model, revision = session_config.revision + 1 RETURNING model, revision',
      model,
    ).toArray()[0];
    this.broadcast({ type: 'session_config', config });
    return this.json({ config });
  }

  // ---------- 历史与任务 ----------

  messagePage(before, limit = 100) {
    const size = Math.min(200, Math.max(1, Math.floor(Number(limit) || 100)));
    const seq = before === null || before === undefined || before === '' ? Number.MAX_SAFE_INTEGER : Number(before);
    if (!Number.isSafeInteger(seq) || seq <= 0) throw Object.assign(new Error('历史游标不合法。'), { status: 400 });
    const rows = this.sql.exec('SELECT seq, role, content, tool_calls, tool_call_id, created_at, reasoning FROM messages WHERE seq < ?1 ORDER BY seq DESC LIMIT ?2', seq, size + 1).toArray();
    const hasMore = rows.length > size;
    const messages = rows.slice(0, size).reverse();
    for (const row of messages) if (row.role === 'image') {
      row.image = this.images.present(JSON.parse(row.content));
      row.content = '';
    }
    return { messages, has_more: hasMore, next_before: hasMore ? messages[0].seq : null };
  }

  loadMessages() { return this.messagePage().messages; }

  contextMessages(budget = 96000) {
    const rows = [];
    let before = Number.MAX_SAFE_INTEGER, chars = 0;
    const hardLimit = Math.min(1000000, Math.max(256000, budget * 2));
    for (let page = 0; page < 400; page++) {
      const batch = this.sql.exec('SELECT seq, role, substr(content, 1, ?2) AS content, substr(tool_calls, 1, ?2) AS tool_calls, length(content) + length(tool_calls) AS original_chars, tool_call_id FROM messages WHERE seq < ?1 AND image_id IS NULL ORDER BY seq DESC LIMIT 10', before, hardLimit).toArray();
      if (!batch.length) return rows.reverse();
      for (const row of batch) {
        if (row.original_chars > hardLimit || chars + row.content.length + row.tool_calls.length > hardLimit) throw new Error('最近一段会话超出上下文安全上限，请新建会话后继续。');
        rows.push(row); chars += row.content.length + row.tool_calls.length;
        if (row.role === 'user' && chars >= budget) return rows.reverse();
      }
      before = batch[batch.length - 1].seq;
    }
    throw new Error('最近一段会话过长，请新建会话后继续。');
  }

  pendingTasks() {
    return this.sql
      .exec('SELECT id, instruction, due_at, created_at, status, attempts, last_error, started_at, finished_at, retryable FROM tasks WHERE status IN (1, 4, 5, 6) ORDER BY due_at')
      .toArray();
  }

  // ---------- 工具执行 ----------

  makeExecTool(settings, { turnId = '', authorization = null } = {}) {
    let authorized = false;
    return async (name, args, { callId = '' } = {}) => {
      if (name === 'workspace_delete') {
        // Authorization is server-owned and tied to one exact call, never model args.
        if (!authorized && authorization && authorization.turn_id === turnId && authorization.tool_call_id === callId &&
            authorization.name === name && JSON.stringify(authorization.args) === JSON.stringify(args)) {
          authorized = true;
          if (!authorization.confirm) return { ok: false, cancelled: true, error: '用户已拒绝此操作，不得重新请求或变形重试。' };
          return wsDelete(this.env.WORKSPACE, this.env.DB, args.paths);
        }
        const approvals = ((await this.state.storage.get('tool_approvals')) || []).filter((a) => a.name === 'workspace_delete' && a.expires_at > Date.now());
        if (approvals.length >= 20) return { ok: false, error: '待确认操作过多，请先处理现有确认。' };
        const item = { id: crypto.randomUUID(), turn_id: turnId, tool_call_id: callId, name, args, expires_at: Date.now() + 10 * 60_000 };
        approvals.push(item);
        await this.state.storage.put('tool_approvals', approvals);
        this.broadcast({ type: 'approvals', approvals });
        return { ok: false, requires_confirmation: true, approval_id: item.id, error: '操作已暂停，等待用户检查完整参数后确认。' };
      }
      const r2 = this.env.WORKSPACE;
      const db = this.env.DB;
      switch (name) {
        case 'workspace_list':
          return wsList(r2, args.prefix, args.cursor);
        case 'workspace_read':
          return wsRead(r2, args.path, args.offset, settings.readMaxChars, db);
        case 'workspace_write':
          return wsWrite(r2, db, args.path, args.content, settings.writeMaxChars);
        case 'workspace_edit':
          return wsEdit(r2, db, args.path, args.old_string, args.new_string, settings.writeMaxChars);
        case 'workspace_delete':
          return wsDelete(r2, db, args.paths);
        case 'workspace_search':
          return wsSearch(db, args.query, 10, r2, true);
        case 'web_search':
        case 'web_fetch':
          if ((name === 'web_search' && !webSearchEnabled(settings)) || (name === 'web_fetch' && !webFetchEnabled(settings))) return { ok: false, error: '联网工具已关闭。' };
          return execWebTool(name, args, settings, { signal: this.abortCtl?.signal });
        case 'schedule_task':
          return this.scheduleTask(args, settings);
        default:
          return { ok: false, error: '没有这个工具：' + name };
      }
    };
  }

  // Settle every unexecuted call before abandoning a paused turn, so the next
  // model request never contains dangling calls or stale authorization results.
  async cancelContinuation(error) {
    const pending = await this.state.storage.get('tool_continuation');
    const afterSeq = pending?.afterSeq ?? (this.sql.exec('SELECT MAX(seq) AS seq FROM messages WHERE role = ?1', 'user').toArray()[0]?.seq || 0);
    const batches = this.sql.exec('SELECT tool_calls FROM messages WHERE seq > ?1 AND tool_calls != ?2', afterSeq, '').toArray();
    const calls = batches.flatMap(row => JSON.parse(row.tool_calls));
    let settled = 0;
    for (const call of calls) {
      const exists = this.sql.exec('SELECT seq FROM messages WHERE seq > ?1 AND role = ?2 AND tool_call_id = ?3 LIMIT 1', afterSeq, 'tool', call.id).toArray().length;
      if (!exists) {
        this.sql.exec('INSERT INTO messages (role, content, tool_call_id, created_at) VALUES (?1, ?2, ?3, ?4)',
          'tool', JSON.stringify({ ok: false, skipped: true, error }), call.id, Date.now());
        settled++;
      }
    }
    if (pending?.taskId) this.sql.exec('UPDATE tasks SET status = 5, last_error = ?1, finished_at = ?2 WHERE id = ?3 AND status IN (4,6)', error, Date.now(), pending.taskId);
    await this.state.storage.delete('tool_continuation');
    await this.state.storage.delete('tool_approvals');
    this.broadcast({ type: 'approvals', approvals: [] });
    if (settled) this.broadcast({ type: 'notice', text: error });
    await this.rearmAlarm();
    if (pending?.taskId) this.broadcast({ type: 'tasks', tasks: this.pendingTasks() });
  }

  async cancelPausedTurn(error) {
    if (this.busy || this.resetting || this.deleting) return;
    this.busy = true;
    this.approvalMaintenance = true;
    try { await this.cancelContinuation(error); } finally { this.busy = false; this.approvalMaintenance = false; }
  }

  async activeApprovals() {
    if (this.resetting || this.deleting) return [];
    if (this.busy) return ((await this.state.storage.get('tool_approvals')) || []).filter(item => item.name === 'workspace_delete' && item.expires_at > Date.now());
    this.busy = true; // Expiry cleanup must not race an approval or a fresh turn.
    this.approvalMaintenance = true;
    try {
      const approvals = (await this.state.storage.get('tool_approvals')) || [];
      const pending = await this.state.storage.get('tool_continuation');
      if ((approvals.length && !pending) || (pending && (pending.executing || !approvals.some(item => item.name === 'workspace_delete' && item.turn_id === pending.turnId && item.expires_at > Date.now())))) {
        await this.cancelContinuation(pending?.executing ? '执行中断，操作结果可能已提交；未自动重放，请检查后重新提问。' : '确认已过期或失效，待确认操作未执行。');
        return [];
      }
      return approvals.filter(item => item.name === 'workspace_delete' && item.expires_at > Date.now());
    } finally { this.busy = false; this.approvalMaintenance = false; }
  }

  async approveTool(request) {
    const body = await readJsonBody(request, 4096);
    if (!body || typeof body.id !== 'string' || typeof body.confirm !== 'boolean') return this.json({ error: '确认请求需要授权 id 和布尔值 confirm。' }, 400);
    if (this.busy || this.resetting || this.deleting) return this.json({ error: '会话正在处理，请等回合结束再确认。' }, 409);
    this.busy = true; // Held before the first storage await; duplicate clicks cannot race.
    try {
      const approvals = (await this.state.storage.get('tool_approvals')) || [];
      const item = approvals.find(item => item.id === body.id);
      if (!item) return this.json({ error: '确认已过期或已被使用。' }, 409);
      const pending = await this.state.storage.get('tool_continuation');
      const call = pending?.pendingCalls?.[0];
      if (item.name !== 'workspace_delete' || item.expires_at <= Date.now() || !pending || pending.executing || item.turn_id !== pending.turnId ||
          item.tool_call_id !== call?.id || item.name !== call?.function.name || JSON.stringify(item.args) !== (call ? JSON.stringify(JSON.parse(call.function.arguments)) : '')) {
        await this.cancelContinuation('确认已过期或续跑上下文已失效，请重新提问。');
        return this.json({ error: '确认已过期或续跑上下文已失效，请重新提问。' }, 409);
      }
      // Consume before execution. A restart never retries an unknown side effect.
      await this.state.storage.put('tool_approvals', []);
      await this.state.storage.put('tool_continuation', { ...pending, executing: true });
      this.broadcast({ type: 'approvals', approvals: [] });
      const events = [];
      const result = await this.runTurn(pending.userText, event => { events.push(event); this.broadcast(event); },
        { lockHeld: true, resume: pending, authorization: { ...item, confirm: body.confirm }, turnId: pending.turnId, taskId: pending.taskId });
      return this.json({ ok: result.ok, cancelled: !body.confirm, waitingForApproval: Boolean(result.waitingForApproval), events, error: result.error || '' });
    } finally { this.busy = false; }
  }

  async retryTask(request) {
    const body = await readJsonBody(request, 4096);
    if (this.busy || this.resetting || this.deleting) return this.json({ error: '会话忙，请稍后重试。' }, 409);
    this.sql.exec('UPDATE tasks SET status = 1, attempts = 0, due_at = ?1, retryable = 0 WHERE id = ?2 AND status = 5', Date.now() + 1000, String(body.id || ''));
    await this.rearmAlarm();
    this.broadcast({ type: 'tasks', tasks: this.pendingTasks() });
    return this.json({ ok: true });
  }

  logTaskFailure(id, code) {
    if (this.env.SILENCE_ERRORS === '1') return;
    // id 来自持久任务，避免任意指令/消息/URL/密钥进入运维日志。
    const taskId = /^[A-Za-z0-9_-]{1,80}$/.test(id) ? id : 'unknown';
    const safeCode = ['alarm_setup_failed', 'task_retry_scheduled', 'task_failed'].includes(code) ? code : 'task_failed';
    console.error('agent task failure:', { request_id: crypto.randomUUID(), task_id: taskId, code: safeCode });
  }

  async scheduleTask(args, settings) {
    if (settings.scheduleEnabled === false) return { ok: false, error: '定时任务功能已在设置里关闭。' };
    const minutes = Math.round(Number(args.delay_minutes));
    const instruction = String(args.instruction || '').trim();
    if (!Number.isFinite(minutes) || minutes < 1) return { ok: false, error: 'delay_minutes 至少 1 分钟。' };
    if (minutes > 43_200) return { ok: false, error: '最多安排 30 天内（43200 分钟）。' };
    if (!instruction) return { ok: false, error: 'instruction 不能为空，未来的你只能看到这段话。' };
    const id = 'task_' + Math.random().toString(36).slice(2, 10);
    const dueAt = Date.now() + minutes * 60_000;
    this.sql.exec('INSERT INTO tasks (id, instruction, due_at, status, created_at) VALUES (?1, ?2, ?3, 1, ?4)', id, instruction, dueAt, Date.now());
    try {
      const existing = await this.state.storage.getAlarm();
      if (!existing || dueAt < existing) await this.state.storage.setAlarm(dueAt);
    } catch (err) {
      this.sql.exec('UPDATE tasks SET status = 5, last_error = ?1, finished_at = ?2 WHERE id = ?3', '设置闹钟失败：' + String(err.message || err), Date.now(), id);
      this.logTaskFailure(id, 'alarm_setup_failed');
      return { ok: false, id, error: '任务已登记但闹钟设置失败，请手动重试。' };
    }
    this.broadcast({ type: 'tasks', tasks: this.pendingTasks() });
    return { ok: true, id, due_at: dueAt, delay_minutes: minutes };
  }

  // ---------- 回合 ----------

  async runTurn(userText, emit, { lockHeld = false, resume = null, authorization = null, turnId = crypto.randomUUID(), taskId = null } = {}) {
    if (this.resetting || this.deleting || (!lockHeld && this.busy)) return { ok: false, error: '会话忙。', reason: 'busy', retryable: false };
    this.busy = true;
    this.abortCtl = new AbortController();
    let result;
    try {
      if (!resume) await this.cancelContinuation('用户已发起新消息，旧待确认操作未执行。');
      const sessionModels = supportsSessionModels(this.env);
      if (sessionModels && this.deleting) throw new Error('会话不存在。');
      const config = sessionModels ? this.readSessionConfig() : null;
      const settings = await getSettings(this.env.DB, { strict: sessionModels && !config });
      // REST、WebSocket 和闹钟都走这里；模型在一轮开始时确定，工具循环中不变。
      if (sessionModels) settings.model = (config || this.initSessionConfig(settings.model)).model;
      if (resume) settings.model = resume.model;
      const fetchChat = buildFetchChat(this.env, settings);
      const contextWindow = fetchChat.contextWindowPromise ? await fetchChat.contextWindowPromise : 0;
      const historyCharBudget = contextCharBudget(contextWindow, settings.maxHistoryChars);

      emit({ type: 'busy', on: true });
      const list = await wsList(this.env.WORKSPACE, '', '', this.env.DB).catch(() => ({ files: [] }));
      const overview = fileOverviewText(list.files);

      const history = [];
      for (const row of this.contextMessages(historyCharBudget)) {
        if (row.role === 'user') history.push({ role: 'user', content: row.content });
        else if (row.role === 'assistant') {
          const calls = row.tool_calls ? JSON.parse(row.tool_calls) : [];
          if (row.content || calls.length) {
            history.push(calls.length ? { role: 'assistant', content: row.content, tool_calls: calls } : { role: 'assistant', content: row.content });
          }
        } else if (row.role === 'tool') {
          history.push({ role: 'tool', tool_call_id: row.tool_call_id, content: row.content });
        }
      }

      const persist = (msg) => {
        this.sql.exec(
          'INSERT INTO messages (role, content, tool_calls, tool_call_id, created_at, reasoning) VALUES (?1, ?2, ?3, ?4, ?5, ?6)',
          msg.role,
          String(msg.content || ''),
          msg.tool_calls ? JSON.stringify(msg.tool_calls) : '',
          msg.tool_call_id || '',
          Date.now(),
          String(msg.reasoning || '')
        );
      };

      result = await runAgentTurn({
        signal: this.abortCtl.signal,
        history,
        userText,
        emit,
        execTool: this.makeExecTool(settings, { turnId, authorization }),
        resume,
        onAppend: persist,
        maxToolCalls: settings.maxToolCalls,
        maxHistoryChars: settings.maxHistoryChars,
        contextWindow,
        systemPrompt: settings.systemPrompt,
        fileOverview: overview,
        // 联网工具按设置动态注册；提示词里也告诉模型有这些能力
        tools: chatTools().concat(webToolsSchema(settings)),
        web: { search: webSearchEnabled(settings), fetch: webFetchEnabled(settings) },
        // 模型通道的独立/内嵌切换收敛在装配点里（独立版走 HTTP 调网关，合并版直调 runChain）
        fetchChat,
      });

      if (result.waitingForApproval) {
        const afterSeq = resume?.afterSeq ?? (this.sql.exec('SELECT MAX(seq) AS seq FROM messages WHERE role = ?1', 'user').toArray()[0]?.seq || 0);
        await this.state.storage.put('tool_continuation', { ...result.continuation, turnId, userText, model: settings.model, afterSeq, taskId });
        await this.rearmAlarm();
      } else {
        await this.cancelContinuation(result.ok ? '本轮已结束，未执行的工具已取消。' : (result.error || '本轮执行中断，未自动重试。'));
      }
      if (resume && taskId) {
        const status = result.waitingForApproval ? TASK_WAITING : result.ok ? (authorization?.confirm === false ? TASK_CANCELLED : TASK_DONE) : TASK_FAILED;
        this.sql.exec('UPDATE tasks SET status = ?1, finished_at = ?2, last_error = ?3 WHERE id = ?4', status, Date.now(), result.error || '', taskId);
        this.broadcast({ type: 'tasks', tasks: this.pendingTasks() });
        await this.rearmAlarm();
      }

      // 首条消息定会话标题；顺手把会话列表的时间戳顶上去
      if (this.env.DB) {
        try {
          const title = truncateChars(userText.replace(/\s+/g, ' '), 40);
          await this.env.DB.prepare(
            'UPDATE sessions SET updated_at = ?1, title = CASE WHEN title = \'\' THEN ?2 ELSE title END WHERE id = ?3'
          )
            .bind(Date.now(), title, this.sessionId())
            .run();
        } catch {
          /* 会话列表更新失败不影响对话本身 */
        }
      }

      // 整轮 token 累计进本会话（DO 自带存储，跨休眠持久），随 turn_done 发给前端
      let sessionUsage = (await this.state.storage.get('session_usage')) || { prompt: 0, completion: 0, cached: 0 };
      if (result.usageTotal && (result.usageTotal.prompt || result.usageTotal.completion)) {
        sessionUsage = {
          prompt: sessionUsage.prompt + (result.usageTotal.prompt || 0),
          completion: sessionUsage.completion + (result.usageTotal.completion || 0),
          cached: sessionUsage.cached + (result.usageTotal.cached || 0),
        };
        await this.state.storage.put('session_usage', sessionUsage);
      }

      emit({ type: 'turn_done', ok: result.ok, waitingForApproval: Boolean(result.waitingForApproval), usage: result.usage || null, sessionUsage, error: result.error || '' });
      if (result.filesTouched && result.filesTouched.length) {
        emit({ type: 'files_changed', paths: result.filesTouched });
      }
      return result;
    } catch (err) {
      const error = String((err && err.message) || err);
      await this.cancelContinuation('本轮中断，操作结果可能已提交，请检查后重新提问。').catch(() => {});
      emit({ type: 'error', message: error });
      emit({ type: 'turn_done', ok: false, error });
      return { ok: false, error, reason: 'turn_exception', retryable: false, sideEffectsStarted: true };
    } finally {
      if (!lockHeld) this.busy = false;
      this.abortCtl = null;
      emit({ type: 'busy', on: false });
    }
  }

  sessionId() {
    return this._sessionId || '';
  }

  // ---------- 定时唤醒 ----------

  async rearmAlarm() {
    const pending = await this.state.storage.get('tool_continuation');
    if (pending && !pending.executing) {
      const approvals = (await this.state.storage.get('tool_approvals')) || [];
      const expires = approvals[0]?.expires_at || Date.now();
      await this.state.storage.setAlarm(Math.max(Date.now() + 1000, expires));
      return;
    }
    const next = this.sql.exec('SELECT MIN(due_at) AS due_at FROM tasks WHERE status = 1').toArray()[0];
    if (next && next.due_at) await this.state.storage.setAlarm(Math.max(Date.now() + 1000, next.due_at));
    else await this.state.storage.deleteAlarm();
  }

  async alarm() {
    if (this.resetting || this.deleting) return;
    if (this.busy) {
      // 忙等待不算执行尝试，不改变任务状态；不短间隔自旋。
      await this.state.storage.setAlarm(Date.now() + 30_000);
      return;
    }
    this.busy = true;
    try {
      const pending = await this.state.storage.get('tool_continuation');
      if (pending) {
        const approvals = (await this.state.storage.get('tool_approvals')) || [];
        if (!pending.executing && approvals.some(item => item.name === 'workspace_delete' && item.expires_at > Date.now())) return;
        await this.cancelContinuation('确认过期或执行中断，未自动重放。');
      }
      const due = this.sql.exec('SELECT id, instruction, attempts FROM tasks WHERE status = 1 AND due_at <= ?1 ORDER BY due_at', Date.now()).toArray();
      for (const task of due) {
        const attempts = task.attempts + 1;
        this.sql.exec('UPDATE tasks SET status = 4, attempts = ?1, started_at = ?2, last_error = ?3 WHERE id = ?4 AND status = 1', attempts, Date.now(), '', task.id);
        let result;
        try { result = await this.runTurn('[定时任务] ' + task.instruction, (e) => this.broadcast(e), { lockHeld: true, taskId: task.id }); }
        catch (err) { result = { ok: false, error: String(err.message || err), retryable: false, sideEffectsStarted: true }; }
        if (result?.waitingForApproval) {
          this.sql.exec('UPDATE tasks SET status = 6, last_error = ?1 WHERE id = ?2', '', task.id);
        } else if (result && result.ok === true) {
          this.sql.exec('UPDATE tasks SET status = 2, finished_at = ?1, retryable = 0 WHERE id = ?2', Date.now(), task.id);
        } else {
          const retry = result && result.retryable === true && result.sideEffectsStarted === false && attempts < MAX_TASK_ATTEMPTS;
          const error = (result && result.error) || '回合未返回成功状态。';
          this.sql.exec('UPDATE tasks SET status = ?1, due_at = ?2, last_error = ?3, retryable = ?4, finished_at = ?5 WHERE id = ?6',
            retry ? TASK_PENDING : TASK_FAILED, retry ? Date.now() + 30_000 * 2 ** (attempts - 1) : Date.now(),
            error, retry ? 1 : 0, Date.now(), task.id);
          this.logTaskFailure(task.id, retry ? 'task_retry_scheduled' : 'task_failed');
          this.broadcast({ type: 'notice', text: '定时任务失败：' + error + (retry ? '（有限退避后重试）' : '（不自动重跑，请检查后手动重试）') });
        }
        this.broadcast({ type: 'tasks', tasks: this.pendingTasks() });
      }
    } finally {
      this.busy = false;
      await this.rearmAlarm();
    }
  }
}
