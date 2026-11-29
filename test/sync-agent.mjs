import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncAgent } from '../scripts/sync-agent.mjs';

const root = mkdtempSync(join(tmpdir(), 'gateway-sync-test-'));
const source = join(root, 'agent');
const repo = join(root, 'gateway');
function put(path, text) { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); }
try {
  put(join(source, 'src/index.js'), 'export default {}');
  put(join(source, 'src/lib/fetchchat.js'), 'export function buildFetchChat() {}; export async function fetchAgentImage() {}');
  put(join(source, 'src/lib/features.js'), 'export async function agentFeatures() {}\nexport function supportsSessionModels() {}');
  put(join(source, 'src/lib/shared.js'), 'new shared');
  put(join(source, 'migrations/0001.sql'), 'source migration');
  put(join(repo, 'src/agent/lib/fetchchat.js'), 'export function buildFetchChat() { /* overlay */ }; export async function fetchAgentImage() {}');
  put(join(repo, 'src/agent/lib/features.js'), 'export async function agentFeatures() { /* overlay */ }\nexport function supportsSessionModels() { /* overlay */ }');
  put(join(repo, 'src/agent/lib/shared.js'), 'old shared');
  put(join(repo, 'src/agent/lib/stale.js'), 'stale');
  put(join(repo, 'migrations/0003_gateway_usage.sql'), 'gateway only');
  let result = syncAgent({ source, repo, check: true });
  assert.equal(result.ok, false);
  assert.ok(result.differences.some((d) => d.includes('stale.js')));
  assert.equal(readFileSync(join(repo, 'src/agent/lib/shared.js'), 'utf8'), 'old shared');
  assert.equal(existsSync(join(repo, 'src/agent/index.js')), false);
  result = syncAgent({ source, repo });
  assert.ok(result.updated > 0);
  assert.equal(existsSync(join(repo, 'src/agent/lib/stale.js')), true);
  syncAgent({ source, repo, prune: true });
  assert.equal(existsSync(join(repo, 'src/agent/lib/stale.js')), false);
  assert.equal(readFileSync(join(repo, 'src/agent/lib/fetchchat.js'), 'utf8'), 'export function buildFetchChat() { /* overlay */ }; export async function fetchAgentImage() {}');
  assert.equal(readFileSync(join(repo, 'migrations/0003_gateway_usage.sql'), 'utf8'), 'gateway only');
  assert.equal(syncAgent({ source, repo, check: true }).ok, true);
  assert.throws(() => syncAgent({ source: repo, repo }), /互不包含/);
  symlinkSync(join(source, 'src/index.js'), join(source, 'src/link.js'));
  assert.throws(() => syncAgent({ source, repo, check: true }), /符号链接/);
  console.log('✓ sync: read-only checks, drift, explicit prune, overlay/migration preservation, path safety');
} finally {
  rmSync(root, { recursive: true, force: true });
}
