import assert from 'node:assert/strict';
import source from '../src/index.js';
import pages from '../dist/_worker.js';
import { hashApiKey, createSession } from '../src/lib/auth.js';
import { DEFAULT_SETTINGS, saveConfig, saveKeys } from '../src/lib/config.js';
import { readImageEditForm } from '../src/lib/image-edits.js';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAC0lEQVR42mNgQAcAABIAAeRVjecAAAAASUVORK5CYII=';
const jpeg = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJ/AB//Z';
const webp = 'UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoCAAIAAUAmJaQAA3AA/v02aAA=';
const wrongSize = 'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAYAAACddGYaAAAAC0lEQVR42mNgwAUAABoAAS+Yl6YAAAAASUVORK5CYII=';
const noAlpha = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAC0lEQVR42mNgQAYAAA4AATo1BFYAAAAASUVORK5CYII=';
const usage = { input_tokens: 41, output_tokens: 63, total_tokens: 104 };
const payload = { created: 1932681600, data: [{ b64_json: png }] };
const privateFile = 'PRIVATE_ATTACHMENT_日本.png';
const privatePrompt = '保留构图，改为水彩质感 PRIVATE_EDIT_PROMPT';
const privateError = 'PRIVATE_UPSTREAM_ERROR_AND_KEY';
const path = '/v1/images/edits';
const limit = 8 * 1024 * 1024;
const jpegFile = (type = 'image/jpeg') => new Blob([Buffer.from(jpeg, 'base64')], { type });
const webpFile = () => new Blob([Buffer.from(webp, 'base64')], { type: 'image/webp' });
const pngFile = (value = png, type = 'image/png') => new Blob([Buffer.from(value, 'base64')], { type });
const fixtures = (values = {}, file = pngFile(), name = 'image') => {
  const form = new FormData();
  for (const [field, value] of Object.entries({ prompt: privatePrompt, model: 'editable', ...values })) if (value !== undefined) form.set(field, value);
  if (file !== undefined && file !== null) form.set(name, file, privateFile);
  return form;
};
class KV {
  values = new Map();
  async get(key, options) {
    const value = this.values.get(key);
    return value === undefined ? null : options?.type === 'json' ? JSON.parse(value) : value;
  }
  async put(key, value) { this.values.set(key, String(value)); }
}
const originalFetch = globalThis.fetch;
let passed = 0;
const verify = async (name, fn) => { await fn(); console.log('  ✓ ' + name); passed++; };
function checkTraffic(res, calls = 0) {
  for (const [name, count] of [['Upstream-HTTP-Calls', calls], ['Workers-AI-Runs', 0], ['Skipped-Candidates', 0]]) {
    assert.equal(res.headers.get('X-Gateway-' + name), String(count));
  }
}
async function failure(res, status, code, calls = 0) {
  assert.equal(res.status, status, code); checkTraffic(res, calls);
  const text = await res.text();
  for (const value of [privateFile, privatePrompt, privateError, png]) assert.ok(!text.includes(value), 'private value leaked');
  const { error } = JSON.parse(text);
  assert.equal(error.code, code);
  if (calls && status !== 429) assert.match(error.message, /可能已受理.*未自动重试/);
}
const editProvider = (id, extra = {}) => ({ id, name: id, type: 'custom', baseUrl: `https://${id}.invalid/v1/`, apiKey: privateError, ...extra });
const editModel = (id, providerId, kind = 'image', enabled = true) => ({ id: id + '-id', alias: id, providerId, model: id + '-upstream', kind, enabled });

try {
  for (const [label, worker] of [['source', source], ['pages', pages]]) {
    let nativeRuns = 0, upstream;
    const env = { KV: new KV(), AI: { async run() { nativeRuns++; throw Error('must not run'); } }, admin_password: 'edits-admin-local', url: 'off', SILENCE_ERRORS: '1' };
    const token = 'sk-gw-image-edits-' + label;
    const record = { id: 'image-edits-tests-' + label, name: 'Image edit tests', hash: await hashApiKey(token), enabled: true };
    const config = {
      providers: [editProvider('preferred'), editProvider('second', { extraHeaders: { 'Content-Type': 'application/json', 'Content-Length': '5', 'Content-Encoding': 'gzip', 'Transfer-Encoding': 'chunked', 'X-Upstream-Configured': 'yes' } }),
        editProvider('native', { type: 'workers-ai', transport: 'workers_ai' }), editProvider('gemini', { type: 'gemini-native' }), editProvider('responses', { protocol: 'responses' })],
      models: [editModel('generation-default', 'preferred'), editModel('editable', 'second'), editModel('text', 'preferred', 'chat'),
        editModel('parked', 'second', 'image', false), editModel('workers-image', 'native'), editModel('gemini-image', 'gemini'), editModel('responses-image', 'responses')],
      defaultModel: 'text-id', settings: { ...DEFAULT_SETTINGS, trackUsage: true, keyRpmLimit: 0, maxAttempts: 8 },
    };
    const calls = [], pending = [];
    const ctx = { waitUntil(promise) { pending.push(promise); } };
    await saveConfig(env, config); await saveKeys(env, [record]);
    const cookie = 'gw_session=' + encodeURIComponent(await createSession(env));
    const call = (body, { uri = path, method = 'POST', auth = true, headers = {}, signal } = {}) => {
      return worker.fetch(new Request('https://gateway.invalid' + uri, {
        method, body, headers: { ...(auth ? { Authorization: 'Bearer ' + token } : {}), ...headers }, signal,
        ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
      }), env, ctx);
    };
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init });
      return upstream ? upstream() : Response.json(payload);
    };

    await verify(label + ': auth/method/preflight, multipart only; local errors never dispatch', async () => {
      await failure(await call(fixtures(), { auth: false }), 401, 'invalid_api_key');
      const get = await call(undefined, { method: 'GET', auth: false });
      assert.equal(get.headers.get('Allow'), 'POST, OPTIONS'); await failure(get, 405, 'method_not_allowed');
      const options = await call(undefined, { method: 'OPTIONS', auth: false });
      assert.equal(options.status, 204); checkTraffic(options);
      await failure(await call(JSON.stringify({ image: 'https://private.invalid/pic.png', model: 'editable' }), { headers: { 'Content-Type': 'application/json' } }), 415, 'unsupported_image_edit_media_type');
      await failure(await call(fixtures(), { headers: { 'Content-Encoding': 'gzip' } }), 415, 'unsupported_image_edit_media_type');
      await failure(await call('broken', { headers: { 'Content-Type': 'multipart/form-data' } }), 400, 'invalid_image_edit_multipart');
      await failure(await call('broken', { headers: { 'Content-Type': 'multipart/form-data; boundary=unknown' } }), 400, 'invalid_image_edit_multipart');
      assert.equal(calls.length, 0);
    });

    await verify(label + ': direct multipart edit normalizes binary uploads and counts real usage', async () => {
      upstream = () => Response.json({ ...payload, usage, extra: privateError }, { headers: { 'Set-Cookie': 'upstream=' + privateError } });
      const form = fixtures({ model: 'EDITABLE-ID', size: '1024x1536', quality: 'high', n: '1', stream: 'false', response_format: 'b64_json' }, jpegFile('application/octet-stream'), 'image[]');
      form.set('mask', pngFile(), 'mask-private.png');
      const res = await call(form, { headers: { Cookie: 'inbound', 'X-Private-Header': privateError } });
      assert.equal(res.status, 200); checkTraffic(res, 1);
      assert.equal(res.headers.get('X-Gateway-Model'), 'editable');
      assert.equal(res.headers.get('Cache-Control'), 'no-store');
      assert.equal(res.headers.get('Set-Cookie'), null);
      assert.deepEqual(await res.json(), { ...payload, usage });
      const sent = calls[0];
      assert.equal(sent.url, 'https://second.invalid/v1/images/edits');
      assert.equal(sent.init.method, 'POST'); assert.equal(sent.init.redirect, 'manual');
      const headers = new Headers(sent.init.headers);
      assert.equal(headers.get('Authorization'), 'Bearer ' + privateError);
      assert.equal(headers.get('X-Upstream-Configured'), 'yes');
      for (const header of ['Content-Type', 'Content-Length', 'Content-Encoding', 'Transfer-Encoding', 'Cookie', 'X-Private-Header']) assert.equal(headers.get(header), null, header);
      const data = sent.init.body;
      assert.ok(data instanceof FormData);
      assert.deepEqual(Object.fromEntries([...data].filter(([, value]) => typeof value === 'string')), {
        prompt: privatePrompt, model: 'editable-upstream', n: '1', output_format: 'png', size: '1024x1536', quality: 'high',
      });
      assert.equal(data.has('image[]'), false);
      assert.equal(data.get('image').name, 'image.jpg');
      assert.equal(data.get('image').type, 'image/jpeg');
      assert.deepEqual(Buffer.from(await data.get('image').arrayBuffer()), Buffer.from(jpeg, 'base64'));
      assert.equal(data.get('mask').name, 'mask.png');
      assert.deepEqual(Buffer.from(await data.get('mask').arrayBuffer()), Buffer.from(png, 'base64'));

      upstream = undefined;
      const alias = await call(fixtures({ model: 'editable-upstream' }, webpFile()), { uri: '/images/edits' });
      assert.equal(alias.status, 200); checkTraffic(alias, 1);
      assert.deepEqual(await alias.json(), payload);
      assert.equal(calls[1].init.body.get('image').name, 'image.webp');
      assert.equal(calls[1].init.body.has('mask'), false);
      await Promise.all(pending);
      const meter = await call(undefined, { uri: '/admin/api/usage', method: 'GET', headers: { cookie } });
      assert.equal(meter.status, 200);
      const row = (await meter.json()).usage.keys.find((row) => row.id === record.id);
      assert.deepEqual([row.calls, row.prompt, row.completion, row.total, row.estimatedCalls], [2, 41, 63, 104, 0]);
      assert.deepEqual(row.byEndpoint, [{ name: 'images/edits', calls: 2 }]);
    });

    await verify(label + ': model restrictions and duplicate/unexpected fields fail before any provider', async () => {
      for (const [value, status, code] of [[undefined, 400, 'image_edit_model_required'], ['AuTo', 400, 'image_edit_model_required'],
        ['text', 400, 'incompatible_image_model'], ['unknown', 404, 'image_model_not_found'],
        ...['parked', 'workers-image', 'gemini-image'].map((name) => [name, 503, 'image_model_unavailable'])]) {
        await failure(await call(fixtures({ model: value })), status, code);
      }
      for (const options of [{ prompt: '' }, { n: '2' }, { stream: 'true' }, { response_format: 'url' }, { output_format: 'webp' }]) {
        await failure(await call(fixtures(options)), 400, 'unsupported_image_request');
      }
      for (const field of ['image_url', 'file_id', 'images', 'background', '__proto__']) {
        const form = fixtures(); form.set(field, 'https://private.invalid/photo.png');
        await failure(await call(form), 400, 'unsupported_image_edit_request');
      }
      const duplicateText = fixtures(); duplicateText.append('model', 'generation-default');
      await failure(await call(duplicateText), 400, 'unsupported_image_edit_request');
      const fileInsteadOfText = fixtures(); fileInsteadOfText.set('prompt', pngFile(), 'prompt.png');
      await failure(await call(fileInsteadOfText), 400, 'unsupported_image_edit_request');
      const duplicateFiles = fixtures(); duplicateFiles.set('image[]', pngFile(), 'second.png');
      await failure(await call(duplicateFiles), 400, 'invalid_image_edit_file');
      const duplicateMasks = fixtures(); duplicateMasks.append('mask', pngFile(), 'first-mask.png'); duplicateMasks.append('mask', pngFile(), 'second-mask.png');
      await failure(await call(duplicateMasks), 400, 'invalid_image_edit_file');
      await failure(await call(fixtures({ image: 'https://private.invalid/pic.png' }, null)), 400, 'invalid_image_edit_file');
      assert.equal(calls.length, 2);
    });

    await verify(label + ': bounded binary/framing, sniffed MIME and mask dimensions', async () => {
      for (const file of [null, new Blob([], { type: 'image/png' }), pngFile(png, 'image/jpeg'), new Blob(['anything'], { type: 'image/png' }),
        new Blob([Buffer.from(jpeg, 'base64').subarray(0, 5)], { type: 'image/jpeg' })]) {
        await failure(await call(fixtures({}, file)), 400, 'invalid_image_edit_file');
      }
      for (const mask of [pngFile(wrongSize), pngFile(noAlpha), webpFile(), 'not a file']) {
        const form = fixtures(); form.set('mask', mask);
        await failure(await call(form), 400, 'invalid_image_edit_file');
      }
      const largeDimensions = Buffer.from(png, 'base64'); largeDimensions.writeUInt32BE(4097, 16);
      await failure(await call(fixtures({}, new Blob([largeDimensions], { type: 'image/png' }))), 400, 'invalid_image_edit_file');
      await failure(await call(fixtures({}, new Blob([new Uint8Array(4_000_001)], { type: 'image/png' }))), 413, 'image_edit_file_too_large');
      const exactMask = fixtures(); exactMask.set('mask', new Blob([new Uint8Array(4_000_000)], { type: 'image/png' }), 'mask.png');
      await failure(await call(exactMask), 413, 'image_edit_file_too_large');
      await failure(await call(fixtures(), { headers: { 'Content-Length': String(limit + 1) } }), 413, 'body_too_large');
      let cancelled = false;
      const oversized = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(limit + 1)); }, cancel() { cancelled = true; } });
      const headers = { 'Content-Type': 'multipart/form-data; boundary="test-edge"' };
      await failure(await call(oversized, { headers }), 413, 'body_too_large');
      assert.equal(cancelled, true);
      const start = '--test-edge\r\nContent-Disposition: form-data; name="prompt"\r\n\r\nhi\r\n';
      await failure(await call(start, { headers }), 400, 'invalid_image_edit_multipart');
      await failure(await call(start + '--test-edgeDO NOT PARSE\r\n--test-edge--', { headers }), 400, 'invalid_image_edit_multipart');
      await failure(await call(start + '--test-edge--\r\nextra\r\n', { headers }), 400, 'invalid_image_edit_multipart');
      await failure(await call(start.repeat(11) + '--test-edge--', { headers }), 400, 'too_many_image_edit_parts');
      for (const extraHeader of ['Content-Transfer-Encoding: base64', 'Content-Type: multipart/mixed; boundary=nest', 'Content-Type: ' + 'a'.repeat(8192)]) {
        const raw = start.replace('name="prompt"\r\n', 'name="prompt"\r\n' + extraHeader + '\r\n') + '--test-edge--';
        await failure(await call(raw, { headers }), 400, 'invalid_image_edit_multipart');
      }
      assert.equal(calls.length, 2);
    });

    await verify(label + ': failures never retry, fallback or expose upload and upstream data', async () => {
      for (const [reply, status, code] of [
        [() => { throw Error(privateError); }, 502, 'image_upstream_failed'],
        [() => Response.json({ error: privateError }, { status: 503 }), 502, 'image_upstream_error'],
        [() => Response.json({ error: privateError }, { status: 429 }), 429, 'image_upstream_rate_limited'],
        [() => Response.json({ ...payload, data: [{ url: 'https://private.invalid/result.png' }] }), 502, 'image_upstream_invalid_response'],
      ]) {
        upstream = reply;
        const before = calls.length;
        await failure(await call(fixtures()), status, code, 1);
        assert.equal(calls.length, before + 1); assert.equal(calls.at(-1).url, 'https://second.invalid/v1/images/edits');
      }
      assert.equal(nativeRuns, 0);
      await Promise.all(pending);
    });

    await verify(label + ': Responses edits send a validated data URL and mask to the image tool', async () => {
      const count = calls.length;
      upstream = () => Response.json({ created_at: payload.created, status: 'completed', output: [{ type: 'image_generation_call', status: 'completed', result: png }] });
      const form = fixtures({ model: 'responses-image', quality: 'high' }, jpegFile());
      form.set('mask', pngFile(), 'not-forwarded.png');
      const res = await call(form);
      assert.equal(res.status, 200, await res.clone().text()); checkTraffic(res, 1);
      assert.deepEqual(await res.json(), payload);
      assert.equal(calls.length, count + 1);
      const sent = calls.at(-1);
      assert.equal(sent.url, 'https://responses.invalid/v1/responses');
      assert.equal(new Headers(sent.init.headers).get('Content-Type'), 'application/json');
      assert.deepEqual(JSON.parse(sent.init.body), { model: 'responses-image-upstream', input: [{ role: 'user', content: [
        { type: 'input_text', text: privatePrompt }, { type: 'input_image', detail: 'auto', image_url: 'data:image/jpeg;base64,' + jpeg },
      ] }], stream: false, store: false, tools: [{ type: 'image_generation', output_format: 'png', quality: 'high', action: 'edit',
        input_image_mask: { image_url: 'data:image/png;base64,' + png } }], tool_choice: { type: 'image_generation' } });
      await Promise.all(pending);
    });
  }

  await verify('adapter: upload timeout and client cancellation release incoming streams without dispatch', async () => {
    const makeUpload = (signal) => {
      let cancelled = false;
      const request = new Request('https://gateway.invalid' + path, { method: 'POST', signal, duplex: 'half', headers: {
        'Content-Type': 'multipart/form-data; boundary=upload-timeout',
      }, body: new ReadableStream({ cancel() { cancelled = true; } }) });
      return { request, cancelled: () => cancelled };
    };
    const hanging = makeUpload();
    await assert.rejects(readImageEditForm(hanging.request, limit, { timeoutMs: 15 }), { status: 408, code: 'image_edit_upload_timeout' });
    assert.ok(hanging.cancelled());
    const ctl = new AbortController(), client = makeUpload(ctl.signal);
    const pending = readImageEditForm(client.request, limit);
    ctl.abort(new Error(privateError));
    await assert.rejects(pending, { status: 408, code: 'image_edit_upload_cancelled' });
    assert.ok(client.cancelled());
  });
} finally { globalThis.fetch = originalFetch; }
console.log(`${passed} image edit checks passed`);
