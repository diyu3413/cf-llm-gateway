// Optional real-browser checks; see test/browser.md for local/CI execution.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_SETTINGS } from '../src/lib/config.js';
import { renderAdminPage } from '../src/ui/html.js';
import { PROVIDER_PRESETS, GEMINI_NATIVE_BASE } from '../src/lib/presets.js';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE_PATH || 'playwright');
const errors = [], writes = [];
const state = {
  kvBound: true, aiBound: false, agent: true, presets: PROVIDER_PRESETS, keys: [], cooldown: [], defaults: {},
  config: {
    providers: [{ id: 'p1', name: '浏览器测试提供商', baseUrl: 'https://provider.invalid/v1', enabled: true, authStyle: 'bearer', keyMask: '***' }],
    models: ['default', 'upstream', 'manual'].map((source, i) => ({
      id: 'm' + i, alias: '对话模型 ' + (i + 1), model: 'example/model-' + i, providerId: 'p1', enabled: i !== 2,
      kind: 'chat', caps: { text: true, tools: true }, dropParams: [], contextWindow: 128000, contextWindowSource: source,
    })),
    defaultModel: 'm0', settings: { ...DEFAULT_SETTINGS, trackUsage: true, usageFlushSeconds: 300 },
  },
  usage: { keys: [{ id: 'asr-key', name: '转写测试密钥', exists: true, calls: 2, byEndpoint: [{ name: 'audio/transcriptions', calls: 2, audioSeconds: 2.125, durationReports: 1 }] }],
    totals: { calls: 2 }, persisted: true, tracking: true, flushSeconds: 300 },
  stats: { startedAt: Date.now(), requests: 0, success: 0, failed: 0, byModel: {} },
  disguise: { enabled: false, target: '' },
};
state.config.models.push({ id: 'image-fx', alias: '生图模型', model: 'gpt-image-browser', providerId: 'p1', enabled: true,
  kind: 'image', caps: {}, dropParams: [] });
state.config.models.push({ id: 'audio-fx', alias: '转写模型', model: 'whisper-browser', providerId: 'p1', enabled: true,
  kind: 'transcription', caps: {}, dropParams: [] });
const server = createServer(async (req, res) => {
  if (req.url === '/admin') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(renderAdminPage());
  }
  let raw = ''; for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : null;
  if (req.method === 'POST') writes.push({ path: req.url, body });
  let data = { ok: true };
  if (req.url.endsWith('/session')) data = { authed: true, hasPassword: true };
  if (req.url.endsWith('/state')) data = state;
  if (req.url.endsWith('/usage')) data = { usage: state.usage };
  if (req.url.endsWith('/providers/save')) {
    const { apiKey, ...provider } = body.provider;
    state.config.providers.push({ ...provider, id: 'p-gemini', keyMask: '****' });
  }
  if (req.url.endsWith('/settings/save')) state.config.settings = { ...state.config.settings, ...body.settings };
  if (req.url.endsWith('/models/save')) state.config.models = state.config.models.map((m) => m.id === body.model.id ? { ...m, ...body.model } : m);
  res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data));
});
let browser;
try {
  await new Promise((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done); });
  browser = await chromium.launch({ headless: true, executablePath: process.env.BROWSER_EXECUTABLE || undefined });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('http://127.0.0.1:' + server.address().port + '/admin');
  await page.getByRole('heading', { name: '概览', exact: true }).waitFor();
  const paint = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const tab = async (id) => {
    if (await page.locator('#menuBtn').isVisible()) await page.locator('#menuBtn').click();
    await page.locator('[data-tab="' + id + '"]').click();
    await paint();
    assert.equal(await page.locator('[aria-current="page"]').getAttribute('data-tab'), id);
  };
  for (const width of [320, 390, 768, 840, 841, 1280]) {
    await page.setViewportSize({ width, height: 820 }); await paint();
    for (const id of ['overview', 'providers', 'models', 'settings']) {
      await tab(id);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), id + ' does not overflow at ' + width);
      if (process.env.BROWSER_OUTPUT_DIR && id === 'models' && [320, 390, 1280].includes(width)) {
        if (width <= 840) await page.locator('#rail').evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished.catch(() => {}))));
        await mkdir(process.env.BROWSER_OUTPUT_DIR, { recursive: true });
        await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect.getComputedTiming().iterations !== Infinity).map((a) => a.finished.catch(() => {}))));
        await page.screenshot({ path: join(process.env.BROWSER_OUTPUT_DIR, 'gateway-models-' + width + '.png'), fullPage: true });
      }
    }
    if (width <= 840) {
      await page.locator('#menuBtn').click();
      assert.equal(await page.evaluate(() => document.activeElement.id), 'navClose');
      await page.locator('#rail button:visible').last().focus(); await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'navClose');
      await page.keyboard.press('Escape');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'menuBtn');
      assert.equal(await page.locator('main').evaluate((el) => el.inert), false);
    }
  }
  await page.setViewportSize({ width: 320, height: 820 });
  await tab('models');
  assert.ok(await page.locator('.model-context').first().textContent().then((text) => text.includes('默认预填')));
  assert.equal(await page.getByText('已停用', { exact: true }).count(), 1);
  const imageRow = page.locator('.model-item').filter({ hasText: '生图模型' });
  assert.equal(await imageRow.locator('.model-context').textContent(), '同步生成 / 编辑 · 单张 PNG');
  assert.equal(await imageRow.getByRole('button', { name: '测试' }).isDisabled(), true);
  assert.equal(await imageRow.getByRole('button', { name: '设为默认' }).count(), 0);
  await imageRow.locator('summary').click();
  assert.equal(await imageRow.getByText('OpenAI 兼容 Images (HTTP)', { exact: true }).isVisible(), true);
  const audioRow = page.locator('.model-item').filter({ hasText: '转写模型' });
  assert.equal(await audioRow.locator('.model-context').textContent(), '同步转写 · PCM WAV / MP3');
  assert.equal(await audioRow.getByRole('button', { name: '测试' }).isDisabled(), true);
  assert.equal(await audioRow.getByRole('button', { name: '设为默认' }).count(), 0);
  await audioRow.locator('summary').click();
  assert.equal(await audioRow.getByText('OpenAI 兼容 Audio (HTTP)', { exact: true }).isVisible(), true);
  await audioRow.getByRole('button', { name: '编辑' }).click();
  assert.equal(await page.locator('#mKind').inputValue(), 'transcription');
  await page.keyboard.press('Escape');
  await page.locator('.model-details summary').first().click();
  assert.ok(await page.locator('.model-facts').first().isVisible());
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.locator('[data-edit="m0"]').click();
  const capability = page.getByRole('combobox', { name: '工具调用', exact: true });
  assert.equal(await capability.inputValue(), '');
  await capability.selectOption('unsupported');
  assert.ok(await page.getByRole('dialog').evaluate((el) => el.scrollWidth <= el.clientWidth), 'capability editor does not overflow at 320px');
  const context = page.getByRole('spinbutton', { name: '上下文窗口（token）', exact: true });
  await context.fill('0');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.locator('#mContextError').waitFor();
  assert.equal(await context.getAttribute('aria-invalid'), 'true');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'mContextWindow');
  assert.equal(writes.filter((r) => r.path.endsWith('/models/save')).length, 0);
  if (process.env.BROWSER_OUTPUT_DIR) await page.screenshot({ path: join(process.env.BROWSER_OUTPUT_DIR, 'gateway-model-error-320.png'), fullPage: true });
  await context.fill('65536');
  assert.equal(await context.getAttribute('aria-invalid'), null);
  assert.ok((await page.locator('#mContextHint').textContent()).includes('保存后来源：手动设置'));
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByText('上下文 65536 tokens · 手动设置', { exact: true }).waitFor();
  const saved = writes.find((r) => r.path.endsWith('/models/save')).body.model;
  assert.equal(saved.contextWindow, 65536); assert.equal(saved.contextWindowSource, 'manual');
  assert.deepEqual(saved.capabilityPolicy, { tools: 'unsupported' });
  await page.locator('[data-edit="m0"]').click();
  assert.equal(await context.inputValue(), '65536');
  assert.equal(await capability.inputValue(), 'unsupported');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await tab('providers');
  await page.locator('#addProv').click();
  await page.locator('#pType').selectOption('gemini-native');
  assert.equal(await page.locator('#pProtocol').inputValue(), 'gemini-native');
  assert.match(await page.locator('#pProtocol option:checked').textContent(), /识图/);
  assert.match(await page.locator('#pProtocolHint').textContent(), /内联图片理解/);
  assert.equal(await page.locator('#pAuth').inputValue(), 'x-goog-api-key');
  assert.equal(await page.locator('#pAuth').isDisabled(), true);
  assert.equal(await page.locator('#pUrl').inputValue(), GEMINI_NATIVE_BASE);
  assert.equal(await page.locator('#pUrl').evaluate(el => el.readOnly), true);
  assert.ok(await page.getByRole('dialog').evaluate(el => el.scrollWidth <= el.clientWidth), 'Gemini setup does not overflow at 320px');
  await page.locator('#pKey').fill('only-a-browser-fixture');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.locator('[data-edit="p-gemini"]').click();
  assert.equal(await page.locator('#pProtocol').inputValue(), 'gemini-native');
  assert.equal(await page.locator('#pKey').inputValue(), '');
  assert.equal(writes.find(r => r.path.endsWith('/providers/save')).body.provider.protocol, 'gemini-native');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await tab('models');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  if (await page.evaluate(() => document.documentElement.dataset.theme !== 'dark')) {
    await page.locator('#menuBtn').click(); await page.locator('#themeBtn').click(); await page.keyboard.press('Escape');
  }
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
  if (process.env.BROWSER_OUTPUT_DIR) {
    await page.setViewportSize({ width: 390, height: 820 }); await paint();
    await page.screenshot({ path: join(process.env.BROWSER_OUTPUT_DIR, 'gateway-models-dark-390.png'), fullPage: true });
  }
  assert.equal(await page.locator('[data-edit="m0"]').evaluate((el) => getComputedStyle(el).animationName), 'none');
  await tab('usage');
  await page.locator('[data-detail="asr-key"]').click();
  assert.equal(await page.getByText('audio/transcriptions · 2 · 已报时长 2.125 秒（1 次）', { exact: true }).isVisible(), true);
  // Global media selectors preserve the visual settings layout and post string IDs.
  state.config.providers.push({ id: 'native-media', name: 'Native (not supported)', transport: 'workers_ai', enabled: true });
  state.config.providers.push({ id: 'responses-media', name: 'Responses 图片上游', baseUrl: 'https://responses.invalid/v1', protocol: 'responses', enabled: true });
  state.config.models.push({ id: 'native-picture', alias: '不支持的原生生图', model: 'flux', kind: 'image', providerId: 'native-media', enabled: true });
  state.config.models.push({ id: 'disabled-speech', alias: '停用转写', model: 'whisper', kind: 'transcription', providerId: 'p1', enabled: false });
  state.config.models.push({ id: 'responses-picture', alias: '只走 Responses 的图片模型', model: 'responses-main', kind: 'image', providerId: 'responses-media', enabled: true });
  await page.reload(); await page.getByRole('heading', { name: '概览', exact: true }).waitFor(); await tab('models');
  await page.locator('[data-edit="responses-picture"]').click();
  await page.getByLabel('Responses 图片工具模型（可选）').fill('picture-tool');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.equal(state.config.models.find(m => m.id === 'responses-picture').imageToolModel, 'picture-tool');
  await tab('settings');
  const rewriteCard = page.getByRole('heading', { name: '请求改写', exact: true }).locator('..');
  assert.deepEqual(await rewriteCard.locator('label[for]').allTextContents(), ['视觉模型选择', '生图模型选择', 'STT 模型选择']);
  for (const [key, id, enabledOptions, disabledOption] of [
    ['imageModelId', 'responses-picture', ['', 'image-fx', 'responses-picture'], 'native-picture'],
    ['sttModelId', 'audio-fx', ['', 'audio-fx'], 'disabled-speech'],
  ]) {
    const select = page.locator('#set-' + key);
    assert.equal(await select.inputValue(), '');
    assert.deepEqual(await select.locator('option:enabled').evaluateAll(options => options.map(option => option.value)), enabledOptions);
    assert.equal(await select.locator('option[value="' + disabledOption + '"]').isDisabled(), true);
    await select.selectOption(id);
    assert.equal(await select.getAttribute('aria-invalid'), 'false');
    assert.match(await page.locator('#status-' + key).textContent(), /可能增加费用/);
  }
  await page.getByRole('button', { name: '保存设置', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#set-imageModelId')?.value === 'responses-picture' && !document.querySelector('#saveSet')?.disabled);
  assert.equal(writes.filter(r => r.path.endsWith('/settings/save')).length, 1);
  assert.equal(writes.find(r => r.path.endsWith('/settings/save')).body.settings.sttModelId, 'audio-fx');
  await page.reload(); await page.getByRole('heading', { name: '概览', exact: true }).waitFor(); await tab('settings');
  assert.equal(await page.locator('#set-imageModelId').inputValue(), 'responses-picture');
  assert.equal(await page.locator('#set-sttModelId').inputValue(), 'audio-fx');
  for (const width of [320, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 }); await paint();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'media settings fit at ' + width);
    if (process.env.BROWSER_OUTPUT_DIR && [390, 1440].includes(width)) {
      await rewriteCard.screenshot({ path: join(process.env.BROWSER_OUTPUT_DIR, 'gateway-media-settings-' + width + '.png') });
    }
  }
  state.config.settings.imageModelId = 'deleted-picture';
  state.config.settings.sttModelId = 'disabled-speech';
  await page.reload(); await page.getByRole('heading', { name: '概览', exact: true }).waitFor();
  assert.equal(await page.getByRole('status').filter({ hasText: '生图模型选择无效' }).count(), 1);
  await tab('settings');
  assert.equal(await page.locator('#set-imageModelId').inputValue(), 'deleted-picture');
  assert.equal(await page.locator('#set-sttModelId').inputValue(), 'disabled-speech');
  assert.equal(await page.locator('#set-sttModelId option:checked').isDisabled(), true);
  assert.equal(await page.locator('#set-imageModelId').getAttribute('aria-invalid'), 'true');
  await page.getByRole('button', { name: '保存设置', exact: true }).click();
  assert.equal(writes.filter(r => r.path.endsWith('/settings/save')).length, 1);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'set-imageModelId');
  await page.locator('#set-imageModelId').selectOption(''); await page.locator('#set-sttModelId').selectOption('');
  await page.getByRole('button', { name: '保存设置', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#set-imageModelId')?.value === '' && !document.querySelector('#saveSet')?.disabled);
  assert.equal(writes.filter(r => r.path.endsWith('/settings/save')).length, 2);
  assert.equal(state.config.settings.imageModelId, ''); assert.equal(state.config.settings.sttModelId, '');
  assert.deepEqual(errors, []);
  console.log('PASS: gateway navigation, mobile drawer focus, 320–1280px layout, field error focus and persisted context/capability edits, native Gemini setup, image/audio model controls, and persisted global media selectors with stale-selection recovery');
} finally {
  if (browser) await browser.close();
  server.closeAllConnections(); await new Promise((done) => server.close(done));
}
