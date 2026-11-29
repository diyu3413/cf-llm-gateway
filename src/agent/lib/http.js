// 统一的响应构造工具。
// 本项目前端永远同源部署，不开 CORS —— 管理类服务没必要把响应开放给任意来源。

export function jsonResponse(data, init = {}) {
  const headers = new Headers(init.headers || {});
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(data), { status: init.status || 200, headers });
}

export function htmlResponse(body, init = {}) {
  const headers = new Headers(init.headers || {});
  headers.set('Content-Type', 'text/html; charset=utf-8');
  // 整站是单文档（CSS/JS 全内联），一次请求就够，不产生额外静态资源请求。
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'same-origin');
  return new Response(body, { status: init.status || 200, headers });
}

export function agentServerError(err, env) {
  const requestId = crypto.randomUUID();
  let kind = 'Error';
  try {
    if (['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'URIError', 'AbortError'].includes(err && err.name)) kind = err.name;
  } catch { /* 不读取任意异常对象中的消息、stack 或自定义 getter */ }
  if (!env || env.SILENCE_ERRORS !== '1') console.error('agent error:', { request_id: requestId, kind });
  return jsonResponse({ error: { message: '服务内部错误，请稍后重试。', code: 'internal_error', request_id: requestId } },
    { status: 500, headers: { 'X-Request-ID': requestId, 'Cache-Control': 'no-store' } });
}

export function apiError(status, message, code = null) {
  if (status === 500) return agentServerError(undefined, { SILENCE_ERRORS: '1' });
  return jsonResponse({ error: { message, code } }, { status });
}

export class BodyLimitError extends Error {
  constructor(limitBytes) {
    super('请求体过大（上限 ' + limitBytes + ' 字节）');
    this.status = 413;
    this.code = 'body_too_large';
  }
}

// Content-Length 仅用于提前拒绝；实际以流中的字节计数，不能用字符数代替。
export async function readTextBody(request, limitBytes = 12 * 1024 * 1024) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > limitBytes) {
    if (request.body) request.body.cancel().catch(() => {});
    throw new BodyLimitError(limitBytes);
  }
  const reader = request.body && request.body.getReader();
  if (!reader) return '';
  const dec = new TextDecoder();
  let raw = '', bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limitBytes) {
        reader.cancel().catch(() => {});
        throw new BodyLimitError(limitBytes);
      }
      raw += dec.decode(value, { stream: true });
    }
    return raw + dec.decode();
  } finally {
    reader.releaseLock();
  }
}

export async function readJsonBody(request, limitBytes = 12 * 1024 * 1024) {
  const raw = await readTextBody(request, limitBytes);
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error('请求体不是合法 JSON');
    err.status = 400;
    throw err;
  }
}

export function clientIp(request) {
  return (
    request.headers.get('cf-connecting-ip') ||
    request.headers.get('x-forwarded-for') ||
    'unknown'
  );
}
