// Exercise the public gateway and the deployed Pages bundle without network access.
import assert from 'node:assert/strict';
import source from '../src/index.js';
import bundle from '../dist/_worker.js';
import { createSession, hashApiKey } from '../src/lib/auth.js';
import { DEFAULT_SETTINGS, saveConfig, saveKeys } from '../src/lib/config.js';

class KV {
  values = new Map();
  async get(key, options) {
    const value = this.values.get(key);
    return value === undefined ? null : options?.type === 'json' ? JSON.parse(value) : value;
  }
  async put(key, value) { this.values.set(key, String(value)); }
}

const key = 'sk-gw-routing-tests-only';
const keyRecord = { id: 'routing-tests', name: 'Routing tests', hash: await hashApiKey(key), enabled: true };
const messages = [{ role: 'user', content: 'hello' }];
const delta = (content, finish_reason = null) => ({ choices: [{ index: 0, delta: content, finish_reason }] });
function streamReply() {
  const events = [delta({ role: 'assistant', content: 'hi' }), delta({}, 'stop')];
  return new Response(events.map(x => 'data: ' + JSON.stringify(x) + '\n\n').join('') + 'data: [DONE]\n\n', {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}
const trafficHeaders = ['X-Gateway-Upstream-HTTP-Calls', 'X-Gateway-Workers-AI-Runs', 'X-Gateway-Skipped-Candidates'];
function expectTraffic(response, http = 0, ai = 0, skipped = 0) {
  assert.deepEqual(trafficHeaders.map(name => response.headers.get(name)), [http, ai, skipped].map(String));
  const exposed = response.headers.get('Access-Control-Expose-Headers')?.toLowerCase().split(',').map(x => x.trim());
  for (const header of trafficHeaders) assert.ok(exposed?.includes(header.toLowerCase()), header);
}

const originalFetch = globalThis.fetch;
let passed = 0;
try {
  for (const [variant, worker] of [['source', source], ['pages', bundle]]) {
    const http = [], ai = [], pending = [];
    const env = {
      KV: new KV(), admin_password: 'gateway-routing-local-only', SILENCE_ERRORS: '1', url: 'off',
      AI: { async run(model, body) { ai.push({ model, body }); return { response: 'AI reply' }; } },
    };
    const providers = [
      { id: variant, type: 'custom', name: 'HTTP', protocol: 'chat', baseUrl: `https://${variant}.invalid/v1`, enabled: true },
      { id: 'ai', type: 'workers-ai', transport: 'workers_ai', name: 'AI', enabled: true },
      { id: 'off', type: 'custom', name: 'Disabled', enabled: false },
    ];
    // Legacy chat omits kind; the embedding is explicitly typed as before.
    const models = [
      { id: 'text', alias: 'text', model: 'upstream-text', providerId: variant, enabled: true },
      { id: 'vector', alias: 'vector', model: 'upstream-vector', providerId: variant, enabled: true, kind: 'embedding' },
      { id: 'ai-chat', alias: 'ai-chat', model: '@cf/test/chat', providerId: 'ai', enabled: true, kind: 'chat', caps: { text: true } },
      { id: 'disabled-source', alias: 'disabled-source', model: 'off-model', providerId: 'off', enabled: true, kind: 'chat' },
    ];
    const cookie = 'gw_session=' + encodeURIComponent(await createSession(env));
    const ctx = { waitUntil(promise) { pending.push(promise); } };
    const seed = (settings) => saveConfig(env, { providers, models, defaultModel: 'text', settings: { ...DEFAULT_SETTINGS, trackUsage: false, logErrors: false, cooldownSeconds: 0, ...settings } });
    await seed();
    await saveKeys(env, [keyRecord]);
    const call = (path, { method = 'POST', body, rawBody, headers, token = key } = {}) => worker.fetch(new Request('https://gateway.invalid' + path, {
      method, headers: { ...(token ? { 'x-api-key': token } : {}), ...(path.startsWith('/admin/api/') ? { cookie } : {}), 'Content-Type': 'application/json', ...headers },
      ...(rawBody === undefined ? (body === undefined ? {} : { body: JSON.stringify(body) }) : { body: rawBody, duplex: 'half' }),
    }), env, ctx);
    const state = async () => {
      const response = await call('/admin/api/state', { method: 'GET' });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get(trafficHeaders[0]), null);
      return response.json();
    };
    let failText = false;
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      assert.equal(new URL(url).hostname, `${variant}.invalid`);
      assert.equal(init.method, 'POST');
      const body = JSON.parse(init.body);
      http.push({ path, body });
      if (failText) return Response.json({ error: { message: 'unavailable' } }, { status: 503 });
      if (path === '/v1/embeddings') return Response.json({ model: body.model, data: [{ index: 0, embedding: [0.25, 0.5] }] });
      if (path === '/v1/completions') return Response.json({ model: body.model, choices: [{ text: 'legacy reply' }] });
      assert.equal(path, '/v1/chat/completions');
      if (body.stream_options) return Response.json({ error: { message: 'Unsupported parameter: stream_options' } }, { status: 400 });
      if (body.stream) return streamReply();
      return Response.json({ id: 'chat-test', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }] }, { headers: { [trafficHeaders[0]]: '999' } });
    };
    const check = async (label, fn) => { await fn(); console.log(`  ✓ ${variant}: ${label}`); passed++; };
    const before = (await state()).stats.traffic;
    await check('local model routes, count_tokens, method rejection and preflight do not dispatch', async () => {
      for (const path of ['/v1/models', '/models/', '/v1/models/%74ext']) {
        const res = await call(path, { method: 'GET' });
        assert.equal(res.status, 200);
        expectTraffic(res);
        const payload = await res.json();
        if (path.endsWith('%74ext')) assert.equal(payload.id, 'text');
        else assert.ok(payload.data.some(model => model.id === 'vector'));
      }
      const count = await call('/v1/messages/count_tokens', { body: { model: 'text', messages } });
      expectTraffic(count);
      assert.ok((await count.json()).input_tokens > 0);
      for (const [path, method, status] of [
        ['/v1/chat/completions', 'GET', 405], ['/v1/models/text', 'POST', 405],
        ['/v1/messages/count_tokens', 'GET', 405], ['/embeddings', 'OPTIONS', 204],
        ['/v1/responses', 'POST', 401], ['/v1/images/generations', 'POST', 401], ['/v1/images/edits', 'POST', 401],
        ['/models/text', 'GET', 404], ['/healthz', 'GET', 200],
      ]) {
        const res = await call(path, { method, token: null });
        assert.equal(res.status, status, path);
        if (['/models/text', '/healthz'].includes(path)) assert.equal(res.headers.get(trafficHeaders[0]), null);
        else expectTraffic(res);
        await res.text();
      }
      assert.equal(http.length, 0);
      assert.equal(ai.length, 0);
    });
    await check('existing format adapters and aliases dispatch only within the matching task', async () => {
      const cases = [
        ['/v1/chat/completions', { model: 'text', messages }, '/v1/chat/completions', 'upstream-text'],
        ['/chat/completions/', { model: 'text', messages }, '/v1/chat/completions', 'upstream-text'],
        ['/v1/messages', { model: 'text', messages, max_tokens: 32 }, '/v1/chat/completions', 'upstream-text'],
        ['/v1/responses', { model: 'text', input: 'hello' }, '/v1/chat/completions', 'upstream-text'],
        ['/responses', { model: 'text', input: 'hello' }, '/v1/chat/completions', 'upstream-text'],
        ['/v1/completions', { model: 'text', prompt: 'hello' }, '/v1/completions', 'upstream-text'],
        ['/completions', { model: 'text', prompt: 'hello' }, '/v1/completions', 'upstream-text'],
        ['/v1/embeddings', { model: 'vector', input: ['hello'] }, '/v1/embeddings', 'upstream-vector'],
        ['/embeddings/', { model: 'auto', input: ['hello'] }, '/v1/embeddings', 'upstream-vector'],
      ];
      for (const [path, body, upstreamPath, model] of cases) {
        const res = await call(path, { body });
        assert.equal(res.status, 200, path);
        expectTraffic(res, 1);
        assert.equal(http.at(-1).path, upstreamPath);
        assert.equal(http.at(-1).body.model, model);
        const payload = await res.json();
        if (path.includes('embeddings')) assert.deepEqual(payload.data[0].embedding, [0.25, 0.5]);
        if (path.endsWith('responses')) assert.equal(payload.object, 'response');
        if (path.endsWith('messages')) assert.equal(payload.type, 'message');
      }
      for (const [path, body] of [['/v1/chat/completions', { model: 'vector', messages }], ['/v1/embeddings', { model: 'text', input: 'hello' }]]) {
        const res = await call(path, { body });
        assert.equal(res.status, 400);
        expectTraffic(res);
        assert.equal((await res.json()).error.code, 'incompatible_model');
      }
      assert.equal(http.length, cases.length);
      assert.equal(ai.length, 0);
    });
    await check('one candidate can make two external HTTP calls on stream compatibility retry', async () => {
      const res = await call('/v1/responses', { body: { input: 'hello', model: 'text', stream: true } });
      assert.equal(res.status, 200);
      expectTraffic(res, 2);
      assert.equal(res.headers.get('X-Gateway-Attempts'), '1');
      assert.equal(res.headers.get('X-Gateway-Responses-Mode'), 'chat');
      assert.match(await res.text(), /event: response\.completed/);
      assert.deepEqual(http.at(-2).body.stream_options, { include_usage: true });
      assert.equal(http.at(-1).body.stream_options, undefined);
    });
    await check('disabled candidate, failed HTTP and native fallback are counted separately', async () => {
      failText = true;
      const res = await call('/v1/chat/completions', { body: { model: 'disabled-source', messages } });
      failText = false;
      assert.equal(res.status, 200);
      expectTraffic(res, 1, 1, 1);
      assert.equal(res.headers.get('X-Gateway-Attempts'), '3');
      assert.equal(ai[0].model, '@cf/test/chat');
      assert.equal((await res.json()).choices[0].message.content, 'AI reply');
      const local = await call('/responses', { body: { model: 'text', input: 'hello', truncation: 'auto' } });
      assert.equal(local.status, 403); // No native Responses; the disabled provider also contributes a distinct local failure.
      expectTraffic(local, 0, 0, 3);
      assert.equal((await local.json()).error.code, 'all_failed');
    });
    await check('management snapshot aggregates ingress, actual dispatches and local skips', async () => {
      const after = (await state()).stats.traffic;
      assert.deepEqual({
        ingress: after.ingress - before.ingress, http: after.http - before.http,
        ai: after.ai - before.ai, skipped: after.skipped - before.skipped,
      }, { ingress: 28, http: http.length, ai: ai.length, skipped: 4 });
      await Promise.all(pending);
    });
    const limit = 8 * 1024 * 1024;
    const expectLocalError = async (res, { status, code, type, anthropic = false }) => {
      assert.equal(res.status, status);
      expectTraffic(res);
      const payload = await res.json();
      assert.equal(payload.type, anthropic ? 'error' : undefined);
      assert.equal(payload.error.code, code);
      assert.equal(payload.error.type, type);
      assert.equal(typeof payload.error.message, 'string');
      if (!anthropic) assert.equal(payload.error.param, null);
    };
    await check('all POST endpoints retain status and machine code for local JSON errors', async () => {
      for (const path of ['/v1/chat/completions', '/chat/completions', '/v1/responses', '/responses', '/v1/completions', '/completions',
        '/v1/embeddings', '/embeddings', '/v1/messages', '/v1/messages/count_tokens']) {
        const anthropic = path.startsWith('/v1/messages');
        for (const [rawBody, headers, status, code] of [
          ['{', {}, 400, 'invalid_json'], ['null', {}, 400, 'invalid_request_body'], ['[]', {}, 400, 'invalid_request_body'],
          ['{}', { 'content-length': String(limit + 1) }, 413, 'body_too_large'],
        ]) {
          await expectLocalError(await call(path, { rawBody, headers }), {
            status, code, anthropic, type: anthropic && status === 413 ? 'request_too_large' : 'invalid_request_error',
          });
        }
      }
    });
    await check('streamed request size uses actual bytes, cancels overflow, and accepts the exact limit', async () => {
      const encoder = new TextEncoder();
      const block = encoder.encode('你'.repeat(256 * 1024));
      for (const path of ['/responses', '/v1/messages/count_tokens']) {
        const anthropic = path.startsWith('/v1/messages');
        let pulls = 0, cancelled = false;
        const rawBody = new ReadableStream({
          pull(controller) { pulls++; controller.enqueue(block); },
          cancel() { cancelled = true; },
        });
        await expectLocalError(await call(path, { rawBody, headers: anthropic ? undefined : { 'content-length': '1' } }), {
          status: 413, code: 'body_too_large', type: anthropic ? 'request_too_large' : 'invalid_request_error', anthropic,
        });
        assert.equal(cancelled, true);
        assert.equal(rawBody.locked, false);
        assert.ok(pulls < 15, 'stops reading once the byte limit is crossed');
      }
      const exact = '{"p":"' + 'a'.repeat(limit - 8) + '"}';
      assert.equal(encoder.encode(exact).length, limit);
      const res = await call('/v1/messages/count_tokens', { rawBody: exact });
      assert.equal(res.status, 200);
      expectTraffic(res);
      assert.equal(typeof (await res.json()).input_tokens, 'number');
    });
    await check('method, auth and unsupported failures keep protocol shape and do not dispatch', async () => {
      const beforeCalls = [http.length, ai.length];
      for (const [path, method, allow, anthropic] of [
        ['/v1/models/text', 'PUT', 'GET, OPTIONS', false], ['/responses', 'GET', 'POST, OPTIONS', false],
        ['/v1/messages', 'PUT', 'POST, OPTIONS', true], ['/v1/messages/count_tokens', 'GET', 'POST, OPTIONS', true],
      ]) {
        const res = await call(path, { method, token: null });
        assert.equal(res.headers.get('Allow'), allow);
        assert.match(res.headers.get('Access-Control-Expose-Headers'), /\bAllow\b/i);
        await expectLocalError(res, { status: 405, code: 'method_not_allowed', type: 'invalid_request_error', anthropic });
        const options = await call(path, { method: 'OPTIONS', token: null });
        assert.equal(options.status, 204);
        expectTraffic(options);
      }
      for (const [path, anthropic] of [['/responses', false], ['/v1/messages/count_tokens', true]]) {
        await expectLocalError(await call(path, { token: null, headers: { 'content-length': String(limit + 1) } }), {
          status: 401, code: 'invalid_api_key', type: 'authentication_error', anthropic,
        });
      }
      for (const [path, body, code, anthropic] of [
        ['/v1/messages', { model: 'vector', messages }, 'incompatible_model', true],
        ['/responses', { background: true, input: 'hello' }, 'unsupported_responses_request', false],
        ['/v1/messages', { messages: [null] }, 'invalid_request_parameter', true],
        ['/v1/chat/completions', { messages: 'hello' }, 'invalid_request_parameter', false],
      ]) {
        await expectLocalError(await call(path, { body }), { status: 400, code, type: 'invalid_request_error', anthropic });
      }
      assert.deepEqual([http.length, ai.length], beforeCalls);
    });
    await check('key rate limits and sanitized storage or internal errors retain protocol shape', async () => {
      const setRpm = async (keyRpmLimit) => {
        const res = await call('/admin/api/settings/save', { body: { settings: { keyRpmLimit } } });
        assert.equal(res.status, 200);
        await res.text();
      };
      await setRpm(1);
      assert.equal((await call('/v1/chat/completions', { body: { model: 'text', messages } })).status, 200);
      for (const [path, body, anthropic] of [
        ['/v1/responses', { input: 'hello' }, false], ['/v1/messages', { messages }, true],
      ]) {
        const res = await call(path, { body });
        assert.ok(Number(res.headers.get('Retry-After')) > 0);
        await expectLocalError(res, { status: 429, code: 'rate_limited', type: 'rate_limit_error', anthropic });
      }
      await setRpm(0);
      const brokenKv = { async get() { throw new Error('private storage failure'); } };
      for (const [path, anthropic, code, type] of [
        ['/v1/responses', false, 'config_read_failed', 'storage_error'], ['/v1/messages', true, 'keys_read_failed', 'api_error'],
      ]) {
        const res = await worker.fetch(new Request('https://gateway.invalid' + path, { method: 'POST' }), { ...env, KV: brokenKv }, ctx);
        assert.doesNotMatch(await res.clone().text(), /private storage failure/);
        await expectLocalError(res, { status: 503, code, type, anthropic });
      }
      const brokenBody = new ReadableStream({ start(controller) { controller.error(new Error('private request failure')); } });
      const res = await call('/v1/messages', { rawBody: brokenBody });
      const { request_id } = await res.clone().json();
      assert.ok(request_id);
      assert.equal(res.headers.get('X-Request-ID'), request_id);
      assert.doesNotMatch(await res.clone().text(), /private request failure/);
      await expectLocalError(res, { status: 500, code: 'internal_error', type: 'api_error', anthropic: true });
      await Promise.all(pending);
    });
  }
} finally {
  globalThis.fetch = originalFetch;
}
console.log(`Public routes and gateway traffic: ${passed} groups passed`);
