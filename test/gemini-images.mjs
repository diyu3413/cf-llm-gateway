import assert from 'node:assert/strict';
import gateway from '../src/index.js';
import pages from '../dist/_worker.js';
import { createSession, hashApiKey } from '../src/lib/auth.js';
import { DEFAULT_SETTINGS, saveConfig, saveKeys } from '../src/lib/config.js';
import { geminiImageMapper } from '../src/lib/gemini-images.js';

const images = {
  'image/png': 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP4z8AAAAMBAQD3A0FDAAAAAElFTkSuQmCC',
  'image/jpeg': '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCLAGVxf//Z',
  'image/webp': 'UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoBAAEAAUAmJaACdLoB+AADsAD+8ut//NgVzXPv9//S4P0uD9Lg/9KQAAA=',
};
const png = 'image/png', jpeg = 'image/jpeg', webp = 'image/webp';
const MiB = 1024 * 1024;
const remote = 'https://image.invalid/photo?private=do-not-leak-6xy';
const publicKey = 'sk-gw-gemini-image-tests';
const fakeGoogleKey = 'mock-gemini-key';
const uri = (mime, data = images[mime]) => 'data:' + mime + ';base64,' + data;
const text = value => ({ type: 'text', text: value });
const chatImage = (url = uri(png), detail) => ({ type: 'image_url', image_url: { url, ...(detail === undefined ? {} : { detail }) } });
const responseImage = (url = uri(png), detail) => ({ type: 'input_image', image_url: url, ...(detail === undefined ? {} : { detail }) });
const anthropicImage = (mime = png) => ({ type: 'image', source: { type: 'base64', media_type: mime, data: images[mime] } });
const inline = mimeType => ({ inlineData: { mimeType, data: images[mimeType] } });
const multimodal = (...parts) => ({ role: 'user', content: parts });
const tiny = multimodal(text('看图'), chatImage());
const signature = 'not-client-visible-thought-signature';
const usage = { promptTokenCount: 42, candidatesTokenCount: 6, totalTokenCount: 48 };
const frame = (parts, finishReason, usageMetadata) => ({ candidates: [{ content: { role: 'model', parts }, ...(finishReason ? { finishReason } : {}) }], ...(usageMetadata ? { usageMetadata } : {}) });
const sse = (...data) => new Response(data.map(value => 'data: ' + JSON.stringify(value) + '\n\n').join(''), { headers: { 'content-type': 'text/event-stream' } });
const reply = (body, stream) => stream ? sse(frame([{ text: '红色' }]), frame([{ text: '方块' }], 'STOP'), { usageMetadata: usage }) : Response.json(frame([{ text: '红色方块' }], 'STOP', usage));
const paddedPng = bytes => {
  // These fixtures test byte limits/envelope parsing, not a full image decoder.
  const buffer = Buffer.alloc(bytes);
  Buffer.from(images[png], 'base64').copy(buffer);
  return buffer.toString('base64');
};
class ImageTestKV {
  items = new Map();
  async get(key, opts) { const value = this.items.get(key); return value == null ? null : opts?.type === 'json' ? JSON.parse(value) : value; }
  async put(key, value) { this.items.set(key, String(value)); }
}
const fixture = () => ({ providers: [
  { id: 'native-provider', type: 'gemini-native', apiKey: fakeGoogleKey, name: 'Google' },
  { id: 'vision-provider', type: 'custom', baseUrl: 'https://other-vision.invalid/v1', name: 'Compatibility Vision' },
  { id: 'ocr-provider', type: 'custom', baseUrl: 'https://ocr.invalid/v1', name: 'Auxiliary OCR' },
], models: [
  { id: 'native-model', providerId: 'native-provider', model: 'gemini-fixture-image', alias: 'image-chat', kind: 'chat', caps: { text: true } },
  { id: 'compat-model', providerId: 'vision-provider', model: 'vision-compatible', alias: 'other-vision', kind: 'chat', caps: { text: true, vision: true } },
  { id: 'ocr-model', providerId: 'ocr-provider', model: 'ocr-only', alias: 'auxiliary', kind: 'chat', caps: { text: true, vision: true } },
], defaultModel: 'native-model', settings: { ...DEFAULT_SETTINGS, trackUsage: false, strictModelRouting: true, cooldownSeconds: 0, maxAttempts: 1, visionModelId: 'ocr-model' } });
const counts = (response, http, vision = 0, skipped = 0) => assert.deepEqual(
  ['Upstream-HTTP-Calls', 'Workers-AI-Runs', 'Vision-Attempts', 'Skipped-Candidates'].map(s => response.headers.get('X-Gateway-' + s) ?? (s === 'Vision-Attempts' ? '0' : null)), [http, 0, vision, skipped].map(String));
const requestError = async (res, code, privateText = /do-not-leak-6xy|iVBORw0KGgo|mock-gemini-key/) => {
  assert.equal(res.status, 400, await res.clone().text());
  const value = await res.json();
  assert.equal(value.error.code, code, JSON.stringify(value));
  assert.doesNotMatch(JSON.stringify(value), privateText);
};
let groups = 0;
const check = async (label, fn) => { await fn(); console.log('  ✓ ' + label); groups++; };
const originalFetch = globalThis.fetch;
try {
  for (const [label, worker] of [['source', gateway], ['Pages', pages]]) {
    const env = { KV: new ImageTestKV(), admin_password: 'gemini-image-fixture', url: 'off', SILENCE_ERRORS: '1' };
    const cfg = fixture();
    await saveConfig(env, cfg);
    await saveKeys(env, [{ id: 'image-' + label, name: 'image tester', enabled: true, hash: await hashApiKey(publicKey) }]);
    const update = async next => {
      // The bundled worker has its own memoized config for each KV binding.
      const previous = env.KV; env.KV = new ImageTestKV(); env.KV.items = new Map(previous.items);
      await saveConfig(env, next);
    };
    const cookie = 'gw_session=' + encodeURIComponent(await createSession(env));
    const visits = [];
    let generate = reply;
    globalThis.fetch = async (raw, init) => {
      const url = new URL(raw), headers = new Headers(init.headers);
      const body = JSON.parse(init.body);
      visits.push({ url, body });
      assert.equal(init.method, 'POST');
      if (url.host === 'other-vision.invalid') return Response.json({ choices: [{  message: { role: 'assistant', content: 'compatibility vision' }, finish_reason: 'stop' }] });
      assert.equal(url.origin, 'https://generativelanguage.googleapis.com', 'Gemini must not fetch a remote image or invoke OCR');
      assert.equal(init.redirect, 'manual');
      assert.equal(headers.get('x-goog-api-key'), fakeGoogleKey);
      assert.equal(headers.get('authorization'), null);
      const stream = url.pathname.endsWith(':streamGenerateContent');
      assert.match(url.pathname, /^\/v1beta\/models\/gemini-fixture-image:(?:streamGenerateContent|generateContent)$/);
      assert.equal(url.searchParams.get('alt'), stream ? 'sse' : null);
      return generate(body, stream);
    };
    const post = (path, body) => worker.fetch(new Request('https://gateway.invalid' + path, { method: 'POST',
      headers: { 'content-type': 'application/json', ...(path.startsWith('/admin') ? { cookie } : { 'x-api-key': publicKey }) }, body: JSON.stringify(body),
    }), env, { waitUntil(p) { void p; } });
    const chat = (messages = [tiny], opts = {}) => post('/v1/chat/completions', { model: 'image-chat', messages, ...opts });
    const responses = (content, opts = {}) => post('/v1/responses', { model: 'image-chat', input: [multimodal(...content)], store: false, ...opts });
    const messages = (content, opts = {}) => post('/v1/messages', { model: 'image-chat', messages: [multimodal(...content)], max_tokens: 32, ...opts });
    const admin = (path, body = {}) => post('/admin/api/' + path, body);

    await check(label + ': Chat preserves mixed parts and history, bypasses OCR, and keeps the images despite model overrides', async () => {
      const withOverride = fixture(); withOverride.models[0].dropParams = ['messages']; withOverride.models[0].paramOverrides = { messages: [multimodal(text('this must not replace the user images'))] };
      await update(withOverride);
      try {
        const mixed = [
          { role: 'system', content: 'reply clearly' }, multimodal(text('first'), chatImage(uri(png), 'auto'), text('after first'), chatImage(uri(jpeg))),
          { role: 'assistant', content: 'I see them' }, multimodal(chatImage(uri(webp)), text('compare')),
        ];
        let checks = 0;
        generate = (body, stream) => {
          assert.deepEqual(body.systemInstruction, { parts: [{ text: 'reply clearly' }] });
          assert.deepEqual(body.contents, [
            { role: 'user', parts: [{ text: 'first' }, inline(png), { text: 'after first' }, inline(jpeg)] },
            { role: 'model', parts: [{ text: 'I see them' }] }, { role: 'user', parts: [inline(webp), { text: 'compare' }] },
          ]);
          checks++;
          return reply(body, stream);
        };
        const result = await chat(mixed);
        counts(result, 1);
        assert.equal(result.status, 200);
        const data = await result.json();
        assert.equal(data.choices[0].message.content, '红色方块'); assert.equal(data.usage.prompt_tokens, 42);
        const stream = await chat(mixed, { stream: true });
        counts(stream, 1);
        const wire = await stream.text(); assert.match(wire, /红色/); assert.match(wire, /\[DONE\]/);
        assert.equal(checks, 2);
      } finally { generate = reply; await update(cfg); }
    });
    await check(label + ': Responses and Anthropic both send native inline images in synchronous and SSE modes', async () => {
      for (const stream of [false, true]) {
        const res = await responses([{ type: 'input_text', text: 'Describe' }, responseImage(uri(webp), 'auto')], { stream });
        assert.equal(res.headers.get('X-Gateway-Responses-Mode'), 'gemini'); counts(res, 1);
        assert.deepEqual(visits.at(-1).body.contents, [{ role: 'user', parts: [{ text: 'Describe' }, inline(webp)] }]);
        if (stream) assert.match(await res.text(), /event: response.completed/);
        else assert.equal((await res.json()).output[0].content[0].text, '红色方块');
        const anth = await messages([anthropicImage(jpeg), text('Describe'), anthropicImage(png)], { stream });
        counts(anth, 1);
        assert.deepEqual(visits.at(-1).body.contents, [{ role: 'user', parts: [inline(jpeg), { text: 'Describe' }, inline(png)] }]);
        if (stream) assert.match(await anth.text(), /event: message_stop/);
        else assert.equal((await anth.json()).usage.input_tokens, 42);
      }
    });
    await check(label + ': malformed, remote or unsupported images never dispatch to Gemini or OCR', async () => {
      const before = visits.length;
      const invalid = [
        () => chat([multimodal(text('keep'), chatImage(remote))]),
        () => chat([multimodal(chatImage('https://user:password@image.invalid/'))]),
        () => chat([multimodal(chatImage('data:image/png;base64,AAA='))]), // not PNG bytes
        () => chat([multimodal(chatImage('data:image/png;base64,a===x'))]),
        () => chat([multimodal(chatImage(uri('image/gif', 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7')))]),
        () => chat([multimodal(chatImage(uri(jpeg, images[png])))]),
        () => chat([multimodal(chatImage(uri(png), 'high'))]),
        () => chat([multimodal({ type: 'image_url', image_url: { file_id: 'private-upload' } })]),
        () => chat([{ role: 'assistant', content: [chatImage()] }, tiny]),
        () => responses([{ type: 'input_image', file_id: 'private-upload', image_url: uri(png) }]),
        () => responses([{ type: 'input_image', file_id: 'private-upload' }]),
        () => responses([responseImage(uri(png), false)]),
        () => messages([text('Keep text'), { type: 'image', source: { type: 'file', file_id: 'private-upload' } }]),
        () => messages([text('Keep text'), { type: 'image', source: { type: 'url', url: remote } }]),
        () => messages([text('Keep text'), { type: 'image', source: { type: 'base64', data: images[png] } }]),
        () => messages([text('Keep text'), { type: 'image' }]),
      ];
      for (const make of invalid) {
        const denied = await make(); counts(denied, 0, 0, 1);
        await requestError(denied, 'gemini_request_unsupported');
      }
      assert.equal(visits.length, before);
    });
    await check(label + ': 8 images and 4 MiB are accepted, a ninth or an oversized image is not', async () => {
      const eight = Array.from({ length: 8 }, () => chatImage());
      const multiple = await chat([multimodal(...eight.slice(0, 4)), { role: 'assistant', content: 'done' }, multimodal(...eight.slice(4))]);
      assert.equal(multiple.status, 200); counts(multiple, 1);
      assert.equal(visits.at(-1).body.contents.flatMap(value => value.parts).filter(part => part.inlineData).length, 8);
      const ninth = await chat([multimodal(...eight, chatImage())]); counts(ninth, 0, 0, 1);
      await requestError(ninth, 'gemini_request_unsupported');
      const bytes = paddedPng(4 * MiB);
      const exact = await chat([multimodal(chatImage(uri(png, bytes)))]);
      assert.equal(exact.status, 200); counts(exact, 1);
      assert.equal(visits.at(-1).body.contents[0].parts[0].inlineData.data, bytes);
      const oversize = await chat([multimodal(chatImage(uri(png, paddedPng(4 * MiB + 1))))]);
      counts(oversize, 0, 0, 1); await requestError(oversize, 'gemini_request_unsupported');
      const before = visits.length;
      const tooLarge = await chat([multimodal(chatImage(uri(png, bytes)), chatImage(uri(png, bytes)))]);
      assert.equal(tooLarge.status, 413); assert.equal((await tooLarge.json()).error.code, 'body_too_large');
      assert.equal(visits.length, before);
      visits.splice(0); // release large fixtures before running other cases
    });
    await check(label + ': explicit capability policy wins, and non-strict fallback preserves the original image', async () => {
      try {
        const denied = fixture(); denied.models[0].capabilityPolicy = { vision: 'unsupported' };
        await update(denied);
        const unsupported = await chat(); counts(unsupported, 0, 0, 1);
        await requestError(unsupported, 'capability_unsupported');
        const loose = fixture(); loose.settings.strictModelRouting = false;
        await update(loose);
        const before = visits.length;
        const fallback = await chat([multimodal(chatImage(remote))]);
        counts(fallback, 1, 0, 1);
        assert.equal(visits.length, before + 1);
        assert.equal(visits.at(-1).url.host, 'other-vision.invalid');
        assert.equal(visits.at(-1).body.messages[0].content[0].image_url.url, remote);
        loose.settings.maxAttempts = 2;
        await update(loose);
        generate = (body) => Response.json({ error: { message: 'private-upstream ' + body.contents[0].parts[1].inlineData.data } }, { status: 429 });
        const retry = await chat(); counts(retry, 2);
        assert.equal(visits.at(-2).url.host, 'generativelanguage.googleapis.com');
        assert.deepEqual(visits.at(-1).body.messages, [tiny]);
        await update(cfg);
        const noRetry = await chat(); counts(noRetry, 1);
        assert.equal(noRetry.status, 403);
        assert.doesNotMatch(await noRetry.text(), /private-upstream|iVBORw0KGgo/);
      } finally { generate = reply; await update(cfg); }
    });
    await check(label + ': signed tool history retains the initial image and still cannot spill to another model', async () => {
      const tools = [{ type: 'function', function: { name: 'image_label', parameters: { type: 'object' } } }];
      const signed = [{ functionCall: { name: 'image_label', args: {} }, thoughtSignature: signature }];
      generate = () => Response.json(frame(signed, 'STOP'));
      const first = await chat([tiny], { tools }); counts(first, 1);
      const assistant = (await first.json()).choices[0].message;
      assert.doesNotMatch(JSON.stringify(assistant), new RegExp(signature));
      const result = { role: 'tool', tool_call_id: assistant.tool_calls[0].id, content: '{"label":"red"}' };
      generate = reply;
      const continuation = await chat([tiny, assistant, result], { model: 'auto' }); counts(continuation, 1);
      assert.deepEqual(visits.at(-1).body.contents, [{ role: 'user', parts: [{ text: '看图' }, inline(png)] },
        { role: 'model', parts: signed }, { role: 'user', parts: [{ functionResponse: { name: 'image_label', response: { label: 'red' } } }] }]);
      const before = visits.length;
      const invalidToolImage = await chat([tiny, assistant, { ...result, content: [chatImage()] }]); counts(invalidToolImage, 0, 0, 1);
      await requestError(invalidToolImage, 'gemini_tool_history_invalid');
      const invalidUrl = await chat([tiny, assistant, result, multimodal(chatImage(remote))]); counts(invalidUrl, 0, 0, 1);
      await requestError(invalidUrl, 'gemini_request_unsupported');
      assert.equal(visits.length, before);
    });
    await check(label + ': usage uses the upstream counts and excludes base64 from missing-usage estimation', async () => {
      try {
        const tracked = fixture(); tracked.settings.trackUsage = true;
        await update(tracked);
        generate = reply;
        assert.equal((await chat()).status, 200);
        generate = () => Response.json(frame([{ text: 'OK' }], 'STOP'));
        assert.equal((await responses([{ type: 'input_text', text: 'Describe' }, responseImage(uri(png, paddedPng(65536)))])).status, 200);
        assert.equal((await admin('usage/flush')).status, 200);
        const totals = (await (await admin('state')).json()).usage.totals;
        assert.equal(totals.calls, 2);
        assert.equal(totals.estimatedCalls, 1);
        assert.ok(totals.prompt > usage.promptTokenCount && totals.prompt < 200, JSON.stringify(totals));
      } finally { generate = reply; await update(cfg); }
    });
    await check(label + ': admin does not repurpose native Gemini as the auxiliary vision provider', async () => {
      const vision = fixture(); vision.models[0].capabilityPolicy = { vision: 'supported' };
      await update(vision);
      try {
        const before = visits.length;
        const res = await admin('settings/save', { settings: { visionModelId: 'native-model' } });
        assert.equal(res.status, 400); assert.match(await res.text(), /图片直连/);
        assert.equal(visits.length, before);
      } finally { await update(cfg); }
    });
  }
  await check('inline mapping checks decoded aggregate limit independently of the public JSON bound', () => {
    const map = geminiImageMapper(feature => { throw new Error(feature); });
    const exact = paddedPng(4 * MiB);
    for (let i = 0; i < 3; i++) assert.equal(map(chatImage(uri(png, exact)), 'user').inlineData.data, exact);
    assert.throws(() => map(chatImage(), 'user'), /总大小/);
  });
} finally { globalThis.fetch = originalFetch; }
console.log('Gemini native images: ' + groups + ' groups passed');
