import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { parseUniversalCookies } from './cookie-utils.js';

/**
 * Normalize all common Vietnamese/International proxy string formats:
 *  - "1.2.3.4:8080"                  -> "http://1.2.3.4:8080"
 *  - "1.2.3.4:8080:user:pass"        -> "http://user:pass@1.2.3.4:8080"
 *  - "http://1.2.3.4:8080:user:pass" -> "http://user:pass@1.2.3.4:8080"
 *  - "socks5://1.2.3.4:1080:u:p"     -> "socks5://u:p@1.2.3.4:1080"
 *  - "http://user:pass@1.2.3.4:8080" -> unchanged
 */
export function normalizeProxyString(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';

  let scheme = 'http';
  let rest = s;
  const schemeMatch = s.match(/^([a-zA-Z0-9]+):\/\/(.+)$/);
  if (schemeMatch) {
    scheme = schemeMatch[1].toLowerCase();
    rest = schemeMatch[2];
  }

  if (rest.includes('@')) {
    return `${scheme}://${rest}`;
  }

  const parts = rest.split(':');
  if (parts.length === 2) {
    return `${scheme}://${parts[0]}:${parts[1]}`;
  }
  if (parts.length >= 4) {
    const host = parts[0];
    const port = parts[1];
    const user = encodeURIComponent(parts[2]);
    const pass = encodeURIComponent(parts.slice(3).join(':'));
    return `${scheme}://${user}:${pass}@${host}:${port}`;
  }
  return `${scheme}://${rest}`;
}

/**
 * Convert any single-line cookie representation (raw header or JSON array) into a clean HTTP Cookie header string.
 */
export function toCookieHeaderString(rawCookiePart) {
  const t = String(rawCookiePart || '').trim();
  if (!t) return '';
  if (t.startsWith('[') || t.startsWith('{')) {
    try {
      const parsed = parseUniversalCookies(t, 'https://shopee.sg');
      return parsed.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    } catch (_) {
      return '';
    }
  }
  return t.replace(/^cookie\s*:\s*/i, '').trim();
}

/**
 * Parse a Viet69-style multi-line "Cookie | Proxy" textarea into normalized entries.
 */
export function parseCookieProxyPool(multilineText) {
  const lines = String(multilineText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));

  const seen = new Set();
  const entries = [];

  for (const line of lines) {
    // Split on the LAST '|' if cookie doesn't contain JSON pipes, or first '|' separating cookie | proxy
    const pipeIdx = line.lastIndexOf('|');
    let rawCookie = line;
    let rawProxy = '';
    if (pipeIdx > 0) {
      const candidateProxy = line.slice(pipeIdx + 1).trim();
      // Check if right side looks like a proxy (ip:port or scheme://) or empty
      if (!candidateProxy || /^(https?|socks5?):\/\//i.test(candidateProxy) || /^[\w.-]+:\d{2,5}(:.+)?$/.test(candidateProxy)) {
        rawCookie = line.slice(0, pipeIdx).trim();
        rawProxy = candidateProxy;
      }
    }

    const cookieHeader = toCookieHeaderString(rawCookie);
    if (!cookieHeader || !cookieHeader.includes('=')) continue;
    if (seen.has(cookieHeader)) continue;
    seen.add(cookieHeader);

    const csrftokenMatch = cookieHeader.match(/(?:^|;\s*)csrftoken=([^;]+)/);
    entries.push({
      id: `pool_${entries.length + 1}`,
      cookie: cookieHeader,
      csrftoken: csrftokenMatch ? csrftokenMatch[1].trim() : '',
      proxy: normalizeProxyString(rawProxy),
    });
  }

  return entries;
}

/**
 * Perform an HTTP/HTTPS request supporting an optional HTTP CONNECT proxy (`http://user:pass@host:port`)
 * using pure Node.js built-in modules (zero external dependencies).
 */
export function requestViaOptionalProxy(targetUrl, opts = {}) {
  const method = opts.method || 'GET';
  const headers = Object.assign({}, opts.headers || {});
  const bodyBuf = opts.body ? Buffer.from(opts.body, 'utf8') : null;
  if (bodyBuf && !headers['Content-Length'] && !headers['content-length']) {
    headers['Content-Length'] = bodyBuf.length;
  }
  const timeoutMs = opts.timeoutMs || 12000;
  const proxyUrl = normalizeProxyString(opts.proxy || '');

  // Fast direct fetch when no HTTP proxy is specified (or if socks5 without native agent -> fallback error note)
  if (!proxyUrl) {
    return (async () => {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), timeoutMs);
      try {
        const res = await fetch(targetUrl, {
          method,
          headers,
          body: bodyBuf,
          signal: ac.signal,
        });
        const text = await res.text();
        return {
          status: res.status,
          ok: res.ok,
          contentType: res.headers.get('content-type') || '',
          text,
        };
      } finally {
        clearTimeout(t);
      }
    })();
  }

  return new Promise((resolve, reject) => {
    let target;
    let proxy;
    try {
      target = new URL(targetUrl);
      proxy = new URL(proxyUrl);
    } catch (e) {
      return reject(new Error('Invalid URL or Proxy format: ' + e.message));
    }

    if (proxy.protocol.startsWith('socks')) {
      return reject(new Error('HTTP Engine trực tiếp hỗ trợ HTTP/HTTPS Proxy (dùng tab Đa Chrome cho SOCKS5 Proxy).'));
    }

    const proxyAuth =
      proxy.username || proxy.password
        ? 'Basic ' + Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')
        : '';

    const timer = setTimeout(() => {
      reject(new Error(`Proxy request timeout (${timeoutMs}ms)`));
    }, timeoutMs);

    const finish = (err, val) => {
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };

    if (target.protocol === 'http:') {
      const reqHeaders = Object.assign({}, headers, { Host: target.host });
      if (proxyAuth) reqHeaders['Proxy-Authorization'] = proxyAuth;
      const req = http.request(
        {
          host: proxy.hostname,
          port: Number(proxy.port) || 8080,
          method,
          path: target.href,
          headers: reqHeaders,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () =>
            finish(null, {
              status: res.statusCode || 0,
              ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300,
              contentType: res.headers['content-type'] || '',
              text: Buffer.concat(chunks).toString('utf8'),
            })
          );
        }
      );
      req.on('error', (e) => finish(e));
      if (bodyBuf) req.write(bodyBuf);
      req.end();
      return;
    }

    // HTTPS over HTTP CONNECT tunnel
    const connectHeaders = { Host: `${target.hostname}:${target.port || 443}` };
    if (proxyAuth) connectHeaders['Proxy-Authorization'] = proxyAuth;

    const connectReq = http.request({
      host: proxy.hostname,
      port: Number(proxy.port) || 8080,
      method: 'CONNECT',
      path: `${target.hostname}:${target.port || 443}`,
      headers: connectHeaders,
    });

    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        return finish(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode}`));
      }

      const tlsSocket = tls.connect({
        socket,
        servername: target.hostname,
      });

      const httpsReq = https.request(
        {
          hostname: target.hostname,
          port: Number(target.port) || 443,
          path: target.pathname + target.search,
          method,
          headers: Object.assign({ Host: target.host }, headers),
          createConnection: () => tlsSocket,
        },
        (httpsRes) => {
          const chunks = [];
          httpsRes.on('data', (c) => chunks.push(c));
          httpsRes.on('end', () =>
            finish(null, {
              status: httpsRes.statusCode || 0,
              ok: (httpsRes.statusCode || 0) >= 200 && (httpsRes.statusCode || 0) < 300,
              contentType: httpsRes.headers['content-type'] || '',
              text: Buffer.concat(chunks).toString('utf8'),
            })
          );
        }
      );
      httpsReq.on('error', (e) => finish(e));
      if (bodyBuf) httpsReq.write(bodyBuf);
      httpsReq.end();
    });

    connectReq.on('error', (e) => finish(e));
    connectReq.end();
  });
}

export async function pingSingleProxy(rawProxy) {
  const normalized = normalizeProxyString(rawProxy);
  if (!normalized) return { proxy: rawProxy, ok: false, error: 'Chuỗi proxy rỗng' };
  const t0 = Date.now();
  try {
    const res = await requestViaOptionalProxy('https://shopee.sg/api/v4/pages/is_short_url/?path=test', {
      method: 'GET',
      proxy: normalized,
      timeoutMs: 8000,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/135.0.0.0 Safari/537.36' },
    });
    return {
      proxy: rawProxy,
      normalized,
      ok: res.status > 0 && res.status < 500,
      status: res.status,
      latencyMs: Date.now() - t0,
    };
  } catch (e) {
    return {
      proxy: rawProxy,
      normalized,
      ok: false,
      latencyMs: Date.now() - t0,
      error: e.message,
    };
  }
}
