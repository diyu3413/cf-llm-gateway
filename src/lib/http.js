// 统一的 HTTP 响应和请求体工具。公开错误按客户端协议包装。

export const GATEWAY_JSON_LIMIT_BYTES = 8 * 1024 * 1024;

export const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, x-api-key, api-key, anthropic-version, x-requested-with, OpenAI-Organization, OpenAI-Beta',
  'Access-Control-Max-Age': '86400',
};

export function jsonResponse(data, init = {}) {
  const headers = new Headers(init.headers || {});
  headers.set('Content-Type', 'application/json; charset=utf-8');
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  return new Response(JSON.stringify(data), { status: init.status || 200, headers });
}

export function htmlResponse(body, init = {}) {
  const headers = new Headers(init.headers || {});
  headers.set('Content-Type', 'text/html; charset=utf-8');
  // 后台是单文档（CSS/JS 全部内联），一次请求就够，不产生额外静态资源请求。
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'same-origin');
  return new Response(body, { status: init.status || 200, headers });
}

// 500 不包含异常消息、stack、请求 URL/正文或凭证；只用服务端生成的 ID 关联日志。
// SILENCE_ERRORS='1' 仅关闭内部错误日志，不改变对外响应，也不存在调试泄露开关。
export function gatewayServerError(err, env, protocol = 'openai') {
  const requestId = crypto.randomUUID();
  if (!env || env.SILENCE_ERRORS !== '1') {
    // 采用允许列表元数据而非正则清洗任意消息：未知格式的密钥、Cookie、URL 也不会泄露。
    let kind = 'Error';
    try {
      const name = err && err.name;
      if (['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'URIError', 'AbortError'].includes(name)) kind = name;
    } catch { /* 异常对象也可能带不安全的 getter，不尝试序列化它。 */ }
    console.error('gateway error:', { request_id: requestId, kind });
  }
  return publicErrorResponse(protocol, 500, '网关内部错误，请稍后重试。', 'server_error', 'internal_error',
    { requestId, headers: { 'X-Request-ID': requestId, 'Cache-Control': 'no-store' } });
}

export function publicErrorResponse(protocol, status, message, type = 'invalid_request_error', code = null,
  { details, requestId, headers } = {}) {
  const anthropic = protocol === 'anthropic';
  const error = {
    message,
    type: anthropic ? (status === 413 ? 'request_too_large' :
      ['invalid_request_error', 'authentication_error', 'rate_limit_error', 'permission_error'].includes(type) ? type : 'api_error') : type,
    ...(!anthropic ? { param: null } : {}),
    code,
    ...(details ? { details } : {}),
    ...(!anthropic && requestId ? { request_id: requestId } : {}),
  };
  return jsonResponse(anthropic ? { type: 'error', error, ...(requestId ? { request_id: requestId } : {}) } : { error },
    { status, headers });
}

export function apiError(status, message, type = 'invalid_request_error', code = null, extra) {
  // 显式构造的 500（如配置缺失）也遵守相同边界，不能通过 details 泄露内部数据。
  if (status === 500) return gatewayServerError(undefined, { SILENCE_ERRORS: '1' });
  return publicErrorResponse('openai', status, message, type, code, { details: extra });
}

export function preflight() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export class GatewayRequestBodyError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function readPublicJsonObject(request, endpoint) {
  const body = await readJsonBody(request, endpoint.bodyLimitBytes);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new GatewayRequestBodyError(400, 'invalid_request_body', '请求体必须是 JSON 对象。');
  }
  return body;
}

export async function readJsonBody(request, limitBytes = GATEWAY_JSON_LIMIT_BYTES) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > limitBytes) throw new GatewayRequestBodyError(413, 'body_too_large', '请求体过大。');
  const reader = request.body && request.body.getReader();
  if (!reader) return {};
  const dec = new TextDecoder();
  let raw = '';
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limitBytes) {
        reader.cancel().catch(() => {});
        throw new GatewayRequestBodyError(413, 'body_too_large', '请求体过大。');
      }
      raw += dec.decode(value, { stream: true });
    }
    raw += dec.decode();
  } finally { reader.releaseLock(); }
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new GatewayRequestBodyError(400, 'invalid_json', '请求体不是合法 JSON。');
  }
}

export function clientIp(request) {
  return (
    request.headers.get('cf-connecting-ip') ||
    request.headers.get('x-forwarded-for') ||
    'unknown'
  );
}

// Read only a bounded prefix or fail on overflow; timeout covers the body, not just headers.
export async function readBoundedResponse(response, { limitBytes = 1_048_576, timeoutMs = 15000, truncate = false, signal } = {}) {
  if (!response.body) return '';
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let bytes = 0, text = '', timer, abort;
  const interrupted = new Promise((_, reject) => {
    const stop = (error) => { reject(error); reader.cancel().catch(() => {}); };
    abort = () => stop(signal.reason);
    timer = setTimeout(() => stop(Object.assign(new Error('上游响应体读取超时。'), { code: 'upstream_body_timeout' })), timeoutMs);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
  const read = async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      const remaining = limitBytes - bytes;
      if (value.byteLength > remaining) {
        reader.cancel().catch(() => {});
        if (!truncate) throw Object.assign(new Error('上游响应体超过大小限制。'), { code: 'upstream_body_too_large' });
        return text + decoder.decode(value.subarray(0, remaining), { stream: true });
      }
      bytes += value.byteLength;
      text += decoder.decode(value, { stream: true });
      if (truncate && bytes >= limitBytes) { reader.cancel().catch(() => {}); return text + decoder.decode(); }
    }
  };
  try { return await Promise.race([interrupted, read()]); }
  finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    reader.releaseLock();
  }
}
