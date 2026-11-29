// Chat Completions ⇄ Responses；只处理无状态、客户端提供的消息历史。

export function normalizeProviderProtocol(value) {
  return value === 'responses' || value === 'gemini-native' ? value : 'chat';
}

function responsesInputContent(content, role = 'user') {
  const assistant = role === 'assistant';
  const textType = assistant ? 'output_text' : 'input_text';
  if (typeof content === 'string') return [{ type: textType, text: content }];
  return (Array.isArray(content) ? content : []).flatMap((part) => {
    if (!part) return [];
    if (part.type === 'text' || (assistant && ['input_text', 'output_text'].includes(part.type))) return [{ type: textType, text: part.text || '' }];
    if (assistant && part.type === 'refusal') return [{ type: 'refusal', refusal: part.refusal || '' }];
    // assistant message 只能包含 output_text/refusal，图片等输入侧部件不回放。
    if (!assistant && part.type === 'image_url' && part.image_url && part.image_url.url) {
      return [{ type: 'input_image', image_url: part.image_url.url, ...(part.image_url.detail ? { detail: part.image_url.detail } : {}) }];
    }
    return [];
  });
}

export function chatToResponses(body) {
  const instructions = [];
  const input = [];
  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (!message) continue;
    if (message.role === 'system') {
      const text = responsesInputContent(message.content).filter((p) => p.type === 'input_text').map((p) => p.text).join('\n');
      if (text) instructions.push(text);
      continue;
    }
    if (message.role === 'tool') {
      // Responses function output 可以是字符串或 input_text/input_image 数组。
      input.push({ type: 'function_call_output', call_id: message.tool_call_id,
        output: typeof message.content === 'string' ? message.content : responsesInputContent(message.content) });
      continue;
    }
    if (!['user', 'assistant', 'developer'].includes(message.role)) continue;
    // assistant 历史用 output_text/refusal，输入侧角色用 input_text；无需伪造 id/status。
    const content = responsesInputContent(message.content, message.role);
    if (message.role === 'assistant' && typeof message.refusal === 'string' && message.refusal && !content.some((p) => p.type === 'refusal' && p.refusal === message.refusal)) {
      content.push({ type: 'refusal', refusal: message.refusal });
    }
    if (content.length) input.push({ type: 'message', role: message.role, content });
    if (message.role === 'assistant') {
      for (const call of message.tool_calls || []) {
        if (call.type !== 'function' || !call.function) continue;
        input.push({ type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments || '' });
      }
    }
  }
  const out = { model: body.model, input, store: body.store ?? false };
  if (instructions.length) out.instructions = instructions.join('\n\n');
  for (const key of ['stream', 'parallel_tool_calls']) {
    if (body[key] != null) out[key] = body[key];
  }
  // 思考请求参数：o 系/部分 Responses 上游默认不回传思考内容（只给 reasoning_tokens 计数），
  // 客户端显式要求 summary 时透传，让上游把思考文本放进 reasoning 输出项/事件。
  if (body.reasoning && typeof body.reasoning === 'object') out.reasoning = body.reasoning;
  // Responses 硬性范围：temperature [0, 2]、top_p [0, 1]；仅在桥接层钳制。
  for (const [key, max] of [['temperature', 2], ['top_p', 1]]) {
    if (body[key] != null) out[key] = Math.min(max, Math.max(0, body[key]));
  }
  const max = body.max_completion_tokens ?? body.max_tokens;
  // Responses 的 token 上限至少为 16，Chat 探针仍可使用 max_tokens: 1。
  if (max != null) out.max_output_tokens = Math.max(16, max);
  if (Array.isArray(body.tools)) {
    out.tools = body.tools.filter((t) => t && t.type === 'function' && t.function).map((t) => {
      const f = t.function;
      // Chat 默认非 strict；Responses 默认可能补齐 strict schema，显式保持原语义。
      return { type: 'function', name: f.name, ...(f.description != null ? { description: f.description } : {}),
        ...(f.parameters != null ? { parameters: f.parameters } : {}), strict: f.strict ?? false };
    });
  }
  const choice = body.tool_choice;
  if (['auto', 'none', 'required'].includes(choice)) out.tool_choice = choice;
  else if (choice && choice.type === 'function' && choice.function) out.tool_choice = { type: 'function', name: choice.function.name };
  // 其余顶层参数一律不透传；包含 Responses 的有状态/内置工具参数。
  return out;
}

export function responsesUsage(usage) {
  if (!usage) return undefined;
  const prompt = usage.input_tokens || 0;
  const completion = usage.output_tokens || 0;
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: usage.total_tokens ?? (prompt + completion),
    ...(usage.input_tokens_details ? { prompt_tokens_details: usage.input_tokens_details } : {}),
    ...(usage.output_tokens_details ? { completion_tokens_details: usage.output_tokens_details } : {}) };
}

export function responsesFinishReason(response, hasTools = false) {
  if (response.status === 'incomplete' && response.incomplete_details?.reason === 'max_output_tokens') return 'length';
  if (response.incomplete_details?.reason === 'content_filter') return 'content_filter';
  if (response.status === 'incomplete') return 'length';
  return hasTools ? 'tool_calls' : 'stop';
}

function responsesError(event) {
  const error = event.error || event.response?.error;
  if (error) return { error: typeof error === 'string' ? { message: error } : error };
  return { error: { message: event.message || 'Responses 上游流未正常结束。', type: 'api_error', code: event.code || 'responses_stream_error' } };
}

export function responsesToChat(response, model = '') {
  if (response && (response.error || response.status === 'failed')) return responsesError(response);
  if (!response || !Array.isArray(response.output)) throw new Error('Responses 上游返回无效响应（缺少 output 数组）。');
  const text = [];
  const calls = [];
  let refusal = '';
  let reasoning = '';
  for (const item of response.output || []) {
    if (item.type === 'reasoning') {
      // 思考输出项：summary（OpenAI）与 content（reasoning_text 变体）都可能携带，映射回 DeepSeek 风格 reasoning_content
      for (const part of item.summary || []) if (part.type === 'summary_text') reasoning += part.text || '';
      for (const part of item.content || []) if (part.type === 'reasoning_text') reasoning += part.text || '';
      continue;
    }
    if (item.type === 'message') {
      for (const part of item.content || []) {
        if (part.type === 'output_text') text.push(part.text || '');
        if (part.type === 'refusal') refusal += part.refusal || '';
      }
    } else if (item.type === 'function_call') {
      calls.push({ id: item.call_id || item.id, type: 'function', function: { name: item.name, arguments: item.arguments || '' } });
    }
  }
  return { id: response.id || 'chatcmpl-responses', object: 'chat.completion', created: response.created_at || 0,
    model: response.model || model,
    choices: [{ index: 0, message: { role: 'assistant', content: text.length ? text.join('') : calls.length || refusal ? null : '',
      ...(calls.length ? { tool_calls: calls } : {}), ...(refusal ? { refusal } : {}), ...(reasoning ? { reasoning_content: reasoning } : {}) },
      finish_reason: responsesFinishReason(response, calls.length > 0) }],
    ...(response.usage ? { usage: responsesUsage(response.usage) } : {}) };
}

// 按 SSE record 而不是网络 chunk 解析：支持 UTF-8 分片、CRLF、event 与多行 data。
export function streamResponsesToChat(readable, model = '') {
  const dec = new TextDecoder(), enc = new TextEncoder();
  let buffer = '', eventName = '', data = [];
  let response = { model }, started = false, terminal = false, failed = false;
  const tools = new Map(); // Responses output_index -> Chat tool index/已发送参数长度
  const textLengths = new Map(); // output_index:content_index -> 已发送字符数
  const reasoningLengths = new Map(); // output_index:s/c+index -> 已发送字符数（summary 与 content 分开编号防碰撞）

  // 思考增量映射为 DeepSeek 风格 reasoning_content；done 全量按已发长度切片保证幂等。
  function reasoningDelta(event, controller, full = false) {
    const kind = event.summary_index != null ? 's' + event.summary_index : 'c' + (event.content_index ?? 0);
    const key = (event.output_index ?? 0) + ':' + kind;
    const length = reasoningLengths.get(key) || 0;
    const value = full ? String(event.text || '').slice(length) : String(event.delta || '');
    if (value) { start(controller); chunk(controller, { reasoning_content: value }); }
    reasoningLengths.set(key, length + value.length);
  }

  function chunk(controller, delta, finish = null, usage) {
    const payload = { id: response.id || 'chatcmpl-responses', object: 'chat.completion.chunk', created: response.created_at || 0,
      model: response.model || model, choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) };
    controller.enqueue(enc.encode('data: ' + JSON.stringify(payload) + '\n\n'));
  }
  function start(controller) {
    if (started) return;
    started = true;
    chunk(controller, { role: 'assistant', content: '' });
  }
  function error(event, controller) {
    if (failed || terminal) return;
    failed = true;
    // 不发 [DONE] 或成功收尾；现有 streamTailError / Anthropic / Agent 继续识别该错误。
    controller.enqueue(enc.encode('data: ' + JSON.stringify(responsesError(event)) + '\n\n'));
  }
  function textDelta(event, controller, full = false) {
    const key = (event.output_index ?? 0) + ':' + (event.content_index ?? 0);
    const length = textLengths.get(key) || 0;
    const value = full ? String(event.text || '').slice(length) : String(event.delta || '');
    if (value) { start(controller); chunk(controller, { content: value }); }
    textLengths.set(key, length + value.length);
  }
  function tool(event, controller, full = false) {
    const item = event.item || {};
    const key = event.output_index ?? event.item_id ?? item.id;
    let state = tools.get(key);
    if (!state) { state = { index: tools.size, sent: 0, pending: '', announced: false }; tools.set(key, state); }
    if (item.name) state.name = item.name;
    if (item.call_id) state.id = item.call_id;
    if (!state.announced && state.name && state.id) {
      start(controller);
      chunk(controller, { tool_calls: [{ index: state.index, id: state.id, type: 'function', function: { name: state.name, arguments: '' } }] });
      state.announced = true;
    }
    if (!full) state.pending += event.delta || '';
    else if (typeof item.arguments === 'string') state.pending = item.arguments.slice(state.sent);
    if (state.announced && state.pending) {
      chunk(controller, { tool_calls: [{ index: state.index, function: { arguments: state.pending } }] });
      state.sent += state.pending.length;
      state.pending = '';
    }
  }
  function itemDone(item, index, controller) {
    if (item.type === 'function_call') tool({ item, output_index: index }, controller, true);
    if (item.type === 'message') {
      for (const [contentIndex, part] of (item.content || []).entries()) {
        if (part.type === 'output_text') textDelta({ output_index: index, content_index: contentIndex, text: part.text }, controller, true);
      }
    }
    if (item.type === 'reasoning') {
      // 上游不发思考增量事件时，done 的输出项兜底补发全量（按已发长度切片，幂等）
      (item.summary || []).forEach((part, summaryIndex) => {
        if (part.type === 'summary_text') reasoningDelta({ output_index: index, summary_index: summaryIndex, text: part.text }, controller, true);
      });
      (item.content || []).forEach((part, contentIndex) => {
        if (part.type === 'reasoning_text') reasoningDelta({ output_index: index, content_index: contentIndex, text: part.text }, controller, true);
      });
    }
  }
  function handle(event, controller) {
    if (failed || terminal) return;
    const type = event.type || eventName;
    if (event.error || type === 'error' || type === 'response.failed') { error(event, controller); return; }
    if (type === 'response.created' || type === 'response.in_progress') {
      response = { ...response, ...event.response }; start(controller);
    } else if (type === 'response.output_text.delta') textDelta(event, controller);
    else if (type === 'response.output_text.done') textDelta(event, controller, true);
    else if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') reasoningDelta(event, controller);
    else if (type === 'response.reasoning_summary_text.done' || type === 'response.reasoning_text.done') reasoningDelta(event, controller, true);
    else if (type === 'response.output_item.added' && event.item?.type === 'function_call') tool(event, controller);
    else if (type === 'response.function_call_arguments.delta') tool(event, controller);
    else if (type === 'response.function_call_arguments.done') tool({ ...event, item: { arguments: event.arguments } }, controller, true);
    else if (type === 'response.output_item.done') itemDone(event.item || {}, event.output_index, controller);
    else if (type === 'response.refusal.delta') { start(controller); chunk(controller, { refusal: event.delta || '' }); }
    else if (type === 'response.completed' || type === 'response.incomplete') {
      response = { ...response, ...event.response };
      if (response.error || response.status === 'failed') { error(event, controller); return; }
      for (const [index, item] of (response.output || []).entries()) itemDone(item, index, controller);
      if ([...tools.values()].some((t) => !t.announced)) { error({ message: 'Responses 工具调用缺少 name/call_id。' }, controller); return; }
      start(controller);
      chunk(controller, {}, responsesFinishReason(response, tools.size > 0), responsesUsage(response.usage));
      controller.enqueue(enc.encode('data: [DONE]\n\n'));
      terminal = true;
    }
  }
  function dispatch(controller) {
    if (data.length) {
      const payload = data.join('\n');
      if (payload !== '[DONE]') {
        try { handle(JSON.parse(payload), controller); }
        catch { error({ message: 'Responses 上游返回无效 SSE JSON。' }, controller); }
      }
    }
    eventName = ''; data = [];
  }
  function line(value, controller) {
    if (!value) { dispatch(controller); return; }
    if (value.startsWith('event:')) eventName = value.slice(6).trim();
    if (value.startsWith('data:')) data.push(value.slice(5).replace(/^ /, ''));
  }
  function consume(controller, flush = false) {
    // 最后一字节 CR 可能是跨 chunk 的 CRLF，先保留。
    let match;
    while ((match = /\r\n|\r|\n/.exec(buffer))) {
      if (!flush && match[0] === '\r' && match.index === buffer.length - 1) break;
      line(buffer.slice(0, match.index), controller);
      buffer = buffer.slice(match.index + match[0].length);
    }
    if (buffer.length + data.join('\n').length > 4 * 1024 * 1024) throw new Error('Responses SSE event 超过 4 MiB');
  }
  function emitRecordBatch(controller, fn) {
    // 保持一个上游网络 chunk 内的错误与正文同块可见，供现有 peekStreamErrors 扫描。
    // 若逐个 enqueue role/delta，原首块错误可能被角色块挡住而错过故障转移。
    const records = [];
    fn({ enqueue(value) { records.push(value); } });
    if (records.length) {
      const merged = new Uint8Array(records.reduce((n, r) => n + r.byteLength, 0));
      let offset = 0;
      for (const record of records) { merged.set(record, offset); offset += record.byteLength; }
      controller.enqueue(merged);
    }
  }
  return readable.pipeThrough(new TransformStream({
    transform(value, controller) {
      buffer += dec.decode(value, { stream: true });
      emitRecordBatch(controller, (batch) => consume(batch));
    },
    flush(controller) {
      emitRecordBatch(controller, (batch) => {
        buffer += dec.decode(); consume(batch, true);
        if (buffer) line(buffer, batch);
        dispatch(batch);
        if (!terminal && !failed) error({ message: 'Responses 上游流中断，未收到完成事件。' }, batch);
      });
    },
  }));
}

// 非 2xx 必须保持 Response 本体不变；JSON 转换延后到消费 body，保留响应头超时语义。
export function bridgeResponsesResponse(res, { stream = false, model = '', maxResponseBytes = Infinity } = {}) {
  if (!res.ok || !res.body) return res;
  const headers = new Headers(res.headers);
  for (const name of ['content-length', 'content-encoding', 'etag', 'content-md5']) headers.delete(name);
  headers.set('content-type', stream ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8');
  let body;
  if (stream) body = streamResponsesToChat(res.body, model);
  else {
    const dec = new TextDecoder(), enc = new TextEncoder();
    let text = '', bytes = 0;
    body = res.body.pipeThrough(new TransformStream({
      transform(value) {
        bytes += value.byteLength;
        if (bytes > maxResponseBytes) throw new Error('Responses 上游响应体超过大小限制');
        text += dec.decode(value, { stream: true });
      },
      flush(controller) {
        text += dec.decode();
        controller.enqueue(enc.encode(JSON.stringify(responsesToChat(JSON.parse(text), model))));
      },
    }));
  }
  return new Response(body, { status: res.status, statusText: res.statusText, headers });
}
