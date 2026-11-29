// Client-facing Responses and custom auth regressions. All upstream/AI calls are mocked.
import assert from 'node:assert/strict';
import gateway from '../src/index.js';
import bundledGateway from '../dist/_worker.js';
import { DEFAULT_SETTINGS, saveConfig, saveKeys, invalidateCaches, loadConfig } from '../src/lib/config.js';
import { hashApiKey, createSession } from '../src/lib/auth.js';
import { clearAllFailures, getCooldown } from '../src/lib/chain.js';
import { usageSnapshot } from '../src/lib/usage.js';
import { responsesRequestToChat, chatCompletionToResponses, streamChatToResponses, watchResponsesBody } from '../src/lib/responses-client.js';

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log('  ✓ ' + name); };
class KV { values = new Map(); async get(k, options) { const v = this.values.get(k); return v === undefined ? null : options?.type === 'json' ? JSON.parse(v) : v; } async put(k, v) { this.values.set(k, String(v)); } async delete(k) { this.values.delete(k); } }
const env = { KV: new KV(), admin_password: 'responses-client-local', SILENCE_ERRORS: '1', url: 'off' };
const key = 'sk-gw-responses-client-local-only', keyRecord = { id: 'responses-local-key', name: 'Responses local', hash: await hashApiKey(key), enabled: true };
const cookie = 'gw_session=' + encodeURIComponent(await createSession(env));
const pending = [], ctx = { waitUntil(p) { pending.push(p); } };
const provider = (id, protocol = 'chat') => ({ id, name: id, type: 'custom', transport: 'http', protocol, baseUrl: 'https://client-upstream.invalid/' + id + '/v1', apiKey: 'local-upstream-key', enabled: true });
const model = (id, providerId = id) => ({ id, alias: id + '-alias', model: 'upstream-' + id, providerId, kind: 'chat', enabled: true, caps: { text: true, tools: true } });
async function seed(providers = [provider('chat')], models = [model('chat')], settings = {}) { invalidateCaches(); clearAllFailures(); await saveConfig(env, { providers, models, defaultModel: models[0]?.id || '', settings: { ...DEFAULT_SETTINGS, strictModelRouting: false, cooldownSeconds: 0, ...settings } }); await saveKeys(env, [keyRecord]); }
async function call(body, { path = '/v1/responses', token = key, method = 'POST', worker = gateway, signal } = {}) { return worker.fetch(new Request('https://client-local.invalid' + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}), signal }), env, ctx); }
async function admin(action, body) { const r = await gateway.fetch(new Request('https://client-local.invalid/admin/api/' + action, { method: body === undefined ? 'GET' : 'POST', headers: { cookie, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env, ctx); return { status: r.status, data: await r.json() }; }
const completion = (message = { role: 'assistant', content: '你好 Codex' }, extra = {}) => ({ id: 'chat-local', model: 'upstream-chat', object: 'chat.completion', choices: [{ index: 0, message, finish_reason: message.tool_calls?.length ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19, prompt_tokens_details: { cached_tokens: 4 }, completion_tokens_details: { reasoning_tokens: 2 } }, ...extra });
const delta = (value, finish = null) => ({ id: 'chat-local', model: 'upstream-chat', choices: [{ index: 0, delta: value, finish_reason: finish }] });
const events = async (response) => (await response.text()).split(/\r?\n\r?\n/).filter(Boolean).map((raw) => {
  const name = raw.split(/\r?\n/).find(l => l.startsWith('event:'))?.slice(6).trim();
  const data = raw.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
  const value = JSON.parse(data); if (name) assert.equal(value.type, name); return value;
});
function readable(text, step = 7) { const bytes = new TextEncoder().encode(text); return new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i += step) c.enqueue(bytes.slice(i, i + step)); c.close(); } }); }
function sse(chunks, done = true) { return new Response(readable(chunks.map(e => 'data: ' + JSON.stringify(e) + '\r\n\r\n').join('') + (done ? 'data: [DONE]\r\n\r\n' : '')), { headers: { 'content-type': 'text/event-stream' } }); }
const nativeResult = { id: 'resp_native', object: 'response', created_at: 1, model: 'upstream-native', status: 'completed', output: [{ id: 'rs_native', type: 'reasoning', encrypted_content: 'opaque-native-reasoning', summary: [] }, { id: 'msg_native', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'native ok', annotations: [] }] }], usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 } };
const nativeSse = (values) => new Response(readable(values.map(value => 'event: ' + value.type + '\ndata: ' + JSON.stringify(value) + '\n\n').join('')), { headers: { 'content-type': 'text/event-stream' } });
const originalFetch = globalThis.fetch;
const calls = []; let upstream = () => Response.json(completion());
globalThis.fetch = async (url, init) => { assert.ok(String(url).startsWith('https://client-upstream.invalid/'), 'No real upstream network: ' + url); const record = { url: String(url), headers: new Headers(init.headers), body: init.body ? JSON.parse(init.body) : null }; calls.push(record); return upstream(record); };
try {
  await check('Custom auth prefix survives admin persistence, discovery and model invocation', async () => {
    await seed();
    let r = await admin('providers/save', { provider: { ...provider('chat'), authStyle: 'custom', authHeaderName: 'X-Local-Auth', authHeaderPrefix: 'Token ' } });
    assert.equal(r.status, 200); assert.equal((await loadConfig(env)).providers[0].authHeaderPrefix, 'Token ');
    upstream = () => Response.json({ data: [{ id: 'upstream-chat' }] });
    r = await admin('providers/discover', { id: 'chat' }); assert.equal(r.data.ok, true); assert.equal(calls.at(-1).headers.get('X-Local-Auth'), 'Token local-upstream-key');
    upstream = () => Response.json(completion());
    const response = await call({ model: 'chat-alias', input: 'ping' }); assert.equal(response.status, 200); await response.text(); assert.equal(calls.at(-1).headers.get('X-Local-Auth'), 'Token local-upstream-key');
  });
  await check('Responses roots, auth, methods, validation and source/bundle routing', async () => {
    await seed();
    for (const worker of [gateway, bundledGateway]) for (const path of ['/v1/responses', '/responses', '/v1/responses/']) {
      const response = await call({ model: 'chat-alias', input: 'hi', store: false }, { worker, path }); assert.equal(response.status, 200); const value = await response.json(); assert.equal(value.object, 'response'); assert.equal(value.status, 'completed'); assert.equal(value.model, 'chat-alias');
    }
    let before = calls.length;
    for (const body of [null, [], {}, { input: 1 }, { input: 'hi', stream: 'true' }, { input: 'hi', tools: {} }]) assert.equal((await call(body)).status, 400);
    assert.equal((await call({ input: 'hi' }, { token: 'invalid' })).status, 401); assert.equal((await call({ input: 'hi' }, { token: '' })).status, 401); assert.equal((await call(null, { method: 'GET' })).status, 405); assert.equal(calls.length, before);
    assert.equal((await call(null, { method: 'OPTIONS' })).status, 204);
  });
  await check('Codex instructions, full history, images, function calls/results and parameters map to Chat', async () => {
    const body = { model: 'chat-alias', instructions: 'system instructions', input: [{ role: 'developer', content: [{ type: 'input_text', text: 'developer instructions' }] }, { role: 'user', content: [{ type: 'input_text', text: 'look' }, { type: 'input_image', image_url: 'https://images.invalid/image.png', detail: 'high' }] }, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'checking' }] }, { type: 'function_call', call_id: 'call_shell', name: 'shell_command', arguments: '{"command":"pwd"}' }, { type: 'function_call_output', call_id: 'call_shell', output: '/tmp' }], tools: [{ type: 'function', name: 'shell_command', parameters: { type: 'object' }, strict: false }], tool_choice: { type: 'function', name: 'shell_command' }, parallel_tool_calls: false, reasoning: { effort: 'low' }, text: { format: { type: 'json_schema', name: 'answer', schema: { type: 'object' }, strict: true } }, max_output_tokens: 128, stream: false, store: false };
    const copy = structuredClone(body), chat = responsesRequestToChat(body);
    assert.deepEqual(body, copy); assert.equal(chat.messages[0].role, 'system'); assert.equal(chat.messages[1].role, 'developer'); assert.equal(chat.messages[2].content[1].image_url.detail, 'high'); assert.equal(chat.messages[3].tool_calls[0].id, 'call_shell'); assert.equal(chat.messages[4].tool_call_id, 'call_shell'); assert.equal(chat.tools[0].function.name, 'shell_command'); assert.equal(chat.max_tokens, 128); assert.equal(chat.reasoning_effort, 'low'); assert.equal(chat.response_format.json_schema.name, 'answer');
    const response = await call(body); assert.equal(response.status, 200); await response.text(); assert.equal(calls.at(-1).body.messages[1].role, 'system'); assert.equal(calls.at(-1).url.endsWith('/chat/completions'), true); assert.ok(!('input' in calls.at(-1).body));
  });
  await check('Nonstream response has Responses output, usage, tools and incomplete/refusal fields', async () => {
    const value = chatCompletionToResponses(completion({ role: 'assistant', content: 'text', reasoning_content: 'thought', tool_calls: [{ id: 'call_x', type: 'function', function: { name: 'shell', arguments: '{"x":1}' } }] }));
    assert.deepEqual(value.output.map(i => i.type), ['reasoning', 'message', 'function_call']); assert.equal(value.output[2].call_id, 'call_x'); assert.deepEqual(value.usage, { input_tokens: 12, output_tokens: 7, total_tokens: 19, input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 2 } });
    const refusal = chatCompletionToResponses(completion({ role: 'assistant', content: null, refusal: 'declined' }, { choices: [{ message: { role: 'assistant', content: null, refusal: 'declined' }, finish_reason: 'content_filter' }] }));
    assert.equal(refusal.status, 'incomplete'); assert.equal(refusal.incomplete_details.reason, 'content_filter'); assert.equal(refusal.output[0].content[0].type, 'refusal');
  });
  await check('Streaming text emits Codex lifecycle/item/delta/done events with stable IDs and usage', async () => {
    await seed(); upstream = () => sse([delta({ role: 'assistant' }), delta({ reasoning_content: '思考' }), delta({ content: '你' }), delta({ content: '好' }), delta({}, 'stop'), { choices: [], usage: completion().usage }]);
    const response = await call({ model: 'chat-alias', input: 'hello', stream: true, store: false }); assert.equal(response.status, 200); assert.match(response.headers.get('content-type'), /text\/event-stream/);
    const list = await events(response); assert.equal(list[0].type, 'response.created'); assert.equal(list[1].type, 'response.in_progress'); assert.deepEqual(list.map(e => e.sequence_number), list.map((_, i) => i));
    assert.equal(list.filter(e => e.type === 'response.output_text.delta').map(e => e.delta).join(''), '你好'); const final = list.at(-1); assert.equal(final.type, 'response.completed'); assert.equal(final.response.model, 'chat-alias'); assert.equal(final.response.output[1].content[0].text, '你好'); assert.equal(final.response.usage.input_tokens, 12); assert.equal(final.response.usage.output_tokens, 7);
    for (const item of final.response.output) assert.ok(list.some(e => e.type === 'response.output_item.added' && e.item.id === item.id));
  });
  await check('Multiple fragmented function calls stream completely and roundtrip tool results', async () => {
    upstream = () => sse([delta({ tool_calls: [{ index: 0, id: 'call_one', type: 'function', function: { name: 'shell_command', arguments: '{"command":' } }] }), delta({ tool_calls: [{ index: 1, id: 'call_two', type: 'function', function: { name: 'lookup', arguments: '{}' } }] }), delta({ tool_calls: [{ index: 0, function: { arguments: '"pwd"}' } }] }), delta({}, 'tool_calls')]);
    const body = { model: 'chat-alias', input: 'work', stream: true, store: false, tools: [{ type: 'function', name: 'shell_command', parameters: {} }, { type: 'function', name: 'lookup', parameters: {} }] };
    const list = await events(await call(body)), final = list.at(-1).response; assert.equal(list.at(-1).type, 'response.completed'); assert.equal(final.output.length, 2); assert.equal(final.output[0].arguments, '{"command":"pwd"}'); assert.equal(final.output[1].call_id, 'call_two'); assert.equal(list.filter(e => e.type === 'response.function_call_arguments.done').length, 2);
    upstream = () => Response.json(completion()); const response = await call({ ...body, stream: false, input: [{ role: 'user', content: 'work' }, ...final.output, ...final.output.map(i => ({ type: 'function_call_output', call_id: i.call_id, output: 'ok' }))] }); assert.equal(response.status, 200); await response.text(); assert.equal(calls.at(-1).body.messages.filter(m => m.role === 'tool').length, 2);
  });
  await check('Codex custom apply_patch tool maps to Chat function and returns custom_tool_call', async () => {
    const patch = '*** Begin Patch\n*** End Patch';
    upstream = () => sse([delta({ tool_calls: [{ index: 0, id: 'call_patch', function: { name: 'apply_patch', arguments: JSON.stringify({ input: patch }) } }] }), delta({}, 'tool_calls')]);
    const body = { model: 'chat-alias', input: 'patch', stream: true, store: false, tools: [{ type: 'custom', name: 'apply_patch', description: 'apply patch', format: { type: 'grammar', syntax: 'lark', definition: 'start: /.+/' } }] };
    const list = await events(await call(body)); const output = list.at(-1).response.output[0]; assert.equal(output.type, 'custom_tool_call'); assert.equal(output.call_id, 'call_patch'); assert.equal(output.input, patch); assert.equal(list.filter(e => e.type === 'response.custom_tool_call_input.done')[0].input, patch); assert.ok(calls.at(-1).body.tools[0].function.parameters.properties.input);
    upstream = () => Response.json(completion()); const res = await call({ ...body, stream: false, input: [{ role: 'user', content: 'patch' }, output, { type: 'custom_tool_call_output', call_id: output.call_id, output: 'Success' }] }); assert.equal(res.status, 200); await res.text(); assert.equal(JSON.parse(calls.at(-1).body.messages[1].tool_calls[0].function.arguments).input, patch); assert.equal(calls.at(-1).body.messages[2].tool_call_id, 'call_patch');
  });
  await check('Namespace functions/custom tools flatten for Chat and restore namespace in output/history', async () => {
    await seed();
    const tools = [{ type: 'namespace', name: 'workspace', tools: [{ type: 'function', name: 'read', parameters: { type: 'object' } }, { type: 'custom', name: 'patch' }] }];
    const body = { model: 'chat-alias', input: 'work', tools, tool_choice: { type: 'function', namespace: 'workspace', name: 'read' }, stream: true };
    upstream = () => sse([delta({ tool_calls: [{ index: 0, id: 'call_ns', function: { name: 'workspace__read', arguments: '{}' } }] }), delta({}, 'tool_calls')]);
    const list = await events(await call(body)), output = list.at(-1).response.output[0];
    assert.equal(calls.at(-1).body.tools[0].function.name, 'workspace__read'); assert.equal(calls.at(-1).body.tool_choice.function.name, 'workspace__read'); assert.equal(output.name, 'read'); assert.equal(output.namespace, 'workspace');
    upstream = () => Response.json(completion()); const r = await call({ ...body, stream: false, input: [{ role: 'user', content: 'work' }, output, { type: 'function_call_output', call_id: output.call_id, output: 'ok' }] }); await r.text(); assert.equal(calls.at(-1).body.messages[1].tool_calls[0].function.name, 'workspace__read');
    upstream = () => sse([delta({ tool_calls: [{ index: 0, id: 'custom_ns', function: { name: 'workspace__patch', arguments: '{"input":"patch text"}' } }] }), delta({}, 'tool_calls')]);
    const custom = (await events(await call(body))).at(-1).response.output[0]; assert.equal(custom.type, 'custom_tool_call'); assert.equal(custom.name, 'patch'); assert.equal(custom.namespace, 'workspace');
  });
  await check('Tool argument fragments before names and JSON multi-tool fallback preserve all calls', async () => {
    upstream = () => sse([delta({ tool_calls: [{ index: 0, id: 'early', function: { arguments: '{"x":' } }] }), delta({ tool_calls: [{ index: 0, function: { name: 'tool', arguments: '1}' } }] }), delta({}, 'tool_calls')]);
    const list = await events(await call({ model: 'chat-alias', input: 'hi', stream: true })); assert.equal(list.filter(e => e.type === 'response.function_call_arguments.delta').map(e => e.delta).join(''), '{"x":1}');
    upstream = () => Response.json(completion({ role: 'assistant', content: null, tool_calls: [{ id: 'one', type: 'function', function: { name: 'one', arguments: '{}' } }, { id: 'two', type: 'function', function: { name: 'two', arguments: '{}' } }] }));
    const result = (await events(await call({ model: 'chat-alias', input: 'hi', stream: true }))).at(-1).response; assert.deepEqual(result.output.map(i => i.call_id), ['one', 'two']);
  });
  await check('JSON-only compatible upstream still produces a complete Responses stream', async () => {
    upstream = () => Response.json(completion()); const list = await events(await call({ model: 'chat-alias', input: 'hi', stream: true })); assert.equal(list.at(-1).type, 'response.completed'); assert.equal(list.at(-1).response.output[0].content[0].text, '你好 Codex');
  });
  await check('Stream error, premature EOF and incomplete tool arguments cannot become success', async () => {
    for (const chunks of [[delta({ content: 'partial' })], [delta({ content: 'partial' }), { error: { message: 'mock error' } }], [delta({ tool_calls: [{ index: 0, id: 'bad', function: { name: 'shell', arguments: '{' } }] }), delta({}, 'tool_calls')]]) {
      const response = sse(chunks, false); const list = await events(new Response(streamChatToResponses(response.body, { model: 'test' }))); assert.equal(list.at(-1).type, 'response.failed'); assert.ok(!list.some(e => e.type === 'response.completed'));
    }
  });
  await check('Empty stop, length and content_filter agree across JSON and SSE; missing finish is not success', async () => {
    for (const worker of [gateway, bundledGateway]) for (const reason of ['stop', 'length', 'content_filter']) {
      await seed(); const expected = reason === 'stop' ? 'completed' : 'incomplete';
      upstream = () => Response.json(completion({ content: '' }, { choices: [{ message: { role: 'assistant', content: '' }, finish_reason: reason }] }));
      const json = await (await call({ input: 'hi' }, { worker })).json();
      upstream = () => sse([delta({ role: 'assistant' }), delta({}, reason)]);
      const finish = (await events(await call({ input: 'hi', stream: true }, { worker }))).at(-1);
      assert.equal(finish.type, 'response.' + expected); assert.equal(json.status, expected);
      assert.deepEqual(finish.response.incomplete_details, json.incomplete_details); assert.deepEqual(finish.response.output, []);
    }
    const list = await events(new Response(streamChatToResponses(sse([delta({})]).body)));
    assert.equal(list.at(-1).type, 'response.failed');
  });
  await check('Truncated or non-object tool arguments never produce an executable done item', async () => {
    for (const [args, finish] of [['{}', 'length'], ['{}', 'content_filter'], ['', 'tool_calls'], ['null', 'tool_calls'], ['[]', 'tool_calls']]) {
      const tool = { index: 0, id: 'x', function: { name: 'test', arguments: args } };
      const result = await events(new Response(streamChatToResponses(sse([delta({tool_calls: [tool]}), delta({}, finish)]).body)));
      assert.equal(result.at(-1).type, 'response.failed'); assert.ok(!result.some(e => e.type === 'response.output_item.done'));
      assert.throws(() => chatCompletionToResponses({ choices: [{ message: { tool_calls: [tool] }, finish_reason: finish }] }));
    }
  });
  await check('Ambiguous split names and late IDs keep stable identities across interleaved function and custom calls', async () => {
    const tools = [{ type: 'function', name: 'get' }, { type: 'function', name: 'get_weather' }, { type: 'namespace', name: 'ns', tools: [{ type: 'custom', name: 'patch' }] }];
    const frag = (index, name, args, id) => ({ index, id, function: { name, arguments: args } });
    for (const worker of [gateway, bundledGateway]) {
      await seed(); upstream = () => sse([delta({ tool_calls: [frag(0, 'get', '{', 'call_one'), frag(1, 'ns__', '{"input":')] }), delta({ tool_calls: [frag(1, 'patch', '"ok"}'), frag(0, '_weather', '}')] }), delta({ tool_calls: [frag(1, '', '', 'call_two')] }), delta({}, 'tool_calls')]);
      const list = await events(await call({ input: 'work', stream: true, tools }, { worker }));
      assert.equal(list.at(-1).type, 'response.completed');
      for (const [call_id, type, name, namespace] of [['call_one', 'function_call', 'get_weather', undefined], ['call_two', 'custom_tool_call', 'patch', 'ns']]) {
        const identity = list.filter(e => e.item?.call_id === call_id);
        assert.deepEqual(identity.map(e => e.type), ['response.output_item.added', 'response.output_item.done']);
        for (const e of identity) assert.deepEqual([e.item.id, e.item.type, e.item.name, e.item.namespace], [identity[0].item.id, type, name, namespace]);
      }
    }
  });
  await check('Native unterminated record or transport reset after output yields one parseable failure, without failover', async () => {
    const enc = new TextEncoder();
    for (const worker of [gateway, bundledGateway]) for (const reset of [false, true]) {
      env.KV = new KV(); // Source and bundle have independent configuration caches.
      await seed([provider('native', 'responses'), provider('other')], [model('native'), model('other')]);
      upstream = () => { let step = 0; return new Response(new ReadableStream({ pull(c) {
        if (++step === 1) c.enqueue(enc.encode('data: {"type":"response.created","response":{"id":"resp_cut2"},"sequence_number":0}\r\n\r\ndata: {"type":"response.output_text.delta","delta":"你好","sequence_number":1}\r\n\r\n'));
        else if (step === 2) c.enqueue(enc.encode('data: {"type":"response.completed","response":'));
        else if (reset) c.error(new Error('fixture read error')); else c.close();
      } }), { headers: { 'content-type': 'text/event-stream' } }); };
      const before = calls.length, list = await events(await call({ input: 'hello', stream: true }, { worker }));
      assert.equal(calls.length, before + 1); assert.deepEqual(list.map(e => e.type), ['response.created','response.output_text.delta','response.failed']);
      assert.equal(list[2].sequence_number, 2); assert.equal(list[2].response.id, 'resp_cut2');
    }
  });
  await check('Native Responses transport preserves reasoning, custom tools, state and input fields', async () => {
    await seed([provider('native', 'responses')], [model('native')]); upstream = () => Response.json(nativeResult);
    const body = { model: 'native-alias', input: [{ type: 'reasoning', encrypted_content: 'opaque-input', summary: [] }], previous_response_id: 'resp_previous', include: ['reasoning.encrypted_content'], reasoning: { effort: 'high', summary: 'auto' }, tools: [{ type: 'custom', name: 'apply_patch', format: { type: 'text' } }], store: false };
    const r = await call(body); assert.equal(r.status, 200); const value = await r.json(); assert.equal(value.model, 'native-alias'); assert.equal(value.output[0].encrypted_content, 'opaque-native-reasoning'); assert.equal(calls.at(-1).url.endsWith('/responses'), true); assert.deepEqual(calls.at(-1).body, { ...body, model: 'upstream-native' });
    upstream = () => nativeSse([{ type: 'response.created', sequence_number: 0, response: { ...nativeResult, output: [], status: 'in_progress' } }, { type: 'response.output_item.done', sequence_number: 1, output_index: 0, item: nativeResult.output[0] }, { type: 'response.completed', sequence_number: 2, response: nativeResult }]);
    const list = await events(await call({ ...body, stream: true })); assert.equal(list.at(-1).type, 'response.completed'); assert.equal(list.at(-1).response.output[0].encrypted_content, 'opaque-native-reasoning'); assert.equal(list.at(-1).response.model, 'native-alias');
  });
  await check('Native JSON fallback retains opaque fields when streaming; malformed native response can fail over', async () => {
    await seed([provider('native', 'responses')], [model('native')]); upstream = () => Response.json(nativeResult);
    const list = await events(await call({ input: 'hi', stream: true })); assert.equal(list.at(-1).type, 'response.completed'); assert.equal(list.at(-1).response.output[0].encrypted_content, 'opaque-native-reasoning');
    await seed([provider('native', 'responses'), provider('chat')], [model('native'), model('chat')]); upstream = (r) => r.url.includes('/native/') ? Response.json({ wrong: 'shape' }) : Response.json(completion());
    const r = await call({ input: 'hi' }); assert.equal(r.status, 200); assert.equal(r.headers.get('X-Gateway-Attempts'), '2'); assert.equal((await r.json()).object, 'response');
  });
  await check('Unsupported hosted/stateful requests fail locally without cooling Chat models, or use native fallback', async () => {
    await seed(); const before = calls.length;
    for (const body of [{ input: 'hi', previous_response_id: 'resp_x' }, { input: 'hi', tools: [{ type: 'web_search' }] }, { input: 'hi', store: true }, { input: [{ type: 'input_file', file_id: 'file_x' }] }]) { const response = await call({ model: 'chat-alias', ...body }); assert.equal(response.status, 400); assert.equal((await response.json()).error.code, 'unsupported_responses_request'); }
    assert.equal(calls.length, before); assert.equal(getCooldown('chat'), null);
    await seed([provider('chat'), provider('native', 'responses')], [model('chat'), model('native')]); upstream = () => Response.json(nativeResult);
    const response = await call({ input: 'hello', previous_response_id: 'resp_x' }); assert.equal(response.status, 200); await response.text(); assert.equal(calls.at(-1).url.includes('/native/v1/responses'), true);
  });
  await check('Native created-then-failed SSE is rejected before committing and falls back to Chat', async () => {
    await seed([provider('native', 'responses'), provider('chat')], [model('native'), model('chat')]);
    upstream = (r) => r.url.includes('/native/') ? nativeSse([{ type: 'response.created', response: { id: 'resp_bad', status: 'in_progress' } }, { type: 'response.failed', response: { id: 'resp_bad', status: 'failed', error: { message: 'mock failure' } } }]) : sse([delta({ content: 'fallback ok' }), delta({}, 'stop')]);
    const response = await call({ input: 'hello', stream: true }); const list = await events(response); assert.equal(list.at(-1).type, 'response.completed'); assert.equal(response.headers.get('X-Gateway-Attempts'), '2'); assert.ok(list.some(e => e.delta === 'fallback ok'));
  });
  await check('Native stream premature EOF adds a failure event, without a second model call', async () => {
    await seed([provider('native', 'responses')], [model('native')]); upstream = () => nativeSse([{ type: 'response.created', sequence_number: 0, response: { id: 'resp_cut', status: 'in_progress' } }, { type: 'response.output_text.delta', sequence_number: 1, delta: 'partial' }]);
    const before = calls.length, list = await events(await call({ input: 'hi', stream: true })); assert.equal(list.at(-1).type, 'response.failed'); assert.equal(calls.length, before + 1); assert.equal(list.at(-1).response.id, 'resp_cut');
  });
  await check('Workers AI receives adapted Chat body and returns Responses text/tools without HTTP calls', async () => {
    const p = { id: 'ai', type: 'workers-ai', transport: 'workers_ai', enabled: true }, m = { ...model('ai'), model: '@cf/mock/chat', nativeToolsFormat: 'openai' }; await seed([p], [m]);
    let aiCalls = 0; env.AI = { async run(name, inputs) { aiCalls++; assert.equal(name, m.model); assert.equal(inputs.messages[0].content, 'hello'); return { response: 'native AI text', usage: { prompt_tokens: 4, completion_tokens: 3 } }; } };
    const before = calls.length; let response = await call({ model: 'ai-alias', input: 'hello', stream: false }); assert.equal(response.status, 200); assert.equal((await response.json()).output[0].content[0].text, 'native AI text'); assert.equal(calls.length, before);
    const list = await events(await call({ model: 'ai-alias', input: 'hello', stream: true })); assert.equal(list.at(-1).type, 'response.completed'); assert.equal(aiCalls, 2); delete env.AI;
  });
  await check('Responses rate limiting rejects a second request before inference', async () => {
    await seed([provider('chat')], [model('chat')], { keyRpmLimit: 1 }); upstream = () => Response.json(completion());
    // Previous groups use the same key, so use a fresh key/rate bucket here.
    const rateKey = 'sk-gw-local-rate-key'; await saveKeys(env, [{ ...keyRecord, id: 'fresh-rate-key', hash: await hashApiKey(rateKey) }]);
    const first = await call({ input: 'hi' }, { token: rateKey }); assert.equal(first.status, 200); await first.text(); const before = calls.length;
    const second = await call({ input: 'hi' }, { token: rateKey }); assert.equal(second.status, 429); assert.equal(calls.length, before); assert.ok(second.headers.get('Retry-After'));
  });
  await check('Cancelling the client Responses stream cancels the native upstream reader', async () => {
    await seed([provider('native', 'responses')], [model('native')]);
    let resolveCancel; const cancelled = new Promise(resolve => { resolveCancel = resolve; });
    upstream = () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('event: response.created\ndata: '+JSON.stringify({type:'response.created',response:{id:'resp_cancel',status:'in_progress'}})+'\n\nevent: response.output_text.delta\ndata: '+JSON.stringify({type:'response.output_text.delta',delta:'start'})+'\n\n')); }, cancel() { resolveCancel(true); } }), { headers: { 'content-type': 'text/event-stream' } });
    const response = await call({ input: 'hi', stream: true }), reader = response.body.getReader(); await reader.read(); await reader.cancel();
    let timeout; try { assert.equal(await Promise.race([cancelled, new Promise(resolve => { timeout = setTimeout(() => resolve(false), 1000); })]), true); } finally { clearTimeout(timeout); }
  });
  await check('Large native terminal snapshots retain their completion event and exact usage', async () => {
    await seed([provider('native', 'responses')], [model('native')]);
    const large = { ...nativeResult, output: [{ id: 'msg_large', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'x'.repeat(1_100_000), annotations: [] }] }] };
    upstream = () => new Response(readable('event: response.created\ndata: '+JSON.stringify({type:'response.created',response:{...nativeResult,status:'in_progress',output:[],usage:null}})+'\n\nevent: response.completed\ndata: '+JSON.stringify({type:'response.completed',response:large})+'\n\n',8192),{headers:{'content-type':'text/event-stream'}});
    const before = (await usageSnapshot(env, [keyRecord], DEFAULT_SETTINGS)).keys.find(k=>k.id===keyRecord.id);
    const list = await events(await call({ input:'hi',stream:true })); assert.equal(list.at(-1).type,'response.completed');
    const after = (await usageSnapshot(env, [keyRecord], DEFAULT_SETTINGS)).keys.find(k=>k.id===keyRecord.id); assert.equal(after.prompt-before.prompt,20); assert.equal(after.completion-before.completion,10);
  });
  await check('Responses usage records the Responses endpoint and uses native final usage counters', async () => {
    await seed([provider('native', 'responses')], [model('native')]); upstream = () => nativeSse([{ type: 'response.created', response: { ...nativeResult, status: 'in_progress', output: [], usage: null } }, { type: 'response.output_text.delta', delta: 'native ok' }, { type: 'response.completed', response: nativeResult }]);
    const before = (await usageSnapshot(env, [keyRecord], DEFAULT_SETTINGS)).keys.find(k => k.id === keyRecord.id);
    const beforePrompt = before?.prompt || 0, beforeCompletion = before?.completion || 0;
    await (await call({ input: 'hi', stream: true })).text(); await Promise.all(pending.splice(0));
    const snapshot = await usageSnapshot(env, [keyRecord], DEFAULT_SETTINGS); const entry = snapshot.keys.find(k => k.id === keyRecord.id); assert.ok(entry.byEndpoint.some(e => e.name === 'responses' && e.calls > 0)); assert.equal(entry.prompt - beforePrompt, 20); assert.equal(entry.completion - beforeCompletion, 10);
  });
  await check('Stateless policy skips incompatible candidates without a call, cooling, or dropping native-only fields', async () => {
    for (const worker of [gateway, bundledGateway]) {
      env.KV = new KV(); await seed();
      for (const feature of [{ truncation: 'auto' }, { text: { verbosity: 'low' } }, { text: { format: { type: 'new_format' } } }, { include: ['web_search_call.results'] }, { new_option: true }]) {
        const before = calls.length, r = await call({ input: 'hi', ...feature }, { worker });
        assert.equal(r.status, 400); assert.equal((await r.json()).error.code, 'unsupported_responses_request'); assert.equal(calls.length, before);
      }
      assert.equal(getCooldown('chat'), null);
      env.KV = new KV(); await seed([provider('chat'), provider('native', 'responses')], [model('chat'), model('native')]);
      upstream = () => Response.json(nativeResult, {headers: {'X-Gateway-Responses-Warnings':'forged','X-Gateway-Responses-Mode':'forged'}});
      const before = calls.length, r = await call({ input: 'hi', truncation: 'auto' }, { worker });
      assert.equal(r.status, 200); assert.equal(r.headers.get('X-Gateway-Responses-Mode'), 'native'); assert.equal(r.headers.has('X-Gateway-Responses-Warnings'), false);
      assert.equal(calls.length, before + 1); assert.equal(calls.at(-1).body.truncation, 'auto'); await r.text();
    }
  });
  await check('Compatible approximations report fixed warning codes on both JSON and SSE', async () => {
    await seed();
    const body = {input: [{type:'reasoning', encrypted_content:'sensitive-fixture'}, {role:'user',content:'hello'}], include:['reasoning.encrypted_content'], reasoning:{effort:'low',summary:'auto'}, text:{format:{type:'json_object'}}, tools:[{type:'custom',name:'patch',format:{type:'grammar',definition:'private-fixture'}}]};
    for (const stream of [false,true]) {
      upstream = () => stream ? sse([delta({content:'ok'}),delta({},'stop')]) : Response.json(completion());
      const r = await call({...body,stream}); assert.equal(r.headers.get('X-Gateway-Responses-Mode'),'chat');
      assert.deepEqual(r.headers.get('X-Gateway-Responses-Warnings').split(', ').sort(), ['custom-grammar-not-enforced','encrypted-reasoning-unavailable','reasoning-history-omitted','reasoning-summary-best-effort']);
      assert.match(r.headers.get('Access-Control-Expose-Headers'),/X-Gateway-Responses-Warnings/i);
      assert.equal(calls.at(-1).body.reasoning_effort,'low'); assert.deepEqual(calls.at(-1).body.response_format,{type:'json_object'}); await r.text();
    }
  });
  await check('Workers AI preflight rejects unsupported forwarding options, distinguishes local metadata', async () => {
    const ai = { id:'ai', type:'workers-ai',transport:'workers_ai', enabled:true }; await seed([ai],[model('ai')]);
    let ran=0; env.AI={ async run(){ran++;return {response:'ok'};} };
    try {
      const bad=await call({input:'hi', parallel_tool_calls:false}); assert.equal(bad.status,400); assert.equal(ran,0); assert.equal(getCooldown('ai'),null);
      const r=await call({input:'hi',metadata:{name:'local'}}); assert.equal(r.headers.get('X-Gateway-Responses-Mode'),'workers-ai'); assert.equal(r.headers.get('X-Gateway-Responses-Warnings'),'metadata-local-only'); assert.deepEqual((await r.json()).metadata,{name:'local'});
    } finally {delete env.AI;}
  });
  await check('Idle timeout persists via admin and terminates committed native/Chat streams without a second model', async () => {
    for (const [protocol, worker] of [['responses',gateway],['chat',bundledGateway]]) {
      env.KV = new KV(); await seed([provider('a',protocol),provider('b')],[model('a'),model('b')]);
      const saved=await admin('settings/save',{settings:{responsesStreamIdleMs:1}}); assert.equal(saved.status,200); assert.equal(saved.data.settings.responsesStreamIdleMs,3000);
      const reread=await admin('settings/save',{settings:{trackUsage:true}}); assert.equal(reread.data.settings.responsesStreamIdleMs,3000);
      let cancelled=0;
      const text=protocol==='chat'?'data: '+JSON.stringify(delta({content:'partial'}))+'\n\n':'data: {"type":"response.output_text.delta","delta":"partial"}\n\n';
      upstream=()=>new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode(text));},cancel(){cancelled++;}}),{headers:{'content-type':'text/event-stream'}});
      const before=calls.length, list=await events(await call({input:'hi',stream:true},{worker,signal:AbortSignal.timeout(8000)}));
      assert.equal(list.at(-1).type,'response.failed'); assert.equal(list.at(-1).response.error.code,'responses_stream_idle_timeout'); assert.ok(list.some(e=>e.delta==='partial'));
      assert.equal(cancelled,1); assert.equal(calls.length,before+1);
    }
  });
  await check('Terminal native event, client signal abort and response size limits release original readers', async () => {
    for (const action of ['terminal','abort','oversize-native','oversize-chat']) {
      const proto=action==='oversize-chat'?'chat':'responses'; await seed([provider('a',proto)],[model('a')],{peekStreamErrors:false}); let cancelled=0, raw;
      upstream=()=>new Response(new ReadableStream({start(c){raw=c;c.enqueue(new TextEncoder().encode(proto==='chat'?'data: '+JSON.stringify(delta({content:'partial'}))+'\n\n':'data: {"type":"response.output_text.delta","delta":"partial"}\n\n'));},cancel(){cancelled++;}}),{headers:{'content-type':'text/event-stream'}});
      const ac=new AbortController(), r=await call({input:'hi',stream:true},{signal:ac.signal}), reader=r.body.getReader(); const first=await reader.read();assert.equal(first.done,false);
      if(action==='abort')ac.abort();
      else if(action==='terminal')raw.enqueue(new TextEncoder().encode('data: {"type":"response.completed","response":{"status":"completed"}}\n\n'));
      else raw.enqueue(new TextEncoder().encode('data: '+JSON.stringify(proto==='chat'?delta({content:'x'.repeat(1048576)}):{type:'response.output_text.delta',delta:'x'.repeat(8388608)})+'\n\n'));
      let text=new TextDecoder().decode(first.value); const stop=setTimeout(()=>ac.abort(),2000);
      try { for (;;) { const v=await reader.read(); if(v.done) break; text+=new TextDecoder().decode(v.value); } } finally {clearTimeout(stop);}
      if(action==='terminal'){assert.match(text,/response.completed/);assert.equal(ac.signal.aborted,false);}
      else if(action==='abort')assert.doesNotMatch(text,/response.failed/);
      else assert.match(text,/response.failed/);
      await new Promise(resolve=>setImmediate(resolve)); assert.equal(cancelled,1);
    }
  });
  await check('Idle watchdog resets on upstream bytes, does not charge downstream pauses, releases once at EOF', async () => {
    let source, released = 0;
    const raw = new Response(new ReadableStream({ start(c) { source = c; } }), { headers: { 'content-type': 'text/event-stream' } });
    const reader = watchResponsesBody(raw, undefined, 3000, () => released++).body.getReader();
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    await delay(3100); // No outstanding read: downstream backpressure is not idle time.
    for (const byte of [65, 66]) {
      const pending = reader.read(); await delay(1600); source.enqueue(Uint8Array.of(byte));
      assert.deepEqual((await pending).value, Uint8Array.of(byte));
    }
    source.close(); assert.equal((await reader.read()).done, true); assert.equal(released, 1); assert.equal(raw.body.locked, false);
  });
  console.log(`Responses client: ${passed} groups passed; all upstream and AI calls mocked.`);
} finally { globalThis.fetch = originalFetch; }
