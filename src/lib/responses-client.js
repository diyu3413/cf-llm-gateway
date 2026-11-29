// Client-facing Responses support. Native Responses providers keep their wire
// format; Chat/Workers AI providers use this stateless adapter.
import { readBoundedResponse } from './http.js';

function responsesClientError(message, code = 'unsupported_responses_request') {
  const error = new Error(message);
  error.code = code; error.status = 400;
  return error;
}
function responsesClientId(prefix) { return prefix + crypto.randomUUID().replace(/-/g, ''); }
function responsesClientTools(request) {
  const tools = [], names = new Set();
  const visit = (list, namespace = '') => {
    if (!Array.isArray(list)) throw responsesClientError('tools 必须是数组。');
    for (const tool of list) {
      if (tool?.type === 'namespace') {
        if (namespace || typeof tool.name !== 'string' || !tool.name) throw responsesClientError('工具 namespace 无效或嵌套层级不支持。');
        visit(tool.tools, tool.name); continue;
      }
      if (!tool || !['function', 'custom'].includes(tool.type) || typeof tool.name !== 'string' || !tool.name) throw responsesClientError('此工具类型需要原生 Responses 上游：' + String(tool?.type || 'unknown') + '；使用 Chat/Workers AI 时请在客户端关闭内置 web_search 等托管工具。');
      const name = namespace ? namespace + '__' + tool.name : tool.name;
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name) || names.has(name)) throw responsesClientError('工具名重复或无法映射为 Chat 函数名，请改用原生 Responses 上游。');
      names.add(name); tools.push({ tool, namespace, name });
    }
  };
  visit(request.tools || []);
  return tools;
}
function responsesClientToolName(item, tools) {
  return tools.find((entry) => entry.tool.name === item.name && entry.namespace === (item.namespace || ''))?.name || (item.namespace ? item.namespace + '__' + item.name : item.name);
}
function responsesClientToolMeta(name, request) {
  const entry = responsesClientTools(request).find((entry) => entry.name === name);
  return { name: entry?.tool.name || name, ...(entry?.namespace ? { namespace: entry.namespace } : {}), custom: entry?.tool.type === 'custom' || request.input?.some?.((i) => i.type === 'custom_tool_call' && responsesClientToolName(i, []) === name) };
}
function responsesClientContent(content, role, gemini = false) {
  if (typeof content === 'string') return { content };
  if (!Array.isArray(content)) throw responsesClientError('Responses 消息 content 必须是字符串或数组。');
  let refusal = '';
  const parts = content.map((part) => {
    if (['input_text', 'output_text', 'text'].includes(part?.type) && typeof part.text === 'string') return { type: 'text', text: part.text };
    if (part?.type === 'input_image') {
      if (gemini && (typeof part.image_url !== 'string' || part.file_id != null)) {
        throw responsesClientError('Gemini 原生图片输入须使用 image_url 中的 base64 data URI，不支持 file_id。', 'gemini_request_unsupported');
      }
      if (typeof part.image_url === 'string') return { type: 'image_url', image_url: { url: part.image_url,
        ...((gemini ? part.detail != null : part.detail) ? { detail: part.detail } : {}) } };
    }
    if (part?.type === 'refusal' && role === 'assistant' && typeof part.refusal === 'string') { refusal += part.refusal; return null; }
    throw responsesClientError('此输入部件需要原生 Responses 上游：' + String(part?.type || 'unknown'));
  }).filter(Boolean);
  return { content: parts.length ? parts : refusal ? null : '', ...(refusal ? { refusal } : {}) };
}

// Keep the stateless adapter fail-closed for new parameters. Native transport
// bypasses this policy. Warnings contain only fixed codes, never request values.
const RESPONSES_CHAT_KEYS = new Set(('model input instructions stream store background previous_response_id conversation prompt tools tool_choice parallel_tool_calls max_output_tokens temperature top_p metadata user service_tier prompt_cache_key reasoning text truncation include').split(' '));
function responsesChatPolicy(body, workersAI, warnings) {
  const unsupported = field => { throw responsesClientError('Chat/Workers AI 无法兑现 ' + field + '，请移除该参数或选择支持它的上游。'); };
  if (Object.keys(body).some(k => !RESPONSES_CHAT_KEYS.has(k))) unsupported('未适配的顶层参数');
  if (body.truncation != null && body.truncation !== 'disabled') unsupported('truncation');
  if (body.include != null) {
    if (!Array.isArray(body.include) || body.include.some(k => k !== 'reasoning.encrypted_content')) unsupported('include');
    if (body.include.length) warnings.add('encrypted-reasoning-unavailable');
  }
  for (const [field, keys] of [['text', ['format','verbosity']], ['reasoning', ['effort','summary']]]) {
    const v = body[field];
    if (v != null && (typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some(k => !keys.includes(k)))) unsupported(field);
  }
  if (body.text?.format != null && !['text', 'json_schema', 'json_object'].includes(body.text.format.type)) unsupported('text.format');
  if (body.text?.verbosity != null) unsupported('text.verbosity');
  if (body.reasoning?.summary != null) warnings.add('reasoning-summary-best-effort');
  if (workersAI) {
    for (const k of ['parallel_tool_calls', 'user', 'service_tier', 'prompt_cache_key']) if (body[k] != null) unsupported(k);
    if (body.metadata != null) warnings.add('metadata-local-only');
  }
}

export function responsesRequestToChat(body, { workersAI = false, gemini = false, warnings = new Set() } = {}) {
  responsesChatPolicy(body, workersAI, warnings);
  if (body.previous_response_id || body.conversation || body.prompt || body.background === true) {
    throw responsesClientError('previous_response_id、conversation、prompt 和后台任务需要原生 Responses 上游；Chat/Workers AI 适配请发送完整 input 历史并使用 store:false。');
  }
  if (body.store === true) throw responsesClientError('此上游不提供 Responses 持久化，请使用 store:false 和完整 input 历史，或选择原生 Responses 上游。');
  const declaredTools = responsesClientTools(body);
  if (gemini && (declaredTools.some(({ tool }) => tool.type === 'custom') || body.tool_choice?.type === 'custom' ||
    (Array.isArray(body.input) && body.input.some(item => ['custom_tool_call', 'custom_tool_call_output'].includes(item?.type))))) {
    throw responsesClientError('Gemini 原生不支持 Responses custom 工具。', 'gemini_request_unsupported');
  }
  const messages = [];
  if (body.instructions != null) {
    if (typeof body.instructions !== 'string') throw responsesClientError('instructions 必须是字符串。');
    if (body.instructions) messages.push({ role: 'system', content: body.instructions });
  }
  const input = typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : body.input;
  if (!Array.isArray(input)) throw responsesClientError('input 必须是字符串或数组。');
  for (const item of input) {
    if (!item || typeof item !== 'object') throw responsesClientError('input 包含无效项目。');
    if (item.type === 'reasoning') { warnings.add('reasoning-history-omitted'); continue; } // Opaque reasoning is retained only by native Responses transport.
    if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      if (typeof item.call_id !== 'string' || !item.call_id || typeof item.name !== 'string' || !item.name) throw responsesClientError('工具调用缺少 call_id 或 name。');
      const args = item.type === 'custom_tool_call' ? JSON.stringify({ input: item.input ?? '' }) : item.arguments;
      if (typeof args !== 'string') throw responsesClientError('function_call.arguments 必须是字符串。');
      const call = { id: item.call_id, type: 'function', function: { name: responsesClientToolName(item, declaredTools), arguments: args } };
      const previous = messages.at(-1);
      if (previous?.role === 'assistant') (previous.tool_calls ||= []).push(call);
      else messages.push({ role: 'assistant', content: null, tool_calls: [call] });
      continue;
    }
    if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      if (typeof item.call_id !== 'string' || !item.call_id) throw responsesClientError('工具结果缺少 call_id。');
      let output = item.output;
      if (Array.isArray(output)) output = responsesClientContent(output, 'tool', gemini).content;
      if (typeof output !== 'string' && !Array.isArray(output)) throw responsesClientError('工具结果 output 必须是字符串或内容数组。');
      messages.push({ role: 'tool', tool_call_id: item.call_id, content: output });
      continue;
    }
    if (item.type && item.type !== 'message') throw responsesClientError('此 input 项目需要原生 Responses 上游：' + item.type);
    if (!['user', 'assistant', 'system', 'developer'].includes(item.role)) throw responsesClientError('Responses 消息角色无效。');
    messages.push({ role: item.role, ...responsesClientContent(item.content, item.role, gemini) });
  }
  const out = { model: body.model, messages, stream: Boolean(body.stream) };
  for (const key of ['temperature', 'top_p', 'parallel_tool_calls', 'metadata', 'user', 'service_tier', 'prompt_cache_key']) if (body[key] != null) out[key] = body[key];
  if (body.max_output_tokens != null) out.max_tokens = body.max_output_tokens;
  if (body.reasoning?.effort != null) out.reasoning_effort = body.reasoning.effort;
  if (body.tools != null) {
    if (!Array.isArray(body.tools)) throw responsesClientError('tools 必须是数组。');
    out.tools = declaredTools.map(({ tool, name }) => {
      if (tool.type === 'custom' && tool.format?.type === 'grammar') warnings.add('custom-grammar-not-enforced');
      if (tool.type === 'custom' && tool.format != null && !['text', 'grammar'].includes(tool.format.type)) throw responsesClientError('无法转换此 custom 工具格式。');
      if (tool.type === 'custom') return { type: 'function', function: { name, description: tool.description || '', parameters: { type: 'object', properties: { input: { type: 'string', description: 'Exact raw input for the custom tool.' } }, required: ['input'], additionalProperties: false } } };
      return { type: 'function', function: { name, ...(tool.description != null ? { description: tool.description } : {}), ...(tool.parameters != null ? { parameters: tool.parameters } : {}), ...(tool.strict != null ? { strict: tool.strict } : {}) } };
    });
  }
  if (typeof body.tool_choice === 'string') out.tool_choice = body.tool_choice;
  else if (body.tool_choice) {
    if (!['function', 'custom'].includes(body.tool_choice.type) || typeof body.tool_choice.name !== 'string') throw responsesClientError('此 tool_choice 需要原生 Responses 上游。');
    out.tool_choice = { type: 'function', function: { name: responsesClientToolName(body.tool_choice, declaredTools) } };
  }
  const format = body.text?.format;
  if (format?.type === 'json_object') out.response_format = { type: 'json_object' };
  else if (format?.type === 'json_schema') { const { type, ...schema } = format; out.response_format = { type: 'json_schema', json_schema: schema }; }
  return out;
}

function responsesClientUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const input = usage.prompt_tokens ?? usage.input_tokens ?? 0, output = usage.completion_tokens ?? usage.output_tokens ?? 0;
  return { input_tokens: input, output_tokens: output, total_tokens: usage.total_tokens ?? input + output,
    input_tokens_details: { cached_tokens: usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? 0 },
    output_tokens_details: { reasoning_tokens: usage.completion_tokens_details?.reasoning_tokens ?? usage.output_tokens_details?.reasoning_tokens ?? 0 } };
}
function responsesClientBase(request, model, id = responsesClientId('resp_')) {
  return { id, object: 'response', created_at: Math.floor(Date.now() / 1000), status: 'in_progress', background: false,
    error: null, incomplete_details: null, model: model || request.model || '', output: [], usage: null,
    instructions: request.instructions ?? null, max_output_tokens: request.max_output_tokens ?? null,
    parallel_tool_calls: request.parallel_tool_calls ?? true, previous_response_id: null, reasoning: request.reasoning ?? null,
    store: false, text: request.text ?? { format: { type: 'text' } }, tool_choice: request.tool_choice ?? 'auto', tools: request.tools ?? [],
    temperature: request.temperature ?? null, top_p: request.top_p ?? null, truncation: request.truncation ?? 'disabled', metadata: request.metadata ?? {} };
}
function responsesClientTool(call, request, id) {
  const name = call.function?.name;
  if (!name || typeof call.function.arguments !== 'string') throw new Error('Invalid upstream tool call');
  const args = call.function.arguments; // An empty fragment is not a completed JSON object.
  const meta = responsesClientToolMeta(name, request);
  const { custom, ...identity } = meta;
  if (custom) {
    const parsed = JSON.parse(args);
    if (typeof parsed.input !== 'string') throw new Error('Invalid upstream custom tool input');
    return { type: 'custom_tool_call', id: id || responsesClientId('ctc_'), call_id: call.id || responsesClientId('call_'), ...identity, input: parsed.input, status: 'completed' };
  }
  const parsed = JSON.parse(args);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid function arguments');
  return { type: 'function_call', id: id || responsesClientId('fc_'), call_id: call.id || responsesClientId('call_'), ...identity, arguments: args, status: 'completed' };
}
function responsesFinishValid(reason, toolCount) {
  // A length/filter stop cannot establish that tool arguments are complete, even
  // when the prefix happens to parse. Do not publish an executable call.
  if (reason === 'length' || reason === 'content_filter') return !toolCount;
  return reason === 'stop' || (reason === 'tool_calls' && toolCount > 0);
}
export function chatCompletionToResponses(payload, request = {}) {
  const choice = payload?.choices?.[0], message = choice?.message;
  if (payload?.error || !message || (message.content != null && typeof message.content !== 'string')) throw new Error('Invalid upstream Chat completion');
  if (!responsesFinishValid(choice.finish_reason, message.tool_calls?.length)) throw new Error('Invalid Chat finish reason');
  const result = responsesClientBase(request, payload.model);
  const reasoning = message.reasoning_content ?? message.reasoning;
  if (typeof reasoning === 'string' && reasoning) result.output.push({ id: responsesClientId('rs_'), type: 'reasoning', summary: [{ type: 'summary_text', text: reasoning }], status: 'completed' });
  const content = [];
  if (typeof message.content === 'string' && message.content) content.push({ type: 'output_text', text: message.content, annotations: [], logprobs: [] });
  if (typeof message.refusal === 'string' && message.refusal) content.push({ type: 'refusal', refusal: message.refusal });
  if (content.length) result.output.push({ id: responsesClientId('msg_'), type: 'message', status: 'completed', role: 'assistant', content });
  for (const call of message.tool_calls || []) result.output.push(responsesClientTool(call, request));
  result.status = ['length', 'content_filter'].includes(choice.finish_reason) ? 'incomplete' : 'completed';
  result.incomplete_details = result.status === 'incomplete' ? { reason: choice.finish_reason === 'length' ? 'max_output_tokens' : 'content_filter' } : null;
  result.usage = responsesClientUsage(payload.usage);
  return result;
}

// Responses SSE has named lifecycle/item events and no Chat [DONE] sentinel.
// Buffer only complete SSE records; UTF-8, CRLF and network chunk splits are safe.
export function streamChatToResponses(readable, request = {}, model = '') {
  const decoder = new TextDecoder(), encoder = new TextEncoder();
  const response = responsesClientBase(request, model), items = [], tools = new Map();
  let buffer = '', sequence = 0, started = false, terminal = false, sawFinish = false, sawDone = false, finish = '', size = 0;
  let message = null, reasoning = null;
  const declared = responsesClientTools(request).map(({ name }) => name).sort();
  // Unambiguous declared names can stream arguments early. Unknown or prefix
  // names wait for finish: an output item's identity cannot be revised later.
  const stableNames = new Set(declared.filter((name, i) => !declared[i + 1]?.startsWith(name)));
  const event = (controller, type, values = {}) => controller.enqueue(encoder.encode('event: ' + type + '\ndata: ' + JSON.stringify({ type, sequence_number: sequence++, ...values }) + '\n\n'));
  const start = (c) => { if (!started) { started = true; event(c, 'response.created', { response: { ...response, output: [] } }); event(c, 'response.in_progress', { response: { ...response, output: [] } }); } };
  const add = (c, item) => { const entry = { item, index: items.length }; items.push(entry); event(c, 'response.output_item.added', { output_index: entry.index, item: structuredClone(item) }); return entry; };
  const fail = (c) => {
    if (terminal) return;
    start(c); terminal = true;
    response.status = 'failed'; response.error = { code: 'upstream_stream_error', message: '上游响应中断、格式无效或工具参数不完整。' };
    response.output = items.map(({ item }) => ({ ...item, status: 'incomplete' }));
    event(c, 'error', { code: response.error.code, message: response.error.message, param: null });
    event(c, 'response.failed', { response });
  };
  const publishTool = (c, entry) => {
    if (!entry.output) {
      const { custom, ...identity } = responsesClientToolMeta(entry.call.function.name, request);
      entry.output = add(c, custom
        ? { id: responsesClientId('ctc_'), type: 'custom_tool_call', call_id: entry.call.id, ...identity, input: '', status: 'in_progress' }
        : { id: responsesClientId('fc_'), type: 'function_call', call_id: entry.call.id, ...identity, arguments: '', status: 'in_progress' });
    }
    if (entry.output?.item.type === 'function_call') {
      const remaining = entry.call.function.arguments.slice(entry.output.item.arguments.length);
      if (remaining) {
        entry.output.item.arguments += remaining;
        event(c, 'response.function_call_arguments.delta', { item_id: entry.output.item.id, output_index: entry.output.index, delta: remaining });
      }
    }
  };
  const record = (c, raw) => {
    if (raw.length > 349525 && encoder.encode(raw).byteLength > 1_048_576) throw new Error('SSE record too large');
    const data = raw.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n');
    if (!data || terminal) return;
    if (data === '[DONE]') { sawDone = true; return; }
    if (sawDone) throw new Error('Data after stream terminal');
    const chunk = JSON.parse(data);
    if (chunk.error || !Array.isArray(chunk.choices)) throw new Error('Upstream stream error');
    if (chunk.model) response.model = chunk.model;
    start(c);
    if (chunk.usage) response.usage = responsesClientUsage(chunk.usage);
    const choice = chunk.choices[0];
    if (!choice) return; // usage-only Chat chunk
    if (choice.index != null && choice.index !== 0) throw new Error('Multiple choices are unsupported');
    const delta = choice.delta || {};
    const thought = delta.reasoning_content ?? delta.reasoning;
    if (typeof thought === 'string' && thought) {
      if (!reasoning) {
        reasoning = add(c, { id: responsesClientId('rs_'), type: 'reasoning', summary: [], status: 'in_progress' });
        reasoning.item.summary.push({ type: 'summary_text', text: '' });
        event(c, 'response.reasoning_summary_part.added', { item_id: reasoning.item.id, output_index: reasoning.index, summary_index: 0, part: { type: 'summary_text', text: '' } });
      }
      reasoning.item.summary[0].text += thought;
      event(c, 'response.reasoning_summary_text.delta', { item_id: reasoning.item.id, output_index: reasoning.index, summary_index: 0, delta: thought });
    }
    for (const [field, type] of [['content', 'output_text'], ['refusal', 'refusal']]) {
      if (typeof delta[field] !== 'string' || !delta[field]) continue;
      if (!message) message = add(c, { id: responsesClientId('msg_'), type: 'message', role: 'assistant', content: [], status: 'in_progress' });
      let index = message.item.content.findIndex((p) => p.type === type);
      if (index < 0) {
        index = message.item.content.length;
        const part = type === 'output_text' ? { type, text: '', annotations: [], logprobs: [] } : { type, refusal: '' };
        message.item.content.push(part);
        event(c, 'response.content_part.added', { item_id: message.item.id, output_index: message.index, content_index: index, part: structuredClone(part) });
      }
      message.item.content[index][type === 'output_text' ? 'text' : 'refusal'] += delta[field];
      event(c, type === 'output_text' ? 'response.output_text.delta' : 'response.refusal.delta', { item_id: message.item.id, output_index: message.index, content_index: index, delta: delta[field], ...(type === 'output_text' ? { logprobs: [] } : {}) });
    }
    for (const fragment of delta.tool_calls || []) {
      const index = fragment.index ?? 0;
      if (!Number.isSafeInteger(index) || index < 0 || index > 127) throw new Error('Invalid tool index');
      let entry = tools.get(index);
      if (!entry) { entry = { call: { id: fragment.id || '', function: { name: '', arguments: '' } }, output: null }; tools.set(index, entry); }
      if ((fragment.id && entry.call.id && entry.call.id !== fragment.id) || (entry.output && fragment.function?.name)) throw new Error('Conflicting tool identity');
      if (fragment.id) entry.call.id = fragment.id;
      if (fragment.function?.name) entry.call.function.name += fragment.function.name;
      if (fragment.function?.arguments) entry.call.function.arguments += fragment.function.arguments;
      if (entry.output || (entry.call.id && stableNames.has(entry.call.function.name))) publishTool(c, entry);
    }
    if (choice.finish_reason) { sawFinish = true; finish = choice.finish_reason; }
  };
  const complete = (c) => {
    if (terminal) return;
    if (!sawFinish || !responsesFinishValid(finish, tools.size)) { fail(c); return; }
    start(c);
    for (const entry of tools.values()) {
      if (!entry.call.function.name) throw new Error('Tool name missing');
      entry.call.id ||= responsesClientId('call_');
      publishTool(c, entry);
      const final = responsesClientTool(entry.call, request, entry.output.item.id);
      if (final.type === 'custom_tool_call') event(c, 'response.custom_tool_call_input.delta', { item_id: final.id, output_index: entry.output.index, delta: final.input });
      entry.output.item = final;
    }
    for (const entry of items) {
      const item = entry.item;
      if (item.type === 'message') for (const [index, part] of item.content.entries()) {
        event(c, part.type === 'output_text' ? 'response.output_text.done' : 'response.refusal.done', { item_id: item.id, output_index: entry.index, content_index: index, ...(part.type === 'output_text' ? { text: part.text, logprobs: [] } : { refusal: part.refusal }) });
        event(c, 'response.content_part.done', { item_id: item.id, output_index: entry.index, content_index: index, part });
      }
      if (item.type === 'function_call') event(c, 'response.function_call_arguments.done', { item_id: item.id, output_index: entry.index, arguments: item.arguments });
      if (item.type === 'custom_tool_call') event(c, 'response.custom_tool_call_input.done', { item_id: item.id, output_index: entry.index, input: item.input });
      if (item.type === 'reasoning') {
        event(c, 'response.reasoning_summary_text.done', { item_id: item.id, output_index: entry.index, summary_index: 0, text: item.summary[0].text });
        event(c, 'response.reasoning_summary_part.done', { item_id: item.id, output_index: entry.index, summary_index: 0, part: item.summary[0] });
      }
      item.status = 'completed'; event(c, 'response.output_item.done', { output_index: entry.index, item });
    }
    response.status = ['length', 'content_filter'].includes(finish) ? 'incomplete' : 'completed';
    response.incomplete_details = response.status === 'incomplete' ? { reason: finish === 'length' ? 'max_output_tokens' : 'content_filter' } : null;
    response.output = items.map((entry) => entry.item);
    terminal = true; event(c, response.status === 'incomplete' ? 'response.incomplete' : 'response.completed', { response });
  };
  return readable.pipeThrough(new TransformStream({
    transform(bytes, c) {
      if (terminal) return;
      try {
        size += bytes.byteLength;
        if (size > 8_388_608) throw new Error('Response too large');
        buffer += decoder.decode(bytes, { stream: true });
        let match;
        while ((match = /\r?\n\r?\n/.exec(buffer))) { const raw = buffer.slice(0, match.index); buffer = buffer.slice(match.index + match[0].length); record(c, raw); }
        if (buffer.length > 1_048_576) throw new Error('SSE record too large');
        if (sawDone) { complete(c); c.terminate(); }
      } catch { fail(c); c.terminate(); }
    },
    flush(c) { if (terminal) return; try { buffer += decoder.decode(); if (buffer.trim()) throw new Error('Unterminated Chat event'); complete(c); } catch { fail(c); } },
  }));
}

export async function bridgeChatResponseToResponses(res, request, model) {
  if (!res.ok) return res;
  const headers = new Headers(res.headers);
  for (const name of ['content-length', 'content-encoding', 'etag']) headers.delete(name);
  if (request.stream && /text\/event-stream/i.test(headers.get('content-type') || '')) {
    headers.set('content-type', 'text/event-stream; charset=utf-8'); headers.set('cache-control', 'no-cache');
    return new Response(streamChatToResponses(res.body, request, model), { status: res.status, headers });
  }
  try {
    const payload = JSON.parse(await readBoundedResponse(res, { limitBytes: 8_388_608, timeoutMs: 60000 }));
    const converted = chatCompletionToResponses(payload, request);
    if (!request.stream) { headers.set('content-type', 'application/json'); return new Response(JSON.stringify(converted), { status: res.status, headers }); }
    // Some compatible providers ignore stream:true. Reuse the same lifecycle.
    const choice = payload.choices[0];
    const data = { ...payload, choices: [{ ...choice, delta: { ...choice.message, ...(choice.message.tool_calls ? { tool_calls: choice.message.tool_calls.map((call, index) => ({ ...call, index })) } : {}) } }] };
    const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(data) + '\n\ndata: [DONE]\n\n')); c.close(); } });
    headers.set('content-type', 'text/event-stream; charset=utf-8');
    return new Response(streamChatToResponses(stream, request, model), { status: res.status, headers });
  } catch {
    return Response.json({ error: { message: '上游返回了无效或不完整的 Chat 响应。', type: 'upstream_error', code: 'invalid_upstream_response' } }, { status: 502 });
  }
}

// Guard the raw transport *before* Chat conversion and SSE prefetch. Charge
// idle time only while reading upstream, not while waiting on the consumer.
export function watchResponsesBody(res, signal, timeoutMs, release) {
  if (!res.ok || !res.body || !/text\/event-stream/i.test(res.headers.get('content-type') || '')) return res;
  const reader = res.body.getReader();
  const idleMs = Math.min(180000, Math.max(3000, Number(timeoutMs) || 60000));
  let timer, closed = false, output;
  function end(cancel, reason) {
    if (closed) return;
    closed = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
    const pending = cancel ? reader.cancel(reason).catch(() => {}) : undefined;
    reader.releaseLock(); release?.();
    return pending;
  }
  function stop(reason) { if (!closed) { output.error(reason); end(true, reason); } }
  function abort() { stop(new DOMException('Request cancelled', 'AbortError')); }
  const stream = new ReadableStream({
    start(c) { output = c; signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort(); },
    async pull(c) {
      timer = setTimeout(() => stop(Object.assign(new Error('Responses stream idle timeout'), { code: 'responses_stream_idle_timeout' })), idleMs);
      try {
        while (!closed) {
          const { done, value } = await reader.read();
          if (closed) return;
          if (done) { c.close(); end(false); return; }
          if (value.byteLength) { c.enqueue(value); return; }
        }
      } catch (err) { stop(err); }
      finally { clearTimeout(timer); }
    },
    cancel(reason) { return end(true, reason); },
  }, { highWaterMark: 0 });
  return new Response(stream, { status: res.status, statusText: res.statusText, headers: res.headers });
}

// Native streams keep every field/event, including encrypted reasoning. An EOF
// without a terminal event must never look like a successful Codex turn.
export function guardResponsesStream(readable, signal) {
  const reader = readable.getReader(), decoder = new TextDecoder(), encoder = new TextEncoder();
  let terminal = false, finalResponse = false, closed = false, sequence = -1, response = null;
  const limit = 8_388_608;
  let frame = new Uint8Array(4096), used = 0, lineStart = 0;
  function append(part) {
    if (used + part.length > limit) throw new Error('Oversized Responses event');
    if (used + part.length > frame.length) {
      const next = new Uint8Array(Math.min(limit, Math.max(frame.length * 2, used + part.length)));
      next.set(frame.subarray(0, used)); frame = next;
    }
    frame.set(part, used); used += part.length;
  }
  function forward(bytes, controller) {
    const raw = decoder.decode(bytes);
    const data = raw.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    if (data && data !== '[DONE]') {
      const event = JSON.parse(data);
      if (Number.isSafeInteger(event.sequence_number)) sequence = Math.max(sequence, event.sequence_number);
      if (event.response?.id) response = event.response;
      if (['response.completed', 'response.failed', 'response.incomplete'].includes(event.type)) finalResponse = true;
      if (finalResponse || event.type === 'error') terminal = true;
    }
    controller.enqueue(bytes);
  }
  function close(controller, error) {
    if (!terminal && !signal?.aborted) {
      const idle = error?.code === 'responses_stream_idle_timeout';
      const value = { type: 'response.failed', sequence_number: sequence + 1, response: { ...(response || responsesClientBase({}, '')), status: 'failed', error: { code: idle ? 'responses_stream_idle_timeout' : 'upstream_stream_interrupted', message: idle ? '上游 Responses 流读取超时。' : '上游 Responses 流中断或事件格式无效。' } } };
      controller.enqueue(encoder.encode('event: response.failed\ndata: ' + JSON.stringify(value) + '\n\n'));
    }
    closed = true; frame = null; controller.close(); reader.releaseLock();
  }
  return new ReadableStream({
    async pull(controller) {
      try {
        while (!closed) {
          const { done, value } = await reader.read();
          if (closed) return;
          if (done) { close(controller); return; } // Never release an unterminated record.
          let at = 0, lf, emitted = false;
          // Keep original bytes and scan each byte once, even with tiny network chunks.
          while ((lf = value.indexOf(10, at)) !== -1) {
            append(value.subarray(at, lf + 1)); at = lf + 1;
            const lineBytes = used - lineStart;
            if (lineBytes === 1 || (lineBytes === 2 && frame[lineStart] === 13)) {
              forward(frame.slice(0, used), controller); emitted = true; used = 0;
              if (finalResponse) { reader.cancel().catch(() => {}); close(controller); return; }
            }
            lineStart = used;
          }
          append(value.subarray(at));
          if (emitted) return;
        }
      } catch (err) {
        if (!closed) { reader.cancel().catch(() => {}); close(controller, err); }
      }
    },
    cancel(reason) { closed = true; frame = null; return reader.cancel(reason).finally(() => reader.releaseLock()); },
  });
}

export async function normalizeNativeResponsesResponse(res, request) {
  if (!res.ok || /text\/event-stream/i.test(res.headers.get('content-type') || '')) return res;
  try {
    const payload = JSON.parse(await readBoundedResponse(res, { limitBytes: 8_388_608, timeoutMs: 60000 }));
    if (payload.error || !Array.isArray(payload.output) || !['completed', 'incomplete'].includes(payload.status) || typeof payload.id !== 'string') throw new Error('Invalid native response');
    const headers = new Headers(res.headers);
    for (const key of ['content-length', 'content-encoding', 'etag']) headers.delete(key);
    if (!request.stream) { headers.set('content-type', 'application/json'); return new Response(JSON.stringify(payload), { status: res.status, headers }); }
    // A native provider may ignore stream:true; preserve every output field while
    // emitting the same item lifecycle a Responses client expects.
    headers.set('content-type', 'text/event-stream; charset=utf-8');
    const encoder = new TextEncoder(); let sequence = 0;
    const stream = new ReadableStream({ start(c) {
      const emit = (type, values) => c.enqueue(encoder.encode('event: ' + type + '\ndata: ' + JSON.stringify({ type, sequence_number: sequence++, ...values }) + '\n\n'));
      emit('response.created', { response: { ...payload, status: 'in_progress', output: [], usage: null } });
      emit('response.in_progress', { response: { ...payload, status: 'in_progress', output: [], usage: null } });
      for (const [index, item] of payload.output.entries()) {
        const initial = { ...item, status: 'in_progress' };
        if (item.type === 'message') initial.content = [];
        if (item.type === 'function_call') initial.arguments = '';
        if (item.type === 'custom_tool_call') initial.input = '';
        emit('response.output_item.added', { output_index: index, item: initial });
        for (const [contentIndex, part] of (item.content || []).entries()) {
          if (!['output_text', 'refusal'].includes(part.type)) continue;
          const field = part.type === 'output_text' ? 'text' : 'refusal', prefix = part.type === 'output_text' ? 'response.output_text' : 'response.refusal';
          const position = { item_id: item.id, output_index: index, content_index: contentIndex };
          emit('response.content_part.added', { ...position, part: { ...part, [field]: '' } });
          emit(prefix + '.delta', { ...position, delta: part[field], ...(field === 'text' ? { logprobs: [] } : {}) });
          emit(prefix + '.done', { ...position, [field]: part[field], ...(field === 'text' ? { logprobs: [] } : {}) });
          emit('response.content_part.done', { ...position, part });
        }
        if (item.type === 'function_call' || item.type === 'custom_tool_call') {
          const custom = item.type === 'custom_tool_call', field = custom ? 'input' : 'arguments', prefix = custom ? 'response.custom_tool_call_input' : 'response.function_call_arguments';
          emit(prefix + '.delta', { item_id: item.id, output_index: index, delta: item[field] });
          emit(prefix + '.done', { item_id: item.id, output_index: index, [field]: item[field] });
        }
        emit('response.output_item.done', { output_index: index, item });
      }
      emit(payload.status === 'incomplete' ? 'response.incomplete' : 'response.completed', { response: payload });
      c.close();
    } });
    return new Response(stream, { status: res.status, headers });
  } catch {
    return Response.json({ error: { message: '上游返回了无效或失败的 Responses 响应。', type: 'upstream_error', code: 'invalid_upstream_response' } }, { status: 502 });
  }
}
