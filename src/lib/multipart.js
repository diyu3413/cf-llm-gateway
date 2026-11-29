// Multipart files are capped before invoking the platform decoder. Never send
// partially validated files or let it allocate unbounded parts/headers.
import { GatewayRequestBodyError } from './http.js';

const UPLOAD_PART_HEADER_LIMIT = 8192;
function uploadContentType(request, errors) {
  const type = request.headers.get('Content-Type') || '';
  const encoding = request.headers.get('Content-Encoding');
  if (!/^multipart\/form-data(?:\s*;|\s*$)/i.test(type) || (encoding && encoding.toLowerCase() !== 'identity')) {
    throw errors.media();
  }
  const match = /^multipart\/form-data[ \t]*;[ \t]*boundary[ \t]*=[ \t]*(?:"([\w'()+,./:=? -]{1,70})"|([\w'()+,./:=?-]{1,70}))[ \t]*$/i.exec(type);
  const boundary = match?.[1] || match?.[2];
  if (!boundary || boundary.endsWith(' ')) throw errors.invalid();
  return { type, boundary };
}

async function readUploadBytes(request, limitBytes, timeoutMs, errors) {
  if (Number(request.headers.get('Content-Length')) > limitBytes) {
    request.body?.cancel().catch(() => {});
    throw errors.large();
  }
  const signal = request.signal;
  const cancelled = errors.cancelled;
  if (signal.aborted) throw cancelled();
  const reader = request.body?.getReader();
  if (!reader) throw errors.invalid();
  let timer, abort;
  const interrupted = new Promise((_, reject) => {
    const stop = (error) => { reject(error); reader.cancel().catch(() => {}); };
    abort = () => stop(cancelled());
    timer = setTimeout(() => stop(errors.timeout()), timeoutMs);
    signal.addEventListener('abort', abort, { once: true });
  });
  const read = async () => {
    // Grow geometrically; a client cannot drive memory by sending many tiny chunks.
    let bytes = new Uint8Array(Math.min(limitBytes, 32 * 1024)), length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return bytes.subarray(0, length);
      const nextLength = length + value.byteLength;
      if (nextLength > limitBytes) { reader.cancel().catch(() => {}); throw errors.large(); }
      if (nextLength > bytes.length) {
        const next = new Uint8Array(Math.min(limitBytes, Math.max(nextLength, bytes.length * 2)));
        next.set(bytes.subarray(0, length));
        bytes = next;
      }
      bytes.set(value, length);
      length = nextLength;
    }
  };
  try { return await Promise.race([interrupted, read()]); }
  catch (error) { throw error instanceof GatewayRequestBodyError ? error : errors.invalid(); }
  finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    reader.releaseLock();
  }
}

function verifyUploadMultipart(bytes, boundary, maxParts, errors) {
  const delimiter = new TextEncoder().encode('--' + boundary);
  const matches = (at) => at >= 0 && at + delimiter.length <= bytes.length && delimiter.every((value, i) => bytes[at + i] === value);
  const crlf = (at) => bytes[at] === 13 && bytes[at + 1] === 10;
  const decoder = new TextDecoder();
  let start = 0, parts = 0;
  // We support the canonical form emitted by FormData/curl: no preamble, no
  // epilogue, optional terminal CRLF. Reparse only after finding a proper close.
  for (;;) {
    if (!matches(start)) throw errors.invalid();
    const suffix = start + delimiter.length;
    if (bytes[suffix] === 45 && bytes[suffix + 1] === 45) {
      const end = suffix + 2;
      if (parts && (end === bytes.length || (end + 2 === bytes.length && crlf(end)))) return parts;
      throw errors.invalid();
    }
    if (!crlf(suffix)) throw errors.invalid();
    if (++parts > maxParts) throw errors.parts();
    const headerStart = suffix + 2;
    const headerEnd = Math.min(bytes.length - 3, headerStart + UPLOAD_PART_HEADER_LIMIT);
    let end = headerStart;
    while (end < headerEnd && !(crlf(end) && crlf(end + 2))) end++;
    if (end >= headerEnd || end === headerStart) throw errors.invalid();
    const fields = new Set();
    for (const line of decoder.decode(bytes.subarray(headerStart, end)).split('\r\n')) {
      const field = /^(content-disposition|content-type):[ \t]*([^\r\n]+)$/i.exec(line);
      if (!field || fields.has(field[1].toLowerCase())) throw errors.invalid();
      fields.add(field[1].toLowerCase());
      if (field[1].toLowerCase() === 'content-type' && /^multipart\//i.test(field[2])) throw errors.invalid();
    }
    if (!fields.has('content-disposition')) throw errors.invalid();
    // Skip binary data until CRLF + delimiter. A delimiter-looking line with
    // bad framing is rejected so runtimes cannot disagree about the part count.
    let hyphen = bytes.indexOf(45, end + 4);
    while (hyphen !== -1 && !(bytes[hyphen - 1] === 10 && matches(hyphen))) hyphen = bytes.indexOf(45, hyphen + 1);
    if (hyphen === -1 || !crlf(hyphen - 2)) throw errors.invalid();
    start = hyphen;
  }
}

export async function readBoundedMultipart(request, { limitBytes, maxParts, timeoutMs, errors }) {
  const { type, boundary } = uploadContentType(request, errors);
  const bytes = await readUploadBytes(request, limitBytes, timeoutMs, errors);
  const parts = verifyUploadMultipart(bytes, boundary, maxParts, errors);
  let form;
  try { form = await new Response(bytes, { headers: { 'Content-Type': type } }).formData(); }
  catch { throw errors.invalid(); }
  let count = 0;
  for (const _ of form) count++;
  if (count !== parts) throw errors.invalid();
  return form;
}
