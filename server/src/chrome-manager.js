import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Detect installed Google Chrome / Chromium / Edge executable across Windows, Linux Server (Docker), and macOS.
 */
export function detectChromeExecutable() {
  if (process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) {
    return process.env.CHROME_BIN;
  }

  const candidates =
    process.platform === 'win32'
      ? [
          path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
          path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
          path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
          path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Chromium\\Application\\chrome.exe'),
          path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
          path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
        ]
      : process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ]
      : [
          '/usr/bin/chromium-browser',
          '/usr/bin/chromium',
          '/usr/bin/google-chrome-stable',
          '/usr/bin/google-chrome',
        ];

  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return '';
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Minimal Chrome DevTools Protocol (CDP) helper using Node's built-in WebSocket.
 */
async function withCdpBrowserSession(debugPort, fn) {
  const verResp = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
  if (!verResp.ok) throw new Error(`CDP HTTP ${verResp.status}`);
  const ver = await verResp.json();
  if (!ver.webSocketDebuggerUrl) throw new Error('Missing webSocketDebuggerUrl');

  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('CDP WebSocket open timeout')), 6000);
    ws.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
    ws.addEventListener('error', (err) => { clearTimeout(t); reject(err); }, { once: true });
  });

  let nextId = 1;
  const call = (method, params = {}, sessionId = undefined) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        ws.removeEventListener('message', onMsg);
        reject(new Error(`CDP timeout calling ${method}`));
      }, 10000);

      function onMsg(ev) {
        let msg;
        try { msg = JSON.parse(String(ev.data)); } catch (_) { return; }
        if (msg.id === id) {
          clearTimeout(timer);
          ws.removeEventListener('message', onMsg);
          if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else resolve(msg.result || {});
        }
      }

      ws.addEventListener('message', onMsg);
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      ws.send(JSON.stringify(payload));
    });

  try {
    return await fn({ call, ver });
  } finally {
    try { ws.close(); } catch (_) {}
  }
}

export class MultiChromeManager {
  constructor({ db, dataDir, extensionDir, getServerPort, teamApiKey = '' }) {
    this.db = db;
    this.profilesBaseDir = path.join(dataDir, 'chrome-profiles');
    this.extensionDir = extensionDir || path.resolve(__dirname, '../../../extension');
    this.getServerPort = getServerPort;
    this.teamApiKey = teamApiKey;
    // Map<instanceId, { proc, pid, debugPort, startedAt, headless, proxyServer, extensionId, lastError }>
    this.running = new Map();
    fs.mkdirSync(this.profilesBaseDir, { recursive: true });
  }

  getProfileDir(id) {
    const safe = String(id).replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(this.profilesBaseDir, safe);
  }

  async listInstances() {
    const rows = await this.db.all(`SELECT * FROM chrome_instances ORDER BY created_at ASC`);
    return rows.map((r) => {
      const rt = this.running.get(r.id);
      return {
        ...r,
        is_running: Boolean(rt),
        pid: rt ? rt.pid : null,
        debug_port: rt ? rt.debugPort : null,
        runtime_headless: rt ? rt.headless : Boolean(r.headless),
        extension_id: rt ? rt.extensionId : '',
        started_at: rt ? rt.startedAt : 0,
        last_error: rt ? rt.lastError : '',
        profile_dir: this.getProfileDir(r.id),
      };
    });
  }

  async createOrUpdateInstance(spec = {}) {
    const rawName = String(spec.name || spec.id || '').trim();
    const id = String(spec.id || rawName || `CHROME-SG-${Date.now().toString(36).toUpperCase()}`)
      .trim()
      .replace(/[^a-zA-Z0-9_-]/g, '-');
    const name = rawName || id;
    const proxyServer = String(spec.proxy_server || '').trim();
    const headless = spec.headless === false || spec.headless === 0 ? 0 : 1;
    const autoStart = spec.auto_start ? 1 : 0;
    const allowStorefront = spec.allow_storefront === false ? 0 : 1;
    const allowAffiliate = spec.allow_affiliate === false ? 0 : 1;
    const startUrl = String(spec.start_url || 'https://shopee.sg').trim();
    const notes = String(spec.notes || '').trim();
    const now = Date.now();

    await this.db.run(
      `INSERT INTO chrome_instances
       (id, name, proxy_server, headless, auto_start, allow_storefront, allow_affiliate, start_url, notes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         name = excluded.name,
         proxy_server = excluded.proxy_server,
         headless = excluded.headless,
         auto_start = excluded.auto_start,
         allow_storefront = excluded.allow_storefront,
         allow_affiliate = excluded.allow_affiliate,
         start_url = excluded.start_url,
         notes = excluded.notes`,
      [id, name, proxyServer, headless, autoStart, allowStorefront, allowAffiliate, startUrl, notes, now]
    );

    return this.db.get(`SELECT * FROM chrome_instances WHERE id = ?`, [id]);
  }

  /**
   * Batch create N server Chrome profiles in 1 click (e.g. CHROME-SG-01 .. CHROME-SG-05).
   */
  async createBatchInstances({ count = 3, prefix = 'CHROME-SG', headless = true, proxies = [] } = {}) {
    const existing = await this.db.all(`SELECT id FROM chrome_instances`);
    const existingIds = new Set(existing.map((x) => x.id));
    const created = [];
    let num = 1;

    for (let i = 0; i < Math.min(20, Math.max(1, Number(count) || 1)); i++) {
      while (existingIds.has(`${prefix}-${String(num).padStart(2, '0')}`)) num++;
      const id = `${prefix}-${String(num).padStart(2, '0')}`;
      existingIds.add(id);
      const proxy = Array.isArray(proxies) && proxies[i] ? String(proxies[i]).trim() : '';
      const row = await this.createOrUpdateInstance({
        id,
        name: id,
        proxy_server: proxy,
        headless,
        auto_start: 0,
      });
      created.push(row);
    }
    return created;
  }

  /**
   * Launch a Chrome instance on the Server, load the Shopee SG Extension via CDP Extensions.loadUnpacked,
   * and open the bootstrap URL so the Extension auto-registers with this exact Worker ID!
   */
  async startInstance(id, overrideOpts = {}) {
    if (this.running.has(id)) {
      const cur = this.running.get(id);
      // If mode changed (e.g. switching from headless to visible window for login/CAPTCHA), restart cleanly
      if (overrideOpts.headless !== undefined && Boolean(overrideOpts.headless) !== cur.headless) {
        await this.stopInstance(id);
      } else {
        return { ok: true, alreadyRunning: true, pid: cur.pid, debugPort: cur.debugPort, extensionId: cur.extensionId };
      }
    }

    const row = await this.db.get(`SELECT * FROM chrome_instances WHERE id = ?`, [id]);
    if (!row) throw new Error(`Không tìm thấy cấu hình Chrome "${id}"`);

    const chromeBin = detectChromeExecutable();
    if (!chromeBin) {
      throw new Error('Không tìm thấy bộ cài Google Chrome / Chromium trên máy chủ (đặt biến CHROME_BIN nếu cài ở đường dẫn riêng).');
    }
    if (!fs.existsSync(path.join(this.extensionDir, 'manifest.json'))) {
      throw new Error(`Không tìm thấy thư mục Extension tại: ${this.extensionDir}`);
    }

    const useHeadless =
      overrideOpts.headless !== undefined ? Boolean(overrideOpts.headless) : Boolean(row.headless);
    const profileDir = this.getProfileDir(id);
    fs.mkdirSync(profileDir, { recursive: true });

    const serverPort = this.getServerPort();
    const bootstrapParams = new URLSearchParams({
      worker_id: row.id,
      worker_name: row.name,
      server_url: `http://127.0.0.1:${serverPort}`,
      team_key: this.teamApiKey || '',
      allow_storefront: String(row.allow_storefront),
      allow_affiliate: String(row.allow_affiliate),
      next_url: overrideOpts.openUrl || row.start_url || 'https://shopee.sg',
    });
    const bootstrapUrl = `http://127.0.0.1:${serverPort}/worker-bootstrap?${bootstrapParams.toString()}`;

    const args = [
      `--user-data-dir=${profileDir}`,
      '--remote-debugging-port=0',
      '--enable-unsafe-extension-debugging',
      `--load-extension=${this.extensionDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-popup-blocking',
      '--window-size=1366,860',
      '--lang=en-SG',
    ];

    // On Linux Docker / root user, --no-sandbox is required
    if (process.platform === 'linux') {
      args.push('--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu');
    }
    if (row.proxy_server) {
      args.push(`--proxy-server=${row.proxy_server}`);
    }
    if (useHeadless) {
      args.push('--headless=new');
    }
    args.push('about:blank');

    const proc = spawn(chromeBin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: useHeadless,
    });

    const rt = {
      proc,
      pid: proc.pid,
      debugPort: 0,
      startedAt: Date.now(),
      headless: useHeadless,
      proxyServer: row.proxy_server,
      extensionId: '',
      lastError: '',
    };
    this.running.set(id, rt);

    const onOutput = (chunk) => {
      const text = String(chunk);
      const m = text.match(/ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (m && !rt.debugPort) {
        rt.debugPort = Number(m[1]);
      }
    };
    proc.stderr.on('data', onOutput);
    proc.stdout.on('data', onOutput);

    proc.on('exit', () => {
      if (this.running.get(id)?.proc === proc) {
        this.running.delete(id);
      }
    });

    // Wait up to 8s for DevTools port
    for (let i = 0; i < 50 && !rt.debugPort; i++) {
      if (proc.exitCode !== null) {
        this.running.delete(id);
        throw new Error(`Chrome thoát sớm (exit code ${proc.exitCode}). Kiểm tra Proxy hoặc Profile.`);
      }
      await sleep(160);
    }

    if (!rt.debugPort) {
      await this.stopInstance(id);
      throw new Error('Không lấy được cổng điều khiển CDP từ Chrome sau 8 giây.');
    }

    // Load unpacked extension via CDP (required for Chrome 137-158+, harmless no-op/reload if Chromium already loaded it)
    await withCdpBrowserSession(rt.debugPort, async ({ call }) => {
      const targetsBefore = await call('Target.getTargets');
      const alreadyLoaded = (targetsBefore.targetInfos || []).find(
        (t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://') && t.url.endsWith('/background.js')
      );

      if (alreadyLoaded) {
        const m = alreadyLoaded.url.match(/^chrome-extension:\/\/([a-z]{32})\//);
        if (m) rt.extensionId = m[1];
      }

      if (!rt.extensionId) {
        try {
          const extRes = await call('Extensions.loadUnpacked', { path: this.extensionDir });
          rt.extensionId = extRes.id || '';
        } catch (e) {
          rt.lastError = 'Extensions.loadUnpacked: ' + e.message;
        }
      }

      // Give Extension service worker + content scripts 500ms to register, then navigate page tab to bootstrapUrl!
      await sleep(500);
      const targets = await call('Target.getTargets');
      const pageTarget = (targets.targetInfos || []).find(
        (t) => t.type === 'page' && !t.url.startsWith('chrome-extension://') && !t.url.startsWith('devtools://')
      );
      if (pageTarget) {
        const attached = await call('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });
        await call('Page.navigate', { url: bootstrapUrl }, attached.sessionId);
      } else {
        await call('Target.createTarget', { url: bootstrapUrl });
      }
    });

    return {
      ok: true,
      id,
      pid: rt.pid,
      debugPort: rt.debugPort,
      headless: rt.headless,
      extensionId: rt.extensionId,
    };
  }

  async stopInstance(id) {
    const rt = this.running.get(id);
    if (!rt) return { ok: true, wasRunning: false };

    this.running.delete(id);
    try {
      if (rt.debugPort) {
        await withCdpBrowserSession(rt.debugPort, ({ call }) => call('Browser.close')).catch(() => {});
      }
    } catch (_) {}

    await sleep(350);
    if (rt.proc && rt.proc.exitCode === null) {
      try { rt.proc.kill('SIGTERM'); } catch (_) {}
      await sleep(400);
      if (rt.proc.exitCode === null) {
        try { rt.proc.kill('SIGKILL'); } catch (_) {}
      }
    }

    // Mark corresponding worker offline cleanly
    await this.db.run(
      `UPDATE workers SET status = 'offline', status_note = 'Đã tắt tiến trình Chrome trên Server' WHERE id = ?`,
      [id]
    ).catch(() => {});

    return { ok: true, wasRunning: true };
  }

  async deleteInstance(id) {
    await this.stopInstance(id);
    await this.db.run(`DELETE FROM chrome_instances WHERE id = ?`, [id]);
    return { ok: true };
  }

  /**
   * Inject cookies via CDP Storage.setCookies into a running Chrome instance and navigate/reload targetUrl!
   */
  async injectCookiesAndOpen(id, cdpCookies = [], targetUrl = 'https://www.meta.ai', opts = {}) {
    if (!this.running.has(id)) {
      await this.startInstance(id, {
        headless: opts.headless !== undefined ? Boolean(opts.headless) : undefined,
        openUrl: 'about:blank',
      });
    }
    const rt = this.running.get(id);
    if (!rt || !rt.debugPort) throw new Error(`Chrome "${id}" chưa sẵn sàng cổng CDP.`);

    let applied = 0;
    let failed = 0;
    let finalTitle = '';
    let finalUrl = targetUrl;

    await withCdpBrowserSession(rt.debugPort, async ({ call }) => {
      // Try fast batch set first, fallback to per-cookie set so 1 malformed cookie never blocks the rest
      try {
        await call('Storage.setCookies', { cookies: cdpCookies });
        applied = cdpCookies.length;
      } catch (_) {
        for (const ck of cdpCookies) {
          try {
            await call('Storage.setCookies', { cookies: [ck] });
            applied++;
          } catch (e) {
            failed++;
          }
        }
      }

      const targets = await call('Target.getTargets');
      const pages = (targets.targetInfos || []).filter(
        (t) => t.type === 'page' && !t.url.startsWith('chrome-extension://') && !t.url.startsWith('devtools://')
      );

      let targetId;
      if (pages.length) {
        // Reuse existing matching tab or first tab
        let host = '';
        try { host = new URL(targetUrl).hostname.replace(/^www\./, ''); } catch (_) {}
        const match = host ? pages.find((p) => (p.url || '').includes(host)) : null;
        targetId = (match || pages[0]).targetId;
      } else {
        const created = await call('Target.createTarget', { url: 'about:blank' });
        targetId = created.targetId;
      }

      const attached = await call('Target.attachToTarget', { targetId, flatten: true });
      const sid = attached.sessionId;
      await call('Page.enable', {}, sid).catch(() => {});
      await call('Page.navigate', { url: targetUrl }, sid);
      await sleep(opts.waitAfterNavMs ?? 2400);

      const evalInfo = await call(
        'Runtime.evaluate',
        {
          expression: `({ url: location.href, title: document.title, hasLoginBtn: /log\\s*in|sign\\s*in|đăng\\s*nhập/i.test((document.body && document.body.innerText || '').slice(0, 1200)) })`,
          returnByValue: true,
        },
        sid
      ).catch(() => null);

      if (evalInfo && evalInfo.result && evalInfo.result.value) {
        finalUrl = evalInfo.result.value.url || targetUrl;
        finalTitle = evalInfo.result.value.title || '';
      }
    });

    return {
      ok: true,
      id,
      applied,
      failed,
      finalUrl,
      finalTitle,
    };
  }

  /**
   * Automatically type & submit a task prompt into the logged-in Muse AI Web chat box via CDP!
   */
  async sendPromptToMuseTab(id, promptText, museUrl = 'https://www.meta.ai') {
    const rt = this.running.get(id);
    if (!rt || !rt.debugPort) {
      throw new Error(`Phiên Chrome của tài khoản Muse "${id}" chưa bật. Hãy bấm Đăng nhập / Bật phiên trước.`);
    }

    return withCdpBrowserSession(rt.debugPort, async ({ call }) => {
      const targets = await call('Target.getTargets');
      const pages = (targets.targetInfos || []).filter(
        (t) => t.type === 'page' && !t.url.startsWith('chrome-extension://') && !t.url.startsWith('devtools://')
      );
      let host = '';
      try { host = new URL(museUrl).hostname.replace(/^www\./, ''); } catch (_) {}
      let page = host ? pages.find((p) => (p.url || '').includes(host)) : pages[0];

      let targetId;
      if (page) {
        targetId = page.targetId;
      } else {
        const created = await call('Target.createTarget', { url: museUrl });
        targetId = created.targetId;
        await sleep(3000);
      }

      const attached = await call('Target.attachToTarget', { targetId, flatten: true });
      const sid = attached.sessionId;
      await call('Page.bringToFront', {}, sid).catch(() => {});

      // Focus the chat composer (textarea or contenteditable textbox used by Meta Muse / Meta AI / Manus)
      const focusRes = await call(
        'Runtime.evaluate',
        {
          expression: `(function() {
            const selectors = [
              'textarea:not([disabled])',
              'div[contenteditable="true"][role="textbox"]',
              'div[contenteditable="true"][data-lexical-editor="true"]',
              'div[contenteditable="true"]',
              'input[placeholder*="message" i]:not([disabled])',
              'input[type="text"]:not([disabled])'
            ];
            for (const sel of selectors) {
              const els = Array.from(document.querySelectorAll(sel));
              const vis = els.find(el => {
                const r = el.getBoundingClientRect();
                return r.width > 80 && r.height > 16;
              });
              if (vis) {
                vis.focus();
                if (vis.tagName === 'TEXTAREA') {
                  vis.value = '';
                  vis.dispatchEvent(new Event('input', { bubbles: true }));
                }
                return { found: true, tag: vis.tagName, url: location.href, title: document.title };
              }
            }
            return { found: false, url: location.href, title: document.title };
          })()`,
          returnByValue: true,
        },
        sid
      );

      const info = (focusRes && focusRes.result && focusRes.result.value) || { found: false };
      if (!info.found) {
        return {
          ok: false,
          error: `Không tìm thấy ô nhập chat trên trang (${info.url || museUrl}). Kiểm tra Cookie còn hạn hoặc bấm "📸 Xem màn hình" / "🖥️ Mở cửa sổ".`,
          url: info.url,
          title: info.title,
        };
      }

      // Insert full prompt text cleanly using native CDP Input.insertText
      const safeText = info.tag === 'INPUT' ? String(promptText).replace(/\r?\n+/g, ' | ') : String(promptText);
      await call('Input.insertText', { text: safeText }, sid);
      await sleep(350);

      // Click Send button if present, otherwise press Enter key
      const clickedSend = await call(
        'Runtime.evaluate',
        {
          expression: `(function() {
            const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
            const sendBtn = btns.find(b => {
              const lbl = ((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '') + ' ' + (b.innerText || '')).toLowerCase();
              return /send|gửi|submit|up arrow/i.test(lbl) && !b.disabled && b.getBoundingClientRect().width > 10;
            });
            if (sendBtn) { sendBtn.click(); return true; }
            return false;
          })()`,
          returnByValue: true,
        },
        sid
      ).catch(() => null);

      if (!clickedSend?.result?.value) {
        await call(
          'Input.dispatchKeyEvent',
          { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 },
          sid
        );
        await call(
          'Input.dispatchKeyEvent',
          { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 },
          sid
        );
      }

      return { ok: true, url: info.url, title: info.title };
    });
  }

  /**
   * Read visible innerText of the active tab in a running Chrome instance via CDP.
   */
  async readTabVisibleText(id, preferredUrl = '') {
    const rt = this.running.get(id);
    if (!rt || !rt.debugPort) return '';
    return withCdpBrowserSession(rt.debugPort, async ({ call }) => {
      const targets = await call('Target.getTargets');
      const pages = (targets.targetInfos || []).filter(
        (t) => t.type === 'page' && !t.url.startsWith('chrome-extension://') && !t.url.startsWith('devtools://')
      );
      let prefHost = '';
      if (preferredUrl) {
        try { prefHost = new URL(preferredUrl).hostname.replace(/^www\./, ''); } catch (_) {}
      }
      const target = (prefHost && pages.find((p) => (p.url || '').includes(prefHost))) || pages[0];
      if (!target) return '';
      const attached = await call('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      const sid = attached.sessionId;
      const res = await call(
        'Runtime.evaluate',
        { expression: '(document.body && document.body.innerText) || ""', returnByValue: true },
        sid
      ).catch(() => null);
      return String(res?.result?.value || '');
    });
  }

  /**
   * Navigate the active tab of a running Chrome instance to a new URL and return updated screenshot.
   */
  async navigateTab(id, targetUrl) {
    const rt = this.running.get(id);
    if (!rt || !rt.debugPort) throw new Error(`Chrome "${id}" hiện chưa bật.`);
    return withCdpBrowserSession(rt.debugPort, async ({ call }) => {
      const targets = await call('Target.getTargets');
      const pages = (targets.targetInfos || []).filter(
        (t) => t.type === 'page' && !t.url.startsWith('chrome-extension://') && !t.url.startsWith('devtools://')
      );
      let targetId;
      if (pages.length) {
        targetId = pages[0].targetId;
      } else {
        const created = await call('Target.createTarget', { url: 'about:blank' });
        targetId = created.targetId;
      }
      const attached = await call('Target.attachToTarget', { targetId, flatten: true });
      const sid = attached.sessionId;
      await call('Page.enable', {}, sid).catch(() => {});
      await call('Page.navigate', { url: targetUrl }, sid);
      await sleep(2000);
      const shot = await call('Page.captureScreenshot', { format: 'jpeg', quality: 75 }, sid);
      const info = await call(
        'Runtime.evaluate',
        { expression: '({ url: location.href, title: document.title })', returnByValue: true },
        sid
      ).catch(() => null);
      return {
        id,
        url: info?.result?.value?.url || targetUrl,
        title: info?.result?.value?.title || '',
        mimeType: 'image/jpeg',
        dataBase64: shot.data,
      };
    });
  }

  /**
   * Dispatch a mouse click at normalized (xRatio, yRatio) [0..1] on the remote Chrome tab and return screenshot.
   */
  async clickOnTab(id, xRatio, yRatio, preferredUrl = '') {
    const rt = this.running.get(id);
    if (!rt || !rt.debugPort) throw new Error(`Chrome "${id}" hiện chưa bật.`);
    return withCdpBrowserSession(rt.debugPort, async ({ call }) => {
      const targets = await call('Target.getTargets');
      const pages = (targets.targetInfos || []).filter(
        (t) => t.type === 'page' && !t.url.startsWith('chrome-extension://') && !t.url.startsWith('devtools://')
      );
      let prefHost = '';
      if (preferredUrl) {
        try { prefHost = new URL(preferredUrl).hostname.replace(/^www\./, ''); } catch (_) {}
      }
      const target = (prefHost && pages.find((p) => (p.url || '').includes(prefHost))) || pages[0];
      if (!target) throw new Error('Không có tab trang web nào đang mở.');

      const attached = await call('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      const sid = attached.sessionId;
      const vp = await call(
        'Runtime.evaluate',
        { expression: '({ w: window.innerWidth || 1280, h: window.innerHeight || 800 })', returnByValue: true },
        sid
      ).catch(() => null);
      const w = Number(vp?.result?.value?.w) || 1280;
      const h = Number(vp?.result?.value?.h) || 800;
      const x = Math.round(Math.max(0, Math.min(1, Number(xRatio) || 0.5)) * w);
      const y = Math.round(Math.max(0, Math.min(1, Number(yRatio) || 0.5)) * h);

      await call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, sid);
      await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, sid);
      await sleep(550);
      const shot = await call('Page.captureScreenshot', { format: 'jpeg', quality: 75 }, sid);
      return {
        id,
        url: target.url,
        title: target.title,
        mimeType: 'image/jpeg',
        dataBase64: shot.data,
      };
    });
  }

  /**
   * Dispatch a mouse wheel scroll event at normalized (xRatio, yRatio) on the remote Chrome tab and return screenshot.
   */
  async scrollOnTab(id, xRatio, yRatio, deltaY, preferredUrl = '') {
    const rt = this.running.get(id);
    if (!rt || !rt.debugPort) throw new Error(`Chrome "${id}" hiện chưa bật.`);
    return withCdpBrowserSession(rt.debugPort, async ({ call }) => {
      const targets = await call('Target.getTargets');
      const pages = (targets.targetInfos || []).filter(
        (t) => t.type === 'page' && !t.url.startsWith('chrome-extension://') && !t.url.startsWith('devtools://')
      );
      let prefHost = '';
      if (preferredUrl) {
        try { prefHost = new URL(preferredUrl).hostname.replace(/^www\./, ''); } catch (_) {}
      }
      const target = (prefHost && pages.find((p) => (p.url || '').includes(prefHost))) || pages[0];
      if (!target) throw new Error('Không có tab trang web nào đang mở.');

      const attached = await call('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      const sid = attached.sessionId;
      const vp = await call(
        'Runtime.evaluate',
        { expression: '({ w: window.innerWidth || 1280, h: window.innerHeight || 800 })', returnByValue: true },
        sid
      ).catch(() => null);
      const w = Number(vp?.result?.value?.w) || 1280;
      const h = Number(vp?.result?.value?.h) || 800;
      const x = Math.round(Math.max(0.05, Math.min(0.95, Number(xRatio) || 0.4)) * w);
      const y = Math.round(Math.max(0.05, Math.min(0.95, Number(yRatio) || 0.5)) * h);

      await call(
        'Input.dispatchMouseEvent',
        {
          type: 'mouseWheel',
          x,
          y,
          deltaX: 0,
          deltaY: Number(deltaY) || 320,
        },
        sid
      );
      await sleep(320);
      const shot = await call('Page.captureScreenshot', { format: 'jpeg', quality: 75 }, sid);
      return {
        id,
        url: target.url,
        title: target.title,
        mimeType: 'image/jpeg',
        dataBase64: shot.data,
      };
    });
  }

  /**
   * Extract structured conversation messages & numbered/bulleted keyword lists directly from the live Muse.ai DOM!
   */
  async extractMuseDomData(id, preferredUrl = '') {
    const rt = this.running.get(id);
    if (!rt || !rt.debugPort) return { ok: false, conversationText: '', blocks: [], keywords: [] };
    return withCdpBrowserSession(rt.debugPort, async ({ call }) => {
      const targets = await call('Target.getTargets');
      const pages = (targets.targetInfos || []).filter(
        (t) => t.type === 'page' && !t.url.startsWith('chrome-extension://') && !t.url.startsWith('devtools://')
      );
      let prefHost = '';
      if (preferredUrl) {
        try { prefHost = new URL(preferredUrl).hostname.replace(/^www\./, ''); } catch (_) {}
      }
      const target = (prefHost && pages.find((p) => (p.url || '').includes(prefHost))) || pages[0];
      if (!target) return { ok: false, conversationText: '', blocks: [], keywords: [] };

      const attached = await call('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      const sid = attached.sessionId;

      const evalRes = await call(
        'Runtime.evaluate',
        {
          expression: `(function() {
            const vw = window.innerWidth || 1280;
            const vh = window.innerHeight || 800;

            // 1. Explicitly preserve <ol>/<ul> list items with numbering so Chromium innerText doesn't strip numbers!
            const kwSet = new Set();
            const ignoreRe = /^(chats|call|invite|message|\\+ message|connected|today|tomorrow|daily|see all|agentic feature|ask anything|new chat|settings|log out|you|you:)$/i;

            function isUserEchoBlock(text) {
              const t = String(text || '').trim();
              if (!t) return true;
              if (/^(?:you|bạn)\\s*:(?:\\s|$)/i.test(t)) return true;
              if (/^you\\r?\\n/i.test(t)) return true;
              if (/Strict rules:\\s*English keywords only/i.test(t)) return true;
              return false;
            }

            function cleanCandidateKw(raw) {
              let s = String(raw || '')
                .replace(/^\\s*(?:\\d{1,3}[.):-]|[-•*▪▸])\\s+/, '')
                .replace(/\\*+/g, '')
                .replace(/\`+/g, '')
                .replace(/^["'“”]+|["'“”]+$/g, '')
                .split(/\\s*[—–]\\s*/)[0]
                .trim();
              // Strip trailing colon explanation like "air fryer: high demand"
              if (s.includes(':')) s = s.split(':')[0].trim();
              if (s.length < 2 || s.length > 58) return '';
              if (/[?!.]$/.test(s)) return '';
              if (ignoreRe.test(s)) return '';
              if (/^(here are|sure,|certainly|below is|let me know|i hope|these keywords|for shopee|you\\b|bạn muốn|strict rules|output only)/i.test(s)) return '';
              if (s.split(/\\s+/).length > 8) return '';
              return s;
            }

            function readFormattedElementText(el) {
              if (!el) return '';
              if (el.tagName === 'OL' || el.tagName === 'UL') {
                return Array.from(el.querySelectorAll(':scope > li'))
                  .map((li, idx) => (idx + 1) + '. ' + (li.innerText || '').trim())
                  .filter(Boolean)
                  .join('\\n');
              }
              const nestedLists = Array.from(el.querySelectorAll('ol, ul'));
              if (nestedLists.length > 0) {
                const listLines = [];
                let counter = 1;
                for (const listEl of nestedLists) {
                  for (const li of Array.from(listEl.querySelectorAll(':scope > li'))) {
                    const itemTxt = (li.innerText || '').trim();
                    if (itemTxt) {
                      listLines.push(counter + '. ' + itemTxt);
                      counter++;
                    }
                  }
                }
                if (listLines.length >= 2) {
                  return listLines.join('\\n');
                }
              }
              return (el.innerText || '').trim();
            }

            // 2. Collect message blocks inside center chat column (supports div[dir="auto"] used by Meta/StyleX!)
            const candidates = Array.from(
              document.querySelectorAll('article, [data-testid*="message" i], [class*="message" i], [class*="bubble" i], div[dir="auto"], ol, ul, p, pre')
            );
            const seenText = new Set();
            const blocks = [];

            for (const el of candidates) {
              const r = el.getBoundingClientRect();
              if (r.width < 80 || r.left < 48 || r.left > vw * 0.68) continue;
              // Exclude sticky bottom composer bar
              if (r.top > vh - 85 && r.height < 90 && el.closest('form, footer')) continue;
              if (el.closest('textarea, [contenteditable="true"]')) continue;

              const txt = readFormattedElementText(el);
              if (!txt || txt.length < 3 || txt.length > 6500) continue;
              if (ignoreRe.test(txt)) continue;
              if (seenText.has(txt)) continue;

              let isDuplicateSub = false;
              for (const prev of blocks) {
                if (prev.includes(txt)) { isDuplicateSub = true; break; }
              }
              if (isDuplicateSub) continue;
              for (let i = blocks.length - 1; i >= 0; i--) {
                const hasNumberedPrev = /^\\d+[.)]\\s+/m.test(blocks[i]);
                const hasNumberedCur = /^\\d+[.)]\\s+/m.test(txt);
                if (txt.includes(blocks[i]) && (!hasNumberedPrev || hasNumberedCur)) {
                  blocks.splice(i, 1);
                }
              }
              seenText.add(txt);
              blocks.push(txt);
            }

            const assistantBlocks = blocks.filter((b) => !isUserEchoBlock(b));
            const fullChatText = assistantBlocks.length
              ? assistantBlocks.join('\\n\\n')
              : blocks.join('\\n\\n');

            // 3. Parse numbered/bulleted lines ONLY from the latest assistant block so old turns never leak!
            const latestAssistant = assistantBlocks.length ? assistantBlocks[assistantBlocks.length - 1] : '';
            const lines = latestAssistant.split(/\\r?\\n/).map(l => l.trim()).filter(Boolean);
            const plainShortLines = [];

            for (const line of lines) {
              if (/^(?:\\d{1,3}[.):-]|[-•*▪▸])\\s+/.test(line)) {
                const kw = cleanCandidateKw(line);
                if (kw) kwSet.add(kw);
              } else {
                const kw = cleanCandidateKw(line);
                if (kw) plainShortLines.push(kw);
              }
            }

            if (kwSet.size === 0 && plainShortLines.length >= 4) {
              for (const kw of plainShortLines) kwSet.add(kw);
            }

            return {
              ok: true,
              url: location.href,
              title: document.title,
              blocks: blocks.slice(-14),
              assistantBlocks: assistantBlocks.slice(-12),
              conversationText: (assistantBlocks.length ? assistantBlocks.slice(-6).join('\\n\\n') : fullChatText.slice(-3000)),
              keywords: Array.from(kwSet).slice(0, 100),
            };
          })()`,
          returnByValue: true,
        },
        sid
      ).catch(() => null);

      return evalRes?.result?.value || { ok: false, conversationText: '', blocks: [], keywords: [] };
    });
  }

  /**
   * Harvest all browser cookies for the target Muse session via CDP Network.getAllCookies / Storage.getCookies.
   */
  async harvestBrowserCookies(id, preferredUrl = '') {
    const rt = this.running.get(id);
    if (!rt || !rt.debugPort) return [];
    return withCdpBrowserSession(rt.debugPort, async ({ call }) => {
      const res = await call('Storage.getCookies', {}).catch(() => null);
      const raw = res?.cookies || [];
      let hostFilter = '';
      if (preferredUrl) {
        try {
          const parts = new URL(preferredUrl).hostname.replace(/^www\./, '').split('.');
          hostFilter = parts.slice(-2).join('.');
        } catch (_) {}
      }
      const filtered = hostFilter
        ? raw.filter((c) => {
            const d = String(c.domain || '').toLowerCase();
            return d.includes(hostFilter) || d.includes('meta.') || d.includes('facebook.') || d.includes('manus.') || d.includes('muse.');
          })
        : raw;
      const picked = filtered.length ? filtered : raw;
      return picked.map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path || '/',
        secure: Boolean(c.secure),
        httpOnly: Boolean(c.httpOnly),
        sameSite: c.sameSite || undefined,
        expires: Number(c.expires) > 0 ? Number(c.expires) : undefined,
      }));
    });
  }

  /**
   * Open a companion webmail tab alongside the Muse tab (reusing if already open).
   */
  async openCompanionTab(id, url) {
    const rt = this.running.get(id);
    if (!rt || !rt.debugPort || !url) return;
    return withCdpBrowserSession(rt.debugPort, async ({ call }) => {
      const targets = await call('Target.getTargets');
      let host = '';
      try { host = new URL(url).hostname.replace(/^www\./, ''); } catch (_) {}
      const existing = (targets.targetInfos || []).find((t) => t.type === 'page' && host && (t.url || '').includes(host));
      if (existing) {
        const att = await call('Target.attachToTarget', { targetId: existing.targetId, flatten: true });
        await call('Page.navigate', { url }, att.sessionId).catch(() => {});
      } else {
        await call('Target.createTarget', { url }).catch(() => {});
      }
    });
  }

  /**
   * Pull the Muse tab to the foreground before typing email or 6-digit OTP.
   */
  async bringMuseTabToFront(id, museUrl = '') {
    const rt = this.running.get(id);
    if (!rt || !rt.debugPort) return;
    return withCdpBrowserSession(rt.debugPort, async ({ call }) => {
      const targets = await call('Target.getTargets');
      const pages = (targets.targetInfos || []).filter(
        (t) => t.type === 'page' && !t.url.startsWith('chrome-extension://') && !t.url.startsWith('devtools://')
      );
      let host = '';
      try { host = new URL(museUrl).hostname.replace(/^www\./, ''); } catch (_) {}
      const page =
        (host && pages.find((p) => (p.url || '').includes(host))) ||
        pages.find((p) => !/(tempmail|generator\.email|monteam|:8025|tuan09)/i.test(p.url || '')) ||
        pages[0];
      if (!page) return;
      const att = await call('Target.attachToTarget', { targetId: page.targetId, flatten: true });
      await call('Page.bringToFront', {}, att.sessionId).catch(() => {});
    });
  }

  /**
   * Passively inspect login / human-verification state on the Muse tab (NEVER interacts with challenges).
   */
  async inspectMuseLoginPage(id, museUrl = '') {
    const rt = this.running.get(id);
    if (!rt || !rt.debugPort) return { hasVerificationChallenge: false, isLoggedIn: false };
    return withCdpBrowserSession(rt.debugPort, async ({ call }) => {
      const targets = await call('Target.getTargets');
      const pages = (targets.targetInfos || []).filter(
        (t) => t.type === 'page' && !t.url.startsWith('chrome-extension://') && !t.url.startsWith('devtools://')
      );
      let host = '';
      try { host = new URL(museUrl).hostname.replace(/^www\./, ''); } catch (_) {}
      const page =
        (host && pages.find((p) => (p.url || '').includes(host))) ||
        pages.find((p) => !/(tempmail|generator\.email|monteam|:8025|tuan09)/i.test(p.url || '')) ||
        pages[0];
      if (!page) return { hasVerificationChallenge: false, isLoggedIn: false };

      const att = await call('Target.attachToTarget', { targetId: page.targetId, flatten: true });
      const res = await call(
        'Runtime.evaluate',
        {
          expression: `(function() {
            const txt = ((document.body && document.body.innerText) || '').slice(0, 4000);
            const hasCaptchaFrame = Boolean(document.querySelector(
              'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare.com"], iframe[src*="arkoselabs"], iframe[src*="funcaptcha"]'
            ));
            const challengeMatch = txt.match(/verify you are human|confirm you(?:'|’)re human|security check|xác minh bạn là con người|complete the security check|prove you are human/i);
            const hasComposer = Boolean(document.querySelector('textarea:not([disabled]), div[contenteditable="true"][role="textbox"], div[contenteditable="true"]'));
            const hasEmailOrOtp = Boolean(document.querySelector('input[type="email"], input[name*="email" i], input[autocomplete="one-time-code"]'));
            return {
              url: location.href,
              title: document.title,
              hasVerificationChallenge: hasCaptchaFrame || Boolean(challengeMatch),
              challengeHint: challengeMatch ? challengeMatch[0] : (hasCaptchaFrame ? 'Captcha Frame' : ''),
              isLoggedIn: hasComposer && !hasEmailOrOtp,
            };
          })()`,
          returnByValue: true,
        },
        att.sessionId
      ).catch(() => null);
      return res?.result?.value || { hasVerificationChallenge: false, isLoggedIn: false };
    });
  }

  /**
   * Locate Email login input on Muse/Meta login flow, type email address, and submit.
   */
  async typeEmailOnMuseLogin(id, email, museUrl = '') {
    const rt = this.running.get(id);
    if (!rt || !rt.debugPort) throw new Error(`Chrome "${id}" chưa chạy.`);
    return withCdpBrowserSession(rt.debugPort, async ({ call }) => {
      const targets = await call('Target.getTargets');
      const pages = (targets.targetInfos || []).filter(
        (t) => t.type === 'page' && !t.url.startsWith('chrome-extension://') && !t.url.startsWith('devtools://')
      );
      let host = '';
      try { host = new URL(museUrl).hostname.replace(/^www\./, ''); } catch (_) {}
      const page =
        (host && pages.find((p) => (p.url || '').includes(host))) ||
        pages.find((p) => !/(tempmail|generator\.email|monteam|:8025|tuan09)/i.test(p.url || '')) ||
        pages[0];
      if (!page) return { ok: false, error: 'Không tìm thấy tab Muse.' };

      const att = await call('Target.attachToTarget', { targetId: page.targetId, flatten: true });
      const sid = att.sessionId;
      await call('Page.bringToFront', {}, sid).catch(() => {});

      // Step A: Click "Log in" / "Sign in" / "Continue with email" button if email input isn't visible yet
      await call(
        'Runtime.evaluate',
        {
          expression: `(function() {
            const emailInp = document.querySelector('input[type="email"], input[name*="email" i], input[placeholder*="mail" i]');
            if (emailInp && emailInp.getBoundingClientRect().width > 30) return 'already_visible';
            const btns = Array.from(document.querySelectorAll('button, a, [role="button"]'));
            const emailBtn = btns.find(b => /continue with email|sign in with email|use email|tiếp tục bằng email|log in|sign in|đăng nhập/i.test((b.innerText || '').trim()));
            if (emailBtn) { emailBtn.click(); return 'clicked_open'; }
            return 'none';
          })()`,
          returnByValue: true,
        },
        sid
      ).catch(() => null);

      await sleep(1200);

      const focusRes = await call(
        'Runtime.evaluate',
        {
          expression: `(function() {
            const hasComposer = Boolean(document.querySelector('textarea:not([disabled]), div[contenteditable="true"][role="textbox"]'));
            const candidates = Array.from(document.querySelectorAll('input[type="email"], input[name*="email" i], input[autocomplete*="email" i], input[placeholder*="mail" i], input[type="text"]'));
            const inp = candidates.find(el => {
              const r = el.getBoundingClientRect();
              return !el.disabled && !el.readOnly && r.width > 60 && r.height > 14;
            });
            if (!inp) {
              return { found: false, alreadyLoggedIn: hasComposer, url: location.href };
            }
            inp.focus();
            inp.value = '';
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            return { found: true, url: location.href };
          })()`,
          returnByValue: true,
        },
        sid
      ).catch(() => null);

      const info = focusRes?.result?.value || {};
      if (!info.found) {
        return { ok: false, alreadyLoggedIn: Boolean(info.alreadyLoggedIn) };
      }

      await call('Input.insertText', { text: String(email) }, sid);
      await sleep(400);

      // Click Continue / Submit button or press Enter
      const clicked = await call(
        'Runtime.evaluate',
        {
          expression: `(function() {
            const btns = Array.from(document.querySelectorAll('button[type="submit"], button, [role="button"]'));
            const sub = btns.find(b => !b.disabled && /continue|next|send code|get code|sign in|log in|tiếp tục|gửi mã|đăng nhập/i.test((b.innerText || '').trim()) && b.getBoundingClientRect().width > 30);
            if (sub) { sub.click(); return true; }
            return false;
          })()`,
          returnByValue: true,
        },
        sid
      ).catch(() => null);

      if (!clicked?.result?.value) {
        await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, sid);
        await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, sid);
      }
      return { ok: true };
    });
  }

  /**
   * Type 6-digit OTP code into either a single code field or 6 split single-digit fields on Muse/Meta login.
   */
  async typeOtpOnMuseLogin(id, code6, museUrl = '') {
    const rt = this.running.get(id);
    if (!rt || !rt.debugPort) throw new Error(`Chrome "${id}" chưa chạy.`);
    const cleanCode = String(code6 || '').replace(/\D/g, '').slice(0, 6);
    return withCdpBrowserSession(rt.debugPort, async ({ call }) => {
      const targets = await call('Target.getTargets');
      const pages = (targets.targetInfos || []).filter(
        (t) => t.type === 'page' && !t.url.startsWith('chrome-extension://') && !t.url.startsWith('devtools://')
      );
      let host = '';
      try { host = new URL(museUrl).hostname.replace(/^www\./, ''); } catch (_) {}
      const page =
        (host && pages.find((p) => (p.url || '').includes(host))) ||
        pages.find((p) => !/(tempmail|generator\.email|monteam|:8025|tuan09)/i.test(p.url || '')) ||
        pages[0];
      if (!page) return { ok: false };

      const att = await call('Target.attachToTarget', { targetId: page.targetId, flatten: true });
      const sid = att.sessionId;
      await call('Page.bringToFront', {}, sid).catch(() => {});

      const focusOtp = await call(
        'Runtime.evaluate',
        {
          expression: `(function() {
            const visInputs = Array.from(document.querySelectorAll('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"])')).filter(el => {
              const r = el.getBoundingClientRect();
              return !el.disabled && r.width > 16 && r.height > 16;
            });
            const splitBoxes = visInputs.filter(el => Number(el.maxLength) === 1);
            if (splitBoxes.length >= 6) {
              splitBoxes[0].focus();
              return { mode: 'split', count: splitBoxes.length };
            }
            const single =
              visInputs.find(el => el.autocomplete === 'one-time-code' || /code|otp|pin|mã/i.test((el.placeholder || '') + ' ' + (el.name || '') + ' ' + (el.id || ''))) ||
              visInputs.find(el => el.type !== 'email');
            if (single) {
              single.focus();
              single.value = '';
              single.dispatchEvent(new Event('input', { bubbles: true }));
              return { mode: 'single' };
            }
            return { mode: 'none' };
          })()`,
          returnByValue: true,
        },
        sid
      ).catch(() => null);

      const mode = focusOtp?.result?.value?.mode || 'none';
      if (mode === 'none') return { ok: false };

      if (mode === 'split') {
        for (const digit of cleanCode) {
          await call('Input.insertText', { text: digit }, sid);
          await sleep(110);
        }
      } else {
        await call('Input.insertText', { text: cleanCode }, sid);
      }
      await sleep(400);

      const clicked = await call(
        'Runtime.evaluate',
        {
          expression: `(function() {
            const btns = Array.from(document.querySelectorAll('button[type="submit"], button, [role="button"]'));
            const sub = btns.find(b => !b.disabled && /verify|confirm|continue|submit|sign in|xác nhận|tiếp tục/i.test((b.innerText || '').trim()) && b.getBoundingClientRect().width > 30);
            if (sub) { sub.click(); return true; }
            return false;
          })()`,
          returnByValue: true,
        },
        sid
      ).catch(() => null);

      if (!clicked?.result?.value) {
        await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, sid);
        await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, sid);
      }
      return { ok: true };
    });
  }

  /**
   * Capture a live PNG screenshot (base64) of the active Shopee/page tab inside a Server Chrome instance!
   */
  async captureScreenshot(id, preferredUrl = '') {
    const rt = this.running.get(id);
    if (!rt || !rt.debugPort) throw new Error(`Chrome "${id}" hiện chưa chạy.`);

    return withCdpBrowserSession(rt.debugPort, async ({ call }) => {
      const targets = await call('Target.getTargets');
      const pages = (targets.targetInfos || []).filter(
        (t) => t.type === 'page' && !t.url.startsWith('chrome-extension://') && !t.url.startsWith('devtools://')
      );
      let prefHost = '';
      if (preferredUrl) {
        try { prefHost = new URL(preferredUrl).hostname.replace(/^www\./, ''); } catch (_) {}
      }
      const target =
        (prefHost && pages.find((p) => (p.url || '').includes(prefHost))) ||
        pages.find((p) => (p.url || '').includes('shopee.sg')) ||
        pages[0];
      if (!target) throw new Error('Không có tab trang web nào đang mở trong Chrome này.');

      const attached = await call('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      const sid = attached.sessionId;
      await call('Page.bringToFront', {}, sid).catch(() => {});
      const shot = await call('Page.captureScreenshot', { format: 'jpeg', quality: 75 }, sid);
      return {
        id,
        url: target.url,
        title: target.title,
        mimeType: 'image/jpeg',
        dataBase64: shot.data,
      };
    });
  }

  async autoStartConfigured() {
    const rows = await this.db.all(`SELECT id FROM chrome_instances WHERE auto_start = 1`);
    for (const r of rows) {
      try {
        await this.startInstance(r.id);
      } catch (e) {
        console.error(`[ChromeManager] Auto-start failed for ${r.id}:`, e.message);
      }
    }
  }

  async stopAll() {
    const ids = [...this.running.keys()];
    for (const id of ids) {
      await this.stopInstance(id).catch(() => {});
    }
  }
}
