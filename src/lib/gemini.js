// Google Gemini Developer API v1beta; not the OpenAI compatibility layer or Vertex AI.
import { readBoundedResponse } from './http.js';
import { modelContextFromCatalog } from './context-window.js';
import { GEMINI_NATIVE_BASE } from './presets.js';
import { geminiImageMapper } from './gemini-images.js';
import { geminiCheckFunctionPart, geminiInvalidToolHistory, geminiIsFunctionPart, geminiIssueTools,
  geminiReplayTools, geminiToolCodec, geminiToolConfig } from './gemini-tools.js';

const GEMINI_CHAT_KEYS = new Set(('model messages stream stream_options temperature top_p max_tokens max_completion_tokens stop n response_format tools tool_choice parallel_tool_calls metadata store').split(' '));
const GEMINI_USAGE_FIELDS = ['promptTokenCount', 'candidatesTokenCount', 'thoughtsTokenCount', 'totalTokenCount', 'cachedContentTokenCount'];
const GEMINI_FILTER_REASONS = new Set(['SAFETY', 'RECITATION', 'LANGUAGE', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII']);
const GEMINI_BODY_LIMIT = 8 * 1024 * 1024;
const GEMINI_EVENT_LIMIT = 1024 * 1024;
const GEMINI_BODY_TIMEOUT = 60000;

export function geminiModelId(value) {
  if (typeof value !== 'string') return '';
  const id = value.trim().replace(/^models\//, '');
  return /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(id) ? id : '';
}

function geminiHeaders(provider, stream = false) {
  return { 'x-goog-api-key': provider.apiKey, Accept: stream ? 'text/event-stream' : 'application/json' };
}

async function geminiChatRequest(body, codec) {
  const unsupported = (feature) => { throw new Error('Gemini 原生不支持或无法转换 ' + feature + '。'); };
  if (Object.keys(body).some((key) => body[key] != null && !GEMINI_CHAT_KEYS.has(key))) unsupported('部分请求参数');
  const tools = geminiToolConfig(body, unsupported);
  if (body.response_format != null && (body.response_format.type !== 'text' || Object.keys(body.response_format).some(k => k !== 'type'))) unsupported('结构化输出');
  if (body.stream != null && typeof body.stream !== 'boolean') unsupported('stream');
  if (body.stream_options != null && (typeof body.stream_options.include_usage !== 'boolean' ||
    Object.keys(body.stream_options).some((key) => key !== 'include_usage') || !body.stream)) unsupported('stream_options');
  if (body.store != null && body.store !== false) unsupported('store');
  if (body.n != null && body.n !== 1) unsupported('多个候选（n）');
  if (!Array.isArray(body.messages)) unsupported('messages');
  const instructions = [], contents = [], seen = new Set();
  const mapImage = geminiImageMapper(unsupported);
  for (let i = 0; i < body.messages.length; i++) {
    const message = body.messages[i];
    if (message?.role === 'tool') throw geminiInvalidToolHistory();
    if (!message || message.function_call || message.refusal ||
      !['user', 'assistant', 'system', 'developer'].includes(message.role)) unsupported('非文本消息或旧式工具历史');
    if (Object.keys(message).some((key) => !['role', 'content', 'tool_calls', 'function_call', 'refusal'].includes(key) && message[key] != null)) unsupported('消息扩展字段');
    if (message.tool_calls != null && (!Array.isArray(message.tool_calls) || message.role !== 'assistant')) throw geminiInvalidToolHistory();
    if (message.tool_calls?.length) {
      const replies = [];
      while (body.messages[i + 1]?.role === 'tool') replies.push(body.messages[++i]);
      contents.push(...await geminiReplayTools(message, replies, codec, seen));
      continue;
    }
    const parts = typeof message.content === 'string' ? [{ text: message.content }] : Array.isArray(message.content)
      ? message.content.map((part) => {
        if (part?.type === 'image_url') return mapImage(part, message.role);
        if (!part || part.type !== 'text' || typeof part.text !== 'string') unsupported('非文本或非图片输入');
        return { text: part.text };
      }) : unsupported('消息内容');
    if (message.role === 'system' || message.role === 'developer') {
      if (contents.length) unsupported('对话中途的系统指令');
      instructions.push(...parts);
    } else {
      if (!parts.length) unsupported('空消息内容');
      const role = message.role === 'assistant' ? 'model' : 'user';
      if (contents.at(-1)?.role === role) contents.at(-1).parts.push(...parts);
      else contents.push({ role, parts });
    }
  }
  if (!contents.length || contents[0].role !== 'user') unsupported('缺少开头的用户消息');
  const generationConfig = {};
  if (body.max_completion_tokens != null && body.max_tokens != null && body.max_completion_tokens !== body.max_tokens) unsupported('冲突的输出 token 上限');
  const max = body.max_completion_tokens ?? body.max_tokens;
  if (max != null) {
    if (!Number.isSafeInteger(max) || max < 1 || max > 2147483647) unsupported('输出 token 上限');
    generationConfig.maxOutputTokens = max;
  }
  for (const [from, to, ceiling] of [['temperature', 'temperature', 2], ['top_p', 'topP', 1]]) {
    if (body[from] == null) continue;
    if (!Number.isFinite(body[from]) || body[from] < 0 || body[from] > ceiling) unsupported(from);
    generationConfig[to] = body[from];
  }
  if (body.stop != null) {
    const stop = typeof body.stop === 'string' ? [body.stop] : body.stop;
    if (!Array.isArray(stop) || stop.length > 4 || stop.some(s => typeof s !== 'string' || !s.length)) unsupported('stop');
    if (stop.length) generationConfig.stopSequences = stop;
  }
  return { allowed: tools.allowed, payload: { contents, ...tools.payload, ...(instructions.length ? { systemInstruction: { parts: instructions } } : {}),
    ...(Object.keys(generationConfig).length ? { generationConfig } : {}) } };
}

function geminiUsage(meta) {
  const valid = (v) => Number.isSafeInteger(v) && v >= 0;
  if (!meta || !GEMINI_USAGE_FIELDS.some(k => valid(meta[k]))) return null;
  const count = (v) => valid(v) ? v : 0;
  const prompt_tokens = count(meta.promptTokenCount), reasoning = count(meta.thoughtsTokenCount);
  const completion_tokens = count(meta.candidatesTokenCount) + reasoning;
  return { prompt_tokens, completion_tokens, total_tokens: valid(meta.totalTokenCount) ? meta.totalTokenCount : prompt_tokens + completion_tokens,
    prompt_tokens_details: { cached_tokens: count(meta.cachedContentTokenCount) }, completion_tokens_details: { reasoning_tokens: reasoning } };
}

function geminiOutputFrame(payload, allowed) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.error) throw new Error('invalid frame');
  const candidates = payload.candidates;
  if (candidates != null && (!Array.isArray(candidates) || candidates.length > 1)) throw new Error('invalid candidate count');
  const candidate = candidates?.[0];
  const filter = payload.promptFeedback?.blockReason;
  if (!candidate && filter && filter !== 'BLOCK_REASON_UNSPECIFIED') return { text: '', parts: [], finish: 'content_filter' };
  const nativeFinish = candidate?.finishReason;
  let finish = null;
  if (nativeFinish === 'STOP') finish = 'stop';
  else if (nativeFinish === 'MAX_TOKENS') finish = 'length';
  else if (GEMINI_FILTER_REASONS.has(nativeFinish)) finish = 'content_filter';
  else if (nativeFinish && nativeFinish !== 'FINISH_REASON_UNSPECIFIED') throw new Error('unsupported finish reason');
  const parts = candidate?.content?.parts ?? [];
  if (!Array.isArray(parts)) throw new Error('invalid parts');
  let text = '';
  for (const part of parts) {
    if (!part || typeof part !== 'object' || Array.isArray(part)) throw new Error('invalid part');
    if (Object.keys(part).some(k => !['text', 'thought', 'thoughtSignature', 'functionCall'].includes(k)) ||
      (Object.hasOwn(part, 'thought') && typeof part.thought !== 'boolean') ||
      (Object.hasOwn(part, 'thoughtSignature') && typeof part.thoughtSignature !== 'string')) throw new Error('unsupported response part');
    if (geminiIsFunctionPart(part)) { geminiCheckFunctionPart(part, allowed); continue; }
    if (Object.hasOwn(part, 'text') && typeof part.text !== 'string') throw new Error('invalid text');
    if (part.thought === true || (part.thoughtSignature && part.text === undefined)) continue;
    if (typeof part.text !== 'string') throw new Error('invalid text');
    text += part.text;
  }
  return { text, parts, finish };
}

export function geminiChatStream(readable, envelope, { signal, release, idleMs = GEMINI_BODY_TIMEOUT, includeUsage = true, codec, allowed } = {}) {
  const reader = readable.getReader(), decoder = new TextDecoder('utf-8', { fatal: true }), encoder = new TextEncoder();
  let output, timer, ended = false, finishing = false, buffer = '', bytes = 0, finish, meta = {}, shownRole = false;
  const toolContext = [];
  const send = (value) => output.enqueue(encoder.encode('data: ' + (value === '[DONE]' ? value : JSON.stringify(value)) + '\n\n'));
  const chunk = (choices, usage) => send({ ...envelope, object: 'chat.completion.chunk', choices, ...(usage ? { usage } : {}) });
  function close(cancel, reason) {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    if (cancel) reader.cancel(reason).catch(() => {});
    reader.releaseLock();
    release?.();
  }
  function fail(code) {
    if (ended) return;
    send({ error: { message: 'Gemini 上游流没有正常完成。', type: 'upstream_error', code } });
    output.close();
    close(true);
  }
  function abort() {
    if (ended) return;
    const error = new DOMException('Request cancelled', 'AbortError');
    output.error(error);
    close(true, error);
  }
  async function done(cancel) {
    if (ended || finishing) return;
    finishing = true;
    clearTimeout(timer);
    if (!finish) return fail('gemini_stream_incomplete');
    try {
      // Gemini sends whole function Parts; never publish them until a clean STOP.
      const tools = finish === 'stop' && toolContext.length ? await geminiIssueTools(toolContext, codec) : [];
      if (ended) return;
      if (tools.length) {
        chunk([{ index: 0, delta: { ...(!shownRole ? { role: 'assistant' } : {}), tool_calls: tools.map((tool, index) => ({ ...tool, index })) }, finish_reason: null }]);
        shownRole = true;
      }
      chunk([{ index: 0, delta: shownRole ? {} : { role: 'assistant' }, finish_reason: tools.length ? 'tool_calls' : finish }]);
      const usage = includeUsage && geminiUsage(meta);
      if (usage) chunk([], usage);
      send('[DONE]');
      output.close();
      close(cancel);
    } catch { fail('gemini_stream_invalid'); }
  }
  async function record(raw) {
    if (encoder.encode(raw).length > GEMINI_EVENT_LIMIT) throw new Error('event exceeds limit');
    const data = raw.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
    if (!data.trim()) return false;
    if (data.trim() === '[DONE]') { await done(true); return false; }
    const payload = JSON.parse(data);
    const frame = geminiOutputFrame(payload, allowed);
    if (finish && (frame.parts.length || (frame.finish && frame.finish !== finish))) throw new Error('data after finish');
    if (allowed?.size) for (const part of frame.parts) toolContext.push(part);
    if (frame.text) {
      chunk([{ index: 0, delta: { ...(!shownRole ? { role: 'assistant' } : {}), content: frame.text }, finish_reason: null }]);
      shownRole = true;
    }
    for (const key of GEMINI_USAGE_FIELDS) {
      if (Number.isSafeInteger(payload.usageMetadata?.[key]) && payload.usageMetadata[key] >= 0) meta[key] = payload.usageMetadata[key];
    }
    finish ||= frame.finish;
    if (finish && (!includeUsage || geminiUsage(payload.usageMetadata))) await done(true);
    return Boolean(frame.text);
  }
  return new ReadableStream({
    start(controller) {
      output = controller;
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    },
    async pull() {
      try {
        while (!ended && !finishing) {
          let match;
          while (!ended && (match = /\r?\n\r?\n/.exec(buffer))) {
            const raw = buffer.slice(0, match.index);
            buffer = buffer.slice(match.index + match[0].length);
            if (await record(raw)) return; // one text event at a time, preserving backpressure
          }
          if (ended || finishing) return;
          if (buffer.length > GEMINI_EVENT_LIMIT) return fail('gemini_stream_too_large');
          // Once the candidate has finished, only trailing usage is optional.
          timer = finish ? setTimeout(() => { void done(true); }, Math.min(idleMs, 1500))
            : setTimeout(() => fail('gemini_stream_idle_timeout'), idleMs);
          const { value, done: eof } = await reader.read();
          clearTimeout(timer);
          if (ended || finishing) return;
          if (eof) {
            if ((buffer + decoder.decode()).trim()) return fail('gemini_stream_incomplete');
            await done(false);
            return;
          }
          bytes += value.byteLength;
          if (bytes > GEMINI_BODY_LIMIT) return fail('gemini_stream_too_large');
          buffer += decoder.decode(value, { stream: true });
        }
      } catch { if (!ended) fail('gemini_stream_invalid'); }
    },
    cancel(reason) { close(true, reason); },
  }, { highWaterMark: 0 });
}

export async function invokeGemini({ provider, model, path, body, signal, budget, traffic, headerTimeoutMs, toolScope = null }) {
  let encoded, id, codec, allowed;
  try {
    if (path !== 'chat/completions' || (model.kind && model.kind !== 'chat')) throw new Error('Gemini 原生只提供文本输出的聊天、普通函数工具和图片理解。');
    id = geminiModelId(model.model);
    if (!id) throw new Error('Gemini 原生模型 ID 必须是模型短名或 models/短名。');
    codec = geminiToolCodec(provider, model, id, toolScope);
    const request = await geminiChatRequest(body, codec);
    allowed = request.allowed;
    try { encoded = JSON.stringify(request.payload); }
    catch { throw new Error('Gemini 原生请求内容无法编码。'); }
  } catch (error) { return { error: error.message, status: 400, code: error.code || 'gemini_request_unsupported', requestRejected: true }; }
  const controller = new AbortController(), abort = () => controller.abort();
  const release = () => signal?.removeEventListener('abort', abort);
  if (signal?.aborted) return { error: '请求已取消。', code: 'aborted' };
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, headerTimeoutMs);
  let streaming = false;
  try {
    if (signal?.aborted) return { error: '请求已取消。', code: 'aborted' };
    budget?.consume();
    traffic?.record('http');
    const url = GEMINI_NATIVE_BASE + '/models/' + id + (body.stream ? ':streamGenerateContent?alt=sse' : ':generateContent');
    const raw = await fetch(url, { method: 'POST', headers: { ...geminiHeaders(provider, body.stream), 'Content-Type': 'application/json' },
      body: encoded, signal: controller.signal, redirect: 'manual' });
    clearTimeout(timer);
    if (signal?.aborted) {
      raw.body?.cancel().catch(() => {});
      return { error: '请求已取消。', code: 'aborted' };
    }
    if (!raw.ok) {
      raw.body?.cancel().catch(() => {});
      return { error: 'Gemini 上游 HTTP ' + raw.status, status: raw.status, code: 'gemini_upstream_http' };
    }
    const envelope = { id: 'chatcmpl-' + crypto.randomUUID(), model: model.model, created: Math.floor(Date.now() / 1000) };
    if (body.stream) {
      if (!raw.body || !/^text\/event-stream(?:\s*;|$)/i.test(raw.headers.get('content-type') || '')) {
        raw.body?.cancel().catch(() => {});
        return { error: 'Gemini 上游未返回 SSE。', status: 502, code: 'gemini_invalid_response' };
      }
      const stream = geminiChatStream(raw.body, envelope, { signal, release, codec, allowed, includeUsage: body.stream_options?.include_usage ?? (provider.streamUsage !== false) });
      streaming = true;
      return { res: new Response(stream, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' } }) };
    }
    try {
      const value = JSON.parse(await readBoundedResponse(raw, { limitBytes: GEMINI_BODY_LIMIT, timeoutMs: GEMINI_BODY_TIMEOUT }));
      if (signal?.aborted) return { error: '请求已取消。', code: 'aborted' };
      const { text, parts, finish } = geminiOutputFrame(value, allowed);
      if (!finish) throw new Error('missing finish');
      const tools = finish === 'stop' ? await geminiIssueTools(parts, codec) : [];
      if (signal?.aborted) return { error: '请求已取消。', code: 'aborted' };
      const usage = geminiUsage(value.usageMetadata);
      return { res: Response.json({ ...envelope, object: 'chat.completion', choices: [{ index: 0,
        message: { role: 'assistant', content: text || (tools.length ? null : ''), ...(tools.length ? { tool_calls: tools } : {}) },
        finish_reason: tools.length ? 'tool_calls' : finish }], ...(usage ? { usage } : {}) }) };
    } catch { return { error: 'Gemini 上游未返回有效的聊天响应。', status: 502, code: 'gemini_invalid_response' }; }
  } catch (error) {
    if (error?.code === 'subrequest_budget_exhausted') return { error: '本轮外部请求预算已用尽。', code: error.code };
    if (signal?.aborted) return { error: '请求已取消。', code: 'aborted' };
    return { error: controller.signal.aborted ? 'Gemini 上游响应头超时。' : 'Gemini 上游连接失败。',
      status: controller.signal.aborted ? 504 : 502, code: controller.signal.aborted ? 'gemini_header_timeout' : 'gemini_network_error' };
  } finally {
    clearTimeout(timer);
    if (!streaming) release();
  }
}

export async function discoverGeminiModels(provider, timeoutMs) {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), timeoutMs);
  const models = new Map(), seen = new Set();
  const fail = (status, message) => ({ ok: false, status, message, models: [] });
  try {
    const url = new URL(GEMINI_NATIVE_BASE + '/models');
    url.searchParams.set('pageSize', '100');
    for (let page = 0; page < 10; page++) {
      const raw = await fetch(url.toString(), { headers: geminiHeaders(provider), signal: controller.signal, redirect: 'manual' });
      if (!raw.ok) {
        raw.body?.cancel().catch(() => {});
        return fail(raw.status, 'Gemini 模型目录返回 HTTP ' + raw.status + '。');
      }
      const catalog = JSON.parse(await readBoundedResponse(raw, { limitBytes: 2_097_152, timeoutMs }));
      if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog) || (catalog.models != null && !Array.isArray(catalog.models))) throw new Error('invalid catalog');
      for (const item of catalog.models || []) {
        if (!Array.isArray(item?.supportedGenerationMethods) || !item.supportedGenerationMethods.includes('generateContent')) continue;
        const id = geminiModelId(item.name);
        if (id && !models.has(id)) models.set(id, { id, kind: 'chat', ownedBy: 'Google', caps: { text: true },
          ...modelContextFromCatalog({ contextWindow: item.inputTokenLimit }) });
      }
      const next = catalog.nextPageToken;
      if (!next) return models.size ? { ok: true, status: raw.status, models: [...models.values()].sort((a, b) => a.id.localeCompare(b.id)) }
        : fail(raw.status, 'Gemini 目录没有返回可用于 generateContent 的模型。');
      if (typeof next !== 'string' || next.length > 2048 || seen.has(next)) throw new Error('invalid page token');
      seen.add(next);
      url.searchParams.set('pageToken', next);
    }
    return fail(0, 'Gemini 模型目录超过分页上限，请手工填写模型。');
  } catch { return fail(0, controller.signal.aborted ? '读取 Gemini 模型目录超时。' : '无法读取 Gemini 模型目录。'); }
  finally { clearTimeout(timer); }
}
