// Carry exact tool-bearing model Parts across stateless Chat/Responses clients.
// Only the first call ID contains the Parts; the others authenticate group/index.
import { b64urlDecode, b64urlEncode, hmacSign, sha256Hex } from './crypto.js';

const GEMINI_TOOL_PREFIX = 'call_gemini1_';
const GEMINI_TOOL_LIMIT = 48 * 1024;
const GEMINI_CALL_LIMIT = 32;
const GEMINI_TOOL_ID_LIMIT = GEMINI_TOOL_PREFIX.length + 25 + Math.ceil((GEMINI_TOOL_LIMIT + 28) * 4 / 3);
const geminiToolEncoder = new TextEncoder();
const geminiToolName = /^[A-Za-z0-9_-]{1,64}$/;
const geminiObject = (value) => value != null && typeof value === 'object' && !Array.isArray(value);
const geminiOnly = (value, keys) => geminiObject(value) && Object.keys(value).every(key => keys.includes(key));

export function geminiInvalidToolHistory() {
  const error = new Error('Gemini 工具历史无效、不完整或原模型不可用。请保留原始调用 ID、完整调用与结果，或开始新对话。');
  error.code = 'gemini_tool_history_invalid';
  return error;
}

function geminiToolToken(id) {
  if (typeof id !== 'string' || !id.startsWith(GEMINI_TOOL_PREFIX) || id.length > GEMINI_TOOL_ID_LIMIT) return null;
  return /^([0-9a-f]{24})_([A-Za-z0-9_-]+)$/.exec(id.slice(GEMINI_TOOL_PREFIX.length));
}

// An invalid reserved ID must not accidentally fall through to another provider.
export function geminiHistoryRoute(body, path) {
  let route = null;
  const notice = (id) => {
    if (typeof id !== 'string' || !id.startsWith(GEMINI_TOOL_PREFIX)) return;
    const hint = geminiToolToken(id)?.[1] || '';
    route = route === null || route === hint ? hint : '';
  };
  if (path === 'responses' && Array.isArray(body.input)) {
    for (const item of body.input) {
      if (['function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output'].includes(item?.type)) notice(item.call_id);
    }
  } else if (path === 'chat/completions' && Array.isArray(body.messages)) {
    for (const message of body.messages) {
      if (message?.role === 'tool') notice(message.tool_call_id);
      if (Array.isArray(message?.tool_calls)) for (const call of message.tool_calls) notice(call?.id);
    }
  }
  return route; // null: not a Gemini continuation; empty: malformed/mixed routes
}

function geminiToolBinding(provider, model, upstream) {
  return JSON.stringify([provider.id, model.id, upstream]);
}
export async function geminiToolRoute(provider, model, upstream) {
  return (await sha256Hex(geminiToolBinding(provider, model, upstream))).slice(0, 24);
}

export function geminiToolCodec(provider, model, upstream, toolScope) {
  const binding = geminiToolBinding(provider, model, upstream);
  const context = JSON.stringify(['gateway/gemini-tool/v1', binding, toolScope]);
  const aad = geminiToolEncoder.encode(context);
  let key, route;
  const getKey = () => key ||= hmacSign(provider.apiKey, context).then(mac =>
    crypto.subtle.importKey('raw', b64urlDecode(mac), 'AES-GCM', false, ['encrypt', 'decrypt']));
  const getRoute = () => route ||= geminiToolRoute(provider, model, upstream);
  return {
    async seal(value) {
      const plain = geminiToolEncoder.encode(JSON.stringify(value));
      if (plain.length > GEMINI_TOOL_LIMIT) throw new Error('Gemini tool context exceeds limit');
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, await getKey(), plain);
      const token = new Uint8Array(12 + encrypted.byteLength);
      token.set(iv); token.set(new Uint8Array(encrypted), 12);
      return GEMINI_TOOL_PREFIX + await getRoute() + '_' + b64urlEncode(token);
    },
    async open(id) {
      try {
        const fields = geminiToolToken(id);
        if (!fields || fields[1] !== await getRoute()) throw geminiInvalidToolHistory();
        const token = b64urlDecode(fields[2]);
        if (token.length <= 28 || b64urlEncode(token) !== fields[2]) throw geminiInvalidToolHistory();
        const decoded = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: token.subarray(0, 12), additionalData: aad }, await getKey(), token.subarray(12));
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decoded));
      } catch { throw geminiInvalidToolHistory(); }
    },
  };
}

export function geminiToolConfig(body, unsupported) {
  if (body.tools != null && !Array.isArray(body.tools)) unsupported('tools');
  const names = new Set();
  const declarations = (body.tools || []).map((tool) => {
    const fn = tool?.function;
    if (!geminiOnly(tool, ['type', 'function']) || tool.type !== 'function' || !geminiOnly(fn, ['name', 'description', 'parameters', 'strict']) ||
      typeof fn.name !== 'string' || !geminiToolName.test(fn.name) || names.has(fn.name) ||
      (fn.description != null && typeof fn.description !== 'string') || (fn.strict != null && fn.strict !== false) ||
      (fn.parameters != null && (!geminiObject(fn.parameters) || fn.parameters.type !== 'object'))) unsupported('工具声明（仅支持普通函数和对象参数）');
    names.add(fn.name);
    return { name: fn.name, description: fn.description || '', ...(fn.parameters != null ? { parametersJsonSchema: fn.parameters } : {}) };
  });
  if (body.parallel_tool_calls != null && (typeof body.parallel_tool_calls !== 'boolean' || (names.size && !body.parallel_tool_calls))) unsupported('parallel_tool_calls:false');
  const choice = body.tool_choice;
  let functionCallingConfig;
  if (choice == null || choice === 'auto') functionCallingConfig = { mode: 'AUTO' };
  else if (choice === 'none') functionCallingConfig = { mode: 'NONE' };
  else if (choice === 'required' && names.size) functionCallingConfig = { mode: 'ANY' };
  else if (geminiOnly(choice, ['type', 'function']) && choice.type === 'function' && geminiOnly(choice.function, ['name']) && names.has(choice.function.name)) {
    functionCallingConfig = { mode: 'ANY', allowedFunctionNames: [choice.function.name] };
  } else unsupported('tool_choice');
  const allowed = functionCallingConfig.mode === 'NONE' ? new Set() : functionCallingConfig.allowedFunctionNames ? new Set(functionCallingConfig.allowedFunctionNames) : names;
  return { allowed, payload: names.size ? { tools: [{ functionDeclarations: declarations }], toolConfig: { functionCallingConfig } } : {} };
}

export function geminiIsFunctionPart(part) { return Object.hasOwn(part, 'functionCall'); }

function geminiNativeFunction(part) {
  const fn = part.functionCall;
  // Fail closed on partialArgs/willContinue and other unimplemented native fields.
  if (!geminiOnly(fn, ['name', 'args', 'id']) || typeof fn.name !== 'string' || !geminiToolName.test(fn.name) ||
    (Object.hasOwn(fn, 'args') && !geminiObject(fn.args)) || (Object.hasOwn(fn, 'id') && typeof fn.id !== 'string') ||
    Object.hasOwn(part, 'text') || part.thought === true) throw new Error('invalid function part');
  return fn;
}

export function geminiCheckFunctionPart(part, allowed) {
  if (!allowed?.has(geminiNativeFunction(part).name)) throw new Error('undeclared function');
}

function geminiCanonicalArgs(value) {
  // Key order can change when clients decode and reserialize function arguments.
  return JSON.stringify(value, (_, item) => geminiObject(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}

export async function geminiIssueTools(parts, codec) {
  const fns = parts.filter(geminiIsFunctionPart).map(geminiNativeFunction);
  if (!fns.length) return [];
  const nativeIds = fns.map(fn => fn.id).filter(Boolean);
  if (fns.length > GEMINI_CALL_LIMIT || new Set(nativeIds).size !== nativeIds.length) throw new Error('invalid native call count or IDs');
  const group = crypto.randomUUID();
  return Promise.all(fns.map(async (fn, index) => ({
    id: await codec.seal({ group, index, ...(index === 0 ? { parts } : {}) }), type: 'function',
    function: { name: fn.name, arguments: JSON.stringify(fn.args ?? {}) },
  })));
}

function geminiResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content) && content.every(part => part?.type === 'text' && typeof part.text === 'string')) return content.map(part => part.text).join('');
  throw geminiInvalidToolHistory();
}

export async function geminiReplayTools(message, replies, codec, seen) {
  try {
    const calls = message.tool_calls;
    if (!Array.isArray(calls) || !calls.length || calls.length > GEMINI_CALL_LIMIT || calls.length !== replies.length) throw geminiInvalidToolHistory();
    const tickets = await Promise.all(calls.map((call) => codec.open(call?.id)));
    const { group, parts } = tickets[0];
    if (typeof group !== 'string' || seen.has(group) || !Array.isArray(parts) ||
      tickets.some((ticket, i) => ticket.group !== group || ticket.index !== i)) throw geminiInvalidToolHistory();
    const native = parts.filter(geminiIsFunctionPart).map(geminiNativeFunction);
    if (native.length !== calls.length) throw geminiInvalidToolHistory();
    const echoed = message.content == null ? '' : geminiResultText(message.content);
    if (echoed && echoed !== parts.filter(part => part.thought !== true && typeof part.text === 'string').map(part => part.text).join('')) throw geminiInvalidToolHistory();
    const byId = new Map(replies.map((reply) => [reply.tool_call_id, reply]));
    if (byId.size !== replies.length) throw geminiInvalidToolHistory();
    const result = calls.map((call, i) => {
      const fn = native[i], reply = byId.get(call.id);
      if (call.type !== 'function' || fn.name !== call.function?.name || typeof call.function.arguments !== 'string' || !reply ||
        (reply.name != null && reply.name !== fn.name) ||
        !geminiOnly(reply, ['role', 'content', 'tool_call_id', 'name']) ||
        geminiCanonicalArgs(fn.args ?? {}) !== geminiCanonicalArgs(JSON.parse(call.function.arguments))) throw geminiInvalidToolHistory();
      const text = geminiResultText(reply.content);
      let value;
      try { value = JSON.parse(text); } catch { value = text; }
      return { functionResponse: { name: fn.name, ...(fn.id ? { id: fn.id } : {}), response: geminiObject(value) ? value : { output: value } } };
    });
    seen.add(group);
    return [{ role: 'model', parts }, { role: 'user', parts: result }];
  } catch { throw geminiInvalidToolHistory(); }
}
