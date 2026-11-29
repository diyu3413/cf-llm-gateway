// Local workerd coverage: actual fetch(), synthetic keys, loopback upstream only.
// Optional argument: absolute path to a standalone Agent src directory to verify too.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { resolve, join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const root = fileURLToPath(new URL('..', import.meta.url));
const requests = [];
const upstream = createServer((req, res) => {
  requests.push({ url: req.url, auth: req.headers.authorization });
  const url = new URL(req.url, 'http://localhost');
  const status = Number(url.searchParams.get('status')) || 200;
  if (status !== 200) {
    res.writeHead(status, { Location: '/must-not-follow?token=private-redirect-token' });
    res.end('private-redirect-body');
  } else if (url.pathname === '/search') {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ results: [{ title: 'Fixture', url: 'https://page.test/', content: 'summary' }] }));
  } else {
    res.setHeader('Content-Type', 'text/html');
    res.end('<p>Fixture page</p>');
  }
});
await new Promise((done, reject) => { upstream.once('error', reject); upstream.listen(0, '127.0.0.1', done); });
const origin = 'http://127.0.0.1:' + upstream.address().port;
let passed = 0;
const sources = [['gateway', join(root, 'src/agent')]];
if (process.argv[2]) sources.push(['standalone-agent', resolve(process.argv[2])]);
try {
  for (const [name, source] of sources) {
    // Explicit module paths load the real source without copying or rewriting it.
    const entry = join(source, 'webtools-runtime-entry.mjs');
    const modules = [{ type: 'ESModule', path: entry, contents: `
      import { execWebTool } from './lib/webtools.js';
      export default { async fetch(request, env) {
        const url = new URL(request.url), status = url.searchParams.get('status');
        const tool = url.searchParams.get('tool');
        const settings = { webSearchUrl: env.UPSTREAM + '/search?status=' + status, webSearchKey: 'mock-search-key' };
        const args = tool === 'web_search' ? { query: 'fixture' } : { url: env.UPSTREAM + '/page?status=' + status };
        return Response.json(await execWebTool(tool, args, settings));
      } };
    ` }, ...['webtools.js', 'textutil.js', 'http.js'].map(file => ({ type: 'ESModule', path: join(source, 'lib', file) }))];
    const mf = new Miniflare(convertV4MiniflareOptions({ name: 'webtools-runtime', modules, modulesRoot: source,
      compatibilityDate: '2026-07-01', bindings: { UPSTREAM: origin }, cf: false, telemetry: { enabled: false } }));
    try {
      for (const status of [200, 301, 302, 303, 307, 308]) {
        for (const tool of ['web_search', 'web_fetch']) {
          const before = requests.length;
          const result = await (await mf.dispatchFetch(`http://worker.test/?tool=${tool}&status=${status}`)).json();
          assert.equal(result.ok, status === 200, name + ' ' + tool + ' HTTP ' + status + ': ' + JSON.stringify(result));
          assert.equal(requests.length - before, 1, 'send only the user-confirmed request');
          assert.equal(requests.at(-1).auth, tool === 'web_search' ? 'Bearer mock-search-key' : undefined);
          if (status === 200) {
            if (tool === 'web_search') assert.equal(result.results[0].snippet, 'summary');
            else assert.equal(result.content, 'Fixture page');
          } else {
            assert.match(result.error, /重定向/);
            assert.doesNotMatch(JSON.stringify(result), /must-not-follow|private-redirect/);
          }
          passed++;
        }
      }
      console.log('  ✓ ' + name + ': successful search/fetch and five redirect statuses verified in workerd');
    } finally { await mf.dispose(); }
  }
  assert.ok(requests.every(req => !req.url.startsWith('/must-not-follow')));
  console.log('Workerd web tools: ' + passed + ' checks passed; no redirect target requested');
} finally { await new Promise(done => upstream.close(done)); }
