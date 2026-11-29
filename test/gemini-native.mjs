import assert from 'node:assert/strict';
import gateway from '../src/index.js';
import pages from '../dist/_worker.js';
import { createSession, hashApiKey } from '../src/lib/auth.js';
import { DEFAULT_SETTINGS, saveConfig, saveKeys } from '../src/lib/config.js';
import { runChain } from '../src/lib/proxy.js';
import { geminiChatStream, invokeGemini } from '../src/lib/gemini.js';
import { buildFetchChat } from '../src/agent/lib/fetchchat.js';

const encoder = new TextEncoder();
const geminiOrigin = 'https://generativelanguage.googleapis.com';
const fakeUpstreamKey = 'mock-google-api-key-not-a-credential';
const key = 'sk-gw-gemini-local';
const privateMarker = 'private upstream key or content';
const message = { role: 'user', content: 'hello' };
const messages = [message];
const usage = { promptTokenCount: 12, candidatesTokenCount: 7, cachedContentTokenCount: 2, thoughtsTokenCount: 3, totalTokenCount: 22 };
const frame = (text, finishReason, usageMetadata) => ({ candidates: [{ index: 0,
  ...(text != null ? { content: { role: 'model', parts: [{ text }] } } : {}), ...(finishReason ? { finishReason } : {}) }], ...(usageMetadata ? { usageMetadata } : {}) });
const chatSse = (v) => 'data: ' + JSON.stringify(v) + '\r\n\r\n';
const chatUsage = { prompt_tokens: 12, completion_tokens: 10, total_tokens: 22,
  prompt_tokens_details: { cached_tokens: 2 }, completion_tokens_details: { reasoning_tokens: 3 } };
class GeminiTestKV {
  records = new Map();
  async get(id, opts) {
    const value = this.records.get(id);
    return value == null ? null : opts?.type === 'json' ? JSON.parse(value) : value;
  }
  async put(id, value) { this.records.set(id, String(value)); }
}

let tested = 0;
const check = async (label, fn) => { await fn(); console.log('  ✓ ' + label); tested++; };
const originalFetch = globalThis.fetch;
try {
  for (const [name, worker] of [['source', gateway], ['Pages', pages]]) {
    const env = { KV: new GeminiTestKV(), admin_password: 'local-gemini-test', SILENCE_ERRORS: '1', url: 'off' };
    const ctx = { waitUntil(promise) { void promise; } };
    const cookie = 'gw_session=' + encodeURIComponent(await createSession(env));
    const lookups = [], calls = [], compatibility = [];
    let generation = () => Response.json(frame('hello from Gemini', 'STOP', usage));
    globalThis.fetch = async (rawUrl, settings) => {
      const url = new URL(rawUrl);
      if (url.origin === 'https://compat.invalid') {
        const headers = new Headers(settings.headers);
        assert.equal(headers.get('x-goog-api-key'), null);
        assert.equal(headers.get('authorization'), 'Bearer compat-key');
        compatibility.push({ url, body: JSON.parse(settings.body) });
        return Response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'compatibility reply' } }] });
      }
      assert.equal(url.origin, geminiOrigin);
      assert.equal(settings.redirect, 'manual');
      assert.ok(!url.searchParams.has('key'));
      const headers = new Headers(settings.headers);
      assert.equal(headers.get('x-goog-api-key'), fakeUpstreamKey);
      for (const header of ['authorization', 'x-unexpected', 'user-agent']) assert.equal(headers.get(header), null);
      if (url.pathname === '/v1beta/models') {
        assert.ok(!settings.method || settings.method === 'GET');
        const token = url.searchParams.get('pageToken');
        lookups.push(token);
        return token ? Response.json({ models: [{ name: 'models/gemini-fixture-b', supportedGenerationMethods: ['generateContent'] }] })
          : Response.json({ nextPageToken: 'next+/=', models: [
            { name: 'models/gemini-fixture-a', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 1048576 },
            { name: 'models/fixture-embedding', supportedGenerationMethods: ['embedContent'] },
            { name: 'models/wrong/path', supportedGenerationMethods: ['generateContent'] },
          ] });
      }
      const stream = url.pathname.endsWith(':streamGenerateContent');
      assert.match(url.pathname, /^\/v1beta\/models\/gemini-fixture-a:(?:streamGenerateContent|generateContent)$/);
      assert.equal(url.searchParams.get('alt'), stream ? 'sse' : null);
      assert.equal(headers.get('accept'), stream ? 'text/event-stream' : 'application/json');
      assert.equal(settings.method, 'POST');
      const body = JSON.parse(settings.body);
      assert.equal(body.model, undefined);
      calls.push({ url, body, stream });
      return generation({ stream, url, body, signal: settings.signal });
    };
    const call = (path, body, options = {}) => worker.fetch(new Request('https://gateway.invalid' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(path.startsWith('/admin/') ? { cookie } : { 'x-api-key': key }) },
      body: JSON.stringify(body), ...options,
    }), env, ctx);
    const admin = async (path, body, status = 200) => {
      const result = await call('/admin/api/' + path, body || {});
      assert.equal(result.status, status, path);
      return result.json();
    };
    const setting = (settings) => admin('settings/save', { settings });
    const chat = (body = {}, options) => call('/v1/chat/completions', { model: 'native-text', messages, ...body }, options);
    const counts = (res, http, skipped = 0) => assert.deepEqual(
      ['Upstream-HTTP-Calls', 'Workers-AI-Runs', 'Skipped-Candidates'].map(label => res.headers.get('X-Gateway-' + label)), [http, 0, skipped].map(String));
    const code = async (res, status, value) => { assert.equal(res.status, status); assert.equal((await res.json()).error.code, value); };
    await saveConfig(env, { providers: [], models: [], defaultModel: '', settings: { ...DEFAULT_SETTINGS, trackUsage: false, cooldownSeconds: 0, upstreamClientProfile: 'gemini-cli', strictModelRouting: true } });
    await saveKeys(env, [{ id: 'gemini-' + name, name: 'test', hash: await hashApiKey(key), enabled: true }]);
    let native, compatible, selected;
    await check(name + ': save, public config masking, catalog pagination, import and model ID validation', async () => {
      native = (await admin('providers/save', { provider: { type: 'gemini-native', apiKey: fakeUpstreamKey, baseUrl: 'https://untrusted.invalid/v1', authStyle: 'custom', extraHeaders: { 'X-Unexpected': 'do-not-send' } } })).provider;
      assert.equal(native.baseUrl, geminiOrigin + '/v1beta');
      assert.equal(native.protocol, 'gemini-native');
      assert.equal(native.authStyle, 'x-goog-api-key');
      assert.doesNotMatch(JSON.stringify(native), new RegExp(fakeUpstreamKey));
      compatible = (await admin('providers/save', { provider: { type: 'gemini', baseUrl: 'https://compat.invalid/v1beta/openai', apiKey: 'compat-key' } })).provider;
      assert.equal(compatible.protocol, 'chat');
      const beforeModeSwitch = [lookups.length, calls.length, compatibility.length];
      await admin('providers/save', { provider: { id: compatible.id, type: 'gemini-native' } }, 400);
      await admin('providers/save', { provider: { id: native.id, type: 'gemini', protocol: 'chat', baseUrl: 'https://compat.invalid/v1beta/openai' } }, 400);
      await admin('providers/discover', { id: compatible.id, provider: { type: 'gemini-native' } }, 400);
      assert.deepEqual([lookups.length, calls.length, compatibility.length], beforeModeSwitch);
      const discovered = await admin('providers/discover', { id: native.id });
      assert.deepEqual(lookups, [null, 'next+/=']);
      assert.deepEqual(discovered.models.map(m => [m.id, m.kind, m.contextWindow, m.contextWindowSource]), [
        ['gemini-fixture-a', 'chat', 1048576, 'upstream'], ['gemini-fixture-b', 'chat', 128000, 'default'],
      ]);
      assert.equal(calls.length, 0);
      await admin('models/add', { providerId: native.id, models: [{ id: 'models/../../m' }] }, 400);
      const opts = { providerId: native.id, models: [{ ...discovered.models[0], id: 'models/gemini-fixture-a', alias: 'native-text' }] };
      selected = (await admin('models/add', opts)).models[0];
      assert.equal((await admin('models/add', { providerId: native.id, models: [{ id: 'gemini-fixture-a' }] })).added, 0);
      await admin('models/add', { providerId: compatible.id, models: [{ id: 'gemini-on-compat', alias: 'compat-text' }] });
      const state = await admin('state');
      assert.equal(state.config.providers.find(p => p.id === native.id).protocol, 'gemini-native');
      const exported = await admin('export', { includeSecrets: true });
      assert.ok(exported.config?.providers.some(p => p.id === native.id && p.protocol === 'gemini-native'));
      await admin('import', { config: exported.config });
      assert.equal((await admin('state')).config.providers.find(p => p.id === native.id).protocol, 'gemini-native');
    });
    await check(name + ': Chat/text, Anthropic and stateless Responses use one native request each', async () => {
      const res = await chat({ messages: [{ role: 'system', content: 'system' }, { role: 'developer', content: 'developer' }, message,
        { role: 'assistant', content: 'previous' }, { role: 'user', content: [{ type: 'text', text: 'again' }] }],
        max_completion_tokens: 77, stop: 'STOP', temperature: 0.3, top_p: 0.8, n: 1 });
      assert.equal(res.status, 200); counts(res, 1);
      const data = await res.json();
      assert.equal(data.model, 'native-text');
      assert.equal(decodeURIComponent(res.headers.get('X-Gateway-Provider')), native.name);
      assert.equal(data.choices[0].message.content, 'hello from Gemini');
      assert.deepEqual(data.usage, chatUsage);
      assert.deepEqual(calls.at(-1).body, { contents: [{ role: 'user', parts: [{ text: 'hello' }] }, { role: 'model', parts: [{ text: 'previous' }] },
        { role: 'user', parts: [{ text: 'again' }] }], systemInstruction: { parts: [{ text: 'system' }, { text: 'developer' }] },
        generationConfig: { maxOutputTokens: 77, temperature: 0.3, topP: 0.8, stopSequences: ['STOP'] } });
      const anthropic = await call('/v1/messages', { model: 'native-text', messages, system: 'anthropic', max_tokens: 64 });
      assert.equal(anthropic.status, 200); counts(anthropic, 1);
      assert.equal((await anthropic.json()).content[0].text, 'hello from Gemini');
      const responses = await call('/v1/responses', { model: 'native-text', input: 'reply', instructions: 'guide', reasoning: { summary: 'auto' } });
      assert.equal(responses.status, 200); counts(responses, 1);
      assert.equal(responses.headers.get('X-Gateway-Responses-Mode'), 'gemini');
      assert.match(responses.headers.get('X-Gateway-Responses-Warnings'), /gemini-reasoning-summary-unavailable/);
      const r = await responses.json();
      assert.equal(r.output[0].content[0].text, 'hello from Gemini');
      assert.equal(r.usage.output_tokens_details.reasoning_tokens, 3);
      assert.equal(calls.at(-1).body.systemInstruction.parts[0].text, 'guide');
    });
    await check(name + ': native and bridge SSE handle split UTF-8, comments, trailing usage and stop without waiting for EOF', async () => {
      let cancelled = 0;
      const first = { candidates: [{ content: { parts: [{ text: 'hide thought', thought: true }, { text: '你好', thoughtSignature: 'hide opaque signature' }] } }] };
      generation = () => {
        const payload = encoder.encode(': ping\r\n\r\n' + chatSse(first) + chatSse(frame(' world')) + chatSse(frame(null, 'STOP')) + chatSse({ usageMetadata: usage }));
        const split = payload.findIndex(b => b === 228) + 1;
        return new Response(new ReadableStream({ start(c) { c.enqueue(payload.slice(0, split)); c.enqueue(payload.slice(split)); }, cancel() { cancelled++; } }),
          { headers: { 'Content-Type': 'text/event-stream' } });
      };
      const result = await chat({ stream: true });
      assert.equal(result.status, 200); counts(result, 1);
      const content = (await result.text()).split('\n\n').filter(x => x.startsWith('data: ')).map(x => x.slice(6));
      assert.equal(content.pop(), '[DONE]');
      const chunks = content.map(JSON.parse);
      assert.equal(chunks.map(x => x.choices[0]?.delta.content || '').join(''), '你好 world');
      assert.equal(chunks.at(-2).choices[0].finish_reason, 'stop');
      assert.deepEqual(chunks.at(-1).usage, chatUsage);
      assert.doesNotMatch(JSON.stringify(chunks), /hide/);
      const response = await call('/responses', { model: 'native-text', input: 'reply', stream: true });
      counts(response, 1);
      const text = await response.text();
      assert.match(text, /event: response.completed/);
      assert.match(text, /你好 world/);
      assert.match(text, /"input_tokens":12/);
      assert.equal(cancelled, 2);
    });
    await check(name + ': tool/state/multimodal requests reject locally; compatible fallback can use the remaining slot', async () => {
      const before = calls.length;
      const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' }, strict: true } }];
      for (const params of [{ tools }, { reasoning_effort: 'high' }, { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://images.invalid/x' } }] }] },
        { response_format: { type: 'json_object' } }]) {
        const res = await chat(params); counts(res, 0, 1);
        await code(res, 400, 'gemini_request_unsupported');
      }
      await code(await call('/responses', { model: 'native-text', input: 'reply', previous_response_id: 'resp_old' }), 400, 'unsupported_responses_request');
      await code(await call('/v1/completions', { model: 'native-text', prompt: 'hello' }), 400, 'gemini_request_unsupported');
      assert.equal((await call('/v1beta/models/gemini-fixture-a:generateContent', { contents: [] })).status, 404);
      await code(await call('/v1/images/generations', { prompt: 'a cat', model: 'native-text' }), 400, 'incompatible_image_model');
      assert.deepEqual((await admin('state')).cooldown, []);
      await setting({ strictModelRouting: false, maxAttempts: 1 });
      const fallback = await chat({ tools }); counts(fallback, 1, 1);
      assert.equal(fallback.headers.get('X-Gateway-Model'), 'compat-text');
      assert.equal((await fallback.json()).choices[0].message.content, 'compatibility reply');
      assert.equal(calls.length, before);
      assert.equal(compatibility.at(-1).url.pathname, '/v1beta/openai/chat/completions');
      assert.deepEqual(compatibility.at(-1).body.tools, tools);
    });
    await check(name + ': HTTP/first-frame failures can fall back; midstream failure never replays', async () => {
      await setting({ strictModelRouting: false, maxAttempts: 2 });
      generation = () => Response.json({ error: { message: privateMarker } }, { status: 429 });
      const failed = await chat(); counts(failed, 2);
      assert.equal(failed.headers.get('X-Gateway-Model'), 'compat-text');
      assert.doesNotMatch(await failed.text(), new RegExp(privateMarker));
      generation = () => new Response(chatSse({ error: { message: privateMarker } }), { headers: { 'Content-Type': 'text/event-stream' } });
      const firstFailed = await call('/v1/responses', { model: 'native-text', input: 'reply', stream: true }); counts(firstFailed, 2);
      assert.equal(firstFailed.headers.get('X-Gateway-Model'), 'compat-text');
      assert.match(await firstFailed.text(), /event: response.completed/);
      const fallbacks = compatibility.length;
      generation = () => new Response(chatSse(frame('partial')) + chatSse({ error: { message: privateMarker } }), { headers: { 'Content-Type': 'text/event-stream' } });
      const mid = await call('/v1/responses', { model: 'native-text', input: 'reply', stream: true }); counts(mid, 1);
      const text = await mid.text();
      assert.match(text, /partial/); assert.match(text, /event: response.failed/);
      assert.doesNotMatch(text, /response.completed|private upstream/);
      assert.equal(compatibility.length, fallbacks);
    });
    await check(name + ': length/filter response and confirmed admin model probe', async () => {
      await setting({ strictModelRouting: true });
      generation = () => Response.json(frame('', 'MAX_TOKENS'));
      const length = await call('/v1/responses', { model: 'native-text', input: 'reply' });
      assert.equal((await length.json()).incomplete_details.reason, 'max_output_tokens');
      generation = () => Response.json({ promptFeedback: { blockReason: 'SAFETY', blockReasonMessage: privateMarker } });
      const block = await chat();
      const blocked = await block.json();
      assert.equal(blocked.choices[0].finish_reason, 'content_filter');
      assert.equal(blocked.usage, undefined);
      assert.doesNotMatch(JSON.stringify(blocked), new RegExp(privateMarker));
      const before = calls.length;
      assert.ok((await admin('providers/test', { id: native.id })).ok);
      assert.equal((await admin('models/test', { id: selected.id }, 400)).error.code, 'inference_confirmation_required');
      assert.equal(calls.length, before);
      generation = () => Response.json(frame('OK', 'STOP', usage));
      assert.ok((await admin('models/test', { id: selected.id, confirmInference: true })).ok);
      assert.equal(calls.length, before + 1);
    });
    await check(name + ': gateway metering keeps provider token counts for both response modes', async () => {
      await setting({ trackUsage: true });
      generation = ({ stream }) => stream
        ? new Response(chatSse(frame('count once', 'STOP', usage)), { headers: { 'Content-Type': 'text/event-stream' } })
        : Response.json(frame('count once', 'STOP', usage));
      const json = await chat();
      assert.equal((await json.json()).usage.completion_tokens, 10);
      const sse = await call('/v1/responses', { model: 'native-text', input: 'count once', stream: true });
      assert.match(await sse.text(), /event: response.completed/);
      await admin('usage/flush');
      const totals = (await admin('state')).usage.totals;
      assert.equal(totals.calls, 2);
      assert.equal(totals.prompt, 24);
      assert.equal(totals.completion, 20);
      assert.equal(totals.estimatedCalls, 0);
      await setting({ trackUsage: false });
    });
    if (name === 'source') await check('combined Agent direct transport: text success, unsupported strict tool turns fail before calling', async () => {
      let attempts = 0, tokenBudget = 1;
      generation = () => { attempts++; return new Response(chatSse(frame('hello agent', 'STOP', usage)), { headers: { 'Content-Type': 'text/event-stream' } }); };
      const fetchChat = buildFetchChat(env, { model: 'native-text' });
      const budget = { get remaining() { return tokenBudget; }, consume() { tokenBudget--; } };
      const reply = await fetchChat({ messages, budget });
      assert.equal(reply.content, 'hello agent');
      assert.deepEqual(reply.usage, { prompt: 12, completion: 10, cached: 2 });
      await assert.rejects(fetchChat({ messages, tools: [{ type: 'function', function: { name: 'read_file', strict: true } }] }), e => e.code === 'gemini_request_unsupported' && !e.retryable);
      assert.equal(attempts, 1);
      assert.equal(tokenBudget, 0);
    });
  }
  await check('Gemini native SSE releases resources on idle, cancellation and truncated EOF', async () => {
    const envelope = { id: 'test', model: 'gemini-fixture-a' };
    const wait = () => {
      let stopped = false;
      const body = new ReadableStream({ cancel() { stopped = true; } });
      return { body, get stopped() { return stopped; } };
    };
    const stalled = wait();
    const idle = await new Response(geminiChatStream(stalled.body, envelope, { idleMs: 12 })).text();
    assert.match(idle, /gemini_stream_idle_timeout/);
    assert.ok(stalled.stopped && !stalled.body.locked);
    const cancelled = wait();
    const ctl = new AbortController();
    const reading = new Response(geminiChatStream(cancelled.body, envelope, { signal: ctl.signal })).text();
    ctl.abort();
    await assert.rejects(reading, { name: 'AbortError' });
    assert.ok(cancelled.stopped && !cancelled.body.locked);
    const downstream = wait();
    await geminiChatStream(downstream.body, envelope).cancel('client closed');
    assert.ok(downstream.stopped && !downstream.body.locked);
    const oversized = new Response('data: ' + 'x'.repeat(1024 * 1024) + '\n\n').body;
    const rejected = await new Response(geminiChatStream(oversized, envelope)).text();
    assert.match(rejected, /gemini_stream_invalid/);
    assert.ok(!oversized.locked);
    const raw = new Response(chatSse(frame('partial')) + 'data: {').body;
    const truncated = await new Response(geminiChatStream(raw, envelope)).text();
    assert.match(truncated, /gemini_stream_incomplete/);
    assert.doesNotMatch(truncated, /\[DONE\]/);
  });
  await check('native header timeout, malformed model, and embedding guard never leak or dispatch the wrong endpoint', async () => {
    let fetches = 0;
    globalThis.fetch = async (_url, init) => { fetches++; return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error(privateMarker)), { once: true })); };
    const provider = { id: 'native', protocol: 'gemini-native', apiKey: fakeUpstreamKey, baseUrl: geminiOrigin + '/v1beta' };
    const model = { id: 'embedding', model: 'gemini-fixture-a', alias: 'embed', kind: 'embedding', providerId: provider.id };
    const embedding = await runChain({ config: { settings: DEFAULT_SETTINGS, providers: [provider], models: [model], defaultModel: model.id },
      env: {}, path: 'embeddings', body: { model: 'embed', input: 'data' }, embedding: true });
    assert.equal(embedding.attempts[0].code, 'embedding_request_unsupported');
    const guarded = await invokeGemini({ provider, model: { model: 'models/x?key=abc' }, path: 'chat/completions', body: { messages }, headerTimeoutMs: 10 });
    assert.ok(guarded.requestRejected);
    assert.equal(fetches, 0);
    const timed = await invokeGemini({ provider, model: { model: 'gemini-fixture-a' }, path: 'chat/completions', body: { messages }, headerTimeoutMs: 12 });
    assert.equal(timed.code, 'gemini_header_timeout');
    assert.doesNotMatch(timed.error, new RegExp(privateMarker));
    assert.equal(fetches, 1);
  });
} finally { globalThis.fetch = originalFetch; }
console.log(`Gemini native transport: ${tested} groups passed`);
