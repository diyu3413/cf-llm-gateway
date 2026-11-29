#!/usr/bin/env node
// 同步独立 Agent 到内嵌镜像。默认源 ../cf-agent-web；也可传入本地路径，完全离线。
// --check 只检查差异（退出码 1），绝不写文件；--prune 才删除 src/agent 内的陈旧文件。
// fetchchat/features 为本仓库覆盖实现；迁移只更新源端同名文件，网关独有迁移永不删除。
// 用法：node scripts/sync-agent.mjs [源仓库路径] [--check] [--prune]

import { existsSync, lstatSync, readdirSync, readFileSync, mkdirSync, copyFileSync, unlinkSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const overlays = new Set(['lib/fetchchat.js', 'lib/features.js']);

function files(root) {
  const out = new Map();
  if (!existsSync(root)) return out;
  function walk(dir) {
    if (!lstatSync(dir).isDirectory()) throw new Error('不是普通目录：' + dir);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error('不允许同步符号链接：' + path);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) out.set(relative(root, path).split(sep).join('/'), path);
      else throw new Error('不允许同步特殊文件：' + path);
    }
  }
  walk(root);
  return out;
}

export function syncAgent({ source = resolve(repoRoot, '../cf-agent-web'), repo = repoRoot, check = false, prune = false } = {}) {
  source = resolve(source);
  repo = resolve(repo);
  // 禁止同步路径互相包含，以免递归复制或误删源文件。
  if (source === repo || source.startsWith(repo + sep) || repo.startsWith(source + sep)) {
    throw new Error('源仓库与目标仓库必须互不包含');
  }
  const src = join(source, 'src');
  const dest = join(repo, 'src/agent');
  const sourceFiles = files(src);
  const destFiles = files(dest);
  if (!sourceFiles.has('index.js')) throw new Error('找不到 agent 源码：' + src);
  for (const [overlay, signature] of [
    ['lib/fetchchat.js', /export\s+function\s+buildFetchChat\s*\(/],
    ['lib/fetchchat.js', /export\s+async\s+function\s+fetchAgentImage\s*\(/],
    ['lib/features.js', /export\s+async\s+function\s+agentFeatures\s*\(/],
    ['lib/features.js', /export\s+function\s+supportsSessionModels\s*\(/],
  ]) {
    if (!sourceFiles.has(overlay) || !destFiles.has(overlay) ||
        !signature.test(readFileSync(sourceFiles.get(overlay), 'utf8')) ||
        !signature.test(readFileSync(destFiles.get(overlay), 'utf8'))) {
      throw new Error('覆盖实现缺失或导出接口不匹配：' + overlay);
    }
  }
  // 先完整校验/计算，再进行任何写入。迁移目录在 src/agent 外，陈旧清理不触碰它。
  const sourceMigrations = files(join(source, 'migrations'));
  const destMigrations = files(join(repo, 'migrations'));
  const updates = [];
  function compare(from, to, root, prefix, skip = new Set()) {
    for (const [name, path] of from) {
      if (skip.has(name)) continue;
      const previous = to.get(name);
      if (!previous || !readFileSync(path).equals(readFileSync(previous))) {
        updates.push({ from: path, to: join(root, name), name: prefix + name, status: previous ? 'changed' : 'missing' });
      }
    }
  }
  compare(sourceFiles, destFiles, dest, 'src/agent/', overlays);
  compare(sourceMigrations, destMigrations, join(repo, 'migrations'), 'migrations/');
  const stale = [...destFiles.keys()].filter((name) => !overlays.has(name) && !sourceFiles.has(name)).sort();
  const differences = [...updates.map(({ name, status }) => status + ': ' + name), ...stale.map((name) => 'stale: src/agent/' + name)];
  if (!check) {
    for (const update of updates) {
      mkdirSync(dirname(update.to), { recursive: true });
      copyFileSync(update.from, update.to);
    }
    if (prune) for (const name of stale) unlinkSync(destFiles.get(name));
  }
  return { ok: differences.length === 0, differences, updated: check ? 0 : updates.length, removed: !check && prune ? stale.length : 0 };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    let source;
    let check = false;
    let prune = false;
    for (const arg of process.argv.slice(2)) {
      if (arg === '--check') check = true;
      else if (arg === '--prune') prune = true;
      else if (arg.startsWith('-') || source) throw new Error('用法：sync-agent.mjs [源仓库路径] [--check] [--prune]');
      else source = resolve(arg);
    }
    const result = syncAgent({ source, check, prune });
    for (const difference of result.differences) console.log(difference);
    if (check) {
      console.log(result.ok ? 'Agent 镜像与迁移已同步（覆盖实现保留）' : 'Agent 镜像存在差异；--check 未修改任何文件');
      process.exitCode = result.ok ? 0 : 1;
    } else {
      console.log(`同步完成：更新 ${result.updated}，删除 ${result.removed}；覆盖实现和网关独有迁移保留`);
      if (!prune && result.differences.some((line) => line.startsWith('stale:'))) console.log('陈旧文件保留；显式 --prune 才清理');
    }
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
