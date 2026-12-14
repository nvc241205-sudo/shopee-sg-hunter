import crypto from 'node:crypto';
import { SG_META, COMMISSION_CACHE_TTL_MS } from './constants.js';
import { parseCookieProxyPool, requestViaOptionalProxy } from './proxy-cookie-pool.js';
import { queryProductOfferV2, verifyOpenApiCredentials } from './shopee-openapi.js';
import { checkViet69PartnerMe, DEFAULT_VIET69_BASE_URL } from './viet69-partner-api.js';
import { ingestProductsBatch, applyCommissionUpdates, normalizeRatingCount } from './scoring.js';
import { pickOnlineSgWorker, sendInteractiveCommandToWorker } from './muse.js';
import { parseUniversalCookies } from './cookie-utils.js';

// Active keyword scraping run state (singleton for clear real-time progress on Local Web App)
let currentRun = {
  runId: '',
  status: 'idle', // 'idle' | 'running' | 'completed' | 'stopped' | 'error'
  sourceUsed: '',
  keywordsTotal: 0,
  keywordsDone: 0,
  currentKeyword: '',
  itemsCollected: 0,
  itemsWithComm: 0,
  itemsZeroComm: 0,
  itemIds: [],
  logs: [],
  startedAt: 0,
  finishedAt: 0,
  stopRequested: false,
};

function pushLog(text, level = 'info') {
  currentRun.logs.push({ ts: Date.now(), level, text: String(text) });
  if (currentRun.logs.length > 150) {
    currentRun.logs = currentRun.logs.slice(-150);
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function rand(min, max) {
  return min + Math.floor(Math.random() * (max - min));
}

// ============================================================================
// 1. PERSISTENT RESOURCE SETTINGS (PARTNER API + OPEN API + 2 COOKIE|PROXY POOLS)
// ============================================================================
export async function getScraperResources(db) {
  const [partnerRow, openRow, poolRow] = await Promise.all([
    db.get(`SELECT value_json FROM app_settings WHERE key = 'viet69_partner_api'`),
    db.get(`SELECT value_json FROM app_settings WHERE key = 'shopee_open_api'`),
    db.get(`SELECT value_json FROM app_settings WHERE key = 'cookie_pools'`),
  ]);

  let partnerApi = {
    apiKey: '',
    baseUrl: DEFAULT_VIET69_BASE_URL,
    verified: false,
    partnerName: '',
    maxProductsPerKeyword: 0,
    todayUsed: 0,
    expiresAt: '',
    statusNote: '',
  };
  if (partnerRow?.value_json) {
    try { partnerApi = Object.assign(partnerApi, JSON.parse(partnerRow.value_json)); } catch (_) {}
  }

  let openApi = { appId: '', secret: '', endpoint: 'https://open-api.affiliate.shopee.sg/graphql', verified: false, statusNote: '' };
  if (openRow?.value_json) {
    try { openApi = Object.assign(openApi, JSON.parse(openRow.value_json)); } catch (_) {}
  }

  let pools = { storefrontPoolText: '', affiliatePoolText: '' };
  if (poolRow?.value_json) {
    try { pools = Object.assign(pools, JSON.parse(poolRow.value_json)); } catch (_) {}
  }

  const sfEntries = parseCookieProxyPool(pools.storefrontPoolText);
  const affEntries = parseCookieProxyPool(pools.affiliatePoolText);

  return {
    partnerApi: {
      apiKeyMasked: partnerApi.apiKey
        ? partnerApi.apiKey.slice(0, 12) + '••••••••' + partnerApi.apiKey.slice(-6)
        : '',
      hasKey: Boolean(partnerApi.apiKey),
      baseUrl: partnerApi.baseUrl || DEFAULT_VIET69_BASE_URL,
      verified: Boolean(partnerApi.verified),
      partnerName: partnerApi.partnerName || '',
      maxProductsPerKeyword: Number(partnerApi.maxProductsPerKeyword) || 0,
      todayUsed: Number(partnerApi.todayUsed) || 0,
      expiresAt: partnerApi.expiresAt || '',
      statusNote: partnerApi.statusNote || '',
    },
    _rawPartnerKey: partnerApi.apiKey || '',
    openApi: {
      appId: openApi.appId || '',
      secretMasked: openApi.secret ? openApi.secret.slice(0, 4) + '••••••••' + openApi.secret.slice(-3) : '',
      hasSecret: Boolean(openApi.secret),
      endpoint: openApi.endpoint || 'https://open-api.affiliate.shopee.sg/graphql',
      verified: Boolean(openApi.verified),
      statusNote: openApi.statusNote || '',
    },
    _rawSecret: openApi.secret || '',
    pools: {
      storefrontPoolText: pools.storefrontPoolText || '',
      affiliatePoolText: pools.affiliatePoolText || '',
      storefrontCount: sfEntries.length,
      affiliateCount: affEntries.length,
    },
    _sfEntries: sfEntries,
    _affEntries: affEntries,
  };
}

export async function saveScraperResources(db, body = {}) {
  const cur = await getScraperResources(db);
  const now = Date.now();

  if (body.partnerApi !== undefined) {
    let nextKey = cur._rawPartnerKey;
    if (body.partnerApi.clearKey) {
      nextKey = '';
    } else if (body.partnerApi.apiKey && !String(body.partnerApi.apiKey).includes('••••')) {
      nextKey = String(body.partnerApi.apiKey).trim();
    }
    const nextBaseUrl = String(body.partnerApi.baseUrl || cur.partnerApi.baseUrl || DEFAULT_VIET69_BASE_URL).trim();

    let verified = Boolean(cur.partnerApi.verified && nextKey === cur._rawPartnerKey);
    let partnerName = nextKey ? cur.partnerApi.partnerName : '';
    let maxProductsPerKeyword = nextKey ? cur.partnerApi.maxProductsPerKeyword : 0;
    let todayUsed = nextKey ? cur.partnerApi.todayUsed : 0;
    let expiresAt = nextKey ? cur.partnerApi.expiresAt : '';
    let statusNote = nextKey ? (cur.partnerApi.statusNote || 'Đã lưu Partner API Key') : 'Chưa gắn Partner API Key';

    if (body.verifyPartnerNow && nextKey) {
      const me = await checkViet69PartnerMe({ apiKey: nextKey, baseUrl: nextBaseUrl });
      verified = true;
      partnerName = String(me.quota?.partner_name || 'Partner');
      maxProductsPerKeyword = Number(me.quota?.max_products_per_keyword || 0);
      todayUsed = Number(me.quota?.today_used || 0);
      expiresAt = String(me.quota?.expires_at || '');
      const limitStr =
        me.quota?.daily_limit > 0
          ? `Còn ${me.quota.today_remaining}/${me.quota.daily_limit} lượt hôm nay`
          : `Không giới hạn lượt/ngày (Hôm nay đã gọi: ${todayUsed})`;
      statusNote = `Đối tác: ${partnerName} · ${limitStr} · Tối đa ${maxProductsPerKeyword.toLocaleString()} SP/từ khoá · Hạn: ${expiresAt || 'Vĩnh viễn'}`;
    }

    await db.run(
      `INSERT INTO app_settings (key, value_json, updated_at) VALUES ('viet69_partner_api', ?, ?)
       ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      [
        JSON.stringify({
          apiKey: nextKey,
          baseUrl: nextBaseUrl,
          verified,
          partnerName,
          maxProductsPerKeyword,
          todayUsed,
          expiresAt,
          statusNote,
        }),
        now,
      ]
    );
  }

  if (body.openApi !== undefined) {
    const nextAppId = String(body.openApi.appId ?? cur.openApi.appId).trim();
    // If secret is empty or masked placeholder, keep existing secret unless clearSecret=true
    let nextSecret = cur._rawSecret;
    if (body.openApi.clearSecret) {
      nextSecret = '';
    } else if (body.openApi.secret && !String(body.openApi.secret).includes('••••')) {
      nextSecret = String(body.openApi.secret).trim();
    }
    const nextEndpoint = String(body.openApi.endpoint || cur.openApi.endpoint || 'https://open-api.affiliate.shopee.sg/graphql').trim();

    let verified = false;
    let statusNote = nextAppId && nextSecret ? 'Đã lưu App ID & Secret' : 'Chưa cấu hình Open API';

    if (body.verifyNow && nextAppId && nextSecret) {
      const check = await verifyOpenApiCredentials({ appId: nextAppId, secret: nextSecret, endpoint: nextEndpoint });
      verified = true;
      statusNote = `Kết nối thành công (${check.latencyMs}ms)`;
    }

    await db.run(
      `INSERT INTO app_settings (key, value_json, updated_at) VALUES ('shopee_open_api', ?, ?)
       ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      [JSON.stringify({ appId: nextAppId, secret: nextSecret, endpoint: nextEndpoint, verified, statusNote }), now]
    );
  }

  if (body.pools !== undefined) {
    const nextPools = {
      storefrontPoolText: String(body.pools.storefrontPoolText ?? cur.pools.storefrontPoolText),
      affiliatePoolText: String(body.pools.affiliatePoolText ?? cur.pools.affiliatePoolText),
    };
    await db.run(
      `INSERT INTO app_settings (key, value_json, updated_at) VALUES ('cookie_pools', ?, ?)
       ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      [JSON.stringify(nextPools), now]
    );
  }

  const updated = await getScraperResources(db);
  delete updated._rawPartnerKey;
  delete updated._rawSecret;
  delete updated._sfEntries;
  delete updated._affEntries;
  return updated;
}

// ============================================================================
// 2. HTTP & HYBRID FETCHERS FOR THE 3 KEYWORD SOURCES
// ============================================================================
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36';
const APP_COOKIE_SUFFIX =
  '; language=en; SPC_RNBV=6081003; shopee_app_version=29531; shopee_rn_bundle_version=6081003; shopee_rn_version=1763129064';

/**
 * Source B: HTTP Affiliate Offer List (`affiliate.shopee.sg/api/v3/offer/product/list`) via rotated Cookie | Proxy
 */
async function fetchAffiliateWebPageHttp(keyword, pageOffset, poolEntry, sortType = 2) {
  const url =
    `https://affiliate.shopee.sg/api/v3/offer/product/list?list_type=0` +
    `&keyword=${encodeURIComponent(keyword)}&sort_type=${sortType}&page_offset=${pageOffset}&page_limit=50&client_type=1`;

  const headers = {
    'User-Agent': BROWSER_UA,
    Accept: 'application/json, text/plain, */*',
    Referer: 'https://affiliate.shopee.sg/offer/product_offer',
    Cookie: poolEntry.cookie + APP_COOKIE_SUFFIX,
  };
  if (poolEntry.csrftoken) headers['X-CSRFToken'] = poolEntry.csrftoken;

  const resp = await requestViaOptionalProxy(url, {
    method: 'GET',
    headers,
    proxy: poolEntry.proxy,
    timeoutMs: 11000,
  });

  if (!resp.ok || !resp.contentType.includes('json')) {
    return { blocked: true, reason: `HTTP ${resp.status}` };
  }
  let json;
  try { json = JSON.parse(resp.text); } catch (_) { return { blocked: true, reason: 'Invalid JSON' }; }
  if (!json || json.data == null) {
    return { blocked: true, reason: 'data=null (cần làm mới Cookie Affiliate hoặc dính chặn mềm)' };
  }

  const list = Array.isArray(json.data.list) ? json.data.list : [];
  const items = [];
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
      commission_status: pct > 0 ? 'ok' : 'zero',
      sold_30d: sold30d || histSold,
      historical_sold: histSold,
      rating_star: Math.round((Number(card.item_rating?.rating_star) || 0) * 100) / 100,
      rating_count: normalizeRatingCount(card.item_rating?.rating_count),
      image_url: imgHash ? (/^https?:\/\//i.test(imgHash) ? imgHash : `${SG_META.imgCdn}/file/${imgHash}`) : '',
      url: it.product_link || (shopId ? `https://shopee.sg/product/${shopId}/${itemId}` : ''),
    });
  }

  return { blocked: false, items };
}

/**
 * Source C Layer 1: HTTP Storefront Search (`shopee.sg/api/v4/search/search_items`) via rotated Cookie | Proxy
 */
async function fetchStorefrontPageHttp(keyword, newestOffset, poolEntry, sortBy = 'relevancy', shopId = '') {
  const byParam = sortBy === 'sales' ? 'sales' : sortBy === 'ctime' ? 'ctime' : 'relevancy';
  let url =
    `https://shopee.sg/api/v4/search/search_items?by=${byParam}&order=desc` +
    `&keyword=${encodeURIComponent(keyword)}&limit=60&newest=${newestOffset}&page_type=search&scenario=PAGE_GLOBAL_SEARCH&version=2`;
  if (shopId && /^\d+$/.test(shopId)) {
    url =
      `https://shopee.sg/api/v4/search/search_items?by=${byParam}&order=desc` +
      `&match_id=${shopId}&limit=30&newest=${newestOffset}&page_type=shop&scenario=PAGE_OTHERS&version=2`;
  }

  const headers = {
    'User-Agent': BROWSER_UA,
    Accept: 'application/json',
    'X-API-SOURCE': 'pc',
    'X-Requested-With': 'XMLHttpRequest',
    'X-Shopee-Language': 'en',
    Referer: `https://shopee.sg/search?keyword=${encodeURIComponent(keyword)}`,
  };
  if (poolEntry?.cookie) headers.Cookie = poolEntry.cookie + APP_COOKIE_SUFFIX;

  const resp = await requestViaOptionalProxy(url, {
    method: 'GET',
    headers,
    proxy: poolEntry?.proxy || '',
    timeoutMs: 11000,
  });

  if (!resp.ok || !resp.contentType.includes('json')) {
    return { blocked: true, reason: `HTTP ${resp.status}` };
  }
  let json;
  try { json = JSON.parse(resp.text); } catch (_) { return { blocked: true, reason: 'Invalid JSON' }; }
  if (json.error || !Array.isArray(json.items)) {
    return { blocked: true, reason: `Anti-bot signature required (code ${json.error || 'empty'})` };
  }

  const items = [];
  for (const entry of json.items) {
    const b = entry?.item_basic || entry || {};
    const itemId = String(b.itemid || entry?.itemid || '');
    const sId = String(b.shopid || entry?.shopid || '');
    if (!itemId) continue;
    const rawPrice = b.price || b.price_min || b.item_card_display_price?.price || 0;
    const price = Math.round((Number(rawPrice) / 100000) * 100) / 100;
    const sold30d = Number(b.sold || 0) || 0;
    const histSold = Math.max(sold30d, Number(b.historical_sold || b.historical_sold_count || 0) || 0);
    const imgHash = b.image || (Array.isArray(b.images) && b.images[0]) || '';

    items.push({
      item_id: itemId,
      shop_id: sId,
      shop_name: String(b.shop_name || ''),
      category_id: Number(b.catid || 0) || 0,
      name: String(b.name || ''),
      price,
      sold_30d: sold30d,
      historical_sold: histSold,
      rating_star: Math.round((Number(b.item_rating?.rating_star) || 0) * 100) / 100,
      rating_count: normalizeRatingCount(b.item_rating?.rating_count),
      liked_count: Number(b.liked_count || 0) || 0,
      item_ctime: Number(b.ctime || 0) || 0,
      image_url: imgHash ? (/^https?:\/\//i.test(imgHash) ? imgHash : `${SG_META.imgCdn}/file/${imgHash}`) : '',
      url: sId ? `https://shopee.sg/product/${sId}/${itemId}` : '',
    });
  }

  return { blocked: false, items, nomore: Boolean(json.nomore) };
}

/**
 * Ensure an online Chrome Extension Worker is booted (and inject Storefront Cookie if available!)
 * for seamless Hybrid Fallback when Shopee Storefront HTTP asks for `af-ac-enc-dat`.
 */
async function ensureHybridChromeWorker(db, chromeManager, sfPoolEntry = null) {
  let worker = await pickOnlineSgWorker(db, '', false);
  if (!worker) {
    const allInst = await chromeManager.listInstances();
    let shopeeInst = allInst.find((x) => !x.id.startsWith('MUSE-BROWSER-'));
    if (!shopeeInst) {
      const created = await chromeManager.createBatchInstances({
        count: 1,
        prefix: 'CHROME-SG',
        headless: true,
        proxies: sfPoolEntry?.proxy ? [sfPoolEntry.proxy] : [],
      });
      shopeeInst = created[0];
    }
    await chromeManager.startInstance(shopeeInst.id, { headless: true });

    if (sfPoolEntry?.cookie) {
      try {
        const parsed = parseUniversalCookies(sfPoolEntry.cookie, 'https://shopee.sg');
        await chromeManager.injectCookiesAndOpen(shopeeInst.id, parsed.cookies, 'https://shopee.sg', {
          headless: true,
          waitAfterNavMs: 1200,
        });
      } catch (_) {}
    }

    for (let i = 0; i < 14; i++) {
      await sleep(500);
      worker = await pickOnlineSgWorker(db, shopeeInst.id, false);
      if (worker) break;
    }
  } else if (sfPoolEntry?.cookie) {
    // Inject cookie into already-running Chrome instance if managed by server
    const allInst = await chromeManager.listInstances();
    const managed = allInst.find((x) => x.id === worker.id && x.is_running);
    if (managed) {
      try {
        const parsed = parseUniversalCookies(sfPoolEntry.cookie, 'https://shopee.sg');
        await chromeManager.injectCookiesAndOpen(managed.id, parsed.cookies, 'https://shopee.sg', {
          headless: managed.runtime_headless,
          waitAfterNavMs: 800,
        });
      } catch (_) {}
    }
  }
  return worker;
}

// ============================================================================
// 3. STAGE 2 OF FUNNEL: DEDUPLICATED COMMISSION CHECK (CACHE -> OPEN API -> COOKIE)
// ============================================================================
async function enrichCommissionForItems(db, resCfg, candidateIds = []) {
  if (!candidateIds.length) return { checked: 0, okCount: 0, zeroCount: 0 };

  const freshCutoff = Date.now() - COMMISSION_CACHE_TTL_MS;
  const uncached = [];

  for (const itemId of candidateIds) {
    const row = await db.get(
      `SELECT item_id, name, price, commission_status, commission_updated_at FROM products WHERE region = 'sg' AND item_id = ?`,
      [itemId]
    );
    if (!row) continue;
    if ((row.commission_status === 'ok' || row.commission_status === 'zero') && Number(row.commission_updated_at) >= freshCutoff) {
      continue;
    }
    uncached.push(row);
  }

  if (!uncached.length) {
    pushLog(`⚡ Toàn bộ ${candidateIds.length} SP đã có sẵn dữ liệu Hoa hồng mới trong Cache!`, 'ok');
    return { checked: 0, okCount: 0, zeroCount: 0 };
  }

  // Priority 1: Shopee Affiliate Open API (exact itemId lookup, 0% CAPTCHA!)
  if (resCfg.openApi.appId && resCfg._rawSecret) {
    pushLog(`💰 Đang check Hoa hồng chính xác theo Item ID cho ${uncached.length} SP qua Shopee Open API...`, 'info');
    let okCount = 0;
    let zeroCount = 0;

    for (const row of uncached) {
      if (currentRun.stopRequested) break;
      try {
        const q = await queryProductOfferV2({
          appId: resCfg.openApi.appId,
          secret: resCfg._rawSecret,
          endpoint: resCfg.openApi.endpoint,
          itemId: row.item_id,
          limit: 5,
        });
        const exact = q.items.find((x) => String(x.item_id) === String(row.item_id));
        if (exact && exact.commission_rate > 0) {
          await ingestProductsBatch(db, { region: 'sg', items: [exact] });
          okCount++;
        } else {
          await applyCommissionUpdates(db, {
            region: 'sg',
            entries: [{ item_id: row.item_id, status: 'zero', rate: 0, money: 0 }],
          });
          zeroCount++;
        }
      } catch (e) {
        pushLog(`⚠️ Open API lỗi khi check ID ${row.item_id}: ${e.message}`, 'warn');
        break;
      }
    }
    return { checked: okCount + zeroCount, okCount, zeroCount };
  }

  // Priority 2: Affiliate Cookie Pool HTTP (with 50-offer Harvest!)
  if (resCfg._affEntries.length > 0) {
    pushLog(`💰 Đang check Hoa hồng & Harvest qua Bể Cookie Affiliate (${resCfg._affEntries.length} nick) cho ${uncached.length} SP...`, 'info');
    const harvestedMap = new Map();
    let poolIdx = 0;
    let okCount = 0;
    let zeroCount = 0;

    for (const row of uncached) {
      if (currentRun.stopRequested) break;
      if (harvestedMap.has(String(row.item_id))) continue;

      const cleanKw = String(row.name || '')
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .split(' ')
        .slice(0, 8)
        .join(' ')
        .slice(0, 60);
      if (!cleanKw) continue;

      const entry = resCfg._affEntries[poolIdx++ % resCfg._affEntries.length];
      const r = await fetchAffiliateWebPageHttp(cleanKw, 0, entry, 2).catch((e) => ({ blocked: true, reason: e.message }));
      if (r.blocked) {
        pushLog(`⚠️ Cookie Affiliate bị giới hạn (${r.reason}) — tạm dừng check HH để bảo vệ tài khoản.`, 'warn');
        break;
      }

      for (const hit of r.items) {
        harvestedMap.set(String(hit.item_id), hit);
      }

      if (r.items.length) {
        await ingestProductsBatch(db, { region: 'sg', sourceTarget: 'affiliate_harvest', items: r.items });
      }

      const matched = harvestedMap.get(String(row.item_id));
      if (matched) {
        if (matched.commission_rate > 0) okCount++;
        else zeroCount++;
      }
      await sleep(rand(900, 1600));
    }
    return { checked: okCount + zeroCount, okCount, zeroCount };
  }

  pushLog(`ℹ️ Chưa cấu hình Open API hoặc Cookie Affiliate — giữ nguyên chỉ số Storefront (chưa gắn % HH).`, 'warn');
  return { checked: 0, okCount: 0, zeroCount: 0 };
}

// ============================================================================
// 4. MAIN UNIFIED KEYWORD SCRAPING RUNNER
// ============================================================================
export function getKeywordScrapeState() {
  return currentRun;
}

export function stopKeywordScrapeRun() {
  if (currentRun.status === 'running') {
    currentRun.stopRequested = true;
    pushLog('⏹ Đang dừng tiến trình theo yêu cầu người dùng...', 'warn');
  }
  return currentRun;
}

export async function startKeywordScrapeRun({ db, chromeManager }, opts = {}) {
  if (currentRun.status === 'running') {
    throw new Error('Đang có một phiên cào từ khoá đang chạy — hãy đợi xong hoặc bấm Dừng trước.');
  }

  const rawKeywords = Array.isArray(opts.keywords)
    ? opts.keywords
    : String(opts.keywords_text || opts.keywords || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);

  // Deduplicate keywords preserving order
  const uniqueKeywords = [...new Set(rawKeywords)];
  if (!uniqueKeywords.length && !opts.shop_id) {
    throw new Error('Vui lòng nhập ít nhất 1 từ khoá (hoặc Shop ID) để bắt đầu cào.');
  }
  const keywordList = uniqueKeywords.length ? uniqueKeywords : [`shop:${opts.shop_id}`];

  const resCfg = await getScraperResources(db);
  const hasOpenApi = Boolean(resCfg.openApi.appId && resCfg._rawSecret);
  const hasAffPool = resCfg._affEntries.length > 0;
  const hasSfPool = resCfg._sfEntries.length > 0;

  let source = opts.source || 'auto';
  if (source === 'auto') {
    if (hasOpenApi) source = 'openapi';
    else if (hasAffPool) source = 'affiliate_cookie';
    else source = 'storefront';
  }

  if (source === 'openapi' && !hasOpenApi) {
    throw new Error('Bạn chọn nguồn "Shopee Affiliate Open API" nhưng chưa lưu App ID & Secret ở khung cấu hình nguồn.');
  }

  const limitPerKw = Math.min(1000, Math.max(20, Number(opts.limit_per_keyword) || 100));
  const sortMode = opts.sort_by || 'sales'; // 'multi' | 'sales' | 'relevancy' | 'commission' | 'ctime'
  const shopIdFilter = String(opts.shop_id || '').replace(/[^\d]/g, '');
  const onlyXtra = Boolean(opts.only_xtra);
  const autoCheckComm = opts.auto_check_commission !== false;

  const runId = 'kwrun_' + crypto.randomUUID().slice(0, 8);
  currentRun = {
    runId,
    status: 'running',
    sourceUsed: source,
    keywordsTotal: keywordList.length,
    keywordsDone: 0,
    currentKeyword: keywordList[0] || '',
    itemsCollected: 0,
    itemsWithComm: 0,
    itemsZeroComm: 0,
    itemIds: [],
    logs: [],
    startedAt: Date.now(),
    finishedAt: 0,
    stopRequested: false,
  };

  const sourceLabel =
    source === 'openapi'
      ? 'Shopee Affiliate Open API (0% CAPTCHA · GraphQL)'
      : source === 'affiliate_cookie'
      ? 'Shopee Affiliate Web (affiliate.shopee.sg)'
      : 'Shopee Storefront SG (shopee.sg)';

  pushLog(`🚀 Bắt đầu cào ${keywordList.length} mục · Nguồn: ${sourceLabel} · Giới hạn: ${limitPerKw} SP/mục`, 'info');

  (async () => {
    const collectedIdSet = new Set();
    let affPoolCursor = 0;
    let sfPoolCursor = 0;

    try {
      for (let ki = 0; ki < keywordList.length; ki++) {
        if (currentRun.stopRequested) break;
        const rawLine = keywordList[ki];
        const [kwClean] = rawLine.split('|').map((s) => s.trim());
        const kw = kwClean.startsWith('shop:') ? '' : kwClean;
        currentRun.currentKeyword = rawLine;

        const kwItemMap = new Map();

        // ---------------- SOURCE 1: OFFICIAL SHOPEE AFFILIATE OPEN API ----------------
        if (source === 'openapi') {
          const sorts =
            sortMode === 'multi'
              ? [
                  { code: 2, label: 'Bán chạy' },
                  { code: 1, label: 'Liên quan' },
                  { code: 5, label: 'HH cao' },
                ]
              : [
                  {
                    code: sortMode === 'commission' ? 5 : sortMode === 'relevancy' ? 1 : 2,
                    label: sortMode,
                  },
                ];

          for (const st of sorts) {
            if (currentRun.stopRequested || kwItemMap.size >= limitPerKw) break;
            const maxPages = Math.ceil(limitPerKw / 50);
            for (let page = 1; page <= maxPages; page++) {
              if (currentRun.stopRequested || kwItemMap.size >= limitPerKw) break;
              const qRes = await queryProductOfferV2({
                appId: resCfg.openApi.appId,
                secret: resCfg._rawSecret,
                endpoint: resCfg.openApi.endpoint,
                keyword: kw || undefined,
                shopId: shopIdFilter || undefined,
                sortType: st.code,
                page,
                limit: 50,
                isAMSOffer: onlyXtra ? true : undefined,
              });

              let addedThisPage = 0;
              for (const it of qRes.items) {
                if (!kwItemMap.has(it.item_id) && kwItemMap.size < limitPerKw) {
                  kwItemMap.set(it.item_id, it);
                  addedThisPage++;
                }
              }

              pushLog(
                `✓ [Open API] "${rawLine}" (${st.label} · trang ${page}) → nhận ${qRes.items.length} SP (+${addedThisPage} SP mới)`,
                'ok'
              );

              if (!qRes.hasNextPage || qRes.items.length < 50) break;
              await sleep(220);
            }
          }
        }

        // ---------------- SOURCE 2: AFFILIATE COOKIE POOL / HYBRID WORKER ----------------
        else if (source === 'affiliate_cookie') {
          const maxPages = Math.ceil(limitPerKw / 50);
          let needBrowserFallback = !hasAffPool;

          if (hasAffPool) {
            for (let page = 1; page <= maxPages; page++) {
              if (currentRun.stopRequested || kwItemMap.size >= limitPerKw) break;
              const entry = resCfg._affEntries[affPoolCursor++ % resCfg._affEntries.length];
              const r = await fetchAffiliateWebPageHttp(kw, (page - 1) * 50, entry, 2);
              if (r.blocked) {
                pushLog(`⚠️ HTTP Affiliate Cookie bị từ chối (${r.reason}) → thử chuyển qua Chrome Worker...`, 'warn');
                needBrowserFallback = true;
                break;
              }
              let added = 0;
              for (const it of r.items) {
                if (!kwItemMap.has(it.item_id) && kwItemMap.size < limitPerKw) {
                  kwItemMap.set(it.item_id, it);
                  added++;
                }
              }
              pushLog(`✓ [Affiliate Cookie] "${rawLine}" trang ${page} → +${added} SP mới`, 'ok');
              if (r.items.length < 50) break;
              await sleep(rand(900, 1700));
            }
          }

          if (needBrowserFallback && kwItemMap.size === 0) {
            const affWorker = await pickOnlineSgWorker(db, '', true);
            if (!affWorker) {
              throw new Error(
                'Chưa có Cookie Affiliate sống hoặc tab Chrome đăng nhập affiliate.shopee.sg. Hãy nhập Shopee Open API hoặc dán Cookie Affiliate!'
              );
            }
            const cmdRes = await sendInteractiveCommandToWorker(
              affWorker.id,
              'MUSE_HARVEST_AFFILIATE',
              { keyword: kw, pages: Math.min(3, maxPages) },
              55000
            );
            for (const it of cmdRes.items || []) {
              if (!kwItemMap.has(it.item_id) && kwItemMap.size < limitPerKw) kwItemMap.set(it.item_id, it);
            }
            pushLog(`✓ [Chrome Affiliate Worker] "${rawLine}" → thu ${kwItemMap.size} SP`, 'ok');
          }
        }

        // ---------------- SOURCE 3: STOREFRONT SHOPEE.SG (HTTP -> HYBRID CHROME) ----------------
        else {
          const maxPages = Math.ceil(limitPerKw / 60);
          let needChromeFallback = !hasSfPool;

          if (hasSfPool) {
            for (let page = 1; page <= maxPages; page++) {
              if (currentRun.stopRequested || kwItemMap.size >= limitPerKw) break;
              const entry = resCfg._sfEntries[sfPoolCursor++ % resCfg._sfEntries.length];
              const r = await fetchStorefrontPageHttp(kw, (page - 1) * 60, entry, sortMode, shopIdFilter);
              if (r.blocked) {
                pushLog(
                  `ℹ️ Shopee SG yêu cầu chữ ký trình duyệt (${r.reason}) → Tự động chuyển qua Hybrid Chrome + Extension...`,
                  'info'
                );
                needChromeFallback = true;
                break;
              }
              let added = 0;
              for (const it of r.items) {
                if (!kwItemMap.has(it.item_id) && kwItemMap.size < limitPerKw) {
                  kwItemMap.set(it.item_id, it);
                  added++;
                }
              }
              pushLog(`✓ [Storefront HTTP] "${rawLine}" trang ${page} → +${added} SP mới`, 'ok');
              if (r.nomore || r.items.length === 0) break;
              await sleep(rand(800, 1500));
            }
          }

          if (needChromeFallback && kwItemMap.size < limitPerKw) {
            const firstSfEntry = resCfg._sfEntries[0] || null;
            const worker = await ensureHybridChromeWorker(db, chromeManager, firstSfEntry);
            if (!worker) {
              throw new Error('Không khởi động được Chrome Worker dự phòng để quét shopee.sg.');
            }
            pushLog(`🌐 Đang dùng [${worker.name}] + Extension lướt shopee.sg lấy dữ liệu cho "${rawLine}"...`, 'info');
            const cmdRes = shopIdFilter
              ? await sendInteractiveCommandToWorker(
                  worker.id,
                  'MUSE_EXPLORE_SHOP',
                  { shopId: shopIdFilter, pages: Math.min(3, maxPages), sortBy: sortMode === 'ctime' ? 'ctime' : 'sales' },
                  55000
                )
              : await sendInteractiveCommandToWorker(
                  worker.id,
                  'MUSE_BROWSE_SEARCH',
                  { keyword: kw, pages: Math.min(3, maxPages), sortBy: sortMode === 'multi' ? 'sales' : sortMode },
                  55000
                );

            const got = cmdRes.items || [];
            for (const it of got) {
              if (!kwItemMap.has(String(it.item_id)) && kwItemMap.size < limitPerKw) {
                kwItemMap.set(String(it.item_id), it);
              }
            }

            if (got.length === 0) {
              pushLog(
                `⚠️ Trang shopee.sg trả 0 sản phẩm trên [${worker.name}] — Shopee SG bắt buộc trình duyệt có đăng nhập tài khoản người mua. Hãy dán 1 dòng Cookie shopee.sg vào ô "Cookie đi quét" (hoặc bấm mở Cửa sổ Chrome đăng nhập 1 lần)!`,
                'err'
              );
            } else {
              pushLog(`✓ [Chrome Extension] "${rawLine}" → bắt được ${got.length} SP trên trang`, 'ok');
            }
          }
        }

        // Save batch of deduplicated items for this keyword into SQLite + Time-Series
        const batchArr = [...kwItemMap.values()];
        if (batchArr.length > 0) {
          const ing = await ingestProductsBatch(db, {
            region: 'sg',
            campaignId: runId,
            sourceTarget: rawLine,
            workerId: source,
            items: batchArr,
          });
          for (const id of ing.updatedIds) collectedIdSet.add(String(id));
          currentRun.itemIds = [...collectedIdSet];
          currentRun.itemsCollected = currentRun.itemIds.length;
        }

        currentRun.keywordsDone = ki + 1;
      }

      // Stage 2 of Funnel: Auto Check Commission for deduplicated Storefront items
      if (!currentRun.stopRequested && source === 'storefront' && autoCheckComm && collectedIdSet.size > 0) {
        await enrichCommissionForItems(db, resCfg, [...collectedIdSet]);
      }

      // Count final commission stats for this run
      if (collectedIdSet.size > 0) {
        const ids = [...collectedIdSet];
        let withComm = 0;
        let zeroComm = 0;
        for (let i = 0; i < ids.length; i += 100) {
          const chunk = ids.slice(i, i + 100);
          const ph = chunk.map(() => '?').join(',');
          const rows = await db.all(
            `SELECT commission_status, commission_rate FROM products WHERE region = 'sg' AND item_id IN (${ph})`,
            chunk
          );
          for (const r of rows) {
            if (r.commission_status === 'ok' && Number(r.commission_rate) > 0) withComm++;
            else if (r.commission_status === 'zero') zeroComm++;
          }
        }
        currentRun.itemsWithComm = withComm;
        currentRun.itemsZeroComm = zeroComm;
      }

      currentRun.status = currentRun.stopRequested ? 'stopped' : 'completed';
      currentRun.finishedAt = Date.now();
      pushLog(
        `🏁 Hoàn tất! Tổng cộng ${currentRun.itemsCollected} SP duy nhất (${currentRun.itemsWithComm} SP có Hoa hồng · ${currentRun.itemsZeroComm} SP 0% HH tô đỏ).`,
        'ok'
      );
    } catch (err) {
      currentRun.status = 'error';
      currentRun.finishedAt = Date.now();
      pushLog(`❌ Lỗi: ${err.message}`, 'err');
    }
  })();

  return currentRun;
}
