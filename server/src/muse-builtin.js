import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { detectChromeExecutable } from './chrome-manager.js';
import { parseUniversalCookies } from './cookie-utils.js';
import { APP_ROOT_DIR } from './updater.js';

const BUILTIN_STATE_KEY = 'muse_builtin_state_v1';
const ESSENTIAL_MUSE_COOKIES = ['hatch_sess', 'hatch_gw', 'hatch_vml', 'hatch_native_auth_device'];
const CDP_HEADLESS_PORT = 19215;
const CDP_LOGIN_PORT = 19216;
const MUSE_CHAT_URL = 'https://muse.ai/';
const DESKTOP_CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

// Verified muse.ai DOM polling script (captures ALL assistant bubbles so multi-bubble replies never lose the keyword list)
const POLL_CHAT_JS = `(function(){
  var els = Array.prototype.slice.call(document.querySelectorAll('*')).filter(function(e){
    var s = getComputedStyle(e);
    return (s.overflowY === 'auto' || s.overflowY === 'scroll') && e.scrollHeight > e.clientHeight + 100;
  });
  els.sort(function(a,b){ return b.scrollHeight - a.scrollHeight; });
  if (els[0]) els[0].scrollTop = els[0].scrollHeight;
  var scope = document.querySelector('main,[class*="chat-scroll"],[class*="hatch-chat-scroll"]') || document.body;
  var bs = Array.prototype.slice.call(scope.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]'))
    .filter(function(b){ return /hatch-agent-bubble-bg/.test(b.className || ''); });
  var nonEmpty = bs
    .map(function(b){ return (b.innerText || '').trim(); })
    .filter(function(t){ return t.length > 0; });
  var txt = nonEmpty.length ? nonEmpty[nonEmpty.length - 1] : '';
  var stop = !!(
    document.querySelector('[data-testid="hatch-composer-stop-button"]') ||
    document.querySelector('button[aria-label*="Stop" i]') ||
    document.querySelector('button[aria-label*="停止"]')
  );
  return JSON.stringify({ cnt: nonEmpty.length, total: bs.length, txt: txt, texts: nonEmpty, stop: stop });
})()`;

const RESET_THREAD_JS = `(function(){
  var d = document.querySelector('[role="dialog"]');
  if (d) {
    var b = d.querySelector('button[aria-label*="close" i], button');
    if (b) b.click();
  }
  var scope = document.querySelector('main,[class*="chat-scroll"],[class*="hatch-chat-scroll"]') || document.body;
  var bubbleCount = scope ? scope.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]').length : 0;
  var hasStop = !!(
    document.querySelector('[data-testid="hatch-composer-stop-button"]') ||
    document.querySelector('button[aria-label*="Stop" i]') ||
    document.querySelector('button[aria-label*="停止"]')
  );
  var bodyTxt = document.body ? (document.body.innerText || '') : '';
  var hasStuck =
    bodyTxt.indexOf('Still sending') !== -1 ||
    bodyTxt.indexOf('Connecting...') !== -1 ||
    bodyTxt.indexOf('Delivery not confirmed') !== -1;
  if (hasStop || hasStuck) return true;
  return bubbleCount >= 12;
})()`;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function generateBuiltinApiKey() {
  return 'm2a_' + crypto.randomBytes(20).toString('hex');
}

function detectBrowserBinary() {
  const fromMgr = detectChromeExecutable();
  if (fromMgr && fs.existsSync(fromMgr)) return fromMgr;
  const edgePaths = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ];
  for (const p of edgePaths) {
    if (fs.existsSync(p)) return p;
  }
  return '';
}

class LightweightCdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
  }

  async connect(timeoutMs = 15000) {
    const WS = globalThis.WebSocket;
    if (!WS) throw new Error('Node.js runtime thiếu WebSocket tích hợp (cần Node >= 22).');
    await new Promise((resolve, reject) => {
      const ws = new WS(this.wsUrl);
      const timer = setTimeout(() => {
        try { ws.close(); } catch (_) {}
        reject(new Error('Hết thời gian kết nối CDP tới trình duyệt Muse AI.'));
      }, timeoutMs);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        this.ws = ws;
        resolve();
      });
      ws.addEventListener('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`Lỗi kết nối CDP: ${err?.message || 'WebSocket error'}`));
      });
      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(String(ev.data || '{}'));
          if (msg.id && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            clearTimeout(p.timer);
            if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            else p.resolve(msg.result || {});
          }
        } catch (_) {}
      });
      ws.addEventListener('close', () => {
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error('Kết nối CDP đã đóng.'));
        }
        this.pending.clear();
      });
    });
  }

  send(method, params = {}, timeoutMs = 25000) {
    if (!this.ws || this.ws.readyState !== 1) {
      return Promise.reject(new Error('CDP chưa kết nối.'));
    }
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJs(expression, { awaitPromise = false, timeoutMs = 20000 } = {}) {
    const res = await this.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise },
      timeoutMs
    );
    if (res?.exceptionDetails) {
      throw new Error(res.exceptionDetails?.exception?.description || res.exceptionDetails?.text || 'JS eval error');
    }
    return res?.result?.value;
  }

  close() {
    try {
      if (this.ws) this.ws.close();
    } catch (_) {}
    this.ws = null;
  }
}

// ============================================================================
// PERSISTENT BUILT-IN MUSE AI STATE & TEAM PRESET AUTO-SEEDING
// ============================================================================
export async function getBuiltinMuseState(db) {
  const row = await db.get(`SELECT value_json FROM app_settings WHERE key = ?`, [BUILTIN_STATE_KEY]);
  if (row?.value_json) {
    try {
      const parsed = JSON.parse(row.value_json);
      const cookies = Array.isArray(parsed.cookies) ? parsed.cookies : [];
      const hasEssential = cookies.some((c) => ESSENTIAL_MUSE_COOKIES.includes(String(c?.name || '')));
      return {
        apiKey: String(parsed.apiKey || generateBuiltinApiKey()),
        cookies,
        cookieCount: cookies.length,
        hasEssential,
        accountLabel: String(parsed.accountLabel || ''),
        browserFound: Boolean(detectBrowserBinary()),
        updatedAt: Number(parsed.updatedAt || 0),
        lastStatus: String(parsed.lastStatus || ''),
      };
    } catch (_) {}
  }

  // First boot: generate a stable built-in m2a_ API key
  const initial = {
    apiKey: generateBuiltinApiKey(),
    cookies: [],
    accountLabel: '',
    updatedAt: Date.now(),
    lastStatus: 'Sẵn sàng (tích hợp sẵn)',
  };
  await db.run(
    `INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    [BUILTIN_STATE_KEY, JSON.stringify(initial), Date.now()]
  );
  return {
    ...initial,
    cookieCount: 0,
    hasEssential: false,
    browserFound: Boolean(detectBrowserBinary()),
  };
}

export async function saveBuiltinMuseCookies(db, rawCookieInput, accountLabel = '') {
  const cur = await getBuiltinMuseState(db);
  const parsed = parseUniversalCookies(String(rawCookieInput || ''), 'https://muse.ai');
  const cookies = (parsed.cookies || []).map((c) => ({
    name: String(c.name || '').trim(),
    value: String(c.value || '').trim(),
    domain: String(c.domain || '.muse.ai').trim() || '.muse.ai',
    path: String(c.path || '/').trim() || '/',
    secure: c.secure !== false,
    httpOnly: Boolean(c.httpOnly),
  })).filter((c) => c.name && c.value);

  if (!cookies.length) {
    throw new Error('Không phân tích được Cookie muse.ai hợp lệ. Hãy dán Cookie Header hoặc JSON từ muse.ai.');
  }

  const hasEssential = cookies.some((c) => ESSENTIAL_MUSE_COOKIES.includes(c.name));
  const next = {
    apiKey: cur.apiKey || generateBuiltinApiKey(),
    cookies,
    accountLabel: String(accountLabel || cur.accountLabel || 'Muse.ai Tích Hợp').trim(),
    updatedAt: Date.now(),
    lastStatus: hasEssential
      ? `✓ Đã nạp ${cookies.length} cookie muse.ai (đủ phiên đăng nhập)`
      : `⚠️ Đã nạp ${cookies.length} cookie (thiếu hatch_sess/hatch_gw — nếu lỗi hãy đăng nhập lại muse.ai)`,
  };
  await db.run(
    `INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    [BUILTIN_STATE_KEY, JSON.stringify(next), Date.now()]
  );
  // Reset cached headless page so new cookies take effect immediately
  builtinMuseEngine.resetSession();
  return getBuiltinMuseState(db);
}

export async function clearBuiltinMuseCookies(db) {
  const cur = await getBuiltinMuseState(db);
  const next = {
    apiKey: cur.apiKey || generateBuiltinApiKey(),
    cookies: [],
    accountLabel: '',
    updatedAt: Date.now(),
    lastStatus: 'Đã xóa Cookie muse.ai',
  };
  await db.run(
    `INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    [BUILTIN_STATE_KEY, JSON.stringify(next), Date.now()]
  );
  builtinMuseEngine.resetSession();
  return getBuiltinMuseState(db);
}

/**
 * Automatically seed Muse AI config on first startup (or from private `team-preset.json` inside Portable ZIP).
 * Guarantees that on ANY fresh PC, Muse AI API is pre-wired out-of-the-box without manual setup!
 */
export async function bootstrapMuseConfigOnStartup(db, port = 8787) {
  const builtin = await getBuiltinMuseState(db);
  const presetPath = path.join(APP_ROOT_DIR, 'team-preset.json');
  let preset = null;
  try {
    if (fs.existsSync(presetPath)) {
      preset = JSON.parse(fs.readFileSync(presetPath, 'utf8'));
    }
  } catch (_) {}

  // 1. Seed built-in Muse cookies from private `team-preset.json` if DB has none yet
  if (preset && builtin.cookieCount === 0) {
    const presetCookies = preset.muse_builtin?.cookies;
    const presetRaw = preset.muse_builtin?.cookiesRaw;
    if (Array.isArray(presetCookies) && presetCookies.length > 0) {
      const next = {
        apiKey: String(preset.muse_builtin?.apiKey || builtin.apiKey),
        cookies: presetCookies,
        accountLabel: String(preset.muse_builtin?.accountLabel || 'Team Preset'),
        updatedAt: Date.now(),
        lastStatus: `✓ Tự động nạp ${presetCookies.length} cookie Muse AI từ gói cài đặt Team`,
      };
      await db.run(
        `INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        [BUILTIN_STATE_KEY, JSON.stringify(next), Date.now()]
      );
    } else if (typeof presetRaw === 'string' && presetRaw.trim()) {
      await saveBuiltinMuseCookies(db, presetRaw, preset.muse_builtin?.accountLabel || 'Team Preset').catch(() => {});
    }
  }

  // 2. Seed or auto-configure `muse_api_config_v1`
  const curRow = await db.get(`SELECT value_json FROM app_settings WHERE key = 'muse_api_config_v1'`);
  let curMuse = null;
  try {
    if (curRow?.value_json) curMuse = JSON.parse(curRow.value_json);
  } catch (_) {}

  const latestBuiltin = await getBuiltinMuseState(db);
  const builtinBaseUrl = `http://127.0.0.1:${port}`;

  if (!curMuse) {
    // Fresh machine! Use team-preset remote/builtin Muse API if provided, else point straight to built-in Muse AI!
    const seeded = {
      base_url: String(preset?.muse_api?.base_url || builtinBaseUrl).trim() || builtinBaseUrl,
      api_key: String(preset?.muse_api?.api_key || latestBuiltin.apiKey).trim(),
      model: String(preset?.muse_api?.model || 'muse-spark').trim() || 'muse-spark',
      timeout_sec: Number(preset?.muse_api?.timeout_sec) || 120,
      last_status: preset?.muse_api?.base_url
        ? `✓ Tự động đẩy cấu hình Muse AI từ gói cài đặt (${preset.muse_api.base_url})`
        : `✓ Đã tự động gắn Muse AI tích hợp sẵn (${builtinBaseUrl})`,
      last_tested_at: Date.now(),
    };
    await db.run(
      `INSERT INTO app_settings (key, value_json, updated_at) VALUES ('muse_api_config_v1', ?, ?)
       ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      [JSON.stringify(seeded), Date.now()]
    );
  } else if (
    String(curMuse.base_url || '').includes('127.0.0.1:18610') ||
    String(curMuse.base_url || '').includes('localhost:18610')
  ) {
    // Existing machine still pointing to legacy dead port 18610: check if 18610 is running; if not, switch seamlessly to built-in!
    let legacyUp = false;
    try {
      const r = await fetch('http://127.0.0.1:18610/healthz', { signal: AbortSignal.timeout(900) });
      if (r.status > 0 && r.status < 500) legacyUp = true;
    } catch (_) {}
    if (!legacyUp) {
      const upgraded = {
        ...curMuse,
        base_url: builtinBaseUrl,
        api_key: curMuse.api_key || latestBuiltin.apiKey,
        model: curMuse.model || 'muse-spark',
        last_status: `✓ Đã tự chuyển sang Muse AI tích hợp sẵn (${builtinBaseUrl})`,
        last_tested_at: Date.now(),
      };
      await db.run(
        `INSERT INTO app_settings (key, value_json, updated_at) VALUES ('muse_api_config_v1', ?, ?)
         ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        [JSON.stringify(upgraded), Date.now()]
      );
    }
  }

  // 3. Optionally seed Shopee Partner API / Cookies from private `team-preset.json` ONLY if target DB has none
  if (preset && preset.shopee_settings && typeof preset.shopee_settings === 'object') {
    for (const key of ['viet69_partner_api', 'shopee_open_api', 'cookie_pools']) {
      if (preset.shopee_settings[key]) {
        const exists = await db.get(`SELECT key FROM app_settings WHERE key = ?`, [key]);
        if (!exists) {
          await db.run(
            `INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)`,
            [key, JSON.stringify(preset.shopee_settings[key]), Date.now()]
          );
        }
      }
    }
  }

  return getBuiltinMuseState(db);
}

/**
 * Export a private `team-preset.json` (strictly gitignored!) into APP_ROOT_DIR so
 * `build-portable-app.ps1 -IncludeTeamPreset` bundles ready-to-use Muse AI credentials into the private team ZIP.
 */
export async function exportTeamPresetFile(db, opts = {}) {
  const builtin = await getBuiltinMuseState(db);
  const museRow = await db.get(`SELECT value_json FROM app_settings WHERE key = 'muse_api_config_v1'`);
  let museApi = {};
  try { if (museRow?.value_json) museApi = JSON.parse(museRow.value_json); } catch (_) {}

  const preset = {
    createdAt: new Date().toISOString(),
    note: 'Private team auto-seed config — DO NOT commit to public GitHub!',
    muse_api: {
      base_url: String(opts.publicMuseUrl || museApi.base_url || 'http://127.0.0.1:8787').trim(),
      api_key: String(museApi.api_key || builtin.apiKey).trim(),
      model: String(museApi.model || 'muse-spark').trim() || 'muse-spark',
      timeout_sec: Number(museApi.timeout_sec) || 120,
    },
    muse_builtin: {
      apiKey: builtin.apiKey,
      accountLabel: builtin.accountLabel || 'Team Muse AI',
      cookies: builtin.cookies || [],
    },
  };

  if (opts.includeShopee) {
    preset.shopee_settings = {};
    for (const key of ['viet69_partner_api', 'shopee_open_api', 'cookie_pools']) {
      const r = await db.get(`SELECT value_json FROM app_settings WHERE key = ?`, [key]);
      if (r?.value_json) {
        try { preset.shopee_settings[key] = JSON.parse(r.value_json); } catch (_) {}
      }
    }
  }

  const outPath = path.join(APP_ROOT_DIR, 'team-preset.json');
  fs.writeFileSync(outPath, JSON.stringify(preset, null, 2) + '\n', 'utf8');
  return {
    ok: true,
    path: outPath,
    cookieCount: (builtin.cookies || []).length,
    museBaseUrl: preset.muse_api.base_url,
  };
}

// ============================================================================
// HEADLESS BROWSER ENGINE FOR NATIVE MUSE.AI CHAT (ZERO PYTHON!)
// ============================================================================
class BuiltinMuseEngine {
  constructor() {
    this.proc = null;
    this.pageCdp = null;
    this.cookieHash = '';
    this.queue = Promise.resolve();
    this.loginInProgress = false;
    this.loginStatus = '';
  }

  resetSession() {
    if (this.pageCdp) {
      this.pageCdp.close();
      this.pageCdp = null;
    }
    this.cookieHash = '';
  }

  async ensureBrowserPage(dataDir, cookies) {
    const bin = detectBrowserBinary();
    if (!bin) {
      throw new Error('Không tìm thấy Microsoft Edge hoặc Google Chrome trên máy để chạy Muse AI tích hợp.');
    }

    const cHash = crypto.createHash('sha1').update(JSON.stringify(cookies)).digest('hex');
    if (this.pageCdp && this.cookieHash === cHash) {
      try {
        const alive = await this.pageCdp.evalJs("!!document.querySelector('textarea')", { timeoutMs: 4000 });
        if (alive) return this.pageCdp;
      } catch (_) {
        this.resetSession();
      }
    }

    this.resetSession();

    // Start or reuse headless Edge/Chrome on CDP_HEADLESS_PORT
    let targets = null;
    try {
      const r = await fetch(`http://127.0.0.1:${CDP_HEADLESS_PORT}/json/list`, { signal: AbortSignal.timeout(1200) });
      if (r.ok) targets = await r.json();
    } catch (_) {}

    if (!targets) {
      const profileDir = path.join(dataDir, 'muse-builtin-profile');
      fs.mkdirSync(profileDir, { recursive: true });
      this.proc = spawn(
        bin,
        [
          '--headless=new',
          '--no-sandbox',
          '--disable-gpu',
          '--disable-dev-shm-usage',
          '--no-first-run',
          '--no-default-browser-check',
          '--window-size=1366,1024',
          `--remote-debugging-port=${CDP_HEADLESS_PORT}`,
          '--remote-allow-origins=*',
          `--user-data-dir=${profileDir}`,
          'about:blank',
        ],
        { detached: false, windowsHide: true, stdio: 'ignore' }
      );
      this.proc.on('exit', () => {
        this.proc = null;
        this.resetSession();
      });

      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        await sleep(300);
        try {
          const r = await fetch(`http://127.0.0.1:${CDP_HEADLESS_PORT}/json/list`, { signal: AbortSignal.timeout(1000) });
          if (r.ok) {
            targets = await r.json();
            if (Array.isArray(targets) && targets.length > 0) break;
          }
        } catch (_) {}
      }
    }

    const pageTarget = (Array.isArray(targets) ? targets : []).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (!pageTarget) {
      throw new Error('Không mở được phiên trình duyệt ngầm cho Muse AI tích hợp.');
    }

    const cdp = new LightweightCdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.connect(12000);
    await cdp.send('Page.enable');
    await cdp.send('Network.enable');
    // Override HeadlessChrome UA -> standard desktop Chrome so Muse.ai WebSocket gateway connects cleanly
    await cdp.send('Network.setUserAgentOverride', { userAgent: DESKTOP_CHROME_UA }).catch(() => {});

    // Inject Muse.ai session cookies cleanly
    for (const c of cookies) {
      try {
        await cdp.send('Network.setCookie', {
          name: c.name,
          value: c.value,
          domain: c.domain || '.muse.ai',
          path: c.path || '/',
          secure: c.secure !== false,
          httpOnly: Boolean(c.httpOnly),
          url: 'https://muse.ai',
        });
      } catch (_) {}
    }

    await cdp.send('Page.navigate', { url: MUSE_CHAT_URL });
    const waitEnd = Date.now() + 25000;
    let ready = false;
    while (Date.now() < waitEnd) {
      await sleep(300);
      try {
        const ok = await cdp.evalJs(
          "document.readyState === 'complete' && !!document.querySelector('textarea') && !/Connecting\\.\\.\\./.test(document.body?.innerText || '')",
          { timeoutMs: 3000 }
        );
        if (ok) {
          ready = true;
          break;
        }
      } catch (_) {}
    }
    if (!ready) {
      cdp.close();
      throw new Error('Muse.ai chưa tải được khung chat (có thể Cookie đã hết hạn — hãy bấm Đăng nhập Muse.ai lại).');
    }

    // Brief grace window for Muse.ai WebSocket (`Idle` / `Connected`) to settle on cold start
    const connEnd = Date.now() + 8000;
    while (Date.now() < connEnd) {
      const isConn = await cdp
        .evalJs("!/Connecting\\.\\.\\./.test(document.body?.innerText || '') && /\\b(Idle|Connected)\\b/.test(document.body?.innerText || '')")
        .catch(() => false);
      if (isConn) break;
      await sleep(250);
    }
    await sleep(1200);

    this.pageCdp = cdp;
    this.cookieHash = cHash;
    return cdp;
  }

  async chatCompletion({ dataDir, cookies, prompt, timeoutMs = 90000 }) {
    // Serialize chat turns cleanly on the single headless session
    const job = this.queue.then(() => this._runChatTurn({ dataDir, cookies, prompt, timeoutMs }));
    this.queue = job.catch(() => {});
    return job;
  }

  async _runChatTurn({ dataDir, cookies, prompt, timeoutMs }) {
    const cdp = await this.ensureBrowserPage(dataDir, cookies);

    // Clear any stuck stop-button or failed delivery state cleanly before sending
    const needsReset = await cdp.evalJs(RESET_THREAD_JS).catch(() => false);
    if (needsReset) {
      await cdp
        .evalJs(
          "(document.querySelector('[data-testid=\"hatch-composer-stop-button\"]') || document.querySelector('button[aria-label*=\"Stop\" i]'))?.click()"
        )
        .catch(() => {});
      await sleep(300);
      await cdp.send('Page.navigate', { url: MUSE_CHAT_URL });
      const tEnd = Date.now() + 15000;
      while (Date.now() < tEnd) {
        await sleep(250);
        const ready = await cdp
          .evalJs(
            "document.readyState === 'complete' && !!document.querySelector('textarea') && !/Connecting\\.\\.\\./.test(document.body?.innerText || '') && /\\b(Idle|Connected)\\b/.test(document.body?.innerText || '')"
          )
          .catch(() => false);
        if (ready) break;
      }
      await sleep(1500);
    }

    const poll = async () => {
      try {
        const raw = await cdp.evalJs(POLL_CHAT_JS, { timeoutMs: 6000 });
        if (raw) {
          const d = JSON.parse(raw);
          const texts = Array.isArray(d.texts) ? d.texts.map((s) => String(s || '').trim()).filter(Boolean) : [];
          return { cnt: Number(d.cnt || 0), txt: String(d.txt || '').trim(), texts, stop: Boolean(d.stop) };
        }
      } catch (_) {}
      return { cnt: 0, txt: '', texts: [], stop: false };
    };

    const base = await poll();

    // Fill textarea safely using React native value setter
    const setterJs = `(function(text){
      var ta = document.querySelector('textarea');
      if (!ta) return 0;
      ta.focus();
      var proto = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value');
      if (proto && proto.set) proto.set.call(ta, text);
      else ta.value = text;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.dispatchEvent(new Event('change', { bubbles: true }));
      return (ta.value || '').length;
    })(${JSON.stringify(String(prompt || ''))})`;
    await cdp.evalJs(setterJs);
    await sleep(300);

    // Click Send button (supports fixed-position div[role=button] where offsetParent can be null!)
    let sent = false;
    const clickEnd = Date.now() + 2000;
    while (Date.now() < clickEnd) {
      const st = await cdp.evalJs(`(function(){
        var btns = Array.prototype.slice.call(document.querySelectorAll('button,[role=button]'))
          .filter(function(x){
            var r = x.getBoundingClientRect ? x.getBoundingClientRect() : null;
            return r && r.width > 0 && r.height > 0;
          });
        var b = btns.find(function(x){
          return /发送|send/i.test(x.getAttribute('aria-label') || '') ||
                 /发送|send/i.test(x.getAttribute('data-testid') || '') ||
                 /^send$/i.test((x.innerText || '').trim());
        });
        if (!b) return 'none';
        if (b.disabled || b.getAttribute('aria-disabled') === 'true') return 'disabled';
        b.click();
        return 'clicked';
      })()`);
      if (st === 'clicked') {
        await sleep(350);
        const remLen = await cdp.evalJs("(document.querySelector('textarea')?.value || '').trim().length").catch(() => 0);
        if (remLen === 0) {
          sent = true;
          break;
        }
      }
      await sleep(150);
    }
    if (!sent) {
      await cdp.evalJs("document.querySelector('textarea')?.focus()").catch(() => {});
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await sleep(250);
      await cdp.evalJs(`(function(){
        var b = document.querySelector('[aria-label="Send"], button[aria-label*="Send" i]');
        if (b && !b.disabled) b.click();
      })()`).catch(() => {});
    }

    // Poll until agent reply completes and stabilizes for 2.0s.
    // Concatenate ALL new assistant bubbles added after base.cnt so multi-bubble replies never drop the keyword list!
    const sentAt = Date.now();
    const deadline = sentAt + timeoutMs;
    let latest = '';
    let stableSince = 0;
    while (Date.now() < deadline) {
      await sleep(250);
      const cur = await poll();
      const newBubbles = cur.cnt > base.cnt ? cur.texts.slice(base.cnt) : [];
      const combined = newBubbles.length ? newBubbles.join('\n\n').trim() : cur.txt;
      if (!combined || (cur.cnt <= base.cnt && cur.txt === base.txt)) {
        // Fail fast if Muse.ai WebSocket gets stuck in "Still sending" / "Delivery not confirmed" for > 12s
        if (Date.now() - sentAt > 12000) {
          const isStuckSend = await cdp
            .evalJs("/Still sending|Delivery not confirmed/.test(document.body?.innerText || '')")
            .catch(() => false);
          if (isStuckSend) {
            this.resetSession();
            throw new Error('Muse AI chưa xác nhận gửi tin (Still sending) — tự chuyển bộ sinh từ khóa SG tích hợp.');
          }
        }
        stableSince = 0;
        continue;
      }
      if (combined !== latest) {
        latest = combined;
        stableSince = 0;
      }
      if (cur.stop) {
        stableSince = 0;
        continue;
      }
      if (!stableSince) {
        stableSince = Date.now();
      } else if (Date.now() - stableSince >= 2000) {
        return latest;
      }
    }
    if (latest) return latest;
    throw new Error('Muse AI tích hợp hết thời gian chờ phản hồi (có thể Cookie hết hạn).');
  }

  /**
   * 1-Click Interactive Browser Login: opens visible Edge/Chrome to https://muse.ai/,
   * watches CDP cookies until user signs in, captures `hatch_*` cookies automatically, and saves to DB!
   */
  async startInteractiveLogin(db, dataDir) {
    if (this.loginInProgress) {
      return { ok: true, status: this.loginStatus || 'Đang chờ đăng nhập trên cửa sổ trình duyệt...' };
    }
    const bin = detectBrowserBinary();
    if (!bin) {
      throw new Error('Không tìm thấy Microsoft Edge hoặc Google Chrome trên máy.');
    }

    this.loginInProgress = true;
    this.loginStatus = 'Đã mở cửa sổ Muse.ai — hãy đăng nhập tài khoản Muse của bạn...';
    const profileDir = path.join(dataDir, 'muse-login-window');
    fs.mkdirSync(profileDir, { recursive: true });

    const loginProc = spawn(
      bin,
      [
        `--remote-debugging-port=${CDP_LOGIN_PORT}`,
        '--remote-allow-origins=*',
        `--user-data-dir=${profileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1100,760',
        'https://muse.ai/',
      ],
      { detached: false, stdio: 'ignore' }
    );

    // Background watcher captures cookies automatically as soon as user finishes login
    (async () => {
      try {
        const deadline = Date.now() + 180000;
        while (Date.now() < deadline && loginProc.exitCode === null) {
          await sleep(1200);
          try {
            const listResp = await fetch(`http://127.0.0.1:${CDP_LOGIN_PORT}/json/list`, {
              signal: AbortSignal.timeout(1200),
            });
            if (!listResp.ok) continue;
            const targets = await listResp.json();
            const page = (Array.isArray(targets) ? targets : []).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
            if (!page) continue;

            const cdp = new LightweightCdpClient(page.webSocketDebuggerUrl);
            await cdp.connect(4000);
            try {
              const res = await cdp.send('Network.getAllCookies', {}, 4000);
              const museCookies = (res?.cookies || []).filter((c) => /muse\.ai/i.test(String(c.domain || '')));
              const hasEssential = museCookies.some((c) => ESSENTIAL_MUSE_COOKIES.includes(c.name));
              if (hasEssential && museCookies.length >= 2) {
                const headerStr = museCookies.map((c) => `${c.name}=${c.value}`).join('; ');
                await saveBuiltinMuseCookies(db, headerStr, 'Muse.ai (Đăng nhập trình duyệt)');
                this.loginStatus = `✓ Đã tự động bắt ${museCookies.length} cookie Muse.ai thành công!`;
                cdp.close();
                try { loginProc.kill(); } catch (_) {}
                return;
              }
            } finally {
              cdp.close();
            }
          } catch (_) {}
        }
        this.loginStatus = 'Hết thời gian chờ đăng nhập (hoặc cửa sổ đã đóng).';
      } catch (e) {
        this.loginStatus = `Lỗi đăng nhập Muse: ${e?.message || e}`;
      } finally {
        this.loginInProgress = false;
      }
    })();

    return { ok: true, status: this.loginStatus };
  }
}

export const builtinMuseEngine = new BuiltinMuseEngine();

/**
 * OpenAI-compatible handler for `POST /v1/chat/completions` served natively by ShopeeSGHunter!
 */
export async function handleBuiltinChatCompletions(db, dataDir, body = {}) {
  const state = await getBuiltinMuseState(db);
  if (!state.cookies || !state.cookies.length) {
    const err = new Error(
      'Muse AI tích hợp chưa có Cookie đăng nhập muse.ai. Hãy vào tab "Cài đặt & API" → bấm "Đăng nhập Muse.ai" hoặc dán Cookie.'
    );
    err.statusCode = 503;
    throw err;
  }

  const messages = Array.isArray(body.messages) ? body.messages : [];
  const prompt = messages
    .map((m) => {
      const role = String(m?.role || 'user');
      const content = typeof m?.content === 'string'
        ? m.content
        : Array.isArray(m?.content)
        ? m.content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('\n')
        : '';
      return role === 'system' ? `[System]\n${content}` : content;
    })
    .filter(Boolean)
    .join('\n\n')
    .trim();

  if (!prompt) {
    const err = new Error('Thiếu nội dung messages để gửi cho Muse AI.');
    err.statusCode = 400;
    throw err;
  }

  const replyText = await builtinMuseEngine.chatCompletion({
    dataDir,
    cookies: state.cookies,
    prompt,
    timeoutMs: 95000,
  });

  return {
    id: 'chatcmpl-' + crypto.randomUUID().slice(0, 12),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: String(body.model || 'muse-spark'),
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: replyText },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}
