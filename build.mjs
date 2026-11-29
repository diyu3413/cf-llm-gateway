#!/usr/bin/env node
// 把 src/ 下的 ES 模块拼成一个 dist/_worker.js。
//
// 为什么不用 esbuild/rollup：Pages 的 Git 构建环境装依赖要时间，
// 而这个项目模块之间只有单向依赖、顶层标识符互不重名，
// 顺序拼接 + 去掉 import/export 关键字就够了，零依赖、构建 0.1 秒。

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

// 严格按依赖顺序排列，被依赖的在前。
const ORDER = [
  'src/lib/crypto.js',
  'src/lib/http.js',
  'src/lib/public-endpoints.js',
  'src/lib/gateway-traffic.js',
  'src/lib/presets.js',
  'src/lib/client-profiles.js',
  'src/lib/responses-bridge.js',
  'src/lib/responses-client.js',
  'src/lib/caps.js',
  'src/lib/context-window.js',
  'src/lib/gemini-tools.js',
  'src/lib/gemini-images.js',
  'src/lib/gemini.js',
  'src/lib/providers.js',
  'src/lib/context-registry.js',
  'src/lib/workers-ai.js',
  'src/lib/config.js',
  'src/lib/usage.js',
  'src/lib/disguise.js',
  'src/lib/auth.js',
  'src/lib/discovery.js',
  'src/lib/chain.js',
  'src/lib/vision.js',
  'src/lib/proxy.js',
  'src/lib/media-http.js',
  'src/lib/multipart.js',
  'src/lib/image-generation.js',
  'src/lib/image-edits.js',
  'src/lib/audio-transcription.js',
  'src/ui/tokens.js',
  'src/ui/css.js',
  'src/ui/app.js',
  'src/ui/html.js',
  'src/routes/openai.js',
  'src/routes/anthropic.js',
  'src/routes/admin.js',
  'src/index.js',
];

const IMPORT_RE = /^import\s[\s\S]*?from\s*['"][^'"]*['"];?[ \t]*\r?\n/gm;
const REEXPORT_RE = /^export\s*\{[^}]*\}\s*;?[ \t]*\r?\n/gm;

function transform(source, file) {
  let out = source.replace(IMPORT_RE, '').replace(REEXPORT_RE, '');
  out = out.replace(/^export\s+(default\s+)/gm, (m, d) => 'export ' + d); // default 保留
  out = out.replace(/^export\s+(?!default)(async\s+function|function|const|let|var|class)\b/gm, '$1');
  return '// ---------- ' + file + ' ----------\n' + out.trim() + '\n';
}

// 横幅不带生成时间：时间戳会让每次构建产物必然不同，CI 的「dist 与源码同步」
// 检查就永远过不去。构建必须确定性——源码不变，产物字节级一致。
const banner = `/**
 * LLM Gateway — OpenAI 兼容的多提供商聚合网关（Cloudflare Worker / Pages）
 * 由 build.mjs 从 src/ 自动生成，不要直接改这个文件。
 * 源码与说明：见仓库 README。MIT License.
 */

`;

const chunks = ORDER.map((f) => transform(readFileSync(join(here, f), 'utf8'), f));
const bundle = banner + chunks.join('\n');

// 先做健全性检查；失败时不覆盖上一份可用产物。
const problems = [];
if (/^import\s/m.test(bundle)) problems.push('产物里还有残留的 import 语句');
if ((bundle.match(/^export default/gm) || []).length !== 1) problems.push('必须且只能有一个 export default');
if (!/fetch\s*\(request, env, ctx\)/.test(bundle)) problems.push('没找到 fetch 入口');
if (problems.length) {
  console.error('构建失败：\n - ' + problems.join('\n - '));
  process.exit(1);
}

mkdirSync(join(here, 'dist'), { recursive: true });
writeFileSync(join(here, 'dist/_worker.js'), bundle);
console.log('dist/_worker.js  ' + (bundle.length / 1024).toFixed(1) + ' KB  ' + bundle.split('\n').length + ' 行');

// Deterministic ZIP, one entry; downloadable archive and source always update together.
const zipName = Buffer.from('_worker.js'), zipData = Buffer.from(bundle);
let zipCrc = 0xffffffff;
for (const byte of zipData) {
  zipCrc ^= byte;
  for (let bit = 0; bit < 8; bit++) zipCrc = (zipCrc >>> 1) ^ ((zipCrc & 1) ? 0xedb88320 : 0);
}
zipCrc = (zipCrc ^ 0xffffffff) >>> 0;
const zipCompressed = deflateRawSync(zipData, { level: 9 });
const zipLocal = Buffer.alloc(30), zipCentral = Buffer.alloc(46), zipEnd = Buffer.alloc(22);
zipLocal.writeUInt32LE(0x04034b50); zipLocal.writeUInt16LE(20, 4); zipLocal.writeUInt16LE(8, 8);
zipLocal.writeUInt16LE(33, 12);
zipLocal.writeUInt32LE(zipCrc, 14); zipLocal.writeUInt32LE(zipCompressed.length, 18); zipLocal.writeUInt32LE(zipData.length, 22); zipLocal.writeUInt16LE(zipName.length, 26);
zipCentral.writeUInt32LE(0x02014b50); zipCentral.writeUInt16LE(20, 4); zipCentral.writeUInt16LE(20, 6); zipCentral.writeUInt16LE(8, 10); zipCentral.writeUInt16LE(33, 14);
zipCentral.writeUInt32LE(zipCrc, 16); zipCentral.writeUInt32LE(zipCompressed.length, 20); zipCentral.writeUInt32LE(zipData.length, 24); zipCentral.writeUInt16LE(zipName.length, 28);
zipEnd.writeUInt32LE(0x06054b50); zipEnd.writeUInt16LE(1, 8); zipEnd.writeUInt16LE(1, 10);
zipEnd.writeUInt32LE(zipCentral.length + zipName.length, 12); zipEnd.writeUInt32LE(zipLocal.length + zipName.length + zipCompressed.length, 16);
writeFileSync(join(here, 'dist/_worker.zip'), Buffer.concat([zipLocal, zipName, zipCompressed, zipCentral, zipName, zipEnd]));
console.log('dist/_worker.zip  deterministic archive updated');
