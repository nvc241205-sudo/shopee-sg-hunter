// Shopee SG Team Intel — Background Worker & Muse AI Executor v2.1
// Hỗ trợ:
//  1) Zero-touch auto-bootstrap cho dàn Chrome chạy ngầm hoặc có cửa sổ ngay trong Server
//  2) Long-poll thời gian thực (/api/muse/worker-poll) để nhận lệnh tức thì từ Meta Muse (MCP)
//  3) Cuộn trang tự nhiên như người thật (Human-like smooth scroll) + trích xuất kép (API + DOM)
//  4) Passive Auto-Capture khi có nhiệm vụ Muse đang mở + xử lý micro-job chiến dịch & Circuit Breaker

const DEFAULT_CONFIG = {
  serverUrl: 'http://localhost:8787',
  teamKey: '',
  workerId: '',
  workerName: '',
  enabled: true,
  allowStorefront: true,
  allowAffiliate: true,
};

let workerRuntime = {
  busy: false,
  museBusy: false,
  serverOk: false,
  currentJobId: '',
  activeMuseTask: null,
  note: 'Khởi động...',
  captchaDetected: false,
  workerTabId: null,
};

let musePollLoopActive = false;

const tabCaptures = new Map();
const captureWaiters = new Map();

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function rand(min, max) {
  return min + Math.floor(Math.random() * (max - min));
}

async function getConfig() {
  const stored = await chrome.storage.local.get(['sg_worker_cfg']);
  const cfg = Object.assign({}, DEFAULT_CONFIG, stored.sg_worker_cfg || {});
  if (!cfg.workerId) {
    const suffix = Math.random().toString(36).slice(2, 6).toUpperCase();
    cfg.workerId = 'GPM-SG-' + suffix;
    cfg.workerName = cfg.workerName || cfg.workerId;
    await chrome.storage.local.set({ sg_worker_cfg: cfg });
  }
  if (!cfg.workerName) cfg.workerName = cfg.workerId;
  cfg.serverUrl = String(cfg.serverUrl || 'http://localhost:8787').replace(/\/+$/, '');
  return cfg;
}

async function serverFetch(cfg, path, method = 'GET', bodyObj = null, timeoutMs = 20000) {
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.teamKey) headers['X-Team-Key'] = cfg.teamKey;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(cfg.serverUrl + path, {
      method,
      headers,
      body: bodyObj ? JSON.stringify(bodyObj) : undefined,
      signal: ac.signal,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
    return json;
  } finally {
    clearTimeout(timer);
  }
}

// ============================================================================
// 1. AUTO-BACK TRANG CHẶN TRAFFIC (/verify/traffic/) TRÊN SHOPEE.SG
// ============================================================================
const lastTrafficRedirect = new Map();
const TRAFFIC_COOLDOWN_MS = 6000;

function maybeEscapeTrafficVerify(tabId, url) {
  if (tabId == null || !url) return;
  if (!url.includes('shopee.sg') || !url.includes('/verify/traffic/')) return;

  let dest = 'https://shopee.sg';
  try {
    const home = new URL(url).searchParams.get('home_url');
    if (home) {
      const dec = decodeURIComponent(home);
      if (/^https:\/\/[^/]*shopee\.sg/i.test(dec)) dest = dec;
    }
  } catch (_) {}

  const now = Date.now();
  if (now - (lastTrafficRedirect.get(tabId) || 0) < TRAFFIC_COOLDOWN_MS) return;
  lastTrafficRedirect.set(tabId, now);
  chrome.tabs.update(tabId, { url: dest }).catch(() => {});
}

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  const u = info.url || (tab && tab.url) || '';
  maybeEscapeTrafficVerify(tabId, u);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  lastTrafficRedirect.delete(tabId);
  tabCaptures.delete(tabId);
  if (workerRuntime.workerTabId === tabId) workerRuntime.workerTabId = null;
});

function isRealCaptchaUrl(url) {
  return Boolean(url && url.includes('/verify/') && !url.includes('/verify/traffic/'));
}

// ============================================================================
// 2. MESSAGE BRIDGE & PASSIVE AUTO-CAPTURE CHO MUSE AI
// ============================================================================
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return false;

  if (msg.type === 'SG_API_CAPTURED' && sender.tab && sender.tab.id != null) {
    const tabId = sender.tab.id;
    tabCaptures.set(tabId, msg.payload);
    const waiter = captureWaiters.get(tabId);
    if (waiter) {
      captureWaiters.delete(tabId);
      waiter(msg.payload);
    } else if (!workerRuntime.museBusy && !workerRuntime.busy && workerRuntime.activeMuseTask) {
      // Passive Auto-Capture: khi có nhiệm vụ Muse đang mở và người/AI lướt shopee.sg trực tiếp
      const items = (msg.payload && msg.payload.items) || [];
      if (items.length) {
        getConfig().then((cfg) =>
          serverFetch(cfg, '/api/muse/passive-capture', 'POST', {
            worker_id: cfg.workerId,
            task_id: workerRuntime.activeMuseTask.id,
            discovered_via: 'passive_browse',
            items,
          }).catch(() => {})
        );
      }
    }
    return false;
  }

  if (msg.type === 'GET_WORKER_STATE') {
    getConfig().then((cfg) => {
      sendResponse({
        ...cfg,
        busy: workerRuntime.busy || workerRuntime.museBusy,
        museBusy: workerRuntime.museBusy,
        activeMuseTask: workerRuntime.activeMuseTask,
        serverOk: workerRuntime.serverOk,
        currentJobId: workerRuntime.currentJobId,
        note: workerRuntime.note,
      });
    });
    return true;
  }

  if (msg.type === 'UPDATE_CONFIG') {
    (async () => {
      const cur = await getConfig();
      const next = Object.assign({}, cur, msg.config || {});
      next.serverUrl = String(next.serverUrl || 'http://localhost:8787').replace(/\/+$/, '');
      await chrome.storage.local.set({ sg_worker_cfg: next });
      workerRuntime.captchaDetected = false;
      await tickWorker();
      ensureMusePollLoop();
      sendResponse({ ok: true, config: next, runtime: workerRuntime });
    })();
    return true;
  }

  if (msg.type === 'TRIGGER_POLL') {
    tickWorker().then(() => {
      ensureMusePollLoop();
      sendResponse({ ok: true, runtime: workerRuntime });
    });
    return true;
  }

  if (msg.type === 'OPEN_DASHBOARD') {
    getConfig().then((cfg) => {
      chrome.tabs.create({ url: cfg.serverUrl });
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.type === 'PUSH_SHOPEE_COOKIE_NOW') {
    pushCurrentShopeeCookiesToApp(msg.pool || 'storefront')
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));
    return true;
  }

  if (msg.type === 'QUICK_PUSH_CAPTURED') {
    (async () => {
      try {
        const cfg = await getConfig();
        const tabId = sender.tab && sender.tab.id;
        let cap = tabId != null ? tabCaptures.get(tabId) : null;
        if (!cap && tabId != null) {
          const r = await chrome.tabs.sendMessage(tabId, { type: 'GET_LATEST_CAPTURE' }).catch(() => null);
          cap = r && r.capture;
        }
        let items = (cap && cap.items) || [];
        // Fallback trích xuất từ DOM nếu trang SSR chưa bắn API mới
        if (!items.length && tabId != null) {
          const domRes = await chrome.scripting
            .executeScript({ target: { tabId }, world: 'MAIN', func: mainWorldHumanScrollAndExtract, args: [false] })
            .catch(() => null);
          items = (domRes && domRes[0] && domRes[0].result && domRes[0].result.items) || [];
        }
        if (!items.length) {
          sendResponse({ ok: false, error: 'Chưa thấy sản phẩm nào trên trang này' });
          return;
        }
        const res = await serverFetch(cfg, '/api/ingest/quick', 'POST', {
          worker_id: cfg.workerId,
          source_target: 'quick_browse_sg',
          items,
        });
        sendResponse(res);
      } catch (e) {
        sendResponse({ ok: false, error: e.message });
      }
    })();
    return true;
  }

  if (msg.type === 'QUICK_CREATE_CAMPAIGN') {
    (async () => {
      try {
        const cfg = await getConfig();
        const res = await serverFetch(cfg, '/api/ingest/quick', 'POST', {
          worker_id: cfg.workerId,
          mode: msg.mode || 'shop',
          target: msg.target,
          max_pages: msg.maxPages || 5,
          repeat_hours: msg.repeatHours || 0,
        });
        tickWorker().catch(() => {});
        sendResponse(res);
      } catch (e) {
        sendResponse({ ok: false, error: e.message });
      }
    })();
    return true;
  }

  return false;
});

// ============================================================================
// 3. HUMAN-LIKE SCROLLING & HYBRID (API + DOM) LINK EXTRACTOR TRÊN SHOPEE.SG
// ============================================================================
async function mainWorldHumanScrollAndExtract(doHumanScroll = true) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rand = (a, b) => a + Math.floor(Math.random() * (b - a));

  if (doHumanScroll) {
    const steps = rand(4, 7);
    for (let i = 0; i < steps; i++) {
      window.scrollBy({ top: rand(360, 620), behavior: 'smooth' });
      await sleep(rand(380, 760));
      if (i === 2) {
        // Nhích nhẹ ngược lên giống hành vi đọc lại của người thật
        window.scrollBy({ top: -rand(60, 130), behavior: 'smooth' });
        await sleep(rand(220, 420));
      }
    }
  }

  const merged = new Map();
  // Nguồn 1: Dữ liệu JSON chuẩn đầy đủ chỉ số từ main-interceptor.js (document_start)
  const cap = window.__sgIntelLatest;
  if (cap && Array.isArray(cap.items)) {
    for (const it of cap.items) {
      if (it && it.item_id) merged.set(String(it.item_id), it);
    }
  }

  // Nguồn 2: Quét toàn bộ thẻ <a> sản phẩm trên DOM shopee.sg (đảm bảo 100% không sót link ngay cả khi SSR)
  const anchors = document.querySelectorAll('a[href*="-i."], a[href*="/product/"]');
  for (const a of anchors) {
    const href = a.getAttribute('href') || '';
    let shopId = '';
    let itemId = '';
    let m = href.match(/-i\.(\d+)\.(\d+)/) || href.match(/i\.(\d+)\.(\d+)/);
    if (m) {
      shopId = m[1];
      itemId = m[2];
    } else {
      m = href.match(/\/product\/(\d+)\/(\d+)/);
      if (m) {
        shopId = m[1];
        itemId = m[2];
      }
    }
    if (!itemId || !shopId || merged.has(itemId)) continue;

    const text = (a.innerText || '').trim();
    const lines = text.split('\n').map((s) => s.trim()).filter(Boolean);
    const title = lines[0] || '';
    let price = 0;
    const pm = text.match(/\$\s*(\d+(?:\.\d{1,2})?)/);
    if (pm) price = parseFloat(pm[1]) || 0;
    const imgEl = a.querySelector('img');
    const imgSrc = (imgEl && (imgEl.currentSrc || imgEl.src)) || '';

    merged.set(itemId, {
      item_id: itemId,
      shop_id: shopId,
      shop_name: '',
      category_id: 0,
      name: title,
      price,
      sold_30d: 0,
      historical_sold: 0,
      rating_star: 0,
      rating_count: 0,
      image_url: imgSrc,
      url: `https://shopee.sg/product/${shopId}/${itemId}`,
    });
  }

  return { items: [...merged.values()], pageUrl: location.href };
}

// ============================================================================
// 4. THỰC THI LỆNH TRỰC TIẾP TỪ META MUSE AI (MCP REAL-TIME EXECUTOR)
// ============================================================================
async function findAffiliateSgTab() {
  const tabs = await chrome.tabs.query({ url: 'https://affiliate.shopee.sg/*' }).catch(() => []);
  return (tabs || []).find((t) => t.url && !t.url.includes('/verify/')) || null;
}

async function ensureStorefrontWorkerTab() {
  if (workerRuntime.workerTabId != null) {
    try {
      const t = await chrome.tabs.get(workerRuntime.workerTabId);
      if (t && !isRealCaptchaUrl(t.url || '')) return t;
    } catch (_) {
      workerRuntime.workerTabId = null;
    }
  }
  const existing = await chrome.tabs.query({ url: 'https://shopee.sg/*' }).catch(() => []);
  const cleanTab = (existing || []).find((t) => t.url && !t.url.includes('/verify/'));
  if (cleanTab) {
    workerRuntime.workerTabId = cleanTab.id;
    return cleanTab;
  }
  const created = await chrome.tabs.create({ url: 'https://shopee.sg', active: false });
  workerRuntime.workerTabId = created.id;
  await sleep(1200);
  return created;
}

function waitForTabComplete(tabId, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(onUpd);
      clearTimeout(timer);
      resolve();
    };
    const onUpd = (id, info) => {
      if (id === tabId && info.status === 'complete') finish();
    };
    chrome.tabs.onUpdated.addListener(onUpd);
    const timer = setTimeout(finish, timeoutMs);
  });
}

function waitForSearchCapture(tabId, timeoutMs = 14000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      captureWaiters.delete(tabId);
      clearTimeout(timer);
      clearInterval(urlCheck);
      resolve(val);
    };

    captureWaiters.set(tabId, (payload) => {
      if (payload && payload.kind === 'search_items') done({ capture: payload });
    });

    const urlCheck = setInterval(async () => {
      try {
        const t = await chrome.tabs.get(tabId);
        if (isRealCaptchaUrl(t.url || '')) done({ captcha: true, tabId });
      } catch (_) {
        done({ tabClosed: true });
      }
    }, 1000);

    const timer = setTimeout(() => done({ timeout: true }), timeoutMs);
  });
}

async function surfaceCaptchaTab(tabId) {
  try {
    const t = await chrome.tabs.get(tabId);
    await chrome.tabs.update(tabId, { active: true });
    if (t.windowId != null) await chrome.windows.update(t.windowId, { focused: true });
  } catch (_) {}
}

async function browsePagesHumanLike({ mode, target, pages = 1, sortBy = 'relevancy' }) {
  const tab = await ensureStorefrontWorkerTab();
  const collected = new Map();

  for (let p = 1; p <= pages; p++) {
    const pageIdx = p - 1;
    const navUrl =
      mode === 'shop'
        ? `https://shopee.sg/search?shop=${encodeURIComponent(target)}&page=${pageIdx}&sortBy=${encodeURIComponent(sortBy || 'sales')}`
        : `https://shopee.sg/search?keyword=${encodeURIComponent(target)}&page=${pageIdx}&sortBy=${encodeURIComponent(sortBy || 'relevancy')}`;

    workerRuntime.note = `🤖 Muse lướt ${mode === 'shop' ? 'Shop' : 'KW'} "${target}" (trang ${p}/${pages})...`;
    tabCaptures.delete(tab.id);

    const capPromise = waitForSearchCapture(tab.id, 13000);
    const loadPromise = waitForTabComplete(tab.id, 13000);
    await chrome.tabs.update(tab.id, { url: navUrl });

    const [outcome] = await Promise.all([capPromise, loadPromise]);
    if (outcome.captcha) {
      workerRuntime.captchaDetected = true;
      await surfaceCaptchaTab(tab.id);
      throw new Error('Trình duyệt dính CAPTCHA trên shopee.sg — cần mở cửa sổ giải CAPTCHA');
    }

    // Cuộn mượt như người thật + gom cả dữ liệu API lẫn link sản phẩm trên DOM
    const domExec = await chrome.scripting
      .executeScript({
        target: { tabId: tab.id },
        world: 'MAIN',
        func: mainWorldHumanScrollAndExtract,
        args: [true],
      })
      .catch(() => null);

    const apiItems = (outcome.capture && outcome.capture.items) || [];
    const domItems = (domExec && domExec[0] && domExec[0].result && domExec[0].result.items) || [];

    let pageCount = 0;
    for (const it of [...apiItems, ...domItems]) {
      if (it && it.item_id && !collected.has(String(it.item_id))) {
        collected.set(String(it.item_id), it);
        pageCount++;
      }
    }

    if (pageCount === 0 && apiItems.length === 0 && domItems.length === 0) break;
    if (p < pages) await sleep(rand(1500, 2900));
  }

  return [...collected.values()];
}

async function handleMuseInteractiveCommand(cfg, cmd) {
  workerRuntime.museBusy = true;
  try {
    let items = [];
    if (cmd.action === 'MUSE_BROWSE_SEARCH') {
      items = await browsePagesHumanLike({
        mode: 'keyword',
        target: cmd.payload.keyword,
        pages: cmd.payload.pages || 1,
        sortBy: cmd.payload.sortBy || 'relevancy',
      });
    } else if (cmd.action === 'MUSE_EXPLORE_SHOP') {
      items = await browsePagesHumanLike({
        mode: 'shop',
        target: cmd.payload.shopId,
        pages: cmd.payload.pages || 2,
        sortBy: cmd.payload.sortBy || 'sales',
      });
    } else if (cmd.action === 'MUSE_HARVEST_AFFILIATE') {
      const r = await executeAffiliateOfferJob({
        payload: {
          target: cmd.payload.keyword,
          startPage: 1,
          endPage: cmd.payload.pages || 1,
        },
      });
      items = r.items || [];
    }

    workerRuntime.note = `🤖 Muse vừa thu ${items.length} link SP`;
    await serverFetch(cfg, '/api/muse/command-result', 'POST', {
      command_id: cmd.id,
      worker_id: cfg.workerId,
      items,
    });
  } catch (err) {
    workerRuntime.note = '⚠️ Muse lỗi: ' + err.message;
    await serverFetch(cfg, '/api/muse/command-result', 'POST', {
      command_id: cmd.id,
      worker_id: cfg.workerId,
      error: err.message,
    }).catch(() => {});
  } finally {
    workerRuntime.museBusy = false;
  }
}

async function ensureMusePollLoop() {
  if (musePollLoopActive) return;
  musePollLoopActive = true;
  try {
    while (true) {
      const cfg = await getConfig();
      if (!cfg.enabled) {
        await sleep(4000);
        continue;
      }
      try {
        const poll = await serverFetch(
          cfg,
          `/api/muse/worker-poll?worker_id=${encodeURIComponent(cfg.workerId)}&wait_ms=12000`,
          'GET',
          null,
          18000
        );
        workerRuntime.serverOk = true;
        workerRuntime.activeMuseTask = poll.activeMuseTask || null;
        if (poll.command) {
          await handleMuseInteractiveCommand(cfg, poll.command);
        }
      } catch (_) {
        workerRuntime.serverOk = false;
        await sleep(4000);
      }
    }
  } finally {
    musePollLoopActive = false;
  }
}

// ============================================================================
// 5. CHIẾN DỊCH MICRO-JOBS (STOREFRONT + AFFILIATE OFFER + COMMISSION HARVEST)
// ============================================================================
async function executeStorefrontSearchJob(job) {
  const { target, startPage = 1, endPage = 1 } = job.payload || {};
  const isShop = job.job_type === 'search_shop';
  const tab = await ensureStorefrontWorkerTab();
  const allItems = [];
  let requestsUsed = 0;

  for (let page = startPage; page <= endPage; page++) {
    const pageIdx = Math.max(0, page - 1);
    const navUrl = isShop
      ? `https://shopee.sg/search?shop=${encodeURIComponent(target)}&page=${pageIdx}&sortBy=sales`
      : `https://shopee.sg/search?keyword=${encodeURIComponent(target)}&page=${pageIdx}`;

    workerRuntime.note = `Đang quét ${isShop ? 'Shop' : 'KW'} "${target}" trang ${page}/${endPage}`;
    tabCaptures.delete(tab.id);
    const waitPromise = waitForSearchCapture(tab.id, 16000);
    await chrome.tabs.update(tab.id, { url: navUrl });
    requestsUsed++;

    const outcome = await waitPromise;
    if (outcome.captcha) {
      workerRuntime.captchaDetected = true;
      await surfaceCaptchaTab(tab.id);
      throw Object.assign(new Error('Dính CAPTCHA trên shopee.sg'), { reason: 'captcha' });
    }
    if (outcome.tabClosed) {
      workerRuntime.workerTabId = null;
      throw Object.assign(new Error('Tab worker bị đóng'), { reason: 'tab_closed' });
    }
    if (outcome.timeout) {
      const curTab = await chrome.tabs.get(tab.id).catch(() => null);
      if (curTab && isRealCaptchaUrl(curTab.url || '')) {
        workerRuntime.captchaDetected = true;
        await surfaceCaptchaTab(tab.id);
        throw Object.assign(new Error('Dính CAPTCHA trên shopee.sg'), { reason: 'captcha' });
      }
      throw Object.assign(new Error('Quá hạn chờ search_items'), { reason: 'blocked', cooldownSeconds: 90 });
    }

    const cap = outcome.capture;
    if (cap.blocked) {
      throw Object.assign(new Error('Shopee SG giới hạn request'), { reason: 'blocked', cooldownSeconds: 120 });
    }

    if (Array.isArray(cap.items) && cap.items.length) allItems.push(...cap.items);
    if (!cap.items || cap.items.length === 0 || cap.noMore) break;
    if (page < endPage) await sleep(rand(2200, 4000));
  }

  return { items: allItems, requestsUsed };
}

async function mainWorldFetchAffiliateOffers(keyword, startPage, endPage) {
  const IMG_CDN = 'https://down-sg.img.susercontent.com/file/';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rand = (a, b) => a + Math.floor(Math.random() * (b - a));
  const items = [];
  let requestsUsed = 0;

  for (let p = startPage; p <= endPage; p++) {
    const offset = (p - 1) * 50;
    const url = `${location.origin}/api/v3/offer/product/list?list_type=0&keyword=${encodeURIComponent(keyword)}&sort_type=2&page_offset=${offset}&page_limit=50&client_type=1`;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 10000);
    let resp;
    try {
      resp = await fetch(url, { credentials: 'include', signal: ac.signal });
    } catch (_) {
      clearTimeout(timer);
      return { blocked: true, items, requestsUsed };
    }
    clearTimeout(timer);
    requestsUsed++;

    if (!resp.ok) return { blocked: resp.status === 403 || resp.status === 429, items, requestsUsed };
    if (!(resp.headers.get('content-type') || '').includes('json')) return { captcha: true, items, requestsUsed };
    const json = await resp.json();
    if (!json || json.data == null) return { blocked: true, items, requestsUsed };
    const list = Array.isArray(json.data.list) ? json.data.list : [];
    if (!list.length) break;

    for (const it of list) {
      const card = it.batch_item_for_item_card_full || {};
      const itemId = String(it.item_id || card.itemid || card.item_id || '');
      if (!itemId) continue;
      const shopId = String(card.shopid || card.shop_id || it.shop_id || '');
      const price = Math.round((Number(card.price || card.price_min || it.price || 0) / 100000) * 100) / 100;
      const rawRate = it.default_commission_rate ?? it.commission_rate ?? card.default_commission_rate ?? '0';
      const pct = parseFloat(String(rawRate).replace('%', '')) || 0;
      const money = price > 0 && pct > 0 ? Math.round(price * (pct / 100) * 100) / 100 : 0;
      const sold30d = Number(card.sold || 0) || 0;
      const histSold = Math.max(sold30d, Number(card.historical_sold || 0) || 0);
      const imgHash = card.image || (Array.isArray(card.images) && card.images[0]) || '';

      items.push({
        item_id: itemId,
        shop_id: shopId,
        shop_name: String(card.shop_name || ''),
        category_id: Number(card.catid || 0) || 0,
        name: String(card.name || ''),
        price,
        commission_rate: pct,
        commission_money: money,
        sold_30d: sold30d || histSold,
        historical_sold: histSold,
        image_url: imgHash ? (/^https?:\/\//i.test(imgHash) ? imgHash : IMG_CDN + imgHash) : '',
        url: it.product_link || (shopId ? `https://shopee.sg/product/${shopId}/${itemId}` : ''),
      });
    }
    if (list.length < 50) break;
    if (p < endPage) await sleep(rand(900, 1700));
  }
  return { ok: true, items, requestsUsed };
}

async function mainWorldLookupCommissions(batchItems) {
  const IMG_CDN = 'https://down-sg.img.susercontent.com/file/';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rand = (a, b) => a + Math.floor(Math.random() * (b - a));

  function cleanTitle(name) {
    const s = String(name || '').replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
    const words = [];
    let len = 0;
    for (const w of s.split(' ').filter(Boolean).slice(0, 8)) {
      if (len + w.length + (words.length ? 1 : 0) > 60) break;
      len += w.length + (words.length ? 1 : 0);
      words.push(w);
    }
    return words.length ? words.join(' ') : s.slice(0, 60);
  }

  const wantedIds = new Set(batchItems.map((x) => String(x.item_id)));
  const matched = new Map();
  const harvested = new Map();
  let requestsUsed = 0;

  async function searchOfferPage(kw, offset) {
    const url = `${location.origin}/api/v3/offer/product/list?list_type=0&keyword=${encodeURIComponent(kw)}&sort_type=2&page_offset=${offset}&page_limit=50&client_type=1`;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 9500);
    let resp;
    try {
      resp = await fetch(url, { credentials: 'include', signal: ac.signal });
    } catch (_) {
      clearTimeout(timer);
      return { blocked: true };
    }
    clearTimeout(timer);
    requestsUsed++;

    if (!resp.ok) return { blocked: resp.status === 403 || resp.status === 429 };
    if (!(resp.headers.get('content-type') || '').includes('json')) return { captcha: true };
    const json = await resp.json();
    if (!json || json.data == null) return { blocked: true };

    const list = Array.isArray(json.data.list) ? json.data.list : [];
    for (const it of list) {
      const card = it.batch_item_for_item_card_full || {};
      const id = String(it.item_id || card.itemid || card.item_id || '');
      if (!id) continue;

      const rawRate = it.default_commission_rate ?? it.commission_rate ?? card.default_commission_rate ?? '0';
      const pct = parseFloat(String(rawRate).replace('%', '')) || 0;
      const price = Math.round((Number(card.price || card.price_min || it.price || 0) / 100000) * 100) / 100;
      const money = price > 0 && pct > 0 ? Math.round(price * (pct / 100) * 100) / 100 : 0;
      const status = pct > 0 ? 'ok' : 'zero';

      if (wantedIds.has(id) && !matched.has(id)) {
        matched.set(id, { item_id: id, status, rate: pct, money, price });
      } else if (!wantedIds.has(id) && pct > 0 && !harvested.has(id)) {
        const shopId = String(card.shopid || card.shop_id || '');
        const imgHash = card.image || '';
        harvested.set(id, {
          item_id: id,
          harvest: true,
          status: 'ok',
          rate: pct,
          money,
          price,
          name: String(card.name || ''),
          shop_id: shopId,
          category_id: Number(card.catid || 0) || 0,
          sold_30d: Number(card.sold || card.historical_sold || 0) || 0,
          historical_sold: Number(card.historical_sold || 0) || 0,
          image_url: imgHash ? (/^https?:\/\//i.test(imgHash) ? imgHash : IMG_CDN + imgHash) : '',
        });
      }
    }
    return { count: list.length };
  }

  for (const item of batchItems) {
    const pid = String(item.item_id);
    if (matched.has(pid)) continue;
    const kw = cleanTitle(item.name);
    if (!kw) {
      matched.set(pid, { item_id: pid, status: 'miss', rate: null, money: null });
      continue;
    }
    const r1 = await searchOfferPage(kw, 0);
    if (r1.captcha) return { captcha: true };
    if (r1.blocked) return { blocked: true };

    if (!matched.has(pid)) {
      const goDeep = (r1.count || 0) >= 50;
      const kw2 = goDeep ? kw : kw.split(' ').slice(0, 4).join(' ');
      if (goDeep || (kw2 && kw2 !== kw)) {
        await sleep(rand(1000, 1700));
        const r2 = await searchOfferPage(kw2, goDeep ? 50 : 0);
        if (r2.captcha) return { captcha: true };
        if (r2.blocked) return { blocked: true };
      }
    }
    if (!matched.has(pid)) matched.set(pid, { item_id: pid, status: 'miss', rate: null, money: null });
    await sleep(rand(1000, 1800));
  }

  return { ok: true, entries: [...matched.values(), ...harvested.values()], requestsUsed };
}

async function executeAffiliateOfferJob(job) {
  const affTab = await findAffiliateSgTab();
  if (!affTab) {
    throw Object.assign(new Error('Chưa mở tab affiliate.shopee.sg đã đăng nhập'), { reason: 'blocked', cooldownSeconds: 60 });
  }
  const { target, startPage = 1, endPage = 1 } = job.payload || {};
  workerRuntime.note = `Affiliate SG: "${target}" trang ${startPage}-${endPage}`;

  const execRes = await chrome.scripting.executeScript({
    target: { tabId: affTab.id },
    world: 'MAIN',
    func: mainWorldFetchAffiliateOffers,
    args: [target, startPage, endPage],
  });
  const out = (execRes && execRes[0] && execRes[0].result) || { blocked: true };
  if (out.captcha) {
    workerRuntime.captchaDetected = true;
    await surfaceCaptchaTab(affTab.id);
    throw Object.assign(new Error('Tab affiliate.shopee.sg dính CAPTCHA'), { reason: 'captcha' });
  }
  if (out.blocked) {
    throw Object.assign(new Error('Affiliate SG chặn tạm / hết phiên'), { reason: 'blocked', cooldownSeconds: 120 });
  }
  return { items: out.items || [], requestsUsed: out.requestsUsed || 1 };
}

async function executeCommissionLookupJob(cfg, job) {
  const affTab = await findAffiliateSgTab();
  if (!affTab) {
    throw Object.assign(new Error('Chưa mở tab affiliate.shopee.sg'), { reason: 'blocked', cooldownSeconds: 60 });
  }
  const rawItems = (job.payload && job.payload.items) || [];
  if (!rawItems.length) return { entries: [], requestsUsed: 0 };

  const cacheResp = await serverFetch(cfg, '/api/cache/commission-check', 'POST', {
    item_ids: rawItems.map((x) => x.item_id),
  }).catch(() => ({ cached: {} }));
  const cachedMap = cacheResp.cached || {};
  const remaining = rawItems.filter((x) => !cachedMap[String(x.item_id)]);
  if (!remaining.length) return { entries: [], requestsUsed: 0 };

  workerRuntime.note = `Tra Hoa hồng SG (${remaining.length} SP)...`;
  const execRes = await chrome.scripting.executeScript({
    target: { tabId: affTab.id },
    world: 'MAIN',
    func: mainWorldLookupCommissions,
    args: [remaining],
  });
  const out = (execRes && execRes[0] && execRes[0].result) || { blocked: true };
  if (out.captcha) {
    workerRuntime.captchaDetected = true;
    await surfaceCaptchaTab(affTab.id);
    throw Object.assign(new Error('Tab affiliate.shopee.sg dính CAPTCHA'), { reason: 'captcha' });
  }
  if (out.blocked) {
    throw Object.assign(new Error('Affiliate SG giới hạn tần suất'), { reason: 'blocked', cooldownSeconds: 120 });
  }
  return { entries: out.entries || [], requestsUsed: out.requestsUsed || 1 };
}

// ============================================================================
// 6. HEARTBEAT & MICRO-JOB WORKER TICK
// ============================================================================
async function tickWorker() {
  ensureMusePollLoop();
  if (workerRuntime.busy || workerRuntime.museBusy) return;
  const cfg = await getConfig();

  const affTab = await findAffiliateSgTab();
  const hasAffiliate = Boolean(cfg.allowAffiliate && affTab);
  const hasStorefront = Boolean(cfg.allowStorefront);

  let clearCaptcha = false;
  if (workerRuntime.captchaDetected) {
    const verifyTabs = await chrome.tabs.query({ url: 'https://*.shopee.sg/verify/*' }).catch(() => []);
    const realCaptchaStillOpen = (verifyTabs || []).some((t) => isRealCaptchaUrl(t.url || ''));
    if (!realCaptchaStillOpen) {
      workerRuntime.captchaDetected = false;
      clearCaptcha = true;
    }
  }

  try {
    const hb = await serverFetch(cfg, '/api/workers/heartbeat', 'POST', {
      id: cfg.workerId,
      name: cfg.workerName,
      has_storefront: hasStorefront,
      has_affiliate: hasAffiliate,
      status: cfg.enabled ? 'online' : 'offline',
      status_note: !cfg.enabled
        ? 'Đang tạm dừng'
        : hasAffiliate
        ? 'Sẵn sàng (shopee.sg + affiliate.sg)'
        : 'Sẵn sàng (shopee.sg)',
      clear_captcha: clearCaptcha,
    });
    workerRuntime.serverOk = true;
    workerRuntime.activeMuseTask = hb.activeMuseTask || null;

    if (!cfg.enabled) {
      workerRuntime.note = 'Đã tạm dừng nhận việc';
      return;
    }
    if (hb.status === 'paused_captcha') {
      workerRuntime.note = '🔐 Tạm khoá chờ giải CAPTCHA';
      return;
    }
    if (hb.status === 'cooldown') {
      const rem = Math.max(0, Math.ceil(((hb.cooldown_until || 0) - Date.now()) / 1000));
      workerRuntime.note = `⏳ Đang nghỉ nguội IP (${rem}s)`;
      return;
    }
  } catch (e) {
    workerRuntime.serverOk = false;
    workerRuntime.note = 'Mất kết nối Server: ' + e.message;
    return;
  }

  workerRuntime.busy = true;
  try {
    const lease = await serverFetch(cfg, '/api/workers/lease', 'POST', { worker_id: cfg.workerId });
    const job = lease && lease.job;
    if (!job) {
      if (!workerRuntime.museBusy) {
        workerRuntime.note = workerRuntime.activeMuseTask
          ? `🤖 Trực chiến Muse: ${workerRuntime.activeMuseTask.title}`
          : 'Rảnh (Sẵn sàng nhận lệnh Muse / Job)';
      }
      return;
    }

    workerRuntime.currentJobId = job.id;
    try {
      if (job.job_type === 'search_shop' || job.job_type === 'search_keyword') {
        const r = await executeStorefrontSearchJob(job);
        await serverFetch(cfg, `/api/jobs/${job.id}/complete`, 'POST', {
          worker_id: cfg.workerId,
          items: r.items,
          requests_used: r.requestsUsed,
        });
        workerRuntime.note = `✓ Xong ${r.items.length} SP (${job.payload.target})`;
      } else if (job.job_type === 'affiliate_offer') {
        const r = await executeAffiliateOfferJob(job);
        await serverFetch(cfg, `/api/jobs/${job.id}/complete`, 'POST', {
          worker_id: cfg.workerId,
          items: r.items,
          requests_used: r.requestsUsed,
        });
        workerRuntime.note = `✓ Xong ${r.items.length} Offer SG`;
      } else if (job.job_type === 'commission_lookup') {
        const r = await executeCommissionLookupJob(cfg, job);
        await serverFetch(cfg, `/api/jobs/${job.id}/complete`, 'POST', {
          worker_id: cfg.workerId,
          entries: r.entries,
          requests_used: r.requestsUsed,
        });
        workerRuntime.note = `✓ Đã tra/harvest ${r.entries.length} HH SG`;
      }
      setTimeout(() => tickWorker(), rand(1800, 3200));
    } catch (jobErr) {
      workerRuntime.note = '⚠️ ' + jobErr.message;
      await serverFetch(cfg, `/api/jobs/${job.id}/fail`, 'POST', {
        worker_id: cfg.workerId,
        reason: jobErr.reason || 'error',
        cooldownSeconds: jobErr.cooldownSeconds || 120,
        message: jobErr.message,
      }).catch(() => {});
    } finally {
      workerRuntime.currentJobId = '';
    }
  } finally {
    workerRuntime.busy = false;
  }
}

// ============================================================================
// HUMAN-IN-THE-LOOP SHOPEE SG COOKIE SYNC (READS HTTPONLY COOKIES VIA chrome.cookies)
// ============================================================================
const lastCookiePushByUser = new Map();
const tabsSawChallenge = new Set();

async function pushCurrentShopeeCookiesToApp(pool = 'storefront') {
  const cfg = await getConfig();
  if (!chrome.cookies || typeof chrome.cookies.getAll !== 'function') {
    throw new Error('Extension chưa có quyền cookies (hãy tải lại Extension).');
  }
  const cookies = await chrome.cookies.getAll({ domain: 'shopee.sg' });
  if (!cookies || !cookies.length) {
    throw new Error('Không tìm thấy Cookie shopee.sg nào trong trình duyệt này.');
  }
  const header = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  const hasSession = cookies.some((c) => c.name === 'SPC_ST' || c.name === 'csrftoken');
  if (!hasSession) {
    throw new Error('Chưa thấy phiên đăng nhập shopee.sg (SPC_ST / csrftoken). Hãy đăng nhập shopee.sg trước.');
  }
  const out = await serverFetch(cfg, '/api/commission/cookies/push-live', 'POST', {
    cookie_header: header,
    pool,
  });
  workerRuntime.note = `🍪 Đã đồng bộ Cookie SPC_U=${out.spcU || ''} (Tổng: ${out.totalCount || 0})`;
  return out;
}

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  const url = String(changeInfo.url || tab?.url || '');
  if (!/^https:\/\/(?:www\.|affiliate\.)?shopee\.sg/i.test(url)) return;
  if (/\/verify|\/buyer\/login|captcha|security/i.test(url)) {
    tabsSawChallenge.add(tabId);
    return;
  }
  if (changeInfo.status !== 'complete') return;
  if (!tabsSawChallenge.has(tabId)) return;
  tabsSawChallenge.delete(tabId);

  try {
    const cfg = await getConfig();
    if (cfg.autoPushCookie === false) return;
    const now = Date.now();
    const last = lastCookiePushByUser.get('auto') || 0;
    if (now - last < 30000) return;
    lastCookiePushByUser.set('auto', now);
    await pushCurrentShopeeCookiesToApp(/affiliate\.shopee\.sg/i.test(url) ? 'affiliate' : 'storefront');
  } catch (_) {}
});

chrome.alarms.create('sg-worker-tick', { periodInMinutes: 0.25 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'sg-worker-tick') tickWorker();
});

chrome.runtime.onInstalled.addListener(() => tickWorker());
chrome.runtime.onStartup.addListener(() => tickWorker());
tickWorker();
