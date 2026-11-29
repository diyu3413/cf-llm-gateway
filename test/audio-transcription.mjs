import assert from 'node:assert/strict';
import source from '../src/index.js';
import pages from '../dist/_worker.js';
import { createSession, hashApiKey } from '../src/lib/auth.js';
import { DEFAULT_SETTINGS, saveConfig, saveKeys } from '../src/lib/config.js';
import { guessModelMeta } from '../src/lib/caps.js';
import { readTranscriptionForm, handleTranscription } from '../src/lib/audio-transcription.js';
import { pcmWav, headerOnlyMp3Fixture } from './fixtures/audio.mjs';

const path = '/v1/audio/transcriptions', host = 'https://gateway.invalid';
const wav = pcmWav(), mp3 = headerOnlyMp3Fixture(), privateName = '私人录音-DO-NOT-FORWARD.wav', privateValue = 'synthetic-upstream-do-not-leak';
const file = (data = wav, type = 'audio/wav') => new Blob([data], { type });
const form = (values = {}, audio = file()) => {
  const body = new FormData();
  for (const [key, value] of Object.entries({ model: 'notes', ...values })) if (value !== undefined) body.set(key, value);
  if (audio !== null) body.set('file', audio, privateName);
  return body;
};
const provider = (id, more = {}) => ({ id, enabled: true, type: 'custom', name: id, baseUrl: `https://${id}.invalid/custom/v1/`, apiKey: privateValue, ...more });
const model = (alias, providerId, more = {}) => ({ alias, providerId, enabled: true, kind: 'transcription', id: alias + '-id', model: alias + '-upstream', ...more });
const settings = { ...DEFAULT_SETTINGS, trackUsage: true, keyRpmLimit: 0, maxAttempts: 8 };
const config = { providers: [provider('http', { extraHeaders: { 'Content-Type': 'application/json', 'Content-Length': '3', 'Content-Encoding': 'gzip', 'X-Configured': 'yes' } }),
  provider('native', { transport: 'workers_ai', type: 'workers-ai' }), provider('gemini', { type: 'gemini-native' }), provider('responses', { protocol: 'responses' }), provider('off', { enabled: false })],
models: [model('notes', 'http'), model('other', 'http'), model('first', 'http', { model: 'shared' }), model('second', 'http', { model: 'shared' }),
  model('tts', 'http', { kind: 'audio' }), model('chat', 'http', { kind: 'chat' }), model('paused', 'http', { enabled: false }),
  ...['native', 'gemini', 'responses', 'off'].map((alias) => model(alias, alias))], defaultModel: 'chat-id', settings };
class KV {
  data = new Map();
  async get(k, opt) { const v = this.data.get(k); return v === undefined ? null : opt?.type === 'json' ? JSON.parse(v) : v; }
  async put(k, v) { this.data.set(k, String(v)); }
}
const originalFetch = globalThis.fetch;
const traffic = (res, n) => {
  assert.equal(res.headers.get('X-Gateway-Upstream-HTTP-Calls'), String(n));
  assert.equal(res.headers.get('X-Gateway-Workers-AI-Runs'), '0');
};
async function fail(res, status, code, n = 0, publicRoute = true) {
  const text = await res.text();
  assert.equal(res.status, status, text);
  assert.equal(JSON.parse(text).error.code, code);
  if (publicRoute) traffic(res, n);
  assert.ok(!text.includes(privateName) && !text.includes(privateValue));
}
assert.equal(guessModelMeta('whisper-1').kind, 'transcription');
assert.equal(guessModelMeta('gpt-transcribe').kind, 'transcription');
assert.equal(guessModelMeta('co/asr-v1').kind, 'transcription');
assert.equal(guessModelMeta('gpt-4o-mini-tts').kind, 'audio');
try {
  for (const [label, worker] of [['source', source], ['Pages', pages]]) {
    const token = 'sk-gw-audio-' + label, id = 'audio-usage-' + label;
    const env = { KV: new KV(), AI: { run() { assert.fail('native AI must not run'); } }, admin_password: 'local-audio', url: 'off', SILENCE_ERRORS: '1' };
    const jobs = [], calls = [];
    const ctx = { waitUntil(promise) { jobs.push(promise); } };
    await saveConfig(env, config); await saveKeys(env, [{ id, name: 'audio test key', hash: await hashApiKey(token), enabled: true }]);
    const cookie = 'gw_session=' + encodeURIComponent(await createSession(env));
    const call = (body, { uri = path, method = 'POST', auth = true, headers, signal } = {}) => worker.fetch(new Request(host + uri, {
      method, body, signal, headers: { ...(auth ? { Authorization: 'Bearer ' + token } : {}), ...headers },
      ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
    }), env, ctx);
    let upstream = () => Response.json({ text: '双语 transcript', usage: { type: 'duration', seconds: 2.125, private: privateValue }, segments: [privateValue] }, { headers: { 'Set-Cookie': 'upstream=' + privateValue } });
    globalThis.fetch = async (url, init) => { calls.push({ url, init }); return upstream(); };
    await fail(await call(form(), { auth: false }), 401, 'invalid_api_key');
    const get = await call(undefined, { method: 'GET' });
    assert.equal(get.headers.get('Allow'), 'POST, OPTIONS'); await fail(get, 405, 'method_not_allowed');
    const options = await call(undefined, { method: 'OPTIONS', auth: false });
    assert.equal(options.status, 204); traffic(options, 0);
    for (const suffix of ['speech', 'translations']) assert.equal((await call('{}', { uri: '/v1/audio/' + suffix })).status, 404);
    await fail(await call('{"file":"https://example.invalid/a.wav"}', { headers: { 'Content-Type': 'application/json' } }), 415, 'unsupported_transcription_media_type');
    await fail(await call(form(), { headers: { 'Content-Encoding': 'gzip' } }), 415, 'unsupported_transcription_media_type');
    const raw = { 'Content-Type': 'multipart/form-data; boundary=audio' };
    await fail(await call('broken', { headers: raw }), 400, 'invalid_transcription_multipart');
    await fail(await call(form(), { headers: { 'Content-Length': String(8 * 1024 * 1024 + 1) } }), 413, 'body_too_large');
    const tooBig = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(8 * 1024 * 1024 + 1)); c.close(); } });
    await fail(await call(tooBig, { headers: raw }), 413, 'body_too_large');
    await fail(await call(form({}, file(pcmWav(7 * 1024 * 512)))), 413, 'transcription_file_too_large');
    const duplicate = form(); duplicate.append('file', file(), 'again.wav');
    for (const body of [duplicate, form({ stream: 'true' }), form({ response_format: 'srt' }), form({ language: 'zh-CN' }), form({ temperature: '0' }), form({ prompt: 'x'.repeat(2001) })]) {
      await fail(await call(body), 400, 'unsupported_transcription_request');
    }
    for (const audio of [null, file(mp3, 'audio/wav'), file(wav.subarray(0, 44)), file(mp3.subarray(0, 50), 'audio/mpeg')]) {
      await fail(await call(form({}, audio)), 400, 'invalid_transcription_file');
    }
    for (const [name, status, code] of [[undefined, 400, 'transcription_model_required'], ['AUTO', 400, 'transcription_model_required'],
      ['shared', 400, 'ambiguous_transcription_model'], ['chat', 400, 'incompatible_transcription_model'], ['tts', 400, 'incompatible_transcription_model'],
      ['missing', 404, 'transcription_model_not_found'], ...['native', 'gemini', 'responses', 'off', 'paused'].map((name) => [name, 503, 'transcription_model_unavailable'])]) {
      await fail(await call(form({ model: name })), status, code);
    }
    for (const [suffix, code] of [['default', 'transcription_default_unsupported'], ['test', 'transcription_probe_unsupported']]) {
      await fail(await call(JSON.stringify({ id: 'notes-id' }), { uri: '/admin/api/models/' + suffix, headers: { Cookie: cookie, 'Content-Type': 'application/json' } }), 400, code, 0, false);
    }
    assert.equal(calls.length, 0);
    const response = await call(form({ model: 'NOTES-ID', language: 'ZH', prompt: 'term', stream: 'false' }), { headers: { Cookie: 'client', 'X-Client-Secret': 'secret' } });
    traffic(response, 1); assert.equal(response.status, 200); assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(response.headers.get('Set-Cookie'), null); assert.equal(response.headers.get('X-Gateway-Model'), 'notes');
    assert.deepEqual(await response.json(), { text: '双语 transcript', usage: { type: 'duration', seconds: 2.125 } });
    const { init, url } = calls[0]; assert.equal(url, 'https://http.invalid/custom/v1/audio/transcriptions');
    assert.equal(init.method, 'POST'); assert.equal(init.redirect, 'manual'); assert.equal(init.headers.get('X-Configured'), 'yes');
    assert.equal(init.headers.get('Authorization'), 'Bearer ' + privateValue);
    for (const name of ['Cookie', 'X-Client-Secret', 'Content-Type', 'Content-Length', 'Content-Encoding']) assert.equal(init.headers.has(name), false);
    assert.deepEqual([...init.body.keys()].sort(), ['file', 'language', 'model', 'prompt', 'response_format']);
    assert.deepEqual([init.body.get('model'), init.body.get('language'), init.body.get('prompt'), init.body.get('response_format')], ['notes-upstream', 'zh', 'term', 'json']);
    assert.deepEqual([init.body.get('file').name, init.body.get('file').type], ['audio.wav', 'audio/wav']);
    assert.deepEqual(Buffer.from(await init.body.get('file').arrayBuffer()), wav);
    upstream = () => Response.json({ text: '', usage: { type: 'duration', seconds: 0 } });
    const alias = await call(form({ model: 'notes-upstream' }, file(mp3, 'application/octet-stream')), { uri: '/audio/transcriptions' });
    traffic(alias, 1); assert.deepEqual(await alias.json(), { text: '', usage: { type: 'duration', seconds: 0 } });
    assert.deepEqual([calls[1].init.body.get('file').name, calls[1].init.body.get('file').type], ['audio.mp3', 'audio/mpeg']);
    assert.deepEqual(Buffer.from(await calls[1].init.body.get('file').arrayBuffer()), mp3);
    upstream = () => Response.json({ text: 'no reliable duration', usage: { type: 'duration', seconds: '55' } });
    assert.deepEqual(await (await call(form())).json(), { text: 'no reliable duration' });
    for (const [fake, status, code] of [[() => new Response(privateValue, { status: 429 }), 429, 'transcription_upstream_rate_limited'],
      [() => new Response(privateValue, { status: 307, headers: { Location: 'https://never.invalid/' } }), 502, 'transcription_upstream_error'],
      [() => { throw Error(privateValue); }, 502, 'transcription_upstream_failed'],
      [() => Response.json({ text: [], usage: { type: 'duration', seconds: 99 } }), 502, 'transcription_upstream_invalid_response'],
      [() => new Response('a'.repeat(1024 * 1024 + 1)), 502, 'transcription_upstream_invalid_response']]) {
      upstream = fake; const before = calls.length;
      await fail(await call(form()), status, code, 1); assert.equal(calls.length, before + 1);
    }
    await Promise.all(jobs);
    const meter = await call(undefined, { uri: '/admin/api/usage', method: 'GET', headers: { cookie } });
    assert.equal(meter.status, 200);
    const row = (await meter.json()).usage.keys.find((row) => row.id === id);
    assert.deepEqual(row.byEndpoint, [{ name: 'audio/transcriptions', calls: 8, audioSeconds: 2.125, durationReports: 2 }]);
    assert.deepEqual([row.prompt, row.completion, row.total, row.estimatedCalls], [0, 0, 0, 0]);
    const saved = await call(JSON.stringify({ settings: { keyRpmLimit: 1 } }), { uri: '/admin/api/settings/save', headers: { Cookie: cookie, 'Content-Type': 'application/json' } });
    assert.equal(saved.status, 200, await saved.text());
    await fail(await call('bad'), 415, 'unsupported_transcription_media_type');
    await fail(await call('bad'), 429, 'rate_limited'); assert.equal(calls.length, 8);
    console.log('PASS ' + label + ': route, auth/rate limit, WAV/MP3, restrictions, single HTTP attempt, errors and usage');
  }
  const slowUpload = (signal) => new Request(host + path, { method: 'POST', body: new ReadableStream({}), duplex: 'half',
    headers: { 'Content-Type': 'multipart/form-data; boundary=audio' }, signal });
  const abort = new AbortController();
  const interrupted = readTranscriptionForm(slowUpload(abort.signal), 4096); abort.abort();
  await assert.rejects(interrupted, { code: 'transcription_upload_cancelled' });
  await assert.rejects(readTranscriptionForm(slowUpload(), 4096, { timeoutMs: 10 }), { code: 'transcription_upload_timeout' });
  globalThis.fetch = async () => new Response(new ReadableStream({}));
  const input = await readTranscriptionForm(new Request(host + path, { method: 'POST', body: form() }), 4096);
  const result = await handleTranscription({ input, config, env: {}, auth: {}, timeoutMs: 10, path: 'audio/transcriptions' });
  await fail(result, 504, 'transcription_upstream_timeout', 0, false);
  console.log('PASS bounded upload and response: cancellation and deadlines');
} finally { globalThis.fetch = originalFetch; }
