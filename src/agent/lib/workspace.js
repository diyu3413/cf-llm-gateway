// 工作区工具层：R2 存正文，D1 存索引（files 表 + files_fts 全文索引）。
//
// 这是 agent 工具和 REST 文件接口共用的唯一实现，两边行为完全一致。
// 一致性策略：R2 始终是正文事实源，D1 只是可重建索引。
// 每次修改前先在 R2 内部保留空间写持久修复记录；同步成功才清除。
// 部分失败明确返回降级，不回滚新正文。读/列表/搜索会有限重放记录，
// 且只按当时的 R2 正文补索引，避免旧补偿覆盖新文件或使删掉的文件复活。

import {
  normalizeWorkspacePath,
  looksBinary,
  countOccurrences,
  truncateChars,
  diffSummary,
  ftsMatchExpression,
  cjkSegment,
  isTextPath,
} from './textutil.js';

// 超过这个大小的文本不进全文索引：FTS 行写放大明显，大文件的价值也低。
const FTS_INDEX_MAX_BYTES = 131_072;
const LIST_PAGE = 100;
const REPAIR_PREFIX = '__agent_internal__/index-repair/';
const REPAIR_CURSOR = '__agent_internal__/index-repair-cursor';
const utf8Size = (text) => new TextEncoder().encode(text).byteLength;
const errorText = (err) => {
  const message = String((err && err.message) || err);
  if (/no such column.*etag|has no column.*etag/i.test(message)) return '索引版本迁移未应用，请执行 0004_file_versions.sql 后重试。';
  return /quota|daily.*limit|rows.*limit|exceeded.*read|exceeded.*write/i.test(message)
    ? 'D1 今日免费额度耗尽或受限，请查看 Cloudflare Metrics 后再试。'
    : message;
};

async function beginRepair(r2, path) {
  const key = REPAIR_PREFIX + crypto.randomUUID();
  // 每次操作独立记录，清理旧操作不能误删并发新操作的补偿记录。
  await r2.put(key, JSON.stringify({ path, ready: false, created_at: Date.now() }));
  return key;
}

async function markSettled(r2, key, path) {
  try { await r2.put(key, JSON.stringify({ path, ready: true })); } catch { /* 原始记录仍保留，读取继续修复 */ }
}

async function repairPath(r2, db, path, knownObject, force = false) {
  const obj = knownObject === undefined ? await r2.get(path) : knownObject;
  const indexed = await db.prepare('SELECT etag FROM files WHERE path = ?1').bind(path).first();
  if (!force && obj?.etag && indexed?.etag === obj.etag) return;
  if (!obj) {
    if (indexed) await indexRemove(db, path);
  } else {
    const body = obj.size > FTS_INDEX_MAX_BYTES ? '' : await obj.text();
    const size = Number.isFinite(obj.size) ? obj.size : utf8Size(body);
    await indexUpsert(db, path, size, obj.uploaded ? obj.uploaded.getTime() : Date.now(), body, obj.etag || '');
  }
  const current = await r2.get(path);
  if ((obj && obj.etag) !== (current && current.etag)) throw new Error('正文并发变化，索引修复待重试');
}

async function finishRepair(r2, db, path, key) {
  try {
    await r2.put(key, JSON.stringify({ path, ready: true }));
    await repairPath(r2, db, path);
    await r2.delete(key);
    return { indexed: true };
  } catch (err) {
    return { indexed: false, degraded: true, repair_pending: true, warning: '正文操作已提交，但索引/修复记录同步失败：' + errorText(err) };
  }
}

// 有限重放；错误不吞成成功，标记一直保留到索引和清理都成功。
export async function wsRepairIndex(r2, db, limit = 10) {
  let repaired = 0, failed = 0, pending = false, unsettled = 0;
  try {
    const saved = await r2.get(REPAIR_CURSOR);
    const cursor = saved ? (await saved.text()) : undefined;
    let page;
    try { page = await r2.list({ prefix: REPAIR_PREFIX, limit, cursor: cursor || undefined }); }
    catch (error) {
      if (cursor) await r2.delete(REPAIR_CURSOR); // Expired cursors restart on the next bounded sweep.
      throw error;
    }
    pending = Boolean(page.truncated);
    for (const item of page.objects) {
      try {
        const marker = await r2.get(item.key);
        if (!marker) continue;
        const { path, ready } = JSON.parse(await marker.text());
        await repairPath(r2, db, normalizeWorkspacePath(path));
        // Unknown/in-flight commits are never replayed or deleted. Cursor advances past them.
        if (ready === false) { pending = true; unsettled++; continue; }
        await r2.delete(item.key); repaired++;
      } catch { failed++; }
    }
    if (page.truncated && page.cursor) await r2.put(REPAIR_CURSOR, page.cursor);
    else if (saved) await r2.delete(REPAIR_CURSOR);
  } catch { failed++; }
  return { repaired, unsettled, degraded: failed > 0 || pending, repair_pending: failed > 0 || pending };
}

/** 给模型用的工具 schema（OpenAI function 格式）。 */
export function toolsSchema() {
  return [
    {
      type: 'function',
      function: {
        name: 'workspace_list',
        description: '列出工作区里的文件。返回路径、大小和修改时间。可用 prefix 只看某个目录前缀。',
        parameters: {
          type: 'object',
          properties: {
            prefix: { type: 'string', description: '可选。路径前缀过滤，如 "docs/"' },
            cursor: { type: 'string', description: '上一页返回的 next_cursor；翻页时沿用相同 prefix。' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'workspace_read',
        description:
          '读取工作区里一个文本文件的内容。文件过长时只返回前一段并带 offset 字段，用 offset 继续读后面。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '文件路径，如 "notes/todo.md"' },
            offset: { type: 'number', description: '可选。从第几个字符开始读（上一段结果的 next_offset）' },
          },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'workspace_write',
        description: '创建或整体覆盖一个文本文件。修改已有文件请优先用 workspace_edit，只传要改的部分。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '文件路径' },
            content: { type: 'string', description: '完整的文件内容（会整体覆盖）' },
          },
          required: ['path', 'content'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'workspace_edit',
        description:
          '精确替换文件里的一段文本。old_string 必须在文件里恰好出现一次；命中多次时会报错，请把 old_string 写得更长以定位。这是修改文件的首选方式。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '文件路径' },
            old_string: { type: 'string', description: '要被替换的原文（精确匹配，含缩进和换行）' },
            new_string: { type: 'string', description: '替换后的文本' },
          },
          required: ['path', 'old_string', 'new_string'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'workspace_delete',
        description: '删除一个或多个文件。路径之间用数组给出，删除不可撤销。',
        parameters: {
          type: 'object',
          properties: {
            paths: { type: 'array', items: { type: 'string' }, description: '要删除的路径列表' },
          },
          required: ['paths'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'workspace_search',
        description:
          '全文检索工作区里的文本文件（所有词都要命中），返回命中文件和摘录。想找"哪个文件提到了 X"时用它，比逐个读文件快得多。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '关键词，多个词用空格分开（AND 语义）' },
          },
          required: ['query'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'schedule_task',
        description:
          '给自己安排一个稍后执行的任务：到点后会以一条系统消息唤醒你继续处理。适合"一小时后提醒我检查 xx""明天继续写第 3 章"这类事。',
        parameters: {
          type: 'object',
          properties: {
            delay_minutes: { type: 'number', description: '多少分钟后执行（1 ~ 43200，即最多 30 天）' },
            instruction: { type: 'string', description: '到点后要做什么的完整说明，未来的你只能看到这段话' },
          },
          required: ['delay_minutes', 'instruction'],
        },
      },
    },
  ];
}

// ---------- 内部：D1 索引 ----------

async function indexUpsert(db, path, size, mtime, text, etag = '') {
  const isText = 1;
  const indexable = isTextPath(path) && size <= FTS_INDEX_MAX_BYTES && !looksBinary(text);
  const stmts = [
    db
      .prepare(
        'INSERT INTO files (path, size, mtime, is_text, etag) VALUES (?1, ?2, ?3, ?4, ?5) ' +
          'ON CONFLICT(path) DO UPDATE SET size = ?2, mtime = ?3, is_text = ?4, etag = ?5'
      )
      .bind(path, size, mtime, isText, etag),
    db.prepare('DELETE FROM files_fts WHERE path = ?1').bind(path),
  ];
  if (indexable) {
    stmts.push(db.prepare('INSERT INTO files_fts (path, content) VALUES (?1, ?2)').bind(path, cjkSegment(text)));
  }
  await db.batch(stmts);
}

async function indexRemove(db, path) {
  await db.batch([
    db.prepare('DELETE FROM files WHERE path = ?1').bind(path),
    db.prepare('DELETE FROM files_fts WHERE path = ?1').bind(path),
  ]);
}

// ---------- 工具实现 ----------

export async function wsList(r2, prefix, cursor, db) {
  let pre = '';
  if (prefix) {
    try {
      pre = normalizeWorkspacePath(prefix);
    } catch (err) {
      return { ok: false, error: err.message };
    }
    pre += '/';
  }
  const repair = db ? await wsRepairIndex(r2, db) : {};
  const res = await r2.list({ prefix: pre, cursor: cursor || undefined, limit: LIST_PAGE });
  const objects = res.objects.filter((o) => !o.key.startsWith('__agent_internal__/'));
  return {
    ...repair,
    ok: true,
    count: objects.length,
    truncated: Boolean(res.truncated),
    next_cursor: res.truncated ? res.cursor : '',
    files: objects.map((o) => ({
      path: o.key,
      size: o.size,
      mtime: o.uploaded ? Math.floor(o.uploaded.getTime() / 1000) : 0,
    })),
  };
}

export async function wsRead(r2, path, offset, maxChars = 48_000, db) {
  let p;
  try {
    p = normalizeWorkspacePath(path);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  let repair = {};
  const obj = await r2.get(p);
  if (db) {
    try { await repairPath(r2, db, p, obj); }
    catch { repair = { degraded: true, repair_pending: true, warning: '文件可读，但索引待修复；请确认已应用 0004_file_versions.sql。' }; }
  }
  if (!obj) return { ...repair, ok: false, error: '文件不存在：' + p };
  const body = await obj.text();
  if (looksBinary(body)) return { ok: false, error: '这是二进制文件，读不了文本。' };
  const start = Math.max(0, Math.min(Number(offset) || 0, body.length));
  const chunk = body.slice(start, start + maxChars);
  const next = start + chunk.length;
  return {
    ...repair,
    ok: true,
    path: p,
    total_chars: body.length,
    offset: start,
    next_offset: next < body.length ? next : null,
    truncated: next < body.length,
    content: chunk,
  };
}

export async function wsWrite(r2, db, path, content, maxChars) {
  let p;
  try {
    p = normalizeWorkspacePath(path);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  const text = String(content == null ? '' : content);
  if (text.length > maxChars) {
    return { ok: false, error: '内容太长（' + text.length + ' 字符，上限 ' + maxChars + '）。请拆成多个文件或分次写入。' };
  }
  if (looksBinary(text)) return { ok: false, error: '内容像是二进制数据，工作区只收文本。' };
  let key;
  try { key = await beginRepair(r2, p); }
  catch (err) { return { ok: false, committed: false, error: '无法持久登记索引修复，未写正文：' + errorText(err) }; }
  try { await r2.put(p, text); }
  catch (err) {
    await markSettled(r2, key, p);
    return { ok: false, committed: 'unknown', degraded: true, repair_pending: true, error: '正文写入失败，提交状态未知；请读取确认，勿盲目重试：' + errorText(err) };
  }
  const index = await finishRepair(r2, db, p, key);
  return { ok: true, committed: true, path: p, size: utf8Size(text), created_or_updated: 'written', ...index };
}

export async function wsEdit(r2, db, path, oldString, newString, maxChars) {
  let p;
  try {
    p = normalizeWorkspacePath(path);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  if (!oldString) return { ok: false, error: 'old_string 不能为空。' };
  if (oldString === newString) return { ok: false, error: 'old_string 和 new_string 一样，没有可改的。' };

  // 并发保护：拿着读到的 etag 做条件写（R2 onlyIf），有人抢先改过就重读重试。
  for (let attempt = 0; attempt < 2; attempt++) {
    const obj = await r2.get(p);
    if (!obj) return { ok: false, error: '文件不存在：' + p };
    const text = await obj.text();
    if (looksBinary(text)) return { ok: false, error: '这是二进制文件，改不了。' };
    const hits = countOccurrences(text, oldString);
    if (hits === 0) return { ok: false, error: 'old_string 在文件里没有命中，检查缩进、换行和标点是否与原文完全一致。' };
    if (hits > 1) {
      return { ok: false, error: 'old_string 命中了 ' + hits + ' 处，要求恰好 1 处。请把它写得更长、带上前后文来唯一定位。' };
    }
    const next = text.replace(oldString, newString);
    if (next.length > maxChars) return { ok: false, error: '改完超出单文件上限（' + maxChars + ' 字符）。' };
    let key;
    try { key = await beginRepair(r2, p); }
    catch (err) { return { ok: false, committed: false, error: '无法持久登记索引修复，未编辑正文：' + errorText(err) }; }
    let put;
    try { put = await r2.put(p, next, { onlyIf: { etagMatches: obj.etag } }); }
    catch (err) { await markSettled(r2, key, p); return { ok: false, committed: 'unknown', degraded: true, repair_pending: true, error: '正文编辑失败，提交状态未知；请读取确认，勿盲目重试：' + errorText(err) }; }
    if (!put) {
      await finishRepair(r2, db, p, key);
      continue;
    }
    const index = await finishRepair(r2, db, p, key);
    return { ok: true, committed: true, path: p, change: diffSummary(text, oldString, newString), size: utf8Size(next), ...index };
  }
  return { ok: false, error: '文件正在被并发修改，连续两次都没写进去，请稍后重试。' };
}

export async function wsDelete(r2, db, paths) {
  const list = [];
  try {
    for (const p of Array.isArray(paths) ? paths : [paths]) list.push(normalizeWorkspacePath(p));
  } catch (err) {
    return { ok: false, error: err.message };
  }
  if (!list.length) return { ok: false, error: '没有给出要删除的路径。' };
  if (list.length > 50) return { ok: false, error: '一次最多删 50 个文件。' };
  const deleted = [], failed = [], indexes = [];
  for (const p of new Set(list)) {
    let key;
    try { key = await beginRepair(r2, p); }
    catch (err) { failed.push({ path: p, committed: false, error: errorText(err) }); continue; }
    try { await r2.delete(p); }
    catch (err) {
      await markSettled(r2, key, p);
      failed.push({ path: p, committed: 'unknown', error: errorText(err) });
      continue;
    }
    deleted.push(p);
    indexes.push(await finishRepair(r2, db, p, key));
  }
  const degraded = failed.length > 0 || indexes.some((x) => x.degraded);
  return {
    ok: !failed.length, deleted, failed, degraded,
    repair_pending: degraded,
    ...(degraded ? { warning: '删除部分失败或索引待修复。R2 正文为主，请读取确认；不会自动重删。' } : {}),
    ...(failed.length ? { error: '部分文件删除失败，提交状态见 failed。' } : {}),
  };
}

export async function wsSearch(db, query, limit = 10, r2, repairScanned = false) {
  const match = ftsMatchExpression(query);
  if (!match) return { ok: false, error: '检索词为空。' };
  try {
    const repair = r2 && !repairScanned ? await wsRepairIndex(r2, db) : {};
    const { results } = await db
      .prepare(
        "SELECT path, content AS indexed_content, snippet(files_fts, 1, '『', '』', '…', 12) AS snippet " +
          'FROM files_fts WHERE files_fts MATCH ?1 LIMIT ?2'
      )
      .bind(match, Math.min(20, Math.max(1, limit)))
      .all();
    const hits = [];
    for (const hit of results) {
      if (r2) {
        const obj = await r2.get(normalizeWorkspacePath(hit.path));
        const text = obj && obj.size <= FTS_INDEX_MAX_BYTES ? await obj.text() : obj && !Number.isFinite(obj.size) ? await obj.text() : null;
        if (!obj || text === null || utf8Size(text) > FTS_INDEX_MAX_BYTES || cjkSegment(text) !== hit.indexed_content) {
          try { await repairPath(r2, db, hit.path, undefined, true); } catch { /* 返回明确降级且不展示过期内容 */ }
          repair.degraded = true;
          repair.repair_pending = true;
          continue;
        }
      }
      hits.push({ path: hit.path, snippet: hit.snippet });
    }
    return { ...repair, ok: true, query, count: hits.length, hits };
  } catch (err) {
    return { ok: false, error: '检索出错：' + errorText(err) };
  }
}

// ---------- 给模型的结果序列化 ----------

// 工具结果要进模型上下文，超长的一律截断 —— 尤其是报错明细和文件列表。
export function toolResultText(obj, cap = 24_000) {
  const json = JSON.stringify(obj);
  if (json.length <= cap) return json;
  return JSON.stringify({ ok: obj.ok, truncated: true, content: truncateChars(json, cap) });
}
