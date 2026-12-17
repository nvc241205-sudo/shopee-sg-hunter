/**
 * Direct Chrome/Edge Headless CDP PDP Interceptor Pool (`pdp-cdp-pool.js`)
 *
 * Fetches full Shopee SG product images (3–10 HD images) + full description directly
 * via persistent verified browser profiles + exact matching Proxy IP (`prepareBrowserProxyFlag`),
 * bypassing single-server third-party bottlenecks.
 *
 * Key design choices:
 * - Blocks heavy media/fonts/analytics (`Network.setBlockedURLs`) so PDP loads fast (~1–2s)
 *   while keeping Shopee's JS intact to generate valid signed requests.
 * - Intercepts `/api/v4/pdp/get_pc` or `/api/v4/item/get` JSON directly via `Network.getResponseBody`
 *   without waiting for full DOM rendering.
 * - Strictly respects verification gates: if a profile lands on `/verify` or returns repeated
 *   anti-bot error (`90309999`), that browser slot is cleanly paused (NEVER bypasses CAPTCHA)
 *   so remaining healthy profiles / Image API endpoints seamlessly finish the queue.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { detectChromeExecutable } from './chrome-manager.js';
import { prepareBrowserProxyFlag, normalizeShopeeCookieHeader, isCdpPortAlive } from './shopee-cookie-sync.js';
import { SG_META } from './constants.js';

const BASE_PDP_CDP_PORT = 19510;
const DESKTOP_CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

const BLOCKED_MEDIA_URLS = [
  '*.png',
  '*.jpg',
  '*.jpeg',
  '*.webp',
  '*.gif',
  '*.svg',
  '*.ico',
  '*.mp4',
  '*.webm',
  '*.woff',
  '*.woff2',
  '*.ttf',
  '*google-analytics*',
  '*googletagmanager*',
  '*facebook.net*',
  '*doubleclick*',
  '*tiktok*',
];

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

function toShopeeImageUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  return `${SG_META.imgCdn}/file/${s}`;
}

/**
 * Parse a Shopee SG `/api/v4/pdp/get_pc` or `/api/v4/item/get` JSON payload into our standard Step 4 asset format.
 */
export function parseShopeePdpJson(rawText, fallback = {}) {
  let parsed = null;
  try {
    parsed = typeof rawText === 'string' ? JSON.parse(rawText) : rawText;
  } catch (_) {
    return { ok: false, blocked: false, error: 'Invalid PDP JSON' };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, blocked: false, error: 'Empty PDP JSON' };
  }
  const errCode = Number(parsed.error || 0);
  if (errCode === 90309999 || errCode === 418 || parsed.is_customized === false && !parsed.data) {
    return { ok: false, blocked: true, error: `Shopee anti-bot / verify required (error=${errCode})` };
  }

  const item = parsed.data?.item || parsed.data?.item_basic || parsed.data || null;
  if (!item || typeof item !== 'object') {
    return { ok: false, blocked: errCode > 0, error: `Missing data.item (error=${errCode})` };
  }

  const rawImgs = [];
  if (Array.isArray(item.images)) rawImgs.push(...item.images);
  if (Array.isArray(parsed.data?.product_images?.images)) rawImgs.push(...parsed.data.product_images.images);
  if (item.image) rawImgs.push(item.image);

  const seen = new Set();
  const images = [];
  for (const img of rawImgs) {
    const url = toShopeeImageUrl(typeof img === 'string' ? img : img?.url || img?.image);
    if (url && !seen.has(url)) {
      seen.add(url);
      images.push(url);
    }
  }

  const title = String(item.title || item.name || fallback.title || '').trim();
  let description = String(item.description || '').trim();
  if (!description && Array.isArray(item.rich_text_description?.paragraph_list)) {
    description = item.rich_text_description.paragraph_list
      .map((p) => String(p?.text || '').trim())
      .filter(Boolean)
      .join('\n');
  }

  if (!images.length) {
    return { ok: false, blocked: false, error: 'PDP response has 0 images' };
  }

  return {
    ok: true,
    blocked: false,
    cached: false,
    source: 'cdp_direct',
    item_id: String(item.item_id || item.itemid || fallback.item_id || '').trim(),
    shop_id: String(item.shop_id || item.shopid || fallback.shop_id || '').trim(),
    title,
    description,
    images,
  };
}

class MinimalCdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.seq = 1;
    this.pending = new Map();
    this.listeners = new Set();
  }

  async connect(timeoutMs = 12000) {
    const WS = globalThis.WebSocket;
    if (!WS) throw new Error('Node.js thiếu global WebSocket (cần Node >= 22).');
    await new Promise((resolve, reject) => {
      const ws = new WS(this.wsUrl);
      const timer = setTimeout(() => {
        try { ws.close(); } catch (_) {}
        reject(new Error('CDP WebSocket connect timeout'));
      }, timeoutMs);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        this.ws = ws;
        resolve();
      });
      ws.addEventListener('error', (err) => {
        clearTimeout(timer);
        reject(new Error(err?.message || 'CDP WebSocket error'));
      });
      ws.addEventListener('message', (ev) => {
        let msg;
        try {
          msg = JSON.parse(String(ev.data || '{}'));
        } catch (_) {
          return;
        }
        if (msg.id && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
          else p.resolve(msg.result || {});
        } else if (msg.method) {
          for (const fn of this.listeners) {
            try { fn(msg); } catch (_) {}
          }
        }
      });
      ws.addEventListener('close', () => {
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error('CDP socket closed'));
        }
        this.pending.clear();
        this.ws = null;
      });
    });
  }

  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  send(method, params = {}, timeoutMs = 12000) {
    if (!this.ws || this.ws.readyState !== 1) {
      return Promise.reject(new Error('CDP session not connected'));
    }
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  close() {
    this.listeners.clear();
    if (this.ws) {
      try { this.ws.close(); } catch (_) {}
      this.ws = null;
    }
  }
}

class BrowserPdpSlot {
  constructor({ slotIdx, port, account, dataDir, tabsPerBrowser = 2, logFn = null }) {
    this.slotIdx = slotIdx;
    this.port = port;
    this.account = account;
    this.dataDir = dataDir;
    this.tabsPerBrowser = Math.min(4, Math.max(1, Number(tabsPerBrowser) || 2));
    this.logFn = logFn;

    this.proc = null;
    this.proxyBridge = null;
    this.tabs = []; // Array<{ session, busy }>
    this.ready = false;
    this.disabled = false;
    this.consecutiveBlocks = 0;
    this.okCount = 0;
  }

  async start() {
    const bin = detectBrowserBinary();
    if (!bin) throw new Error('Không tìm thấy Chrome/Edge trên máy.');

    // Reuse persistent account profile when available so previously verified cookies/storage match 100%!
    const profileKey = this.account.id
      ? path.join(this.dataDir, 'shopee-accounts', this.account.id)
      : path.join(
          this.dataDir,
          'pdp-pool-profiles',
          crypto.createHash('sha1').update(String(this.account.spc_u || this.account.proxy || this.slotIdx)).digest('hex').slice(0, 12)
        );
    fs.mkdirSync(profileKey, { recursive: true });

    this.proxyBridge = await prepareBrowserProxyFlag(this.account.proxy || '');

    const args = [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-sync',
      '--window-size=1280,800',
      `--remote-debugging-port=${this.port}`,
      '--remote-allow-origins=*',
      `--user-data-dir=${profileKey}`,
    ];
    if (this.proxyBridge.proxyFlag) {
      args.push(`--proxy-server=${this.proxyBridge.proxyFlag}`);
    }
    args.push('about:blank');

    this.proc = spawn(bin, args, { detached: false, windowsHide: true, stdio: 'ignore' });

    // Wait for CDP port readiness
    let targets = null;
    const deadline = Date.now() + 14000;
    while (Date.now() < deadline) {
      await sleep(250);
      try {
        const r = await fetch(`http://127.0.0.1:${this.port}/json/list`, { signal: AbortSignal.timeout(1000) });
        if (r.ok) {
          const arr = await r.json();
          if (Array.isArray(arr) && arr.some((t) => t.type === 'page' && t.webSocketDebuggerUrl)) {
            targets = arr;
            break;
          }
        }
      } catch (_) {}
    }
    if (!targets) {
      await this.close();
      throw new Error(`Không khởi động được trình duyệt CDP #${this.slotIdx + 1}`);
    }

    // Create extra tabs up to `tabsPerBrowser`
    const pageTargets = targets.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    while (pageTargets.length < this.tabsPerBrowser) {
      try {
        const tr = await fetch(`http://127.0.0.1:${this.port}/json/new?about:blank`, {
          method: 'PUT',
          signal: AbortSignal.timeout(2500),
        });
        if (tr.ok) {
          const nt = await tr.json();
          if (nt?.webSocketDebuggerUrl) pageTargets.push(nt);
          else break;
        } else break;
      } catch (_) {
        break;
      }
    }

    // Parse cookies once for injection
    const norm = normalizeShopeeCookieHeader(this.account.cookie_header || '');
    const cookieObjs = norm.header
      .split(';')
      .map((s) => s.trim())
      .filter((s) => s.includes('='))
      .map((s) => {
        const eq = s.indexOf('=');
        return {
          name: s.slice(0, eq).trim(),
          value: s.slice(eq + 1).trim(),
          domain: '.shopee.sg',
          path: '/',
          secure: true,
          url: 'https://shopee.sg',
        };
      });

    for (let i = 0; i < Math.min(pageTargets.length, this.tabsPerBrowser); i++) {
      const sess = new MinimalCdpSession(pageTargets[i].webSocketDebuggerUrl);
      await sess.connect(10000);
      await sess.send('Network.enable');
      await sess.send('Page.enable');
      await sess.send('Network.setUserAgentOverride', { userAgent: DESKTOP_CHROME_UA }).catch(() => {});
      await sess.send('Network.setBlockedURLs', { urls: BLOCKED_MEDIA_URLS }).catch(() => {});
      if (i === 0 && cookieObjs.length > 0) {
        await sess.send('Network.setCookies', { cookies: cookieObjs }).catch(() => {});
      }
      this.tabs.push({ session: sess, busy: false });
    }

    if (!this.tabs.length) {
      await this.close();
      throw new Error(`Slot #${this.slotIdx + 1} không có tab CDP khả dụng.`);
    }
    this.ready = true;
    return true;
  }

  async fetchProductOnTab(tabObj, prodUrl, fallback = {}, timeoutMs = 12000) {
    if (this.disabled || !this.ready) {
      return { ok: false, blocked: true, error: 'CDP slot disabled' };
    }
    const sess = tabObj.session;
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const done = (res) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        unsub();
        resolve(res);
      };

      const unsub = sess.onEvent(async (msg) => {
        if (settled) return;
        if (msg.method === 'Page.frameNavigated') {
          const navUrl = String(msg.params?.frame?.url || '');
          if (!msg.params?.frame?.parentId && /\/verify\/|\/buyer\/login|captcha/i.test(navUrl)) {
            this.consecutiveBlocks++;
            if (this.consecutiveBlocks >= 2 && !this.disabled) {
              this.disabled = true;
              if (typeof this.logFn === 'function') {
                this.logFn(
                  `⚠️ [CDP #${this.slotIdx + 1} ${this.account.label || ''}] Shopee SG yêu cầu xác minh (/verify) → tạm nghỉ slot này, chuyển SP sang động cơ còn lại.`,
                  'warn'
                );
              }
            }
            done({ ok: false, blocked: true, error: 'Shopee SG yêu cầu xác minh (/verify)' });
            return;
          }
        }

        if (msg.method === 'Network.responseReceived') {
          const u = String(msg.params?.response?.url || '');
          if (!/\/api\/v4\/(?:pdp\/get_pc|item\/get)\b/i.test(u)) return;
          const reqId = msg.params.requestId;
          // Brief wait for response body buffer to finish loading
          await sleep(120);
          if (settled) return;
          try {
            const bodyRes = await sess.send('Network.getResponseBody', { requestId: reqId }, 4000);
            const rawBody = bodyRes?.base64Encoded
              ? Buffer.from(bodyRes.body || '', 'base64').toString('utf8')
              : String(bodyRes?.body || '');
            const parsed = parseShopeePdpJson(rawBody, fallback);
            if (parsed.ok) {
              this.consecutiveBlocks = 0;
              this.okCount++;
              done(parsed);
            } else if (parsed.blocked) {
              this.consecutiveBlocks++;
              if (this.consecutiveBlocks >= 2 && !this.disabled) {
                this.disabled = true;
                if (typeof this.logFn === 'function') {
                  this.logFn(
                    `⚠️ [CDP #${this.slotIdx + 1} ${this.account.label || ''}] Gặp mã xác minh Shopee (90309999) → tự ngắt slot CDP này, giữ nguyên tiến độ qua động cơ khác.`,
                    'warn'
                  );
                }
              }
              done(parsed);
            }
          } catch (_) {}
        }
      });

      timer = setTimeout(() => {
        done({ ok: false, blocked: false, error: 'CDP PDP timeout' });
      }, timeoutMs);

      sess.send('Page.navigate', { url: prodUrl }, 8000).catch((e) => {
        done({ ok: false, blocked: false, error: e?.message || 'Navigate failed' });
      });
    });
  }

  async close() {
    this.ready = false;
    this.disabled = true;
    for (const t of this.tabs) {
      try { t.session.close(); } catch (_) {}
    }
    this.tabs = [];
    // Attempt graceful CDP Browser.close before killing process
    try {
      if (await isCdpPortAlive(this.port, 350)) {
        const vr = await fetch(`http://127.0.0.1:${this.port}/json/version`, { signal: AbortSignal.timeout(500) });
        if (vr.ok) {
          const vj = await vr.json();
          if (vj?.webSocketDebuggerUrl) {
            const s = new MinimalCdpSession(vj.webSocketDebuggerUrl);
            await s.connect(1000);
            await s.send('Browser.close', {}, 800).catch(() => {});
            s.close();
          }
        }
      }
    } catch (_) {}
    if (this.proc) {
      try { this.proc.kill(); } catch (_) {}
      this.proc = null;
    }
    if (this.proxyBridge) {
      try { this.proxyBridge.close(); } catch (_) {}
      this.proxyBridge = null;
    }
  }
}

export class ShopeeCdpPdpPool {
  constructor({ accounts = [], dataDir, maxBrowsers = 10, tabsPerBrowser = 2, logFn = null }) {
    this.accounts = Array.isArray(accounts) ? accounts : [];
    this.dataDir = dataDir;
    this.maxBrowsers = Math.min(20, Math.max(1, Number(maxBrowsers) || 10));
    this.tabsPerBrowser = Math.min(4, Math.max(1, Number(tabsPerBrowser) || 2));
    this.logFn = logFn;
    this.slots = [];
    this.closed = false;
  }

  async init() {
    // Only use accounts that actually have valid Cookie + Proxy (or Cookie if no proxy pairs exist)
    const withProxy = this.accounts.filter((a) => a.cookie_header && a.proxy);
    const chosen = (withProxy.length ? withProxy : this.accounts.filter((a) => a.cookie_header)).slice(
      0,
      this.maxBrowsers
    );
    if (!chosen.length) {
      return { started: 0, totalTabs: 0 };
    }

    const slotsToBoot = chosen.map(
      (account, idx) =>
        new BrowserPdpSlot({
          slotIdx: idx,
          port: BASE_PDP_CDP_PORT + idx,
          account,
          dataDir: this.dataDir,
          tabsPerBrowser: this.tabsPerBrowser,
          logFn: this.logFn,
        })
    );

    // Boot browsers in parallel batches of 4 so CPU doesn't spike on startup
    const BOOT_CHUNK = 4;
    for (let i = 0; i < slotsToBoot.length; i += BOOT_CHUNK) {
      if (this.closed) break;
      const chunk = slotsToBoot.slice(i, i + BOOT_CHUNK);
      const res = await Promise.allSettled(chunk.map((s) => s.start()));
      for (let j = 0; j < chunk.length; j++) {
        if (res[j].status === 'fulfilled') {
          this.slots.push(chunk[j]);
        } else {
          await chunk[j].close().catch(() => {});
        }
      }
    }

    const totalTabs = this.slots.reduce((sum, s) => sum + s.tabs.length, 0);
    return { started: this.slots.length, totalTabs };
  }

  getActiveSlots() {
    return this.slots.filter((s) => s.ready && !s.disabled);
  }

  getAllTabRunners() {
    const runners = [];
    for (const slot of this.slots) {
      if (!slot.ready || slot.disabled) continue;
      for (let tIdx = 0; tIdx < slot.tabs.length; tIdx++) {
        runners.push({ slot, tab: slot.tabs[tIdx], workerLabel: `CDP#${slot.slotIdx + 1}.${tIdx + 1}` });
      }
    }
    return runners;
  }

  async closeAll() {
    this.closed = true;
    const all = this.slots.splice(0, this.slots.length);
    await Promise.allSettled(all.map((s) => s.close()));
  }
}
