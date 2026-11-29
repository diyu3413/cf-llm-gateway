// Offline contract tests: official Chat/legacy SSE and shape/data fixtures; no real binding.
import assert from 'node:assert/strict';
import { invokeWorkersAI, classifyWorkersAIError } from '../src/lib/workers-ai.js';
import { runChain } from '../src/lib/proxy.js';
import { clearAllFailures } from '../src/lib/chain.js';
import { meterBody } from '../src/lib/usage.js';
import { DEFAULT_SETTINGS } from '../src/lib/config.js';

let passed = 0;
async function check(name, fn) { await fn(); passed++; console.log('  ✓ ' + name); }
const encoder = new TextEncoder();
const native = { id: 'ai', name: 'Native', type: 'workers-ai', transport: 'workers_ai', enabled: true };
const http = { id: 'http', name: 'HTTP', transport: 'http', baseUrl: 'https://upstream.invalid/v1', apiKey: 'test', enabled: true };
const model = (id = 'chat', extra = {}) => ({ id, alias: id, providerId: 'ai', model: '@cf/google/gemma-4-26b-a4b-it', kind: 'chat', enabled: true, caps: { tools: true }, ...extra });
const body = (extra = {}) => ({ messages: [{ role: 'user', content: '你好' }], ...extra });
const completion = (content = 'hello', extra = {}) => ({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], ...extra });
const tools = [{ type: 'function', function: { name: 'workspace_read', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }];
const stream = (parts, onCancel) => new ReadableStream({ start(c) { parts.forEach((part) => c.enqueue(typeof part === 'string' ? encoder.encode(part) : part)); c.close(); }, cancel: onCancel });
const sse = (event) => 'data: ' + JSON.stringify(event) + '\n\n';
const env = (run) => ({ AI: { run } });
const invoke = (run, extra = {}) => invokeWorkersAI({ env: env(run), model: model(), path: 'chat/completions', body: body(), ...extra });
const cfg = (models, extra = {}) => ({ providers: [native, http], models, defaultModel: models[0].id, settings: { ...DEFAULT_SETTINGS, maxAttempts: 6, cooldownSeconds: 0, peekStreamErrors: false, ...extra } });

await check('OpenAI choices, refusal, reasoning and actual zero usage are preserved', async () => {
  let input, options;
  const r = await invoke(async (_, value, opts) => { input = value; options = opts; return { choices: [{ message: { content: '', refusal: 'no', reasoning_content: 'thought' }, finish_reason: 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0 } }; });
  const value = await r.res.json();
  assert.equal(value.choices[0].message.refusal, 'no');
  assert.equal(value.choices[0].message.reasoning_content, 'thought');
  assert.equal(value.usage.total_tokens, 0);
  assert.equal(input.messages[0].content, '你好');
  assert.equal(input.stream, false);
  assert.equal(options.rejectIfBusy, true);
  assert.ok(options.signal instanceof AbortSignal);
});
await check('Legacy response and tool results normalize to complete OpenAI calls', async () => {
  const r = await invoke(async () => ({ response: '', tool_calls: [{ name: 'workspace_read', arguments: { path: 'a.md' } }] }));
  const value = await r.res.json();
  assert.equal(value.choices[0].finish_reason, 'tool_calls');
  const call = value.choices[0].message.tool_calls[0];
  assert.ok(call.id); assert.equal(call.function.arguments, '{"path":"a.md"}');
  assert.equal(Object.hasOwn(value, 'usage'), false);
});
await check('Tool round requests nonstream atomically, preserves history and emits valid SSE', async () => {
  let input;
  const history = [{ role: 'assistant', content: null, tool_calls: [{ id: 'old', function: { name: 'workspace_read', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'old', content: 'text' }];
  const r = await invoke(async (_, value) => { input = value; return { choices: [{ message: { content: null, tool_calls: [{ id: 'new', function: { name: 'workspace_read', arguments: '{"path":"b.md"}' } }] }, finish_reason: 'tool_calls' }] }; }, { body: body({ messages: history, stream: true, tools }) });
  const text = await r.res.text();
  assert.equal(input.stream, false); assert.equal(input.tools[0].function.name, 'workspace_read');
  assert.equal(input.messages[1].tool_call_id, 'old');
  assert.match(text, /"finish_reason":"tool_calls"/); assert.match(text, /\[DONE\]/);
});
await check('Explicit legacy schema is sent once without probing alternatives', async () => {
  let count = 0;
  const r = await invoke(async (_, input) => { count++; assert.equal(input.tools[0].name, 'workspace_read'); assert.equal(input.tools[0].function, undefined); return { response: 'done' }; }, { model: model('legacy', { nativeToolsFormat: 'legacy' }), body: body({ tools }) });
  assert.ok(r.res); assert.equal(count, 1);
});
for (const [name, payload] of [
  ['missing arguments', { response: '', tool_calls: [{ name: 'bad' }] }],
  ['null arguments', { response: '', tool_calls: [{ name: 'bad', arguments: null }] }],
  ['array arguments', { response: '', tool_calls: [{ name: 'bad', arguments: [] }] }],
  ['incomplete JSON', { choices: [{ message: { tool_calls: [{ id: 'x', function: { name: 'bad', arguments: '{' } }] }, finish_reason: 'tool_calls' }] }],
  ['truncated tool output', { choices: [{ message: { tool_calls: [{ id: 'x', function: { name: 'bad', arguments: '{}' } }] }, finish_reason: 'length' }] }],
  ['missing call', { choices: [{ message: { content: '' }, finish_reason: 'tool_calls' }] }],
  ['missing message', { choices: [{}] }],
]) await check('Reject ' + name + ' before exposing a successful tool response', async () => {
  const r = await invoke(async () => payload); assert.equal(r.res, undefined); assert.match(r.code, /^workers_ai_/);
});
for (const messages of [
  [{ role: 'tool', content: 'orphan' }],
  [{ role: 'tool', tool_call_id: 'missing', content: 'orphan' }],
  [{ role: 'assistant', content: '', tool_calls: [{ id: 'x', function: { name: 'f', arguments: '{}' } }] }],
  [{ role: 'assistant', content: '', tool_calls: [{ function: { name: 'f', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'x', content: 'orphan' }],
]) await check('Reject invalid tool history without inference: ' + passed, async () => {
  let calls = 0; const r = await invoke(async () => { calls++; return completion(); }, { body: body({ messages }) });
  assert.equal(calls, 0); assert.match(r.code, /tool_history/);
});
await check('Unknown tool capability, image input and unsupported parameters do not run inference', async () => {
  let count = 0; const run = async () => { count++; return completion(); };
  for (const extra of [
    { model: model('unknown', { caps: {} }), body: body({ tools }) },
    { body: body({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://image.invalid' } }] }] }) },
    { body: body({ stop: ['end'] }) }, { body: body({ n: 2 }) },
    { body: body({ max_tokens: 1, max_completion_tokens: 2 }) },
  ]) { const r = await invoke(run, extra); assert.ok(r.error); }
  assert.equal(count, 0);
});
await check('Token limit and tool_choice are forwarded, busy setting is explicit', async () => {
  const r = await invoke(async (_, input, options) => { assert.equal(input.max_completion_tokens, 23); assert.equal(input.tool_choice, 'required'); assert.equal(options.rejectIfBusy, false); return completion(); }, { body: body({ max_completion_tokens: 23, tools, tool_choice: 'required' }), rejectIfBusy: false });
  assert.ok(r.res);
});
await check('Modern SSE preserves final content, split UTF8, reasoning and usage after finish', async () => {
  const text = sse({ choices: [{ delta: { content: '你好', reasoning_content: '思考' }, finish_reason: 'stop' }] }) + sse({ choices: [], usage: { prompt_tokens: 4, completion_tokens: 2 } }) + 'data: [DONE]\r\n\r\n';
  const bytes = encoder.encode(text), parts = Array.from(bytes, (v) => Uint8Array.of(v));
  const r = await invoke(async () => stream(parts), { body: body({ stream: true }) });
  const out = await r.res.text();
  assert.match(out, /你好/); assert.match(out, /思考/); assert.match(out, /"prompt_tokens":4/);
  assert.equal((out.match(/\[DONE\]/g) || []).length, 1);
});
await check('Legacy CRLF and final unterminated record support EOF', async () => {
  const r = await invoke(async () => stream(['data: {"response":"he', 'llo"}\r\n\r\ndata: {"response":"!"}']), { body: body({ stream: true }) });
  const out = await r.res.text(); assert.match(out, /hello/); assert.match(out, /"content":"!"/); assert.match(out, /\[DONE\]/);
});
for (const [name, parts, code] of [
  ['partial modern output', [sse({ choices: [{ delta: { content: 'partial' } }] })], 'incomplete_stream'],
  ['malformed JSON', ['data: {bad}\n\n'], 'invalid_sse'],
  ['partial tool', [sse({ choices: [{ delta: { tool_calls: [{ function: { name: 'delete' } }] } }] })], 'unexpected_tool_stream'],
  ['oversized record', ['data: ' + 'x'.repeat(1_048_576)], 'sse_too_large'],
  ['upstream error', [sse({ error: { code: 3036, message: 'secret https://private.invalid' } })], 'quota_exhausted'],
]) await check('Stream ' + name + ' returns safe failure without DONE', async () => {
  const r = await invoke(async () => stream(parts), { body: body({ stream: true }) });
  const out = await r.res.text(); assert.match(out, new RegExp(code)); assert.doesNotMatch(out, /\[DONE\]|private\.invalid|secret/);
});
for (const nested of [true, false]) await check('Embeddings shape/data converts ' + (nested ? 'official nested rows' : 'flat legacy rows'), async () => {
  const r = await invoke(async (_, input) => { assert.deepEqual(input.text, ['one', 'two']); return { shape: [2, 2], data: nested ? [[0.1, 0.2], [0.3, 0.4]] : [0.1, 0.2, 0.3, 0.4] }; }, { model: model('embed', { kind: 'embedding' }), path: 'embeddings', body: { input: ['one', 'two'], encoding_format: 'float' } });
  const value = await r.res.json(); assert.deepEqual(value.data[1].embedding, [0.3, 0.4]); assert.equal(Object.hasOwn(value, 'usage'), false);
});
for (const value of [{ shape: [1, 2], data: [[1, '2']] }, { shape: [2, 2], data: [[1, 2]] }, { shape: [1, 2], data: [[1, Infinity]] }]) await check('Malformed embedding rows are rejected: ' + passed, async () => {
  const r = await invoke(async () => value, { path: 'embeddings', body: { input: 'one' } }); assert.equal(r.code, 'workers_ai_invalid_embeddings');
});
await check('One budget debit per actual invocation; rejected budget never runs the model', async () => {
  let debits = 0, runs = 0;
  const r = await invoke(async () => { runs++; return completion(); }, { budget: { consume() { debits++; } } });
  assert.ok(r.res); assert.equal(runs, 1); assert.equal(debits, 1);
  const denied = await invoke(async () => { runs++; }, { budget: { consume() { debits++; throw Object.assign(new Error('private'), { code: 'subrequest_budget_exhausted' }); } } });
  assert.equal(denied.code, 'subrequest_budget_exhausted'); assert.equal(runs, 1);
});
await check('Pending binding that ignores abort still releases caller; late stream is cancelled', async () => {
  const controller = new AbortController(); let resolve, cancelled = false;
  const pending = invoke(async () => new Promise((r) => { resolve = r; }), { signal: controller.signal });
  await new Promise(setImmediate); controller.abort();
  const r = await pending; assert.equal(r.code, 'aborted');
  resolve(new ReadableStream({ cancel() { cancelled = true; } }));
  await new Promise(setImmediate); assert.equal(cancelled, true);
});
await check('Native full-result timeout is separate from HTTP first-response timeout', async () => {
  const r = await invoke(async () => new Promise(() => {}), { headerTimeoutMs: 200, inferenceTimeoutMs: 5 });
  assert.equal(r.code, 'workers_ai_timeout');
});
await check('Downstream cancellation aborts generation and cancels the raw stream', async () => {
  let signal, cancelled = 0;
  const r = await invoke(async (_, __, opts) => { signal = opts.signal; return new ReadableStream({ cancel() { cancelled++; } }); }, { body: body({ stream: true }) });
  const reader = r.res.body.getReader(); const read = reader.read(); await new Promise(setImmediate); await reader.cancel(); await read;
  assert.equal(signal.aborted, true); assert.equal(cancelled, 1);
});
await check('Idle raw stream times out and cancels instead of hanging', async () => {
  let cancelled = false;
  const r = await invoke(async () => new ReadableStream({ start(c) { c.enqueue(encoder.encode(sse({ response: 'partial' }))); }, cancel() { cancelled = true; } }), { body: body({ stream: true }), headerTimeoutMs: 30, streamIdleTimeoutMs: 5 });
  const out = await r.res.text(); assert.match(out, /workers_ai_timeout/); assert.doesNotMatch(out, /\[DONE\]/); assert.equal(cancelled, true);
});
for (const [code, expected] of [[3036, 'quota_exhausted'], [3040, 'busy'], [5035, 'paid_required'], [5028, 'model_retired'], [5016, 'authorization'], [5018, 'authorization'], [3041, 'authorization']]) await check('Cloudflare error ' + code + ' is safe and classified', async () => {
  const error = new Error(code + ': private account secret');
  assert.equal(classifyWorkersAIError(error).code, 'workers_ai_' + expected);
  const r = await invoke(async () => { throw error; });
  assert.equal(r.code, 'workers_ai_' + expected); assert.doesNotMatch(r.error, /private|secret/);
});
await check('Untrusted error codes/messages do not escape to clients', async () => {
  const r = await invoke(async () => { throw Object.assign(new Error('private credential'), { code: 'workers_ai_secret' }); });
  assert.equal(r.code, 'workers_ai_error'); assert.doesNotMatch(JSON.stringify(r), /credential|private/);
});
await check('Quota skips all remaining native candidates in this request but allows HTTP', async () => {
  clearAllFailures(); let runs = 0, debits = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => Response.json(completion('fallback'));
  try {
    const r = await runChain({ env: env(async () => { runs++; throw new Error('3036: private'); }), config: cfg([model('a'), model('b'), model('h', { providerId: 'http', model: 'http-model' })]), body: body(), path: 'chat/completions', budget: { remaining: 3, consume() { this.remaining--; debits++; } } });
    assert.equal(r.ok, true); assert.equal(r.model.id, 'h'); assert.equal(runs, 1); assert.equal(debits, 2); assert.equal(r.attempts.length, 2);
  } finally { globalThis.fetch = original; }
});
await check('A model-specific paid requirement can fall through to another native model', async () => {
  clearAllFailures(); let runs = 0;
  const r = await runChain({ env: env(async () => { if (++runs === 1) throw new Error('5035: private'); return completion('available'); }), config: cfg([model('paid'), model('free')]), body: body(), path: 'chat/completions' });
  assert.equal(r.ok, true); assert.equal(r.model.id, 'free'); assert.equal(runs, 2);
});
await check('HTTP failure can fall through to native; abort never invokes another candidate', async () => {
  clearAllFailures(); const original = globalThis.fetch;
  globalThis.fetch = async () => new Response('unavailable', { status: 503 });
  try {
    const r = await runChain({ env: env(async () => completion('native')), config: cfg([model('h', { providerId: 'http', model: 'http-model' }), model()]), body: body(), path: 'chat/completions' });
    assert.equal(r.model.id, 'chat');
    const controller = new AbortController(); controller.abort(); let count = 0;
    const stopped = await runChain({ env: env(async () => { count++; }), config: cfg([model(), model('next')]), body: body(), path: 'chat/completions', signal: controller.signal });
    assert.equal(stopped.reason, 'aborted'); assert.equal(count, 0);
  } finally { globalThis.fetch = original; }
});
await check('Returned error objects receive the same quota classification as thrown errors', async () => {
  const r = await invoke(async () => ({ error: { code: 3036, message: 'private' } }));
  assert.equal(r.code, 'workers_ai_quota_exhausted'); assert.doesNotMatch(r.error, /private/);
});
await check('Raw stream exceptions never expose untrusted error codes or messages', async () => {
  const r = await invoke(async () => new ReadableStream({ pull() { throw Object.assign(new Error('private credential'), { code: 'workers_ai_private' }); } }), { body: body({ stream: true }) });
  const out = await r.res.text(); assert.match(out, /workers_ai_stream_error/); assert.doesNotMatch(out, /private|credential|\[DONE\]/);
});
await check('Role-only events do not hide an early native quota error from fallback', async () => {
  clearAllFailures(); let runs = 0; const original = globalThis.fetch;
  globalThis.fetch = async () => Response.json(completion('http fallback'));
  try {
    const r = await runChain({ env: env(async () => { runs++; return stream([sse({ choices: [{ delta: { role: 'assistant', content: '' } }] }), sse({ error: { code: 3036, message: 'private' } })]); }), config: cfg([model('a'), model('b'), model('h', { providerId: 'http', model: 'http-model' })], { peekStreamErrors: true }), body: body({ stream: true }), path: 'chat/completions' });
    assert.equal(r.ok, true); assert.equal(r.model.id, 'h'); assert.equal(runs, 1);
  } finally { globalThis.fetch = original; }
});
await check('A stream failure retains reported usage for the existing meter', async () => {
  const r = await invoke(async () => stream([sse({ response: 'partial', usage: { prompt_tokens: 7, completion_tokens: 3 } }), sse({ error: { code: 3040 } })]), { body: body({ stream: true }) });
  let measured;
  const out = await new Response(meterBody(r.res.body, { stream: true, onDone(value) { measured = value; } })).text();
  assert.match(out, /workers_ai_busy/); assert.doesNotMatch(out, /\[DONE\]/);
  assert.deepEqual(measured.usage, { prompt: 7, completion: 3 });
});
console.log(`Workers AI contracts: ${passed} passed (all bindings mocked).`);
