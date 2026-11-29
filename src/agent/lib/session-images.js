// Paid image submissions belong to a single session. SQLite records the request
// before dispatch; R2 holds only the binary attachment in a reserved namespace.
import { apiError, jsonResponse, readJsonBody } from './http.js';
import { getSettings } from './settings.js';
import { fetchAgentImage } from './fetchchat.js';
import { IMAGE_TIMEOUT_MS, readAgentImageUpload, readGatewayImage } from './image-client.js';

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RETAIN_MS = 120_000;
const SESSION_IMAGE_LIMIT = 250;

export class SessionImages {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sql = state.storage.sql;
    this.prefix = '__agent_internal__/session-images/' + state.id.toString() + '/';
    const columns = this.sql.exec('PRAGMA table_info(messages)').toArray();
    if (!columns.some((col) => col.name === 'image_id')) this.sql.exec('ALTER TABLE messages ADD COLUMN image_id TEXT');
    this.sql.exec('CREATE UNIQUE INDEX IF NOT EXISTS messages_image_id ON messages(image_id) WHERE image_id IS NOT NULL');
    // On restart, never replay a paid call. "saving" can be reconciled against R2.
    this.sql.exec(`UPDATE messages SET content = json_set(content, '$.status', 'failed', '$.error', ?1)
      WHERE image_id IS NOT NULL AND json_extract(content, '$.status') = 'generating'`, '生成过程已中断，上游可能已受理。未自动重试。');
  }

  key(id) { return this.prefix + id + '.png'; }
  row(id) {
    const row = this.sql.exec('SELECT seq, content FROM messages WHERE image_id = ?1', id).toArray()[0];
    return row && { seq: row.seq, ...JSON.parse(row.content) };
  }
  present(job) {
    return { ...job, can_retry_save: job.status === 'save_failed' && this.retained?.id === job.id && this.retained.expires > Date.now() };
  }
  update(job, patch) {
    const next = { ...job, ...patch };
    this.sql.exec('UPDATE messages SET content = ?1 WHERE image_id = ?2', JSON.stringify(next), job.id);
    return next;
  }
  dropRetained() {
    if (this.retained) clearTimeout(this.retained.timer);
    this.retained = null;
  }
  async save(job, bytes) {
    try {
      await this.env.WORKSPACE.put(this.key(job.id), bytes, { httpMetadata: { contentType: 'image/png' } });
    } catch {
      this.dropRetained();
      const retained = { id: job.id, bytes, expires: Date.now() + RETAIN_MS };
      retained.timer = setTimeout(() => { if (this.retained === retained) this.dropRetained(); }, RETAIN_MS);
      this.retained = retained;
      this.update(job, { status: 'save_failed', error: '图片已处理，但 R2 保存失败。可在结果仍在临时缓存时仅重试保存。' });
      return;
    }
    this.dropRetained();
    this.update(job, { status: 'ready', error: '' });
  }
  async generate(job, source) {
    let image;
    const action = source ? '修图' : '生图';
    try {
      const settings = await getSettings(this.env.DB, { strict: true });
      const body = { prompt: job.prompt, ...(job.requested_model ? { model: job.requested_model } : {}) };
      const signal = AbortSignal.timeout(IMAGE_TIMEOUT_MS);
      let response;
      try { response = await fetchAgentImage(this.env, settings, body, signal, source); }
      catch (error) {
        if (error?.message?.startsWith('请先在 Agent')) throw error;
        throw new Error('未收到网关' + action + '结果，上游可能已受理。未自动重试。');
      }
      image = await readGatewayImage(response, Boolean(source));
    } catch (error) {
      this.update(job, { status: 'failed', error: error.message.startsWith('请先在 Agent') || /未自动重试/.test(error.message)
        ? error.message : '无法完成' + action + '。请检查网关设置；未自动重试。' });
      return;
    }
    const saving = this.update(job, { status: 'saving', model: image.model || job.requested_model, size: image.bytes.byteLength, width: image.width, height: image.height });
    await this.save(saving, image.bytes);
  }
  async handle(request, { closing, sessionId, waitUntil }) {
    const url = new URL(request.url);
    const isFile = url.pathname === '/imagefile';
    if (isFile && request.method !== 'GET') return apiError(405, '图片文件仅支持读取。');
    if (request.method === 'GET') {
      const id = url.searchParams.get('id') || '';
      if (!ID.test(id)) return apiError(400, '图片 ID 不合法。');
      let job = this.row(id);
      if (!job || closing()) return apiError(404, '会话图片不存在。');
      if (isFile) {
        if (job.status !== 'ready') return apiError(404, '会话图片尚未保存。');
        const obj = await this.env.WORKSPACE.get(this.key(id));
        if (!obj) return apiError(404, '已保存的图片不存在。');
        return new Response(obj.body, { headers: {
          'Content-Type': 'image/png', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'Content-Disposition': (url.searchParams.get('download') === '1' ? 'attachment' : 'inline') + '; filename="image-' + id + '.png"',
        } });
      }
      if ((job.status === 'saving' && !this.active) || job.status === 'save_failed') {
        // A write may have succeeded before the response/DO status commit was lost.
        const exists = await this.env.WORKSPACE.head(this.key(id)).catch(() => null);
        job = this.row(id);
        if (!job || closing()) return apiError(404, '会话图片不存在。');
        if (exists && !this.active && ['saving', 'save_failed'].includes(job.status)) {
          if (this.retained?.id === id) this.dropRetained();
          job = this.update(job, { status: 'ready', error: '' });
        } else if (job.status === 'saving' && !this.active) job = this.update(job, { status: 'save_failed', error: '保存过程已中断，找不到已保存的图片。未重新生成。' });
      }
      return jsonResponse({ image: this.present(job) }, { headers: { 'Cache-Control': 'no-store' } });
    }
    const upload = request.method === 'POST' && /^multipart\/form-data\s*;/i.test(request.headers.get('Content-Type') || '');
    if (upload && (closing() || !this.env.WORKSPACE)) {
      request.body?.cancel().catch(() => {});
      return closing() ? apiError(409, '会话正在清理，请稍后再试。') : apiError(503, '没有绑定 WORKSPACE，无法保存图片。');
    }
    const { body, source } = upload ? await readAgentImageUpload(request) : { body: await readJsonBody(request, 64 * 1024) };
    if (!ID.test(typeof body?.id === 'string' ? body.id : '')) return apiError(400, '图片 ID 不合法。');
    if (closing()) return apiError(409, '会话正在清理，请稍后再试。');
    if (!this.env.WORKSPACE) return apiError(503, '没有绑定 WORKSPACE，无法保存图片。');
    const current = this.row(body.id);
    if (request.method === 'PATCH') {
      if (this.active) return apiError(409, '此会话还有图片正在处理，请稍后再试。');
      const retained = this.retained;
      if (!current || !this.present(current).can_retry_save) return apiError(409, '原图已不在临时缓存中，无法仅重试保存。');
      this.active = true;
      try {
        await this.save(this.update(current, { status: 'saving' }), retained.bytes);
        return jsonResponse({ image: this.present(this.row(body.id)) });
      } finally { this.active = false; }
    }
    if (request.method !== 'POST') return apiError(405, '不支持此图片操作。');
    if (current) return jsonResponse({ image: this.present(current) }); // same ID never dispatches again
    if (this.active) return apiError(409, '此会话还有图片正在处理，请稍后再试。');
    if (typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > 16000 ||
        (body.model !== undefined && (typeof body.model !== 'string' || !body.model.trim() || body.model.length > 256))) {
      return apiError(400, '提示词需为非空字符串（最多 16000 字符），模型别名最多 256 字符。');
    }
    const count = this.sql.exec('SELECT count(*) AS n FROM messages WHERE image_id IS NOT NULL').one().n;
    if (count >= SESSION_IMAGE_LIMIT) return apiError(409, '此会话已达 250 条生图记录，请先下载要保留的图片，再新建会话。');
    const prompt = body.prompt.trim(), now = Date.now();
    const job = { id: body.id, prompt, requested_model: body.model?.trim() || '', ...(source ? { action: 'edit' } : {}), status: 'generating', created_at: now };
    this.sql.exec('INSERT INTO messages (role, content, created_at, image_id) VALUES (?1, ?2, ?3, ?4)', 'image', JSON.stringify(job), now, job.id);
    this.active = true;
    this.dropRetained();
    const work = this.generate(job, source).catch(() => { /* persisted state is reconciled below or on restart */ }).finally(() => {
      this.active = false;
      const last = this.row(job.id);
      if (last?.status === 'generating') this.update(last, { status: 'failed', error: '生成过程已中断，上游可能已受理。未自动重试。' });
    });
    waitUntil(work.catch(() => {}));
    if (sessionId) waitUntil(this.env.DB.prepare("UPDATE sessions SET updated_at = ?1, title = CASE WHEN title = '' THEN ?2 ELSE title END WHERE id = ?3")
      .bind(now, prompt.slice(0, 32), sessionId).run().catch(() => {}));
    return jsonResponse({ image: this.present(this.row(job.id)) }, { status: 202 });
  }
  async clear() {
    const keys = this.sql.exec('SELECT image_id FROM messages WHERE image_id IS NOT NULL').toArray().map((row) => this.key(row.image_id));
    if (keys.length) await this.env.WORKSPACE.delete(keys);
    this.dropRetained();
  }
}
