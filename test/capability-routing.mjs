// Real public/admin routes with only provider boundaries mocked. Exercises the Pages bundle as well.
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

const key = 'sk-gw-local-capability-tests';
const record = { id: 'capability-tests', hash: await hashApiKey(key), name: 'Capability tests', enabled: true };
const chat = [{ role: 'user', content: 'hello' }];
const image = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://images.invalid/image.png' } }] }];
const tool = { name: 'lookup', parameters: { type: 'object', properties: {} } };
const chatTools = [{ type: 'function', function: tool }];
const denied = { id: 'denied', alias: 'denied', model: 'upstream-denied', providerId: 'chat', kind: 'chat', caps: { vision: true, tools: true, json: true }, capabilityPolicy: { vision: 'unsupported', tools: 'unsupported', json: 'unsupported' } };
const allowed = { id: 'allowed', alias: 'allowed', model: 'upstream-allowed', providerId: 'responses', kind: 'chat', caps: {}, capabilityPolicy: { vision: 'supported', tools: 'supported', json: 'supported' } };
const legacy = { id: 'legacy', alias: 'legacy', model: 'upstream-legacy', providerId: 'chat', caps: { vision: false, tools: false, json: false } };
const native = { id: 'native', alias: 'native', model: '@cf/mock/text', providerId: 'native', kind: 'chat', caps: { tools: false }, capabilityPolicy: { tools: 'supported' } };
const providers = [
  { id: 'chat', name: 'HTTP chat', baseUrl: 'https://chat.invalid/v1', protocol: 'chat' },
  { id: 'responses', name: 'HTTP responses', baseUrl: 'https://responses.invalid/v1', protocol: 'responses' },
  { id: 'native', name: 'Native', transport: 'workers_ai' },
];
const originalFetch = globalThis.fetch;
let passed = 0;
try {
  for (const [name, gateway] of [['source', source], ['pages', bundle]]) {
    const calls = [], ai = [];
    const env = { KV: new KV(), SILENCE_ERRORS: '1', url: 'off', admin_password: 'test-only', AI: {
      async run(id, body) { ai.push({ id, body }); return { response: 'native reply' }; },
      async models() { return [{ name: '@cf/mock/catalog', task: 'Text Generation', properties: { supports_tools: true } }]; },
    } };
    await saveConfig(env, { providers, models: [denied, allowed, legacy, native], defaultModel: denied.id,
      settings: { ...DEFAULT_SETTINGS, maxAttempts: 1, trackUsage: false, logErrors: false } });
    await saveKeys(env, [record]);
    const cookie = 'gw_session=' + encodeURIComponent(await createSession(env));
    const request = (path, body) => gateway.fetch(new Request('https://gateway.invalid' + path, {
      method: body === undefined ? 'GET' : 'POST', headers: { authorization: 'Bearer ' + key, cookie, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env, { waitUntil() {} });
    async function admin(path, body, status = 200) {
      const res = await request('/admin/api/' + path, body);
      assert.equal(res.status, status, path);
      return res.json();
    }
    const chatRequest = (body) => request('/v1/chat/completions', body);
    const check = async (label, fn) => { await fn(); console.log(`  ✓ ${name}: ${label}`); passed++; };
    globalThis.fetch = async (url, init) => {
      const actual = new URL(url), body = JSON.parse(init.body);
      calls.push({ host: actual.hostname, path: actual.pathname, body });
      if (actual.hostname === 'responses.invalid') {
        assert.equal(actual.pathname, '/v1/responses');
        return Response.json({ id: 'resp_mock', object: 'response', status: 'completed', model: body.model, output: [
          { type: 'message', id: 'msg_mock', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'native Responses reply' }] },
        ] });
      }
      assert.equal(actual.hostname, 'chat.invalid');
      return Response.json({ model: body.model, choices: [{ message: { role: 'assistant', content: 'chat reply' }, finish_reason: 'stop' }] });
    };
    const expectTraffic = (res, http, runs, skipped) => assert.deepEqual([
      res.headers.get('X-Gateway-Upstream-HTTP-Calls'), res.headers.get('X-Gateway-Workers-AI-Runs'), res.headers.get('X-Gateway-Skipped-Candidates'),
    ], [http, runs, skipped].map(String));

    await check('known tool mismatch uses no slot; Chat can route to native Responses upstream', async () => {
      const res = await chatRequest({ model: denied.alias, messages: chat, tools: chatTools });
      assert.equal(res.status, 200);
      expectTraffic(res, 1, 0, 1);
      assert.equal(res.headers.get('X-Gateway-Model'), allowed.alias);
      assert.equal((await res.json()).choices[0].message.content, 'native Responses reply');
      assert.deepEqual(calls.map(c => c.body.model), [allowed.model]);
      assert.equal(calls[0].body.tools[0].name, tool.name);
      assert.deepEqual((await admin('state')).cooldown, []);
      calls.length = 0;
    });
    await check('legacy false remains eligible; explicit policy rejects only requests needing that feature', async () => {
      for (const model of [legacy, denied]) {
        const body = { model: model.alias, messages: model === legacy ? image : chat,
          ...(model === legacy ? { tools: chatTools, response_format: { type: 'json_object' } } : {}) };
        const res = await chatRequest(body);
        assert.equal(res.status, 200);
        expectTraffic(res, 1, 0, 0);
        await res.json();
      }
      assert.deepEqual(calls.map(c => c.body.model), [legacy.model, denied.model]);
      calls.length = 0;
    });
    await check('strict Chat, Responses and Anthropic return local capability errors without cooling', async () => {
      await admin('settings/save', { settings: { strictModelRouting: true } });
      const cases = [
        ['/v1/chat/completions', { messages: image }, ['vision']],
        ['/v1/chat/completions', { messages: [...chat, { role: 'tool', tool_call_id: 'id', content: 'result' }] }, ['tools']],
        ['/v1/responses', { input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'https://images.invalid/test' }] }], text: { format: { type: 'json_schema', name: 'object', schema: { type: 'object' } } } }, ['vision', 'json']],
        ['/v1/messages', { messages: chat, max_tokens: 10, tools: [{ name: 'lookup', input_schema: tool.parameters }] }, ['tools']],
      ];
      for (const [path, body, capabilities] of cases) {
        const res = await request(path, { ...body, model: denied.alias });
        assert.equal(res.status, 400, path);
        expectTraffic(res, 0, 0, 1);
        const { error } = await res.json();
        assert.equal(error.code, 'capability_unsupported');
        assert.deepEqual(error.details, [{ model: denied.alias, capabilities }]);
      }
      assert.deepEqual(calls, []);
      assert.deepEqual((await admin('state')).cooldown, []);
    });
    await check('manual support enables native tools; native pre-dispatch parameter errors do not cool it', async () => {
      const failed = await chatRequest({ model: native.alias, messages: chat, tools: chatTools, n: 2 });
      assert.equal(failed.status, 403);
      expectTraffic(failed, 0, 0, 1);
      await failed.json();
      assert.deepEqual((await admin('state')).cooldown, []);
      const ok = await chatRequest({ model: native.alias, messages: chat, tools: chatTools });
      assert.equal(ok.status, 200);
      expectTraffic(ok, 0, 1, 0);
      assert.equal((await ok.json()).choices[0].message.content, 'native reply');
      assert.equal(ai[0].body.tools[0].function.name, tool.name);
    });
    await check('policy validation, catalog evidence, state/export/import and changing model identity', async () => {
      const catalog = (await admin('providers/discover', { id: 'native' })).models[0];
      assert.deepEqual(catalog.capabilityPolicy, { text: 'catalog', tools: 'catalog' });
      await admin('models/add', { providerId: 'native', models: [catalog] });
      await admin('models/add', { providerId: 'chat', models: [{ id: 'should-not-save' }, { id: 'malformed', capabilityPolicy: { tools: true } }] }, 400);
      await admin('models/save', { model: { id: legacy.id, capabilityPolicy: { tools: 'maybe' } } }, 400);
      await admin('models/save', { model: { id: legacy.id, capabilityPolicy: { tools: 'unsupported' } } });
      let list = await (await request('/v1/models')).json();
      assert.equal(list.data.find(m => m.id === legacy.alias).gateway.capabilities.tools, false);
      assert.equal(list.data.find(m => m.id === native.alias).gateway.capabilities.tools, true);
      const exported = (await admin('export')).config;
      assert.deepEqual(exported.models.find(m => m.id === legacy.id).capabilityPolicy, { tools: 'unsupported' });
      assert.deepEqual(exported.models.find(m => m.model === catalog.id).capabilityPolicy, catalog.capabilityPolicy);
      assert.ok(!exported.models.some(m => m.model === 'should-not-save'));
      const malformed = structuredClone(exported); malformed.models[0].capabilityPolicy = { invented: 'unsupported' };
      await admin('import', { config: malformed }, 400);
      await admin('import', { config: exported });
      assert.deepEqual((await admin('state')).config.models.find(m => m.id === legacy.id).capabilityPolicy, { tools: 'unsupported' });
      await admin('models/save', { model: { id: legacy.id, model: 'changed-id' } });
      assert.equal((await admin('state')).config.models.find(m => m.id === legacy.id).capabilityPolicy, undefined);
    });
  }
} finally { globalThis.fetch = originalFetch; }
console.log(`Capability routing: ${passed} groups passed`);
