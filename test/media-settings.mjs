// Global media delegation: exercise both source and the deployable Pages bundle.
import assert from 'node:assert/strict';
import source from '../src/index.js';
import pages from '../dist/_worker.js';
import { createSession, hashApiKey } from '../src/lib/auth.js';
import { DEFAULT_SETTINGS, loadConfig, saveConfig, saveKeys } from '../src/lib/config.js';
import { pcmWav } from './fixtures/audio.mjs';

class MediaSettingsKV {
  data = new Map(); writes = 0;
  async get(key, options) { const value = this.data.get(key); return value === undefined ? null : options?.type === 'json' ? JSON.parse(value) : value; }
  async put(key, value) { this.writes++; this.data.set(key, String(value)); }
}
const provider = { id: 'http', name: 'Media provider', type: 'custom', enabled: true, baseUrl: 'https://media.invalid/v1', apiKey: 'local-private-key' };
const taskModel = (id, kind) => ({ id, alias: id + '-alias', model: id + '-upstream', kind, providerId: 'http', enabled: true });
const fixture = () => ({ providers: [structuredClone(provider)], models: [taskModel('chat', 'chat'), taskModel('picture', 'image'), taskModel('other-picture', 'image'),
  taskModel('speech', 'transcription'), taskModel('other-speech', 'transcription'), taskModel('tts', 'audio')], defaultModel: 'chat', settings: { ...DEFAULT_SETTINGS, trackUsage: false } });
const specs = [{ key: 'imageModelId', id: 'picture', kind: 'image', code: 'invalid_image_model' }, { key: 'sttModelId', id: 'speech', kind: 'transcription', code: 'invalid_stt_model' }];
const originalFetch = globalThis.fetch;
try {
  for (const [label, worker] of [['source', source], ['Pages', pages]]) {
    const env = { KV: new MediaSettingsKV(), admin_password: 'local-media-settings', url: 'off', SILENCE_ERRORS: '1' };
    const cookie = 'gw_session=' + encodeURIComponent(await createSession(env));
    const token = 'sk-gw-media-' + label;
    await saveKeys(env, [{ id: label, hash: await hashApiKey(token), enabled: true, name: label }]);
    const ctx = { waitUntil() {} };
    const calls = [];
    let upstreamStatus = 200;
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      if (upstreamStatus !== 200) return new Response('private upstream error', { status: upstreamStatus });
      return String(url).endsWith('transcriptions') ? Response.json({ text: 'recognized text', usage: { type: 'duration', seconds: 1.5 } })
        : Response.json({ created: 1, data: [{ b64_json: 'iVBORw0KGgo=' }] });
    };
    const seed = async (config = fixture()) => {
      calls.length = 0; upstreamStatus = 200; env.KV = new MediaSettingsKV();
      await saveKeys(env, [{ id: label, hash: await hashApiKey(token), enabled: true, name: label }]);
      await saveConfig(env, config);
    };
    const stored = () => loadConfig(env, { fresh: true });
    const admin = (path, body) => worker.fetch(new Request('https://gateway.invalid/admin/api/' + path, {
      method: body === undefined ? 'GET' : 'POST', headers: { cookie, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    }), env, ctx);
    const request = (path, body) => worker.fetch(new Request('https://gateway.invalid' + path, { method: 'POST',
      headers: { Authorization: 'Bearer ' + token, ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }) },
      body: body instanceof FormData ? body : JSON.stringify(body) }), env, ctx);
    const image = (model, path = '/v1/images/generations') => request(path, { prompt: 'a lighthouse', ...(model === undefined ? {} : { model }) });
    const audio = (model, path = '/v1/audio/transcriptions') => {
      const form = new FormData(); form.set('file', new Blob([pcmWav()], { type: 'audio/wav' }), 'private-recording.wav');
      if (model !== undefined) form.set('model', model);
      return request(path, form);
    };
    const error = async (response, status, code) => { assert.equal(response.status, status); assert.equal((await response.json()).error.code, code); };
    for (const spec of specs) {
      assert.equal(DEFAULT_SETTINGS[spec.key], '');
      const legacy = fixture(); delete legacy.settings[spec.key]; await seed(legacy);
      assert.equal((await stored()).settings[spec.key], '');
      assert.equal((await admin('settings/save', { settings: { [spec.key]: spec.id } })).status, 200);
      assert.equal((await stored()).settings[spec.key], spec.id);
      assert.equal((await admin('settings/save', { settings: { maxAttempts: 4 } })).status, 200);
      assert.equal((await stored()).settings[spec.key], spec.id);
      const state = await (await admin('state')).json();
      assert.equal(state.config.settings[spec.key], spec.id); assert.equal(state.config.providers[0].apiKey, undefined);
      const exported = (await (await admin('export')).json()).config;
      exported.models.find((m) => m.id === spec.id).alias = 'renamed';
      assert.equal((await admin('import', { config: exported })).status, 200);
      assert.equal((await stored()).settings[spec.key], spec.id);
      for (const id of [null, 0, false, {}, [], 'missing', spec.id + '-alias', spec.id + '-upstream', 'chat', 'tts']) {
        for (const route of ['settings/save', 'import']) {
          await seed(); const before = env.KV.writes;
          await error(await admin(route, route === 'import' ? { config: { ...fixture(), settings: { [spec.key]: id } } } : { settings: { [spec.key]: id } }), 400, spec.code);
          assert.equal(env.KV.writes, before); assert.equal(calls.length, 0);
        }
      }
      const mutations = [
        cfg => { cfg.models.find(m => m.id === spec.id).enabled = false; },
        cfg => { cfg.models.find(m => m.id === spec.id).kind = 'chat'; },
        cfg => { cfg.models.find(m => m.id === spec.id).model = ''; },
        cfg => { cfg.providers = []; },
        cfg => { cfg.providers[0].enabled = false; },
        cfg => { cfg.providers[0].transport = 'workers_ai'; },
        cfg => { cfg.providers[0].protocol = 'gemini-native'; },
        ...(spec.kind === 'transcription' ? [cfg => { cfg.providers[0].protocol = 'responses'; }] : []),
        ...['', 'invalid', 'file:///tmp/media', 'https://u:p@media.invalid', 'https://media.invalid?secret=1', 'https://media.invalid/#fragment'].map(url => cfg => { cfg.providers[0].baseUrl = url; }),
      ];
      for (const mutate of mutations) {
        const config = fixture(); mutate(config); await seed(config); const before = env.KV.writes;
        await error(await admin('settings/save', { settings: { [spec.key]: spec.id } }), 400, spec.code);
        assert.equal(env.KV.writes, before); assert.equal(calls.length, 0);
      }
      const config = fixture(); config.settings[spec.key] = spec.id; await seed(config);
      let response = await admin('models/save', { model: { ...config.models.find(m => m.id === spec.id), enabled: false } });
      assert.equal(response.status, 200); assert.ok((await response.json()).warning.includes('模型已停用'));
      assert.equal((await stored()).settings[spec.key], spec.id);
      await error(await admin('settings/save', { settings: { maxAttempts: 3 } }), 400, spec.code);
      assert.equal((await admin('settings/save', { settings: { [spec.key]: '' } })).status, 200);
      await seed(config); response = await admin('providers/save', { provider: { ...provider, enabled: false } });
      assert.equal(response.status, 200); assert.ok((await response.json()).warning.includes('模型选择无效'));
      assert.equal((await stored()).settings[spec.key], spec.id);
      for (const [route, id, expected] of [['models/delete', 'tts', spec.id], ['models/delete', spec.id, ''], ['providers/delete', 'http', '']]) {
        await seed(config); assert.equal((await admin(route, { id })).status, 200); assert.equal((await stored()).settings[spec.key], expected);
      }
      await seed(config); assert.equal((await admin('import', { config: { providers: [provider], models: fixture().models } })).status, 200);
      assert.equal((await stored()).settings[spec.key], '');
    }
    console.log('PASS ' + label + ': settings validation, persistence, import/export, lifecycle warnings and deletion');

    const config = fixture(); config.settings.imageModelId = 'picture'; config.settings.sttModelId = 'speech';
    // The selected ID must not be re-resolved through another model's alias.
    config.models.find(m => m.id === 'other-picture').alias = 'picture';
    for (const [invoke, spec, endpoint] of [[image, specs[0], 'images/generations'], [audio, specs[1], 'audio/transcriptions']]) {
      for (const model of [undefined, 'AUTO', 'chat-alias', 'CHAT-UPSTREAM', 'chat']) {
        await seed(config); const response = await invoke(model);
        assert.equal(response.status, 200, await response.clone().text());
        assert.equal(response.headers.get('X-Gateway-Model'), spec.id + '-alias');
        assert.equal(response.headers.get('X-Gateway-Upstream-HTTP-Calls'), '1');
        assert.equal(calls.length, 1); assert.equal(calls[0].url, 'https://media.invalid/v1/' + endpoint);
        const body = spec.kind === 'image' ? JSON.parse(calls[0].init.body) : Object.fromEntries(calls[0].init.body);
        assert.equal(body.model, spec.id + '-upstream');
      }
      await seed(config); assert.equal((await invoke('auto', '/' + endpoint)).status, 200);
      await seed(config); assert.equal((await invoke('other-' + spec.id + '-upstream')).status, 200);
      assert.equal(spec.kind === 'image' ? JSON.parse(calls[0].init.body).model : calls[0].init.body.get('model'), 'other-' + spec.id + '-upstream');
      for (const [name, status, code] of [['not-configured', 404, spec.kind === 'image' ? 'image_model_not_found' : 'transcription_model_not_found'],
        ['tts', 400, spec.kind === 'image' ? 'incompatible_image_model' : 'incompatible_transcription_model']]) {
        await seed(config); await error(await invoke(name), status, code); assert.equal(calls.length, 0);
      }
      const prefix = spec.kind === 'image' ? 'image' : 'transcription';
      const stale = structuredClone(config); stale.models.find(m => m.id === spec.id).enabled = false;
      await seed(stale); await error(await invoke('auto'), 503, prefix + '_model_unavailable'); assert.equal(calls.length, 0);
      // Explicit valid task models still work even if the unrelated global reference is stale.
      assert.equal((await invoke('other-' + spec.id + '-upstream')).status, 200);
      const missing = structuredClone(config); missing.settings[spec.key] = 'deleted';
      await seed(missing); await error(await invoke('chat'), 503, prefix + '_model_unavailable'); assert.equal(calls.length, 0);
      const ambiguous = structuredClone(config); ambiguous.models.push({ ...taskModel('duplicate', 'chat'), alias: 'chat-alias' });
      await seed(ambiguous); await error(await invoke('chat-alias'), 400, 'ambiguous_' + prefix + '_model'); assert.equal(calls.length, 0);
      await seed(config); upstreamStatus = 429;
      await error(await invoke('chat'), 429, prefix + '_upstream_rate_limited'); assert.equal(calls.length, 1);
      await seed(config); upstreamStatus = 500;
      await error(await invoke('auto'), 502, prefix + '_upstream_error'); assert.equal(calls.length, 1);
    }
    // Only explicit auto or a named image model may receive the original bytes.
    const edit = (model) => {
      const form = new FormData(); form.set('prompt', 'edit');
      form.set('image', new Blob([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAC0lEQVR42mNgQAcAABIAAeRVjecAAAAASUVORK5CYII=', 'base64')], { type: 'image/png' }), 'image.png');
      if (model !== undefined) form.set('model', model);
      return request('/v1/images/edits', form);
    };
    await seed(config);
    await error(await edit(), 400, 'image_edit_model_required');
    await error(await edit('chat'), 400, 'incompatible_image_model');
    assert.equal(calls.length, 0);
    for (const [name, expected] of [[' AuTo ', 'picture-upstream'], ['other-picture-upstream', 'other-picture-upstream']]) {
      await seed(config);
      assert.equal((await edit(name)).status, 200);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, 'https://media.invalid/v1/images/edits');
      assert.equal(calls[0].init.body.get('model'), expected);
    }
    const staleEdit = structuredClone(config); staleEdit.models.find(m => m.id === 'picture').enabled = false;
    await seed(staleEdit);
    await error(await edit('auto'), 503, 'image_model_unavailable');
    assert.equal(calls.length, 0);
    await seed(); await error(await edit('auto'), 400, 'image_edit_model_required');
    assert.equal(calls.length, 0);
    await seed(); assert.equal((await image()).status, 200); assert.equal(calls.length, 1); // legacy first image selection
    await seed(); await error(await image('chat'), 400, 'incompatible_image_model');
    await error(await audio(), 400, 'transcription_model_required');
    await error(await audio('auto'), 400, 'transcription_model_required');
    await error(await audio('chat'), 400, 'incompatible_transcription_model'); assert.equal(calls.length, 0);
    console.log('PASS ' + label + ': global task delegation, explicit overrides, aliases, stale IDs, disabled mode and no retries');
  }
} finally { globalThis.fetch = originalFetch; }
