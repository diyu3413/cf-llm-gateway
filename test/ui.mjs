// Admin renders every tab and overlay in a stateful DOM stub, checking markup,
// keyboard/focus contracts, stale async responses and deterministic toast timers.
// The stub deliberately does not claim to verify real layout, top-layer painting or touch.

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}

// ---------- 标签配对 ----------

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr', 'path', 'circle', 'rect', 'ellipse', 'line', 'polyline', 'polygon', 'use', 'stop']);
const TAG_RE = /<\/?([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*?(\/?)>/g;

function checkBalance(html) {
  const stack = [];
  let m;
  TAG_RE.lastIndex = 0;
  while ((m = TAG_RE.exec(html))) {
    const raw = m[0];
    const tag = m[1].toLowerCase();
    const selfClosed = m[2] === '/';
    if (raw.startsWith('</')) {
      if (!stack.length) return '多出一个闭合标签 </' + tag + '>';
      const top = stack.pop();
      if (top !== tag) return '标签交叉：期望 </' + top + '>，实际 </' + tag + '>';
    } else if (!selfClosed && !VOID.has(tag)) {
      stack.push(tag);
    }
  }
  if (stack.length) return '未闭合：' + stack.map((t) => '<' + t + '>').join(' ');
  return null;
}

// ---------- Stateful DOM stub (no layout/browser claims) ----------

const captured = [];
const themeState = { theme: 'light' };
const decode = (s) => String(s).replace(/&(amp|lt|gt|quot|#39|#10);/g, (_, c) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", '#10': '\n' })[c]);
function listeners(target) {
  target._events = new Map();
  target.addEventListener = (name, fn) => {
    if (!target._events.has(name)) target._events.set(name, new Set());
    target._events.get(name).add(fn);
  };
  target.removeEventListener = (name, fn) => target._events.get(name)?.delete(fn);
  target.dispatch = (name, details = {}) => {
    const event = { target, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...details };
    for (const fn of [...(target._events.get(name) || [])]) fn(event);
    return event;
  };
}
function simpleMatches(el, selector) {
  const attrs = [...selector.matchAll(/\[([^\]=]+)(?:="?([^\]"\s]+)"?)?\]/g)];
  if (attrs.some(([, name, value]) => !el.attrs.has(name) || (value !== undefined && el.getAttribute(name) !== value))) return false;
  selector = selector.replace(/\[[^\]]+\]/g, '');
  const id = selector.match(/#([\w-]+)/)?.[1];
  if (id && el.id !== id) return false;
  const classes = [...selector.matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
  if (classes.some((c) => !el.classList.contains(c))) return false;
  const tag = selector.match(/^[a-z][\w-]*/i)?.[0];
  return !tag || el.tagName.toLowerCase() === tag.toLowerCase();
}
function matches(el, selector) {
  return selector.split(',').some((choice) => {
    const parts = choice.trim().split(/\s+/);
    if (!simpleMatches(el, parts.pop())) return false;
    let parent = el.parentNode;
    while (parts.length) {
      const part = parts.pop();
      while (parent && !simpleMatches(parent, part)) parent = parent.parentNode;
      if (!parent) return false;
      parent = parent.parentNode;
    }
    return true;
  });
}
function makeEl(tag = 'div') {
  const e = {
    tagName: tag.toUpperCase(), children: [], parentNode: null, attrs: new Map(),
    _html: '', id: '', dataset: {}, style: {}, value: '', textContent: '', checked: false,
    disabled: false, hidden: false, inert: false, type: tag === 'button' ? 'submit' : 'text', tabIndex: /^(button|input|select|textarea|a)$/.test(tag) ? 0 : -1,
    classList: {
      _s: new Set(),
      add(...c) { c.forEach((x) => this._s.add(x)); },
      remove(...c) { c.forEach((x) => this._s.delete(x)); },
      contains(c) { return this._s.has(c); },
      toggle(c, force) { if (force === undefined) force = !this.contains(c); force ? this.add(c) : this.remove(c); return force; },
    },
    offsetWidth: 1,
    setAttribute(name, value) {
      this.attrs.set(name, String(value));
      if (name === 'id') this.id = String(value);
      if (name === 'class') this.classList._s = new Set(String(value).split(/\s+/));
      if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(value);
      if (['type', 'value'].includes(name)) this[name] = decode(value);
      if (name === 'style' && /display\s*:\s*none/.test(value)) this.style.display = 'none';
      if (name === 'tabindex') this.tabIndex = Number(value);
      if (['checked', 'disabled', 'hidden'].includes(name)) this[name] = true;
    },
    getAttribute(name) { return this.attrs.get(name) ?? null; },
    removeAttribute(name) { this.attrs.delete(name); },
    getClientRects() { for (let n = this; n; n = n.parentNode) if (n.hidden || n.style.display === 'none') return []; return this.isConnected ? [{}] : []; },
    contains(child) { for (let n = child; n; n = n.parentNode) if (n === this) return true; return false; },
    focus() { document.activeElement = this; document.dispatch('focusin', { target: this }); },
    select() { this.focus(); },
    remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((x) => x !== this); this.parentNode = null; },
    click() { if (!this.disabled) { this.focus(); return this.onclick?.call(this); } },
    showModal() { this.open = true; this.attrs.set('open', ''); },
    close() { this.open = false; this.attrs.delete('open'); this.dispatch('close'); },
    appendChild(child) { child.remove(); child.parentNode = this; this.children.push(child); return child; },
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    querySelectorAll(sel) { const found = []; const walk = (node) => { for (const child of node.children) { if (matches(child, sel)) found.push(child); walk(child); } }; walk(this); return found; },
  };
  listeners(e);
  Object.defineProperty(e, 'isConnected', { get() { return this === document.body || Boolean(this.parentNode?.isConnected); } });
  Object.defineProperty(e, 'className', { get() { return [...this.classList._s].join(' '); }, set(v) { this.setAttribute('class', v); } });
  Object.defineProperty(e, 'innerHTML', {
    get() { return this._html; },
    set(v) {
      this._html = String(v); captured.push(String(v));
      this.children.forEach((child) => { child.parentNode = null; }); this.children = [];
      const stack = [this];
      for (const token of String(v).matchAll(/<\/?([a-zA-Z][\w-]*)\b([^>]*?)>|([^<]+)/g)) {
        if (token[3]) { stack[stack.length - 1].textContent += decode(token[3]); continue; }
        const [, name, attrs] = token;
        if (token[0].startsWith('</')) { if (stack.length > 1) stack.pop(); continue; }
        const child = makeEl(name.toLowerCase());
        for (const a of attrs.matchAll(/([^\s=]+)(?:="([^"]*)")?/g)) child.setAttribute(a[1], decode(a[2] || ''));
        stack[stack.length - 1].appendChild(child);
        if (name === 'option') {
          const select = stack[stack.length - 1];
          if (child.attrs.has('selected') || (!select._hasOption && !child.disabled)) select.value = child.value;
          select._hasOption = true;
        }
        if (!VOID.has(name.toLowerCase()) && !attrs.endsWith('/')) stack.push(child);
      }
    },
  });
  return e;
}

globalThis.document = {
  documentElement: { dataset: themeState },
  body: makeEl('body'), activeElement: null,
  querySelector(sel) { return this.body.querySelector(sel); },
  querySelectorAll(sel) { return this.body.querySelectorAll(sel); },
  createElement: (t) => makeEl(t), execCommand: () => true,
};
listeners(document);
const root = makeEl(); root.setAttribute('id', 'root'); document.body.appendChild(root);
const snack = makeEl(); snack.setAttribute('id', 'snack'); document.body.appendChild(snack);
const pick = (sel) => document.querySelector(sel);
globalThis.location = { origin: 'https://gw.example.com', hostname: 'gw.example.com' };
globalThis.localStorage = { getItem: () => null, setItem() {} };
if (!globalThis.navigator) globalThis.navigator = {};
Object.defineProperty(globalThis.navigator, 'clipboard', { value: { writeText: async () => {} }, configurable: true });
let mobile = false, reduced = false;
const mediaEvents = new Set();
globalThis.matchMedia = (q) => ({
  get matches() { return q.includes('max-width') ? mobile : q.includes('reduced-motion') ? reduced : false; },
  addEventListener(name, fn) { mediaEvents.add(fn); },
});
globalThis.window = { matchMedia: globalThis.matchMedia, localStorage: globalThis.localStorage };
globalThis.confirm = globalThis.alert = () => { throw new Error('Native browser prompt must not be called'); };
globalThis.URL.createObjectURL = () => 'blob:x';
globalThis.URL.revokeObjectURL = () => {};

// Deterministic timer checks; async settling uses microtasks, not these UI timers.
const nativeSetTimeout = globalThis.setTimeout;
const timers = new Map();
let nextTimer = 1;
globalThis.setTimeout = (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; };
globalThis.clearTimeout = (id) => timers.delete(id);
const fireTimer = (id) => { const timer = timers.get(id); timers.delete(id); timer?.fn(); };
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };

// ---------- 假后端 ----------

const STATE = {
  ok: true,
  kvBound: true,
  presets: [{ id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', authStyle: 'bearer', note: '示例' }],
  config: {
    providers: [{ id: 'p1', name: 'NVIDIA NIM', baseUrl: 'https://integrate.api.nvidia.com/v1', keyMask: 'nvap****abcd', authStyle: 'bearer', enabled: true }],
    models: [{ id: 'm1', providerId: 'p1', alias: 'llama-70b', model: 'meta/llama-3.3-70b-instruct', kind: 'chat', enabled: true, caps: { tools: true, vision: false }, dropParams: [] }],
    defaultModel: 'm1',
    settings: {
      strictModelRouting: false, rewriteModelName: true, maxAttempts: 6, headerTimeoutMs: 25000,
      cooldownSeconds: 180, allowAnonymousModels: false, exposeProviderInList: true,
      trackUsage: true, usageFlushSeconds: 300,
    },
    updatedAt: Date.now(),
  },
  keys: [{ id: 'k1', name: 'astrbot', prefix: 'sk-gw-abcdef', tail: 'wxyz', createdAt: Date.now(), enabled: true }],
  cooldown: [{ modelId: 'm1', secondsLeft: 42, status: 402, message: 'no balance' }],
  usage: {
    keys: [{
      id: 'k1', name: 'astrbot', prefix: 'sk-gw-abcdef', tail: 'wxyz', exists: true,
      calls: 12, prompt: 3400, completion: 1200, total: 4600, estimatedCalls: 3, lastAt: Date.now(),
      byModel: [{ name: 'llama-70b', calls: 12, tokens: 4600 }],
      byEndpoint: [{ name: 'chat', calls: 10 }, { name: 'count_tokens', calls: 2 }],
    }],
    totals: { calls: 12, prompt: 3400, completion: 1200, total: 4600, estimatedCalls: 3 },
    persisted: true, tracking: true, flushSeconds: 300, updatedAt: Date.now(), pending: 0,
  },
  disguise: { enabled: true, target: 'https://www.bing.com/', fromDefault: true },
  stats: { startedAt: Date.now(), requests: 5, success: 4, failed: 1, byModel: {}, traffic: { ingress: 12, http: 7, ai: 2, skipped: 1 } },
  defaults: {},
};

const calls = [];
const responders = new Map();
globalThis.fetch = async (url, options = {}) => {
  const u = String(url);
  const path = u.split('/admin/api/')[1];
  if (path) {
    calls.push({ path, body: options.body ? JSON.parse(options.body) : undefined });
    if (responders.has(path)) return responders.get(path)(options);
  }
  if (path === 'session') return jsonRes({ authed: true, hasPassword: true });
  if (path === 'state') return jsonRes(STATE);
  if (path === 'keys/create') return jsonRes({ key: 'sk-gw-one-time-secret' });
  if (path === 'providers/discover') return jsonRes({ ok: true, count: 1, models: [{ id: 'new-model', kind: 'chat', caps: {} }] });
  if (u.includes('/cdn-cgi/trace')) return new Response('colo=HKG\nip=1.2.3.4\nloc=HK\nhttp=http/2\n');
  return jsonRes({ ok: true });
};
function jsonRes(o, status = 200) {
  return new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
}
const defer = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

// ---------- 跑起来 ----------

const src = readFileSync(join(here, '../src/ui/app.js'), 'utf8');
const body = src.replace(/^export function uiApp\(\)\s*\{/m, '(function uiApp(){').replace(/\}\s*$/, '})');
const uiApp = new Function('return (\n' + body + '\n);')();

console.log('\n[1] 启动与登录页');
uiApp();
await settle();
ok('渲染出了内容', captured.length > 0);

const shellHtml = captured.find((h) => h.includes('class="topbar"'));
ok('顶栏渲染出来了', Boolean(shellHtml));
if (shellHtml) {
  ok('顶栏有汉堡按钮', shellHtml.includes('id="menuBtn"'));
  ok('刷新按钮用 SVG 不是 emoji', shellHtml.includes('id="reloadBtn"') && shellHtml.includes('<svg class="i"'));
  ok('退出按钮带 tonal 圆弧背景', shellHtml.includes('btn tonal small logout'));
  ok('抽屉里有夜间模式切换项', shellHtml.includes('id="themeBtn"') && shellHtml.includes('夜间模式切换'));
  ok('抽屉有遮罩层', shellHtml.includes('class="scrim"'));
  const err = checkBalance(shellHtml);
  ok('外壳标签配对正确', !err, err);
}

console.log('\n[2] 逐页渲染 + 标签配对');
// bindShell 里把 onclick 绑在 fakeList 返回的按钮上，这里挨个点一遍
const navButtons = root.querySelectorAll('.navitem[data-tab]');
const seen = {};
for (const btn of navButtons) {
  captured.length = 0;
  // 重新触发一次 bindShell 绑定：直接调用 render 路径
  const before = captured.length;
  try { pick('[data-tab="' + btn.dataset.tab + '"]').click(); } catch (e) { ok(btn.dataset.tab + ' rendering did not throw', false, e.message); }
  await settle();
  const paneHtml = pick('#pane')?.innerHTML || '';
  seen[btn.dataset.tab] = paneHtml;
}

for (const tab of ['overview', 'providers', 'models', 'keys', 'usage', 'settings', 'edge']) {
  const html = seen[tab] || '';
  if (!html) { ok(tab + ' 页渲染出内容', false, '空'); continue; }
  const err = checkBalance(html);
  ok(tab + ' 页标签配对正确', !err, err);
}

console.log('\n[3] 关键内容');
ok('概览使用通用协议标题，保留接口地址并移除 Codex 专属说明',
  ['>OpenAI 协议 · Responses</div>', '>Anthropic 协议 · messages</div>', '/v1/responses</code>', '/v1/messages</code>']
    .every(text => seen.overview?.includes(text)) && !seen.overview?.includes('Codex：Base URL'));
ok('概览区分入口、模型链调用、实际 HTTP、Workers AI 和本地跳过',
  ['网关入口 12', '上游 HTTP 7', 'Workers AI 推理调用 2', '本地跳过候选 1', '模型链调用 5', '不是平台账单'].every(text => seen.overview?.includes(text)));
ok('提供商页的操作按钮包在 .acts 里（移动端才能整行换行）', (seen.providers || '').includes('<div class="acts">'));
ok('模型链页也用 .acts', (seen.models || '').includes('<div class="acts model-acts">'));
ok('密钥页也用 .acts', (seen.keys || '').includes('<div class="acts">'));
ok('用量页有按密钥的表格', (seen.usage || '').includes('<table class="md">'));
ok('用量页显示调用次数与 token', (seen.usage || '').includes('调用次数') && (seen.usage || '').includes('输入'));
ok('用量页有重置按钮', (seen.usage || '').includes('id="resetUsage"'));
ok('设置页显示伪装域名状态', (seen.settings || '').includes('首页伪装') && (seen.settings || '').includes('www.bing.com'));
ok('设置页有用量开关', (seen.settings || '').includes('trackUsage'));
ok('设置页说明 Embeddings 不受聊天链严格路由开关影响', (seen.settings || '').includes('Embeddings 固定一个模型，不受此开关影响'));
ok('列表项里的 chip 不会被挤成竖排（有 grow 容器兜底）', (seen.providers || '').includes('class="grow"'));

console.log('\n[4] Dialog accessibility, keyboard and lifecycle');
const goTab = (tab) => pick('[data-tab="' + tab + '"]').click();
const dialog = () => pick('dialog[open]');
const countCalls = (path) => calls.filter((c) => c.path === path).length;
function assertDialog(name, dlg) {
  ok(name + ' markup balances', !checkBalance(dlg.innerHTML), checkBalance(dlg.innerHTML));
  ok(name + ' is a root-level native modal with an accessible name', dlg.parentNode === document.body && dlg.open && Boolean(dlg.getAttribute('aria-labelledby')));
  ok(name + ' has close button, scroll body and live feedback', Boolean(dlg.querySelector('#dlgClose') && dlg.querySelector('.dlgBody') && dlg.querySelector('[aria-live="polite"]')));
}

goTab('providers');
const add = pick('#addProv'); add.click();
let dlg = dialog(); assertDialog('Provider editor', dlg);
ok('Provider editor focuses preset field', document.activeElement === dlg.querySelector('#pType'));
const last = dlg.querySelector('#dlgOk'), first = dlg.querySelector('#dlgClose');
last.focus(); const forward = dlg.dispatch('keydown', { key: 'Tab' });
ok('Dialog Tab wraps last to first', forward.defaultPrevented && document.activeElement === first);
first.focus(); const backward = dlg.dispatch('keydown', { key: 'Tab', shiftKey: true });
ok('Dialog Shift+Tab wraps first to last', backward.defaultPrevented && document.activeElement === last);
add.focus(); ok('Programmatic outside focus is contained', dlg.contains(document.activeElement));
dlg.dispatch('keydown', { key: 'Escape' });
ok('Escape removes modal and restores trigger focus', !dialog() && !dlg.isConnected && document.activeElement === add && !document.body.classList.contains('dialog-open'));
ok('Dialog listeners are cleaned up', document._events.get('focusin')?.size === 0);

for (const [tab, trigger, path, title] of [
  ['providers', '[data-del="p1"]', 'providers/delete', 'Provider delete'],
  ['models', '[data-del="m1"]', 'models/delete', 'Model delete'],
  ['keys', '[data-del="k1"]', 'keys/delete', 'Key delete'],
  ['usage', '#resetUsage', 'usage/reset', 'Usage reset'],
]) {
  goTab(tab); const btn = pick(trigger); const before = countCalls(path); btn.click();
  dlg = dialog(); assertDialog(title, dlg);
  ok(title + ' starts at non-destructive Cancel and has warning semantics', document.activeElement === dlg.querySelector('#dlgCancel') && Boolean(dlg.getAttribute('aria-describedby')) && dlg.querySelector('#dlgOk').classList.contains('danger'));
  dlg.querySelector('#dlgCancel').click();
  ok(title + ' Cancel never sends mutation and returns focus', countCalls(path) === before && document.activeElement === btn && !dialog());
  btn.click(); const saved = dialog(); await saved.querySelector('#dlgOk').click(); await settle();
  ok(title + ' confirm submits once and closes', countCalls(path) === before + 1 && !dialog());
}

goTab('usage'); pick('[data-detail="k1"]').click(); dlg = dialog(); assertDialog('Usage details', dlg);
ok('Read-only details focus heading and omit redundant Cancel', document.activeElement === dlg.querySelector('h3') && !dlg.querySelector('#dlgCancel'));
dlg.querySelector('#dlgOk').click(); ok('Read-only Close dismisses', !dialog());

goTab('models'); pick('[data-edit="m1"]').click(); dlg = dialog(); assertDialog('Model editor', dlg);
ok('Model editor initial focus uses alias input', document.activeElement === dlg.querySelector('#mAlias'));
const failure = () => jsonRes({ error: { message: '保存失败 <retry>' } }, 500);
responders.set('models/save', failure);
await dlg.querySelector('#dlgOk').click(); await settle();
ok('Save failure stays visible inside modal and re-enables action', dialog() === dlg && dlg.querySelector('#dlgStatus').textContent.includes('保存失败') && !dlg.querySelector('#dlgOk').disabled && dlg.querySelector('#dlgStatus').classList.contains('error'));
ok('Modal feedback does not use hidden root snackbar', !snack.classList.contains('on'));
responders.delete('models/save'); dlg.querySelector('#dlgClose').click();

goTab('providers'); pick('#addProv').click(); dlg = dialog();
const pendingSave = defer(); responders.set('providers/save', () => pendingSave.promise);
const submit = dlg.querySelector('#dlgOk').click();
await dlg.querySelector('#dlgOk').onclick();
ok('Async modal suppresses duplicate submit and retains close control', countCalls('providers/save') === 1 && dlg.querySelector('#dlgOk').disabled && !dlg.querySelector('#dlgClose').disabled);
dlg.querySelector('#dlgClose').click();
const oldHtml = pick('#pane').innerHTML; pendingSave.resolve(jsonRes({ ok: true })); await submit; await settle();
ok('Closing a pending save prevents late repaint or success toast', !dialog() && pick('#pane').innerHTML === oldHtml && !snack.classList.contains('on'));
responders.delete('providers/save');

pick('#addProv').click(); dlg = dialog();
responders.set('state', () => jsonRes({ error: { message: 'state unavailable' } }, 500));
await dlg.querySelector('#dlgOk').click();
const saveCount = countCalls('providers/save');
ok('Successful mutation plus failed refresh offers safe refresh-only retry', dlg.querySelector('#dlgOk').textContent === '重试刷新' && dlg.querySelector('#dlgStatus').textContent.includes('操作已完成'));
responders.delete('state'); await dlg.querySelector('#dlgOk').click(); await settle();
ok('Refresh retry never repeats mutation', countCalls('providers/save') === saveCount && !dialog());

goTab('providers');
const pendingDiscovery = defer(); responders.set('providers/discover', () => pendingDiscovery.promise);
pick('[data-discover="p1"]').click(); const abandoned = dialog(); abandoned.querySelector('#dlgClose').click();
pick('#addProv').click(); const replacement = dialog(); const abandonedHtml = abandoned.innerHTML;
pendingDiscovery.resolve(jsonRes({ ok: true, count: 1, models: [{ id: 'late-model', kind: 'chat', caps: {} }] })); await settle();
ok('Late discovery cannot modify a closed or replacement dialog', !abandoned.isConnected && abandoned.innerHTML === abandonedHtml && dialog() === replacement && !replacement.innerHTML.includes('late-model'));
replacement.dismiss(); responders.delete('providers/discover');
pick('[data-discover="p1"]').click(); await settle(); dlg = dialog(); assertDialog('Discovery', dlg);
dlg.querySelector('#manual').value = 'new-model, manual-model';
const cb = dlg.querySelector('[data-mid="new-model"]'); cb.checked = true; cb.onchange();
await dlg.querySelector('#dlgOk').click(); await settle();
const added = calls.filter((c) => c.path === 'models/add').at(-1)?.body;
ok('Discovery supports keyboard checkbox plus deduplicated manual entries', added?.models.length === 2 && added.models[0].id === 'new-model');
responders.set('providers/discover', () => jsonRes({ ok: false, message: 'upstream unavailable' }));
goTab('providers'); pick('[data-discover="p1"]').click(); await settle(); dlg = dialog();
await dlg.querySelector('#dlgOk').click();
ok('Failed discovery manual fallback validates inside dialog', dlg.querySelector('#dlgStatus').textContent.includes('至少一个模型'));
dlg.querySelector('#manual').value = 'fallback-model'; await dlg.querySelector('#dlgOk').click();
ok('Failed discovery manual fallback saves successfully', !dialog()); responders.delete('providers/discover');

goTab('settings'); pick('#impBtn').click(); dlg = dialog(); assertDialog('Configuration import', dlg);
ok('Import focuses textarea and styles destructive action', document.activeElement === dlg.querySelector('#impText') && dlg.querySelector('#dlgOk').classList.contains('danger'));
dlg.querySelector('#impText').value = '{invalid'; await dlg.querySelector('#dlgOk').click();
ok('Invalid import never calls API and reports inline', countCalls('import') === 0 && dlg.querySelector('#dlgStatus').textContent.includes('JSON'));
dlg.querySelector('#impText').value = '{}'; await dlg.querySelector('#dlgOk').click(); ok('Valid import closes', !dialog() && countCalls('import') === 1);

goTab('keys'); pick('#newKey').click(); dlg = dialog(); assertDialog('Key creation', dlg);
await dlg.querySelector('#dlgOk').click(); ok('Key name validation stays in dialog', dlg.querySelector('#dlgStatus').textContent.includes('备注'));
const pendingKey = defer(); responders.set('keys/create', () => pendingKey.promise);
dlg.querySelector('#kName').value = 'test client'; const keySubmit = dlg.querySelector('#dlgOk').click();
dlg.dispatch('keydown', { key: 'Escape' });
ok('Pending key creation Escape closes and returns focus to heading fallback', !dialog() && document.activeElement === pick('#pane h2'));
responders.set('state', () => jsonRes({ error: { message: 'list unavailable' } }, 500));
pendingKey.resolve(jsonRes({ key: 'sk-gw-one-time-secret' })); await keySubmit; await settle();
ok('Late key creation never opens a ghost modal and retains explicit reveal control', !dialog() && Boolean(pick('#revealKey')));
pick('#revealKey').click(); const secretDialog = dialog(); assertDialog('One-time key reveal', secretDialog);
ok('One-time key is not lost when state refresh fails', secretDialog.innerHTML.includes('sk-gw-one-time-secret'));
await secretDialog.querySelector('#kCopy').click(); await settle();
ok('Key copy feedback is visible in modal', secretDialog.querySelector('#dlgStatus').textContent === '已复制');
navigator.clipboard.writeText = async () => { throw new Error('clipboard unavailable'); };
await secretDialog.querySelector('#kCopy').click(); await settle();
ok('Clipboard fallback stays in modal and restores keyboard focus', secretDialog.querySelector('#dlgStatus').textContent === '已复制' && document.activeElement === secretDialog.querySelector('#kCopy'));
navigator.clipboard.writeText = async () => {};
responders.delete('state'); responders.delete('keys/create'); secretDialog.querySelector('#dlgOk').click();
ok('Key reveal close removes secret and focuses creation button', !dialog() && !document.body.innerHTML.includes('sk-gw-one-time-secret') && document.activeElement === pick('#newKey'));
const pendingAway = defer(); responders.set('keys/create', () => pendingAway.promise);
pick('#newKey').click(); dlg = dialog(); dlg.querySelector('#kName').value = 'away client';
const awaySubmit = dlg.querySelector('#dlgOk').click(); dlg.querySelector('#dlgClose').click(); goTab('settings');
const settingsWhileAway = pick('#pane'); pendingAway.resolve(jsonRes({ key: 'sk-gw-away-secret' })); await awaySubmit; await settle();
ok('Late key after navigation retains secret without repaint or focus steal', !dialog() && pick('#pane') === settingsWhileAway);
goTab('keys'); pick('#revealKey').click(); dlg = dialog();
ok('Returning to Keys can explicitly reveal late one-time key', dlg.innerHTML.includes('sk-gw-away-secret'));
dlg.dispatch('keydown', { key: 'Escape' });
ok('Reveal Escape hides but preserves unsaved key for explicit reopen', !dialog() && Boolean(pick('#revealKey')));
pick('#revealKey').click(); dialog().querySelector('#dlgOk').click(); responders.delete('keys/create');
const pendingOther = defer(); responders.set('keys/create', () => pendingOther.promise);
pick('#newKey').click(); dlg = dialog(); dlg.querySelector('#kName').value = 'other dialog';
const otherSubmit = dlg.querySelector('#dlgOk').click(); dlg.querySelector('#dlgClose').click();
goTab('settings'); pick('#impBtn').click(); const unrelated = dialog();
responders.set('state', () => jsonRes({ error: { message: 'list unavailable' } }, 500));
pendingOther.resolve(jsonRes({ key: 'sk-gw-other-secret' })); await otherSubmit; await settle();
ok('Late key refresh error never enters an unrelated dialog', dialog() === unrelated && unrelated.querySelector('#dlgStatus').textContent === '');
unrelated.dismiss(); responders.delete('state'); responders.delete('keys/create');
goTab('keys'); pick('#revealKey').click(); dialog().querySelector('#dlgOk').click();

goTab('settings'); const pendingSettings = defer(); responders.set('settings/save', () => pendingSettings.promise);
const setSubmit = pick('#saveSet').click(); goTab('overview'); const overviewPane = pick('#pane');
pendingSettings.resolve(jsonRes({ ok: true })); await setSubmit; await settle();
ok('Delayed Settings save cannot replace new tab or announce stale success', pick('#pane') === overviewPane && pick('[aria-current="page"]').dataset.tab === 'overview' && !snack.classList.contains('on'));
responders.delete('settings/save');

goTab('providers'); pick('#addProv').click(); dlg = dialog();
responders.set('providers/save', () => jsonRes({ error: { message: 'expired' } }, 401));
await dlg.querySelector('#dlgOk').click(); await settle();
ok('Session expiry destroys modal, unlocks page and focuses login', !dialog() && Boolean(pick('#pw')) && !document.body.classList.contains('dialog-open') && document.activeElement === pick('#pw'));
responders.delete('providers/save'); await pick('#loginBtn').click(); await settle();

console.log('\n[5] Drawer, snackbar and motion consistency');
goTab('settings');
const pendingBackground = defer(); responders.set('settings/save', () => pendingBackground.promise);
const backgroundSubmit = pick('#saveSet').click(); pick('#impBtn').click(); const keptDialog = dialog();
pendingBackground.resolve(jsonRes({ ok: true })); await backgroundSubmit; await settle();
ok('A background Settings action cannot dismiss a subsequently opened dialog', dialog() === keptDialog && keptDialog.isConnected);
keptDialog.dismiss(); responders.delete('settings/save');
mobile = true; for (const fn of mediaEvents) fn(); goTab('overview');
ok('Hidden mobile navigation is inert', pick('#rail').inert);
pick('#menuBtn').click();
ok('Mobile drawer opens with background inert and focus inside', document.body.classList.contains('nav-open') && pick('main').inert && document.activeElement === pick('#navClose'));
pick('#themeBtn').click(); ok('Theme toggle preserves keyboard focus and exposes selected state', document.activeElement === pick('#themeBtn') && pick('#themeBtn').getAttribute('aria-pressed') === 'true');
const theme = pick('#themeBtn'); theme.focus(); document.dispatch('keydown', { key: 'Tab' });
ok('Mobile drawer Tab wraps', document.activeElement === pick('#navClose'));
document.dispatch('keydown', { key: 'Escape' });
ok('Drawer Escape closes and restores menu focus', !document.body.classList.contains('nav-open') && document.activeElement === pick('#menuBtn') && !pick('main').inert);
pick('#menuBtn').click(); mobile = false; for (const fn of mediaEvents) fn();
ok('Breakpoint resets drawer and makes desktop navigation interactive', !document.body.classList.contains('nav-open') && !pick('#rail').inert);

pick('[data-copy]').click(); await settle();
ok('Snackbar contains dismiss button and safe message text', snack.classList.contains('on') && Boolean(snack.querySelector('button[aria-label="关闭提示"]')) && snack.querySelector('.snackMessage').textContent === '已复制');
ok('Snackbar default duration aligns at six seconds', timers.get(snack._t)?.ms === 6000);
const oldTimer = snack._t; const obsoleteHide = timers.get(oldTimer).fn;
pick('[data-copy]').click(); await settle(); obsoleteHide();
ok('An obsolete snackbar timer cannot hide newer toast', snack.classList.contains('on'));
const currentTimer = snack._t; snack.onfocusin(); ok('Snackbar timeout pauses while focused', !timers.has(currentTimer));
const snackClose = snack.querySelector('button'); snackClose.focus();
pick('[data-copy]').onclick(); await settle();
ok('New snackbar feedback preserves focused dismiss control', snack.querySelector('button') === snackClose && document.activeElement === snackClose && !timers.has(snack._t));
snack.onfocusout(); snack.querySelector('button').click(); ok('Snackbar can be dismissed by keyboard button', !snack.classList.contains('on') && snack.innerHTML === '');
pick('[data-copy]').click(); await settle(); window.getComputedStyle = () => ({ getPropertyValue: () => '.4s' });
fireTimer(snack._t); ok('Snackbar cleanup duration reads CSS motion token', timers.get(snack._clear)?.ms === 400); fireTimer(snack._clear); delete window.getComputedStyle;
pick('[data-copy]').click(); await settle(); reduced = true; fireTimer(snack._t);
ok('Reduced motion clears snackbar without animation delay', timers.get(snack._clear)?.ms === 0); fireTimer(snack._clear); reduced = false;
ok('Snackbar cleared after dismissal', snack.innerHTML === '');

const css = readFileSync(join(here, '../src/ui/css.js'), 'utf8');
const htmlSrc = readFileSync(join(here, '../src/ui/html.js'), 'utf8');
ok('Admin has no native alert, confirm or prompt calls', !/\b(?:alert|confirm|prompt)\s*\(/.test(src));
ok('Reduced motion disables all animations and transitions, including delays', /prefers-reduced-motion:reduce[\s\S]*?animation:none!important;transition:none!important;scroll-behavior:auto!important/.test(css));
ok('Dialog uses dynamic viewport height and separate scrolling body', css.includes('100dvh') && css.includes('.dlgBody{min-height:0;overflow:auto'));
ok('Dialog animation is subtle and token-based', css.includes('translateY(8px) scale(.98)') && css.includes('dlgIn var(--dur-m)'));
ok('Button press transitions use existing short-duration token', !css.includes('transform 90ms') && css.includes('transform var(--dur-s)'));
ok('Disabled icons never retain a pressed transform', css.includes('button.icon:disabled{opacity:.38;cursor:not-allowed;transform:none}'));
ok('Dialog heading removes default block margins', css.includes('.dlgHead h3{flex:1;min-width:0;padding-top:6px;margin:0}'));
ok('Snackbar has atomic live semantics', htmlSrc.includes('role="status" aria-live="polite" aria-atomic="true"'));
ok('All modal focus listeners removed after tests', document._events.get('focusin')?.size === 0);

console.log('\n[6] Vision setting eligibility, strings and invalid-state feedback');
const initialConfig = structuredClone(STATE.config);
const visualProvider = { id: 'prov_visual', name: 'Visual <Provider>', baseUrl: 'https://visual.example/v1', enabled: true, hasKey: true };
const visual = { id: 'mdl_visual', alias: 'Visual <Alias>', model: 'gpt-4o', providerId: visualProvider.id, kind: 'chat', enabled: true, caps: { vision: true, tools: true, audio: true } };
STATE.config.providers.push(visualProvider, { ...visualProvider, id: 'prov_off', enabled: false }, { ...visualProvider, id: 'prov_bad', baseUrl: 'not-a-url' });
STATE.config.models.push(visual,
  { ...visual, id: 'mdl_false', caps: { vision: false } },
  { ...visual, id: 'mdl_unknown', caps: {} },
  { ...visual, id: 'mdl_off', enabled: false },
  { ...visual, id: 'mdl_image', kind: 'image' },
  { ...visual, id: 'mdl_provider_off', providerId: 'prov_off' },
  { ...visual, id: 'mdl_provider_bad', providerId: 'prov_bad' });
STATE.config.settings.visionModelId = '';
await pick('#reloadBtn').click(); goTab('settings');
let vision = pick('#set-visionModelId');
const option = (id) => vision.querySelectorAll('option').find((el) => el.value === id);
ok('Vision picker follows existing field/select patterns near request rewriting', pick('#pane').innerHTML.indexOf('请求改写') < pick('#pane').innerHTML.indexOf('视觉模型选择') && pick('#pane').innerHTML.indexOf('视觉模型选择') < pick('#pane').innerHTML.indexOf('<h3 class="title-m">接口</h3>') && Boolean(pick('label[for="set-visionModelId"]')));
ok('Vision picker starts Disabled and associates live descriptive feedback', vision.value === '' && option('').textContent.includes('Disabled') && vision.getAttribute('aria-describedby') === 'hint-visionModelId status-visionModelId' && pick('#status-visionModelId').getAttribute('aria-live') === 'polite');
ok('Eligible visual model option includes provider and capability labels safely', !option(visual.id).disabled && option(visual.id).textContent.includes('Visual <Provider>') && option(visual.id).textContent.includes('视觉 / 音频 / 工具') && pick('#pane').innerHTML.includes('Visual &lt;Alias&gt;'));
ok('Explicit false and missing capability options are disabled without guessing gpt-4o', option('mdl_false').disabled && option('mdl_unknown').disabled && option('mdl_false').textContent.includes('无视觉'));
ok('Disabled models/providers and image generation are not eligible options', !option('mdl_off') && !option('mdl_provider_off') && !option('mdl_image'));
ok('Malformed provider endpoint is excluded from unselected options', !option('mdl_provider_bad'));
ok('Vision hint explains external scope, native bypass, latency, cost and image/context sharing', ['外部 OpenAI / Anthropic', '原生视觉', '不影响内嵌 Agent', '延迟', '费用', '图片（URL / 内容）', '相关上下文', '提供商'].every((text) => pick('#hint-visionModelId').textContent.includes(text)));
ok('Vision hint explains one-call budget, URL forwarding, bounded payload and native fallback on failure', ['最多一次', '网关不下载图片', '跳过纯文本候选', '仍可尝试原生视觉模型', '8 张图片', '4 MiB', '8 MiB', '视觉输出也有大小限制'].every((text) => pick('#hint-visionModelId').textContent.includes(text)));
vision.value = visual.id; vision.onchange();
ok('Eligible selection shows actual recipient provider without invalid state', vision.getAttribute('aria-invalid') === 'false' && pick('#status-visionModelId').textContent.includes('Visual <Provider>'));
const stringInput = makeEl('input'); stringInput.setAttribute('type', 'text'); stringInput.setAttribute('data-set', 'testString'); stringInput.value = '0012'; pick('#pane').appendChild(stringInput);
const numericSelect = makeEl('select'); numericSelect.setAttribute('type', 'number'); numericSelect.setAttribute('data-set', 'testSelect'); numericSelect.value = '007'; pick('#pane').appendChild(numericSelect);
pick('#set-maxAttempts').value = '9';
await pick('#saveSet').click(); await settle();
const settingsBody = calls.filter((c) => c.path === 'settings/save').at(-1).body.settings;
ok('Settings serialize internal vision ID as string, not NaN/null', settingsBody.visionModelId === visual.id && typeof settingsBody.visionModelId === 'string');
ok('Settings only convert numeric inputs and preserve text/select strings', settingsBody.maxAttempts === 9 && settingsBody.testString === '0012' && settingsBody.testSelect === '007' && typeof settingsBody.trackUsage === 'boolean');
vision = pick('#set-visionModelId'); vision.value = ''; vision.onchange(); await pick('#saveSet').click(); await settle();
ok('Disabled round trip serializes empty string', calls.filter((c) => c.path === 'settings/save').at(-1).body.settings.visionModelId === '');

STATE.config.settings.visionModelId = 'mdl_stale<&'; await pick('#reloadBtn').click(); goTab('settings'); vision = pick('#set-visionModelId');
ok('Deleted/stale selection remains visible instead of becoming Disabled', vision.value === 'mdl_stale<&' && option('mdl_stale<&').disabled && pick('#pane').innerHTML.includes('mdl_stale&lt;&amp;'));
ok('Stale ID announces explicit invalid state and remedy', vision.getAttribute('aria-invalid') === 'true' && pick('#status-visionModelId').textContent.includes('模型不存在') && pick('#status-visionModelId').textContent.includes('Disabled'));
const invalidCount = countCalls('settings/save'); await pick('#saveSet').click();
ok('Invalid reference blocks settings save and focuses native picker', countCalls('settings/save') === invalidCount && document.activeElement === vision);
vision.value = ''; vision.onchange(); await pick('#saveSet').click(); await settle();
ok('User can explicitly clear stale ID instead of an automatic fallback', calls.filter((c) => c.path === 'settings/save').at(-1).body.settings.visionModelId === '');

STATE.config.settings.visionModelId = visual.id;
for (const [reason, mutate, restore] of [
  ['模型已停用', () => { visual.enabled = false; }, () => { visual.enabled = true; }],
  ['未标注视觉能力', () => { visual.caps.vision = false; }, () => { visual.caps.vision = true; }],
  ['提供商已停用', () => { visualProvider.enabled = false; }, () => { visualProvider.enabled = true; }],
]) {
  mutate(); await pick('#reloadBtn').click(); goTab('settings'); vision = pick('#set-visionModelId');
  ok(reason + ' keeps selected disabled option with explicit inline feedback', vision.value === visual.id && option(visual.id).disabled && vision.getAttribute('aria-invalid') === 'true' && pick('#status-visionModelId').textContent.includes(reason));
  goTab('models'); ok(reason + ' is also visible after editing outside Settings', pick('#pane').innerHTML.includes('视觉模型选择无效') && pick('#pane').innerHTML.includes(reason));
  restore();
}
await pick('#reloadBtn').click(); goTab('settings'); vision = pick('#set-visionModelId');
responders.set('settings/save', () => jsonRes({ error: { message: '视觉模型选择无效：服务器检测到提供商已停用。' } }, 400));
await pick('#saveSet').click(); await settle();
ok('Server-side invalid-state race displays persistent picker-local feedback', pick('#status-visionModelId').classList.contains('banner') && pick('#status-visionModelId').textContent.includes('服务器检测到'));
responders.delete('settings/save');
pick('#impBtn').click(); dlg = dialog(); dlg.querySelector('#impText').value = '{}';
responders.set('import', () => jsonRes({ error: { message: '视觉模型选择无效：导入的模型没有视觉能力。' } }, 400));
await dlg.querySelector('#dlgOk').click();
ok('Invalid imported vision setting stays in accessible import dialog', dialog() === dlg && dlg.querySelector('#dlgStatus').textContent.includes('没有视觉能力') && dlg.querySelector('#dlgStatus').classList.contains('error'));
dlg.dismiss(); responders.delete('import'); STATE.config = initialConfig;

console.log('\n[6b] Media picker eligibility after editing a model');
const responsesMediaProvider = { ...STATE.config.providers[0], id: 'p-responses-media', protocol: 'responses', name: 'Responses fixture' };
const editedMedia = { ...STATE.config.models[0], id: 'm-edit-media', providerId: responsesMediaProvider.id, alias: 'Edited picture' };
const goodImage = { ...editedMedia, id: 'm-valid-image', providerId: STATE.config.providers[0].id, kind: 'image' };
const stoppedImage = { ...goodImage, id: 'm-stopped-image', enabled: false };
const stoppedAudio = { ...stoppedImage, id: 'm-stopped-stt', kind: 'transcription' };
const responsesStt = { ...goodImage, id: 'm-responses-stt', providerId: responsesMediaProvider.id, kind: 'transcription' };
STATE.config.providers.push(responsesMediaProvider);
STATE.config.models.push(editedMedia, goodImage, stoppedImage, stoppedAudio, responsesStt);
responders.set('models/save', ({ body }) => {
  Object.assign(editedMedia, JSON.parse(body).model);
  return jsonRes({ ok: true });
});
await pick('#reloadBtn').click(); goTab('models');
pick('[data-edit="m-edit-media"]').click(); dlg = dialog();
dlg.querySelector('#mKind').value = 'image';
dlg.querySelector('#mKind').onchange();
ok('Responses tool model field shows for image type', !dlg.querySelector('#mImageToolField').hidden);
dlg.querySelector('#mImageToolModel').value = '  picture-tool  ';
await dlg.querySelector('#dlgOk').click(); await settle();
goTab('settings');
const imagePicker = pick('#set-imageModelId');
const sttPicker = pick('#set-sttModelId');
ok('Saved media kind and trimmed tool model are present in the model state', editedMedia.kind === 'image' && editedMedia.imageToolModel === 'picture-tool');
ok('Responses image is selectable but Responses STT is still visibly unavailable',
  imagePicker.querySelector('option[value="m-edit-media"]')?.disabled === false && imagePicker.querySelector('option[value="m-edit-media"]').textContent.includes('Responses') &&
  sttPicker.querySelector('option[value="m-responses-stt"]')?.disabled && sttPicker.querySelector('option[value="m-responses-stt"]').textContent.includes('不支持 Responses'));
ok('Stopped media models stay visible with a reason in their own picker only',
  imagePicker.querySelector('option[value="m-stopped-image"]')?.textContent.includes('模型已停用') &&
  sttPicker.querySelector('option[value="m-stopped-stt"]')?.disabled && !sttPicker.querySelector('option[value="m-stopped-image"]'));
ok('Available media models remain selectable and chat models stay out',
  imagePicker.querySelector('option[value="m-valid-image"]')?.disabled === false && !imagePicker.querySelector('option[value="m1"]'));
responders.delete('models/save');
STATE.config.providers = STATE.config.providers.filter((p) => p.id !== responsesMediaProvider.id);
STATE.config.models = STATE.config.models.filter((m) => ![editedMedia.id, goodImage.id, stoppedImage.id, stoppedAudio.id, responsesStt.id].includes(m.id));

console.log('\n[7] Upstream client profile string selector and save/readback');
await pick('#reloadBtn').click(); goTab('settings');
let profileSelect = pick('#set-upstreamClientProfile');
ok('Client profile picker defaults off for legacy settings', profileSelect.value === 'off');
ok('Client profile picker lists exactly five values', profileSelect.querySelectorAll('option').map((el) => el.value).join(',') === 'off,claude-code,codex,opencode,gemini-cli');
ok('Client profile field has label and descriptive hint', Boolean(pick('label[for="set-upstreamClientProfile"]')) && profileSelect.getAttribute('aria-describedby') === 'hint-upstreamClientProfile');
ok('Client profile hint describes opt-in, HTTP-only scope and terms', ['默认关闭', 'unauthorized client detected', 'HTTP', '不处理 TLS / JA3', '使用条款', '按需开启'].every((text) => pick('#hint-upstreamClientProfile').textContent.includes(text)));
responders.set('settings/save', (options) => {
  const settings = JSON.parse(options.body).settings;
  STATE.config.settings = { ...STATE.config.settings, ...settings };
  return jsonRes({ ok: true, settings: STATE.config.settings });
});
for (const profile of ['claude-code', 'codex', 'opencode', 'gemini-cli', 'off']) {
  profileSelect = pick('#set-upstreamClientProfile'); profileSelect.value = profile;
  pick('#set-maxAttempts').value = '8';
  await pick('#saveSet').click(); await settle();
  const saved = calls.filter((c) => c.path === 'settings/save').at(-1).body.settings;
  ok(profile + ' serializes string without Number/NaN/null', saved.upstreamClientProfile === profile && typeof saved.upstreamClientProfile === 'string' && saved.maxAttempts === 8 && typeof saved.trackUsage === 'boolean');
  ok(profile + ' refresh reads saved string and selects the same option', pick('#set-upstreamClientProfile').value === profile);
}
responders.delete('settings/save'); STATE.config = initialConfig;

console.log('\n[8] Provider protocol selector and string roundtrip');
await pick('#reloadBtn').click(); goTab('providers'); pick('#addProv').click(); dlg = dialog();
let protocolSelect = dlg.querySelector('#pProtocol');
ok('Provider protocol defaults Chat with three wire formats', protocolSelect.value === 'chat' && protocolSelect.querySelectorAll('option').map((el) => el.value).join(',') === 'chat,responses,gemini-native');
ok('Provider protocol has label and associated hint', Boolean(dlg.querySelector('label[for="pProtocol"]')) && protocolSelect.getAttribute('aria-describedby') === 'pProtocolHint' && dlg.querySelector('#pProtocolHint').textContent.includes('客户端接口不变'));
dlg.dismiss();
const providerSnapshot = structuredClone(STATE.config.providers);
responders.set('providers/save', (options) => {
  const provider = JSON.parse(options.body).provider;
  STATE.config.providers = STATE.config.providers.map((p) => p.id === provider.id ? { ...p, ...provider } : p);
  return jsonRes({ ok: true, provider });
});
for (const protocol of ['responses', 'chat']) {
  goTab('providers'); pick('[data-edit="p1"]').click(); dlg = dialog();
  dlg.querySelector('#pProtocol').value = protocol;
  await dlg.querySelector('#dlgOk').click(); await settle();
  const saved = calls.filter((c) => c.path === 'providers/save').at(-1).body.provider;
  ok(protocol + ' protocol serializes string without Number/NaN/null', saved.protocol === protocol && typeof saved.protocol === 'string' && typeof saved.enabled === 'boolean');
  ok(protocol + ' badge visible on provider card', pick('#pane').innerHTML.includes(protocol === 'responses' ? '>Responses</span>' : '>Chat Completions</span>'));
  pick('[data-edit="p1"]').click(); dlg = dialog();
  ok(protocol + ' edit readback selects saved protocol', dlg.querySelector('#pProtocol').value === protocol);
  dlg.dismiss();
}
STATE.config.providers[0].protocol = 'bogus'; await pick('#reloadBtn').click(); goTab('providers'); pick('[data-edit="p1"]').click();
ok('Invalid provider protocol readback falls back chat', dialog().querySelector('#pProtocol').value === 'chat');
dialog().dismiss(); responders.delete('providers/save'); STATE.config.providers = providerSnapshot;

console.log('\n[8a] Native Gemini preset, address/auth, save and readback');
const beforeGeminiUI = structuredClone(STATE.config.providers), beforeGeminiPresets = structuredClone(STATE.presets);
const geminiOfficialBase = 'https://generativelanguage.googleapis.com/v1beta';
STATE.presets.push({ id: 'gemini-native', name: 'Gemini 原生', baseUrl: geminiOfficialBase, protocol: 'gemini-native', authStyle: 'x-goog-api-key' });
responders.set('providers/save', (options) => {
  const provider = JSON.parse(options.body).provider;
  STATE.config.providers = [...STATE.config.providers, { ...provider, id: 'p-gemini-native', apiKey: undefined }];
  return jsonRes({ ok: true });
});
await pick('#reloadBtn').click(); goTab('providers'); pick('#addProv').click(); dlg = dialog();
const geminiType = dlg.querySelector('#pType');
geminiType.value = 'gemini-native'; geminiType.onchange();
ok('Gemini preset selects native protocol and locks official address and authentication', dlg.querySelector('#pProtocol').value === 'gemini-native' && dlg.querySelector('#pUrl').value === geminiOfficialBase && dlg.querySelector('#pUrl').readOnly && dlg.querySelector('#pAuth').value === 'x-goog-api-key' && dlg.querySelector('#pAuth').disabled);
await dlg.querySelector('#dlgOk').click(); await settle();
const savedGemini = calls.filter(c => c.path === 'providers/save').at(-1).body.provider;
ok('Gemini preset submits HTTP native protocol without rewriting legacy providers', savedGemini.type === 'gemini-native' && savedGemini.protocol === 'gemini-native' && savedGemini.transport === 'http' && savedGemini.authStyle === 'x-goog-api-key' && STATE.config.providers[0].protocol === beforeGeminiUI[0].protocol);
pick('[data-edit="p-gemini-native"]').click(); dlg = dialog();
ok('Gemini editor and provider row read saved protocol', dlg.querySelector('#pProtocol').value === 'gemini-native' && pick('#pane').innerHTML.includes('Gemini 原生 · 文本、工具与识图'));
dlg.dismiss(); responders.delete('providers/save'); STATE.config.providers = beforeGeminiUI; STATE.presets = beforeGeminiPresets;

console.log('\n[8b] Custom authorization prefix preserves its separator');
const authUiProviders = structuredClone(STATE.config.providers);
responders.set('providers/save', (options) => {
  const provider = JSON.parse(options.body).provider;
  STATE.config.providers = STATE.config.providers.map((p) => p.id === provider.id ? { ...p, ...provider } : p);
  return jsonRes({ ok: true, provider });
});
await pick('#reloadBtn').click(); goTab('providers'); pick('[data-edit="p1"]').click(); dlg = dialog();
dlg.querySelector('#pAuth').value = 'custom'; dlg.querySelector('#pAuth').onchange();
dlg.querySelector('#pHeadName').value = 'X-Custom-Key'; dlg.querySelector('#pHeadPrefix').value = 'Token ';
await dlg.querySelector('#dlgOk').click(); await settle();
ok('Custom auth save retains trailing space in the value prefix', calls.filter(c => c.path === 'providers/save').at(-1).body.provider.authHeaderPrefix === 'Token ');
pick('[data-edit="p1"]').click(); dlg = dialog();
ok('Reopened custom auth editor retains the exact saved prefix', dlg.querySelector('#pHeadPrefix').value === 'Token ');
dlg.dismiss(); responders.delete('providers/save'); STATE.config.providers = authUiProviders;
await pick('#reloadBtn').click(); goTab('overview');

console.log('\n[9] Workers AI provider, native model and safe probe interactions');
const nativeUiConfig = structuredClone(STATE.config), nativeUiPresets = structuredClone(STATE.presets);
STATE.aiBound = false;
STATE.presets.push({ id: 'workers-ai', name: 'Workers AI', transport: 'workers_ai', note: '使用 AI 绑定' });
await pick('#reloadBtn').click(); goTab('providers'); pick('#addProv').click(); dlg = dialog();
const nativeType = dlg.querySelector('#pType');
dlg.querySelector('#pUrl').value = 'https://draft.invalid/v1'; dlg.querySelector('#pKey').value = 'typed-http-secret';
dlg.querySelector('#pProtocol').value = 'responses'; dlg.querySelector('#pAuth').value = 'custom';
dlg.querySelector('#pHeadName').value = 'X-Draft'; dlg.querySelector('#pStreamUsage').checked = false;
nativeType.value = 'workers-ai'; nativeType.onchange();
ok('Native preset hides HTTP fields and shows binding/usage explanation', dlg.querySelector('#httpProviderFields').hidden && !dlg.querySelector('#workersAIHint').hidden && dlg.querySelector('#workersAIHint').textContent.includes('当前未绑定 AI') && dlg.querySelector('#workersAIHint').textContent.includes('本地开发'));
nativeType.value = 'deepseek'; nativeType.onchange();
ok('Switching back restores typed HTTP URL, key, protocol, auth and usage preference', !dlg.querySelector('#httpProviderFields').hidden && dlg.querySelector('#pUrl').value === 'https://draft.invalid/v1' && dlg.querySelector('#pKey').value === 'typed-http-secret' && dlg.querySelector('#pProtocol').value === 'responses' && dlg.querySelector('#pAuth').value === 'custom' && dlg.querySelector('#pHeadName').value === 'X-Draft' && !dlg.querySelector('#pStreamUsage').checked);
nativeType.value = 'workers-ai'; nativeType.onchange();
await dlg.querySelector('#dlgOk').click(); await settle();
const savedNative = calls.filter(c => c.path === 'providers/save').at(-1).body.provider;
ok('Native save sends explicit transport and clears HTTP credentials', savedNative.transport === 'workers_ai' && savedNative.baseUrl === '' && savedNative.apiKey === '' && savedNative.protocol === 'chat' && savedNative.authHeaderName === '' && savedNative.authStyle === 'bearer');
STATE.aiBound = true; await pick('#reloadBtn').click(); goTab('providers'); pick('#addProv').click(); dlg = dialog();
dlg.querySelector('#pType').value = 'workers-ai'; dlg.querySelector('#pType').onchange();
ok('Native AI binding availability hydrates from the real state response', dlg.querySelector('#workersAIHint').textContent.includes('当前已绑定 AI') && !dlg.querySelector('#workersAIHint').textContent.includes('当前未绑定 AI'));
dlg.dismiss();
const np = { id: 'p-native', name: 'Workers AI', type: 'workers-ai', transport: 'workers_ai', enabled: true };
const nm = { id: 'm-native', providerId: np.id, alias: 'native-chat', model: '@cf/mock/chat', kind: 'chat', enabled: true, caps: { text: true, tools: true }, capabilityPolicy: { tools: 'catalog', text: 'supported', json: 'unsupported' } };
STATE.config.providers.push(np); STATE.config.models.push(nm);
await pick('#reloadBtn').click(); goTab('providers');
const probesBefore = countCalls('providers/test'); pick('[data-test="p-native"]').click(); dlg = dialog();
ok('Native probe opens usage confirmation before sending a request', countCalls('providers/test') === probesBefore && dlg.innerHTML.includes('消耗账号用量'));
dlg.dismiss(); ok('Dismissing native probe sends no inference request', countCalls('providers/test') === probesBefore);
responders.set('providers/test', () => jsonRes({ ok: true, ms: 2, message: '模拟成功' }));
pick('[data-test="p-native"]').click(); await dialog().querySelector('#dlgOk').click(); await settle();
ok('Explicit native probe sends confirmation once', countCalls('providers/test') === probesBefore + 1 && calls.filter(c => c.path === 'providers/test').at(-1).body.confirmInference === true);
responders.delete('providers/test');
responders.set('providers/discover', () => jsonRes({ error: { message: '当前 AI 目录不可用' } }, 400));
pick('[data-discover="p-native"]').click(); await settle(); dlg = dialog();
ok('Catalog API failure keeps a usable manual model input', Boolean(dlg.querySelector('#manual')) && !dlg.querySelector('#dlgOk').disabled);
dlg.querySelector('#manual').value = '@cf/mock/manual'; await dlg.querySelector('#dlgOk').click(); await settle();
ok('Manual native model add sends the entered ID without a successful catalog', calls.filter(c => c.path === 'models/add').at(-1).body.models[0].id === '@cf/mock/manual');
responders.delete('providers/discover');
goTab('models');
ok('Model row separates task, upstream protocol and capability evidence', ['任务：chat', 'Workers AI 绑定', '文本 · 已确认支持', 'JSON 输出 · 已确认不支持', '工具调用 · 目录标注支持', '待确认：'].every(text => pick('#pane').innerHTML.includes(text)));
pick('[data-edit="m-native"]').click(); dlg = dialog();
ok('Native model editor offers explicit tools schema and disables unsupported modalities', Boolean(dlg.querySelector('#mNativeToolsFormat')) && dlg.querySelector('[data-cap="vision"]').disabled && dlg.querySelector('[data-cap="audio"]').disabled);
dlg.querySelector('#mNativeToolsFormat').value = 'legacy';
dlg.querySelector('[data-cap="tools"]').value = 'unsupported';
dlg.querySelector('[data-cap="json"]').value = '';
await dlg.querySelector('#dlgOk').click(); await settle();
ok('Native tool schema roundtrips as a string', calls.filter(c => c.path === 'models/save').at(-1).body.model.nativeToolsFormat === 'legacy');
const savedPolicy = calls.filter(c => c.path === 'models/save').at(-1).body.model;
ok('Capability editor sends confirmation changes without rewriting legacy flags', savedPolicy.capabilityPolicy.tools === 'unsupported' && savedPolicy.capabilityPolicy.text === 'supported' && !('json' in savedPolicy.capabilityPolicy) && !('caps' in savedPolicy));
goTab('settings');
ok('Unselected native provider is excluded from vision choices', !pick('#set-visionModelId').querySelectorAll('option').some(o => o.value === nm.id));
STATE.config.settings.visionModelId = nm.id; await pick('#reloadBtn').click(); goTab('settings');
ok('Stored native vision choice is disabled with an explicit remedy', pick('#set-visionModelId').querySelectorAll('option').find(o => o.value === nm.id).disabled && pick('#status-visionModelId').textContent.includes('Workers AI'));
pick('#set-visionModelId').value = ''; pick('#set-visionModelId').onchange();
pick('#set-responsesStreamIdleMs').value = '35000';
pick('#set-nativeTimeoutMs').value = '90000'; pick('#set-nativeStreamIdleMs').value = '45000';
const settingsBefore = countCalls('settings/save'); await pick('#saveSet').click(); await settle();
const nativeSettings = calls.filter(c => c.path === 'settings/save').at(-1).body.settings;
ok('Responses idle timeout saves as its own numeric setting', nativeSettings.responsesStreamIdleMs === 35000);
ok('Clearing stale native vision allows save with numeric native timeouts', countCalls('settings/save') === settingsBefore + 1 && nativeSettings.visionModelId === '' && nativeSettings.nativeTimeoutMs === 90000 && nativeSettings.nativeStreamIdleMs === 45000);
STATE.config = nativeUiConfig; STATE.presets = nativeUiPresets; delete STATE.aiBound;
await pick('#reloadBtn').click(); goTab('overview');

console.log('\n[10] Stale configuration revision');
STATE.config.revision = 'page-revision-1'; await pick('#reloadBtn').click(); goTab('settings');
responders.set('settings/save', () => jsonRes({ error: { message: '配置已被其他页面更新，请刷新后检查并重新提交。' } }, 409));
await pick('#saveSet').click(); await settle();
ok('Settings mutation includes displayed revision and exposes conflict feedback', calls.filter(c => c.path === 'settings/save').at(-1).body.expectedRevision === 'page-revision-1' && pick('#status-visionModelId').textContent.includes('配置已被其他页面更新'));
responders.delete('settings/save'); delete STATE.config.revision; goTab('overview');

console.log('\n[11] Model context discovery, defaults and persisted edit readback');
const contextUiSnapshot = structuredClone(STATE.config);
responders.set('providers/discover', () => jsonRes({ ok: true, count: 2, models: [
  { id: 'ctx-auto', kind: 'chat', caps: {}, contextWindow: 128000, contextWindowSource: 'upstream' },
  { id: 'ctx-default', kind: 'chat', caps: {}, contextWindow: 128000, contextWindowSource: 'default' },
] }));
goTab('providers'); pick('[data-discover="p1"]').click(); await settle(); dlg = dialog();
ok('Discovery shows upstream window and clearly labeled 128000 default', dlg.querySelector('#mlist').innerHTML.includes('128000 tokens · 上游读取') && dlg.querySelector('#mlist').innerHTML.includes('128000 tokens · 默认预填') && dlg.querySelector('#manualContextWindow').value === '128000');
for (const id of ['ctx-auto', 'ctx-default']) { const checkbox = dlg.querySelector('[data-mid="' + id + '"]'); checkbox.checked = true; checkbox.onchange(); }
dlg.querySelector('#manual').value = 'ctx-manual';
await dlg.querySelector('#dlgOk').click(); await settle();
const ctxAdded = calls.filter(c => c.path === 'models/add').at(-1).body.models;
ok('Adding models sends upstream/default numeric values and source to the real save boundary', ctxAdded[0].contextWindow === 128000 && ctxAdded[0].contextWindowSource === 'upstream' && ctxAdded[1].contextWindow === 128000 && ctxAdded[1].contextWindowSource === 'default' && ctxAdded[2].contextWindow === 128000 && ctxAdded[2].contextWindowSource === 'default');
responders.set('providers/discover', () => jsonRes({ ok: false, message: 'offline catalog unavailable' }));
goTab('providers'); pick('[data-discover="p1"]').click(); await settle(); dlg = dialog();
ok('Unavailable catalog prefills actual numeric value 128000 rather than placeholder only', dlg.querySelector('#manualContextWindow').value === '128000');
dlg.querySelector('#manual').value = 'ctx-local-only'; dlg.querySelector('#manualContextWindow').value = '64000';
await dlg.querySelector('#dlgOk').click(); await settle();
const manualAdded = calls.filter(c => c.path === 'models/add').at(-1).body.models[0];
ok('Manual catalog fallback uses supplied value and manual source', manualAdded.contextWindow === 64000 && manualAdded.contextWindowSource === 'manual');
responders.delete('providers/discover');
const contextModel = { ...STATE.config.models[0], id: 'ctx-edit', alias: 'context editor', contextWindow: 128000, contextWindowSource: 'upstream' };
STATE.config.models.push(contextModel); await pick('#reloadBtn').click(); goTab('models');
ok('Model chain displays saved context and source', pick('#pane').innerHTML.includes('上下文 128000 tokens · 上游读取'));
ok('Model rows expose explicit enabled state and expandable upstream details', pick('#pane').innerHTML.includes('已启用') && pick('#pane').innerHTML.includes('<details class="model-details">'));
pick('[data-edit="ctx-edit"]').click(); dlg = dialog();
ok('Model editor reads automatic window into editable number field', dlg.querySelector('#mContextWindow').value === '128000' && dlg.querySelector('#mContextHint').textContent.includes('上游读取'));
const editsBefore = countCalls('models/save'); dlg.querySelector('#mContextWindow').value = '0';
await dlg.querySelector('#dlgOk').click(); await settle();
ok('Invalid context is blocked before model save without closing the dialog', countCalls('models/save') === editsBefore && dialog() === dlg && dlg.querySelector('#dlgStatus').textContent.includes('整数'));
ok('Context error is attached to the field and receives focus', dlg.querySelector('#mContextWindow').getAttribute('aria-invalid') === 'true' && !dlg.querySelector('#mContextError').hidden && document.activeElement === dlg.querySelector('#mContextWindow'));
responders.set('models/save', options => {
  const saved = JSON.parse(options.body).model;
  STATE.config.models = STATE.config.models.map(m => m.id === saved.id ? { ...m, ...saved } : m);
  return jsonRes({ ok: true, model: saved });
});
dlg.querySelector('#mContextWindow').value = '65536'; await dlg.querySelector('#dlgOk').click(); await settle();
const savedContext = calls.filter(c => c.path === 'models/save').at(-1).body.model;
ok('Manual edit submits integer 65536 and updates the chain after refresh', savedContext.contextWindow === 65536 && savedContext.contextWindowSource === 'manual' && pick('#pane').innerHTML.includes('上下文 65536 tokens · 手动设置'));
pick('[data-edit="ctx-edit"]').click(); dlg = dialog();
ok('Reopening editor retains numeric window and manual source', dlg.querySelector('#mContextWindow').value === '65536' && dlg.querySelector('#mContextHint').textContent.includes('手动设置'));
responders.set('models/context-reference', () => jsonRes({reference:{source:'models.dev',match:'publisher',provider:'openai',model:contextModel.model,context:1050000,value:272000,updatedAt:1}}));
await dlg.querySelector('#refreshReference').click(); await settle();
ok('Reference refresh preserves manual window and shows both raw and capped values', dlg.querySelector('#mContextWindow').value === '65536' && dlg.querySelector('#mReference').textContent.includes('总窗口 1050000') && dlg.querySelector('#mReference').textContent.includes('保守窗口 272000'));
await dlg.querySelector('#applyReference').click(); await dlg.querySelector('#dlgOk').click(); await settle();
const adoptedReference = calls.filter(c => c.path === 'models/save').at(-1).body.model;
ok('Explicit adoption persists registry source and separate raw reference', adoptedReference.contextWindow === 272000 && adoptedReference.contextWindowSource === 'models.dev' && adoptedReference.contextReference.context === 1050000);
responders.delete('models/context-reference'); responders.delete('models/save'); STATE.config = contextUiSnapshot;
await pick('#reloadBtn').click(); goTab('overview');

writeFileSync('/tmp/ui-panes.json', JSON.stringify(seen, null, 2));
globalThis.setTimeout = nativeSetTimeout;
console.log('\nPassed ' + pass + ', failed ' + fail + '\n');
process.exit(fail ? 1 : 0);
