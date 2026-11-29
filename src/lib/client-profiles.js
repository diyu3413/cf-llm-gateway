// 上游 HTTP 头层客户端档案；与首页 disguise 无关，不改变 TLS/JA3。
import { buildAuthHeaders } from './presets.js';

// 客户端稳定版核对于 2026-11-28：官方 GitHub Releases / npm latest。
// Codex: openai/codex rust-v0.172.0；Claude Code: @anthropic-ai/claude-code 2.1.332。
// Gemini CLI: google-gemini/gemini-cli v0.71.1 contentGenerator.ts / utils/surface.ts。
// Anthropic SDK / Node 头保留已验证的兼容档案，不等同于新版 Claude Code 的内置依赖。
export const CLIENT_PROFILE_VERSIONS = Object.freeze({
  claudeCode: '2.1.332',
  anthropicSdk: '0.129.0', // 保留已验证的 Stainless 档案，独立于 CLI 发布版本
  node: 'v22.0.0', // 固定本机 Node 大版本，不读取 Worker 的运行时信息
  codex: '0.172.0',
  opencode: '1.0', // 2026-11-06：用户提供的第三方桥接实测只认 opencode/1.0
  geminiCli: '0.71.1',
});
export const CLAUDE_CODE_BETA = 'claude-code-20250219,interleaved-thinking-2025-05-14';
export const GEMINI_CLI_UA_PREFIX = 'GeminiCLI/' + CLIENT_PROFILE_VERSIONS.geminiCli + '/';
// 官方 v0.71.1 的普通终端 surface 默认为 terminal；不用 Worker 的运行时平台。
const GEMINI_CLI_UA_SUFFIX = ' (linux; x64; terminal)';

export const CLIENT_PROFILES = Object.freeze({
  off: Object.freeze({}),
  'claude-code': Object.freeze({
    'User-Agent': 'claude-cli/' + CLIENT_PROFILE_VERSIONS.claudeCode + ' (external, cli)',
    'x-app': 'cli',
    'X-Stainless-Lang': 'js',
    'X-Stainless-Package-Version': CLIENT_PROFILE_VERSIONS.anthropicSdk,
    'X-Stainless-Runtime': 'node',
    'X-Stainless-Runtime-Version': CLIENT_PROFILE_VERSIONS.node,
    'X-Stainless-OS': 'Linux',
    'X-Stainless-Arch': 'x64',
    'X-Stainless-Timeout': '600', // SDK 默认 10 分钟，单位秒；不改变网关实际超时
    'X-Stainless-Retry-Count': '0',
  }),
  codex: Object.freeze({
    originator: 'codex_cli_rs',
    'User-Agent': 'codex_cli_rs/' + CLIENT_PROFILE_VERSIONS.codex + ' (Linux; x64)',
    version: CLIENT_PROFILE_VERSIONS.codex,
  }),
  opencode: Object.freeze({ 'User-Agent': 'opencode/' + CLIENT_PROFILE_VERSIONS.opencode }),
  'gemini-cli': Object.freeze({ 'User-Agent': GEMINI_CLI_UA_PREFIX + 'default' + GEMINI_CLI_UA_SUFFIX }),
});
const CLAUDE_CODE_ANTHROPIC_HEADERS = Object.freeze({
  'anthropic-version': '2023-06-01',
  'anthropic-beta': CLAUDE_CODE_BETA,
});

export function normalizeClientProfile(id) {
  return typeof id === 'string' && Object.prototype.hasOwnProperty.call(CLIENT_PROFILES, id) ? id : 'off';
}

// scene: models（无模型名）| chat；protocol 指上游协议，不是客户端入口或鉴权方式。
// 仅用于 OpenAI 兼容 HTTP 转发；原生 Gemini 和 Workers AI 不使用这些头。
export function getClientProfileHeaders(id, { scene = 'chat', protocol = 'openai', model = '' } = {}) {
  const profile = normalizeClientProfile(id);
  const headers = { ...CLIENT_PROFILES[profile] };
  if (profile === 'claude-code' && protocol === 'anthropic') Object.assign(headers, CLAUDE_CODE_ANTHROPIC_HEADERS);
  if (profile === 'gemini-cli' && scene === 'chat' && typeof model === 'string' && model) {
    // 模型名可能来自手填/导入；编码后不会把换行或非 ASCII 字符塞进 HTTP 头。
    headers['User-Agent'] = GEMINI_CLI_UA_PREFIX + encodeURIComponent(model) + GEMINI_CLI_UA_SUFFIX;
  }
  return headers;
}

export function buildUpstreamHeaders(provider, profile, options, defaults = {}) {
  // 关闭时直接复用原实现，包括原来的大小写、顺序与 extraHeaders 行为。
  if (normalizeClientProfile(profile) === 'off') return { ...defaults, ...buildAuthHeaders(provider) };
  const headers = new Headers(defaults);
  for (const [k, v] of Object.entries(buildAuthHeaders({ ...provider, extraHeaders: null }))) headers.set(k, v);
  for (const [k, v] of Object.entries(getClientProfileHeaders(profile, options))) headers.set(k, v);
  // 鉴权 < 指纹 < 用户头；Headers.set 保证大小写不同也是真覆盖，不是逗号拼接。
  if (provider.extraHeaders && typeof provider.extraHeaders === 'object') {
    for (const [k, v] of Object.entries(provider.extraHeaders)) {
      if (k && typeof v === 'string') headers.set(k, v);
    }
  }
  return Object.fromEntries(headers);
}
