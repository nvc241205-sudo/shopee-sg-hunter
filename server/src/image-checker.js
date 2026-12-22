/**
 * Shopee Product Image Counter & Batch Analyzer (`shopee-image-api` integrated ESM module)
 *
 * - Upstream endpoint: `https://apicheckvideoshopee.videoshopee.com/api/shopee/batch-analyze-images`
 *   (No cookie, no token/login required; supports full Shopee URLs & short links `s.shopee.sg`, `s.shopee.vn`, etc.)
 * - Multi-threaded worker pool (1..50 threads, default 8) with smart transient error retries (up to 8 attempts)
 *   and up to 6 post-batch retry sweeps at reduced concurrency so false "Sản phẩm KHÔNG TỒN TẠI" glitches recover.
 * - Instant cancellation (`stop()`) via `AbortController` + cancellable `sleep()`.
 * - Realtime SSE event broadcasting (`stats`, `result`, `started`, `throttle`, `sweep`, `sheet`, `done`, `stopped`).
 * - Automatic SQLite write-back (`image_check_results` + `products.images_count` & `products.product_description`).
 * - Exact 6-column export (`shopee_url, item_id, shop_id, title, images, description`) to `.xlsx`, `.csv`, `.json`,
 *   Apps Script Web App (`/exec`), and Antigravity Google Sheets (`docs.google.com/spreadsheets/d/...`).
 * - Optional Telegram Bot notifications (`start`, `progress`, `error spike`, `throttle`, `finish`).
 */

import zlib from 'node:zlib';
import { pushImageCheckRowsToGoogleSheet } from './google-sheets.js';

export const IMAGE_API_URL = 'https://apicheckvideoshopee.videoshopee.com/api/shopee/batch-analyze-images';

const DEFAULT_CFG = {
  concurrency: 8,
  requestTimeoutMs: 90000,
  delayMs: 300,
  maxAttempts: 8,
  maxSweeps: 6,
  throttlePauseSec: 0,
  sheetUrl: '',
  sheetName: '',
  retry: true,
  telegramBotToken: '',
  telegramChatId: '',
  telegramProgressMin: 15,
};

// ============================================================================
// 1. ERROR CLASSIFIER (ported from `shopee-image-api/classify.js` + `core.js`)
// ============================================================================
const COOKIE_WORDS = [
  'cookie', 'captcha', 'verification code',
  'csrf', 'unauthorized', 'unauthenticated', 'forbidden', 'not logged in', 'not login',
  'please log in', 'please login', 'log in again', 'login again', 're-login', 'relogin',
  'session expired', 'session invalid', 'invalid session', 'session timeout',
  'cookie expired', 'cookie invalid', 'invalid cookie', 'token expired', 'invalid token', 'access token',
  'security check', 'suspicious', 'robot check', 'anti-bot',
  'đăng nhập', 'phiên đăng nhập', 'xác minh', 'mã xác minh',
  '登录', '登陆', '登入', '未登录', '验证码', '安全验证', '登录失效', '登录已过期', '会话', 'cookie失效',
];

function isCookieError(msg) {
  const s = String(msg ?? '').toLowerCase();
  if (!s) return false;
  return COOKIE_WORDS.some((w) => s.includes(w));
}

function isPermanentImgErr(msg) {
  const s = String(msg ?? '').toLowerCase();
  return /invalid product url|unsupported country|could not extract|cannot extract|unable to extract|extract shop_id|extract item_id|đường dẫn không hợp lệ|sai định dạng url/.test(s);
}

export function extractShopAndItemFromUrl(urlStr) {
  const s = String(urlStr || '').trim();
  let m = s.match(/\/product\/(\d+)\/(\d+)/i);
  if (m) return { shop_id: m[1], item_id: m[2] };
  m = s.match(/-i\.(\d+)\.(\d+)/i);
  if (m) return { shop_id: m[1], item_id: m[2] };
  m = s.match(/\/(\d{5,})\/(\d{7,})(?:[/?#]|$)/);
  if (m) return { shop_id: m[1], item_id: m[2] };
  return { shop_id: '', item_id: '' };
}

export function normalizeImageCheckUrls(input) {
  let arr = [];
  if (Array.isArray(input)) arr = input;
  else if (typeof input === 'string') arr = input.split(/\r?\n/);
  const seen = new Set();
  const out = [];
  for (const raw of arr) {
    const s = String(raw || '').trim();
    if (!s || !/^https?:\/\//i.test(s)) continue;
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function stampSheetName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `CheckAnh_${p(d.getDate())}-${p(d.getMonth() + 1)}_${p(d.getHours())}h${p(d.getMinutes())}`;
}

// ============================================================================
// 2. TELEGRAM SETUP & NOTIFIER (ported from `tg-setup.js` & `telegram.js`)
// ============================================================================
export function maskTelegramToken(token) {
  const t = String(token || '');
  if (!t) return '';
  const i = t.indexOf(':');
  const head = i > 0 ? t.slice(0, i) : t.slice(0, 6);
  return `${head}:${'•'.repeat(8)}${t.slice(-4)}`;
}

export function explainTelegramError(desc) {
  const s = String(desc || '');
  if (/chat not found/i.test(s)) {
    return 'Telegram báo "không tìm thấy đoạn chat" — hãy mở con bot trên Telegram bấm Start trước, hoặc kiểm tra lại Chat ID.';
  }
  if (/bot was blocked/i.test(s)) {
    return 'Bạn đang chặn bot này trên Telegram. Hãy mở bot → bỏ chặn → bấm Start.';
  }
  if (/unauthorized/i.test(s)) {
    return 'Bot Token không đúng. Hãy copy lại từ @BotFather.';
  }
  if (/too many requests|retry after/i.test(s)) {
    return 'Telegram đang giới hạn tần suất, thử lại sau ít phút.';
  }
  return s || 'Telegram từ chối kết nối, không rõ lý do.';
}

export function parseTelegramInput(body, existingToken = '') {
  const b = body || {};
  let token = String(b.botToken ?? '').trim();
  let chat = String(b.chatId ?? '').trim();
  const pMinRaw = parseInt(b.progressMin, 10);
  const progressMin = Number.isFinite(pMinRaw) && pMinRaw > 0 ? Math.max(1, Math.min(240, pMinRaw)) : 15;

  if (!token && !chat) {
    return { ok: true, off: true, values: { botToken: '', chatId: '', progressMin } };
  }
  if (!token && existingToken) token = String(existingToken).trim();
  token = token.replace(/^bot(?=\d)/i, '').replace(/^["'<]+|["'>]+$/g, '');
  if (!token) {
    return { ok: false, error: 'Thiếu Bot Token. Nhắn @BotFather trên Telegram → /newbot để lấy.' };
  }
  if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(token)) {
    return { ok: false, error: 'Bot Token không đúng định dạng (VD: 8123456789:AAE...). Hãy copy lại từ @BotFather.' };
  }

  const m = chat.match(/-?\d{4,}/);
  if (m) chat = m[0];
  else if (!/^@[A-Za-z][A-Za-z0-9_]{3,}$/.test(chat)) {
    return { ok: false, error: 'Chat ID không đúng. Nhắn @userinfobot trên Telegram để lấy số Id (VD: 123456789).' };
  }

  return { ok: true, off: false, values: { botToken: token, chatId: chat, progressMin } };
}

export async function sendTelegramMessage(token, chat, text, base = 'https://api.telegram.org') {
  const resp = await fetch(`${base}/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chat,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    }),
  });
  return resp.json().catch(() => ({}));
}

function createTelegramNotifier({ token, chat, progressMin = 15, sheetName = '', getSnapshot }) {
  const TOKEN = String(token || '').trim();
  const CHAT = String(chat || '').trim();
  const pMin = Math.max(1, Number(progressMin) || 15);
  let lastStats = null;
  let winDone = 0;
  let winFail = 0;
  let lastWarn = 0;
  let progTimer = null;
  let lastSummary = null;
  let lastThrottleMsg = 0;

  const isOn = () => Boolean(TOKEN && CHAT);
  const escHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const dur = (ms) => {
    let s = Math.round((ms || 0) / 1000);
    const h = Math.floor(s / 3600);
    s -= h * 3600;
    const m = Math.floor(s / 60);
    s -= m * 60;
    return (h ? `${h}h` : '') + (m ? `${m}p` : '') + `${s}s`;
  };
  const progLine = (st) => {
    if (!st) return '';
    return `\nĐã xong ${st.done || 0}/${st.total || 0} · ✅ ${st.ok || 0} · ❌ ${(st.fail || 0) + (st.urlfail || 0)} · 🖼️ ${st.images || 0} ảnh`;
  };

  async function sendWithRetry(text) {
    if (!isOn()) return null;
    for (let tries = 1; tries <= 3; tries++) {
      try {
        const d = await sendTelegramMessage(TOKEN, CHAT, text);
        if (d && d.ok) return d;
        const desc = (d && d.description) || '';
        if (/chat not found|unauthorized|bot was blocked|deactivated/i.test(desc) || tries >= 3) return d;
        const wait = d?.parameters?.retry_after ? d.parameters.retry_after * 1000 : tries * 3500;
        await new Promise((r) => setTimeout(r, wait));
      } catch (_) {
        if (tries >= 3) return null;
        await new Promise((r) => setTimeout(r, tries * 3500));
      }
    }
    return null;
  }

  function checkSpike(st) {
    if (!st) return;
    const done = st.done || 0;
    const fail = st.fail || 0;
    if (done < winDone) {
      winDone = done;
      winFail = fail;
      return;
    }
    if (done - winDone < 100) return;
    const dDone = done - winDone;
    const dFail = fail - winFail;
    winDone = done;
    winFail = fail;
    const rate = dDone > 0 ? dFail / dDone : 0;
    const now = Date.now();
    if (rate >= 0.5 && now - lastWarn > 8 * 60000) {
      lastWarn = now;
      sendWithRetry(
        `⚠️ <b>Check Ảnh Shopee — Lỗi tăng cao</b>\n${Math.round(rate * 100)}% lỗi trong 100 link gần nhất. Cân nhắc hạ số luồng.${progLine(st)}`
      ).catch(() => {});
    }
  }

  return {
    begin(total, conc, toSec) {
      if (isOn()) {
        sendWithRetry(
          `▶️ <b>Bắt đầu Check Ảnh Shopee</b>\nTab: <b>${escHtml(sheetName || 'Mặc định')}</b> · ${total} link · ${conc} luồng · chờ ${toSec}s/link`
        ).catch(() => {});
      }
    },
    startProgress() {
      if (!isOn()) return;
      progTimer = setInterval(() => {
        const snap = getSnapshot ? getSnapshot() : null;
        if (!snap || snap.finished) return;
        sendWithRetry(`📊 <b>Tiến độ Check Ảnh</b>${progLine(snap.stats)}`).catch(() => {});
      }, pMin * 60000);
      if (progTimer.unref) progTimer.unref();
    },
    onEvent(t, p) {
      if (!isOn()) return;
      if (t === 'stats' || t === 'started') {
        lastStats = p;
        checkSpike(p);
      } else if (t === 'throttle') {
        if (p && p.waitMs >= 120000 && Date.now() - lastThrottleMsg > 15 * 60000) {
          lastThrottleMsg = Date.now();
          sendWithRetry(
            `🐢 <b>Server đang chặn tần suất</b>\nTự nghỉ ${Math.round(p.waitMs / 1000)}s rồi chạy tiếp (lần ${p.hits}).${progLine(lastStats)}`
          ).catch(() => {});
        }
      } else if (t === 'done' || t === 'stopped') {
        if (progTimer) {
          clearInterval(progTimer);
          progTimer = null;
        }
        lastSummary = { kind: t, sum: p };
      }
    },
    stop() {
      if (progTimer) {
        clearInterval(progTimer);
        progTimer = null;
      }
    },
    async finish(sheetInfo) {
      if (!isOn() || !lastSummary) return;
      const s = lastSummary;
      lastSummary = null;
      const p = s.sum || {};
      let txt =
        (s.kind === 'stopped' ? '⏹ <b>ĐÃ DỪNG CHECK ẢNH</b>' : '✅ <b>CHECK ẢNH HOÀN TẤT</b>') +
        `\nTổng ${p.total || 0} · ✅ ${p.ok || 0} · ❌ ${(p.fail || 0) + (p.urlfail || 0)} · 🖼️ ${p.images || 0} ảnh` +
        `\n⏱ ${dur(p.elapsedMs)}${p.sweeps ? ` · đã quét lại ${p.sweeps} vòng` : ''}`;
      if (sheetInfo && sheetInfo.note) {
        txt += `\n📊 ${escHtml(sheetInfo.note)}`;
      }
      await sendWithRetry(txt);
    },
  };
}

// ============================================================================
// 3. MULTI-THREADED BATCH IMAGE ENGINE (ported from `shopee-image-api/core.js`)
// ============================================================================
function createImageCheckRun(opts) {
  const urls = opts.urls.slice();
  const concurrency = Math.max(1, Math.min(50, Number(opts.concurrency) || 8));
  const timeoutMs = Math.max(10000, Math.min(180000, Number(opts.requestTimeoutMs) || 90000));
  const delayMs = opts.delayMs == null ? 300 : Number(opts.delayMs);
  const maxAttempts = Math.max(1, Number(opts.maxAttempts) || 8);
  const maxSweeps = opts.maxSweeps == null ? 6 : Math.max(0, Number(opts.maxSweeps));
  const throttleBaseMs = Math.max(0, Number(opts.throttleBaseMs) || 0);
  const emit = opts.onEvent || (() => {});
  const onRecordSaved = opts.onRecordSaved || null;

  const queue = urls.slice();
  const queued = new Set();
  const order = urls.slice();
  const urlIndexMap = new Map(urls.map((u, idx) => [u, idx]));
  const results = {};
  let inFlight = 0;
  let stopped = false;
  let finished = false;
  let sweepsUsed = 0;
  let throttleUntil = 0;
  let throttleHits = 0;
  let lastThrottleEmit = 0;
  const waiters = [];
  const activeCtrls = new Set();
  const sleepCancels = new Set();
  const retrying = new Set();
  const startedAt = Date.now();

  const stats = {
    total: urls.length,
    done: 0,
    ok: 0,
    fail: 0,
    urlfail: 0,
    images: 0,
    running: 0,
    retries: 0,
  };

  function sleep(ms) {
    return new Promise((res) => {
      let isDone = false;
      const t = setTimeout(() => {
        if (isDone) return;
        isDone = true;
        sleepCancels.delete(cancel);
        res();
      }, ms);
      function cancel() {
        if (isDone) return;
        isDone = true;
        clearTimeout(t);
        sleepCancels.delete(cancel);
        res();
      }
      sleepCancels.add(cancel);
    });
  }

  function backoff(ms) {
    return sleep(Math.round(Math.min(ms, 6000) * (0.75 + Math.random() * 0.5)));
  }

  function releaseWaiters() {
    const w = waiters.splice(0, waiters.length);
    for (const fn of w) fn();
  }

  function gate() {
    if (stopped) return Promise.resolve();
    if (Date.now() >= throttleUntil) return Promise.resolve();
    return new Promise((res) => waiters.push(res));
  }

  function wakeAfterThrottle() {
    const wait = throttleUntil - Date.now();
    if (wait > 0) {
      setTimeout(() => {
        if (!stopped) releaseWaiters();
      }, wait + 10);
    }
  }

  function pushStats() {
    stats.running = inFlight;
    emit('stats', { ...stats, elapsedMs: Date.now() - startedAt });
  }

  function stop() {
    if (finished) return;
    stopped = true;
    releaseWaiters();
    for (const c of sleepCancels) c();
    sleepCancels.clear();
    for (const ctrl of activeCtrls) {
      try { ctrl.abort(); } catch (_) {}
    }
    activeCtrls.clear();
  }

  function unaccount(rec) {
    stats.done--;
    if (rec.success) {
      stats.ok--;
      stats.images -= Number(rec.images_count) || 0;
    } else if (rec.retryable) {
      stats.fail--;
    } else {
      stats.urlfail--;
    }
  }

  function claim(url) {
    const old = results[url];
    if (!old) return true;
    if (!retrying.has(url)) return false;
    unaccount(old);
    retrying.delete(url);
    return true;
  }

  function record(url, rec) {
    if (!claim(url)) return;
    const fullRec = {
      idx: urlIndexMap.get(url) ?? 0,
      checked_at: Date.now(),
      ...rec,
    };
    results[url] = fullRec;
    stats.done++;
    if (fullRec.success) {
      stats.ok++;
      stats.images += Number(fullRec.images_count) || 0;
    } else if (fullRec.retryable) {
      stats.fail++;
    } else {
      stats.urlfail++;
    }
    emit('result', fullRec);
    if (onRecordSaved) {
      Promise.resolve(onRecordSaved(fullRec)).catch(() => {});
    }
  }

  function recordFail(url, error) {
    const parsedIds = extractShopAndItemFromUrl(url);
    record(url, {
      url,
      country: '',
      item_id: parsedIds.item_id,
      shop_id: parsedIds.shop_id,
      name: '',
      desc: '',
      image1: '',
      images_count: 0,
      samples: [],
      success: false,
      error: error || 'Lỗi tạm thời',
      retryable: true,
    });
  }

  function collectRetryable() {
    const out = [];
    for (const u of order) {
      const r = results[u];
      if (r && !r.success && r.retryable) out.push(u);
    }
    return out;
  }

  async function postOne(url) {
    const ctrl = new AbortController();
    activeCtrls.add(ctrl);
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const body = JSON.stringify({ urls: [url], cookie: '', delay: 0.3 });
      const res = await fetch(IMAGE_API_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: ctrl.signal,
      });
      let text = '';
      let json = null;
      try {
        text = await res.text();
        json = JSON.parse(text);
      } catch (_) {}
      return { status: res.status, json, text };
    } finally {
      clearTimeout(t);
      activeCtrls.delete(ctrl);
    }
  }

  async function attempt(url) {
    let delay = 900;
    let timeouts = 0;
    const fallbackIds = extractShopAndItemFromUrl(url);

    for (let a = 1; a <= maxAttempts; a++) {
      if (stopped) return { kind: 'stopped' };
      await gate();
      if (stopped) return { kind: 'stopped' };

      let resp;
      try {
        resp = await postOne(url);
      } catch (e) {
        if (stopped) return { kind: 'stopped' };
        if (e && e.name === 'AbortError') {
          timeouts++;
          if (timeouts >= 3 || a >= maxAttempts) {
            return { kind: 'fail', error: `Quá thời gian chờ (${timeouts} lần)` };
          }
          stats.retries++;
          await backoff(500);
          continue;
        }
        const em = `Mạng: ${(e && e.message) || e}`;
        if (a >= maxAttempts) return { kind: 'fail', error: em };
        stats.retries++;
        await backoff(delay);
        delay *= 1.7;
        continue;
      }

      const s = resp.status;
      if (s === 429) {
        throttleUntil = Date.now() + Math.min(15000, delay * 2);
        wakeAfterThrottle();
        if (a >= maxAttempts) return { kind: 'fail', error: 'Bị giới hạn tần suất (HTTP 429)' };
        stats.retries++;
        await backoff(delay * 2);
        delay *= 2;
        continue;
      }
      if (s === 400) {
        return {
          kind: 'urlfail',
          rec: {
            url,
            country: '',
            item_id: fallbackIds.item_id,
            shop_id: fallbackIds.shop_id,
            name: '',
            desc: '',
            image1: '',
            images_count: 0,
            samples: [],
            success: false,
            error: 'URL không hợp lệ (HTTP 400)',
            retryable: false,
          },
        };
      }
      if (s >= 500 || s !== 200) {
        if (a >= maxAttempts) return { kind: 'fail', error: `HTTP ${s}` };
        stats.retries++;
        await backoff(delay);
        delay *= 1.7;
        continue;
      }

      const data = resp.json;
      if (!data) {
        if (a >= maxAttempts) return { kind: 'fail', error: 'Phản hồi không phải JSON' };
        stats.retries++;
        await backoff(delay);
        delay *= 1.7;
        continue;
      }

      if (data.sign_error) {
        if (a >= maxAttempts) return { kind: 'fail', error: `Lỗi chữ ký (sign_error) sau ${maxAttempts} lần thử` };
        stats.retries++;
        await backoff(delay);
        delay *= 1.6;
        continue;
      }

      const r = Array.isArray(data.results) ? data.results[0] : null;
      if (!r) {
        const topMsg = data.error || data.message || '';
        if (a >= maxAttempts) return { kind: 'fail', error: topMsg || 'Không có kết quả trả về' };
        stats.retries++;
        await backoff(delay);
        delay *= 1.7;
        continue;
      }

      if (r.success) {
        throttleHits = 0;
        const imgs = Array.isArray(r.product_images)
          ? r.product_images
              .map((v) => (v && (typeof v === 'string' ? v : v.url || v.image || '')))
              .filter(Boolean)
          : [];
        const imgCount = Number(r.images_count) || imgs.length || 0;
        return {
          kind: 'ok',
          rec: {
            url,
            country: String(r.country_name || ''),
            item_id: String(r.item_id || fallbackIds.item_id || ''),
            shop_id: String(r.shop_id || fallbackIds.shop_id || ''),
            name: String(r.product_name || ''),
            desc: String(r.product_description || ''),
            image1: String(imgs[0] || ''),
            images_count: imgCount,
            samples: imgs,
            success: true,
            error: '',
            retryable: false,
          },
        };
      }

      const emsg = String(r.error || data.error || 'Lỗi không rõ');
      if (r.throttled === true || /throttle|tạm bị chặn/i.test(emsg)) {
        throttleHits++;
        if (throttleBaseMs > 0) {
          const waitMs = Math.min(throttleBaseMs * 10, throttleBaseMs * throttleHits);
          if (Date.now() + 2000 > throttleUntil) {
            throttleUntil = Date.now() + waitMs;
            emit('throttle', { waitMs, hits: throttleHits, until: throttleUntil });
            wakeAfterThrottle();
            pushStats();
          }
        } else if (Date.now() - lastThrottleEmit > 10000) {
          lastThrottleEmit = Date.now();
          emit('throttle', { waitMs: 0, hits: throttleHits });
          pushStats();
        }
        if (a >= 2) return { kind: 'fail', error: 'Server chặn tần suất (throttle)' };
        stats.retries++;
        if (throttleBaseMs === 0) await backoff(300);
        continue;
      }

      if (isPermanentImgErr(emsg)) {
        return {
          kind: 'urlfail',
          rec: {
            url,
            country: String(r.country_name || ''),
            item_id: String(r.item_id || fallbackIds.item_id || ''),
            shop_id: String(r.shop_id || fallbackIds.shop_id || ''),
            name: '',
            desc: '',
            image1: '',
            images_count: 0,
            samples: [],
            success: false,
            error: emsg,
            retryable: false,
          },
        };
      }

      // Treat upstream transient / false "Product not found" / cookie-like hiccups as retryable
      if (a >= maxAttempts) {
        return { kind: 'fail', error: isCookieError(emsg) ? `Upstream yêu cầu thử lại: ${emsg}` : emsg };
      }
      stats.retries++;
      await backoff(delay);
      delay *= 1.6;
    }

    return { kind: 'fail', error: 'Hết số lần thử' };
  }

  function nextUrl() {
    while (queue.length > 0) {
      const u = queue.shift();
      queued.delete(u);
      if (!results[u] || retrying.has(u)) return u;
    }
    return undefined;
  }

  async function worker() {
    while (true) {
      if (stopped) return;
      await gate();
      if (stopped) return;

      const url = nextUrl();
      if (url === undefined) {
        if (inFlight === 0 && queue.length === 0) return;
        await sleep(60);
        continue;
      }

      inFlight++;
      pushStats();
      let res;
      try {
        res = await attempt(url);
      } catch (e) {
        res = { kind: 'fail', error: `Lỗi engine: ${(e && e.message) || e}` };
      }
      inFlight--;

      if (res.kind === 'ok' || res.kind === 'urlfail') record(url, res.rec);
      else if (res.kind === 'fail') recordFail(url, res.error);

      pushStats();
      if (delayMs && !stopped) {
        await sleep(delayMs * (0.6 + Math.random() * 0.8));
      }
    }
  }

  async function start() {
    emit('started', { total: stats.total, concurrency });
    pushStats();
    const beat = setInterval(() => {
      if (!finished) pushStats();
    }, 2000);
    if (beat.unref) beat.unref();

    while (true) {
      const conc = sweepsUsed === 0 ? concurrency : Math.max(4, Math.floor(concurrency / 2));
      const n = Math.min(conc, Math.max(1, queue.length));
      const workers = [];
      for (let i = 0; i < n; i++) workers.push(worker());
      await Promise.all(workers);
      if (stopped) break;

      const fails = collectRetryable();
      if (!fails.length || sweepsUsed >= maxSweeps) break;
      sweepsUsed++;
      for (const u of fails) {
        retrying.add(u);
        if (!queued.has(u)) {
          queue.push(u);
          queued.add(u);
        }
      }
      emit('sweep', { sweep: sweepsUsed, maxSweeps, count: fails.length });
      pushStats();
    }

    finished = true;
    clearInterval(beat);
    const summary = { ...stats, elapsedMs: Date.now() - startedAt, stopped, sweeps: sweepsUsed };
    emit(stopped ? 'stopped' : 'done', summary);
    return summary;
  }

  return {
    start,
    stop,
    snapshot: () => ({
      order,
      results,
      stats: { ...stats, elapsedMs: Date.now() - startedAt },
      finished,
      stopped,
    }),
  };
}

// ============================================================================
// 4. ZERO-DEPENDENCY .XLSX / .CSV / .JSON 6-COLUMN EXPORTER (`xlsx-mini.js`)
// ============================================================================
function xmlEsc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
}

function colName(i) {
  let s = '';
  let n = i + 1;
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function zipStoreBuffers(files) {
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const f of files) {
    const nameB = Buffer.from(f.name, 'utf8');
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data, 'utf8');
    const crc = zlib.crc32(data) >>> 0;

    const lh = Buffer.alloc(30 + nameB.length);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(0, 8);
    lh.writeUInt16LE(dosTime, 10);
    lh.writeUInt16LE(dosDate, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameB.length, 26);
    lh.writeUInt16LE(0, 28);
    nameB.copy(lh, 30);
    locals.push(lh, data);

    const ch = Buffer.alloc(46 + nameB.length);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(0, 10);
    ch.writeUInt16LE(dosTime, 12);
    ch.writeUInt16LE(dosDate, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameB.length, 28);
    ch.writeUInt32LE(offset, 42);
    nameB.copy(ch, 46);
    centrals.push(ch);

    offset += lh.length + data.length;
  }

  const cdSize = centrals.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, ...centrals, eocd]);
}

export function buildImageExportRows(rows, { maxImages = 0, minImages = 0, onlyOk = false } = {}) {
  let list = Array.isArray(rows) ? rows.slice() : [];
  if (onlyOk || maxImages > 0 || minImages > 0) {
    list = list.filter((r) => r && r.success);
  }
  if (maxImages > 0) {
    list = list.filter((r) => (Number(r.images_count) || 0) < maxImages);
  }
  if (minImages > 0) {
    list = list.filter((r) => (Number(r.images_count) || 0) >= minImages);
  }
  return list;
}

export function buildImageCheckXlsxBuffer(rows, { sheetName = 'San pham' } = {}) {
  const safeSheetName =
    String(sheetName || 'San pham')
      .replace(/[\\/?*[\]:]/g, ' ')
      .trim()
      .slice(0, 31) || 'San pham';
  const toNum = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
  };
  const aoa = [
    [
      'shopee_url',
      'item_id',
      'shop_id',
      'title',
      'images',
      'description',
      'price_sgd',
      'commission_rate',
      'commission_sgd',
      'commission_usd',
    ],
    ...rows.map((r) => [
      String(r.url || ''),
      String(r.item_id || ''),
      String(r.shop_id || ''),
      String(r.name || r.title || ''),
      String(r.image1 || ''),
      String(r.desc || ''),
      toNum(r.price ?? r.price_sgd ?? 0),
      toNum(r.commission_rate ?? 0),
      toNum(r.commission_money ?? r.commission_sgd ?? 0),
      toNum(r.commission_usd ?? 0),
    ]),
  ];

  const rowsXml = aoa
    .map((row, ri) => {
      const cells = row
        .map((v, ci) => {
          const ref = colName(ci) + (ri + 1);
          if (typeof v === 'number' && Number.isFinite(v)) {
            return `<c r="${ref}"><v>${v}</v></c>`;
          }
          return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(v)}</t></is></c>`;
        })
        .join('');
      return `<row r="${ri + 1}">${cells}</row>`;
    })
    .join('');

  const sheet =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<cols>' +
    '<col min="1" max="1" width="52" customWidth="1"/>' +
    '<col min="2" max="2" width="16" customWidth="1"/>' +
    '<col min="3" max="3" width="14" customWidth="1"/>' +
    '<col min="4" max="4" width="58" customWidth="1"/>' +
    '<col min="5" max="5" width="48" customWidth="1"/>' +
    '<col min="6" max="6" width="60" customWidth="1"/>' +
    '<col min="7" max="7" width="13" customWidth="1"/>' +
    '<col min="8" max="8" width="16" customWidth="1"/>' +
    '<col min="9" max="9" width="16" customWidth="1"/>' +
    '<col min="10" max="10" width="16" customWidth="1"/>' +
    '</cols>' +
    `<sheetData>${rowsXml}</sheetData></worksheet>`;

  const workbook =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheets><sheet name="${xmlEsc(safeSheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`;

  const wbRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
    '</Relationships>';

  const rootRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>';

  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    '</Types>';

  return zipStoreBuffers([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rootRels },
    { name: 'xl/workbook.xml', data: workbook },
    { name: 'xl/_rels/workbook.xml.rels', data: wbRels },
    { name: 'xl/worksheets/sheet1.xml', data: sheet },
  ]);
}

export function buildImageCheckCsv(rows) {
  const escCsv = (v) => {
    const s = String(v ?? '');
    return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [
    'shopee_url,item_id,shop_id,title,images,description,price_sgd,commission_rate,commission_sgd,commission_usd',
    ...rows.map((r) =>
      [
        escCsv(r.url || ''),
        escCsv(r.item_id || ''),
        escCsv(r.shop_id || ''),
        escCsv(r.name || r.title || ''),
        escCsv(r.image1 || ''),
        escCsv(r.desc || ''),
        escCsv(Number(r.price ?? r.price_sgd ?? 0) || 0),
        escCsv(Number(r.commission_rate ?? 0) || 0),
        escCsv(Number(r.commission_money ?? r.commission_sgd ?? 0) || 0),
        escCsv(Number(r.commission_usd ?? 0) || 0),
      ].join(',')
    ),
  ];
  return '\uFEFF' + lines.join('\r\n');
}

export function buildImageCheckJson(rows) {
  const arr = rows.map((r) => ({
    shopee_url: String(r.url || ''),
    item_id: String(r.item_id || ''),
    shop_id: String(r.shop_id || ''),
    title: String(r.name || r.title || ''),
    images: String(r.image1 || ''),
    description: String(r.desc || ''),
    price_sgd: Number(r.price ?? r.price_sgd ?? 0) || 0,
    commission_rate: Number(r.commission_rate ?? 0) || 0,
    commission_sgd: Number(r.commission_money ?? r.commission_sgd ?? 0) || 0,
    commission_usd: Number(r.commission_usd ?? 0) || 0,
  }));
  return JSON.stringify(arr, null, 2);
}

// ============================================================================
// 5. STATEFUL MANAGER & SQLITE PERSISTENCE + SSE PUB/SUB (PER-WORKSPACE ISOLATED)
// ============================================================================
const imgSlotsByWs = new Map();

function getImgSlot(wsId = 'default') {
  const key = String(wsId || 'default').trim().toLowerCase() || 'default';
  if (!imgSlotsByWs.has(key)) {
    imgSlotsByWs.set(key, {
      activeRun: null,
      lastPhase: 'idle',
      lastStats: null,
      cachedDbLoaded: false,
      persistedRowsCache: [],
      sseSubscribers: new Set(),
    });
  }
  return imgSlotsByWs.get(key);
}

function sseWrite(res, type, payload) {
  try {
    res.write(`data: ${JSON.stringify({ type, payload })}\n\n`);
  } catch (_) {}
}

export function broadcastImageCheckEvent(type, payload, wsId = 'default') {
  const slot = getImgSlot(wsId);
  if (type === 'stats' || type === 'started') slot.lastStats = payload;
  if (type === 'done') slot.lastPhase = 'done';
  if (type === 'stopped') slot.lastPhase = 'stopped';
  for (const client of slot.sseSubscribers) {
    sseWrite(client, type, payload);
  }
}

export function subscribeImageCheckEvents(req, res, wsId = 'default') {
  const slot = getImgSlot(wsId);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  });
  res.write(': ok\n\n');
  slot.sseSubscribers.add(res);
  if (slot.lastStats) sseWrite(res, 'stats', slot.lastStats);

  const ka = setInterval(() => {
    try {
      res.write(': ka\n\n');
    } catch (_) {}
  }, 20000);
  if (ka.unref) ka.unref();

  req.on('close', () => {
    clearInterval(ka);
    slot.sseSubscribers.delete(res);
  });
}

export async function getImageCheckerConfig(db) {
  const row = await db.get(`SELECT value_json FROM app_settings WHERE key = 'image_checker_config'`);
  let saved = {};
  if (row?.value_json) {
    try {
      saved = JSON.parse(row.value_json);
    } catch (_) {}
  }
  return { ...DEFAULT_CFG, ...saved };
}

export async function saveImageCheckerConfig(db, partial = {}) {
  const cur = await getImageCheckerConfig(db);
  const next = { ...cur, ...partial };
  await db.run(
    `INSERT INTO app_settings (key, value_json, updated_at) VALUES ('image_checker_config', ?, ?)
     ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    [JSON.stringify(next), Date.now()]
  );
  return next;
}

async function ensurePersistedRowsLoaded(db, wsId = 'default') {
  const slot = getImgSlot(wsId);
  if (slot.cachedDbLoaded || slot.activeRun) return;
  slot.cachedDbLoaded = true;
  try {
    const dbRows = await db.all(`SELECT * FROM image_check_results ORDER BY idx ASC`);
    if (dbRows.length > 0) {
      slot.persistedRowsCache = dbRows.map((r) => {
        let samples = [];
        try {
          samples = JSON.parse(r.images_json || '[]');
        } catch (_) {}
        return {
          idx: Number(r.idx) || 0,
          url: r.url,
          country: r.country || '',
          item_id: r.item_id || '',
          shop_id: r.shop_id || '',
          name: r.name || '',
          image1: r.image1 || '',
          samples,
          images_count: Number(r.images_count) || 0,
          desc: r.description || '',
          success: Boolean(r.success),
          error: r.error || '',
          retryable: Boolean(r.retryable),
          checked_at: Number(r.checked_at) || 0,
        };
      });
      let ok = 0;
      let fail = 0;
      let images = 0;
      for (const r of slot.persistedRowsCache) {
        if (r.success) {
          ok++;
          images += r.images_count;
        } else {
          fail++;
        }
      }
      slot.lastPhase = 'done';
      slot.lastStats = {
        total: slot.persistedRowsCache.length,
        done: slot.persistedRowsCache.length,
        ok,
        fail,
        urlfail: 0,
        images,
        running: 0,
        retries: 0,
      };
    }
  } catch (_) {}
}

export async function getImageCheckerState(db, wsId = 'default') {
  const slot = getImgSlot(wsId);
  await ensurePersistedRowsLoaded(db, wsId);
  const cfg = await getImageCheckerConfig(db);
  return {
    ok: true,
    endpoint: IMAGE_API_URL,
    phase: slot.activeRun && !slot.activeRun.snapshot().finished ? 'running' : slot.lastPhase,
    stats: slot.activeRun ? slot.activeRun.snapshot().stats : slot.lastStats,
    config: {
      concurrency: cfg.concurrency,
      requestTimeoutMs: cfg.requestTimeoutMs,
      sheetUrl: cfg.sheetUrl || '',
      sheetName: cfg.sheetName || '',
      retry: cfg.retry !== false,
    },
    telegram: {
      on: Boolean(cfg.telegramBotToken && cfg.telegramChatId),
      tokenMasked: maskTelegramToken(cfg.telegramBotToken),
      chatId: cfg.telegramChatId || '',
      progressMin: cfg.telegramProgressMin || 15,
    },
  };
}

export async function getImageCheckerResults(db, wsId = 'default') {
  const slot = getImgSlot(wsId);
  await ensurePersistedRowsLoaded(db, wsId);
  if (slot.activeRun) {
    const sn = slot.activeRun.snapshot();
    const rows = sn.order.map((u) => sn.results[u]).filter(Boolean);
    return {
      ok: true,
      phase: sn.finished ? (sn.stopped ? 'stopped' : 'done') : 'running',
      stats: sn.stats,
      rows,
    };
  }
  return {
    ok: true,
    phase: slot.lastPhase,
    stats: slot.lastStats,
    rows: slot.persistedRowsCache,
  };
}

async function persistOneImageResultToDb(db, rec) {
  try {
    await db.run(
      `INSERT INTO image_check_results
       (idx, url, country, item_id, shop_id, name, image1, images_json, images_count, description, success, error, retryable, checked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (url) DO UPDATE SET
         idx = excluded.idx,
         country = excluded.country,
         item_id = excluded.item_id,
         shop_id = excluded.shop_id,
         name = excluded.name,
         image1 = excluded.image1,
         images_json = excluded.images_json,
         images_count = excluded.images_count,
         description = excluded.description,
         success = excluded.success,
         error = excluded.error,
         retryable = excluded.retryable,
         checked_at = excluded.checked_at`,
      [
        Number(rec.idx) || 0,
        String(rec.url || ''),
        String(rec.country || ''),
        String(rec.item_id || ''),
        String(rec.shop_id || ''),
        String(rec.name || ''),
        String(rec.image1 || ''),
        JSON.stringify(Array.isArray(rec.samples) ? rec.samples : []),
        Number(rec.images_count) || 0,
        String(rec.desc || ''),
        rec.success ? 1 : 0,
        String(rec.error || ''),
        rec.retryable ? 1 : 0,
        Number(rec.checked_at) || Date.now(),
      ]
    );

    // Enrich main `products` warehouse table if `item_id` matches!
    if (rec.success && rec.item_id) {
      await db.run(
        `UPDATE products
         SET images_count = ?,
             product_description = CASE WHEN ? <> '' THEN ? ELSE product_description END,
             image_url = CASE WHEN image_url = '' AND ? <> '' THEN ? ELSE image_url END,
             images_checked_at = ?
         WHERE region = 'sg' AND item_id = ?`,
        [
          Number(rec.images_count) || 0,
          String(rec.desc || ''),
          String(rec.desc || ''),
          String(rec.image1 || ''),
          String(rec.image1 || ''),
          Date.now(),
          String(rec.item_id),
        ]
      );
    }
  } catch (_) {}
}

export async function startImageCheckBatch(db, body = {}, wsId = 'default') {
  const slot = getImgSlot(wsId);
  if (slot.activeRun && !slot.activeRun.snapshot().finished) {
    throw new Error('Đang có phiên Check Ảnh đang chạy. Hãy bấm Dừng trước khi chạy mẻ mới.');
  }

  const urls = normalizeImageCheckUrls(body.urls);
  if (!urls.length) {
    throw new Error('Danh sách URL sản phẩm trống. Hãy dán ít nhất 1 link sản phẩm Shopee.');
  }

  const cfg = await getImageCheckerConfig(db);
  const concurrency = Math.max(1, Math.min(50, Number(body.concurrency) || cfg.concurrency || 8));
  const timeoutMs = Math.max(10000, Math.min(180000, Number(body.timeoutMs) || cfg.requestTimeoutMs || 90000));
  const retry = body.retry !== false;
  const sweeps = retry ? Number(cfg.maxSweeps) || 6 : 0;
  const sheetUrl = typeof body.sheetUrl === 'string' ? body.sheetUrl.trim() : cfg.sheetUrl || '';
  const userSheetName = typeof body.sheetName === 'string' ? body.sheetName.trim() : cfg.sheetName || '';
  const effectiveSheetName = userSheetName || stampSheetName();

  await saveImageCheckerConfig(db, {
    concurrency,
    requestTimeoutMs: timeoutMs,
    retry,
    sheetUrl,
    sheetName: userSheetName,
  });

  // Reset previous batch table in SQLite for clean fresh run
  await db.run(`DELETE FROM image_check_results`);
  slot.persistedRowsCache = [];
  slot.cachedDbLoaded = true;

  const tg = createTelegramNotifier({
    token: cfg.telegramBotToken,
    chat: cfg.telegramChatId,
    progressMin: cfg.telegramProgressMin,
    sheetName: effectiveSheetName,
    getSnapshot: () => (slot.activeRun ? slot.activeRun.snapshot() : { finished: true }),
  });
  tg.begin(urls.length, concurrency, Math.round(timeoutMs / 1000));

  slot.lastPhase = 'running';
  const theRun = createImageCheckRun({
    urls,
    concurrency,
    requestTimeoutMs: timeoutMs,
    delayMs: cfg.delayMs || 300,
    maxAttempts: cfg.maxAttempts || 8,
    maxSweeps: sweeps,
    throttleBaseMs: Math.max(0, Number(cfg.throttlePauseSec) || 0) * 1000,
    onRecordSaved: (rec) => persistOneImageResultToDb(db, rec),
    onEvent: (t, p) => {
      broadcastImageCheckEvent(t, p, wsId);
      tg.onEvent(t, p);
    },
  });
  slot.activeRun = theRun;
  tg.startProgress();

  // Optional realtime Apps Script flush every 3.5s (if Apps Script URL provided),
  // OR automatic single batch push at completion if Antigravity Google Sheet URL provided!
  const isAppsScript = Boolean(sheetUrl && /script\.google\.com\/macros\/s\//i.test(sheetUrl));
  const pushedSigs = {};
  let flushing = false;
  let flushTimer = null;

  const sigOf = (r) => `${r.success ? 'ok' : 'x'}|${r.images_count || 0}|${r.error || ''}`;

  async function flushAppsScript() {
    if (!isAppsScript || flushing) return;
    const snap = theRun.snapshot();
    const toPush = [];
    const meta = [];
    for (const uu of snap.order) {
      const r = snap.results[uu];
      if (!r) continue;
      const sig = sigOf(r);
      if (pushedSigs[uu] === sig) continue;
      toPush.push(r);
      meta.push({ url: uu, sig });
    }
    if (!toPush.length) return;
    flushing = true;
    try {
      await pushImageCheckRowsToGoogleSheet(db, {
        sheetUrl,
        sheetName: effectiveSheetName,
        rows: toPush,
        dedup: false,
      });
      for (const m of meta) pushedSigs[m.url] = m.sig;
      broadcastImageCheckEvent(
        'sheet',
        {
          ok: true,
          synced: Object.keys(pushedSigs).length,
          sheet: effectiveSheetName,
        },
        wsId
      );
    } catch (e) {
      broadcastImageCheckEvent('sheet', { ok: false, error: String(e.message || e) }, wsId);
    } finally {
      flushing = false;
    }
  }

  if (isAppsScript) {
    flushTimer = setInterval(() => {
      flushAppsScript().catch(() => {});
    }, 3500);
    if (flushTimer.unref) flushTimer.unref();
  }

  theRun
    .start()
    .then(async () => {
      if (flushTimer) clearInterval(flushTimer);
      tg.stop();
      const snap = theRun.snapshot();
      slot.persistedRowsCache = snap.order.map((u) => snap.results[u]).filter(Boolean);

      let sheetInfo = null;
      if (sheetUrl) {
        try {
          if (isAppsScript) {
            await flushAppsScript();
            sheetInfo = { ok: true, note: `Đã đồng bộ ${Object.keys(pushedSigs).length} dòng lên tab ${effectiveSheetName}` };
          } else {
            const okRows = slot.persistedRowsCache.filter((r) => r && r.success);
            if (okRows.length > 0) {
              const out = await pushImageCheckRowsToGoogleSheet(db, {
                sheetUrl,
                sheetName: effectiveSheetName,
                rows: okRows,
                dedup: true,
              });
              sheetInfo = out;
              broadcastImageCheckEvent(
                'sheet',
                {
                  ok: true,
                  synced: out.inserted,
                  skipped: out.skipped,
                  sheet: out.tabName,
                  note: out.note,
                },
                wsId
              );
            }
          }
        } catch (e) {
          sheetInfo = { ok: false, error: String(e.message || e) };
          broadcastImageCheckEvent('sheet', sheetInfo, wsId);
        }
      }
      await tg.finish(sheetInfo).catch(() => {});
    })
    .catch(async (e) => {
      if (flushTimer) clearInterval(flushTimer);
      tg.stop();
      broadcastImageCheckEvent('error', { error: String(e.message || e) }, wsId);
    });

  return { ok: true, total: urls.length, concurrency, sheetName: effectiveSheetName };
}

export function stopImageCheckBatch(wsId = 'default') {
  const slot = getImgSlot(wsId);
  if (slot.activeRun) slot.activeRun.stop();
  return { ok: true };
}

export async function clearImageCheckResults(db, wsId = 'default') {
  const slot = getImgSlot(wsId);
  if (slot.activeRun && !slot.activeRun.snapshot().finished) {
    slot.activeRun.stop();
  }
  slot.activeRun = null;
  slot.persistedRowsCache = [];
  slot.lastPhase = 'idle';
  slot.lastStats = null;
  await db.run(`DELETE FROM image_check_results`);
  return { ok: true };
}
