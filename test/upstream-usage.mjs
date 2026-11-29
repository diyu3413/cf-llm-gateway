import assert from 'node:assert/strict';
import { runChain, chainFailureResponse } from '../src/lib/proxy.js';
import { DEFAULT_SETTINGS } from '../src/lib/config.js';

const realFetch = globalThis.fetch;
let serial = 0;
let calls = [];
let respond;
const success = () => new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
function setup(provider = {}) {
  const id = 'usage-provider-' + ++serial;
  calls = [];
  return {
    providers: [{ id, baseUrl: 'https://upstream.example/v1', enabled: true, ...provider }],
    models: [{ id: 'm-' + serial, providerId: id, model: 'upstream-model', alias: 'chat', enabled: true, kind: 'chat' }],
    settings: { ...DEFAULT_SETTINGS, peekStreamErrors: false, cooldownSeconds: 0 },
    defaultModel: 'm-' + serial,
  };
}
async function invoke(config, body = {}, extra = {}) {
  const result = await runChain({ config, env: {}, path: 'chat/completions', body: { model: 'chat', stream: true, messages: [{ role: 'user', content: 'hello' }], ...body }, ...extra });
  if (result.body) await new Response(result.body).text();
  return result;
}
try {
  globalThis.fetch = async (url, init) => {
    calls.push(JSON.parse(init.body));
    return respond ? respond(calls.length) : success();
  };
  let config = setup();
  assert.equal((await invoke(config)).ok, true);
  assert.deepEqual(calls[0].stream_options, { include_usage: true });

  config = setup();
  await invoke(config, { stream: false });
  assert.equal(calls[0].stream_options, undefined);
  config = setup({ streamUsage: false });
  await invoke(config);
  assert.equal(calls[0].stream_options, undefined);
  config = setup();
  await invoke(config, { stream_options: { include_usage: false } });
  assert.deepEqual(calls[0].stream_options, { include_usage: false });
  config = setup(); config.models[0].dropParams = ['stream_options'];
  await invoke(config);
  assert.equal(calls[0].stream_options, undefined);

  config = setup();
  respond = (n) => n === 1 ? new Response('{"error":{"message":"Unsupported parameter: stream_options"}}', { status: 400 }) : success();
  assert.equal((await invoke(config)).ok, true);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].stream_options, { include_usage: true });
  assert.equal(calls[1].stream_options, undefined);
  calls = []; respond = null;
  await invoke(config);
  assert.equal(calls[0].stream_options, undefined);

  config = setup();
  respond = () => new Response('invalid max_tokens', { status: 400 });
  assert.equal((await invoke(config)).ok, false);
  assert.equal(calls.length, 1);
  config = setup();
  respond = () => new Response('Unsupported stream_options', { status: 400 });
  assert.equal((await invoke(config, { stream_options: { include_usage: true } })).ok, false);
  assert.equal(calls.length, 1);

  config = setup(); respond = null;
  const budget = { remaining: 1, consume() {
    if (this.remaining <= 0) { const e = new Error('budget exhausted'); e.code = 'subrequest_budget_exhausted'; throw e; }
    this.remaining--;
  } };
  await invoke(config, {}, { budget });
  assert.equal(budget.remaining, 0);
  calls = [];
  assert.equal((await invoke(config, {}, { budget })).reason, 'subrequest_budget_exhausted');
  assert.equal(calls.length, 0);
  const stopped = new AbortController(); stopped.abort();
  assert.equal((await invoke(config, {}, { signal: stopped.signal })).reason, 'aborted');
  assert.equal(calls.length, 0);

  const failure = chainFailureResponse({ reason: 'all_failed', attempts: [{ model: 'chat', status: 401, error: 'secret-key internal.example.com private body' }] });
  const text = await failure.text();
  assert.ok(!text.includes('secret-key') && !text.includes('internal.example.com'));
  assert.equal(JSON.parse(text).error.details[0].status, 401);
  console.log('✓ upstream usage: injection, opt-out, parameter-specific retry, budget, cancellation, failure redaction');
} finally {
  globalThis.fetch = realFetch;
}
