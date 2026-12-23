import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { detectChromeExecutable } from './chrome-manager.js';
import { getScraperResources, saveScraperResources } from './commission-engine.js';
import { parseUniversalCookies } from './cookie-utils.js';
import { normalizeProxyString, requestViaOptionalProxy } from './proxy-cookie-pool.js';
import { partnerSearchProducts, partnerCheckCommission } from './viet69-partner-api.js';

const CDP_VERIFY_PORT = 19217;

/**
 * Prepare a Chrome/Edge `--proxy-server` flag that guarantees the verification browser uses the EXACT same
 * Proxy IP (including `user:pass` authentication!) that Viet69 Partner API uses when crawling Shopee SG.
 * Chrome/Edge cannot take `user:pass@` directly in `--proxy-server`, so for authenticated HTTP proxies we
 * spin up a lightweight local `127.0.0.1` CONNECT/HTTP forwarding bridge that injects `Proxy-Authorization`.
 */
export async function prepareBrowserProxyFlag(rawProxy = '') {
  const normalized = normalizeProxyString(rawProxy);
  if (!normalized) {
    return { proxyFlag: '', normalized: '', displayHost: '', hasAuthBridge: false, close: () => {} };
  }
  let parsed;
  try {
    parsed = new URL(normalized);
  } catch (_) {
    return { proxyFlag: '', normalized: '', displayHost: '', hasAuthBridge: false, close: () => {} };
  }
  const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
  const host = parsed.hostname;
  const port = Number(parsed.port) || (scheme === 'https' ? 443 : scheme.startsWith('socks') ? 1080 : 80);
  const displayHost = `${host}:${port}`;
  const user = parsed.username ? decodeURIComponent(parsed.username) : '';
  const pass = parsed.password ? decodeURIComponent(parsed.password) : '';

  if (!user && !pass) {
    return {
      proxyFlag: `${scheme}://${host}:${port}`,
      normalized,
      displayHost,
      hasAuthBridge: false,
      close: () => {},
    };
  }

  // SOCKS5 with auth is not natively supported by HTTP CONNECT bridge; pass host:port cleanly
  if (scheme.startsWith('socks')) {
    return {
      proxyFlag: `${scheme}://${host}:${port}`,
      normalized,
      displayHost,
      hasAuthBridge: false,
      close: () => {},
    };
  }

  const authHeader = 'Basic ' + Buffer.from(`${user}:${pass}`, 'utf8').toString('base64');
  const activeSockets = new Set();

  const server = http.createServer((clientReq, clientRes) => {
    const outHeaders = { ...clientReq.headers, 'proxy-authorization': authHeader };
    const upReq = http.request(
      {
        host,
        port,
        method: clientReq.method,
        path: clientReq.url,
        headers: outHeaders,
      },
      (upRes) => {
        clientRes.writeHead(upRes.statusCode || 502, upRes.headers);
        upRes.pipe(clientRes);
      }
    );
    upReq.on('error', () => {
      try {
        clientRes.writeHead(502);
        clientRes.end('Proxy bridge error');
      } catch (_) {}
    });
    clientReq.pipe(upReq);
  });

  server.on('connect', (req, clientSocket, head) => {
    activeSockets.add(clientSocket);
    clientSocket.on('close', () => activeSockets.delete(clientSocket));
    clientSocket.on('error', () => {});

    const upSocket = net.connect(port, host, () => {
      const connectReq =
        `CONNECT ${req.url} HTTP/1.1\r\n` +
        `Host: ${req.url}\r\n` +
        `Proxy-Authorization: ${authHeader}\r\n` +
        `Proxy-Connection: Keep-Alive\r\n\r\n`;
      upSocket.write(connectReq);
    });
    activeSockets.add(upSocket);
    upSocket.on('close', () => activeSockets.delete(upSocket));

    let handshakeDone = false;
    let headerBuf = Buffer.alloc(0);

    upSocket.on('data', (chunk) => {
      if (handshakeDone) return;
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const sepIdx = headerBuf.indexOf('\r\n\r\n');
      if (sepIdx === -1) {
        if (headerBuf.length > 16384) {
          try { clientSocket.destroy(); upSocket.destroy(); } catch (_) {}
        }
        return;
      }
      handshakeDone = true;
      const statusLine = headerBuf.subarray(0, sepIdx).toString('utf8').split('\r\n')[0] || '';
      const rest = headerBuf.subarray(sepIdx + 4);
      if (/^HTTP\/1\.[01]\s+200\b/i.test(statusLine)) {
        try {
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head && head.length) upSocket.write(head);
          if (rest && rest.length) clientSocket.write(rest);
          upSocket.pipe(clientSocket);
          clientSocket.pipe(upSocket);
        } catch (_) {
          try { clientSocket.destroy(); upSocket.destroy(); } catch (__) {}
        }
      } else {
        try {
          clientSocket.write(`${statusLine || 'HTTP/1.1 502 Bad Gateway'}\r\n\r\n`);
          clientSocket.end();
        } catch (_) {}
        try { upSocket.destroy(); } catch (_) {}
      }
    });

    upSocket.on('error', () => {
      try {
        if (!handshakeDone) clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        clientSocket.destroy();
      } catch (_) {}
    });
    clientSocket.on('close', () => {
      try { upSocket.destroy(); } catch (_) {}
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  const localPort = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    proxyFlag: `http://127.0.0.1:${localPort}`,
    normalized,
    displayHost,
    hasAuthBridge: true,
    close: () => {
      for (const s of activeSockets) {
        try { s.destroy(); } catch (_) {}
      }
      activeSockets.clear();
      try { server.close(); } catch (_) {}
    },
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function detectBrowserBinary() {
  const fromMgr = detectChromeExecutable();
  if (fromMgr && fs.existsSync(fromMgr)) return fromMgr;
  const fallbacks = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ];
  for (const p of fallbacks) {
    if (fs.existsSync(p)) return p;
  }
  return '';
}

export function extractCookieField(cookieStr, fieldName) {
  const re = new RegExp(`(?:^|;\\s*)${fieldName}=([^;\\s|]+)`, 'i');
  const m = String(cookieStr || '').match(re);
  return m && m[1] ? m[1].trim() : '';
}

export function extractSpcU(cookieStr) {
  const v = extractCookieField(cookieStr, 'SPC_U');
  if (!v || v === '-' || v === '0') return '';
  return v;
}

export function normalizeShopeeCookieHeader(rawInput) {
  const raw = String(rawInput || '').replace(/^\uFEFF/, '').trim();
  if (!raw) return { header: '', proxy: '', count: 0, cookiesJson: '', targetUrl: '' };

  // Handle JSON (Cookie-Editor, EditThisCookie, J2Team, Key-Value) or Netscape cookie paste with full CDP fidelity
  if (raw.startsWith('[') || raw.startsWith('{') || raw.includes('\t')) {
    const parsed = parseUniversalCookies(raw, 'https://shopee.sg');
    const allParsed = Array.isArray(parsed.cookies) ? parsed.cookies : [];
    const sgOnly = allParsed.filter(
      (c) => c.name && c.value !== undefined && (!c.domain || /shopee\.sg/i.test(c.domain))
    );
    const chosen = sgOnly.length ? sgOnly : allParsed.filter((c) => c.name && c.value !== undefined);
    const header = chosen.map((c) => `${c.name}=${c.value}`).join('; ');
    return {
      header,
      proxy: '',
      count: chosen.length,
      cookiesJson: chosen.length ? JSON.stringify(chosen) : '',
      targetUrl: parsed.targetUrl || 'https://shopee.sg',
    };
  }

  // Standard header line (`k=v; k2=v2` with optional `| proxy`)
  const pipeIdx = raw.lastIndexOf('|');
  let cookiePart = raw;
  let proxyPart = '';
  if (pipeIdx > 0) {
    const right = raw.slice(pipeIdx + 1).trim();
    if (!right || /^(https?|socks5?):\/\//i.test(right) || /^[\w.-]+:\d{2,5}(:.+)?$/.test(right)) {
      cookiePart = raw.slice(0, pipeIdx);
      proxyPart = right;
    }
  }
  cookiePart = cookiePart.replace(/\r?\n/g, ' ').trim();
  // Deduplicate repeated cookie names (keep latest/last occurrence)
  const pairMap = new Map();
  for (const seg of cookiePart.split(';')) {
    const t = seg.trim();
    const eq = t.indexOf('=');
    if (eq <= 0) continue;
    const k = t.slice(0, eq).trim();
    const v = t.slice(eq + 1).trim();
    if (!k) continue;
    if (pairMap.has(k)) pairMap.delete(k);
    pairMap.set(k, `${k}=${v}`);
  }
  const pairs = [...pairMap.values()];
  return {
    header: pairs.join('; '),
    proxy: proxyPart ? normalizeProxyString(proxyPart) : '',
    count: pairs.length,
    cookiesJson: '',
    targetUrl: 'https://shopee.sg',
  };
}

/**
 * Upsert a fresh Shopee SG cookie header into `storefrontPoolText` or `affiliatePoolText`.
 * - Matches existing account by `SPC_U` (or `SPC_ST` fallback) and replaces ONLY the cookie portion,
 *   preserving any existing `| ip:port:user:pass` proxy binding!
 * - Appends a new clean line if the account is not yet in the pool.
 */
export function upsertCookieIntoPoolText(existingPoolText, rawCookieInput, opts = {}) {
  const norm = normalizeShopeeCookieHeader(rawCookieInput);
  if (!norm.header) {
    throw new Error('Chuỗi Cookie Shopee SG trống hoặc không hợp lệ.');
  }
  const newSpcU = extractSpcU(norm.header);
  const newSpcSt = extractCookieField(norm.header, 'SPC_ST');
  const explicitProxy = String(opts.proxy || norm.proxy || '').trim();

  const lines = String(existingPoolText || '').split(/\r?\n/);
  const outLines = [];
  let matched = false;
  let preservedProxy = explicitProxy;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#')) {
      outLines.push(trimmed);
      continue;
    }

    const pipeIdx = trimmed.indexOf('|');
    const cPart = (pipeIdx >= 0 ? trimmed.slice(0, pipeIdx) : trimmed).trim();
    const pPart = pipeIdx >= 0 ? trimmed.slice(pipeIdx + 1).trim() : '';
    const lineSpcU = extractSpcU(cPart);
    const lineSpcSt = extractCookieField(cPart, 'SPC_ST');

    const isSameAccount =
      (newSpcU && lineSpcU && newSpcU === lineSpcU) ||
      (!newSpcU && newSpcSt && lineSpcSt && newSpcSt === lineSpcSt);

    if (isSameAccount) {
      if (!matched) {
        const finalProxy = explicitProxy || pPart;
        preservedProxy = finalProxy;
        outLines.push(finalProxy ? `${norm.header} | ${finalProxy}` : norm.header);
        matched = true;
      }
      // Drop any duplicate older lines for the exact same SPC_U
      continue;
    }
    outLines.push(trimmed);
  }

  if (!matched) {
    outLines.push(explicitProxy ? `${norm.header} | ${explicitProxy}` : norm.header);
  }

  const activeCount = outLines.filter((l) => l && !l.startsWith('#')).length;
  return {
    text: outLines.join('\n'),
    action: matched ? 'updated' : 'added',
    spcU: newSpcU || '(guest)',
    cookieFieldCount: norm.count,
    totalCount: activeCount,
    preservedProxy,
  };
}

export async function pushLiveShopeeCookieToDb(db, { cookieHeader, proxy = '', pool = 'storefront' }) {
  const resCfg = await getScraperResources(db);
  const targetPool = pool === 'affiliate' ? 'affiliate' : 'storefront';
  const currentText =
    targetPool === 'affiliate'
      ? resCfg.pools?.affiliatePoolText || ''
      : resCfg.pools?.storefrontPoolText || '';

  const upserted = upsertCookieIntoPoolText(currentText, cookieHeader, { proxy });
  const patch =
    targetPool === 'affiliate'
      ? { pools: { affiliatePoolText: upserted.text } }
      : { pools: { storefrontPoolText: upserted.text } };

  await saveScraperResources(db, patch);
  return {
    ok: true,
    pool: targetPool,
    ...upserted,
    hasSpcSt: Boolean(extractCookieField(cookieHeader, 'SPC_ST')),
    hasCsrf: Boolean(extractCookieField(cookieHeader, 'csrftoken')),
  };
}

// ============================================================================
// MINIMAL CDP CLIENT (READ-ONLY COOKIE CAPTURE AFTER HUMAN VERIFICATION)
// ============================================================================
async function cdpCallOnce(wsUrl, method, params = {}, timeoutMs = 6000) {
  const WS = globalThis.WebSocket;
  if (!WS) throw new Error('Node runtime thiếu WebSocket tích hợp.');
  return new Promise((resolve, reject) => {
    const ws = new WS(wsUrl);
    const timer = setTimeout(() => {
      try { ws.close(); } catch (_) {}
      reject(new Error(`CDP timeout: ${method}`));
    }, timeoutMs);
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ id: 1, method, params }));
    });
    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data || '{}'));
        if (msg.id === 1) {
          clearTimeout(timer);
          try { ws.close(); } catch (_) {}
          if (msg.error) reject(new Error(msg.error.message || 'CDP error'));
          else resolve(msg.result || {});
        }
      } catch (_) {}
    });
    ws.addEventListener('error', (err) => {
      clearTimeout(timer);
      reject(new Error(err?.message || 'CDP WebSocket error'));
    });
  });
}

async function readShopeeCookiesFromVerifyPort() {
  const resp = await fetch(`http://127.0.0.1:${CDP_VERIFY_PORT}/json/list`, {
    signal: AbortSignal.timeout(2000),
  });
  if (!resp.ok) throw new Error('Không kết nối được cửa sổ trình duyệt xác minh Shopee.sg.');
  const targets = await resp.json();
  const pages = (Array.isArray(targets) ? targets : []).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  const shopeePage = pages.find((p) => /shopee\.sg/i.test(String(p.url || ''))) || pages[0];
  if (!shopeePage) throw new Error('Không tìm thấy tab shopee.sg trong cửa sổ xác minh.');

  const res = await cdpCallOnce(shopeePage.webSocketDebuggerUrl, 'Network.getAllCookies', {}, 6000);
  const allCookies = Array.isArray(res?.cookies) ? res.cookies : [];
  const sgCookies = allCookies.filter((c) => /shopee\.sg$/i.test(String(c.domain || '').replace(/^\./, '')));
  const header = sgCookies.map((c) => `${c.name}=${c.value}`).join('; ');
  return {
    url: String(shopeePage.url || ''),
    cookies: sgCookies,
    header,
    spcU: extractSpcU(header),
    spcSt: extractCookieField(header, 'SPC_ST'),
    csrf: extractCookieField(header, 'csrftoken'),
  };
}

class ShopeeVerifySessionManager {
  constructor() {
    this.proc = null;
    this.state = {
      open: false,
      captured: false,
      pool: 'storefront',
      proxy: '',
      spcU: '',
      action: '',
      cookieCount: 0,
      totalPoolCount: 0,
      note: '',
      startedAt: 0,
      capturedAt: 0,
    };
    this.watcherToken = 0;
  }

  getStatus() {
    if (this.proc && this.proc.exitCode !== null) {
      this.proc = null;
      this.state.open = false;
    }
    return { ...this.state };
  }

  closeWindow() {
    this.watcherToken++;
    if (this.proc) {
      try { this.proc.kill(); } catch (_) {}
      this.proc = null;
    }
    if (this.proxyBridge) {
      try { this.proxyBridge.close(); } catch (_) {}
      this.proxyBridge = null;
    }
    this.state.open = false;
  }

  async openVerifyWindow({ db, dataDir, proxy = '', pool = 'storefront', targetUrl = 'https://shopee.sg/search?keyword=organizer' }) {
    const bin = detectBrowserBinary();
    if (!bin) {
      throw new Error('Không tìm thấy Microsoft Edge hoặc Google Chrome trên máy để mở cửa sổ xác minh Shopee.sg.');
    }

    // Close any previous verification window cleanly
    this.closeWindow();

    // Auto-pick existing proxy from Storefront pool / Account Manager if caller didn't pass one,
    // because Shopee SG requires exact IP match between Captcha verification & Partner API crawl!
    let effectiveProxy = normalizeProxyString(proxy);
    if (!effectiveProxy && db) {
      try {
        const res = await getScraperResources(db, { includeSecrets: true });
        const poolText = pool === 'affiliate' ? res.pools?.affiliatePoolText : res.pools?.storefrontPoolText;
        for (const ln of String(poolText || '').split(/\r?\n/)) {
          const pipeIdx = ln.lastIndexOf('|');
          if (pipeIdx > 0) {
            const pNorm = normalizeProxyString(ln.slice(pipeIdx + 1));
            if (pNorm) { effectiveProxy = pNorm; break; }
          }
        }
        if (!effectiveProxy) {
          await ensureShopeeAccountsTable(db);
          const accRow = await db.get(
            `SELECT proxy FROM shopee_cookie_accounts WHERE COALESCE(proxy, '') <> '' ORDER BY created_at ASC LIMIT 1`
          );
          if (accRow?.proxy) effectiveProxy = normalizeProxyString(accRow.proxy);
        }
      } catch (_) {}
    }

    const proxyBridge = await prepareBrowserProxyFlag(effectiveProxy);
    this.proxyBridge = proxyBridge;

    const profileDir = path.join(dataDir, 'shopee-verify-profile');
    fs.mkdirSync(profileDir, { recursive: true });

    const args = [
      '--new-window',
      `--remote-debugging-port=${CDP_VERIFY_PORT}`,
      '--remote-allow-origins=*',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1180,820',
    ];
    if (proxyBridge.proxyFlag) {
      args.push(`--proxy-server=${proxyBridge.proxyFlag}`);
    }
    args.push(targetUrl);

    const proc = spawn(bin, args, { detached: false, stdio: 'ignore' });
    this.proc = proc;
    const token = ++this.watcherToken;

    const proxyNote = proxyBridge.displayHost
      ? ` qua ĐÚNG Proxy ${proxyBridge.displayHost} (trùng IP cào, chống 418!)`
      : ' (⚠️ chưa gắn Proxy — nên gắn cùng Proxy cho nick để tránh Shopee 418 khác IP)';
    this.state = {
      open: true,
      captured: false,
      pool: pool === 'affiliate' ? 'affiliate' : 'storefront',
      proxy: proxyBridge.normalized || '',
      spcU: '',
      action: '',
      cookieCount: 0,
      totalPoolCount: 0,
      note: `Đã mở cửa sổ Shopee.sg${proxyNote} — hãy tự đăng nhập / giải xác minh rồi bấm "📥 Hút Cookie vừa xác minh".`,
      startedAt: Date.now(),
      capturedAt: 0,
    };

    proc.on('exit', async () => {
      await sleep(1200);
      if (this.proc === proc && !(await isCdpPortAlive(CDP_VERIFY_PORT, 800))) {
        this.proc = null;
        if (this.proxyBridge) {
          try { this.proxyBridge.close(); } catch (_) {}
          this.proxyBridge = null;
        }
        this.state.open = false;
        if (!this.state.captured) {
          this.state.note = 'Cửa sổ xác minh đã đóng.';
        }
      }
    });

    // Passive human-in-the-loop watcher: ONLY observes cookies after user finishes login/verification on their own
    (async () => {
      let initialSpcSt = '';
      let sawVerifyOrLogin = false;
      const deadline = Date.now() + 300000; // 5 minutes
      await sleep(2500);
      while (token === this.watcherToken && this.proc === proc && proc.exitCode === null && Date.now() < deadline) {
        try {
          const snap = await readShopeeCookiesFromVerifyPort();
          if (!initialSpcSt && snap.spcSt) initialSpcSt = snap.spcSt;
          const isChallengeUrl = /\/verify|\/buyer\/login|captcha|security/i.test(snap.url);
          if (isChallengeUrl) {
            sawVerifyOrLogin = true;
            this.state.note = 'Đang chờ bạn hoàn tất đăng nhập / xác minh trên cửa sổ Shopee.sg...';
          } else if (snap.spcSt && snap.spcU && snap.csrf) {
            // Auto-capture once user clearly completed a verification/login transition or refreshed session token
            const sessionRefreshed = Boolean(initialSpcSt && snap.spcSt !== initialSpcSt);
            if (sawVerifyOrLogin || sessionRefreshed) {
              await this.captureNow(db, { closeAfter: true });
              return;
            }
          }
        } catch (_) {}
        await sleep(1600);
      }
    })();

    return this.getStatus();
  }

  async captureNow(db, { closeAfter = true } = {}) {
    const snap = await readShopeeCookiesFromVerifyPort();
    if (!snap.header || snap.cookies.length < 2) {
      throw new Error('Chưa đọc được Cookie từ shopee.sg. Hãy đảm bảo bạn đã mở và đăng nhập shopee.sg trong cửa sổ vừa mở.');
    }
    if (!snap.spcSt && !snap.csrf) {
      throw new Error('Chưa thấy Cookie phiên đăng nhập (SPC_ST / csrftoken). Hãy hoàn tất đăng nhập hoặc xác minh trước rồi thử lại.');
    }

    const saved = await pushLiveShopeeCookieToDb(db, {
      cookieHeader: snap.header,
      proxy: this.state.proxy || '',
      pool: this.state.pool || 'storefront',
    });

    this.state.captured = true;
    this.state.spcU = saved.spcU;
    this.state.action = saved.action;
    this.state.cookieCount = snap.cookies.length;
    this.state.totalPoolCount = saved.totalCount;
    this.state.capturedAt = Date.now();
    this.state.note =
      saved.action === 'updated'
        ? `✓ Đã tự cập nhật Cookie mới cho nick SPC_U=${saved.spcU} (${snap.cookies.length} cookie${saved.preservedProxy ? ' · giữ nguyên Proxy' : ''})! Tổng bể: ${saved.totalCount}.`
        : `✓ Đã thêm Cookie nick SPC_U=${saved.spcU} (${snap.cookies.length} cookie) vào Bể Cookie! Tổng bể: ${saved.totalCount}.`;

    if (closeAfter) {
      this.closeWindow();
    }
    return { ...this.getStatus(), saved };
  }
}

export const shopeeVerifyManager = new ShopeeVerifySessionManager();

// ============================================================================
// MULTI-ACCOUNT SHOPEE SG MANAGER (1 ISOLATED BROWSER PROFILE PER ACCOUNT!)
// ============================================================================
const ACCOUNT_CDP_BASE_PORT = 19220;
const activeAccountWindows = new Map(); // accId -> { proc, port, open, note, captured, watcherToken }

async function ensureShopeeAccountsTable(db) {
  await db.run(`
    CREATE TABLE IF NOT EXISTS shopee_cookie_accounts (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      username TEXT DEFAULT '',
      password TEXT DEFAULT '',
      proxy TEXT DEFAULT '',
      pool TEXT DEFAULT 'storefront',
      spc_u TEXT DEFAULT '',
      cookie_header TEXT DEFAULT '',
      cookies_json TEXT DEFAULT '',
      cookie_count INTEGER DEFAULT 0,
      status TEXT DEFAULT 'pending',
      status_note TEXT DEFAULT '',
      last_sync_at BIGINT DEFAULT 0,
      created_at BIGINT NOT NULL
    )
  `);
  try {
    await db.run(`ALTER TABLE shopee_cookie_accounts ADD COLUMN cookies_json TEXT DEFAULT ''`);
  } catch (_) {}
}

export async function isCdpPortAlive(port, timeoutMs = 800) {
  if (!port) return false;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return r.ok;
  } catch (_) {
    return false;
  }
}

async function closeBrowserViaCdp(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1200) });
    if (!r.ok) return;
    const v = await r.json();
    if (v?.webSocketDebuggerUrl) {
      await cdpCallOnce(v.webSocketDebuggerUrl, 'Browser.close', {}, 2500).catch(() => {});
    }
  } catch (_) {}
}

function allocateAccountCdpPort() {
  const used = new Set();
  for (const w of activeAccountWindows.values()) {
    if (w && w.open && w.port) used.add(w.port);
  }
  for (let p = ACCOUNT_CDP_BASE_PORT; p < ACCOUNT_CDP_BASE_PORT + 40; p++) {
    if (!used.has(p)) return p;
  }
  return ACCOUNT_CDP_BASE_PORT;
}

async function readShopeeCookiesOnPort(port) {
  const resp = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(2200),
  });
  if (!resp.ok) throw new Error('Cửa sổ trình duyệt của tài khoản này chưa sẵn sàng hoặc đã đóng.');
  const targets = await resp.json();
  const pages = (Array.isArray(targets) ? targets : []).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  const shopeePage = pages.find((p) => /shopee\.sg/i.test(String(p.url || ''))) || pages[0];
  if (!shopeePage) throw new Error('Không tìm thấy tab shopee.sg trong cửa sổ tài khoản.');

  const res = await cdpCallOnce(shopeePage.webSocketDebuggerUrl, 'Network.getAllCookies', {}, 6000);
  const allCookies = Array.isArray(res?.cookies) ? res.cookies : [];
  const sgCookies = allCookies.filter((c) => /shopee\.sg$/i.test(String(c.domain || '').replace(/^\./, '')));
  const header = sgCookies.map((c) => `${c.name}=${c.value}`).join('; ');
  return {
    url: String(shopeePage.url || ''),
    cookies: sgCookies,
    header,
    spcU: extractSpcU(header),
    spcSt: extractCookieField(header, 'SPC_ST'),
    csrf: extractCookieField(header, 'csrftoken'),
  };
}

export async function listShopeeAccounts(db) {
  await ensureShopeeAccountsTable(db);
  const rows = await db.all(`SELECT * FROM shopee_cookie_accounts ORDER BY created_at ASC`);
  const checked = await Promise.all(
    rows.map(async (r) => {
      const win = activeAccountWindows.get(r.id);
      let isOpen = false;
      if (win && win.port) {
        const procAlive = Boolean(win.proc && win.proc.exitCode === null);
        // Edge/Chrome on Windows often hands off from launcher process to a sibling process while keeping CDP port alive!
        const cdpAlive = await isCdpPortAlive(win.port, 700);
        const recentlyOpened = Date.now() - Number(win.openedAt || 0) < 6000;
        isOpen = procAlive || cdpAlive || recentlyOpened;
        if (!isOpen) activeAccountWindows.delete(r.id);
      }
      return {
        ...r,
        has_cookie: Boolean(r.cookie_header && r.cookie_count > 0),
        browser_open: isOpen,
        live_note: isOpen && win?.note ? win.note : '',
      };
    })
  );
  return checked;
}

export async function createShopeeAccount(db, input = {}) {
  await ensureShopeeAccountsTable(db);
  const now = Date.now();
  const id = 'sgacc_' + crypto.randomUUID().slice(0, 8);
  const label = String(input.label || input.username || `Nick SG #${Math.floor(Math.random() * 900 + 100)}`).trim();
  const username = String(input.username || '').trim();
  const password = String(input.password || '').trim();
  const proxy = normalizeProxyString(input.proxy || '');
  const pool = input.pool === 'affiliate' ? 'affiliate' : 'storefront';
  const rawCookie = String(input.cookie_header || input.cookies_json || '').trim();
  const norm = rawCookie ? normalizeShopeeCookieHeader(rawCookie) : { header: '', count: 0, cookiesJson: '' };
  const spcU = norm.header ? extractSpcU(norm.header) : '';
  const status = norm.header ? 'active' : 'pending';
  const statusNote = norm.header
    ? `✓ Đã nạp ${norm.count} cookie${norm.cookiesJson ? ' JSON Web' : ''}${spcU ? ` (SPC_U=${spcU})` : ''}`
    : 'Chưa lấy Cookie — bấm "Mở trình duyệt" để đăng nhập';

  await db.run(
    `INSERT INTO shopee_cookie_accounts
     (id, label, username, password, proxy, pool, spc_u, cookie_header, cookies_json, cookie_count, status, status_note, last_sync_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, label, username, password, proxy, pool, spcU, norm.header, norm.cookiesJson || '', norm.count, status, statusNote, norm.header ? now : 0, now]
  );

  if (norm.header) {
    await pushLiveShopeeCookieToDb(db, { cookieHeader: norm.header, proxy, pool }).catch(() => {});
  }
  return db.get(`SELECT * FROM shopee_cookie_accounts WHERE id = ?`, [id]);
}

export async function bulkImportShopeeAccounts(db, bulkText = '', defaultPool = 'storefront') {
  await ensureShopeeAccountsTable(db);
  const lines = String(bulkText || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('#'));
  if (!lines.length) throw new Error('Chưa nhập dòng tài khoản nào.');

  const created = [];
  for (let i = 0; i < lines.length; i++) {
    const parts = lines[i].split('|').map((s) => s.trim());
    let label = '';
    let username = '';
    let password = '';
    let proxy = '';

    if (parts.length >= 4) {
      [label, username, password, proxy] = parts;
    } else if (parts.length === 3) {
      [username, password, proxy] = parts;
      label = username || `Nick SG #${i + 1}`;
    } else if (parts.length === 2) {
      // Either `username|password` or `label|ip:port...`
      if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+/.test(parts[1])) {
        [label, proxy] = parts;
      } else {
        [username, password] = parts;
        label = username;
      }
    } else {
      label = parts[0];
      username = parts[0];
    }

    const row = await createShopeeAccount(db, {
      label: label || `Nick SG #${i + 1}`,
      username,
      password,
      proxy,
      pool: defaultPool,
    });
    created.push(row);
  }
  return { ok: true, count: created.length, accounts: created };
}

export async function updateShopeeAccount(db, id, patch = {}) {
  await ensureShopeeAccountsTable(db);
  const cur = await db.get(`SELECT * FROM shopee_cookie_accounts WHERE id = ?`, [id]);
  if (!cur) throw new Error('Không tìm thấy tài khoản.');
  const label = patch.label !== undefined ? String(patch.label).trim() || cur.label : cur.label;
  const username = patch.username !== undefined ? String(patch.username).trim() : cur.username;
  const password = patch.password !== undefined ? String(patch.password).trim() : cur.password;
  const proxy = patch.proxy !== undefined ? normalizeProxyString(patch.proxy) : cur.proxy;
  const pool = patch.pool !== undefined ? (patch.pool === 'affiliate' ? 'affiliate' : 'storefront') : cur.pool;

  let cookieHeader = cur.cookie_header || '';
  let cookiesJson = cur.cookies_json || '';
  let cookieCount = Number(cur.cookie_count || 0);
  let spcU = cur.spc_u || '';
  let status = cur.status || 'pending';
  let statusNote = cur.status_note || '';
  let lastSyncAt = Number(cur.last_sync_at || 0);

  const incomingCookie = patch.cookie_header !== undefined ? patch.cookie_header : patch.cookies_json;
  if (incomingCookie !== undefined && String(incomingCookie).trim()) {
    const norm = normalizeShopeeCookieHeader(incomingCookie);
    if (!norm.header) throw new Error('Cookie Web không hợp lệ.');
    cookieHeader = norm.header;
    cookiesJson = norm.cookiesJson || '';
    cookieCount = norm.count;
    spcU = extractSpcU(norm.header) || spcU;
    status = 'active';
    lastSyncAt = Date.now();
    statusNote = `✓ Đã nạp ${cookieCount} ${cookiesJson ? 'JSON Cookie Web' : 'Cookie Web'}${spcU ? ` (SPC_U=${spcU})` : ''}`;
  }

  await db.run(
    `UPDATE shopee_cookie_accounts
     SET label = ?, username = ?, password = ?, proxy = ?, pool = ?,
         spc_u = ?, cookie_header = ?, cookies_json = ?, cookie_count = ?, status = ?, status_note = ?, last_sync_at = ?
     WHERE id = ?`,
    [label, username, password, proxy, pool, spcU, cookieHeader, cookiesJson, cookieCount, status, statusNote, lastSyncAt, id]
  );

  // Sync updated cookie/proxy into Cookie Pool automatically
  if (cookieHeader) {
    await pushLiveShopeeCookieToDb(db, { cookieHeader, proxy, pool }).catch(() => {});
  }
  return db.get(`SELECT * FROM shopee_cookie_accounts WHERE id = ?`, [id]);
}

export async function deleteShopeeAccount(db, id, dataDir = '') {
  await ensureShopeeAccountsTable(db);
  const win = activeAccountWindows.get(id);
  if (win) {
    win.watcherToken++;
    try { if (win.proc) win.proc.kill(); } catch (_) {}
    try { if (win.proxyBridge) win.proxyBridge.close(); } catch (_) {}
    activeAccountWindows.delete(id);
  }
  await db.run(`DELETE FROM shopee_cookie_accounts WHERE id = ?`, [id]);
  if (dataDir) {
    try {
      const pDir = path.join(dataDir, 'shopee-accounts', id);
      if (fs.existsSync(pDir)) fs.rmSync(pDir, { recursive: true, force: true });
    } catch (_) {}
  }
  return { ok: true, id };
}

export async function openShopeeAccountBrowser({ db, dataDir, id, targetUrl = '' }) {
  await ensureShopeeAccountsTable(db);
  const acc = await db.get(`SELECT * FROM shopee_cookie_accounts WHERE id = ?`, [id]);
  if (!acc) throw new Error('Không tìm thấy tài khoản.');

  const bin = detectBrowserBinary();
  if (!bin) throw new Error('Không tìm thấy Microsoft Edge hoặc Google Chrome trên máy.');

  // Close existing window for this same account if open
  const prev = activeAccountWindows.get(id);
  if (prev) {
    prev.watcherToken++;
    try { if (prev.proc) prev.proc.kill(); } catch (_) {}
    try { if (prev.proxyBridge) prev.proxyBridge.close(); } catch (_) {}
    activeAccountWindows.delete(id);
  }

  const port = allocateAccountCdpPort();
  const profileDir = path.join(dataDir, 'shopee-accounts', id);
  fs.mkdirSync(profileDir, { recursive: true });

  const openUrl =
    targetUrl ||
    (acc.pool === 'affiliate' ? 'https://affiliate.shopee.sg/' : 'https://shopee.sg/search?keyword=organizer');
  const hasCookieToInject = Boolean(acc.cookie_header && String(acc.cookie_header).trim());
  const proxyBridge = await prepareBrowserProxyFlag(acc.proxy || '');

  const args = [
    '--new-window',
    `--remote-debugging-port=${port}`,
    '--remote-allow-origins=*',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1180,820',
  ];
  if (proxyBridge.proxyFlag) {
    args.push(`--proxy-server=${proxyBridge.proxyFlag}`);
  }
  // Open about:blank first when injecting web cookies so cookies are active BEFORE first shopee.sg request!
  args.push(hasCookieToInject ? 'about:blank' : openUrl);

  const proc = spawn(bin, args, { detached: false, stdio: 'ignore' });
  const proxySuffix = proxyBridge.displayHost
    ? ` qua Proxy ${proxyBridge.displayHost}${proxyBridge.hasAuthBridge ? ' (tự xác thực, trùng IP 100%!)' : ''}`
    : ' (⚠️ chưa gắn Proxy — nên gắn Proxy cùng IP cào để tránh Shopee 418!)';
  const winState = {
    proc,
    port,
    proxyBridge,
    open: true,
    openedAt: Date.now(),
    captured: false,
    note: hasCookieToInject
      ? `Đang nạp Cookie Web & mở "${acc.label}"${proxySuffix}...`
      : `Đã mở cửa sổ riêng cho "${acc.label}"${proxySuffix} — đăng nhập / giải xác minh xong bấm "📥 Lấy Cookie".`,
    watcherToken: Date.now(),
  };
  activeAccountWindows.set(id, winState);

  proc.on('exit', async () => {
    // Wait briefly and check CDP port: Edge/Chrome launcher may hand off window to sibling process while port stays live!
    await sleep(1200);
    const cur = activeAccountWindows.get(id);
    if (cur !== winState) return;
    const stillAlive = await isCdpPortAlive(port, 900);
    if (!stillAlive) {
      cur.open = false;
      try { if (cur.proxyBridge) cur.proxyBridge.close(); } catch (_) {}
      activeAccountWindows.delete(id);
    }
  });

  // If account already has web cookies, inject them via CDP before navigating to shopee.sg!
  if (hasCookieToInject) {
    (async () => {
      try {
        const deadline = Date.now() + 14000;
        let wsUrl = '';
        while (Date.now() < deadline && activeAccountWindows.get(id) === winState) {
          await sleep(250);
          try {
            const lr = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1200) });
            if (lr.ok) {
              const targets = await lr.json();
              const pg = (Array.isArray(targets) ? targets : []).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
              if (pg) { wsUrl = pg.webSocketDebuggerUrl; break; }
            }
          } catch (_) {}
        }
        if (wsUrl) {
          let cookiesToSet = [];
          if (acc.cookies_json && String(acc.cookies_json).trim().startsWith('[')) {
            try {
              const parsedFull = parseUniversalCookies(acc.cookies_json, openUrl);
              cookiesToSet = parsedFull.cookies || [];
            } catch (_) {}
          }
          if (!cookiesToSet.length) {
            const parsed = parseUniversalCookies(acc.cookie_header, openUrl);
            cookiesToSet = (parsed.cookies || []).map((c) => ({
              ...c,
              domain: c.domain || '.shopee.sg',
              path: c.path || '/',
              secure: c.secure !== false,
            }));
          }
          // Batch inject via CDP Network.setCookies on single WebSocket
          const WS = globalThis.WebSocket;
          await new Promise((resolve) => {
            const ws = new WS(wsUrl);
            const timer = setTimeout(() => { try { ws.close(); } catch (_) {} resolve(); }, 8000);
            ws.addEventListener('open', () => {
              ws.send(JSON.stringify({ id: 1, method: 'Network.enable', params: {} }));
              ws.send(JSON.stringify({ id: 2, method: 'Network.setCookies', params: { cookies: cookiesToSet } }));
              ws.send(JSON.stringify({ id: 3, method: 'Page.navigate', params: { url: openUrl } }));
            });
            ws.addEventListener('message', (ev) => {
              try {
                const m = JSON.parse(String(ev.data || '{}'));
                if (m.id === 3) {
                  clearTimeout(timer);
                  try { ws.close(); } catch (_) {}
                  resolve();
                }
              } catch (_) {}
            });
            ws.addEventListener('error', () => { clearTimeout(timer); resolve(); });
          });
          winState.note = `✓ Đã tự đăng nhập "${acc.label}" bằng ${cookiesToSet.length} Cookie Web → nếu cần xác minh hãy giải rồi bấm "📥 Lấy Cookie"!`;
        }
      } catch (_) {}
    })();
  }

  // Passive human-in-the-loop watcher: auto-captures ONLY after user completes login/verification (real SPC_U + SPC_ST!)
  const myToken = winState.watcherToken;
  (async () => {
    let initialSpcSt = '';
    let sawChallenge = false;
    let missCount = 0;
    const deadline = Date.now() + 300000;
    await sleep(3000);
    while (activeAccountWindows.get(id)?.watcherToken === myToken && Date.now() < deadline) {
      try {
        const snap = await readShopeeCookiesOnPort(port);
        missCount = 0;
        if (!initialSpcSt && snap.spcSt) initialSpcSt = snap.spcSt;
        const isChallenge = /\/verify|\/buyer\/login|captcha|security/i.test(snap.url);
        if (isChallenge) {
          sawChallenge = true;
          winState.note = `Đang chờ bạn hoàn tất đăng nhập / xác minh cho "${acc.label}"...`;
        } else if (snap.spcSt && snap.spcU && snap.csrf) {
          const refreshed = Boolean(initialSpcSt && snap.spcSt !== initialSpcSt);
          if (sawChallenge || refreshed) {
            await captureShopeeAccountCookie({ db, id, closeAfter: true });
            return;
          }
        }
      } catch (_) {
        missCount++;
        if (missCount >= 4 && !(await isCdpPortAlive(port, 700))) {
          if (activeAccountWindows.get(id)?.watcherToken === myToken) {
            try { if (winState.proxyBridge) winState.proxyBridge.close(); } catch (_) {}
            activeAccountWindows.delete(id);
          }
          return;
        }
      }
      await sleep(1800);
    }
  })();

  return { ok: true, id, port, note: winState.note };
}

export async function captureShopeeAccountCookie({ db, id, closeAfter = true }) {
  await ensureShopeeAccountsTable(db);
  const acc = await db.get(`SELECT * FROM shopee_cookie_accounts WHERE id = ?`, [id]);
  if (!acc) throw new Error('Không tìm thấy tài khoản.');
  const win = activeAccountWindows.get(id);
  const portAlive = win && win.port ? await isCdpPortAlive(win.port, 1200) : false;
  if (!win || !portAlive) {
    if (win) activeAccountWindows.delete(id);
    throw new Error(
      `Cửa sổ trình duyệt của "${acc.label}" chưa mở (hoặc đã đóng). Hãy bấm nút "${acc.cookie_header ? '🔑 Mở bằng Cookie' : '🌐 Mở đăng nhập'}" trước, sau khi vào Shopee.sg / xác minh xong mới bấm "📥 Lấy Cookie"!`
    );
  }

  const snap = await readShopeeCookiesOnPort(win.port);
  if (!snap.header || snap.cookies.length < 2) {
    throw new Error('Chưa đọc được Cookie shopee.sg. Hãy đảm bảo cửa sổ đang mở trang shopee.sg.');
  }
  if (!snap.spcU || !snap.spcSt) {
    throw new Error(
      'Tài khoản trên cửa sổ chưa đăng nhập (chỉ thấy cookie khách, thiếu SPC_U / SPC_ST). Hãy đăng nhập tài khoản Shopee SG xong rồi bấm "📥 Lấy Cookie" lại!'
    );
  }

  const pushed = await pushLiveShopeeCookieToDb(db, {
    cookieHeader: snap.header,
    proxy: acc.proxy || '',
    pool: acc.pool || 'storefront',
  });

  const now = Date.now();
  const spcU = snap.spcU || pushed.spcU || acc.spc_u || '';
  const capturedJson = JSON.stringify(
    snap.cookies.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path || '/',
      secure: Boolean(c.secure),
      httpOnly: Boolean(c.httpOnly),
      sameSite: c.sameSite || undefined,
      expirationDate: c.expires && c.expires > 0 ? c.expires : undefined,
    }))
  );
  const note = `✓ Đã lấy ${snap.cookies.length} cookie (SPC_U=${spcU || '?'}) & tự đẩy vào Bể ${acc.pool === 'affiliate' ? 'Affiliate' : 'Cào SP'}!`;
  await db.run(
    `UPDATE shopee_cookie_accounts
     SET spc_u = ?, cookie_header = ?, cookies_json = ?, cookie_count = ?, status = 'active', status_note = ?, last_sync_at = ?
     WHERE id = ?`,
    [spcU, snap.header, capturedJson, snap.cookies.length, note, now, id]
  );

  win.captured = true;
  win.note = note;
  if (closeAfter) {
    win.watcherToken++;
    await closeBrowserViaCdp(win.port);
    try { if (win.proc && win.proc.exitCode === null) win.proc.kill(); } catch (_) {}
    try { if (win.proxyBridge) win.proxyBridge.close(); } catch (_) {}
    activeAccountWindows.delete(id);
  }

  const updated = await db.get(`SELECT * FROM shopee_cookie_accounts WHERE id = ?`, [id]);
  return { ok: true, account: updated, pushed, note };
}

export async function syncAllAccountsToPool(db) {
  await ensureShopeeAccountsTable(db);
  const rows = await db.all(
    `SELECT * FROM shopee_cookie_accounts WHERE COALESCE(cookie_header, '') <> '' ORDER BY created_at ASC`
  );
  if (!rows.length) {
    throw new Error('Chưa có tài khoản nào đã lấy Cookie để đồng bộ.');
  }
  let synced = 0;
  let lastTotal = 0;
  for (const acc of rows) {
    const r = await pushLiveShopeeCookieToDb(db, {
      cookieHeader: acc.cookie_header,
      proxy: acc.proxy || '',
      pool: acc.pool || 'storefront',
    });
    synced++;
    lastTotal = r.totalCount;
  }
  return { ok: true, synced, totalPoolCount: lastTotal };
}

function isAccountRecordObj(x) {
  return Boolean(
    x &&
      typeof x === 'object' &&
      !Array.isArray(x) &&
      (Array.isArray(x.cookies) || typeof x.cookie === 'string' || typeof x.cookie_header === 'string')
  );
}

function expandRawJsonToImportItems(rawText, { fallbackLabel = '', fallbackProxy = '', fallbackPool = 'storefront' } = {}) {
  const cleaned = String(rawText || '').replace(/^\uFEFF/, '').trim();
  if (!cleaned) return [];

  let parsed = null;
  if (cleaned.startsWith('[') || cleaned.startsWith('{')) {
    try {
      parsed = JSON.parse(cleaned.replace(/,\s*([}\]])/g, '$1'));
    } catch (_) {}
  }

  // Case 1: Array of account objects: [{ username, cookie, proxy }, ...] (e.g. users_*.json)
  if (Array.isArray(parsed) && parsed.length > 0 && parsed.every(isAccountRecordObj)) {
    return parsed.map((acc, idx) => {
      const uname = String(acc.username || acc.email || '').trim();
      const lbl = String(acc.label || acc.name || uname || fallbackLabel || `Nick JSON #${idx + 1}`).trim();
      const rawCk = Array.isArray(acc.cookies)
        ? JSON.stringify(acc.cookies)
        : String(acc.cookie ?? acc.cookie_header ?? '').trim();
      return {
        label: lbl,
        username: uname,
        password: String(acc.password || '').trim(),
        proxy: normalizeProxyString(acc.proxy || fallbackProxy || ''),
        pool: acc.pool === 'affiliate' ? 'affiliate' : fallbackPool === 'affiliate' ? 'affiliate' : 'storefront',
        raw: rawCk,
      };
    });
  }

  // Case 2: Wrapper object { accounts: [...] } or { users: [...] }
  const wrappedList = Array.isArray(parsed?.accounts)
    ? parsed.accounts
    : Array.isArray(parsed?.users)
    ? parsed.users
    : null;
  if (wrappedList && wrappedList.length > 0 && wrappedList.every(isAccountRecordObj)) {
    return wrappedList.map((acc, idx) => {
      const uname = String(acc.username || acc.email || '').trim();
      const lbl = String(acc.label || acc.name || uname || fallbackLabel || `Nick JSON #${idx + 1}`).trim();
      const rawCk = Array.isArray(acc.cookies)
        ? JSON.stringify(acc.cookies)
        : String(acc.cookie ?? acc.cookie_header ?? '').trim();
      return {
        label: lbl,
        username: uname,
        password: String(acc.password || '').trim(),
        proxy: normalizeProxyString(acc.proxy || fallbackProxy || ''),
        pool: acc.pool === 'affiliate' ? 'affiliate' : fallbackPool === 'affiliate' ? 'affiliate' : 'storefront',
        raw: rawCk,
      };
    });
  }

  // Case 3: Single account object { username, cookie, proxy }
  if (isAccountRecordObj(parsed) && (typeof parsed.cookie === 'string' || typeof parsed.cookie_header === 'string' || parsed.proxy || parsed.username)) {
    const uname = String(parsed.username || parsed.email || '').trim();
    const lbl = String(parsed.label || parsed.name || uname || fallbackLabel || '').trim();
    const rawCk = Array.isArray(parsed.cookies)
      ? JSON.stringify(parsed.cookies)
      : String(parsed.cookie ?? parsed.cookie_header ?? '').trim();
    return [
      {
        label: lbl,
        username: uname,
        password: String(parsed.password || '').trim(),
        proxy: normalizeProxyString(parsed.proxy || fallbackProxy || ''),
        pool: parsed.pool === 'affiliate' ? 'affiliate' : fallbackPool === 'affiliate' ? 'affiliate' : 'storefront',
        raw: rawCk,
      },
    ];
  }

  // Case 4: Standard single-account Cookie-Editor / J2Team / Key-Value JSON or Cookie header
  return [
    {
      label: String(fallbackLabel || '').trim(),
      username: '',
      password: '',
      proxy: normalizeProxyString(fallbackProxy || ''),
      pool: fallbackPool === 'affiliate' ? 'affiliate' : 'storefront',
      raw: cleaned,
    },
  ];
}

export async function importShopeeJsonEntries(db, { entries = [], rawJson = '', label = '', proxy = '', pool = 'storefront' }) {
  await ensureShopeeAccountsTable(db);
  const itemsToImport = [];

  if (Array.isArray(entries) && entries.length > 0) {
    for (const e of entries) {
      if (!e || !e.raw) continue;
      const expanded = expandRawJsonToImportItems(String(e.raw), {
        fallbackLabel: String(e.label || '').trim(),
        fallbackProxy: String(e.proxy || proxy || '').trim(),
        fallbackPool: e.pool === 'affiliate' ? 'affiliate' : pool === 'affiliate' ? 'affiliate' : 'storefront',
      });
      itemsToImport.push(...expanded);
    }
  } else if (String(rawJson || '').trim()) {
    const expanded = expandRawJsonToImportItems(String(rawJson), {
      fallbackLabel: String(label || '').trim(),
      fallbackProxy: String(proxy || '').trim(),
      fallbackPool: pool === 'affiliate' ? 'affiliate' : 'storefront',
    });
    itemsToImport.push(...expanded);
  }

  if (!itemsToImport.length) {
    throw new Error('Chưa có nội dung JSON Cookie Web nào để nhập.');
  }

  const existing = await db.all(`SELECT id, spc_u, label, username FROM shopee_cookie_accounts`);
  const bySpcU = new Map(existing.filter((r) => r.spc_u).map((r) => [String(r.spc_u), r]));

  const results = [];
  let createdCount = 0;
  let updatedCount = 0;
  let withProxyCount = 0;

  for (let i = 0; i < itemsToImport.length; i++) {
    const item = itemsToImport[i];
    const norm = normalizeShopeeCookieHeader(item.raw);
    if (!norm.header) continue;
    const effectiveProxy = normalizeProxyString(item.proxy || norm.proxy || '');
    if (effectiveProxy) withProxyCount++;
    const spcU = extractSpcU(norm.header);
    const inferredPool =
      item.pool === 'affiliate' || /affiliate\.shopee\.sg/i.test(norm.targetUrl || '')
        ? 'affiliate'
        : 'storefront';

    if (spcU && bySpcU.has(spcU)) {
      const hit = bySpcU.get(spcU);
      const upd = await updateShopeeAccount(db, hit.id, {
        label: item.label || hit.label,
        username: item.username || hit.username || undefined,
        password: item.password || undefined,
        proxy: effectiveProxy || undefined,
        pool: inferredPool,
        cookies_json: item.raw,
      });
      updatedCount++;
      results.push({ action: 'updated', account: upd });
    } else {
      const autoLabel = item.label || (spcU ? `Nick JSON (${spcU})` : `Nick JSON #${existing.length + createdCount + 1}`);
      const cr = await createShopeeAccount(db, {
        label: autoLabel,
        username: item.username || '',
        password: item.password || '',
        proxy: effectiveProxy,
        pool: inferredPool,
        cookies_json: item.raw,
      });
      if (spcU) bySpcU.set(spcU, cr);
      createdCount++;
      results.push({ action: 'created', account: cr });
    }
  }

  if (!results.length) {
    throw new Error('Không tìm thấy Cookie Shopee SG hợp lệ nào trong JSON đã nhập.');
  }

  return {
    ok: true,
    total: results.length,
    createdCount,
    updatedCount,
    withProxyCount,
    accounts: results.map((r) => r.account),
    firstAccountId: results[0]?.account?.id || '',
  };
}

export async function importExistingPoolToAccounts(db) {
  await ensureShopeeAccountsTable(db);
  const resCfg = await getScraperResources(db);
  const existing = await db.all(`SELECT spc_u, cookie_header FROM shopee_cookie_accounts`);
  const existingSpcU = new Set(existing.map((r) => String(r.spc_u || '')).filter(Boolean));
  const existingHeaders = new Set(existing.map((r) => String(r.cookie_header || '').trim()).filter(Boolean));

  const poolsToScan = [
    { pool: 'storefront', text: resCfg.pools?.storefrontPoolText || '' },
    { pool: 'affiliate', text: resCfg.pools?.affiliatePoolText || '' },
  ];

  let imported = 0;
  let idx = existing.length;
  for (const { pool, text } of poolsToScan) {
    const lines = String(text || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && !s.startsWith('#'));
    for (const line of lines) {
      const norm = normalizeShopeeCookieHeader(line);
      if (!norm.header) continue;
      const spcU = extractSpcU(norm.header);
      if ((spcU && existingSpcU.has(spcU)) || existingHeaders.has(norm.header)) continue;
      idx++;
      const label = spcU ? `Nick SG #${idx} (${spcU})` : `Nick SG #${idx}`;
      await createShopeeAccount(db, {
        label,
        proxy: norm.proxy || '',
        pool,
        cookie_header: norm.header,
      });
      if (spcU) existingSpcU.add(spcU);
      existingHeaders.add(norm.header);
      imported++;
    }
  }
  return { ok: true, imported };
}

/**
 * 1-Click Storefront Cookie|Proxy Pool Health Check (100% safe — NEVER sends mismatched-IP requests to shopee.sg).
 * Checks every line in parallel for:
 *  - Essential session tokens (`SPC_U`, `SPC_ST`, `csrftoken`)
 *  - Captcha verification certificate (`AC_CERT_D` — critical to avoid Shopee SG gate 418!)
 *  - Proxy connectivity, latency (ms), exit IP & country via lightweight ip-api.com probe
 */
export async function checkStorefrontCookieProxyPool(rawPoolText) {
  const lines = String(rawPoolText || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('#'));

  if (!lines.length) {
    return {
      ok: true,
      total: 0,
      readyCount: 0,
      warnNoCertCount: 0,
      warnNoProxyCount: 0,
      deadCount: 0,
      withProxyCount: 0,
      withCertCount: 0,
      results: [],
    };
  }

  const parsedLines = lines.map((line, idx) => {
    const norm = normalizeShopeeCookieHeader(line);
    const header = norm.header || '';
    const proxy = norm.proxy || '';
    let proxyHost = '';
    if (proxy) {
      try {
        const u = new URL(proxy);
        proxyHost = `${u.hostname}:${u.port || '80'}`;
      } catch (_) {
        proxyHost = proxy.slice(0, 40);
      }
    }
    return {
      index: idx + 1,
      rawLine: line,
      spcU: extractSpcU(header) || '(guest)',
      hasSpcSt: Boolean(extractCookieField(header, 'SPC_ST')),
      hasCsrf: Boolean(extractCookieField(header, 'csrftoken')),
      hasAcCertD: Boolean(extractCookieField(header, 'AC_CERT_D')),
      cookieCount: norm.count || 0,
      hasProxy: Boolean(proxy),
      proxy,
      proxyHost,
    };
  });

  const anyHasProxy = parsedLines.some((p) => p.hasProxy);
  const results = new Array(parsedLines.length);
  let cursor = 0;
  const CONC = Math.min(8, parsedLines.length);

  await Promise.all(
    Array.from({ length: CONC }, async () => {
      while (cursor < parsedLines.length) {
        const i = cursor++;
        const p = parsedLines[i];
        let proxyAlive = !p.hasProxy;
        let latencyMs = 0;
        let exitIp = '';
        let countryCode = '';
        let proxyError = '';

        if (p.hasProxy) {
          const t0 = Date.now();
          try {
            const resp = await requestViaOptionalProxy(
              'http://ip-api.com/json?fields=status,countryCode,query',
              { method: 'GET', proxy: p.proxy, timeoutMs: 6500 }
            );
            latencyMs = Date.now() - t0;
            if (resp.ok) {
              proxyAlive = true;
              try {
                const j = JSON.parse(resp.text);
                exitIp = String(j?.query || '');
                countryCode = String(j?.countryCode || '');
              } catch (_) {}
            } else {
              proxyAlive = false;
              proxyError = `HTTP ${resp.status}`;
            }
          } catch (e) {
            latencyMs = Date.now() - t0;
            proxyAlive = false;
            proxyError = String(e?.message || 'Timeout').slice(0, 70);
          }
        }

        let status = 'ready';
        let note = '';
        if (!p.hasSpcSt || p.cookieCount < 2) {
          status = 'dead';
          note = 'Thiếu SPC_ST (cookie chưa đăng nhập hoặc bị cắt)';
        } else if (p.hasProxy && !proxyAlive) {
          status = 'dead';
          note = `Proxy chết / timeout (${proxyError || 'không kết nối được'})`;
        } else if (anyHasProxy && !p.hasProxy) {
          status = 'warn_no_proxy';
          note = 'Không gắn Proxy (sẽ tự bị bỏ qua khi chạy để tránh lệch IP 418)';
        } else if (!p.hasAcCertD) {
          status = 'warn_no_cert';
          note = 'Thiếu AC_CERT_D (chưa qua Captcha — dễ dính 418 nếu cào mạnh)';
        } else {
          status = 'ready';
          note = p.hasProxy
            ? `Sẵn sàng · AC_CERT_D OK · Proxy ${latencyMs}ms${exitIp ? ` (${exitIp} ${countryCode})` : ''}`
            : 'Sẵn sàng · AC_CERT_D OK (IP máy)';
        }

        results[i] = {
          index: p.index,
          spcU: p.spcU,
          cookieCount: p.cookieCount,
          hasSpcSt: p.hasSpcSt,
          hasCsrf: p.hasCsrf,
          hasAcCertD: p.hasAcCertD,
          hasProxy: p.hasProxy,
          proxyHost: p.proxyHost,
          proxyAlive,
          latencyMs,
          exitIp,
          countryCode,
          status,
          note,
        };
      }
    })
  );

  return {
    ok: true,
    total: results.length,
    readyCount: results.filter((r) => r.status === 'ready').length,
    warnNoCertCount: results.filter((r) => r.status === 'warn_no_cert').length,
    warnNoProxyCount: results.filter((r) => r.status === 'warn_no_proxy').length,
    deadCount: results.filter((r) => r.status === 'dead').length,
    withProxyCount: results.filter((r) => r.hasProxy).length,
    withCertCount: results.filter((r) => r.hasAcCertD).length,
    results,
  };
}

/**
 * Live Captcha (Gate 418 / 90309999) + Shopee Session + Affiliate Commission Check per Cookie|Proxy line!
 * - Tests each line ONLY through its own assigned Proxy (skips no-proxy lines when pool uses proxies so 0 IP-mismatch 418 leaks!).
 * - Verifies BOTH Storefront Search (`partnerSearchProducts`) and Affiliate Commission (`partnerCheckCommission`).
 */
export async function checkLiveShopeeCookieCaptchaPool(db, rawPoolText = '') {
  let text = String(rawPoolText || '');
  const resCfg = await getScraperResources(db);
  if (!text.trim()) {
    text = String(resCfg.pools?.storefrontPoolText || '');
  }
  const lines = text
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('#'));

  const staticHealth = await checkStorefrontCookieProxyPool(text);
  if (!lines.length) {
    return {
      ok: true,
      total: 0,
      searchLiveCount: 0,
      captchaCount: 0,
      affLiveCount: 0,
      deadOrNoProxyCount: 0,
      results: [],
    };
  }

  const anyHasProxy = staticHealth.results.some((r) => r.hasProxy);
  const testItem = { shop_id: '1536841504', item_id: '50111797205' };
  const results = new Array(lines.length);
  let cursor = 0;
  const CONC = Math.min(3, lines.length);

  await Promise.all(
    Array.from({ length: CONC }, async () => {
      while (cursor < lines.length) {
        const idx = cursor++;
        const line = lines[idx];
        const base = staticHealth.results[idx];

        if (!base.hasSpcSt || base.cookieCount < 2) {
          results[idx] = {
            ...base,
            username: '',
            searchLive: false,
            hitCaptcha: false,
            searchNote: 'Cookie thiếu SPC_ST / lỗi định dạng',
            affLive: false,
            affNote: 'Cookie lỗi',
          };
          continue;
        }
        if (anyHasProxy && !base.hasProxy) {
          results[idx] = {
            ...base,
            username: '',
            searchLive: false,
            hitCaptcha: false,
            searchNote: 'Thiếu Proxy (bỏ qua test live để tránh lệch IP ăn 418)',
            affLive: false,
            affNote: 'Thiếu Proxy',
          };
          continue;
        }
        if (base.hasProxy && !base.proxyAlive) {
          results[idx] = {
            ...base,
            username: '',
            searchLive: false,
            hitCaptcha: false,
            searchNote: 'Proxy chết / timeout',
            affLive: false,
            affNote: 'Proxy chết',
          };
          continue;
        }

        const pipe = line.lastIndexOf('|');
        const cookieOnly = pipe > 0 ? line.slice(0, pipe).trim() : line;
        const proxyOnly = base.hasProxy && pipe > 0 ? line.slice(pipe + 1).trim() : '';

        const [username, sOut, cOut] = await Promise.all([
          (async () => {
            try {
              const r = await requestViaOptionalProxy('https://shopee.sg/api/v4/account/basic/get_account_info', {
                method: 'GET',
                proxy: proxyOnly,
                timeoutMs: 6500,
                headers: {
                  'User-Agent':
                    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
                  Accept: 'application/json',
                  Referer: 'https://shopee.sg/',
                  Cookie: cookieOnly,
                },
              });
              if (r.ok) {
                const j = JSON.parse(r.text);
                if (j?.data?.username) return String(j.data.username);
                if (j?.error) return `(hết phiên err=${j.error})`;
              }
            } catch (_) {}
            return '';
          })(),
          (async () => {
            if (!resCfg._rawPartnerKey) {
              return { ok: false, captcha: false, note: 'Chưa gắn Partner API Key' };
            }
            for (let a = 1; a <= 3; a++) {
              try {
                const sRes = await partnerSearchProducts({
                  apiKey: resCfg._rawPartnerKey,
                  baseUrl: resCfg.partnerApi.baseUrl,
                  country: 'sg',
                  keywords: ['organizer'],
                  cookies: [line],
                  maxProducts: 50,
                  checkCommission: false,
                  onlyWithCommission: false,
                });
                const cnt = (sRes.items || []).length;
                if (cnt > 0) return { ok: true, captcha: false, note: `✓ Sống (${cnt} SP)` };
                return {
                  ok: false,
                  captcha: Boolean(sRes.blocked),
                  note: sRes.blocked ? '🚨 Bị Captcha / Chặn' : '⚠️ Trả 0 SP',
                };
              } catch (e) {
                const msg = String(e?.message || e);
                if (/hệ thống đang bận|hàng đợi|vượt quá giới hạn|429/i.test(msg) && a < 3) {
                  await new Promise((r) => setTimeout(r, 2500 * a));
                  continue;
                }
                const isCap = /418|90309999|captcha/i.test(msg);
                return {
                  ok: false,
                  captcha: isCap,
                  note: isCap ? '🚨 Bị Captcha / Gate 418' : `Lỗi: ${msg.slice(0, 45)}`,
                };
              }
            }
            return { ok: false, captcha: false, note: 'API đang bận' };
          })(),
          (async () => {
            if (!resCfg._rawPartnerKey) {
              return { ok: false, note: 'Chưa gắn Partner API Key' };
            }
            for (let a = 1; a <= 3; a++) {
              try {
                const cRes = await partnerCheckCommission({
                  apiKey: resCfg._rawPartnerKey,
                  baseUrl: resCfg.partnerApi.baseUrl,
                  country: 'sg',
                  items: [testItem],
                  cookies: [line],
                });
                const checked = Number(cRes.summary?.checkedCount || 0);
                const hit = cRes.resultMap?.get(testItem.item_id);
                if (checked > 0 && hit) {
                  return { ok: true, note: `💰 Sống (HH ${hit.commission_rate}%)` };
                }
                return { ok: false, note: '⚠️ Chưa login Affiliate' };
              } catch (e) {
                const msg = String(e?.message || e);
                if (/hệ thống đang bận|hàng đợi|vượt quá giới hạn|429/i.test(msg) && a < 3) {
                  await new Promise((r) => setTimeout(r, 2500 * a));
                  continue;
                }
                const isCap = /418|90309999|captcha/i.test(msg);
                return { ok: false, note: isCap ? '🚨 Bị Captcha 418' : `Lỗi: ${msg.slice(0, 40)}` };
              }
            }
            return { ok: false, note: 'API đang bận' };
          })(),
        ]);

        results[idx] = {
          ...base,
          username,
          searchLive: sOut.ok,
          hitCaptcha: sOut.captcha,
          searchNote: sOut.note,
          affLive: cOut.ok,
          affNote: cOut.note,
        };
      }
    })
  );

  return {
    ok: true,
    total: results.length,
    searchLiveCount: results.filter((r) => r.searchLive).length,
    captchaCount: results.filter((r) => r.hitCaptcha).length,
    affLiveCount: results.filter((r) => r.affLive).length,
    deadOrNoProxyCount: results.filter((r) => !r.hasProxy || !r.proxyAlive || !r.hasSpcSt).length,
    results,
  };
}
