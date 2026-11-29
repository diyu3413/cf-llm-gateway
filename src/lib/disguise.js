// 首页伪装。
//
// 环境变量 url 指定一个域名，访问网关根路径 / 时直接把那个站点的首页吐回去，
// 从外面看不出这是个 LLM 网关。控制台仍然在 /admin，接口仍然在 /v1/*。
//
// 几个设计取舍：
//  - 只代理根路径这一个页面，不做通用反代 —— Cloudflare 服务条款不允许把 Workers 当开放代理。
//  - 注入 <base href="目标站点/">，页面里的图片/CSS/字体由浏览器直接去目标站点取。
//    首页仅保留静态展示：脚本、表单、fetch/WebSocket、嵌套页面和插件均禁用，搜索等交互会失效。
//  - 回源缓存（cacheTtl 30 分钟）减少重复下载；每次进入 Worker 仍计入调用次数。
//  - 不透传目标站点的 Set-Cookie/CSP，改用网关自己的响应头 CSP sandbox：
//    不给 allow-scripts / allow-forms / allow-same-origin，避免不可信页面借同源 Cookie 写管理接口。
//    这不是只加 sandbox allow-scripts 的不完整隔离；form-action / connect-src 也明确关闭。

const OFF_VALUES = new Set(['off', 'none', 'no', 'false', '0', 'self', 'local', 'landing', 'disable', 'disabled']);
const DEFAULT_TARGET = 'https://www.bing.com/';

function disguiseHeaders(targetOrigin = '', request) {
  let gatewayOrigin = '';
  try { gatewayOrigin = new URL(request.url).origin; } catch { /* 无合法请求地址则不放开外源。 */ }
  // 只允许明确的外部目标资源，不用 https: 通配符；恶意 img/CSS 不能借网关 Cookie GET 管理接口。
  const assets = gatewayOrigin && targetOrigin && targetOrigin !== gatewayOrigin ? targetOrigin : '';
  const directives = [
    'sandbox', "default-src 'none'", "script-src 'none'", "form-action 'none'",
    "connect-src 'none'", "frame-src 'none'", "child-src 'none'", "worker-src 'none'",
    "object-src 'none'", "media-src 'none'", "manifest-src 'none'", "frame-ancestors 'none'",
    "style-src 'unsafe-inline'" + (assets ? ' ' + assets : ''),
    'img-src data:' + (assets ? ' ' + assets : ''),
    'font-src data:' + (assets ? ' ' + assets : ''),
    'base-uri ' + (assets || "'none'"),
  ];
  return new Headers({
    'Content-Security-Policy': directives.join('; '),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'X-Robots-Tag': 'noindex, nofollow',
    'Cache-Control': 'public, max-age=600',
  });
}

/** 返回要伪装的目标 URL；返回 null 表示关闭伪装、显示网关自带落地页。 */
export function disguiseTarget(env) {
  const raw = String((env && (env.url || env.URL || env.DISGUISE_URL)) || '').trim();
  if (!raw) return DEFAULT_TARGET; // 没设就默认伪装成 bing
  if (OFF_VALUES.has(raw.toLowerCase())) return null;

  let s = raw;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'https://' + s;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return DEFAULT_TARGET;
    return u.toString();
  } catch {
    return DEFAULT_TARGET;
  }
}

export function disguiseInfo(env) {
  const target = disguiseTarget(env);
  return {
    enabled: Boolean(target),
    target: target || '',
    fromDefault: !String((env && (env.url || env.URL || env.DISGUISE_URL)) || '').trim(),
  };
}

function injectBase(html, baseHref) {
  // 先干掉页面自带的 base，免得两条 base 打架（浏览器只认第一条）
  let out = String(html).replace(/<base\b[^>]*>/gi, '');
  const tag = '<base href="' + baseHref + '">';
  const head = out.match(/<head[^>]*>/i);
  if (head) return out.replace(head[0], head[0] + tag);
  const htmlTag = out.match(/<html[^>]*>/i);
  if (htmlTag) return out.replace(htmlTag[0], htmlTag[0] + '<head>' + tag + '</head>');
  return tag + out;
}

function neutralPage(hostname) {
  // 回源失败时的兜底：一个不带任何网关痕迹的空页面。
  return (
    '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + String(hostname || '').replace(/[<>&"]/g, '') + '</title></head><body></body></html>'
  );
}

/** 伪装页面的 404：不暴露任何网关信息。 */
export function neutralNotFound() {
  const headers = disguiseHeaders();
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  return new Response(
    '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>404 Not Found</title></head>' +
      '<body><h1>404 Not Found</h1></body></html>',
    { status: 404, headers }
  );
}

export async function serveDisguise(target, request) {
  const method = (request && request.method) || 'GET';
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
  }

  let origin = '';
  let hostname = '';
  try {
    const u = new URL(target);
    origin = u.origin;
    hostname = u.hostname;
  } catch {
    const headers = disguiseHeaders('', request);
    headers.set('Content-Type', 'text/html; charset=utf-8');
    headers.set('Cache-Control', 'no-store');
    return new Response(method === 'HEAD' ? null : neutralPage(''), { status: 200, headers });
  }

  const headers = disguiseHeaders(origin, request);

  try {
    const upstream = await fetch(target, {
      method: 'GET',
      headers: {
        'User-Agent': (request && request.headers.get('user-agent')) || 'Mozilla/5.0',
        Accept: (request && request.headers.get('accept')) || 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language': (request && request.headers.get('accept-language')) || 'en-US,en;q=0.9',
      },
      redirect: 'follow',
      cf: { cacheTtl: 1800, cacheEverything: true },
    });

    const ct = upstream.headers.get('content-type') || '';
    if (!/text\/html/i.test(ct)) {
      headers.set('Content-Type', ct || 'application/octet-stream');
      return new Response(method === 'HEAD' ? null : upstream.body, { status: upstream.status, headers });
    }

    const html = await upstream.text();
    headers.set('Content-Type', 'text/html; charset=utf-8');
    return new Response(method === 'HEAD' ? null : injectBase(html, origin + '/'), { status: 200, headers });
  } catch {
    headers.set('Content-Type', 'text/html; charset=utf-8');
    headers.set('Cache-Control', 'no-store');
    return new Response(method === 'HEAD' ? null : neutralPage(hostname), { status: 200, headers });
  }
}
