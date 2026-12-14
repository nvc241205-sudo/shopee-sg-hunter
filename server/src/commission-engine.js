import crypto from 'node:crypto';
import { SG_META, COMMISSION_CACHE_TTL_MS } from './constants.js';
import { parseCookieProxyPool, requestViaOptionalProxy, pingSingleProxy } from './proxy-cookie-pool.js';
import {
  queryProductOfferV2,
  verifyOpenApiCredentials,
  generateAffiliateShortLink,
} from './shopee-openapi.js';
import {
  checkViet69PartnerMe,
  partnerSearchProducts,
  partnerCheckCommission,
} from './viet69-partner-api.js';
import { ingestProductsBatch, applyCommissionUpdates, recomputeRegionScores, normalizeRatingCount } from './scoring.js';
import { evaluateProductsForWebhooks, flushWebhookQueue } from './webhook.js';
import { getGoogleSheetsConfig, pushProductsToGoogleSheets } from './google-sheets.js';
import { startImageCheckBatch } from './image-checker.js';
import { getScraperResources, saveScraperResources } from './keyword-scraper.js';
import { pickOnlineSgWorker, sendInteractiveCommandToWorker } from './muse.js';

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36';
const APP_COOKIE_SUFFIX =
  '; language=en; SPC_RNBV=6081003; shopee_app_version=29531; shopee_rn_bundle_version=6081003; shopee_rn_version=1763129064';

function createEmptyCommRun() {
  return {
    runId: '',
    mode: '', // 'check_links' | 'discover_offers'
    status: 'idle', // 'idle' | 'running' | 'completed' | 'stopped' | 'error'
    engineUsed: '', // 'openapi' | 'affiliate_cookie' | 'chrome_worker'
    totalTargets: 0,
    doneTargets: 0,
    currentLabel: '',
    countOk: 0,
    countZero: 0,
    countMiss: 0,
    cacheHits: 0,
    harvestedBonus: 0,
    onlyWithCommission: true,
    autoCheckImages: true,
    imageCrawlTriggered: false,
    imageCrawlTotal: 0,
    itemIds: [],
    logs: [],
    startedAt: 0,
    finishedAt: 0,
    stopRequested: false,
  };
}

const commRunsByWs = new Map();

function normalizeWsKey(wsId) {
  return String(wsId || 'default').trim() || 'default';
}

function getCommRunSlot(wsId = 'default') {
  const key = normalizeWsKey(wsId);
  if (!commRunsByWs.has(key)) commRunsByWs.set(key, createEmptyCommRun());
  return commRunsByWs.get(key);
}

function appendCommLog(run, text, level = 'info') {
  run.logs.push({ ts: Date.now(), level, text: String(text) });
  if (run.logs.length > 160) run.logs = run.logs.slice(-160);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function rand(min, max) {
  return min + Math.floor(Math.random() * (max - min));
}

/**
 * Parse ANY Shopee product URL / ID format AND extract the human-readable title directly
 * from the URL slug if present (e.g. "https://shopee.sg/Foldable-Storage-Box-i.91827.248192")
 * -> ZERO extra requests needed to shopee.sg storefront just to learn the product's name!
 */
export function parseShopeeProductLink(rawLine) {
  const raw = String(rawLine || '').trim();
  if (!raw) return null;

  const cleanNoQuery = raw.split('?')[0].trim();
  let shopId = '';
  let itemId = '';
  let slugTitle = '';

  // Pattern 1: https://shopee.sg/Product-Title-Slug-i.123456.7890123
  let m = cleanNoQuery.match(/\/([^/]+?)-i\.(\d+)\.(\d+)\/?$/i);
  if (m) {
    slugTitle = decodeURIComponent(m[1]).replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
    shopId = m[2];
    itemId = m[3];
  }

  // Pattern 2: i.123456.7890123 without slug
  if (!itemId) {
    m = cleanNoQuery.match(/i\.(\d+)\.(\d+)/i);
    if (m) {
      shopId = m[1];
      itemId = m[2];
    }
  }

  // Pattern 3: /product/123456/7890123 or plain "123456/7890123" or "123456 7890123"
  if (!itemId) {
    m = cleanNoQuery.match(/(?:\/product\/|^)(\d{4,})[/:.\s]+(\d{5,})\/?$/i);
    if (m) {
      shopId = m[1];
      itemId = m[2];
    }
  }

  // Pattern 4: Plain numeric item_id only (works directly with Open API itemId!)
  if (!itemId && /^\d{6,}$/.test(cleanNoQuery)) {
    itemId = cleanNoQuery;
  }

  if (!itemId) return null;

  return {
    raw,
    shop_id: shopId,
    item_id: itemId,
    slug_name: slugTitle,
    canonical_url: shopId ? `https://shopee.sg/product/${shopId}/${itemId}` : `https://shopee.sg`,
  };
}

function cleanKeywordForAffiliateSearch(name, maxWords = 8) {
  const s = String(name || '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  const words = [];
  let len = 0;
  for (const w of s.split(' ').filter(Boolean).slice(0, maxWords)) {
    if (len + w.length + (words.length ? 1 : 0) > 60) break;
    len += w.length + (words.length ? 1 : 0);
    words.push(w);
  }
  return words.length ? words.join(' ') : s.slice(0, 60);
}

/**
 * Call `affiliate.shopee.sg/api/v3/offer/product/list` over HTTP using 1 Affiliate Cookie | Proxy entry.
 */
export async function callAffiliateOfferListHttp(poolEntry, { keyword = '', pageOffset = 0, pageLimit = 50, sortType = 2 } = {}) {
  const url =
    `https://affiliate.shopee.sg/api/v3/offer/product/list?list_type=0` +
    `&keyword=${encodeURIComponent(keyword)}&sort_type=${sortType}&page_offset=${pageOffset}&page_limit=${pageLimit}&client_type=1`;

  const headers = {
    'User-Agent': BROWSER_UA,
    Accept: 'application/json, text/plain, */*',
    Referer: 'https://affiliate.shopee.sg/offer/product_offer',
    Cookie: poolEntry.cookie + APP_COOKIE_SUFFIX,
  };
  if (poolEntry.csrftoken) headers['X-CSRFToken'] = poolEntry.csrftoken;

  const t0 = Date.now();
  const resp = await requestViaOptionalProxy(url, {
    method: 'GET',
    headers,
    proxy: poolEntry.proxy,
    timeoutMs: 11000,
  });
  const latencyMs = Date.now() - t0;

  if (resp.status === 401 || resp.status === 403) {
    return { ok: false, status: 'dead_or_blocked', httpStatus: resp.status, latencyMs, reason: `HTTP ${resp.status} (Cookie hết hạn hoặc bị từ chối)` };
  }
  if (resp.status === 429) {
    return { ok: false, status: 'rate_limit', httpStatus: 429, latencyMs, reason: 'HTTP 429 (Quá nhanh — cần giãn nhịp)' };
  }
  if (!resp.contentType.includes('json')) {
    return { ok: false, status: 'captcha_html', httpStatus: resp.status, latencyMs, reason: 'Trả về trang HTML xác minh / CAPTCHA' };
  }

  let json;
  try {
    json = JSON.parse(resp.text);
  } catch (_) {
    return { ok: false, status: 'bad_json', httpStatus: resp.status, latencyMs, reason: 'JSON không hợp lệ' };
  }

  // Shopee Affiliate returns code != 0 or data == null when not logged into affiliate.shopee.sg (e.g. buyer cookie pasted by mistake!)
  if (!json || json.data == null) {
    const codeNote = json?.code != null ? ` (code=${json.code}: ${json.msg || 'chưa đăng nhập Affiliate SG'})` : '';
    return {
      ok: false,
      status: 'not_affiliate_session',
      httpStatus: resp.status,
      latencyMs,
      reason: `Cookie không có quyền Affiliate SG${codeNote} — kiểm tra bạn lấy Cookie tại affiliate.shopee.sg (không phải shopee.sg)`,
    };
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
    const sellerRaw = it.seller_commission_rate ?? card.seller_commission_rate ?? null;
    const sellerPct = sellerRaw != null ? parseFloat(String(sellerRaw).replace('%', '')) || 0 : null;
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
      seller_commission_rate: sellerPct,
      commission_money: money,
      commission_status: pct > 0 ? 'ok' : 'zero',
      sold_30d: sold30d || histSold,
      historical_sold: histSold,
      rating_star: Math.round((Number(card.item_rating?.rating_star) || 0) * 100) / 100,
      rating_count: normalizeRatingCount(card.item_rating?.rating_count),
      image_url: imgHash ? (/^https?:\/\//i.test(imgHash) ? imgHash : `${SG_META.imgCdn}/file/${imgHash}`) : '',
      url: it.product_link || (shopId ? `https://shopee.sg/product/${shopId}/${itemId}` : ''),
      offer_link: String(it.short_link || it.offer_link || ''),
    });
  }

  return { ok: true, status: 'live', latencyMs, items, rawTotal: Number(json.data.total_count || items.length) };
}

/**
 * 1-Click Diagnostic: Check Live status of all pasted Affiliate SG Cookies (and their assigned Proxies)!
 */
export async function checkLiveAffiliateCookiePool(rawPoolText) {
  const entries = parseCookieProxyPool(rawPoolText);
  if (!entries.length) {
    return { total: 0, liveCount: 0, results: [] };
  }

  const results = await Promise.all(
    entries.map(async (entry, idx) => {
      try {
        const check = await callAffiliateOfferListHttp(entry, { keyword: 'bag', pageOffset: 0, pageLimit: 1 });
        return {
          index: idx + 1,
          proxy: entry.proxy || 'Direct IP',
          cookiePreview: entry.cookie.slice(0, 34) + '...',
          live: check.ok,
          status: check.status,
          latencyMs: check.latencyMs,
          note: check.ok ? `Live (${check.latencyMs}ms · đọc tốt Offer SG)` : check.reason,
        };
      } catch (err) {
        return {
          index: idx + 1,
          proxy: entry.proxy || 'Direct IP',
          cookiePreview: entry.cookie.slice(0, 34) + '...',
          live: false,
          status: 'network_error',
          latencyMs: 0,
          note: 'Lỗi kết nối / Proxy chết: ' + err.message,
        };
      }
    })
  );

  return {
    total: results.length,
    liveCount: results.filter((r) => r.live).length,
    results,
  };
}

/**
 * Fetch item title from `shopee.sg/api/v4/item/get` ONLY as last resort when user pasted a bare
 * `/product/shopId/itemId` link with no slug, no DB record, and no Open API key.
 */
async function fetchBareItemNameFallback(shopId, itemId, sfPoolEntry = null) {
  if (!shopId || !itemId) return null;
  const url = `https://shopee.sg/api/v4/item/get?itemid=${itemId}&shopid=${shopId}`;
  try {
    const resp = await requestViaOptionalProxy(url, {
      method: 'GET',
      proxy: sfPoolEntry?.proxy || '',
      timeoutMs: 8000,
      headers: {
        'User-Agent': BROWSER_UA,
        Accept: 'application/json',
        ...(sfPoolEntry?.cookie ? { Cookie: sfPoolEntry.cookie } : {}),
      },
    });
    if (!resp.ok || !resp.contentType.includes('json')) return null;
    const j = JSON.parse(resp.text);
    if (!j || !j.data) return null;
    return {
      name: String(j.data.name || ''),
      price: Math.round((Number(j.data.price || 0) / 100000) * 100) / 100,
    };
  } catch (_) {
    return null;
  }
}

export function getCommissionRunState(includeAllIds = false, workspaceId = 'default') {
  const run = getCommRunSlot(workspaceId);
  return {
    ...run,
    itemCount: run.itemIds.length,
    itemIds: includeAllIds || run.itemIds.length <= 500 ? run.itemIds : [],
  };
}

export function stopCommissionRun(workspaceId = 'default') {
  const run = getCommRunSlot(workspaceId);
  if (run.status === 'running') {
    run.stopRequested = true;
    appendCommLog(run, '⏹ Đang dừng phiên cào/check hoa hồng theo yêu cầu...', 'warn');
  }
  return run;
}

/**
 * Main Commission Workflow Runner supporting:
 *  - Mode A (`check_links`): Paste 1..N Shopee SG product links -> checks 48h Cache -> Open API `itemId` -> Affiliate Cookie Pool (+50-offer Harvest) -> Chrome Affiliate Worker
 *  - Mode B (`discover_offers`): Enter Keywords / Shop IDs -> scrapes 100% commission-backed SG offers via Open API or Affiliate Cookie Pool
 */
export async function startCommissionWorkflow({ db, workspaceId = 'default' }, opts = {}) {
  const wsKey = normalizeWsKey(workspaceId);
  const existingRun = getCommRunSlot(wsKey);
  if (existingRun.status === 'running') {
    throw new Error('Đang có phiên Cào/Check Hoa hồng đang chạy — hãy đợi xong hoặc bấm Dừng.');
  }

  const mode = opts.mode === 'discover_offers' ? 'discover_offers' : 'check_links';
  const resCfg = await getScraperResources(db);
  const hasPartnerApi = Boolean(resCfg._rawPartnerKey);
  const hasOpenApi = Boolean(resCfg.openApi.appId && resCfg._rawSecret);
  const hasSfPool = resCfg._sfEntries.length > 0;
  const hasAffPool = resCfg._affEntries.length > 0;
  const hasAnyCookie = hasSfPool || hasAffPool;
  const affChromeWorker = await pickOnlineSgWorker(db, '', true);

  const rawCrawlCookieLines = String(resCfg.pools.storefrontPoolText || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('#'));
  const rawAffCookieLines = String(resCfg.pools.affiliatePoolText || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('#'));

  let engine = opts.engine || 'auto';
  if (engine === 'auto') {
    if (hasPartnerApi && hasAnyCookie) engine = 'partner_api';
    else if (hasOpenApi) engine = 'openapi';
    else if (hasPartnerApi && !hasAnyCookie) {
      throw new Error(
        'Partner API (v69_ptn_...) đã kết nối sẵn sàng! Theo chuẩn Partner API, bạn cần dán thêm ít nhất 1 dòng Cookie Shopee SG ("cookie" hoặc "cookie | proxy") ở khung Nguồn bên trên rồi bấm Lưu Bể Cookie để bắt đầu chạy.'
      );
    } else if (hasAffPool) engine = 'affiliate_cookie';
    else if (affChromeWorker) engine = 'chrome_worker';
    else {
      throw new Error(
        'Chưa đủ nguồn chạy! Hãy gắn Partner API + Cookie Shopee SG, HOẶC Shopee Affiliate Open API (App ID + Secret), HOẶC Cookie affiliate.shopee.sg.'
      );
    }
  }

  if (engine === 'partner_api') {
    if (!hasPartnerApi) throw new Error('Bạn chọn Viet69 Partner API nhưng chưa lưu mã Key v69_ptn_...');
    if (!hasAnyCookie) {
      throw new Error(
        'Partner API bắt buộc truyền ít nhất 1 dòng Cookie Shopee SG ("cookie" hoặc "cookie | proxy"). Hãy dán Cookie Shopee SG vào khung Bể Cookie phía trên và bấm Lưu.'
      );
    }
  }
  if (engine === 'openapi' && !hasOpenApi) {
    throw new Error('Bạn chọn nguồn Shopee Open API nhưng chưa lưu App ID & Secret.');
  }
  if (engine === 'affiliate_cookie' && !hasAffPool) {
    throw new Error('Bạn chọn nguồn Bể Cookie Affiliate trực tiếp nhưng ô Cookie Affiliate đang trống.');
  }

  const bypassCache = Boolean(opts.bypass_cache);
  const generateShortLinks = Boolean(opts.generate_short_links);
  const subIds = String(opts.sub_id || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  // Parse input targets according to mode
  let parsedLinks = [];
  let offerKeywords = [];

  if (mode === 'check_links') {
    const lines = String(opts.links_text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const seenIds = new Set();
    for (const l of lines) {
      const p = parseShopeeProductLink(l);
      if (p && !seenIds.has(p.item_id)) {
        seenIds.add(p.item_id);
        parsedLinks.push(p);
      }
    }
    if (!parsedLinks.length) {
      throw new Error('Không tìm thấy link sản phẩm hoặc Item ID Shopee SG hợp lệ nào trong ô nhập.');
    }
  } else {
    offerKeywords = [
      ...new Set(
        String(opts.keywords_text || '')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
      ),
    ];
    if (!offerKeywords.length && !opts.shop_id) {
      throw new Error('Vui lòng nhập ít nhất 1 Từ khoá (hoặc Shop ID) để cào sản phẩm có hoa hồng.');
    }
    if (!offerKeywords.length && opts.shop_id) offerKeywords = [`shop:${opts.shop_id}`];
  }

  const runId = 'comm_' + crypto.randomUUID().slice(0, 8);
  const commRun = {
    runId,
    mode,
    status: 'running',
    engineUsed: engine,
    totalTargets: mode === 'check_links' ? parsedLinks.length : offerKeywords.length,
    doneTargets: 0,
    currentLabel: '',
    countOk: 0,
    countZero: 0,
    countMiss: 0,
    cacheHits: 0,
    harvestedBonus: 0,
    onlyWithCommission: mode === 'discover_offers' ? opts.only_with_commission !== false : Boolean(opts.only_with_commission),
    autoCheckImages: mode === 'discover_offers' ? opts.auto_check_images !== false : Boolean(opts.auto_check_images),
    imageCrawlTriggered: false,
    imageCrawlTotal: 0,
    itemIds: [],
    logs: [],
    startedAt: Date.now(),
    finishedAt: 0,
    stopRequested: false,
  };
  commRunsByWs.set(wsKey, commRun);
  const logComm = (text, level = 'info') => appendCommLog(commRun, text, level);

  const engineLabel =
    engine === 'partner_api'
      ? `Viet69 Partner API (${resCfg.partnerApi.partnerName || 'v69_ptn'} · ${rawCrawlCookieLines.length || rawAffCookieLines.length} luồng Cookie SG)`
      : engine === 'openapi'
      ? 'Shopee Affiliate Open API (0% CAPTCHA · GraphQL)'
      : engine === 'affiliate_cookie'
      ? `Bể Cookie Affiliate SG (${resCfg._affEntries.length} cookie)`
      : `Tab Chrome Affiliate [${affChromeWorker?.name}]`;

  logComm(
    `🚀 Bắt đầu ${mode === 'check_links' ? `Check Hoa hồng ${parsedLinks.length} link SP` : `Cào Offer Hoa hồng (${offerKeywords.length} mục)`} · Động cơ: ${engineLabel}`,
    'info'
  );

  (async () => {
    const runIdSet = new Set();
    let poolCursor = 0;

    try {
      // ======================================================================
      // MODE A: CHECK HOA HỒNG CHO DANH SÁCH LINK SẢN PHẨM DÁN VÀO
      // ======================================================================
      if (mode === 'check_links') {
        const freshCutoff = Date.now() - COMMISSION_CACHE_TTL_MS;
        const toLookup = [];

        // Funnel Step 1: Check 48h SQLite Cache first!
        for (const pl of parsedLinks) {
          runIdSet.add(pl.item_id);
          const existing = await db.get(`SELECT * FROM products WHERE region = 'sg' AND item_id = ?`, [pl.item_id]);
          if (
            !bypassCache &&
            existing &&
            (existing.commission_status === 'ok' || existing.commission_status === 'zero') &&
            Number(existing.commission_updated_at) >= freshCutoff
          ) {
            commRun.cacheHits++;
            commRun.doneTargets++;
            if (existing.commission_status === 'ok' && Number(existing.commission_rate) > 0) commRun.countOk++;
            else commRun.countZero++;
            continue;
          }
          toLookup.push({
            ...pl,
            known_name: pl.slug_name || existing?.name || '',
            known_price: Number(existing?.price) || 0,
          });
        }

        commRun.itemIds = [...runIdSet];
        if (commRun.cacheHits > 0) {
          logComm(`⚡ Trúng Cache 48h cho ${commRun.cacheHits}/${parsedLinks.length} link (tốn 0 request)! Còn ${toLookup.length} link cần tra mới.`, 'ok');
        }

        // Engine 0: Viet69 Partner API (`POST /api/partner/check-commission`, up to 500 SP/batch!)
        if (engine === 'partner_api') {
          const cookiesForComm = rawAffCookieLines.length ? rawAffCookieLines : rawCrawlCookieLines;
          for (let bi = 0; bi < toLookup.length; bi += 500) {
            if (commRun.stopRequested) break;
            const batch = toLookup.slice(bi, bi + 500);
            commRun.currentLabel = `Lô ${Math.floor(bi / 500) + 1} (${batch.length} SP qua Partner API)`;

            const pRes = await partnerCheckCommission({
              apiKey: resCfg._rawPartnerKey,
              baseUrl: resCfg.partnerApi.baseUrl,
              country: 'sg',
              items: batch.filter((x) => x.shop_id && x.item_id).map((x) => ({ shop_id: x.shop_id, item_id: x.item_id })),
              links: batch.map((x) => x.raw),
              cookies: cookiesForComm,
            });

            if (pRes.blocked) {
              logComm(`Cảnh báo từ Partner API: ${pRes.message || 'Một số cookie bị giới hạn 418/403'}`, 'warn');
            }

            const toIngest = [];
            for (const item of batch) {
              const hit = pRes.resultMap.get(String(item.item_id));
              if (hit && hit.commission_rate > 0) {
                toIngest.push({
                  ...hit,
                  shop_id: hit.shop_id || item.shop_id,
                  name: hit.name || item.known_name || `Item ${item.item_id}`,
                  price: hit.price || item.known_price,
                  url: hit.url || item.canonical_url,
                });
                commRun.countOk++;
                logComm(
                  `[CÓ HH] ID ${item.item_id} → Tổng ${hit.commission_rate}%${hit.seller_commission_rate ? ` (Xtra ${hit.seller_commission_rate}% + Sàn ${hit.shopee_commission_rate || 0}%)` : ''} = S$${hit.commission_money}`,
                  'ok'
                );
              } else {
                toIngest.push({
                  item_id: item.item_id,
                  shop_id: hit?.shop_id || item.shop_id,
                  name: hit?.name || item.known_name || `[0% HH] Item ${item.item_id}`,
                  price: hit?.price || item.known_price,
                  sold_30d: hit?.sold_30d || 0,
                  historical_sold: hit?.historical_sold || 0,
                  url: item.canonical_url,
                  commission_rate: 0,
                  seller_commission_rate: 0,
                  shopee_commission_rate: 0,
                  commission_money: 0,
                });
                commRun.countZero++;
                logComm(`[0% HH — Note đỏ] ID ${item.item_id}${hit?.note ? ` (${hit.note})` : ''}`, 'warn');
              }
              commRun.doneTargets++;
            }

            if (toIngest.length) {
              await ingestProductsBatch(db, {
                region: 'sg',
                campaignId: runId,
                sourceTarget: 'partner_api_check_commission',
                workerId: 'partner_api',
                items: toIngest,
              });
            }
          }
        }

        // Engine 1: Official Shopee Affiliate Open API (Direct itemId query!)
        else if (engine === 'openapi') {
          for (const item of toLookup) {
            if (commRun.stopRequested) break;
            commRun.currentLabel = `Item ${item.item_id}`;

            const q = await queryProductOfferV2({
              appId: resCfg.openApi.appId,
              secret: resCfg._rawSecret,
              endpoint: resCfg.openApi.endpoint,
              itemId: item.item_id,
              limit: 5,
            });

            const exact = q.items.find((x) => String(x.item_id) === String(item.item_id));
            if (exact && exact.commission_rate > 0) {
              if (generateShortLinks && subIds.length && exact.url) {
                try {
                  const customShort = await generateAffiliateShortLink({
                    appId: resCfg.openApi.appId,
                    secret: resCfg._rawSecret,
                    endpoint: resCfg.openApi.endpoint,
                    originUrl: exact.url,
                    subIds,
                  });
                  if (customShort) exact.offer_link = customShort;
                } catch (_) {}
              }
              await ingestProductsBatch(db, {
                region: 'sg',
                campaignId: runId,
                sourceTarget: 'link_check_openapi',
                items: [exact],
              });
              commRun.countOk++;
              logComm(
                `🟢 ID ${item.item_id} → CÓ HH: ${exact.commission_rate}%${exact.seller_commission_rate ? ` (Xtra ${exact.seller_commission_rate}%)` : ''} = S$${exact.commission_money}`,
                'ok'
              );
            } else {
              // Confirmed 0% commission -> insert/update so table highlights row in RED!
              await ingestProductsBatch(db, {
                region: 'sg',
                campaignId: runId,
                sourceTarget: 'link_check_openapi',
                items: [
                  {
                    item_id: item.item_id,
                    shop_id: item.shop_id,
                    name: item.known_name || `[0% HH] Item ${item.item_id}`,
                    price: item.known_price,
                    url: item.canonical_url,
                    commission_rate: 0,
                    commission_money: 0,
                  },
                ],
              });
              commRun.countZero++;
              logComm(`🔴 ID ${item.item_id} → KHÔNG CÓ HOA HỒNG (0% — Note đỏ)`, 'warn');
            }

            commRun.doneTargets++;
            await sleep(160);
          }
        }

        // Engine 2: Affiliate Cookie | Proxy Pool (URL-Slug Name Search + 50-Offer Harvest!)
        else if (engine === 'affiliate_cookie') {
          const sessionHarvest = new Map();

          for (const item of toLookup) {
            if (commRun.stopRequested) break;
            commRun.currentLabel = `Item ${item.item_id}`;

            // Check if an earlier item's 50-offer harvest ALREADY caught this item_id!
            if (sessionHarvest.has(item.item_id)) {
              const hit = sessionHarvest.get(item.item_id);
              if (hit.commission_rate > 0) {
                commRun.countOk++;
                logComm(`⚡ ID ${item.item_id} → Khớp tức thì nhờ Harvest lô trước: ${hit.commission_rate}% (S$${hit.commission_money})`, 'ok');
              } else {
                commRun.countZero++;
                logComm(`🔴 ID ${item.item_id} → 0% Hoa hồng (từ Harvest)`, 'warn');
              }
              commRun.doneTargets++;
              continue;
            }

            let searchName = item.known_name;
            if (!searchName && item.shop_id) {
              const bareInfo = await fetchBareItemNameFallback(item.shop_id, item.item_id, resCfg._sfEntries[0] || null);
              if (bareInfo?.name) {
                searchName = bareInfo.name;
                item.known_price = bareInfo.price || item.known_price;
              }
            }

            const kw8 = cleanKeywordForAffiliateSearch(searchName, 8);
            if (!kw8) {
              await ingestProductsBatch(db, {
                region: 'sg',
                campaignId: runId,
                sourceTarget: 'link_check_cookie',
                items: [{ item_id: item.item_id, shop_id: item.shop_id, name: `Item ${item.item_id} (Link thiếu tên slug)`, url: item.canonical_url }],
              });
              await db.run(`UPDATE products SET commission_status = 'miss' WHERE region = 'sg' AND item_id = ?`, [item.item_id]);
              commRun.countMiss++;
              commRun.doneTargets++;
              logComm(`🟡 ID ${item.item_id} → Link trần không có slug tên SP (dán link đầy đủ tên hoặc dùng Open API để tra theo ID).`, 'warn');
              continue;
            }

            const entry = resCfg._affEntries[poolCursor++ % resCfg._affEntries.length];
            let r1 = await callAffiliateOfferListHttp(entry, { keyword: kw8, pageOffset: 0, pageLimit: 50 });

            if (!r1.ok) {
              logComm(`🛑 Dừng bảo vệ tài khoản: ${r1.reason}`, 'err');
              commRun.status = 'error';
              commRun.finishedAt = Date.now();
              return;
            }

            // Save ALL 50 harvested offers into SQLite Cache & sessionHarvest!
            if (r1.items.length > 0) {
              for (const h of r1.items) {
                if (!sessionHarvest.has(h.item_id)) sessionHarvest.set(h.item_id, h);
              }
              await ingestProductsBatch(db, { region: 'sg', sourceTarget: 'affiliate_harvest', items: r1.items });
              commRun.harvestedBonus += r1.items.length;
            }

            // Pass 2 smart retry if Pass 1 didn't contain our exact item_id
            if (!sessionHarvest.has(item.item_id)) {
              const deep = r1.items.length >= 50;
              const kw2 = deep ? kw8 : cleanKeywordForAffiliateSearch(searchName, 4);
              if (deep || (kw2 && kw2 !== kw8)) {
                await sleep(rand(1100, 1900));
                const entry2 = resCfg._affEntries[poolCursor++ % resCfg._affEntries.length];
                const r2 = await callAffiliateOfferListHttp(entry2, {
                  keyword: kw2,
                  pageOffset: deep ? 50 : 0,
                  pageLimit: 50,
                });
                if (r2.ok && r2.items.length > 0) {
                  for (const h of r2.items) {
                    if (!sessionHarvest.has(h.item_id)) sessionHarvest.set(h.item_id, h);
                  }
                  await ingestProductsBatch(db, { region: 'sg', sourceTarget: 'affiliate_harvest', items: r2.items });
                  commRun.harvestedBonus += r2.items.length;
                }
              }
            }

            const matched = sessionHarvest.get(item.item_id);
            if (matched) {
              if (matched.commission_rate > 0) {
                commRun.countOk++;
                logComm(`🟢 ID ${item.item_id} → CÓ HH: ${matched.commission_rate}% = S$${matched.commission_money}`, 'ok');
              } else {
                commRun.countZero++;
                logComm(`🔴 ID ${item.item_id} → KHÔNG CÓ HOA HỒNG (0% — Note đỏ)`, 'warn');
              }
            } else {
              // Not returned in Affiliate Offer search -> record item as 0% / miss
              await ingestProductsBatch(db, {
                region: 'sg',
                campaignId: runId,
                sourceTarget: 'link_check_cookie',
                items: [
                  {
                    item_id: item.item_id,
                    shop_id: item.shop_id,
                    name: searchName,
                    price: item.known_price,
                    url: item.canonical_url,
                    commission_rate: 0,
                    commission_money: 0,
                  },
                ],
              });
              commRun.countZero++;
              logComm(`🔴 ID ${item.item_id} ("${kw8.slice(0, 32)}...") → Không nằm trong danh sách Offer Affiliate SG (Note đỏ)`, 'warn');
            }

            commRun.doneTargets++;
            await sleep(rand(1200, 2200)); // Polite jitter to prevent CAPTCHA on affiliate.shopee.sg
          }
        }

        // Engine 3: In-Page Chrome Affiliate Tab Worker
        else if (engine === 'chrome_worker') {
          const worker = await pickOnlineSgWorker(db, '', true);
          if (!worker) throw new Error('Không tìm thấy Chrome Worker nào đang mở sẵn tab affiliate.shopee.sg.');
          for (const item of toLookup) {
            if (commRun.stopRequested) break;
            const kw = cleanKeywordForAffiliateSearch(item.known_name, 6);
            if (!kw) {
              commRun.countMiss++;
              commRun.doneTargets++;
              continue;
            }
            const res = await sendInteractiveCommandToWorker(worker.id, 'MUSE_HARVEST_AFFILIATE', { keyword: kw, pages: 1 }, 45000);
            const list = res.items || [];
            if (list.length) await ingestProductsBatch(db, { region: 'sg', sourceTarget: 'chrome_aff_harvest', items: list });
            const hit = list.find((x) => String(x.item_id) === item.item_id);
            if (hit && hit.commission_rate > 0) commRun.countOk++;
            else commRun.countZero++;
            commRun.doneTargets++;
          }
        }
      }

      // ======================================================================
      // MODE B: CÀO TÌM SẢN PHẨM SHOPEE SG + TỰ CHECK HOA HỒNG (THEO TỪ KHOÁ / SHOP ID)
      // ======================================================================
      else {
        const rawLimitOpt = opts.limit_per_keyword;
        const isMaxMulti = rawLimitOpt === 'max' || opts.sort_by === 'multi';
        const limitPerKw = isMaxMulti ? 5000 : Math.min(1200, Math.max(20, Number(rawLimitOpt) || 150));
        const sortMode = opts.sort_by || 'relevancy';
        const onlyXtra = Boolean(opts.only_xtra);
        const onlyWithCommission = opts.only_with_commission !== false;
        const minCommissionRate = Number(opts.min_commission_rate) || 0;
        const checkCommissionFlag = opts.check_commission !== false;
        const shopIdFilter = String(opts.shop_id || '').replace(/[^\d]/g, '');

        if (onlyWithCommission) {
          logComm('🛡️ Chế độ lọc tự động: Sẽ TỰ ĐỘNG BỎ QUA mọi link không có Hoa Hồng (0% HH) trước khi lưu vào bảng.', 'info');
        }
        if (commRun.autoCheckImages) {
          logComm('🖼️ Đã bật tích hợp 1 lần cào: Sau khi cào SP & Hoa Hồng xong, hệ thống sẽ TỰ ĐỘNG CÀO ẢNH luôn cho các SP mới.', 'info');
        }

        // Fast Partner API Batch Search + Commission Check (`POST /api/partner/search-products`)
        if (engine === 'partner_api') {
          const crawlCookies = rawCrawlCookieLines.length ? rawCrawlCookieLines : rawAffCookieLines;
          const commCookies = rawAffCookieLines;
          const partnerSortMap = {
            relevancy: 'relevancy',
            sales: 'sales',
            ctime: 'ctime',
            price: 'price',
            pop: 'pop',
            commission: 'sales',
            multi: 'relevancy',
          };
          const partnerSort = partnerSortMap[sortMode] || 'relevancy';
          let partnerMaxProducts = isMaxMulti ? 'max' : limitPerKw;

          // Anti-HTTP-524 Cloudflare Guard:
          // `viet69.phmax.vn` sits behind Cloudflare (100-second max timeout per single HTTP POST).
          // With only 1-2 cookies, `"max"` (5,000 SP + commission check in 1 synchronous call) exceeds 100s -> HTTP 524.
          if (crawlCookies.length <= 2 && (partnerMaxProducts === 'max' || Number(partnerMaxProducts) > 300)) {
            const safeCap = crawlCookies.length === 1 ? 150 : 300;
            logComm(
              `⚡ Chống lỗi Cloudflare HTTP 524 (100s): Bạn đang dùng ${crawlCookies.length} Cookie nên hệ thống tự chia mỗi từ khoá cào ${safeCap} SP/lượt để trả kết quả siêu tốc không bị đứt kết nối (thêm 3-5 Cookie để mở mức 600–max).`,
              'info'
            );
            partnerMaxProducts = safeCap;
          }

          // Automatic Multi-Cookie Concurrency: 1 cookie -> 1 thread; 2..N cookies -> up to 4 parallel keyword threads!
          const kwConcurrency = Math.min(4, Math.max(1, crawlCookies.length));
          if (kwConcurrency > 1 && offerKeywords.length > 1) {
            logComm(`🚀 Tăng tốc đa luồng: Chạy song song ${kwConcurrency} từ khoá cùng lúc theo ${crawlCookies.length} Cookie SG!`, 'info');
          }

          let kwCursor = 0;
          const processOneKeyword = async (ki) => {
            if (commRun.stopRequested) return;
            const rawTarget = offerKeywords[ki];
            const cleanKw = rawTarget.startsWith('shop:') ? rawTarget.replace(/^shop:/, '') : rawTarget;
            commRun.currentLabel = `[${ki + 1}/${offerKeywords.length}] ${cleanKw}`;
            logComm(
              `[${ki + 1}/${offerKeywords.length}] Đang cào "${cleanKw}" (maxProducts=${partnerMaxProducts}, sortBy=${partnerSort})...`,
              'info'
            );

            let sRes = null;
            try {
              sRes = await partnerSearchProducts({
                apiKey: resCfg._rawPartnerKey,
                baseUrl: resCfg.partnerApi.baseUrl,
                country: 'sg',
                keywords: [cleanKw],
                cookies: crawlCookies,
                commissionCookies: commCookies,
                maxProducts: partnerMaxProducts,
                sortBy: partnerSort,
                checkCommission: checkCommissionFlag,
                onlyWithCommission,
                minCommissionRate,
              });
            } catch (kwErr) {
              if (kwErr.isGatewayTimeout || /524|504|abort|timeout/i.test(kwErr.message)) {
                logComm(
                  `⚠️ Từ khoá "${cleanKw}" xử lý quá 100s trên Cloudflare (HTTP 524) → Tự động hạ xuống 50 SP và cào lại ngay...`,
                  'warn'
                );
                try {
                  sRes = await partnerSearchProducts({
                    apiKey: resCfg._rawPartnerKey,
                    baseUrl: resCfg.partnerApi.baseUrl,
                    country: 'sg',
                    keywords: [cleanKw],
                    cookies: crawlCookies,
                    commissionCookies: commCookies,
                    maxProducts: 50,
                    sortBy: partnerSort,
                    checkCommission: checkCommissionFlag,
                    onlyWithCommission,
                    minCommissionRate,
                  });
                } catch (retryErr) {
                  logComm(`✕ Bỏ qua "${cleanKw}" sau khi thử lại: ${retryErr.message}`, 'err');
                  commRun.doneTargets++;
                  return;
                }
              } else {
                logComm(`✕ Lỗi ở từ khoá "${cleanKw}": ${kwErr.message} (tiếp tục từ khoá kế tiếp)`, 'err');
                commRun.doneTargets++;
                return;
              }
            }

            let items = sRes.items || [];
            if (shopIdFilter) {
              items = items.filter((it) => String(it.shop_id) === shopIdFilter);
            }
            if (onlyXtra) {
              items = items.filter((it) => Number(it.seller_commission_rate) > 0);
            }
            let skippedNoComm = 0;
            if (onlyWithCommission) {
              const beforeCommFilter = items.length;
              items = items.filter((it) => Number(it.commission_rate) > 0 && it.commission_status !== 'zero');
              skippedNoComm = beforeCommFilter - items.length;
              if (skippedNoComm > 0) {
                commRun.countZero += skippedNoComm;
              }
            }
            if (minCommissionRate > 0) {
              items = items.filter((it) => Number(it.commission_rate) >= minCommissionRate);
            }

            if (items.length) {
              // Fast batched transaction write without blocking main thread on full-table percentile recompute per keyword
              await ingestProductsBatch(db, {
                region: 'sg',
                campaignId: runId,
                sourceTarget: cleanKw,
                workerId: 'partner_api',
                items,
                skipScoreRecompute: offerKeywords.length > 1,
              });
              let batchOk = 0;
              let batchZero = 0;
              for (const it of items) {
                if (!runIdSet.has(it.item_id)) {
                  runIdSet.add(it.item_id);
                  if (Number(it.commission_rate) > 0) {
                    commRun.countOk++;
                    batchOk++;
                  } else if (it.commission_status === 'zero') {
                    commRun.countZero++;
                    batchZero++;
                  }
                }
              }
              commRun.itemIds = [...runIdSet];
              logComm(
                onlyWithCommission
                  ? `✓ [${ki + 1}/${offerKeywords.length}] "${cleanKw}" → Lưu ${items.length} SP Có HH${skippedNoComm > 0 ? ` · 🚫 Đã bỏ ${skippedNoComm} link 0% HH` : ''}`
                  : `✓ [${ki + 1}/${offerKeywords.length}] "${cleanKw}" → +${items.length} SP (${batchOk} Có HH · ${batchZero} 0% Note đỏ)`,
                'ok'
              );
            } else {
              logComm(
                skippedNoComm > 0
                  ? `[${ki + 1}/${offerKeywords.length}] "${cleanKw}" → 0 SP Có HH (🚫 đã tự động bỏ ${skippedNoComm} link không có hoa hồng).`
                  : `[${ki + 1}/${offerKeywords.length}] "${cleanKw}" → 0 sản phẩm khớp điều kiện.`,
                'warn'
              );
            }

            commRun.doneTargets++;
          };

          const workers = Array.from({ length: Math.min(kwConcurrency, offerKeywords.length) }, async () => {
            while (!commRun.stopRequested) {
              const idx = kwCursor++;
              if (idx >= offerKeywords.length) break;
              await processOneKeyword(idx);
            }
          });
          await Promise.all(workers);

          if (runIdSet.size > 0 && offerKeywords.length > 1) {
            await recomputeRegionScores(db, 'sg');
          }
        } else {
          for (let ki = 0; ki < offerKeywords.length; ki++) {
          if (commRun.stopRequested) break;
          const rawTarget = offerKeywords[ki];
          const kw = rawTarget.startsWith('shop:') ? '' : rawTarget;
          commRun.currentLabel = rawTarget;

          const kwMap = new Map();

          if (engine === 'openapi') {
            const sorts =
              sortMode === 'multi'
                ? [5, 2, 1]
                : [sortMode === 'commission' ? 5 : sortMode === 'relevancy' ? 1 : 2];

            for (const st of sorts) {
              if (commRun.stopRequested || kwMap.size >= limitPerKw) break;
              const maxPages = Math.ceil(limitPerKw / 50);
              for (let page = 1; page <= maxPages; page++) {
                if (commRun.stopRequested || kwMap.size >= limitPerKw) break;
                const q = await queryProductOfferV2({
                  appId: resCfg.openApi.appId,
                  secret: resCfg._rawSecret,
                  endpoint: resCfg.openApi.endpoint,
                  keyword: kw || undefined,
                  shopId: shopIdFilter || undefined,
                  sortType: st,
                  page,
                  limit: 50,
                  isAMSOffer: onlyXtra ? true : undefined,
                });
                let added = 0;
                for (const it of q.items) {
                  if (!kwMap.has(it.item_id) && kwMap.size < limitPerKw) {
                    kwMap.set(it.item_id, it);
                    added++;
                  }
                }
                logComm(`✓ [Open API] "${rawTarget}" trang ${page} → +${added} SP có Hoa hồng`, 'ok');
                if (!q.hasNextPage || q.items.length < 50) break;
                await sleep(200);
              }
            }
          } else if (engine === 'affiliate_cookie') {
            const maxPages = Math.ceil(limitPerKw / 50);
            const st = sortMode === 'commission' ? 5 : sortMode === 'relevancy' ? 1 : 2;
            for (let page = 1; page <= maxPages; page++) {
              if (commRun.stopRequested || kwMap.size >= limitPerKw) break;
              const entry = resCfg._affEntries[poolCursor++ % resCfg._affEntries.length];
              const r = await callAffiliateOfferListHttp(entry, {
                keyword: kw,
                pageOffset: (page - 1) * 50,
                pageLimit: 50,
                sortType: st,
              });
              if (!r.ok) {
                logComm(`🛑 Dừng bảo vệ Cookie Affiliate: ${r.reason}`, 'err');
                commRun.status = 'error';
                commRun.finishedAt = Date.now();
                return;
              }
              let added = 0;
              for (const it of r.items) {
                if (onlyXtra && !(Number(it.seller_commission_rate) > 0)) continue;
                if (!kwMap.has(it.item_id) && kwMap.size < limitPerKw) {
                  kwMap.set(it.item_id, it);
                  added++;
                }
              }
              logComm(`✓ [Cookie Affiliate] "${rawTarget}" trang ${page} → +${added} SP`, 'ok');
              if (r.items.length < 50) break;
              await sleep(rand(1200, 2100));
            }
          } else if (engine === 'chrome_worker') {
            const worker = await pickOnlineSgWorker(db, '', true);
            if (!worker) throw new Error('Chưa có Chrome Worker nào mở tab affiliate.shopee.sg.');
            const res = await sendInteractiveCommandToWorker(
              worker.id,
              'MUSE_HARVEST_AFFILIATE',
              { keyword: kw, pages: Math.min(4, Math.ceil(limitPerKw / 50)) },
              55000
            );
            for (const it of res.items || []) {
              if (!kwMap.has(it.item_id) && kwMap.size < limitPerKw) kwMap.set(it.item_id, it);
            }
          }

          let arr = [...kwMap.values()];
          let skippedNoComm = 0;
          if (onlyWithCommission) {
            const beforeLen = arr.length;
            arr = arr.filter((it) => Number(it.commission_rate) > 0 && it.commission_status !== 'zero');
            skippedNoComm = beforeLen - arr.length;
            if (skippedNoComm > 0) commRun.countZero += skippedNoComm;
          }
          if (minCommissionRate > 0) {
            arr = arr.filter((it) => Number(it.commission_rate) >= minCommissionRate);
          }
          if (arr.length) {
            await ingestProductsBatch(db, {
              region: 'sg',
              campaignId: runId,
              sourceTarget: rawTarget,
              workerId: engine,
              items: arr,
            });
            for (const it of arr) {
              runIdSet.add(it.item_id);
              if (Number(it.commission_rate) > 0) commRun.countOk++;
              else commRun.countZero++;
            }
            commRun.itemIds = [...runIdSet];
            if (skippedNoComm > 0) {
              logComm(`🚫 [${rawTarget}] Đã tự động bỏ qua ${skippedNoComm} link không có hoa hồng (0% HH).`, 'warn');
            }
          } else if (skippedNoComm > 0) {
            logComm(`🚫 [${rawTarget}] Đã tự động bỏ qua ${skippedNoComm} link không có hoa hồng (0% HH).`, 'warn');
          }

          commRun.doneTargets = ki + 1;
          }
        }
      }

      commRun.itemIds = [...runIdSet];
      if (!commRun.stopRequested && commRun.autoCheckImages && commRun.itemIds.length > 0) {
        try {
          const urlsToCheck = [];
          const seenImgUrl = new Set();
          const candidateRows = [];
          for (let i = 0; i < commRun.itemIds.length; i += 400) {
            const chunk = commRun.itemIds.slice(i, i + 400);
            const ph = chunk.map(() => '?').join(',');
            const rows = await db.all(
              `SELECT url, images_count, commission_rate, commission_money FROM products
               WHERE region = 'sg' AND item_id IN (${ph}) AND url <> ''`,
              chunk
            );
            for (const r of rows) {
              if (commRun.onlyWithCommission && !(Number(r.commission_rate) > 0)) continue;
              if (Number(r.images_count) > 0) continue;
              candidateRows.push(r);
            }
          }
          // Prioritize highest-commission items FIRST so Page 1 gets images within seconds!
          candidateRows.sort(
            (a, b) =>
              (Number(b.commission_money) || 0) - (Number(a.commission_money) || 0) ||
              (Number(b.commission_rate) || 0) - (Number(a.commission_rate) || 0)
          );
          for (const r of candidateRows) {
            const u = String(r.url || '').trim();
            if (u && !seenImgUrl.has(u)) {
              seenImgUrl.add(u);
              urlsToCheck.push(u);
            }
          }
          if (urlsToCheck.length > 0) {
            const imgJob = await startImageCheckBatch(db, { urls: urlsToCheck }, wsKey);
            commRun.imageCrawlTriggered = true;
            commRun.imageCrawlTotal = Number(imgJob?.total) || urlsToCheck.length;
            logComm(
              `🖼️ Tự động cào ảnh: Đã kích hoạt cào ảnh song song cho ${commRun.imageCrawlTotal.toLocaleString()} SP vừa cào (xem tiến độ trực tiếp ở mục ③ Cào Ảnh bên dưới)!`,
              'ok'
            );
          } else {
            logComm(`🖼️ Tất cả ${commRun.itemIds.length.toLocaleString()} SP vừa cào đã có sẵn ảnh trong kho.`, 'info');
          }
        } catch (imgErr) {
          logComm(`⚠️ Chưa thể tự động cào ảnh: ${imgErr.message}`, 'warn');
        }
      }
      if (commRun.itemIds.length > 0) {
        try {
          const gsCfg = await getGoogleSheetsConfig(db);
          const gsReady =
            gsCfg.autoPushAfterCrawl &&
            (gsCfg.mode === 'antigravity_google'
              ? Boolean(gsCfg.sheetUrl || gsCfg.spreadsheetId)
              : gsCfg.mode === 'service_account'
              ? Boolean(gsCfg.sheetUrl && gsCfg._serviceAccountJson)
              : Boolean(gsCfg.webAppUrl));
          if (gsReady) {
            const gsOut = await pushProductsToGoogleSheets(db, {
              specificItemIds: commRun.itemIds,
              trigger: 'auto_after_crawl',
            });
            if (gsOut.matched > 0) {
              logComm(
                `📊 Google Sheets: Tự động đẩy ${gsOut.matched} SP đạt chuẩn → +${gsOut.inserted} dòng mới (${gsOut.skipped} trùng) vào [${gsOut.tabName}].`,
                'ok'
              );
            }
          }
        } catch (gsErr) {
          logComm(`⚠️ Google Sheets Auto-Push: ${gsErr.message}`, 'warn');
        }
        try {
          const wh = await evaluateProductsForWebhooks(db, 'sg', commRun.itemIds);
          if (wh.queued > 0) {
            logComm(`🔗 Auto-Webhook: Đã xếp hàng bắn ${wh.queued} SP đạt chuẩn.`, 'ok');
            flushWebhookQueue(db).catch(() => {});
          }
        } catch (_) {}
      }
      commRun.status = commRun.stopRequested ? 'stopped' : 'completed';
      commRun.finishedAt = Date.now();
      logComm(
        commRun.onlyWithCommission
          ? `🏁 Hoàn tất! Đã lưu ${commRun.itemIds.length} SP Có HH (🟢 ${commRun.countOk} Có HH · 🚫 Đã tự động bỏ ${commRun.countZero} link 0% HH)${commRun.harvestedBonus ? ` · 📦 Harvest thêm ${commRun.harvestedBonus} SP vào Cache` : ''}.`
          : `🏁 Hoàn tất! Tổng ${commRun.itemIds.length} SP: 🟢 ${commRun.countOk} Có HH · 🔴 ${commRun.countZero} Không HH (Note đỏ)${commRun.harvestedBonus ? ` · 📦 Harvest thêm ${commRun.harvestedBonus} SP vào Cache` : ''}.`,
        'ok'
      );
    } catch (err) {
      commRun.status = 'error';
      commRun.finishedAt = Date.now();
      logComm(`❌ Lỗi: ${err.message}`, 'err');
    }
  })();

  return commRun;
}

export { getScraperResources, saveScraperResources, pingSingleProxy, checkViet69PartnerMe };
