import assert from 'node:assert/strict';
import source from '../src/index.js';
import pages from '../dist/_worker.js';
import { createSession, hashApiKey } from '../src/lib/auth.js';
import { DEFAULT_SETTINGS, saveConfig, saveKeys } from '../src/lib/config.js';
import { handleImageRequest } from '../src/lib/image-generation.js';

class KV {
  values = new Map();
  async get(key, options) {
    const value = this.values.get(key);
    return value === undefined ? null : options?.type === 'json' ? JSON.parse(value) : value;
  }
  async put(key, value) { this.values.set(key, String(value)); }
}
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=';
const secret = 'PRIVATE_UPSTREAM_KEY_AND_DETAIL';
const prompt = '画一只猫 ' + 'PRIVATE_PROMPT';
const usage = { input_tokens: 17, output_tokens: 43, total_tokens: 60, input_tokens_details: { text_tokens: 17 }, output_tokens_details: { image_tokens: 43 } };
const made = { created: 1932681600, data: [{ b64_json: png }] };
const responsesMade = { object: 'response', status: 'completed', created_at: made.created,
  output: [{ type: 'message', content: [{ type: 'output_text', text: secret }] },
    { type: 'image_generation_call', status: 'completed', output_format: 'png', result: png }], usage };
const provider = (id, extras = {}) => ({ id, name: id, type: 'custom', baseUrl: `https://${id}.invalid/v1/`, apiKey: secret, enabled: true, ...extras });
const model = (alias, providerId, upstream, kind = 'image', enabled = true) => ({ alias, id: alias + '-id', providerId, model: upstream, kind, enabled });
const providers = [provider('first'), provider('second'), provider('off', { enabled: false }),
  provider('binding', { type: 'workers-ai', transport: 'workers_ai' }), provider('native', { type: 'gemini-native', protocol: 'gemini-native' }),
  provider('responds', { protocol: 'responses' }), provider('bad-base', { baseUrl: 'https://bad-base.invalid/v1/#' })];
const models = [model('native-image', 'binding', '@cf/placeholder/img'), model('gemini-image', 'native', 'imagen-fixture'),
  model('bad-base-image', 'bad-base', 'upstream-misconfigured'), model('off-image', 'off', 'off-image-upstream'),
  model('disabled-image', 'first', 'disabled-image-upstream', 'image', false), model('text-model', 'first', 'text-fixture', 'chat'),
  model('embed-model', 'first', 'embedding-fixture', 'embedding'), model('picture-a', 'first', 'gpt-image-fixture'), model('picture-b', 'second', 'gpt-image-fixture'),
  model('responds-image', 'responds', 'responses-main')];
const config = { providers, models, defaultModel: 'text-model-id', settings: { ...DEFAULT_SETTINGS, trackUsage: true, maxAttempts: 8, usageBackend: 'kv' } };
const originalFetch = globalThis.fetch;
let passed = 0;
const checks = async (variant, name, run) => { await run(); console.log(`  ✓ ${variant}: ${name}`); passed++; };
const traffic = (res, http) => {
  assert.equal(res.headers.get('X-Gateway-Upstream-HTTP-Calls'), String(http));
  assert.equal(res.headers.get('X-Gateway-Workers-AI-Runs'), '0');
  assert.equal(res.headers.get('X-Gateway-Skipped-Candidates'), '0');
};
async function rejects(res, status, code, http = 0) {
  assert.equal(res.status, status);
  traffic(res, http);
  const text = await res.text();
  for (const privateValue of [secret, prompt, png]) assert.ok(!text.includes(privateValue));
  const { error } = JSON.parse(text);
  assert.equal(error.code, code);
  if (http && status !== 429) assert.match(error.message, /可能已受理.*未自动重试/);
}

try {
  for (const [variant, worker] of [['source', source], ['pages', pages]]) {
    const token = 'sk-gw-image-generation-' + variant;
    const key = { id: 'image-generation-' + variant, name: 'Image tests', hash: await hashApiKey(token), enabled: true };
    const queued = [], ctx = { waitUntil(promise) { queued.push(promise); } };
    let ai = 0, reply;
    const env = { KV: new KV(), AI: { async run() { ai++; throw new Error('not an AI binding call'); } }, admin_password: 'image-generation-local', SILENCE_ERRORS: '1', url: 'off' };
    const cookie = 'gw_session=' + encodeURIComponent(await createSession(env));
    await saveConfig(env, config);
    await saveKeys(env, [key]);
    const calls = [];
    const call = (body, { path = '/v1/images/generations', method = 'POST', headers, auth = true, raw } = {}) => worker.fetch(new Request('https://gateway.invalid' + path, {
      method, headers: { ...(auth ? { Authorization: 'Bearer ' + token } : {}), 'Content-Type': 'application/json', ...headers },
      ...(['GET', 'OPTIONS'].includes(method) ? {} : { body: raw ?? JSON.stringify(body) }),
      ...(raw instanceof ReadableStream ? { duplex: 'half' } : {}),
    }), env, ctx);
    const admin = (path, body) => call(body, { path: '/admin/api/' + path, method: body === undefined ? 'GET' : 'POST', headers: { cookie } });
    const replaceConfig = async (next) => {
      await saveConfig(env, next);
      const refreshed = await admin('state'); // Source/Pages maintain independent isolate caches.
      assert.equal(refreshed.status, 200); await refreshed.text();
    };
    globalThis.fetch = async (url, init) => {
      const dest = new URL(url), data = JSON.parse(init.body);
      calls.push({ dest, init, data });
      if (dest.pathname.endsWith('/chat/completions')) return Response.json({ model: data.model, choices: [{ message: { role: 'assistant', content: 'chat OK' }, finish_reason: 'stop' }] });
      if (dest.pathname.endsWith('/embeddings')) return Response.json({ data: [{ embedding: [1, 2] }] });
      if (dest.hostname === 'responds.invalid') return reply ? reply() : dest.pathname === '/v1/responses' ? Response.json(responsesMade)
        : Response.json({ error: { message: 'this model is not supported on the chat completions endpoint' } }, { status: 400 });
      return reply ? reply() : Response.json(made);
    };

    await checks(variant, 'public route, auth, method/OPTIONS and streamed/request body limits', async () => {
      await rejects(await call({ prompt }, { auth: false }), 401, 'invalid_api_key');
      const get = await call(undefined, { method: 'GET', auth: false });
      assert.equal(get.headers.get('Allow'), 'POST, OPTIONS');
      await rejects(get, 405, 'method_not_allowed');
      const options = await call(undefined, { method: 'OPTIONS', auth: false });
      assert.equal(options.status, 204); traffic(options, 0);
      for (const path of ['/v1/image']) assert.equal((await call({ prompt }, { path })).status, 404);
      await rejects(await call(null, { raw: '{' }), 400, 'invalid_json');
      await rejects(await call([]), 400, 'invalid_request_body');
      await rejects(await call({ prompt }, { headers: { 'Content-Length': String(65537) } }), 413, 'body_too_large');
      const raw = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(65537)); c.close(); } });
      await rejects(await call(null, { raw }), 413, 'body_too_large');
      assert.equal(calls.length, 0);
    });

    await checks(variant, 'parameter allowlist and model resolution reject locally without guessing or dispatch', async () => {
      for (const params of [{ prompt: '     ' }, { prompt: 'a'.repeat(16001) }, { model: null }, { n: 2 }, { output_format: 'webp' },
        { response_format: 'url' }, { size: '256x256' }, { quality: 'hd' }, { stream: true }, { image: png }, { background: 'transparent' }]) {
        await rejects(await call({ prompt, ...params }), 400, 'unsupported_image_request');
      }
      for (const [model, status, code] of [
        ['not-configured', 404, 'image_model_not_found'], ['gpt-image-fixture', 400, 'ambiguous_image_model'],
        ['text-model', 400, 'incompatible_image_model'], ['embed-model', 400, 'incompatible_image_model'],
        ...['disabled-image', 'off-image', 'native-image', 'gemini-image', 'bad-base-image'].map((name) => [name, 503, 'image_model_unavailable']),
      ]) await rejects(await call({ prompt, model }), status, code);
      await replaceConfig({ ...config, models: models.filter((m) => !m.alias.startsWith('picture-') && m.alias !== 'responds-image') });
      await rejects(await call({ prompt }), 503, 'no_image_models_configured');
      await replaceConfig(config);
      assert.equal(calls.length, 0);
    });

    await checks(variant, 'dedicated ordering, explicit alias, allowlisted JSON and genuine usage only', async () => {
      reply = () => Response.json({ ...made, data: [{ ...made.data[0], private: secret, url: 'https://images.invalid/' + secret }], usage: { ...usage, internal: secret } }, {
        headers: { 'Set-Cookie': 'private=' + secret, 'X-Private-Metadata': secret },
      });
      const res = await call({ prompt, response_format: 'b64_json', n: 1, output_format: 'png', size: '1536x1024', quality: 'medium', stream: false });
      assert.equal(res.status, 200); traffic(res, 1);
      assert.equal(res.headers.get('X-Gateway-Model'), 'picture-a');
      assert.equal(res.headers.get('Cache-Control'), 'no-store');
      assert.equal(res.headers.get('Set-Cookie'), null);
      assert.equal(res.headers.get('X-Private-Metadata'), null);
      assert.deepEqual(await res.json(), { ...made, usage });
      const { dest, init, data } = calls[0];
      assert.equal(dest.href, 'https://first.invalid/v1/images/generations');
      assert.equal(init.method, 'POST'); assert.equal(init.redirect, 'manual');
      assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer ' + secret);
      assert.deepEqual(data, { model: 'gpt-image-fixture', prompt, n: 1, output_format: 'png', quality: 'medium', size: '1536x1024' });
      reply = () => Response.json({ ...made, usage: { input_tokens: 'bad', output_tokens: 99 } });
      const explicit = await call({ prompt, model: 'PICTURE-B-ID' }, { path: '/images/generations' });
      assert.equal(explicit.status, 200); traffic(explicit, 1); assert.deepEqual(await explicit.json(), made);
      assert.equal(calls[1].dest.hostname, 'second.invalid');
      reply = undefined;
      await replaceConfig({ ...config, models: [...models].filter((m) => m.alias !== 'responds-image').reverse() });
      const reordered = await call({ prompt, model: 'auto' });
      assert.equal(reordered.status, 200); traffic(reordered, 1); assert.deepEqual(await reordered.json(), made);
      assert.equal(calls[2].dest.hostname, 'second.invalid');
      await replaceConfig(config);
      await Promise.all(queued);
      const meter = await admin('usage'); assert.equal(meter.status, 200);
      const row = (await meter.json()).usage.keys.find((row) => row.id === key.id);
      assert.deepEqual([row.calls, row.prompt, row.completion, row.total, row.estimatedCalls], [3, 17, 43, 60, 0]);
      assert.deepEqual(row.byEndpoint, [{ name: 'images/generations', calls: 3 }]);
    });

    await checks(variant, 'Responses-only image upstream uses /responses and normalizes its tool result', async () => {
      const before = calls.length;
      const direct = await call({ prompt, model: 'responds-image', size: '1024x1024', quality: 'low' });
      assert.equal(direct.status, 200, await direct.clone().text()); traffic(direct, 1);
      assert.deepEqual(await direct.json(), { ...made, usage });
      assert.equal(direct.headers.get('X-Gateway-Model'), 'responds-image');
      assert.equal(calls.length, before + 1);
      assert.equal(calls.at(-1).dest.href, 'https://responds.invalid/v1/responses');
      assert.deepEqual(calls.at(-1).data, { model: 'responses-main', input: prompt, stream: false, store: false,
        tools: [{ type: 'image_generation', output_format: 'png', quality: 'low', size: '1024x1024' }], tool_choice: { type: 'image_generation' } });
      const modelId = 'responds-image-id';
      for (const bad of [null, [], 'a'.repeat(257), 'tool\nmodel']) {
        const saved = await admin('models/save', { model: { id: modelId, imageToolModel: bad } });
        assert.equal(saved.status, 400); assert.equal((await saved.json()).error.code, 'invalid_image_tool_model');
      }
      assert.equal((await admin('models/save', { model: { id: modelId, imageToolModel: '  picture-tool  ' } })).status, 200);
      assert.equal((await admin('settings/save', { settings: { imageModelId: modelId } })).status, 200);
      const exported = (await (await admin('export')).json()).config;
      assert.equal(exported.models.find((m) => m.id === modelId).imageToolModel, 'picture-tool');
      // The runtime rejection fixtures include kinds the importer intentionally rejects.
      exported.models = exported.models.filter((m) => !['binding', 'native'].includes(m.providerId));
      const imported = await admin('import', { config: exported });
      assert.equal(imported.status, 200, await imported.clone().text());
      const selected = await call({ prompt, model: 'auto' });
      assert.equal(selected.status, 200); traffic(selected, 1);
      assert.equal(calls.at(-1).data.tools[0].model, 'picture-tool');
      assert.equal(calls.at(-1).data.model, 'responses-main');
      assert.equal((await admin('models/save', { model: { id: modelId, imageToolModel: '' } })).status, 200);
      const delegated = await call({ prompt });
      assert.equal(delegated.status, 200); traffic(delegated, 1);
      assert.equal(calls.at(-1).data.tools[0].model, undefined);

      for (const [upstream, code] of [
        [() => Response.json({ error: { message: secret } }, { status: 400 }), 'image_upstream_error'],
        [() => Response.json({ ...responsesMade, status: 'incomplete' }), 'image_upstream_invalid_response'],
        [() => Response.json({ ...responsesMade, output: responsesMade.output.slice(0, 1) }), 'image_upstream_invalid_response'],
        [() => Response.json({ ...responsesMade, output: [...responsesMade.output, responsesMade.output[1]] }), 'image_upstream_invalid_response'],
        [() => Response.json({ ...responsesMade, output: [{ ...responsesMade.output[1], result: 'R0lGODlhAAAA' }] }), 'image_upstream_invalid_response'],
      ]) {
        reply = upstream;
        const count = calls.length;
        await rejects(await call({ prompt }), 502, code, 1);
        assert.equal(calls.length, count + 1); assert.equal(calls.at(-1).dest.pathname, '/v1/responses');
      }
      reply = undefined;
      await replaceConfig(config);
    });

    await checks(variant, 'upstream failures never fallback, replay, fetch a URL or expose private data', async () => {
      let cancels = 0;
      const noContent = () => new ReadableStream({ cancel() { cancels++; } });
      const fixtures = [
        [() => { throw new Error(secret); }, 502, 'image_upstream_failed'],
        [() => Response.json({ error: { message: secret } }, { status: 429 }), 429, 'image_upstream_rate_limited'],
        [() => new Response(noContent(), { status: 503 }), 502, 'image_upstream_error'],
        [() => Response.redirect('https://other.invalid/'), 502, 'image_upstream_error'],
        [() => new Response('{"message":"' + secret), 502, 'image_upstream_invalid_response'],
        [() => Response.json({ ...made, data: [{ url: 'https://images.invalid/' + secret }] }), 502, 'image_upstream_invalid_response'],
        [() => Response.json({ ...made, data: [{ b64_json: 'R0lGODlhAAAA' }] }), 502, 'image_upstream_invalid_response'],
        [() => Response.json({ ...made, data: [...made.data, ...made.data] }), 502, 'image_upstream_invalid_response'],
        [() => new Response(noContent(), { headers: { 'Content-Length': '8388609' } }), 502, 'image_upstream_invalid_response'],
        [() => new Response(new Uint8Array(8388609)), 502, 'image_upstream_invalid_response'],
      ];
      for (const [fixture, status, code] of fixtures) {
        const before = calls.length;
        reply = fixture;
        await rejects(await call({ prompt }), status, code, 1);
        assert.equal(calls.length, before + 1);
        assert.equal(calls.at(-1).dest.hostname, 'first.invalid');
      }
      assert.equal(cancels, 2);
      assert.equal(ai, 0);
      reply = undefined;
    });

    await checks(variant, 'chat, embeddings, admin probes and shared default remain separate', async () => {
      const before = calls.length;
      const chat = await call({ model: 'text-model', messages: [{ role: 'user', content: 'hi' }] }, { path: '/v1/chat/completions' });
      assert.equal(chat.status, 200); await chat.text();
      const embed = await call({ model: 'embed-model', input: 'hi' }, { path: '/v1/embeddings' });
      assert.equal(embed.status, 200); await embed.text();
      const namedEmbed = await call({ model: 'picture-a', input: 'hi' }, { path: '/v1/embeddings' });
      assert.equal(namedEmbed.status, 400); await namedEmbed.text();
      for (const [path, body, code] of [['models/test', { id: 'picture-a-id' }, 'image_probe_unsupported'],
        ['providers/test', { id: 'responds', model: 'responds-image' }, 'image_probe_unsupported'],
        ['models/default', { id: 'picture-a-id' }, 'image_default_unsupported']]) {
        const res = await admin(path, body); assert.equal(res.status, 400); assert.equal((await res.json()).error.code, code);
      }
      assert.deepEqual(calls.slice(before).map((c) => c.dest.pathname), ['/v1/chat/completions', '/v1/embeddings']);
      const res = await admin('models/add', { providerId: 'first', models: [{ id: 'gpt-image-another-variant' }] });
      assert.equal(res.status, 200);
      const state = await admin('state'); assert.equal(state.status, 200);
      const current = (await state.json()).config;
      assert.equal(current.models.find((m) => m.model === 'gpt-image-another-variant').kind, 'image');
      assert.equal(current.defaultModel, 'text-model-id');
      const deleted = await admin('models/delete', { id: 'text-model-id' }); assert.equal(deleted.status, 200);
      assert.equal((await (await admin('state')).json()).config.defaultModel, '');
      await Promise.all(queued);
    });
  }

  await checks('adapter', 'one total deadline spans headers/body and cancellation releases abandoned responses', async () => {
    const env = {}, ctx = { waitUntil() {} }, auth = { id: 'direct-test' };
    let calls = 0, released = 0, finish;
    const controller = new AbortController();
    const run = (signal, timeoutMs = 20) => handleImageRequest({ env, ctx, auth, signal, timeoutMs, traffic: { record() { calls++; } },
      config: { ...config, settings: { trackUsage: false } }, path: 'images/generations', body: { prompt }, requestId: 'test' });
    const hangingBody = () => new Response(new ReadableStream({ cancel() { released++; } }));
    globalThis.fetch = () => new Promise((resolve) => { finish = resolve; });
    const late = await run(); assert.equal(late.status, 504); assert.equal(calls, 1);
    finish(hangingBody()); await Promise.resolve(); await Promise.resolve(); assert.equal(released, 1);
    globalThis.fetch = async () => hangingBody();
    const bodyTimeout = await run(); assert.equal(bodyTimeout.status, 504); assert.equal(calls, 2); assert.equal(released, 2);
    const pending = run(controller.signal, 5000); await Promise.resolve(); controller.abort();
    const cancelled = await pending; assert.equal(cancelled.status, 502); assert.match((await cancelled.json()).error.message, /可能已受理/);
    assert.equal(calls, 3); assert.equal(released, 3);
    const beforeDispatch = await run(controller.signal); assert.equal(beforeDispatch.status, 408); assert.equal(calls, 3);
  });
} finally { globalThis.fetch = originalFetch; }
console.log(`${passed} image generation checks passed`);
