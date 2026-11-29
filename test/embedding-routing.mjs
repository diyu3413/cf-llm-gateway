// Vector-space safety at the public endpoint. All providers and AI calls are mocked.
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

const key = 'sk-gw-embedding-routing-local';
const record = { id: 'embedding-routing-local', name: 'Embedding tests', hash: await hashApiKey(key), enabled: true };
const provider = (id, enabled = true) => ({ id, type: 'custom', name: id, baseUrl: `https://${id}.invalid/v1`, enabled });
const model = (alias, providerId, upstream, kind = 'embedding', enabled = true) => ({ id: `${alias}-id`, alias, providerId, model: upstream, kind, enabled });
const input = { input: 'same input' };
const privateUpstreamError = 'PRIVATE_UPSTREAM_ERROR_NOT_FOR_CLIENT';
const originalFetch = globalThis.fetch;
let passed = 0;

try {
  for (const [variant, worker] of [['source', source], ['pages', bundle]]) {
    const calls = [];
    let failA = false, failNative = false;
    const binding = { async run(id, args) {
      calls.push(['ai', id]);
      assert.deepEqual(args.text, ['same input']);
      if (failNative) throw Object.assign(new Error(privateUpstreamError), { code: 3040 });
      return { shape: [1, 2], data: [[0.3, 0.5]] };
    } };
    const env = { KV: new KV(), AI: binding, admin_password: 'embed-routing-local-only', SILENCE_ERRORS: '1', url: 'off' };
    const cookie = 'gw_session=' + encodeURIComponent(await createSession(env));
    const providers = [provider('a'), provider('b'), provider('parked', false), { id: 'native', name: 'native', type: 'workers-ai', transport: 'workers_ai' }];
    const models = [
      model('chat-a', 'a', 'chat-a-upstream', 'chat'), model('chat-b', 'b', 'chat-b-upstream', 'chat'),
      model('embed-a', 'a', 'shared-embedding'), model('embed-b', 'b', 'shared-embedding'),
      model('embed-native', 'native', '@cf/mock/embedding'),
      model('embed-retired', 'a', 'retired-upstream', 'embedding', false), model('embed-shadow', 'b', 'embed-retired'),
      model('embed-parked', 'parked', 'parked-upstream'),
    ];
    await saveConfig(env, { providers, models, defaultModel: 'chat-a-id', settings: { ...DEFAULT_SETTINGS, trackUsage: false, logErrors: false } });
    await saveKeys(env, [record]);
    const ctx = { waitUntil() {} };
    const request = (path, body) => worker.fetch(new Request('https://gateway.invalid' + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'x-api-key': key, 'Content-Type': 'application/json', ...(path.startsWith('/admin/') ? { cookie } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env, ctx);
    const embed = (body, path = '/v1/embeddings') => request(path, body);
    const admin = async (path, body) => {
      const res = await request('/admin/api/' + path, body);
      assert.equal(res.status, 200, path);
      return res.json();
    };
    globalThis.fetch = async (url, init) => {
      const { hostname, pathname } = new URL(url);
      const body = JSON.parse(init.body);
      calls.push([hostname, body.model]);
      assert.ok(['a.invalid', 'b.invalid'].includes(hostname));
      if (hostname === 'a.invalid' && failA) return Response.json({ error: { message: privateUpstreamError } }, { status: 503 });
      if (pathname.endsWith('/embeddings')) return Response.json({ model: body.model, data: [{ index: 0, embedding: hostname === 'a.invalid' ? [0.1, 0.2] : [0.8, 0.9] }] });
      assert.equal(pathname, '/v1/chat/completions');
      return Response.json({ model: body.model, choices: [{ message: { role: 'assistant', content: 'chat OK' }, finish_reason: 'stop' }] });
    };
    const check = async (name, fn) => { await fn(); console.log(`  ✓ ${variant}: ${name}`); passed++; };
    const traffic = (res, http, ai, skipped) => assert.deepEqual([
      res.headers.get('X-Gateway-Upstream-HTTP-Calls'), res.headers.get('X-Gateway-Workers-AI-Runs'), res.headers.get('X-Gateway-Skipped-Candidates'),
    ], [http, ai, skipped].map(String));
    const failure = async (res, status, code, selected) => {
      assert.equal(res.status, status);
      const text = await res.text();
      assert.ok(!text.includes(privateUpstreamError));
      const { error } = JSON.parse(text);
      assert.equal(error.code, code);
      if (selected) assert.equal(error.details[0].model, selected);
      return error;
    };

    await check('unique aliases/ids resolve precisely, unknown/ambiguous/wrong-task names do not dispatch', async () => {
      const first = await embed({ ...input, model: ' EMBED-A-ID ' });
      assert.equal(first.status, 200);
      assert.equal(first.headers.get('X-Gateway-Model'), 'embed-a');
      assert.equal((await first.json()).model, 'embed-a');
      const mirror = await embed({ ...input, model: 'embed-b' }, '/embeddings');
      assert.equal(mirror.status, 200);
      assert.deepEqual((await mirror.json()).data[0].embedding, [0.8, 0.9]);
      assert.deepEqual(calls.splice(0), [['a.invalid', 'shared-embedding'], ['b.invalid', 'shared-embedding']]);
      for (const [name, status, code] of [
        ['typo', 404, 'embedding_model_not_found'], ['shared-embedding', 400, 'ambiguous_embedding_model'],
        [['auto'], 400, 'invalid_embedding_model'], ['chat-a', 400, 'incompatible_model'],
      ]) {
        const res = await embed({ ...input, model: name });
        traffic(res, 0, 0, 0);
        await failure(res, status, code);
      }
      assert.deepEqual(calls, []);
    });
    await check('explicit and auto stay on the same HTTP model across failure, cooldown and recovery', async () => {
      failA = true;
      for (const body of [{ ...input, model: 'embed-a' }, { ...input, model: 'auto' }, input]) {
        const res = await embed(body);
        traffic(res, 1, 0, 0);
        assert.equal(res.headers.get('X-Gateway-Attempts'), '1');
        const error = await failure(res, 502, 'embedding_upstream_failed', 'embed-a');
        assert.equal(error.details[0].status, 503);
      }
      failA = false;
      const recovered = await embed({ ...input, model: 'auto' });
      traffic(recovered, 1, 0, 0);
      assert.equal(recovered.status, 200);
      assert.equal(recovered.headers.get('X-Gateway-Recovered'), '1');
      assert.match(recovered.headers.get('Access-Control-Expose-Headers'), /(?:^|,\s*)X-Gateway-Model(?:,|$)/i);
      assert.equal((await recovered.json()).model, 'embed-a');
      assert.deepEqual(calls.splice(0), Array.from({ length: 4 }, () => ['a.invalid', 'shared-embedding']));
    });
    await check('disabled model or provider fails locally without falling through to a namesake or other vector model', async () => {
      for (const name of ['embed-retired', 'embed-parked']) {
        const res = await embed({ ...input, model: name });
        traffic(res, 0, 0, 1);
        await failure(res, 503, 'embedding_model_unavailable', name);
      }
      await admin('models/default', { id: 'embed-retired-id' });
      const res = await embed(input);
      traffic(res, 0, 0, 1);
      await failure(res, 503, 'embedding_model_unavailable', 'embed-retired');
      assert.deepEqual(calls, []);
    });
    await check('configured auto default uses Workers AI only; local rejection does not cool it', async () => {
      await admin('models/default', { id: 'embed-native-id' });
      const invalid = await embed({ ...input, model: 'auto', dimensions: 2 });
      traffic(invalid, 0, 0, 1);
      await failure(invalid, 400, 'embedding_request_unsupported', 'embed-native');
      assert.ok(!(await admin('state')).cooldown.some(x => x.modelId === 'embed-native-id'));
      env.AI = undefined;
      const unbound = await embed(input);
      traffic(unbound, 0, 0, 1);
      await failure(unbound, 503, 'embedding_model_unavailable', 'embed-native');
      env.AI = binding;
      failNative = true;
      const failed = await embed(input);
      traffic(failed, 0, 1, 0);
      await failure(failed, 502, 'embedding_upstream_failed', 'embed-native');
      failNative = false;
      const res = await embed({ ...input, model: '@cf/mock/embedding' });
      traffic(res, 0, 1, 0);
      assert.equal(res.status, 200);
      assert.equal((await res.json()).model, 'embed-native');
      assert.deepEqual(calls.splice(0), [['ai', '@cf/mock/embedding'], ['ai', '@cf/mock/embedding']]);
    });
    await check('chat retains failover; strict chat routing and response rewriting do not alter embedding selection', async () => {
      failA = true;
      const chat = await request('/v1/chat/completions', { model: 'chat-a', messages: [{ role: 'user', content: 'hello' }] });
      assert.equal(chat.status, 200);
      traffic(chat, 2, 0, 0);
      assert.equal(chat.headers.get('X-Gateway-Model'), 'chat-b');
      await chat.json();
      assert.deepEqual(calls.splice(0), [['a.invalid', 'chat-a-upstream'], ['b.invalid', 'chat-b-upstream']]);
      await admin('settings/save', { settings: { strictModelRouting: true, rewriteModelName: false } });
      const res = await embed({ ...input, model: 'auto' });
      assert.equal(res.status, 200);
      traffic(res, 0, 1, 0);
      assert.equal(res.headers.get('X-Gateway-Model'), 'embed-native');
      assert.equal((await res.json()).model, '@cf/mock/embedding');
      assert.deepEqual(calls.splice(0), [['ai', '@cf/mock/embedding']]);
    });
  }
} finally {
  globalThis.fetch = originalFetch;
}
console.log(`Embedding routing: ${passed} groups passed`);
