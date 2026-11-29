// 转发核心。

import { joinUrl } from './presets.js';
import { buildUpstreamHeaders } from './client-profiles.js';
import { buildCandidates, providerOf, markFailure, clearFailure, getCooldown } from './chain.js';
import { jsonResponse, publicErrorResponse, CORS_HEADERS, readBoundedResponse } from './http.js';
import { recordUsage, meterBody, estimateTokens, estimateFromCounts, usageFromJson } from './usage.js';
import { hasVisionCapability, extractVisionImages, delegateVision, VISION_LIMITS } from './vision.js';
import { modelCapabilityFlags, requestCapabilities } from './caps.js';
import { normalizeProviderProtocol, chatToResponses, bridgeResponsesResponse } from './responses-bridge.js';
import { normalizeProvider, isWorkersAI, isGeminiNative, hasAIBinding, providerAvailabilityError, workersAIModelError } from './providers.js';
import { invokeWorkersAI, classifyWorkersAIError } from './workers-ai.js';
import { geminiModelId, invokeGemini } from './gemini.js';
import { geminiHistoryRoute, geminiInvalidToolHistory, geminiToolRoute } from './gemini-tools.js';
import { fitAgentContext, normalizeModelContext } from './context-window.js';
import { responsesRequestToChat, bridgeChatResponseToResponses, guardResponsesStream, watchResponsesBody, normalizeNativeResponsesResponse } from './responses-client.js';

// 内存级统计，仅用于面板展示，不写 KV。
export const runtimeStats = {
  startedAt: Date.now(),
  requests: 0,
  success: 0,
  failed: 0,
  byModel: Object.create(null),
};

function note(modelId, ok) {
  const rec = (runtimeStats.byModel[modelId] = runtimeStats.byModel[modelId] || { ok: 0, fail: 0 });
  if (ok) rec.ok += 1;
  else rec.fail += 1;
}

const HOP_HEADERS = new Set([
  'content-length',
  'content-encoding',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'set-cookie',
]);

function passThroughHeaders(upstream) {
  const headers = new Headers();
  for (const [k, v] of upstream.headers.entries()) {
    if (!HOP_HEADERS.has(k.toLowerCase())) headers.set(k, v);
  }
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  return headers;
}

// 把 SSE 流里的 "model":"上游名" 换回客户端请求的名字。
// 按行切分处理，避免关键字被切在两个 chunk 中间；不做 JSON 解析，CPU 开销极低。
function rewriteStream(readable, from, to) {
  if (!from || !to || from === to) return readable;
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  const pairs = [
    ['"model":"' + from + '"', '"model":"' + to + '"'],
    ['"model": "' + from + '"', '"model": "' + to + '"'],
  ];
  let buf = '';
  const swap = (s) => {
    for (const [a, b] of pairs) if (s.includes(a)) s = s.split(a).join(b);
    return s;
  };
  return readable.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        buf += dec.decode(chunk, { stream: true });
        const idx = buf.lastIndexOf('\n');
        if (idx === -1) return;
        const out = swap(buf.slice(0, idx + 1));
        buf = buf.slice(idx + 1);
        controller.enqueue(enc.encode(out));
      },
      flush(controller) {
        const tail = buf + dec.decode();
        if (tail) controller.enqueue(enc.encode(swap(tail)));
      },
    })
  );
}

/**
 * 把一次调用记进用量统计。
 * 上游给了 usage 就用真值；没给就按字符数估算，并标记成 estimated。
 */
export function accountCall({ env, ctx, config, auth, model, endpoint, body, usage, outChars, outCjk, ok = true }) {
  if (!auth || !auth.id) return;
  if (config && config.settings && config.settings.trackUsage === false) return;
  const save = (entry) => recordUsage(entry, env, ctx, config && config.settings);

  if (!ok) {
    return save({ keyId: auth.id, name: auth.name, model: model && model.alias, endpoint, prompt: 0, completion: 0 });
  }
  if (usage) {
    return save({
      keyId: auth.id,
      name: auth.name,
      model: model && model.alias,
      endpoint,
      prompt: usage.prompt,
      completion: usage.completion,
    });
  }
  return save({
    keyId: auth.id,
    name: auth.name,
    model: model && model.alias,
    endpoint,
    prompt: estimateTokens(promptTextOf(body)),
    completion: estimateFromCounts(outChars, outCjk),
    estimated: true,
  });
}

function promptTextOf(body) {
  if (!body) return '';
  // A URL and its base64 payload are not text seen by a vision model. If no
  // upstream usage was reported, only estimate text, not image tokens.
  const omitImagePayload = (_, value) => value?.type === 'image_url' || value?.type === 'input_image' ? '[image]' : value;
  if (Array.isArray(body.messages)) return JSON.stringify(body.messages, omitImagePayload);
  if (typeof body.prompt === 'string') return body.prompt;
  if (body.input != null) return typeof body.input === 'string' ? body.input : JSON.stringify(body.input, omitImagePayload);
  return '';
}

// 新版 OpenAI SDK 会把 system 提示发成 role:"developer"。
// 除了 OpenAI 自己，几乎没有哪家兼容接口认这个角色 —— MiniMax 直接 400。
// 映射成 system 语义上不丢东西（developer 本来就是 system 的新叫法），
// 真想原样透传就在设置页关掉。
function mapDeveloperRole(messages) {
  if (!Array.isArray(messages)) return messages;
  let touched = false;
  const out = messages.map((m) => {
    if (m && m.role === 'developer') {
      touched = true;
      return { ...m, role: 'system' };
    }
    return m;
  });
  return touched ? out : messages;
}

function applyModelOverrides(body, model, settings) {
  const out = { ...body, model: model.model };
  if (settings && settings.mapDeveloperRole !== false && Array.isArray(out.messages)) {
    out.messages = mapDeveloperRole(out.messages);
  }
  if (Array.isArray(model.dropParams)) {
    for (const p of model.dropParams) delete out[p];
  }
  if (model.paramOverrides && typeof model.paramOverrides === 'object') {
    Object.assign(out, model.paramOverrides);
  }
  return out;
}

/**
 * 有些上游会返回 HTTP 200，但真正的错误藏在 SSE 流的第一个事件里。
 * 只看状态码会误判成功，客户端收到一坨错误还以为是模型的锅。
 * 这里把第一块读出来看一眼，再原样接回流里 —— 不丢数据、不加延迟。
 */
function gatewaySseRecords(text) {
  return text.split(/\r?\n\r?\n/).slice(0, -1).map((record) => record.split(/\r?\n/)
    .filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n')).filter(Boolean);
}
function gatewayFirstEventReady(head) {
  if (head.trim().startsWith('{')) { try { JSON.parse(head); return true; } catch { return false; } }
  return gatewaySseRecords(head).some((payload) => {
    if (payload === '[DONE]') return true;
    try {
      const value = JSON.parse(payload), choice = value.choices?.[0], delta = choice?.delta;
      if (['response.created', 'response.in_progress'].includes(value.type)) return false;
      if (value.type?.startsWith('response.') || value.type === 'error') return true;
      if (value.error || choice?.finish_reason) return true;
      if (delta && !delta.content && !delta.reasoning_content && !delta.reasoning && !delta.tool_calls?.length && !delta.refusal) return false;
      return Boolean(choice || value.response);
    } catch { return true; }
  });
}

async function peekStream(res, waitMs) {
  const reader = res.body.getReader(), decoder = new TextDecoder();
  const chunks = [];
  let head = '', pending = null, ended = false, bytes = 0, timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), waitMs); });
  try {
    for (;;) {
      pending = reader.read();
      const result = await Promise.race([pending, timeout]);
      if (result === null) break;
      pending = null;
      if (result.done) { ended = true; break; }
      chunks.push(result.value);
      head += decoder.decode(result.value.subarray(0, Math.max(0, 65536 - bytes)), { stream: true });
      bytes += result.value.byteLength;
      if (gatewayFirstEventReady(head) || bytes >= 65536) break;
    }
  } catch (error) { reader.cancel().catch(() => {}); reader.releaseLock(); throw error; }
  finally { clearTimeout(timer); }
  return {
    head,
    body: new ReadableStream({
      async pull(controller) {
        if (chunks.length) { controller.enqueue(chunks.shift()); return; }
        if (ended) { reader.releaseLock(); controller.close(); return; }
        let result;
        try { result = await (pending || reader.read()); }
        catch (err) { reader.releaseLock(); throw err; }
        pending = null;
        if (result.done) { ended = true; reader.releaseLock(); controller.close(); }
        else controller.enqueue(result.value);
      },
      cancel(reason) { const stopped = reader.cancel(reason); reader.releaseLock(); return stopped; },
    }),
  };
}

// 上游流的「中途错误」：200 已过、首块也正常，但流到一半吐了个 {"error":...} 就断。
// peekStream 只看得住首块，这里负责收尾：检测到中途错误就在流尾追加一个合成错误
// 事件。内容原样透传、一个字节不改；标准 OpenAI SDK 解析不到 choices 会跳过这行，
// 而 agent 这类自动重试方则能据 type 判定这轮回答作废、整轮重试。
// 导出给内嵌 Agent 复用：合并部署里 agent 直调 runChain 时，流尾错误收口逻辑保持一致
export function streamTailError(readable) {
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  let buf = '';
  let sawError = '';
  let sawDone = false;

  function scanLine(line) {
    const t = line.trim();
    if (!t.startsWith('data:')) return;
    const payload = t.slice(5).trim();
    if (!payload) return;
    if (payload === '[DONE]') { sawDone = true; return; }
    if (payload.indexOf('"error"') < 0) return;
    try {
      const json = JSON.parse(payload);
      const e = json && json.error;
      if (!e) return;
      const msg = String((e && (e.message || e.msg)) || (typeof e === 'string' ? e : '')).slice(0, 300);
      if (msg) sawError = msg;
    } catch {
      /* 不完整的块，跳过 */
    }
  }

  return readable.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        controller.enqueue(chunk);
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          scanLine(buf.slice(0, i));
          buf = buf.slice(i + 1);
        }
        // 上游一直不发换行时别让缓冲无限涨
        if (buf.length > 262144) {
          scanLine(buf);
          buf = '';
        }
      },
      flush(controller) {
        buf += dec.decode();
        if (buf) scanLine(buf);
        if (sawError && !sawDone) {
          controller.enqueue(
            enc.encode(
              'data: ' +
                JSON.stringify({
                  error: { message: '上游流中途出错：' + sawError, type: 'gateway_mid_stream_error', param: null, code: 'mid_stream_error' },
                }) +
                '\n\n'
            )
          );
        }
      },
    })
  );
}

/** 首块里能看出是错误就返回错误文案，否则返回空串。 */
function streamErrorIn(head) {
  const s = String(head || '').trim();
  if (!s) return '';
  const pick = (o) => {
    if (!o || typeof o !== 'object') return '';
    const e = o.error || o.response?.error || (o.type === 'error' && typeof o.message === 'string' ? o : null) ||
      (o.type === 'response.failed' ? { message: 'Responses 上游请求失败。' } : null);
    if (!e) return '';
    return String((e && (e.message || e.msg)) || e).slice(0, 300);
  };
  // 有的上游干脆不发 SSE，直接吐一个 JSON 错误体
  if (s.startsWith('{')) {
    try { const hit = pick(JSON.parse(s)); if (hit) return hit; } catch { /* 不是完整 JSON，继续按 SSE 扫 */ }
  }
  for (const payload of gatewaySseRecords(String(head))) {
    try { const hit = pick(JSON.parse(payload)); if (hit) return hit; } catch { /* handled below for legacy line events */ }
  }
  for (const line of s.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('data:')) continue;
    const payload = t.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try { const hit = pick(JSON.parse(payload)); if (hit) return hit; } catch { /* 不完整的块，跳过 */ }
  }
  return '';
}

const STREAM_USAGE_UNSUPPORTED = new Map();

function streamUsageCacheKey(provider) {
  return String(provider.id || '') + '|' + String(provider.baseUrl || '');
}

function addStreamUsage(outgoing, provider, path, bridge, model) {
  if (bridge || path !== 'chat/completions' || !outgoing.stream || provider.streamUsage === false ||
      Object.hasOwn(outgoing, 'stream_options') || (model.dropParams || []).includes('stream_options')) return false;
  const key = streamUsageCacheKey(provider);
  const until = STREAM_USAGE_UNSUPPORTED.get(key) || 0;
  if (until > Date.now()) return false;
  STREAM_USAGE_UNSUPPORTED.delete(key);
  outgoing.stream_options = { include_usage: true };
  return true;
}

async function rejectedStreamUsage(res) {
  if (res.status !== 400 || !res.body) return { rejected: false, res };
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  let done = false;
  // 只缓存有限的错误体；不 clone，避免另一分支无人消费时无限缓冲。
  while (size <= 8192) {
    const part = await reader.read();
    if (part.done) { done = true; break; }
    chunks.push(part.value);
    size += part.value.byteLength;
  }
  const dec = new TextDecoder();
  let text = '';
  for (const chunk of chunks) text += dec.decode(chunk, { stream: true });
  text += dec.decode();
  const rejected = done && /stream_options|include_usage/i.test(text) &&
    /unsupported|not supported|unknown|unrecognized|unexpected|not allowed|不支持|未知/i.test(text);
  if (rejected) {
    await reader.cancel().catch(() => {});
    return { rejected: true, res };
  }
  let at = 0;
  const body = new ReadableStream({
    async pull(controller) {
      if (at < chunks.length) { controller.enqueue(chunks[at++]); return; }
      if (done) { controller.close(); return; }
      const part = await reader.read();
      if (part.done) controller.close();
      else controller.enqueue(part.value);
    },
    cancel(reason) { return reader.cancel(reason); },
  });
  return { rejected: false, res: new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers }) };
}

async function forwardOnce({ env, provider, model, path, body, headerTimeoutMs, settings, signal, budget, traffic, pinnedVision = false, preserveVisionMessages = false, agentContext = false, toolScope, geminiPinned = false, geminiImageRequest = false, geminiToolUnsupported = false }) {
  if (isGeminiNative(provider) && geminiToolUnsupported) return { error: 'Gemini 原生只支持普通函数工具，不支持托管工具、strict 或禁用并行调用。', code: 'gemini_request_unsupported', status: 400, requestRejected: true };
  if (path === 'responses' && (isWorkersAI(provider) || normalizeProviderProtocol(provider.protocol) !== 'responses')) {
    let chatBody;
    const warnings = new Set();
    try { chatBody = responsesRequestToChat(body, { workersAI: isWorkersAI(provider), gemini: isGeminiNative(provider), warnings }); }
    catch (error) { return { error: error.message, code: error.code || 'unsupported_responses_request', status: 400,
      requestRejected: error.code === 'gemini_request_unsupported' }; }
    const forwarded = await forwardOnce({ env, provider, model, path: 'chat/completions', body: chatBody,
      headerTimeoutMs, settings, signal, budget, traffic, toolScope, geminiPinned, geminiImageRequest });
    if (forwarded.res) {
      const raw = forwarded.res;
      const watched = body.stream ? watchResponsesBody(raw, signal, settings?.responsesStreamIdleMs, forwarded.release) : raw;
      try { forwarded.res = await bridgeChatResponseToResponses(watched, body, model.model); }
      finally { if (watched === raw) forwarded.release?.(); }
      if (isGeminiNative(provider) && warnings.delete('reasoning-summary-best-effort')) warnings.add('gemini-reasoning-summary-unavailable');
      forwarded.responsesWarnings = [...warnings];
    }
    return forwarded;
  }
  if (agentContext) {
    const outgoing = applyModelOverrides(body, model, settings);
    if (isGeminiNative(provider) && (geminiPinned || geminiImageRequest)) outgoing.messages = body.messages;
    if (isGeminiNative(provider) && Array.isArray(outgoing.messages)) {
      // The Agent stores UI reasoning alongside assistant content; it is not
      // an API part and must not be sent back as plain text.
      outgoing.messages = outgoing.messages.map(message => {
        if (message?.role !== 'assistant' || !Object.hasOwn(message, 'reasoning')) return message;
        const { reasoning, ...chatMessage } = message;
        return chatMessage;
      });
    }
    const fitted = fitAgentContext(outgoing, normalizeModelContext(model).contextWindow);
    if (!fitted) return { error: '当前用户回合、系统提示、工具或输出预留超过该候选模型的上下文预算，请缩短输入或选择更大窗口。', code: 'context_window_exceeded', status: 400 };
    // Reuse the native/HTTP path without reapplying overrides that could restore
    // the removed history. The source request and persisted history are untouched.
    return forwardOnce({ env, provider, model: { ...model, dropParams: [], paramOverrides: {} }, path,
      body: fitted, headerTimeoutMs, settings, signal, budget, traffic, pinnedVision, preserveVisionMessages, toolScope, geminiPinned, geminiImageRequest });
  }
  if (isWorkersAI(provider)) {
    const outgoing = applyModelOverrides(body, model, settings);
    return invokeWorkersAI({ env, model, path, body: outgoing, signal, budget, traffic, headerTimeoutMs,
      inferenceTimeoutMs: settings?.nativeTimeoutMs || 60000, streamIdleTimeoutMs: settings?.nativeStreamIdleMs || 60000,
      rejectIfBusy: settings?.nativeRejectIfBusy !== false });
  }
  if (isGeminiNative(provider)) {
    const outgoing = pinnedVision ? { ...body, model: model.model } : applyModelOverrides(body, model, settings);
    if (preserveVisionMessages || geminiPinned || geminiImageRequest) outgoing.messages = body.messages;
    return invokeGemini({ provider, model, path, body: outgoing, signal, budget, traffic, headerTimeoutMs, toolScope });
  }
  const bridge = !isWorkersAI(provider) && path === 'chat/completions' && normalizeProviderProtocol(provider.protocol) === 'responses';
  const url = bridge || !isWorkersAI(provider) ? joinUrl(provider.baseUrl, bridge ? 'responses' : path) : '';
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal) {
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  }
  const release = () => { if (signal) signal.removeEventListener('abort', abort); };
  let settled = false;
  const timer = setTimeout(() => {
    if (!settled) controller.abort();
  }, headerTimeoutMs);

  try {
    const outgoing = pinnedVision ? { ...body, model: model.model } : applyModelOverrides(body, model, settings);
    if (preserveVisionMessages) {
      outgoing.messages = settings && settings.mapDeveloperRole !== false ? mapDeveloperRole(body.messages) : body.messages;
    }
    const injectedUsage = addStreamUsage(outgoing, provider, path, bridge, model);
    const send = () => {
      const init = {
        method: 'POST',
        headers: buildUpstreamHeaders(provider, settings && settings.upstreamClientProfile,
          { scene: 'chat', protocol: 'openai', model: outgoing.model }, {
            'Content-Type': 'application/json',
            Accept: body.stream ? 'text/event-stream' : 'application/json',
          }),
        // 辅助视觉请求固定使用独立 body，模型覆盖不能删除图片或改成流式/工具调用。
        body: JSON.stringify(bridge ? chatToResponses(outgoing) : outgoing),
        signal: controller.signal,
      };
      budget?.consume();
      traffic?.record('http');
      return fetch(url, init);
    };
    let res = await send();
    if (injectedUsage && res.status === 400) {
      const checked = await rejectedStreamUsage(res);
      res = checked.res;
      if (checked.rejected) {
        // 仅重试我们自动添加且被明确拒绝的参数；不重试生成中断或客户端原参数。
        if (STREAM_USAGE_UNSUPPORTED.size >= 200) STREAM_USAGE_UNSUPPORTED.delete(STREAM_USAGE_UNSUPPORTED.keys().next().value);
        STREAM_USAGE_UNSUPPORTED.set(streamUsageCacheKey(provider), Date.now() + 60 * 60 * 1000);
        delete outgoing.stream_options;
        res = await send();
      }
    }
    // 收到响应头就解除超时，否则流式回答会被中途掐断。
    settled = true;
    clearTimeout(timer);
    if (path === 'responses') {
      const raw = res;
      const watched = body.stream ? watchResponsesBody(raw, signal, settings?.responsesStreamIdleMs, release) : raw;
      try { res = await normalizeNativeResponsesResponse(watched, outgoing); }
      finally { if (watched === raw) release(); }
    }
    return { res: bridge ? bridgeResponsesResponse(res, { stream: Boolean(outgoing.stream), model: outgoing.model,
      maxResponseBytes: pinnedVision ? VISION_LIMITS.responseBytes : Infinity }) : res, release };
  } catch (err) {
    settled = true;
    clearTimeout(timer);
    release();
    const aborted = err && (err.name === 'AbortError' || err.name === 'TimeoutError');
    return {
      error: aborted ? '等待响应头超时（' + headerTimeoutMs + 'ms）' : String((err && err.message) || err),
      code: (err && err.code) || (aborted ? 'aborted' : 'upstream_network_error'),
    };
  }
}

/**
 * 按链路顺序尝试，命中即返回上游的原始 Response，绝不回头再试。
 * OpenAI 路由和 Anthropic 桥接层共用这一段。
 */
export async function runChain({ env, ctx, config, body, path, embedding = false, allowVisionDelegation = false, auth = null, signal, budget, traffic, agentContext = false, geminiToolUnsupported = false }) {
  const required = requestCapabilities(path, body);
  const { list: candidates, matched, unknownModel, incompatibleModel, selectionError, attemptLimit = Infinity } =
    buildCandidates(config, body.model, { embedding, inspectCapabilities: required.length > 0 || config.providers.some(isGeminiNative) });
  const settings = config.settings;
  runtimeStats.requests += 1;

  const toolRoute = geminiHistoryRoute(body, path);
  const geminiPinned = toolRoute !== null;
  const toolScope = agentContext ? 'agent:embedded' : auth?.id ? 'key:' + auth.id : null;
  let list = candidates;
  if (geminiPinned) {
    // Only an authenticated capsule can be replayed (in invokeGemini), but the
    // routing hint already rules out all other models and visual preprocessing.
    list = [];
    if (toolRoute) {
      for (const model of candidates) {
        const provider = providerOf(config, model);
        if (!isGeminiNative(provider) || providerAvailabilityError(provider, env)) continue;
        const upstream = geminiModelId(model.model);
        if (!upstream || toolRoute !== await geminiToolRoute(provider, model, upstream)) continue;
        list.push(model);
        break;
      }
    }
    if (!list.length) {
      runtimeStats.failed += 1;
      return { ok: false, reason: 'gemini_tool_history_invalid', attempts: [] };
    }
  }
  if (!list.length) {
    runtimeStats.failed += 1;
    return { ok: false, reason: selectionError || (incompatibleModel ? 'incompatible_model' : 'no_models'), attempts: [] };
  }

  const attempts = [];
  const visionAttempts = [];
  const imageRequest = required.includes('vision');
  const visionModelId = settings.visionModelId;
  const delegationEnabled = !geminiPinned && allowVisionDelegation && !embedding && path === 'chat/completions' && visionModelId !== '' && visionModelId !== undefined;
  let extraction;
  let derivedBody;
  let preprocessingError = '';
  let nativeQuotaExhausted = false;
  let attemptSlots = 0;

  for (const model of list) {
    if (attemptSlots >= attemptLimit) break;
    if (signal && signal.aborted) return { ok: false, reason: 'aborted', attempts };
    if (budget && budget.remaining <= 0) return { ok: false, reason: 'subrequest_budget_exhausted', attempts };
    const provider = providerOf(config, model);
    const nativeGemini = isGeminiNative(provider);
    if (!nativeGemini && delegationEnabled && imageRequest) extraction ||= extractVisionImages(body);
    const delegatedImages = !nativeGemini && extraction?.images.length;
    const missing = required.filter((key) => model.capabilityPolicy?.[key] === 'unsupported' &&
      // The existing image-to-text path keeps raw images away from this main model.
      !(key === 'vision' && delegatedImages && !isWorkersAI(provider)));
    if (missing.length) {
      traffic?.record('skipped');
      attempts.push({ model: model.alias, provider: provider?.name, status: 0, code: 'capability_unsupported', capabilities: missing });
      continue; // Do not consume a model slot, mark a failure, or start visual preprocessing.
    }
    attemptSlots++;
    if (isWorkersAI(provider) && nativeQuotaExhausted) {
      traffic?.record('skipped');
      attempts.push({ model: model.alias, provider: provider.name, status: 429, code: 'workers_ai_quota_exhausted', error: '同一 AI 绑定本轮额度已耗尽，已跳过。' });
      continue;
    }
    const unavailable = embedding && model.enabled === false ? 'embedding 模型已停用。' : providerAvailabilityError(provider, env);
    const unsupported = workersAIModelError({ ...model, provider }, path === 'responses' ? 'chat/completions' : path, body);
    if (!provider || provider.enabled === false || unavailable || unsupported) {
      traffic?.record('skipped');
      const code = embedding ? (unavailable ? 'embedding_model_unavailable' : 'embedding_request_unsupported') : '';
      attempts.push({ model: model.alias, provider: provider && provider.name, status: 0,
        ...(code ? { code } : {}), error: unsupported || unavailable || '提供商缺失或已停用' });
      continue;
    }

    const cd = getCooldown(model.id);
    const started = Date.now();
    let candidateBody = body;
    if (delegatedImages && model.kind && model.kind !== 'chat') {
      traffic?.record('skipped');
      attempts.push({ model: model.alias, provider: provider.name, status: 0,
        phase: 'vision_preprocessing', error: '图片理解需要聊天模型（不是图像生成或嵌入模型）', ms: Date.now() - started });
      continue;
    }
    // Gemini decides inline image support in its native adapter. A missing
    // catalog label must not send its images to an unrelated OCR provider.
    if (delegatedImages && !hasVisionCapability(model)) {
      if (!derivedBody && !preprocessingError) {
        try {
          derivedBody = await delegateVision({ config, body, extraction, forward: (options) => forwardOnce({ ...options, traffic }),
            account: (call) => accountCall({ ...call, env, ctx, config, auth }), attempts: visionAttempts });
        } catch (err) { preprocessingError = String(err.message || '视觉预处理失败'); }
      }
      if (preprocessingError) {
        // 这是输入预处理失败，不代表主模型故障，不使它进入提供商冷却。
        note(model.id, false);
        traffic?.record('skipped');
        attempts.push({ model: model.alias, provider: provider.name, status: 0,
          phase: 'vision_preprocessing', error: preprocessingError, ms: Date.now() - started });
        continue;
      }
      candidateBody = derivedBody;
    }
    const beforeDispatch = traffic && traffic.counts.http + traffic.counts.ai;
    const { res, error, code, status: nativeStatus, cloudflareCode, scope, responsesWarnings, requestRejected } = await forwardOnce({
      env,
      provider,
      model,
      path,
      body: candidateBody,
      preserveVisionMessages: candidateBody !== body,
      headerTimeoutMs: Math.max(3000, Number(settings.headerTimeoutMs) || 25000),
      settings,
      signal,
      budget,
      traffic,
      agentContext,
      toolScope,
      geminiPinned,
      geminiImageRequest: imageRequest,
      geminiToolUnsupported,
    });

    if (error) {
      if (code === 'subrequest_budget_exhausted' || (signal && signal.aborted)) {
        return { ok: false, reason: code === 'subrequest_budget_exhausted' ? code : 'aborted', attempts };
      }
      if (traffic && beforeDispatch === traffic.counts.http + traffic.counts.ai) traffic.record('skipped');
      if (requestRejected) {
        if (isGeminiNative(provider)) attemptSlots--;
        attempts.push({ model: model.alias, provider: provider.name, status: 400, code: embedding ? 'embedding_request_unsupported' : code, error });
        continue; // Rejected locally; don't cool an otherwise healthy model.
      }
      const safeError = imageRequest ? '图片请求网络失败或响应头超时' : error;
      if (code === 'context_window_exceeded' || code === 'unsupported_responses_request') {
        if (isGeminiNative(provider) && code === 'unsupported_responses_request') attemptSlots--;
        attempts.push({ model: model.alias, provider: provider.name, status: 400, code, error });
        continue; // Local size rejection is not an upstream health failure.
      }
      if (isWorkersAI(provider) && scope === 'binding') nativeQuotaExhausted = true;
      markFailure(model.id, code === 'workers_ai_busy' ? Math.min(30, settings.cooldownSeconds) : settings.cooldownSeconds, nativeStatus || 0, safeError);
      note(model.id, false);
      attempts.push({ model: model.alias, provider: provider.name, status: nativeStatus || 0, ...(code ? { code } : {}),
        ...(cloudflareCode ? { cloudflareCode } : {}), error: safeError, ms: Date.now() - started });
      continue;
    }

    if (!res.ok) {
      let detail = '';
      if (imageRequest) {
        // 图片/OCR 可能被上游错误体回显；不要写入冷却、统计或返回诊断。
        res.body?.cancel().catch(() => {});
        detail = '上游 HTTP ' + res.status + '（图片请求错误体已省略）';
      } else {
        try {
          detail = await readBoundedResponse(res, { limitBytes: 1600, timeoutMs: 5000, truncate: true });
          detail = detail.slice(0, 400);
        } catch { detail = ''; }
      }
      markFailure(model.id, settings.cooldownSeconds, res.status, detail);
      note(model.id, false);
      attempts.push({
        model: model.alias,
        provider: provider.name,
        status: res.status,
        error: detail || res.statusText,
        ms: Date.now() - started,
      });
      continue;
    }

    // 状态码是 200，但流式响应里可能藏着错误。看一眼首块再决定。
    if (body.stream && res.body && settings.peekStreamErrors !== false) {
      const budget = Math.max(1500, Math.min(Number(settings.headerTimeoutMs) || 25000, 20000));
      let peeked;
      try { peeked = await peekStream(res, budget); }
      catch {
        if (signal?.aborted) return { ok: false, reason: 'aborted', attempts };
        markFailure(model.id, settings.cooldownSeconds, 0, '读取上游首事件失败。');
        attempts.push({ model: model.alias, provider: provider.name, status: 0, error: '读取上游首事件失败。' });
        continue;
      }
      if (signal?.aborted) { peeked.body.cancel().catch(() => {}); return { ok: false, reason: 'aborted', attempts }; }
      const streamErr = streamErrorIn(peeked.head);
      if (streamErr) {
        const nativeCode = isWorkersAI(provider) ? peeked.head.match(/"code"\s*:\s*"(workers_ai_[a-z_]+)"/)?.[1] : '';
        const cloudflareCode = nativeCode ? Number(peeked.head.match(/"cloudflare_code"\s*:\s*(\d{4})/)?.[1]) : 0;
        const nativeFailure = nativeCode ? classifyWorkersAIError({ code: cloudflareCode }) : null;
        if (nativeCode === 'workers_ai_quota_exhausted') nativeQuotaExhausted = true;
        const safeStreamError = imageRequest ? '图片请求流内错误（详情已省略）' : streamErr;
        peeked.body.cancel().catch(() => {});
        markFailure(model.id, nativeCode === 'workers_ai_busy' ? Math.min(30, settings.cooldownSeconds) : settings.cooldownSeconds, nativeFailure?.status || res.status, safeStreamError);
        note(model.id, false);
        attempts.push({
          model: model.alias, provider: provider.name, status: nativeFailure?.status || res.status,
          ...(nativeCode ? { code: nativeCode } : {}), ...(cloudflareCode ? { cloudflareCode } : {}),
          error: '流内错误：' + safeStreamError, ms: Date.now() - started,
        });
        continue;
      }
      clearFailure(model.id);
      note(model.id, true);
      runtimeStats.success += 1;
      return {
        ok: true, res, responsesWarnings, body: peeked.body, model, provider, attempts, visionAttempts, matched, recovered: Boolean(cd),
      };
    }

    // ---- 命中，收工 ----
    clearFailure(model.id);
    note(model.id, true);
    runtimeStats.success += 1;
    return { ok: true, res, responsesWarnings, body: res.body, model, provider, attempts, visionAttempts, matched, recovered: Boolean(cd) };
  }

  // 全链路阵亡。
  runtimeStats.failed += 1;
  if (embedding) return { ok: false, reason: 'embedding_failed', attempts };
  if (attempts.length && attempts.every((attempt) => attempt.code === 'capability_unsupported')) return { ok: false, reason: 'capability_unsupported', attempts };
  if (attempts.length && attempts.every((attempt) => attempt.code === 'unsupported_responses_request')) return { ok: false, reason: 'unsupported_responses_request', attempts, visionAttempts };
  if (attempts.length && attempts.every((attempt) => attempt.code === 'context_window_exceeded')) return { ok: false, reason: 'context_window_exceeded', attempts, visionAttempts };
  if (attempts.length && attempts.every((attempt) => attempt.code === 'gemini_tool_history_invalid')) return { ok: false, reason: 'gemini_tool_history_invalid', attempts };
  if (attempts.length && attempts.every((attempt) => attempt.code === 'gemini_request_unsupported')) return { ok: false, reason: 'gemini_request_unsupported', attempts };
  return { ok: false, reason: 'all_failed', attempts, visionAttempts, unknownModel, asked: body.model };
}

export function chainFailureResponse(result, protocol = 'openai') {
  const chainError = (status, message, type, code, details) => publicErrorResponse(protocol, status, message, type, code, { details });
  if (result.reason === 'capability_unsupported') {
    return chainError(400, '候选模型不支持本次请求所需的能力。请选用支持该能力的模型。', 'invalid_request_error', result.reason,
      result.attempts.map(({ model, capabilities }) => ({ model, capabilities })));
  }
  if (result.reason === 'invalid_embedding_model') return chainError(400, 'embeddings 的 model 必须是字符串。', 'invalid_request_error', result.reason);
  if (result.reason === 'ambiguous_embedding_model') return chainError(400, '该名称匹配多个模型，请使用唯一的 embedding 模型别名。', 'invalid_request_error', result.reason);
  if (result.reason === 'embedding_model_not_found') return chainError(404, '没有找到指定的 embedding 模型。请检查模型别名。', 'invalid_request_error', result.reason);
  if (result.reason === 'embedding_failed') {
    const [attempt] = result.attempts;
    const unavailable = attempt.code === 'embedding_model_unavailable';
    const unsupported = attempt.code === 'embedding_request_unsupported';
    const details = [{ model: attempt.model, provider: attempt.provider, status: attempt.status,
      ...(attempt.code ? { code: attempt.code } : {}), ...(attempt.cloudflareCode ? { cloudflareCode: attempt.cloudflareCode } : {}) }];
    const response = unavailable
      ? chainError(503, '选定的 embedding 模型或提供商当前不可用；网关不会更换模型。', 'server_error', attempt.code, details)
      : unsupported
        ? chainError(400, attempt.error + ' 网关不会更换 embedding 模型。', 'invalid_request_error', attempt.code, details)
        : chainError(502, '选定的 embedding 模型调用失败；网关不会切换向量空间。', 'server_error', 'embedding_upstream_failed', details);
    response.headers.set('X-Gateway-Attempts', String(result.attempts.length));
    response.headers.set('X-Gateway-Vision-Attempts', '0');
    return response;
  }
  if (result.reason === 'unsupported_responses_request') return chainError(400, result.attempts[0]?.error || '此请求需要原生 Responses 上游。', 'invalid_request_error', 'unsupported_responses_request');
  if (result.reason === 'gemini_tool_history_invalid') return chainError(400, geminiInvalidToolHistory().message, 'invalid_request_error', result.reason);
  if (result.reason === 'gemini_request_unsupported') return chainError(400, result.attempts[0].error, 'invalid_request_error', result.reason);
  if (result.reason === 'context_window_exceeded') return chainError(400, '当前回合超过候选模型的上下文预算，请缩短输入或选择更大窗口。', 'invalid_request_error', 'context_window_exceeded');
  if (result.reason === 'incompatible_model') return chainError(400, '指定模型的任务类型与此接口不兼容。', 'invalid_request_error', 'incompatible_model');
  if (result.reason === 'subrequest_budget_exhausted' || result.reason === 'aborted') {
    return chainError(429, result.reason === 'aborted' ? '请求已取消。' : '本轮外部请求预算已用尽，请拆分任务。',
      'rate_limit_error', result.reason);
  }
  if (result.reason === 'no_models') {
    return chainError(
      403,
      '网关里没有任何可用模型。请先在 /admin 添加提供商并把模型加入调用链。',
      'no_models_configured',
      'no_models'
    );
  }
  const hint = result.unknownModel
    ? '客户端请求的模型「' + result.asked + '」不在网关列表中，已按默认顺序尝试全部模型。'
    : '';
  const response = chainError(
    403,
    '所有已配置的模型都调用失败。' + hint + ' 详见 details。',
    'all_upstreams_failed',
    'all_failed',
    (result.attempts || []).map((attempt) => ({
      model: attempt.model,
      provider: attempt.provider,
      status: attempt.status,
      ms: attempt.ms,
      ...(attempt.code ? { code: attempt.code } : {}),
      ...(attempt.capabilities ? { capabilities: attempt.capabilities } : {}),
      ...(attempt.cloudflareCode ? { cloudflareCode: attempt.cloudflareCode } : {}),
      error: attempt.status ? '上游 HTTP ' + attempt.status : '上游不可用或请求失败',
    }))
  );
  response.headers.set('X-Gateway-Attempts', String(result.attempts.length));
  response.headers.set('X-Gateway-Vision-Attempts', String((result.visionAttempts || []).length));
  return response;
}

export function gatewayHeaders(result, requestId) {
  const headers = passThroughHeaders(result.res);
  // Preserve existing ASCII identifiers. Unicode display names cannot be written
  // directly as Fetch header ByteStrings; retain them reversibly in diagnostics.
  const headerValue = (value) => {
    const text = String(value);
    return /[^\x20-\x7e]/.test(text) ? encodeURIComponent(text.toWellFormed()) : text;
  };
  headers.set('X-Gateway-Model', headerValue(result.model.alias));
  headers.set('X-Gateway-Upstream-Model', headerValue(result.model.model));
  headers.set('X-Gateway-Provider', headerValue(result.provider.name));
  headers.set('X-Gateway-Attempts', String(result.attempts.length + 1));
  headers.set('X-Gateway-Vision-Attempts', String((result.visionAttempts || []).length));
  if (result.recovered) headers.set('X-Gateway-Recovered', '1');
  if (requestId) headers.set('X-Gateway-Request-Id', requestId);
  return headers;
}

/** OpenAI 协议入口：命中后按需回写 model 字段再原样吐出去。 */
export async function proxyOpenAI({ env, ctx, config, path, body, requestId, embedding = false, auth = null, allowVisionDelegation = false, signal, traffic }) {
  const result = await runChain({ env, ctx, config, body, path, embedding, allowVisionDelegation, auth, signal, traffic });
  const endpoint = embedding ? 'embeddings' : path === 'responses' ? 'responses' : path === 'completions' ? 'completions' : 'chat';

  if (!result.ok) {
    accountCall({ env, ctx, config, auth, endpoint, body, ok: false });
    return chainFailureResponse(result);
  }

  const { res, model, matched } = result;
  const headers = gatewayHeaders(result, requestId);
  if (embedding) headers.append('Access-Control-Expose-Headers', 'X-Gateway-Model');
  if (path === 'responses') {
    headers.set('X-Gateway-Responses-Mode', isWorkersAI(result.provider) ? 'workers-ai' : isGeminiNative(result.provider) ? 'gemini' : result.responsesWarnings ? 'chat' : 'native');
    headers.delete('X-Gateway-Responses-Warnings'); // Never trust upstream diagnostics with this name.
    if (result.responsesWarnings?.length) headers.set('X-Gateway-Responses-Warnings', result.responsesWarnings.join(', '));
    headers.append('Access-Control-Expose-Headers', 'X-Gateway-Responses-Mode, X-Gateway-Responses-Warnings');
  }
  const wantRewrite = config.settings.rewriteModelName !== false;
  const clientName = embedding || matched ? model.alias : body.model || model.alias;
  const track = Boolean(auth && auth.id) && config.settings.trackUsage !== false;
  const meter = (readable, stream) =>
    track
      ? meterBody(readable, {
          stream,
          responses: path === 'responses',
          onDone: ({ usage, outChars, outCjk }) =>
            accountCall({ env, ctx, config, auth, model, endpoint, body, usage, outChars, outCjk }),
        })
      : readable;

  const upstreamBody = result.body || res.body;
  if (body.stream) {
    const watched = path === 'responses' ? guardResponsesStream(upstreamBody, signal) : streamTailError(upstreamBody);
    const rewritten = wantRewrite ? rewriteStream(watched, model.model, clientName) : watched;
    return new Response(meter(rewritten, true), { status: res.status, headers });
  }
  if (!wantRewrite || model.model === clientName) {
    return new Response(meter(upstreamBody, false), { status: res.status, headers });
  }
  const text = await res.text();
  try {
    const payload = JSON.parse(text);
    if (track) {
      const len = contentLenOf(payload);
      accountCall({ env, ctx, config, auth, model, endpoint, body, usage: usageOf(payload), outChars: len.chars, outCjk: len.cjk });
    }
    if (payload && typeof payload === 'object') payload.model = clientName;
    return new Response(JSON.stringify(payload), { status: res.status, headers });
  } catch {
    return new Response(text, { status: res.status, headers });
  }
}

function usageOf(payload) {
  return usageFromJson(payload);
}

function contentLenOf(payload) {
  let text = '';
  for (const item of Array.isArray(payload?.output) ? payload.output : []) {
    for (const part of item.content || item.summary || []) if (typeof part.text === 'string') text += part.text;
    if (typeof item.arguments === 'string') text += item.arguments;
    if (typeof item.input === 'string') text += item.input;
  }
  const choices = payload && payload.choices;
  if (Array.isArray(choices)) {
    for (const c of choices) {
      const msg = (c && c.message) || {};
      if (typeof msg.content === 'string') text += msg.content;
      if (typeof msg.reasoning_content === 'string') text += msg.reasoning_content;
    }
  }
  const m = text.match(/[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\u3000-\u303F\uFF00-\uFFEF]/g);
  return { chars: text.length, cjk: m ? m.length : 0 };
}

export function buildModelList(config, { includeOwner = true } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const data = config.models
    .filter((m) => m.enabled !== false)
    .map((m) => {
      const provider = providerOf(config, m);
      const entry = {
        id: m.alias,
        object: 'model',
        created: Math.floor((m.createdAt || Date.now()) / 1000) || now,
        owned_by: includeOwner ? (provider ? provider.name : 'gateway') : 'gateway',
      };
      const context = normalizeModelContext(m);
      entry.context_length = context.contextWindow;
      // 非标准字段，但对手动排查很有用，且不影响标准客户端解析。
      entry.gateway = {
        upstream_model: m.model,
        provider: provider ? provider.name : null,
        kind: m.kind || 'chat',
        capabilities: modelCapabilityFlags(m),
        context_window: context.contextWindow,
        context_window_source: context.contextWindowSource,
        is_default: config.defaultModel === m.id,
      };
      return entry;
    });
  return { object: 'list', data };
}
