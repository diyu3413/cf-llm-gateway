// Native binding adapter. No HTTP credentials, inference retries or tool execution.
import { modelCapability } from './caps.js';

const aiEncoder = new TextEncoder();
const AI_LOCAL_ERROR = Symbol('native adapter error');
const AI_RECORD_LIMIT = 1_048_576;
const AI_ERROR_POLICY = {
  3036: ['quota_exhausted', 429, 'Workers AI 当日免费额度已耗尽。', 'binding'],
  3040: ['busy', 429, 'Workers AI 当前容量不足，请稍后再试。', 'model'],
  5035: ['paid_required', 403, '此 Workers AI 模型需要相应付费计费方式。', 'model'],
  5028: ['model_retired', 410, '此 Workers AI 模型已退役，请替换模型。', 'model'],
  5016: ['authorization', 403, 'Workers AI 模型条款或授权尚未满足。', 'model'],
  5018: ['authorization', 403, 'Workers AI 模型条款或授权尚未满足。', 'model'],
  3041: ['authorization', 403, 'Workers AI 模型条款或授权尚未满足。', 'model'],
};
function aiFailure(code, message, status = 502) {
  return Object.assign(new Error(message), { code, status, [AI_LOCAL_ERROR]: true });
}
export function classifyWorkersAIError(error) {
  const raw = error && (error.code ?? error.errors?.[0]?.code ?? error.error?.code);
  // workerd InferenceUpstreamError carries "<numeric code>: <detail>" in message.
  const number = Number(raw) || Number(String(error?.message || '').match(/^\s*(\d{4})\s*:/)?.[1]);
  const policy = AI_ERROR_POLICY[number];
  if (policy) return { error: policy[2], code: 'workers_ai_' + policy[0], status: policy[1], scope: policy[3], cloudflareCode: number };
  return { error: 'Workers AI 推理失败，请检查模型兼容性、账号权限或额度。', code: 'workers_ai_error', status: 502, scope: 'model' };
}
function aiArguments(value, code) {
  let args = value;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { throw aiFailure(code, '工具参数不是完整的 JSON 对象。', 400); }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw aiFailure(code, '工具参数必须是 JSON 对象。', 400);
  return JSON.stringify(args);
}
function aiToolCalls(calls, history = false) {
  if (!Array.isArray(calls)) throw aiFailure('workers_ai_invalid_tool_call', '工具调用必须是数组。');
  const ids = new Set();
  return calls.map((call) => {
    const name = call?.function?.name ?? call?.name;
    if (typeof name !== 'string' || !name.trim()) throw aiFailure('workers_ai_invalid_tool_call', '工具调用缺少函数名。');
    const id = call.id || call.call_id || (history ? '' : 'call_' + crypto.randomUUID());
    if (typeof id !== 'string' || !id || ids.has(id)) throw aiFailure('workers_ai_invalid_tool_history', '工具调用 ID 缺失或重复。', 400);
    ids.add(id);
    return { id, type: 'function', function: { name, arguments: aiArguments(call.function && Object.hasOwn(call.function, 'arguments') ? call.function.arguments : call.arguments, 'workers_ai_invalid_tool_call') } };
  });
}
function aiMessages(messages) {
  if (!Array.isArray(messages)) throw aiFailure('workers_ai_invalid_message', 'messages 必须是数组。', 400);
  const pending = new Set();
  const used = new Set();
  const normalized = messages.map((message) => {
    if (!message || !['system', 'user', 'assistant', 'tool'].includes(message.role)) throw aiFailure('workers_ai_invalid_message', 'Workers AI chat 仅支持 system/user/assistant/tool 消息。', 400);
    if (message.role !== 'tool' && pending.size) throw aiFailure('workers_ai_invalid_tool_history', '工具调用缺少配对的结果。', 400);
    let content = message.content;
    if (content === null && message.role === 'assistant' && message.tool_calls?.length) content = '';
    if (Array.isArray(content)) {
      if (content.some((part) => part?.type !== 'text' || typeof part.text !== 'string')) throw aiFailure('workers_ai_unsupported_content', 'Workers AI 首版只接受纯文本消息。', 400);
      content = content.map((part) => part.text).join('');
    }
    if (typeof content !== 'string') throw aiFailure('workers_ai_invalid_message', '消息正文必须是文本。', 400);
    const out = { role: message.role, content };
    if (message.name) out.name = String(message.name);
    if (message.role === 'tool') {
      if (typeof message.tool_call_id !== 'string' || !pending.delete(message.tool_call_id)) throw aiFailure('workers_ai_invalid_tool_history', '工具结果缺少有效的配对 tool_call_id。', 400);
      out.tool_call_id = message.tool_call_id;
    }
    if (message.tool_calls !== undefined) {
      if (message.role !== 'assistant') throw aiFailure('workers_ai_invalid_tool_history', '仅 assistant 消息可包含工具调用。', 400);
      out.tool_calls = aiToolCalls(message.tool_calls, true);
      for (const call of out.tool_calls) {
        if (used.has(call.id)) throw aiFailure('workers_ai_invalid_tool_history', '工具历史中的 ID 重复。', 400);
        used.add(call.id); pending.add(call.id);
      }
    }
    return out;
  });
  if (pending.size) throw aiFailure('workers_ai_invalid_tool_history', '工具调用缺少配对的结果。', 400);
  return normalized;
}
function aiTools(tools, format) {
  if (!Array.isArray(tools)) throw aiFailure('workers_ai_invalid_tool', 'tools 必须是数组。', 400);
  return tools.map((tool) => {
    if (tool?.type !== 'function' || typeof tool.function?.name !== 'string' || !tool.function.name.trim()) throw aiFailure('workers_ai_invalid_tool', '仅支持具名的 function 工具。', 400);
    const fn = tool.function;
    if (fn.parameters !== undefined && (!fn.parameters || typeof fn.parameters !== 'object' || Array.isArray(fn.parameters))) throw aiFailure('workers_ai_invalid_tool', '工具 schema 必须是对象。', 400);
    return format === 'legacy' ? { name: fn.name, description: fn.description || '', parameters: fn.parameters || { type: 'object', properties: {} } } : tool;
  });
}
function aiUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined;
  const prompt = usage.prompt_tokens ?? usage.input_tokens;
  const completion = usage.completion_tokens ?? usage.output_tokens;
  if (!Number.isFinite(prompt) || !Number.isFinite(completion) || prompt < 0 || completion < 0) return undefined;
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: Number.isFinite(usage.total_tokens) && usage.total_tokens >= 0 ? usage.total_tokens : prompt + completion };
}
function aiCompletion(payload, model) {
  if (!payload || typeof payload !== 'object') throw aiFailure('workers_ai_invalid_response', 'Workers AI chat 响应格式无效。');
  if (payload.error || payload.success === false) throw aiFailure('workers_ai_invalid_response', 'Workers AI 返回错误响应。');
  const choice = Array.isArray(payload.choices) ? payload.choices[0] : null;
  if (Array.isArray(payload.choices) && (!choice?.message || payload.choices.length !== 1)) throw aiFailure('workers_ai_invalid_response', 'Workers AI chat 需要一个完整的 assistant 响应。');
  const raw = choice ? choice.message : payload;
  const content = choice ? raw.content : raw.response;
  if (content !== undefined && content !== null && typeof content !== 'string') throw aiFailure('workers_ai_invalid_response', 'Workers AI 返回了非文本正文。');
  const calls = raw.tool_calls === undefined ? [] : aiToolCalls(raw.tool_calls);
  if (typeof content !== 'string' && !calls.length && typeof raw.refusal !== 'string') throw aiFailure('workers_ai_invalid_response', 'Workers AI chat 响应没有正文或完整工具调用。');
  const finish = choice?.finish_reason || payload.finish_reason || (calls.length ? 'tool_calls' : 'stop');
  if (calls.length && finish !== 'tool_calls' && finish !== 'stop') throw aiFailure('workers_ai_incomplete_tool_call', '工具输出已截断，未执行工具。');
  if (finish === 'tool_calls' && !calls.length) throw aiFailure('workers_ai_incomplete_tool_call', '工具调用结束标记缺少完整参数。');
  const usage = aiUsage(payload.usage || choice?.usage);
  const reasoning = raw.reasoning_content ?? raw.reasoning;
  return {
    id: typeof payload.id === 'string' ? payload.id : 'chatcmpl-workers-ai-' + crypto.randomUUID(),
    object: 'chat.completion', created: Number(payload.created) || Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, message: { role: 'assistant', content: content || '',
      ...(typeof reasoning === 'string' ? { reasoning_content: reasoning } : {}),
      ...(typeof raw.refusal === 'string' ? { refusal: raw.refusal } : {}), ...(calls.length ? { tool_calls: calls } : {}) }, finish_reason: calls.length ? 'tool_calls' : finish }],
    ...(usage ? { usage } : {}),
  };
}
function aiChunk(id, model, delta, finish = null, usage) {
  return aiEncoder.encode('data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) }) + '\n\n');
}
function aiCompletionSse(value, model) {
  const choice = value.choices[0], message = choice.message;
  const chunks = [aiChunk(value.id, model, { role: 'assistant', content: '' })];
  for (const key of ['content', 'reasoning_content', 'refusal']) if (message[key]) chunks.push(aiChunk(value.id, model, { [key]: message[key] }));
  for (const [index, call] of (message.tool_calls || []).entries()) chunks.push(aiChunk(value.id, model, { tool_calls: [{ index, ...call }] }));
  chunks.push(aiChunk(value.id, model, {}, choice.finish_reason, value.usage), aiEncoder.encode('data: [DONE]\n\n'));
  return new Response(new Blob(chunks).stream(), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' } });
}
function aiEmbeddings(payload, model, expected) {
  const shape = payload?.shape, values = payload?.data;
  if (!Array.isArray(shape) || shape.length !== 2 || !shape.every((n) => Number.isInteger(n) && n > 0) || shape[0] !== expected || !Array.isArray(values)) throw aiFailure('workers_ai_invalid_embeddings', 'Workers AI embeddings shape 无效或数量不匹配。');
  const [rows, dimensions] = shape;
  const nested = Array.isArray(values[0]);
  if (values.length !== (nested ? rows : rows * dimensions)) throw aiFailure('workers_ai_invalid_embeddings', 'Workers AI embeddings data 与 shape 不匹配。');
  const data = Array.from({ length: rows }, (_, index) => {
    const embedding = nested ? values[index] : values.slice(index * dimensions, (index + 1) * dimensions);
    if (!Array.isArray(embedding) || embedding.length !== dimensions || embedding.some((v) => typeof v !== 'number' || !Number.isFinite(v))) throw aiFailure('workers_ai_invalid_embeddings', 'Workers AI embeddings 维度或数值无效。');
    return { object: 'embedding', index, embedding };
  });
  // Native embeddings do not report token usage; the existing meter estimates it.
  return { object: 'list', data, model };
}
function aiStream(source, model, controller, cleanup, abortPromise, firstMs, idleMs) {
  const reader = source.getReader(), decoder = new TextDecoder('utf-8', { fatal: true });
  const id = 'chatcmpl-workers-ai-' + crypto.randomUUID();
  let cancelled = false, first = true;
  const abortReader = () => { reader.cancel(controller.signal.reason).catch(() => {}); };
  controller.signal.addEventListener('abort', abortReader, { once: true });
  async function* records() {
    let buffer = '', data = [], size = 0;
    for (;;) {
      if (controller.signal.aborted) throw controller.signal.reason;
      let timer;
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => {
        const error = aiFailure('workers_ai_timeout', 'Workers AI 流式读取超时。', 504);
        controller.abort(error); reject(error);
      }, first ? firstMs : idleMs); });
      let read;
      try { read = await Promise.race([reader.read(), abortPromise, timeout]); }
      finally { clearTimeout(timer); }
      if (controller.signal.aborted) throw controller.signal.reason;
      first = false;
      if (read.value?.byteLength > AI_RECORD_LIMIT) throw aiFailure('workers_ai_sse_too_large', 'Workers AI 单块流数据超过限制。');
      buffer += read.done ? decoder.decode() : decoder.decode(read.value, { stream: true });
      if (read.done && buffer && !buffer.endsWith('\n')) buffer += '\n';
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, ''); buffer = buffer.slice(index + 1);
        if (!line) { if (data.length) { yield data.join('\n'); data = []; size = 0; } }
        else if (line.startsWith('data:')) {
          size += aiEncoder.encode(line).byteLength;
          if (size > AI_RECORD_LIMIT) throw aiFailure('workers_ai_sse_too_large', 'Workers AI SSE 记录超过限制。');
          data.push(line.slice(5).replace(/^ /, ''));
        } else if (!line.startsWith(':') && !/^(event|id|retry):/.test(line)) throw aiFailure('workers_ai_invalid_sse', 'Workers AI SSE 格式无效。');
      }
      if (buffer.length > AI_RECORD_LIMIT) throw aiFailure('workers_ai_sse_too_large', 'Workers AI SSE 行超过限制。');
      if (read.done) { if (data.length) yield data.join('\n'); return; }
    }
  }
  async function* output() {
    let finish = null, usage, legacy = false, modern = false, role = false, complete = false;
    try {
      for await (const raw of records()) {
        if (raw.trim() === '[DONE]') { complete = true; break; }
        let event;
        try { event = JSON.parse(raw); } catch { throw aiFailure('workers_ai_invalid_sse', 'Workers AI SSE JSON 无效。'); }
        if (!event || typeof event !== 'object') throw aiFailure('workers_ai_invalid_sse', 'Workers AI SSE 事件无效。');
        if (event.error || event.success === false) throw Object.assign(aiFailure('workers_ai_stream_error', 'Workers AI 流内返回错误。'), { nativeError: event.error || event });
        const choice = event.choices?.[0];
        const delta = choice?.delta || {};
        if (event.tool_calls?.length || delta.tool_calls?.length) throw aiFailure('workers_ai_unexpected_tool_stream', '文本流含未验证的工具增量，未执行工具。');
        const nextUsage = aiUsage(event.usage || choice?.usage);
        if (nextUsage) usage = nextUsage;
        if (typeof event.response === 'string') legacy = true;
        if (Array.isArray(event.choices)) modern = true;
        if (!legacy && !modern && !nextUsage) throw aiFailure('workers_ai_invalid_sse', 'Workers AI SSE 结构无效。');
        const content = typeof event.response === 'string' ? event.response : delta.content;
        const reasoning = delta.reasoning_content ?? delta.reasoning;
        if (content !== undefined && content !== null && typeof content !== 'string') throw aiFailure('workers_ai_invalid_sse', 'Workers AI SSE 正文无效。');
        if (finish && (content || reasoning)) throw aiFailure('workers_ai_invalid_sse', 'Workers AI 在结束标记后继续输出正文。');
        if (!role && (content || reasoning || delta.refusal)) { role = true; yield aiChunk(id, model, { role: 'assistant', content: '' }); }
        if (content) yield aiChunk(id, model, { content });
        if (typeof reasoning === 'string' && reasoning) yield aiChunk(id, model, { reasoning_content: reasoning });
        if (typeof delta.refusal === 'string') yield aiChunk(id, model, { refusal: delta.refusal });
        if (choice?.finish_reason || event.finish_reason) finish = choice?.finish_reason || event.finish_reason;
        if (finish === 'tool_calls') throw aiFailure('workers_ai_incomplete_tool_call', '文本流没有完整工具调用。');
      }
      if (controller.signal.aborted) throw controller.signal.reason;
      if (!complete && !finish && (!legacy || modern)) throw aiFailure('workers_ai_incomplete_stream', 'Workers AI 流未完整结束。');
      if (!role) yield aiChunk(id, model, { role: 'assistant', content: '' });
      yield aiChunk(id, model, {}, finish || 'stop', usage);
      yield aiEncoder.encode('data: [DONE]\n\n');
    } catch (error) {
      if (!cancelled) {
        const safe = error?.nativeError ? classifyWorkersAIError(error.nativeError) : error?.[AI_LOCAL_ERROR] ? error : { code: 'workers_ai_stream_error' };
        yield aiEncoder.encode('data: ' + JSON.stringify({ error: { message: 'Workers AI 流式响应失败。', type: 'api_error',
          code: /^workers_ai_[a-z_]+$/.test(safe.code) ? safe.code : 'workers_ai_stream_error', ...(safe.cloudflareCode ? { cloudflare_code: safe.cloudflareCode } : {}) }, ...(usage ? { usage } : {}) }) + '\n\n');
      }
    } finally {
      controller.signal.removeEventListener('abort', abortReader);
      reader.cancel().catch(() => {});
      cleanup();
    }
  }
  const iterator = output();
  return new Response(new ReadableStream({
    async pull(target) {
      const next = await iterator.next();
      if (cancelled) return;
      if (next.done) target.close(); else target.enqueue(next.value);
    },
    async cancel(reason) {
      cancelled = true;
      controller.abort(aiFailure('aborted', '请求已取消。', 499));
      reader.cancel(reason).catch(() => {});
      cleanup();
      await iterator.return();
    },
  }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' } });
}
export async function invokeWorkersAI({ env, model, path, body, signal, budget, traffic, headerTimeoutMs = 25000,
  inferenceTimeoutMs = headerTimeoutMs, streamIdleTimeoutMs = 60000, rejectIfBusy = true }) {
  if (typeof env?.AI?.run !== 'function') return { error: '当前 Worker 未绑定 Workers AI。', code: 'workers_ai_binding_missing', status: 503 };
  if (signal?.aborted) return { error: '请求已取消。', code: 'aborted', status: 499 };
  if (!model?.model) return { error: 'Workers AI 模型 ID 为空。', code: 'workers_ai_model_missing', status: 400 };
  if (!['chat/completions', 'embeddings'].includes(path)) return { error: '原生提供商首版不支持此接口。', code: 'workers_ai_unsupported_path', status: 400 };
  const controller = new AbortController();
  let timer, rejectAbort, cleaned = false, dispatched = false;
  const abortPromise = new Promise((_, reject) => { rejectAbort = reject; });
  // Keep the rejected promise observed even after a non-streaming call completes.
  abortPromise.catch(() => {});
  const onAbort = () => rejectAbort(controller.signal.reason || aiFailure('aborted', '请求已取消。', 499));
  const externalAbort = () => controller.abort(aiFailure('aborted', '请求已取消。', 499));
  controller.signal.addEventListener('abort', onAbort, { once: true });
  signal?.addEventListener('abort', externalAbort, { once: true });
  if (signal?.aborted) externalAbort();
  const cleanup = () => {
    if (cleaned) return; cleaned = true;
    clearTimeout(timer); signal?.removeEventListener('abort', externalAbort); controller.signal.removeEventListener('abort', onAbort);
  };
  try {
    let inputs, expected = 0;
    const format = model.nativeToolsFormat || 'openai';
    if (!['openai', 'legacy'].includes(format)) throw aiFailure('workers_ai_invalid_request', '原生工具格式必须为 openai 或 legacy。', 400);
    if (path === 'embeddings') {
      const text = typeof body.input === 'string' ? [body.input] : body.input;
      if (!Array.isArray(text) || !text.length || text.some((v) => typeof v !== 'string' || !v.length)) throw aiFailure('workers_ai_invalid_embeddings_input', 'embeddings 只接受非空文本或文本数组。', 400);
      expected = text.length; inputs = { text };
      if (body.encoding_format !== undefined && body.encoding_format !== 'float') throw aiFailure('workers_ai_unsupported_parameter', '原生 embeddings 仅支持 float 输出。', 400);
      if (body.dimensions !== undefined || body.stream || body.tools !== undefined) throw aiFailure('workers_ai_unsupported_parameter', '此 embeddings 参数尚未适配。', 400);
    } else {
      inputs = { messages: aiMessages(body.messages) };
      if (body.tools !== undefined) {
        if (body.tools?.length && !modelCapability(model, 'tools')) throw aiFailure('workers_ai_tools_unsupported', '此模型尚未确认工具能力，请先明确标注。', 400);
        inputs.tools = aiTools(body.tools, format);
      }
      if (body.tool_choice !== undefined) {
        if (format === 'legacy' || !inputs.tools?.length) throw aiFailure('workers_ai_unsupported_parameter', '当前工具格式不支持 tool_choice。', 400);
        inputs.tool_choice = body.tool_choice;
      }
      if (body.n !== undefined && body.n !== 1) throw aiFailure('workers_ai_unsupported_parameter', '原生聊天首版仅支持 n=1。', 400);
      for (const key of ['stop', 'logprobs', 'top_logprobs', 'parallel_tool_calls', 'functions', 'function_call', 'audio', 'modalities', 'prediction']) {
        if (body[key] !== undefined) throw aiFailure('workers_ai_unsupported_parameter', '原生聊天尚未适配参数 ' + key + '。', 400);
      }
      for (const key of ['max_tokens', 'max_completion_tokens', 'temperature', 'top_p', 'top_k', 'seed', 'repetition_penalty', 'frequency_penalty', 'presence_penalty', 'response_format', 'reasoning_effort']) if (body[key] !== undefined) inputs[key] = body[key];
      if (body.max_completion_tokens !== undefined && body.max_tokens !== undefined) throw aiFailure('workers_ai_unsupported_parameter', '不能同时设置两种输出 token 上限。', 400);
      inputs.stream = Boolean(body.stream) && !inputs.tools?.length;
    }
    const ms = inputs.stream ? headerTimeoutMs : inferenceTimeoutMs;
    timer = setTimeout(() => controller.abort(aiFailure('workers_ai_timeout', '等待 Workers AI 推理超时。', 504)), Math.max(1, ms));
    const pending = Promise.resolve().then(() => {
      if (controller.signal.aborted) throw controller.signal.reason;
      budget?.consume();
      traffic?.record('ai');
      dispatched = true;
      return env.AI.run(model.model, inputs, { signal: controller.signal, rejectIfBusy });
    }).then((value) => {
      if (controller.signal.aborted && typeof value?.cancel === 'function') value.cancel().catch(() => {});
      return value;
    });
    const result = await Promise.race([pending, abortPromise]);
    clearTimeout(timer);
    if (controller.signal.aborted) throw controller.signal.reason;
    if (typeof result?.getReader === 'function') {
      if (!inputs.stream) { result.cancel().catch(() => {}); throw aiFailure('workers_ai_invalid_response', '需要完整工具或 embedding 结果，却收到原生流。'); }
      return { res: aiStream(result, model.model, controller, cleanup, abortPromise, headerTimeoutMs, streamIdleTimeoutMs), release: cleanup };
    }
    if (result?.error || result?.success === false) { cleanup(); return classifyWorkersAIError(result.error || result); }
    const value = path === 'embeddings' ? aiEmbeddings(result, model.model, expected) : aiCompletion(result, model.model);
    const res = body.stream ? aiCompletionSse(value, model.model) : Response.json(value);
    cleanup();
    return { res, release: cleanup };
  } catch (error) {
    cleanup();
    if (error?.code === 'aborted' || error?.code === 'subrequest_budget_exhausted') return { error: error.code === 'aborted' ? '请求已取消。' : '本轮外部请求预算已用尽。', code: error.code, status: error.code === 'aborted' ? 499 : 429 };
    if (error?.[AI_LOCAL_ERROR]) return { error: error.message, code: error.code, status: error.status || 502,
      ...(!dispatched && error.status === 400 ? { requestRejected: true } : {}) };
    return classifyWorkersAIError(error);
  }
}
