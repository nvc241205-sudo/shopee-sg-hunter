import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { detectChromeExecutable } from './chrome-manager.js';
import { getScraperResources, saveScraperResources } from './commission-engine.js';
import { parseUniversalCookies } from './cookie-utils.js';

const CDP_VERIFY_PORT = 19217;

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
  const raw = String(rawInput || '').trim();
  if (!raw) return { header: '', proxy: '', count: 0 };

  // Handle JSON or Netscape cookie paste gracefully
  if (raw.startsWith('[') || raw.startsWith('{') || raw.includes('\t')) {
    const parsed = parseUniversalCookies(raw, 'https://shopee.sg');
    const sgCookies = (parsed.cookies || []).filter(
      (c) => c.name && c.value !== undefined && (!c.domain || /shopee\.sg/i.test(c.domain))
    );
    const header = sgCookies.map((c) => `${c.name}=${c.value}`).join('; ');
    return { header, proxy: '', count: sgCookies.length };
  }

  // Standard header line (`k=v; k2=v2` with optional `| proxy`)
  const pipeIdx = raw.indexOf('|');
  const cookiePart = (pipeIdx >= 0 ? raw.slice(0, pipeIdx) : raw).replace(/\r?\n/g, ' ').trim();
  const proxyPart = pipeIdx >= 0 ? raw.slice(pipeIdx + 1).trim() : '';
  const pairs = cookiePart
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s && s.includes('='));
  return {
    header: pairs.join('; '),
    proxy: proxyPart,
    count: pairs.length,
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
      ? { affiliatePoolText: upserted.text }
      : { storefrontPoolText: upserted.text };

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
    this.state.open = false;
  }

  async openVerifyWindow({ db, dataDir, proxy = '', pool = 'storefront', targetUrl = 'https://shopee.sg/search?keyword=organizer' }) {
    const bin = detectBrowserBinary();
    if (!bin) {
      throw new Error('Không tìm thấy Microsoft Edge hoặc Google Chrome trên máy để mở cửa sổ xác minh Shopee.sg.');
    }

    // Close any previous verification window cleanly
    this.closeWindow();

    const profileDir = path.join(dataDir, 'shopee-verify-profile');
    fs.mkdirSync(profileDir, { recursive: true });

    const args = [
      `--remote-debugging-port=${CDP_VERIFY_PORT}`,
      '--remote-allow-origins=*',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1180,820',
    ];
    const cleanProxy = String(proxy || '').trim();
    if (cleanProxy) {
      const hostPort = cleanProxy.split(':').slice(0, 2).join(':');
      if (hostPort && !hostPort.includes(' ')) {
        args.push(`--proxy-server=${hostPort}`);
      }
    }
    args.push(targetUrl);

    const proc = spawn(bin, args, { detached: false, stdio: 'ignore' });
    this.proc = proc;
    const token = ++this.watcherToken;

    this.state = {
      open: true,
      captured: false,
      pool: pool === 'affiliate' ? 'affiliate' : 'storefront',
      proxy: cleanProxy,
      spcU: '',
      action: '',
      cookieCount: 0,
      totalPoolCount: 0,
      note: 'Đã mở cửa sổ Shopee.sg — bạn hãy tự đăng nhập / giải xác minh rồi bấm "📥 Hút Cookie vừa xác minh" (hoặc chờ tự bắt khi về trang bình thường).',
      startedAt: Date.now(),
      capturedAt: 0,
    };

    proc.on('exit', () => {
      if (this.proc === proc) {
        this.proc = null;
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
