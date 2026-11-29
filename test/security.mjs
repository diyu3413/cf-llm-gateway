import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { gatewayServerError, apiError } from '../src/lib/http.js';
import { serveDisguise, neutralNotFound } from '../src/lib/disguise.js';
import { checkKeyRate, checkLoginRate, noteLoginFailure, clearLoginFailures } from '../src/lib/auth.js';

const oldLog = console.error;
const oldFetch = globalThis.fetch;
let logs = [];
console.error = (...args) => logs.push(args);
try {
  const secret = 'sk-super-secret https://internal.example/private Cookie=session-secret';
  let res = gatewayServerError(new TypeError(secret), {});
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.equal(body.error.request_id, res.headers.get('X-Request-ID'));
  assert.ok(!JSON.stringify(body).includes(secret));
  assert.ok(!JSON.stringify(logs).includes('super-secret'));
  assert.equal(logs[0][1].kind, 'TypeError');
  logs = [];
  res = gatewayServerError(new Error(secret), { SILENCE_ERRORS: '1' });
  assert.equal(logs.length, 0);
  assert.ok(!(await res.text()).includes('session-secret'));
  res = apiError(500, secret, 'server_error', null, { secret });
  assert.ok(!(await res.text()).includes('super-secret'));

  res = await worker.fetch(new Request('https://gateway.example/admin/api/state'), {
    admin_password: 'example-password', SILENCE_ERRORS: '1',
    KV: { async get() { throw new Error(secret); } },
  }, { waitUntil() {} });
  assert.ok(!res.headers.has('Access-Control-Allow-Origin'));
  assert.ok(!(await res.text()).includes('super-secret'));

  globalThis.fetch = async () => new Response('<html><head></head><body><script>fetch("/admin/api/export")</script><form action="/admin/api/export"></form></body></html>', {
    headers: { 'Content-Type': 'text/html', 'Set-Cookie': 'external=secret' },
  });
  res = await serveDisguise('https://target.example/', new Request('https://gateway.example/'));
  const csp = res.headers.get('Content-Security-Policy');
  assert.ok(csp.includes('sandbox') && !csp.includes('allow-scripts') && !csp.includes('allow-forms') && !csp.includes('allow-same-origin'));
  for (const directive of ["script-src 'none'", "form-action 'none'", "connect-src 'none'", "frame-src 'none'"]) assert.ok(csp.includes(directive));
  assert.ok(csp.includes('https://target.example') && !csp.includes('https://gateway.example'));
  assert.equal(res.headers.get('Set-Cookie'), null);
  assert.ok((await res.text()).includes('<base href="https://target.example/">'));
  globalThis.fetch = async () => new Response('<svg></svg>', { headers: { 'Content-Type': 'image/svg+xml' } });
  res = await serveDisguise('https://target.example/', new Request('https://gateway.example/'));
  assert.ok(res.headers.get('Content-Security-Policy').includes("script-src 'none'"));
  assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.ok(neutralNotFound().headers.get('Content-Security-Policy').includes('sandbox'));

  const id = 'security-' + crypto.randomUUID();
  assert.equal(checkKeyRate(id, 2).ok, true);
  assert.equal(checkKeyRate(id, 2).ok, true);
  assert.equal(checkKeyRate(id, 2).ok, false);
  assert.equal(checkKeyRate(id, 0).ok, true);
  const ip = 'security-ip-' + crypto.randomUUID();
  clearLoginFailures(ip);
  assert.equal(checkLoginRate(ip).ok, true);
  for (let i = 0; i < 8; i++) noteLoginFailure(ip);
  assert.equal(checkLoginRate(ip).ok, false);
  clearLoginFailures(ip);
  assert.equal(checkLoginRate(ip).ok, true);
  console.log('✓ security: error redaction, request IDs, admin CORS, static sandbox, login/key rate limits');
} finally {
  console.error = oldLog;
  globalThis.fetch = oldFetch;
}
