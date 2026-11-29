// 【覆盖实现】内嵌模型通道：直接调用网关的故障转移链（runChain），不走 HTTP、
// 不需要地址和密钥 —— 网关「提供商/模型链」页配置了什么，agent 就能用什么。
// 本文件只存在于合并部署（cf-llm-gateway 仓库）；独立部署的原始版本在
// cf-agent-web 仓库，同步脚本（scripts/sync-agent.mjs）刻意不覆盖这里。
// 两边签名一致：buildFetchChat(env, settings) => ({messages, tools, onDelta}) => 解析结果

import { loadConfig } from '../../lib/config.js';
import { providerOf } from '../../lib/chain.js';
import { normalizeModelContext } from '../../lib/context-window.js';
import { providerAvailabilityError } from '../../lib/providers.js';
import { runChain, chainFailureResponse, streamTailError, accountCall } from '../../lib/proxy.js';
import { meterBody, flushUsage } from '../../lib/usage.js';
import { consumeOpenAIStream } from './sse.js';
import { chatStream } from './llm.js';
import { agentImageEditForm, requestGatewayImage } from './image-client.js';
import { handleImageRequest } from '../../lib/image-generation.js';
import { readImageEditForm } from '../../lib/image-edits.js';
import { apiError, GatewayRequestBodyError } from '../../lib/http.js';

// 内嵌调用的用量都记在这把虚拟密钥上，「用量」页能看到 agent 消耗了多少
const AGENT_AUTH = { id: 'agent-internal', name: '内置 Agent' };

// 内嵌调用在 DO isolate：KV 模式仍须主动刷私有 delta（30 秒节流），
// D1 模式直接原子记账。此处显式等待记账完成，不依赖 Worker ctx 保活。
// 独立 /v1/* 的 Worker 流量由 recordUsage 的 waitUntil 与 maybeFlushUsage 处理。
function noteAgentUsage(env, config, model, body, usage, outChars, outCjk) {
  return Promise.resolve(accountCall({ env, config, auth: AGENT_AUTH, model, endpoint: 'chat', body, usage, outChars, outCjk }))
    .then(() => flushUsage(env, { intervalSeconds: 30, settings: config.settings }));
}

export function buildFetchChat(env, settings) {
  // 没绑 KV 就不可能是合并部署，退回独立部署的远端通道（理论上到不了这里）
  if (!env.KV) {
    return ({ messages, tools, onDelta, onReasoning, signal, budget }) =>
      chatStream({ baseUrl: settings.gatewayBaseUrl, apiKey: settings.gatewayKey, model: settings.model, messages, tools, onDelta, onReasoning, signal, budget });
  }
  const fetchChat = async ({ messages, tools, onDelta, onReasoning, signal, budget }) => {
    const config = await loadConfig(env);
    const body = { model: settings.model || 'auto', messages, stream: true, ...(tools && tools.length ? { tools } : {}) };
    const result = await runChain({ env, config, body, path: 'chat/completions', signal, budget, agentContext: true });
    if (!result.ok) {
      const failure = chainFailureResponse(result);
      const detail = await failure.json();
      const error = new Error((detail && detail.error && detail.error.message) || '网关调用失败');
      error.code = result.reason;
      error.retryable = result.reason === 'all_failed' && result.attempts.every((a) => a.status === 429 || a.status >= 500 || a.status === 0);
      throw error;
    }
    // 流尾错误收口、SSE 内错误识别（runChain 已做首块）、用量记账，全部与网关转发路径同一套
    let stream = streamTailError(result.body || result.res.body);
    let accounting;
    stream = meterBody(stream, {
      stream: true,
      onDone: ({ usage, outChars, outCjk }) => {
        accounting = noteAgentUsage(env, config, result.model, body, usage, outChars, outCjk);
      },
    });
    const parsed = await consumeOpenAIStream(stream, { onDelta, onReasoning, signal });
    // DO 通道没有 Worker ctx；在消费流之后显式等待记账，避免未保活的 Promise 被回收。
    if (accounting) await accounting;
    return parsed;
  };
  // Optional metadata is used by the shared session implementation. Per-candidate
  // checks below in runChain remain authoritative if routing/config changes.
  fetchChat.contextWindowPromise = loadConfig(env).then((config) => {
    const candidates = config.models.filter((item) => item.enabled !== false && (!item.kind || item.kind === 'chat') &&
      !providerAvailabilityError(providerOf(config, item), env));
    return candidates.length ? Math.max(...candidates.map((item) => normalizeModelContext(item).contextWindow)) : 0;
  }).catch(() => 0);
  return fetchChat;
}

// Same single-dispatch gateway path as the public Images API, without a loopback HTTP request.
export async function fetchAgentImage(env, settings, body, signal, source) {
  if (!env.KV) return requestGatewayImage(settings, body, signal, source);
  const config = await loadConfig(env);
  let input = { body };
  if (source) {
    const form = agentImageEditForm(body, source);
    try { input = await readImageEditForm(new Request('https://agent.internal/images/edits', { method: 'POST', body: form, signal }), 8 * 1024 * 1024); }
    catch (error) {
      if (error instanceof GatewayRequestBodyError) return apiError(error.status, error.message, 'invalid_request_error', error.code);
      throw error;
    }
  }
  const jobs = [];
  const response = await handleImageRequest({ ...input, path: source ? 'images/edits' : 'images/generations', config, env, signal,
    auth: AGENT_AUTH, requestId: crypto.randomUUID(), ctx: { waitUntil(promise) { jobs.push(promise); } } });
  if (jobs.length) await Promise.allSettled(jobs);
  if (jobs.length) await flushUsage(env, { intervalSeconds: 30, settings: config.settings }).catch(() => {});
  return response;
}
