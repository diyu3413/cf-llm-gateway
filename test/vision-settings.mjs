// Source-only settings/admin regressions. No build, real KV or upstream requests.
import assert from 'node:assert/strict';
import { handleAdminApi } from '../src/routes/admin.js';
import { createSession } from '../src/lib/auth.js';
import { CONFIG_KEY, DEFAULT_SETTINGS, invalidateCaches, loadConfig, saveConfig } from '../src/lib/config.js';

let passed = 0;
function check(name, condition) { assert.ok(condition, name); passed++; console.log('  OK ' + name); }
class MemKV {
  records = new Map(); writes = 0;
  async get(key, options) { const value = this.records.get(key); return value === undefined ? null : options?.type === 'json' ? JSON.parse(value) : value; }
  async put(key, value) { this.writes++; this.records.set(key, value); }
}
const env = { admin_password: 'local-settings-test', KV: new MemKV() };
const cookie = 'gw_session=' + encodeURIComponent(await createSession(env));
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('Settings tests must not call any upstream'); };
const provider = { id: 'prov_vision', name: 'Visual provider', type: 'custom', enabled: true, baseUrl: 'https://vision.example/v1', apiKey: 'local-test-key', authStyle: 'bearer' };
const model = { id: 'mdl_vision', providerId: provider.id, alias: 'visual-alias', model: 'gpt-4o', kind: 'chat', enabled: true, caps: { vision: true, text: true } };
function fixture() { return { providers: [structuredClone(provider)], models: [structuredClone(model)], defaultModel: model.id, settings: { ...DEFAULT_SETTINGS } }; }
async function seed(config = fixture()) { invalidateCaches(); return saveConfig(env, config); }
async function call(action, body) {
  const url = new URL('https://gateway.example/admin/api/' + action);
  const request = new Request(url, { method: body === undefined ? 'GET' : 'POST', headers: { cookie, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const response = await handleAdminApi(request, env, { waitUntil() {} }, url);
  return { status: response.status, data: await response.json() };
}
async function stored() { return loadConfig(env, { fresh: true }); }
async function rejected(name, cfg, id, action = 'settings/save') {
  await seed(cfg);
  const before = env.KV.writes, snapshot = env.KV.records.get(CONFIG_KEY);
  const result = await call(action, action === 'import' ? { config: { ...cfg, settings: { ...cfg.settings, visionModelId: id } } } : { settings: { visionModelId: id } });
  check(name + ' rejected with actionable ID error', result.status === 400 && result.data.error.code === 'invalid_vision_model' && result.data.error.message.includes('视觉模型选择'));
  check(name + ' does not write or overwrite config', env.KV.writes === before && env.KV.records.get(CONFIG_KEY) === snapshot);
}

try {
  check('default vision is disabled', DEFAULT_SETTINGS.visionModelId === '');
  const legacy = fixture(); delete legacy.settings.visionModelId;
  env.KV.records.set(CONFIG_KEY, JSON.stringify(legacy)); invalidateCaches();
  check('legacy persisted config defaults disabled', (await stored()).settings.visionModelId === '');
  await seed();
  let result = await call('settings/save', { settings: { ...DEFAULT_SETTINGS, visionModelId: model.id, maxAttempts: 8 } });
  check('valid internal ID saves unchanged as a string', result.status === 200 && result.data.settings.visionModelId === model.id && typeof result.data.settings.visionModelId === 'string');
  check('numeric settings continue to normalize', result.data.settings.maxAttempts === 8);
  result = await call('state');
  check('state exposes vision setting without provider secret', result.data.config.settings.visionModelId === model.id && result.data.config.providers[0].apiKey === undefined);
  result = await call('export');
  const exported = result.data.config;
  check('export retains the internal model ID', exported.settings.visionModelId === model.id);
  exported.models[0].alias = 'renamed-alias';
  result = await call('import', { config: exported });
  check('import accepts valid ID independent of alias', result.status === 200 && (await stored()).settings.visionModelId === model.id);
  const partialSettings = { ...DEFAULT_SETTINGS, maxAttempts: 4 }; delete partialSettings.visionModelId;
  await call('settings/save', { settings: partialSettings });
  check('settings update omitting vision retains selected ID', (await stored()).settings.visionModelId === model.id);
  await call('settings/save', { settings: { ...DEFAULT_SETTINGS, visionModelId: '' } });
  check('empty string explicitly disables', (await stored()).settings.visionModelId === '');

  for (const id of [null, 0, false, {}, [], 'missing', 'visual-alias', 'gpt-4o']) {
    await rejected('invalid ID ' + JSON.stringify(id), fixture(), id);
  }
  const cases = [
    ['disabled model', (cfg) => { cfg.models[0].enabled = false; }],
    ['image generation model', (cfg) => { cfg.models[0].kind = 'image'; }],
    ['legacy missing kind', (cfg) => { delete cfg.models[0].kind; }],
    ['explicit false overrides gpt-4o heuristic', (cfg) => { cfg.models[0].caps.vision = false; }],
    ['missing vision capability', (cfg) => { delete cfg.models[0].caps.vision; }],
    ['truthy non-boolean vision', (cfg) => { cfg.models[0].caps.vision = 'true'; }],
    ['missing provider', (cfg) => { cfg.providers = []; }],
    ['disabled provider', (cfg) => { cfg.providers[0].enabled = false; }],
    ['missing provider URL', (cfg) => { cfg.providers[0].baseUrl = ''; }],
    ['non-HTTP provider URL', (cfg) => { cfg.providers[0].baseUrl = 'file:///etc/passwd'; }],
    ['malformed provider URL', (cfg) => { cfg.providers[0].baseUrl = 'not-a-url'; }],
    ['missing upstream ID', (cfg) => { cfg.models[0].model = ''; }],
  ];
  for (const [name, mutate] of cases) {
    const cfg = fixture(); mutate(cfg);
    await rejected(name, cfg, model.id);
    await rejected('import ' + name, cfg, model.id, 'import');
  }
  await rejected('import malformed reference', fixture(), null, 'import');
  await rejected('import missing model', fixture(), 'mdl_missing', 'import');

  await seed({ ...fixture(), settings: { ...DEFAULT_SETTINGS, visionModelId: model.id } });
  result = await call('import', { config: { providers: [provider], models: [model], settings: { maxAttempts: 3 } } });
  check('partial old import defaults disabled instead of retaining old selection', result.status === 200 && (await stored()).settings.visionModelId === '' && (await stored()).settings.maxAttempts === 3);
  result = await call('import', { config: { providers: [provider], models: [model] } });
  check('import without settings defaults disabled', result.status === 200 && (await stored()).settings.visionModelId === '');

  for (const action of ['models/delete', 'providers/delete']) {
    await seed({ ...fixture(), settings: { ...DEFAULT_SETTINGS, visionModelId: model.id } });
    await call(action, { id: action === 'models/delete' ? model.id : provider.id });
    check(action + ' clears selected vision ID', (await stored()).settings.visionModelId === '');
  }
  const extra = { ...model, id: 'mdl_other' };
  const cfg = fixture(); cfg.models.push(extra); cfg.settings.visionModelId = model.id;
  await seed(cfg); await call('models/delete', { id: extra.id });
  check('deleting unrelated model preserves selection', (await stored()).settings.visionModelId === model.id);

  for (const [name, patch] of [['disabled', { enabled: false }], ['capability removed', { caps: { vision: false } }], ['kind changed', { kind: 'image' }]]) {
    const cfg = fixture(); cfg.settings.visionModelId = model.id; await seed(cfg);
    result = await call('models/save', { model: { ...model, ...patch } });
    check('model ' + name + ' returns explicit warning and retains invalid selection', result.status === 200 && result.data.warning.includes('视觉模型选择无效') && (await stored()).settings.visionModelId === model.id);
    result = await call('settings/save', { settings: { visionModelId: model.id } });
    check('invalid selection cannot be resaved after model ' + name, result.status === 400);
    result = await call('settings/save', { settings: { visionModelId: '' } });
    check('invalid selection can be explicitly cleared after model ' + name, result.status === 200);
  }
  await seed({ ...fixture(), settings: { ...DEFAULT_SETTINGS, visionModelId: model.id } });
  result = await call('providers/save', { provider: { ...provider, enabled: false } });
  check('provider disable returns explicit warning while retaining ID', result.status === 200 && result.data.warning.includes('提供商已停用') && (await stored()).settings.visionModelId === model.id);
  result = await call('providers/save', { provider });
  check('provider re-enable resolves invalid state', result.status === 200 && result.data.warning === '');

  const keyless = fixture(); keyless.providers[0].apiKey = ''; await seed(keyless);
  result = await call('settings/save', { settings: { visionModelId: model.id } });
  check('keyless compatible provider can be selected like the main chain', result.status === 200);
  console.log('\nVision settings: ' + passed + ' passed, 0 failed');
} finally { globalThis.fetch = originalFetch; invalidateCaches(); }
