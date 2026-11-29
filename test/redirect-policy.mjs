// Regression coverage for workerd-compatible, non-following outbound requests.
import assert from 'node:assert/strict';
import { execWebTool } from '../src/agent/lib/webtools.js';
import { invokeGemini, discoverGeminiModels } from '../src/lib/gemini.js';
import { createContextRegistryReader } from '../src/lib/context-registry.js';

const originalFetch = globalThis.fetch;
const provider = { id: 'native', protocol: 'gemini-native', apiKey: 'mock-google-key' };
const settings = { webSearchUrl: 'https://search.test/search', webSearchKey: 'mock-search-key' };
const invoke = () => invokeGemini({ provider, model: { model: 'gemini-fixture' }, path: 'chat/completions',
  body: { messages: [{ role: 'user', content: 'hello' }] }, headerTimeoutMs: 1000 });
let passed = 0;
async function check(name, run) { await run(); passed++; console.log('  ✓ ' + name); }

try {
  await check('Search and page fetch use manual redirects and preserve successful results', async () => {
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init });
      return String(url).endsWith('/search')
        ? Response.json({ results: [{ title: 'Fixture', url: 'https://page.test/', content: 'summary' }] })
        : new Response('<p>Fixture page</p>', { headers: { 'Content-Type': 'text/html' } });
    };
    const search = await execWebTool('web_search', { query: 'fixture' }, settings);
    const page = await execWebTool('web_fetch', { url: 'https://page.test/' }, {});
    assert.equal(search.ok, true); assert.equal(search.results[0].snippet, 'summary');
    assert.equal(page.ok, true); assert.equal(page.content, 'Fixture page');
    assert.equal(calls.length, 2);
    for (const { init } of calls) assert.equal(init.redirect, 'manual');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer mock-search-key');
  });

  for (const status of [301, 302, 303, 307, 308]) {
    for (const name of ['web_search', 'web_fetch', 'gemini-chat', 'gemini-models', 'context-registry']) {
      await check(name + ' rejects HTTP ' + status + ' without reading or exposing the redirect target', async () => {
        const calls = [];
        let cancelled = 0;
        globalThis.fetch = async (url, init) => {
          calls.push({ url, init });
          const response = new Response('private-redirect-body', {
            status, headers: { Location: 'https://untrusted.test/?token=private-redirect-token' },
          });
          const cancel = response.body.cancel.bind(response.body);
          response.body.cancel = (...args) => { cancelled++; return cancel(...args); };
          return response;
        };
        let result;
        if (name === 'web_search') result = await execWebTool(name, { query: 'fixture' }, settings);
        else if (name === 'web_fetch') result = await execWebTool(name, { url: 'https://page.test/' }, {});
        else if (name === 'gemini-chat') result = await invoke();
        else if (name === 'gemini-models') result = await discoverGeminiModels(provider, 1000);
        else result = await createContextRegistryReader()();
        assert.equal(calls.length, 1);
        assert.equal(calls[0].init.redirect, 'manual');
        assert.equal(cancelled, 1, 'release rejected response bodies');
        assert.doesNotMatch(JSON.stringify(result), /untrusted\.test|private-redirect/);
        if (name === 'context-registry') {
          assert.equal(result.stale, true); assert.equal(result.index, undefined);
        } else if (name === 'gemini-chat') {
          assert.equal(result.code, 'gemini_upstream_http'); assert.equal(result.status, status);
        } else {
          assert.equal(result.ok, false);
          if (name.startsWith('web_')) assert.match(result.error, /重定向/);
        }
      });
    }
  }
} finally { globalThis.fetch = originalFetch; }
console.log('\nRedirect policy: ' + passed + ' checks passed');
