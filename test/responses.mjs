// Responses-only 假服务；全局 fetch 被截获，不允许任何真实网络请求。
import assert from 'node:assert/strict';
import worker from '../dist/_worker.js';
import { chatToResponses, responsesToChat, normalizeProviderProtocol, streamResponsesToChat, bridgeResponsesResponse } from '../src/lib/responses-bridge.js';
import { consumeOpenAIStream } from '../src/agent/lib/sse.js';
import { buildFetchChat } from '../src/agent/lib/fetchchat.js';
import { invalidateCaches, saveConfig, DEFAULT_SETTINGS } from '../src/lib/config.js';
import { clearAllFailures } from '../src/lib/chain.js';
import { getClientProfileHeaders } from '../src/lib/client-profiles.js';

let pass = 0;
function check(name, condition) { assert.ok(condition, name); pass++; console.log('  ✓ ' + name); }
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', 'x-mock': 'responses' } });
const message = (text) => ({ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] });
const functionItem = (id = 'call_1', name = 'lookup', args = '{"q":"中文"}') => ({ type: 'function_call', id: 'fc_' + id, call_id: id, name, arguments: args, status: 'completed' });
const reasoningItem = () => ({ type: 'reasoning', id: 'r1',
  summary: [{ type: 'summary_text', text: '思考中' }],
  content: [{ type: 'reasoning_text', text: '草稿' }] });
const result = (output = [message('你好')], extra = {}) => ({ id: 'resp_local', object: 'response', created_at: 123, model: 'responses-model', status: 'completed', output,
  usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18, input_tokens_details: { cached_tokens: 3 }, output_tokens_details: { reasoning_tokens: 2 } }, ...extra });
const event = (type, data = {}) => ({ type, ...data });
function eventStream(events, { fragmented = false, crlf = false, multiline = false, perEvent = false } = {}) {
  const newline = crlf ? '\r\n' : '\n';
  const records = events.map((e) => 'event: ' + e.type + newline + 'data: ' + (multiline ? JSON.stringify(e, null, 2).split('\n').join(newline + 'data: ') : JSON.stringify(e)) + newline + newline);
  const bytes = new TextEncoder().encode(records.join(''));
  return new ReadableStream({ start(c) {
    if (perEvent) for (const record of records) c.enqueue(new TextEncoder().encode(record));
    else if (!fragmented) c.enqueue(bytes);
    else for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7));
    c.close();
  } });
}
const completedEvents = () => {
  const output = [message('你好'), functionItem(), functionItem('call_2', 'second', '{}')];
  return [event('response.created', { response: result([], { status: 'in_progress', usage: null }) }),
    event('response.output_text.delta', { output_index: 0, content_index: 0, delta: '你' }),
    event('response.output_text.delta', { output_index: 0, content_index: 0, delta: '好' }),
    event('response.output_text.done', { output_index: 0, content_index: 0, text: '你好' }),
    event('response.output_item.done', { output_index: 0, item: output[0] }),
    event('response.output_item.added', { output_index: 1, item: { ...output[1], arguments: '', status: 'in_progress' } }),
    event('response.function_call_arguments.delta', { output_index: 1, item_id: 'fc_call_1', delta: '{"q":' }),
    event('response.function_call_arguments.delta', { output_index: 1, item_id: 'fc_call_1', delta: '"中文"}' }),
    event('response.function_call_arguments.done', { output_index: 1, arguments: '{"q":"中文"}' }),
    event('response.output_item.done', { output_index: 1, item: output[1] }),
    event('response.output_item.added', { output_index: 2, item: { ...output[2], arguments: '' } }),
    event('response.function_call_arguments.delta', { output_index: 2, delta: '{}' }),
    event('response.output_item.done', { output_index: 2, item: output[2] }),
    event('response.completed', { response: result(output) })];
};
class MemKV {
  m = new Map(); writes = 0;
  async get(k, o) { const v = this.m.get(k); return v === undefined ? null : o?.type === 'json' ? JSON.parse(v) : v; }
  async put(k, v) { this.writes++; this.m.set(k, String(v)); }
  async delete(k) { this.m.delete(k); }
}
const env = { KV: new MemKV(), admin_password: 'batch7-local-only', SILENCE_ERRORS: '1', url: 'off' };
let cookie = '', key = '';
const requests = [];
let mock = (request) => {
  if (request.url.endsWith('/models')) return json({ data: [{ id: 'responses-model' }] });
  if (!request.url.endsWith('/responses')) return json({ error: { message: '只支持 /responses', type: 'invalid_request_error' } }, 400);
  assert.ok(request.body.input && !request.body.messages && !request.body.max_tokens);
  for (const item of request.body.input) {
    if (item.type !== 'message' || item.role !== 'assistant') continue;
    for (const part of item.content || []) {
      if (!['output_text', 'refusal'].includes(part.type)) {
        return json({ error: { message: "Invalid value: '" + part.type + "'. Supported values are: 'output_text' and 'refusal'.", type: 'invalid_request_error' } }, 400);
      }
    }
  }
  if (request.body.max_output_tokens != null && request.body.max_output_tokens < 16) {
    return json({ error: { message: "Invalid 'max_output_tokens': integer below minimum value. Expected a value >= 16, but got " + request.body.max_output_tokens + ' instead.', type: 'invalid_request_error' } }, 400);
  }
  for (const [key, max] of [['temperature', 2], ['top_p', 1]]) {
    if (request.body[key] != null && (request.body[key] < 0 || request.body[key] > max)) {
      return json({ error: { message: key + ' out of range [0, ' + max + ']', type: 'invalid_request_error' } }, 400);
    }
  }
  return request.body.stream ? new Response(eventStream(completedEvents()), { headers: { 'content-type': 'text/event-stream' } }) : json(result([message('你好'), functionItem()]));
};
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = String(typeof input === 'string' || input instanceof URL ? input : input.url);
  assert.ok(url.startsWith('https://responses-only.test/') || url.startsWith('https://chat-only.test/'), '禁止访问真实网络：' + url);
  const request = { url, method: init.method, body: init.body ? JSON.parse(init.body) : null, headers: new Headers(init.headers) };
  requests.push(request); return mock(request);
};
async function call(path, body) {
  const headers = { cookie, authorization: 'Bearer ' + key, 'content-type': 'application/json' };
  return worker.fetch(new Request('https://batch7-gateway.test' + path, { method: body === undefined ? 'GET' : 'POST', headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env, { waitUntil() {} });
}
const admin = async (action, body) => (await call('/admin/api/' + action, body)).json();
const state = async () => (await admin('state')).config;
const chat = { model: 'public-alias', messages: [{ role: 'user', content: 'ping' }] };
const history = { ...chat, messages: [
  { role: 'user', content: 'first question' },
  { role: 'assistant', content: 'first answer' },
  { role: 'user', content: [{ type: 'text', text: 'follow up' }] },
] };
const toolHistory = { ...chat, messages: [
  { role: 'user', content: 'lookup then summarize' },
  { role: 'assistant', content: null, tool_calls: [{ id: 'call_history', type: 'function', function: { name: 'lookup', arguments: '{"q":"history"}' } }] },
  { role: 'tool', tool_call_id: 'call_history', content: 'history found' },
  { role: 'assistant', content: [{ type: 'text', text: 'summary' }] },
  { role: 'user', content: 'continue' },
], tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { q: { type: 'string' } } } } }] };

try {
  console.log('\n[Responses: strict assistant history validation]');
  const invalidHistory = { url: 'https://responses-only.test/v1/responses', body: { input: [{ type: 'message', role: 'assistant', content: [{ type: 'input_text', text: 'old answer' }] }] } };
  const rejected = await mock(invalidHistory); const rejectedBody = await rejected.json();
  check('模拟上游拒绝 assistant input_text，保留真实 400 错误形状', rejected.status === 400 && rejectedBody.error.type === 'invalid_request_error' && rejectedBody.error.message.includes("Invalid value: 'input_text'. Supported values are: 'output_text' and 'refusal'."));
  const replay = await mock({ ...invalidHistory, body: chatToResponses(history) });
  const replayBody = await replay.json();
  check('多轮桥接历史通过严格模拟上游：' + JSON.stringify(replayBody.error || {}), replay.status === 200 && replayBody.output[0].content[0].text === '你好');

  console.log('\n[Responses: pure request translation]');
  for (const invalid of [undefined, null, '', 'chat', 'Responses', 'bogus', '__proto__', {}, [], ['responses'], 1]) check('协议回落 chat：' + JSON.stringify(invalid), normalizeProviderProtocol(invalid) === 'chat');
  check('responses 白名单', normalizeProviderProtocol('responses') === 'responses');
  const body = { model: 'upstream', messages: [
    { role: 'system', content: 'first' }, { role: 'system', content: [{ type: 'text', text: 'second' }] },
    { role: 'user', content: [{ type: 'text', text: 'see' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA', detail: 'high' } }] },
    { role: 'assistant', content: 'checking', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }] },
    { role: 'tool', tool_call_id: 'call_1', content: 'found' },
    { role: 'developer', content: 'native developer' },
    { role: 'tool', tool_call_id: 'call_2', content: [{ type: 'text', text: 'photo' }, { type: 'image_url', image_url: { url: 'https://image.test/x' } }] },
  ], tools: [{ type: 'function', function: { name: 'lookup', description: 'desc', parameters: { type: 'object', properties: {} } } }],
  tool_choice: { type: 'function', function: { name: 'lookup' } }, max_tokens: 20, max_completion_tokens: 30, stream: true, temperature: 0, top_p: 0.5, parallel_tool_calls: false };
  const before = JSON.stringify(body); const translated = chatToResponses(body);
  check('翻译不改输入对象', JSON.stringify(body) === before);
  check('model 原样与 instructions 按顺序合并', translated.model === 'upstream' && translated.instructions === 'first\n\nsecond');
  check('图片映射 input_image 保留 data URI/detail', translated.input[0].content[1].type === 'input_image' && translated.input[0].content[1].image_url === 'data:image/png;base64,AAAA' && translated.input[0].content[1].detail === 'high');
  check('assistant 历史文本为 output_text', translated.input[1].role === 'assistant' && translated.input[1].content[0].type === 'output_text');
  check('function_call / output 配对保留 call_id', translated.input[2].type === 'function_call' && translated.input[2].call_id === 'call_1' && translated.input[2].arguments === '{"q":"x"}' && translated.input[3].type === 'function_call_output' && translated.input[3].output === 'found');
  check('developer 保留合法原生角色', translated.input[4].role === 'developer');
  check('工具输出图片不丢失', translated.input[5].output[1].type === 'input_image');
  check('tools 扁平化，schema/description 不变，非 strict 默认保留', translated.tools[0].name === 'lookup' && translated.tools[0].description === 'desc' && translated.tools[0].parameters.type === 'object' && translated.tools[0].strict === false && !translated.tools[0].function);
  check('tool_choice 指定函数扁平化', translated.tool_choice.type === 'function' && translated.tool_choice.name === 'lookup' && !translated.tool_choice.function);
  check('token 上限新字段优先，采样/stream/parallel 映射', translated.max_output_tokens === 30 && translated.temperature === 0 && translated.top_p === 0.5 && translated.stream && translated.parallel_tool_calls === false);
  check('默认不在上游持久存储，显式 store 可选', translated.store === false && chatToResponses({ ...body, store: true }).store === true);
  for (const choice of ['auto', 'none', 'required']) check('tool_choice ' + choice, chatToResponses({ ...body, tool_choice: choice }).tool_choice === choice);
  const discarded = ['logprobs', 'top_logprobs', 'n', 'presence_penalty', 'frequency_penalty', 'stop', 'seed', 'logit_bias', 'response_format', 'stream_options', 'user', 'metadata', 'service_tier', 'reasoning_effort', 'modalities', 'audio', 'prediction', 'functions', 'function_call', 'previous_response_id', 'conversation', 'include', 'background', 'truncation', 'prompt_cache_key', 'prompt_cache_retention', 'verbosity'];
  const dropped = chatToResponses({ ...body, ...Object.fromEntries(discarded.map((p) => [p, 'not supported'])) });
  for (const param of discarded) check('不支持的参数丢弃：' + param, !Object.hasOwn(dropped, param));
  check('内置工具不透传', chatToResponses({ ...body, tools: [{ type: 'web_search_preview' }] }).tools.length === 0);
  check('max_tokens 单独映射并钳制下限，stream false 保留', chatToResponses({ model: 'm', messages: [], max_tokens: 9, stream: false }).max_output_tokens === 16 && chatToResponses({ messages: [], stream: false }).stream === false);
  for (const max of [0, 1, 15, 16, 100]) {
    check('max_tokens 下限/边界/正常值：' + max, chatToResponses({ ...chat, max_tokens: max }).max_output_tokens === Math.max(16, max));
  }
  check('max_completion_tokens 小值仍优先并钳制，不回退 max_tokens', chatToResponses({ ...chat, max_tokens: 100, max_completion_tokens: 1 }).max_output_tokens === 16);
  check('max_completion_tokens 正常值保留', chatToResponses({ ...chat, max_completion_tokens: 100 }).max_output_tokens === 100);
  check('未传 token 上限时不生成 max_output_tokens 字段', !Object.hasOwn(chatToResponses(chat), 'max_output_tokens'));
  check('null token 上限不生成字段，null 新字段回退 max_tokens', !Object.hasOwn(chatToResponses({ ...chat, max_tokens: null, max_completion_tokens: null }), 'max_output_tokens') && chatToResponses({ ...chat, max_completion_tokens: null, max_tokens: 1 }).max_output_tokens === 16);
  for (const [key, max] of [['temperature', 2], ['top_p', 1]]) {
    for (const value of [-1, 0, 0.5, max, max + 1]) {
      check(key + ' 范围/边界/正常值：' + value, chatToResponses({ ...chat, [key]: value })[key] === Math.min(max, Math.max(0, value)));
    }
    check(key + ' 未传/null 时不生成字段', !Object.hasOwn(chatToResponses(chat), key) && !Object.hasOwn(chatToResponses({ ...chat, [key]: null }), key));
  }
  check('显式 strict true 保留', chatToResponses({ ...body, tools: [{ type: 'function', function: { name: 'f', parameters: {}, strict: true } }] }).tools[0].strict === true);
  check('纯工具 assistant null 不生成空 message', chatToResponses({ messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'c', type: 'function', function: { name: 'f', arguments: '{}' } }] }] }).input[0].type === 'function_call');
  const mappedHistory = chatToResponses(history);
  check('user→assistant→user 角色与文本不变，仅 assistant 用 output_text', JSON.stringify(mappedHistory.input) === JSON.stringify([
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'first question' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'first answer' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'follow up' }] },
  ]));
  check('输入侧 developer 文本仍为 input_text，system 仍合并 instructions', translated.input[4].content[0].type === 'input_text' && translated.instructions === 'first\n\nsecond');
  const assistantParts = { messages: [{ role: 'assistant', content: [
    { type: 'text', text: 'answer' }, { type: 'output_text', text: 'native answer', annotations: [] },
    { type: 'refusal', refusal: 'not allowed' },
    { type: 'image_url', image_url: { url: 'https://image.test/assistant.png' } },
    { type: 'input_image', image_url: 'https://image.test/native.png' },
    { type: 'input_audio', input_audio: { data: 'AAAA', format: 'wav' } }, null,
  ] }] };
  const assistantBefore = JSON.stringify(assistantParts); const mappedParts = chatToResponses(assistantParts);
  check('assistant 文本数组/native output_text/refusal 保留，非法图片/音频丢弃', JSON.stringify(mappedParts.input[0].content) === JSON.stringify([
    { type: 'output_text', text: 'answer' }, { type: 'output_text', text: 'native answer' }, { type: 'refusal', refusal: 'not allowed' },
  ]));
  check('assistant 原生 input_text 文本降级为合法 output_text', chatToResponses({ messages: [{ role: 'assistant', content: [{ type: 'input_text', text: 'old serialized answer' }] }] }).input[0].content[0].type === 'output_text' && chatToResponses({ messages: [{ role: 'assistant', content: [{ type: 'input_text', text: 'old serialized answer' }] }] }).input[0].content[0].text === 'old serialized answer');
  check('assistant 部件翻译不改原数组', JSON.stringify(assistantParts) === assistantBefore);
  check('仅非法 assistant 图片不生成空 message，也不影响工具调用', chatToResponses({ messages: [{ ...toolHistory.messages[1], content: [{ type: 'image_url', image_url: { url: 'https://image.test/x' } }] }] }).input.length === 1 && chatToResponses({ messages: [{ ...toolHistory.messages[1], content: [{ type: 'image_url', image_url: { url: 'https://image.test/x' } }] }] }).input[0].type === 'function_call');
  check('Chat message.refusal 可回放成 refusal 部件', JSON.stringify(chatToResponses({ messages: [{ role: 'assistant', content: null, refusal: 'no' }] }).input[0].content) === JSON.stringify([{ type: 'refusal', refusal: 'no' }]));
  check('refusal 部件与同名 message.refusal 同时存在不重复', chatToResponses({ messages: [{ role: 'assistant', content: [{ type: 'refusal', refusal: 'no' }], refusal: 'no' }] }).input[0].content.length === 1);
  const mappedTools = chatToResponses(toolHistory).input;
  check('工具历史 function_call/output 次序、参数和 call_id 不变', mappedTools[1].type === 'function_call' && mappedTools[1].call_id === 'call_history' && mappedTools[1].arguments === '{"q":"history"}' && mappedTools[2].type === 'function_call_output' && mappedTools[2].call_id === 'call_history' && mappedTools[2].output === 'history found');
  check('工具结果后的 assistant 文本数组用 output_text，后续 user 用 input_text', mappedTools[3].content[0].type === 'output_text' && mappedTools[3].content[0].text === 'summary' && mappedTools[4].content[0].type === 'input_text');
  const acceptedRefusal = await mock({ ...invalidHistory, body: mappedParts });
  check('严格模拟上游接受 output_text/refusal 组合历史', acceptedRefusal.status === 200);
  const rejectedImage = await mock({ ...invalidHistory, body: { input: [{ type: 'message', role: 'assistant', content: [{ type: 'input_image', image_url: 'https://image.test/x' }] }] } });
  check('严格模拟上游也拒绝非法 assistant input_image', rejectedImage.status === 400 && (await rejectedImage.json()).error.type === 'invalid_request_error');

  console.log('\n[Responses: pure non-stream and stream translation]');
  const converted = responsesToChat(result([message('你'), message('好'), functionItem()]));
  check('JSON object/id/model/created', converted.object === 'chat.completion' && converted.id === 'resp_local' && converted.model === 'responses-model' && converted.created === 123);
  check('多 message output_text 拼接', converted.choices[0].message.content === '你好');
  check('工具参数/id/name', converted.choices[0].message.tool_calls[0].id === 'call_1' && converted.choices[0].message.tool_calls[0].function.name === 'lookup' && converted.choices[0].message.tool_calls[0].function.arguments === '{"q":"中文"}');
  check('正常 stop 与工具 finish_reason', responsesToChat(result()).choices[0].finish_reason === 'stop' && converted.choices[0].finish_reason === 'tool_calls');
  check('max_output_tokens incomplete 映射 length 优先工具', responsesToChat(result([functionItem()], { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } })).choices[0].finish_reason === 'length');
  check('content_filter 映射', responsesToChat(result([], { status: 'incomplete', incomplete_details: { reason: 'content_filter' } })).choices[0].finish_reason === 'content_filter');
  check('usage 基本值与缓存/推理明细', converted.usage.prompt_tokens === 11 && converted.usage.completion_tokens === 7 && converted.usage.total_tokens === 18 && converted.usage.prompt_tokens_details.cached_tokens === 3 && converted.usage.completion_tokens_details.reasoning_tokens === 2);
  check('usage total 缺省求和', responsesToChat(result([], { usage: { input_tokens: 2, output_tokens: 3 } })).usage.total_tokens === 5);
  check('模型/id 缺失合理填充', responsesToChat({ output: [] }, 'fallback').model === 'fallback' && responsesToChat({ output: [] }).id === 'chatcmpl-responses');
  check('failed/error 保留错误不是成功 completion', responsesToChat(result([], { status: 'failed', error: { message: 'broken', code: 'bad' } })).error.code === 'bad');
  const refusal = responsesToChat(result([{ ...message(''), content: [{ type: 'refusal', refusal: 'no' }] }]));
  check('拒绝信息保留 refusal', refusal.choices[0].message.refusal === 'no');
  const reasoningJson = responsesToChat(result([reasoningItem(), message('答案')]));
  check('非流式 reasoning 输出项映射 message.reasoning_content',
    reasoningJson.choices[0].message.reasoning_content === '思考中草稿' && reasoningJson.choices[0].message.content === '答案');
  const plainJson = responsesToChat(result([message('答案')]));
  check('无思考输出时不带 reasoning_content 字段', !('reasoning_content' in plainJson.choices[0].message));
  for (const options of [{}, { fragmented: true }, { fragmented: true, crlf: true, multiline: true }]) {
    const raw = await new Response(streamResponsesToChat(eventStream(completedEvents(), options))).text();
    const chunks = raw.split('\n').filter((s) => s.startsWith('data: {')).map((s) => JSON.parse(s.slice(6)));
    const parsed = await consumeOpenAIStream(new Response(raw).body);
    check('分片流正文无 done 重复：' + JSON.stringify(options), parsed.content === '你好');
    check('分片流工具完整/id/name 不重复', parsed.toolCalls.length === 2 && parsed.toolCalls[0].id === 'call_1' && parsed.toolCalls[0].function.name === 'lookup' && parsed.toolCalls[0].function.arguments === '{"q":"中文"}' && parsed.toolCalls[1].function.arguments === '{}');
    check('流式结束块 finish_reason + usage + DONE', parsed.finishReason === 'tool_calls' && parsed.usage.prompt === 11 && parsed.usage.cached === 3 && raw.endsWith('data: [DONE]\n\n'));
    check('每块 chat.completion.chunk 元数据', chunks.every((c) => c.object === 'chat.completion.chunk' && c.id === 'resp_local' && c.model === 'responses-model') && chunks[0].choices[0].delta.role === 'assistant');
    check('增量 chunk 保留参数分片', chunks.some((c) => c.choices[0].delta.tool_calls?.[0].function.arguments === '{"q":'));
  }
  const doneOnly = [event('response.output_item.done', { output_index: 0, item: functionItem() }), event('response.completed', { response: result([functionItem()]) })];
  const fallback = await consumeOpenAIStream(streamResponsesToChat(eventStream(doneOnly)));
  check('done-only 工具恢复完整参数', fallback.toolCalls[0].function.arguments === '{"q":"中文"}');
  const reasoningEvents = [
    event('response.created', { response: result([], { status: 'in_progress', usage: null }) }),
    event('response.output_item.added', { output_index: 0, item: { type: 'reasoning', id: 'r1' } }),
    event('response.reasoning_summary_text.delta', { output_index: 0, summary_index: 0, delta: '思考' }),
    event('response.reasoning_summary_text.delta', { output_index: 0, summary_index: 0, delta: '中' }),
    event('response.reasoning_text.delta', { output_index: 0, content_index: 0, delta: '草稿' }),
    event('response.reasoning_text.done', { output_index: 0, content_index: 0, text: '草稿文本' }),
    event('response.output_text.delta', { output_index: 1, delta: '答案' }),
    event('response.completed', { response: result([reasoningItem(), message('答案')]) }),
  ];
  const reasonParsed = await consumeOpenAIStream(streamResponsesToChat(eventStream(reasoningEvents)));
  check('reasoning 增量/done 映射 reasoning_content 且正文不受影响',
    reasonParsed.reasoning === '思考中草稿文本' && reasonParsed.content === '答案' && reasonParsed.finishReason === 'stop');
  const lateMetadata = [event('response.function_call_arguments.delta', { output_index: 0, delta: '{"q":"中文"}' }), ...doneOnly];
  check('tool metadata 延迟时缓冲参数不丢/不重复', (await consumeOpenAIStream(streamResponsesToChat(eventStream(lateMetadata)))).toolCalls[0].function.arguments === '{"q":"中文"}');
  const incomplete = await consumeOpenAIStream(streamResponsesToChat(eventStream([event('response.incomplete', { response: result([message('short')], { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }) })])));
  check('流式 incomplete 恢复正文并收尾 length', incomplete.content === 'short' && incomplete.finishReason === 'length');
  for (const errorEvent of [event('error', { message: 'quota', code: 'no_quota' }), event('response.failed', { response: result([], { status: 'failed', error: { message: 'quota' } }) })]) {
    const raw = await new Response(streamResponsesToChat(eventStream([event('response.output_text.delta', { delta: 'partial' }), errorEvent]))).text();
    check('流中 error 不静默吞掉/不发成功 DONE：' + errorEvent.type, raw.includes('quota') && !raw.includes('[DONE]') && (await consumeOpenAIStream(new Response(raw).body)).error.includes('quota'));
  }
  const prematureComplete = await new Response(streamResponsesToChat(eventStream([event('response.output_text.delta', { delta: 'partial' }), event('error', { message: 'quota' }), event('response.completed', { response: result() })]))).text();
  check('error 后 completed 不洗掉错误/伪造 DONE', prematureComplete.includes('quota') && !prematureComplete.includes('[DONE]'));
  const missingTool = await new Response(streamResponsesToChat(eventStream([event('response.function_call_arguments.delta', { output_index: 0, delta: '{}' }), event('response.completed', { response: result([]) })]))).text();
  check('工具缺元数据明确报错，不能假装成功', missingTool.includes('缺少 name/call_id') && !missingTool.includes('[DONE]'));
  const eof = await new Response(streamResponsesToChat(eventStream([event('response.output_text.delta', { delta: 'partial' })]))).text();
  check('缺少 terminal 事件不是成功', eof.includes('未收到完成事件') && !eof.includes('[DONE]'));
  const errorRes = json({ error: { message: 'original' } }, 400);
  check('非 2xx 桥接返回同一个 Response', bridgeResponsesResponse(errorRes) === errorRes && await errorRes.text() === '{"error":{"message":"original"}}');

  let invalidJson = false;
  try { responsesToChat({ choices: [] }); } catch { invalidJson = true; }
  check('错误协议 JSON 不假装成功', invalidJson);
  const canceledSource = { value: false };
  const canceledStream = streamResponsesToChat(new ReadableStream({ cancel() { canceledSource.value = true; } }));
  await canceledStream.cancel(); await new Promise((r) => setImmediate(r));
  check('取消下游会取消 Responses 上游', canceledSource.value);
  const malformed = await new Response(streamResponsesToChat(new Response('event: error\ndata: {broken}\n\n').body)).text();
  check('无效 SSE JSON 明确报错', malformed.includes('无效 SSE JSON') && !malformed.includes('[DONE]'));
  await assert.rejects(new Response(bridgeResponsesResponse(json(result()), { maxResponseBytes: 8 }).body).text(), /大小限制/);
  check('视觉原始 Responses JSON 大小限制不被转换绕过', true);
  console.log('\n[Responses: generated worker and admin config/probes]');
  let res = await call('/admin/api/login', { password: env.admin_password }); cookie = res.headers.get('set-cookie').split(';')[0];
  const provider = (await admin('providers/save', { provider: { name: 'Responses Only', type: 'custom', baseUrl: 'https://responses-only.test/v1///', apiKey: 'local-fake-key', protocol: 'responses' } })).provider;
  check('提供商 protocol 保存/state/KV 正确', provider.protocol === 'responses' && (await state()).providers[0].protocol === 'responses' && JSON.parse(env.KV.m.get('gw:config')).providers[0].protocol === 'responses');
  await admin('models/add', { providerId: provider.id, models: [{ id: 'responses-model' }, { id: 'text-embedding-local', kind: 'embedding' }, { id: 'vision-local', kind: 'chat', caps: { vision: true } }] });
  let config = await state(); const model = config.models[0];
  await admin('models/save', { model: { ...model, alias: 'public-alias' } });
  await admin('settings/save', { settings: { ...config.settings, cooldownSeconds: 0 } });
  key = (await admin('keys/create', { name: 'batch7 fake caller' })).key;
  res = await call('/v1/chat/completions', { ...body, model: 'public-alias', stream: false });
  let payload = await res.json(); let req = requests.at(-1);
  check('真实转发 POST /responses，不含 chat body', res.status === 200 && req.url === 'https://responses-only.test/v1/responses' && req.method === 'POST' && !req.body.messages);
  check('请求映射 instructions/input/tools/max_output_tokens', req.body.instructions === 'first\n\nsecond\n\nnative developer' && req.body.input[0].content[1].type === 'input_image' && req.body.tools[0].name === 'lookup' && req.body.max_output_tokens === 30);
  check('非流式 chat.completion 及别名回写', payload.object === 'chat.completion' && payload.model === 'public-alias' && payload.choices[0].message.content === '你好' && payload.choices[0].message.tool_calls[0].id === 'call_1' && payload.usage.total_tokens === 18 && payload.choices[0].finish_reason === 'tool_calls');
  check('自定义头/CORS/网关元数据保留', res.headers.get('x-mock') === 'responses' && res.headers.get('X-Gateway-Provider') === 'Responses Only' && res.headers.has('access-control-allow-origin'));
  const usageRow = (await admin('state')).usage.keys[0];
  check('非流式用量用映射真值', usageRow.prompt === 11 && usageRow.completion === 7);
  console.log('\n[Responses: generated worker multi-turn history]');
  for (const [label, replayBody] of [['普通历史', history], ['工具历史', toolHistory]]) {
    for (const stream of [false, true]) {
      const requestStart = requests.length;
      res = await call('/v1/chat/completions', { ...replayBody, stream }); req = requests.at(-1);
      const answer = stream ? await consumeOpenAIStream(res.body) : (await res.json()).choices?.[0].message;
      check(label + ' stream=' + stream + ' 通过严格上游并收到正常正文/工具回复', res.status === 200 && requests.length === requestStart + 1 && req.url.endsWith('/responses') && (stream ? answer.content === '你好' && answer.toolCalls[0].id === 'call_1' && answer.finishReason === 'tool_calls' : answer?.content === '你好' && answer.tool_calls[0].id === 'call_1'));
      const replayMessages = req.body.input.filter((i) => i.type === 'message');
      check(label + ' stream=' + stream + ' assistant 仅 output_text/refusal，user 仍 input_text', replayMessages.some((i) => i.role === 'assistant') && replayMessages.every((i) => i.content.every((p) => i.role === 'assistant' ? ['output_text', 'refusal'].includes(p.type) : p.type === 'input_text')));
      if (label === '工具历史') {
        check('工具历史 stream=' + stream + ' function_call/output 原样配对回放', JSON.stringify(req.body.input) === JSON.stringify(mappedTools) && req.body.tools[0].name === 'lookup');
      }
    }
  }
  for (const [label, replayBody] of [['拒绝部件', assistantParts], ['Chat refusal 字段', { messages: [{ role: 'assistant', content: null, refusal: 'no' }, { role: 'user', content: 'try again' }] }]]) {
    res = await call('/v1/chat/completions', { ...replayBody, model: 'public-alias' }); payload = await res.json(); req = requests.at(-1);
    check(label + ' 经 worker 保留 refusal 并通过严格上游', res.status === 200 && payload.choices[0].message.content === '你好' && req.body.input[0].content.some((p) => p.type === 'refusal') && req.body.input[0].content.every((p) => ['output_text', 'refusal'].includes(p.type)));
  }
  for (const [label, params, expected] of [
    ['max_tokens=1', { max_tokens: 1 }, 16],
    ['max_tokens=100', { max_tokens: 100 }, 100],
    ['max_completion_tokens=1 优先', { max_tokens: 100, max_completion_tokens: 1 }, 16],
    ['未传 token 上限', {}, undefined],
  ]) {
    res = await call('/v1/chat/completions', { ...chat, ...params }); await res.text(); req = requests.at(-1);
    check('模拟上游收到正确 token 上限：' + label, res.status === 200 && req.url.endsWith('/responses') && (expected === undefined ? !Object.hasOwn(req.body, 'max_output_tokens') : req.body.max_output_tokens === expected));
  }
  for (const [params, expected] of [
    [{ temperature: -1, top_p: 2 }, { temperature: 0, top_p: 1 }],
    [{ temperature: 3, top_p: -1 }, { temperature: 2, top_p: 0 }],
    [{ temperature: 0.7, top_p: 0.9 }, { temperature: 0.7, top_p: 0.9 }],
  ]) {
    res = await call('/v1/chat/completions', { ...chat, ...params }); await res.text(); req = requests.at(-1);
    check('模拟上游收到合法采样参数：' + JSON.stringify(params), res.status === 200 && req.body.temperature === expected.temperature && req.body.top_p === expected.top_p);
  }
  res = await call('/v1/chat/completions', { ...chat, stream: true });
  let raw = await res.text(); const parsed = await consumeOpenAIStream(new Response(raw).body);
  check('路由流式正文/tool 参数/usage/DONE', parsed.content === '你好' && parsed.toolCalls[0].function.arguments === '{"q":"中文"}' && parsed.finishReason === 'tool_calls' && parsed.usage.prompt === 11 && raw.endsWith('data: [DONE]\n\n'));
  check('流式别名回写，Content-Type SSE', !raw.includes('responses-model') && raw.includes('public-alias') && res.headers.get('content-type').includes('text/event-stream'));
  await admin('settings/save', { settings: { ...config.settings, cooldownSeconds: 0, rewriteModelName: false } });
  res = await call('/v1/chat/completions', chat); payload = await res.json();
  check('禁用别名回写仍翻译 chat.completion', payload.object === 'chat.completion' && payload.model === 'responses-model');
  await admin('settings/save', { settings: { ...config.settings, cooldownSeconds: 0 } });
  await admin('models/save', { model: { ...model, alias: 'public-alias', dropParams: ['temperature'], paramOverrides: { max_tokens: 44 } } });
  res = await call('/v1/chat/completions', { ...chat, temperature: 0.9, max_tokens: 2 }); await res.text();
  check('原模型 drop/override 先执行再桥接，不改覆盖语义', requests.at(-1).body.max_output_tokens === 44 && !Object.hasOwn(requests.at(-1).body, 'temperature'));
  await admin('models/save', { model: { ...model, alias: 'public-alias', dropParams: [], paramOverrides: {} } });
  for (const action of ['models/test', 'providers/test']) {
    const probe = await admin(action, { id: action === 'models/test' ? model.id : provider.id });
    req = requests.at(-1);
    check(action + ' 请求 Responses 并翻译判定（探针下限 16）', probe.ok && req.url.endsWith('/responses') && req.body.max_output_tokens === 16 && req.body.input[0].content[0].text === 'ping');
  }
  const savedMock = mock;
  mock = () => json(result([], { status: 'failed', error: { message: 'probe failed' } }));
  check('管理端 200 failed 不误判成功', !(await admin('models/test', { id: model.id })).ok);
  mock = () => json({ choices: [] });
  check('管理端错误协议/缺 output JSON 判失败', !(await admin('models/test', { id: model.id })).ok);
  mock = savedMock;
  check('discovery 仍 /models', (await admin('providers/discover', { id: provider.id })).ok && requests.at(-1).url.endsWith('/models'));
  const draft = await admin('providers/test', { provider: { name: 'draft', baseUrl: provider.baseUrl, apiKey: 'fake-draft-key', protocol: 'responses' }, model: 'draft-model' });
  check('提供商草稿支持 responses', draft.ok && requests.at(-1).body.model === 'draft-model');
  const draftDiscoverStart = requests.length;
  check('草稿没有指定模型时先 /models 再 /responses', (await admin('providers/test', { provider: { baseUrl: provider.baseUrl, apiKey: 'fake-draft', protocol: 'responses' } })).ok && requests.slice(draftDiscoverStart).map((r) => r.url.split('/').at(-1)).join(',') === 'models,responses');
  const withId = await admin('providers/test', { id: provider.id, provider: { protocol: 'responses' } });
  check('带 ID 无新 key 的探测仍继承协议', withId.ok && requests.at(-1).url.endsWith('/responses'));

  console.log('\n[Responses: profiles and ancillary routes]');
  for (const profile of ['off', 'claude-code', 'codex', 'opencode', 'gemini-cli']) {
    await admin('settings/save', { settings: { ...config.settings, cooldownSeconds: 0, upstreamClientProfile: profile } });
    for (const path of ['/v1/chat/completions', '/v1/messages']) {
      res = await call(path, path.endsWith('/messages') ? { model: 'public-alias', max_tokens: 30, system: 'sys', messages: [{ role: 'user', content: 'ping' }] } : chat);
      await res.text(); const headers = requests.at(-1).headers;
      check(profile + ' ' + path + ' 桥接沿用指纹头', requests.at(-1).url.endsWith('/responses') && Object.entries(getClientProfileHeaders(profile, { model: 'responses-model' })).every(([k, v]) => headers.get(k) === v) && !headers.has('anthropic-beta') && headers.get('authorization') === 'Bearer local-fake-key');
    }
    const probe = await admin('models/test', { id: model.id });
    check(profile + ' 管理端 Responses 探测指纹', probe.ok && Object.entries(getClientProfileHeaders(profile, { model: 'responses-model' })).every(([k, v]) => requests.at(-1).headers.get(k) === v));
  }
  await admin('providers/save', { provider: { ...provider, protocol: 'responses', extraHeaders: { 'USER-Agent': 'manual', 'X-App': 'manual', Authorization: 'Bearer manual' } } });
  await admin('settings/save', { settings: { ...config.settings, cooldownSeconds: 0, upstreamClientProfile: 'claude-code' } });
  res = await call('/v1/chat/completions', chat); await res.text(); req = requests.at(-1);
  check('Responses extraHeaders 覆盖鉴权/指纹不拼接', req.headers.get('user-agent') === 'manual' && req.headers.get('x-app') === 'manual' && req.headers.get('authorization') === 'Bearer manual');
  await admin('providers/save', { provider: { ...provider, protocol: 'responses', extraHeaders: {} } });
  mock = (r) => r.url.endsWith('/embeddings') ? json({ object: 'list', model: r.body.model, data: [{ embedding: [0.1] }] }) : savedMock(r);
  res = await call('/v1/embeddings', { model: config.models[1].alias, input: 'ping' }); await res.text();
  check('embeddings 不桥接', res.status === 200 && requests.at(-1).url.endsWith('/embeddings') && requests.at(-1).body.input === 'ping');
  check('embedding 模型测试不桥接', (await admin('models/test', { id: config.models[1].id })).ok && requests.at(-1).url.endsWith('/embeddings'));
  const completionMock = mock;
  mock = (r) => r.url.endsWith('/completions') ? json({ object: 'text_completion', model: r.body.model, choices: [{ text: 'legacy completion' }] }) : completionMock(r);
  res = await call('/v1/completions', { model: 'public-alias', prompt: 'ping' }); await res.text();
  check('legacy completions 不桥接', res.status === 200 && requests.at(-1).url.endsWith('/completions') && requests.at(-1).body.prompt === 'ping');
  mock = completionMock;
  const count = requests.length;
  await call('/v1/messages/count_tokens', { model: 'public-alias', messages: [] });
  check('count_tokens 不访问上游', requests.length === count);
  mock = savedMock;
  res = await call('/v1/messages', { model: 'public-alias', max_tokens: 30, stream: true, messages: [{ role: 'user', content: 'ping' }] }); raw = await res.text();
  check('Anthropic 流式双桥接 text/tool_use/message_stop', raw.includes('text_delta') && raw.includes('input_json_delta') && raw.includes('tool_use') && raw.includes('message_stop') && !raw.includes('event: error'));
  await admin('settings/save', { settings: { ...config.settings, cooldownSeconds: 0, upstreamClientProfile: 'codex', visionModelId: config.models[2].id } });
  mock = (r) => r.body.model === 'vision-local' ? json(result([message('{"images":[{"id":"image_1","description":"a sign","ocr":"LOCAL OCR"}]}')], { model: 'vision-local' })) : savedMock(r);
  const hitStart = requests.length;
  res = await call('/v1/chat/completions', { ...chat, messages: [{ role: 'user', content: [{ type: 'text', text: 'read' }, { type: 'image_url', image_url: { url: 'https://image.test/local.png' } }] }] }); await res.text();
  const visionHits = requests.slice(hitStart);
  check('视觉辅助与随后主请求都走 Responses', res.status === 200 && visionHits.length === 2 && visionHits.every((h) => h.url.endsWith('/responses')));
  check('辅助 input_image/max_output_tokens，主请求替换 OCR', visionHits[0].body.max_output_tokens === 4096 && visionHits[0].body.input[0].content.some((p) => p.type === 'input_image') && JSON.stringify(visionHits[1].body.input).includes('LOCAL OCR') && !JSON.stringify(visionHits[1].body.input).includes('input_image'));
  check('视觉委托仍一次且指纹生效', res.headers.get('X-Gateway-Vision-Attempts') === '1' && visionHits.every((h) => h.headers.get('originator') === 'codex_cli_rs'));

  console.log('\n[Responses: upstream errors, defaults, imports and failover]');
  await admin('settings/save', { settings: { ...config.settings, cooldownSeconds: 0, upstreamClientProfile: 'off' } });
  const upstreamError = '{"error":{"message":"unsupported model","type":"invalid_request_error","code":"bad_model"}}';
  mock = () => new Response(upstreamError, { status: 400 });
  res = await call('/v1/chat/completions', chat); const bridgedError = await res.json();
  check('上游 400 保留状态但脱敏原始错误体', res.status === 403 && bridgedError.error.code === 'all_failed' && bridgedError.error.details[0].status === 400 && bridgedError.error.details[0].error === '上游 HTTP 400' && !JSON.stringify(bridgedError).includes('unsupported model'));
  await admin('providers/save', { provider: { ...provider, protocol: 'chat' } });
  mock = (r) => r.url.endsWith('/models') ? json({ data: [{ id: 'responses-model' }] }) : json({ model: 'responses-model', choices: [{ message: { role: 'assistant', content: 'pong' } }] });
  const chatProbe = await admin('models/test', { id: model.id }); req = requests.at(-1);
  check('models/test chat 探针仍 max_tokens=1，不生成 max_output_tokens', chatProbe.ok && req.url.endsWith('/chat/completions') && req.body.max_tokens === 1 && !Object.hasOwn(req.body, 'max_output_tokens'));
  const chatProviderProbe = await admin('providers/test', { id: provider.id });
  check('providers/test chat 连通检查仍只走 /models', chatProviderProbe.ok && requests.at(-1).url.endsWith('/models') && requests.at(-1).body === null);
  res = await call('/v1/chat/completions', { ...chat, max_tokens: 1, temperature: 3, top_p: -1 }); await res.text(); req = requests.at(-1);
  check('chat 路径不执行 Responses 钳制', res.status === 200 && req.url.endsWith('/chat/completions') && req.body.max_tokens === 1 && req.body.temperature === 3 && req.body.top_p === -1 && !Object.hasOwn(req.body, 'max_output_tokens'));
  for (const [label, replayBody] of [['普通历史', history], ['工具历史', toolHistory], ['拒绝历史', { ...chat, messages: [{ role: 'assistant', content: [{ type: 'refusal', refusal: 'no' }], refusal: 'no' }, { role: 'user', content: 'retry' }] }]]) {
    res = await call('/v1/chat/completions', replayBody); payload = await res.json(); req = requests.at(-1);
    check('chat ' + label + ' 不经过 Responses 翻译，messages/tool_calls/refusal 原样透传', res.status === 200 && payload.choices[0].message.content === 'pong' && req.url.endsWith('/chat/completions') && JSON.stringify(req.body.messages) === JSON.stringify(replayBody.messages) && !Object.hasOwn(req.body, 'input'));
  }
  mock = () => new Response(upstreamError, { status: 400 });
  res = await call('/v1/chat/completions', chat); const chatError = await res.json();
  check('400 与旧 chat 路径状态/体语义一致', res.status === 403 && chatError.error.type === bridgedError.error.type && chatError.error.details[0].status === bridgedError.error.details[0].status && chatError.error.details[0].error === bridgedError.error.details[0].error);
  for (const invalid of [undefined, null, 'bogus', 'Responses', ['responses'], {}, 1]) {
    const saved = await admin('providers/save', { provider: { ...provider, protocol: invalid } });
    check('管理端保存非法 protocol 回落 chat：' + JSON.stringify(invalid), saved.provider.protocol === 'chat' && JSON.parse(env.KV.m.get('gw:config')).providers[0].protocol === 'chat');
    res = await call('/v1/chat/completions', chat); await res.text();
    check('缺省/非法传输保持 /chat/completions 与 messages', requests.at(-1).url.endsWith('/chat/completions') && requests.at(-1).body.messages[0].content === 'ping' && !requests.at(-1).body.input);
  }
  config = await state();
  delete config.providers[0].protocol;
  const writes = env.KV.writes; env.KV.m.set('gw:config', JSON.stringify(config));
  check('旧 KV 缺省 readback chat 不迁移写', (await state()).providers[0].protocol === 'chat' && env.KV.writes === writes && !Object.hasOwn(JSON.parse(env.KV.m.get('gw:config')).providers[0], 'protocol'));
  config.providers[0].protocol = 'bogus';
  check('import 白名单清洗非法值', (await admin('import', { config })).ok && (await state()).providers[0].protocol === 'chat');
  config.providers[0].protocol = 'responses';
  await admin('import', { config });
  check('import/export Responses roundtrip，不给模型加字段', (await admin('export')).config.providers[0].protocol === 'responses' && (await state()).models.every((m) => !Object.hasOwn(m, 'protocol')));
  mock = savedMock;
  const chatProvider = (await admin('providers/save', { provider: { name: 'Chat fallback', baseUrl: 'https://chat-only.test/v1', apiKey: 'local-chat-key', protocol: 'chat' } })).provider;
  await admin('models/add', { providerId: chatProvider.id, models: [{ id: 'chat-fallback' }] });
  const fallbackConfig = await state();
  await admin('models/reorder', { ids: [model.id, fallbackConfig.models.find((m) => m.model === 'chat-fallback').id, config.models[2].id] });
  const failoverStart = requests.length;
  mock = (r) => r.url.endsWith('/responses') ? new Response(upstreamError, { status: 400 }) : json({ model: r.body.model, choices: [{ message: { role: 'assistant', content: 'fallback' } }] });
  res = await call('/v1/chat/completions', chat); payload = await res.json();
  check('跨协议 failover 不改变选择/单次重试', payload.choices[0].message.content === 'fallback' && res.headers.get('X-Gateway-Attempts') === '2' && requests.length === failoverStart + 2 && requests[failoverStart].url.endsWith('/responses') && requests.at(-1).url.endsWith('/chat/completions'));
  const firstChunkStart = requests.length;
  mock = (r) => r.url.endsWith('/responses')
    ? new Response(eventStream([event('response.created', { response: result([]) }), event('error', { message: 'created then first error' })]), { headers: { 'content-type': 'text/event-stream' } })
    : new Response('data: {"choices":[{"delta":{"content":"stream fallback"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  res = await call('/v1/chat/completions', { ...chat, stream: true }); raw = await res.text();
  check('created + error 同首块仍故障转移，不被角色块遮挡', raw.includes('stream fallback') && res.headers.get('X-Gateway-Attempts') === '2' && requests.length === firstChunkStart + 2 && requests.at(-1).url.endsWith('/chat/completions'));
  await admin('settings/save', { settings: { ...config.settings, cooldownSeconds: 0, strictModelRouting: true } });
  mock = () => new Response(eventStream([event('response.output_text.delta', { delta: 'partial' }), event('error', { message: 'stream quota' })], { perEvent: true }), { headers: { 'content-type': 'text/event-stream' } });
  res = await call('/v1/chat/completions', { ...chat, stream: true }); raw = await res.text();
  check('OpenAI 中途 error 沿用 gateway_mid_stream_error，非成功 DONE', raw.includes('stream quota') && raw.includes('gateway_mid_stream_error') && !raw.includes('[DONE]'));
  res = await call('/v1/messages', { ...chat, max_tokens: 30, stream: true }); raw = await res.text();
  check('Anthropic 中途 error 发 event:error 不 message_stop', raw.includes('event: error') && raw.includes('stream quota') && !raw.includes('event: message_stop'));
  mock = () => new Response(eventStream([event('error', { message: 'first error' })]), { headers: { 'content-type': 'text/event-stream' } });
  res = await call('/v1/chat/completions', { ...chat, stream: true }); payload = await res.json();
  check('Responses 首块 error 判失败且不暴露错误体', res.status === 403 && payload.error.details[0].status === 200 && !JSON.stringify(payload).includes('first error'));

  console.log('\n[Responses: actual embedded Agent channel]');
  const agentConfig = { providers: [{ id: 'p', name: 'Local', baseUrl: 'https://responses-only.test/v1', apiKey: 'fake', protocol: 'responses' }], models: [{ id: 'm', providerId: 'p', model: 'responses-model', alias: 'local-agent', kind: 'chat', enabled: true }], defaultModel: 'm', settings: { ...DEFAULT_SETTINGS, cooldownSeconds: 0, upstreamClientProfile: 'codex' } };
  const agentEnv = { KV: new MemKV() }; invalidateCaches(); clearAllFailures(); await saveConfig(agentEnv, agentConfig);
  mock = savedMock;
  const agentResult = await buildFetchChat(agentEnv, { model: 'local-agent' })({ messages: body.messages, tools: body.tools });
  check('内嵌 Agent 无感知 text/tool/usage', agentResult.content === '你好' && agentResult.toolCalls[0].function.name === 'lookup' && agentResult.usage.prompt === 11);
  check('内嵌 Agent 实际 /responses + tools 扁平 + 指纹', requests.at(-1).url.endsWith('/responses') && requests.at(-1).body.tools[0].name === 'lookup' && requests.at(-1).headers.get('originator') === 'codex_cli_rs');
  const agentReplay = await buildFetchChat(agentEnv, { model: 'local-agent' })({ messages: toolHistory.messages, tools: toolHistory.tools });
  check('内嵌 Agent 工具多轮历史通过严格上游，正文/工具/usage 正常', agentReplay.content === '你好' && agentReplay.toolCalls[0].id === 'call_1' && agentReplay.usage.prompt === 11 && JSON.stringify(requests.at(-1).body.input) === JSON.stringify(mappedTools));
  mock = () => new Response(eventStream([event('response.created', { response: result([]) }), event('response.output_text.delta', { delta: 'partial' }), event('error', { message: 'agent stream error' })], { perEvent: true }), { headers: { 'content-type': 'text/event-stream' } });
  const agentError = await buildFetchChat(agentEnv, { model: 'local-agent' })({ messages: chat.messages });
  check('内嵌 Agent 中途 error 可见供现有重试识别', agentError.content === 'partial' && agentError.error.includes('agent stream error') && !agentError.finishReason);
  console.log('\nResponses bridge: ' + pass + ' passed, 0 failed\n');
} finally { globalThis.fetch = realFetch; invalidateCaches(); clearAllFailures(); }
