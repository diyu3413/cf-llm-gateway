// Optional wire-level smoke test with Wrangler's local Miniflare/workerd runtime.
// All credentials are synthetic and the upstream listens only on loopback.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { createSession, hashApiKey } from '../src/lib/auth.js';
import { CONFIG_KEY, KEYS_KEY } from '../src/lib/config.js';
import { pcmWav } from './fixtures/audio.mjs';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAC0lEQVR42mNgQAcAABIAAeRVjecAAAAASUVORK5CYII=';
const output = { created: 1932681600, data: [{ b64_json: png }] };
const prompt = '本地 workerd 上传检查', providerKey = 'mock-provider-secret';
const name = 'local-media', password = 'local-only-audio-admin';
const audio = pcmWav(), transcript = { text: 'workerd 本地模拟转写', usage: { type: 'duration', seconds: 0.05 } };
let calls = 0, providerError, mf, redirect = false;
const provider = createServer(async (req, res) => {
  calls++;
  try {
    assert.equal(req.method, 'POST');
    assert.ok(['/v1/images/edits', '/v1/images/generations', '/v1/audio/transcriptions'].includes(req.url), req.url);
    assert.equal(req.headers.authorization, 'Bearer ' + providerKey);
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    if (req.url === '/v1/images/edits') {
      const form = await new Response(Buffer.concat(chunks), { headers: { 'Content-Type': req.headers['content-type'] } }).formData();
      assert.equal(form.get('model'), 'upstream-image'); assert.equal(form.get('prompt'), prompt);
      assert.equal(form.get('image').name, 'image.png'); assert.equal(form.get('mask').name, 'mask.png');
      assert.equal(form.get('mask').type, 'image/png');
      assert.equal(Buffer.from(await form.get('image').arrayBuffer()).toString('base64'), png);
      if (redirect) {
        res.writeHead(307, { Location: '/must-not-follow' }); res.end();
        return;
      }
    } else if (req.url === '/v1/audio/transcriptions') {
      const form = await new Response(Buffer.concat(chunks), { headers: { 'Content-Type': req.headers['content-type'] } }).formData();
      assert.equal(form.get('model'), 'upstream-asr'); assert.equal(form.get('response_format'), 'json');
      assert.equal(form.get('file').name, 'audio.wav'); assert.equal(form.get('file').type, 'audio/wav');
      assert.deepEqual(Buffer.from(await form.get('file').arrayBuffer()), audio);
      res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(transcript)); return;
    } else {
      assert.equal(req.headers['content-type'], 'application/json');
      assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), { model: 'upstream-image', prompt, n: 1, output_format: 'png' });
    }
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(output));
  } catch (error) { providerError = error; res.statusCode = 500; res.end(); }
});
await new Promise((resolve, reject) => { provider.once('error', reject); provider.listen(0, '127.0.0.1', resolve); });
try {
  const options = { name, compatibilityDate: '2026-07-01', scriptPath: './dist/_worker.js', modules: true, kvNamespaces: ['KV'], d1Databases: { DB: 'local-media-d1' },
    bindings: { url: 'off', SILENCE_ERRORS: '1', admin_password: password }, cf: false, telemetry: { enabled: false } };
  mf = new Miniflare(convertV4MiniflareOptions(options));
  const token = 'sk-gw-mock-image-edit-runner';
  const kv = await mf.getKVNamespace('KV', name);
  await kv.put(CONFIG_KEY, JSON.stringify({
    providers: [{ id: 'p', name: 'Local Mock', baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, apiKey: providerKey }],
    models: [{ id: 'm', providerId: 'p', alias: 'local-edit', model: 'upstream-image', kind: 'image' },
      { id: 'a', providerId: 'p', alias: 'local-asr', model: 'upstream-asr', kind: 'transcription' },
      { id: 'c', providerId: 'p', alias: 'local-chat', model: 'upstream-chat', kind: 'chat' }], settings: { trackUsage: true, usageBackend: 'd1' },
  }));
  await kv.put(KEYS_KEY, JSON.stringify([{ id: 'key', enabled: true, hash: await hashApiKey(token) }]));
  const form = new FormData();
  form.set('model', 'local-edit'); form.set('prompt', prompt);
  const blob = new Blob([Buffer.from(png, 'base64')], { type: 'image/png' });
  form.set('image[]', blob, 'inbound.png'); form.set('mask', blob, 'inbound-mask.png');
  const worker = await mf.ready;
  const call = async (path, body, headers) => {
    const response = await fetch(worker.origin + path, { method: 'POST', body, headers: { Authorization: 'Bearer ' + token, ...headers }, signal: AbortSignal.timeout(10000) });
    const text = await response.text(); if (providerError) throw providerError;
    assert.equal(response.headers.get('X-Gateway-Upstream-HTTP-Calls'), '1'); assert.equal(response.headers.get('X-Gateway-Workers-AI-Runs'), '0');
    return { status: response.status, body: JSON.parse(text) };
  };
  assert.deepEqual(await call('/v1/images/edits', form), { status: 200, body: output });
  assert.equal(calls, 1);
  const generation = await call('/v1/images/generations', JSON.stringify({ model: 'local-edit', prompt }), { 'Content-Type': 'application/json' });
  assert.deepEqual(generation, { status: 200, body: output }); assert.equal(calls, 2);
  redirect = true;
  const refused = await call('/v1/images/edits', form);
  assert.equal(refused.status, 502); assert.equal(refused.body.error.code, 'image_upstream_error'); assert.equal(calls, 3);
  const upload = new FormData(); upload.set('model', 'local-asr'); upload.set('file', new Blob([audio], { type: 'audio/wav' }), 'private-name.wav');
  assert.deepEqual(await call('/v1/audio/transcriptions', upload), { status: 200, body: transcript }); assert.equal(calls, 4);
  const cookie = 'gw_session=' + encodeURIComponent(await createSession({ admin_password: password }));
  const expected = { name: 'audio/transcriptions', calls: 1, audioSeconds: 0.05, durationReports: 1 };
  let audioUsage;
  for (let i = 0; i < 30; i++) {
    const reply = await fetch(worker.origin + '/admin/api/usage', { headers: { Cookie: cookie }, signal: AbortSignal.timeout(5000) });
    assert.equal(reply.status, 200);
    const { usage } = await reply.json(); assert.notEqual(usage.storage.state, 'error', usage.storage.error);
    audioUsage = usage.keys[0]?.byEndpoint.find((endpoint) => endpoint.name === expected.name);
    if (audioUsage?.durationReports) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.deepEqual(audioUsage, expected, 'local workerd D1 transaction recorded upstream-reported duration');
  const saved = await fetch(worker.origin + '/admin/api/settings/save', { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { imageModelId: 'm', sttModelId: 'a' } }), signal: AbortSignal.timeout(5000) });
  assert.equal(saved.status, 200, await saved.clone().text());
  for (const model of [undefined, 'auto', 'local-chat']) {
    const image = await call('/v1/images/generations', JSON.stringify({ prompt, ...(model === undefined ? {} : { model }) }), { 'Content-Type': 'application/json' });
    assert.deepEqual(image, { status: 200, body: output });
    const input = new FormData(); if (model !== undefined) input.set('model', model);
    input.set('file', new Blob([audio], { type: 'audio/wav' }), 'private-name.wav');
    assert.deepEqual(await call('/v1/audio/transcriptions', input), { status: 200, body: transcript });
  }
  assert.equal(calls, 10);
  console.log('PASS: local workerd media multipart/JSON, no redirect, D1 duration, and global media delegation');
} finally {
  if (mf) await mf.dispose();
  provider.closeAllConnections(); await new Promise((resolve) => provider.close(resolve));
}
