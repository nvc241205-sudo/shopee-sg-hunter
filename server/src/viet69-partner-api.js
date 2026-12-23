import { SG_META } from './constants.js';

export const DEFAULT_VIET69_BASE_URL = 'https://viet69.phmax.vn';

function cleanCookieLines(rawOrArr) {
  if (Array.isArray(rawOrArr)) {
    return rawOrArr
      .map((s) => String(s || '').trim())
      .filter((s) => s && !s.startsWith('#'));
  }
  return String(rawOrArr || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('#'));
}

function normalizeSgdPrice(rawPrice) {
  const n = Number(rawPrice || 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  // Viet69 Partner API already normalizes prices to currency float (e.g. 25.50),
  // fallback divide if raw Shopee 1e5 micro-units ever appear.
  const val = n >= 100000 ? n / 100000 : n;
  return Math.round(val * 100) / 100;
}

/**
 * Normalize a single product returned by `POST /api/partner/search-products`
 * into our unified SG `products` table schema.
 */
export function normalizePartnerProduct(p) {
  if (!p) return null;
  const itemId = String(p.item_id ?? p.itemid ?? p.itemId ?? '').trim();
  const shopId = String(p.shop_id ?? p.shopid ?? p.shopId ?? '').trim();
  if (!itemId) return null;

  const price = normalizeSgdPrice(p.price ?? p.price_min ?? 0);
  const rawSoldTotal = Math.max(0, Number(p.sold ?? p.historical_sold ?? p.sales ?? 0) || 0);
  const monthlySold = Math.max(0, Number(p.monthly_sold ?? 0) || 0);
  const sold = monthlySold > 0 ? monthlySold : rawSoldTotal;
  const histSold = Math.max(sold, rawSoldTotal);
  const ratingStar = Math.round((Number(p.rating_star ?? p.ratingStar ?? 0) || 0) * 100) / 100;
  const ratingCount = Math.max(0, Number(p.rating_count ?? p.cmt_count ?? 0) || 0);

  const imgRaw =
    p.image_url ||
    p.main_image ||
    p.image ||
    (Array.isArray(p.images) && p.images[0]) ||
    '';
  const imageUrl = imgRaw
    ? /^https?:\/\//i.test(imgRaw)
      ? String(imgRaw)
      : `${SG_META.imgCdn}/file/${imgRaw}`
    : '';

  const productLink =
    p.product_link ||
    p.url ||
    p.link ||
    (shopId ? `https://shopee.sg/product/${shopId}/${itemId}` : `https://shopee.sg`);

  // Commission fields sit on `p.commission` (Partner API) OR `p.affiliate` (Scanner API) OR top-level `p`
  const aff =
    p.commission && typeof p.commission === 'object'
      ? p.commission
      : p.affiliate && typeof p.affiliate === 'object'
      ? p.affiliate
      : null;
  const hasCommInfo =
    aff !== null ||
    p.commission_rate !== undefined ||
    p.seller_commission_rate !== undefined ||
    p.has_commission !== undefined ||
    p.comm_checked === true;

  let commRate = null;
  let sellerRate = null;
  let shopeeRate = null;
  let commMoney = null;
  let commStatus = 'unchecked';
  const offerLink = String(p.offer_link || p.short_link || aff?.offer_link || aff?.short_link || '');

  if (hasCommInfo) {
    const rawTotal =
      aff?.commission_rate ??
      aff?.default_commission_rate ??
      p.commission_rate ??
      p.default_commission_rate ??
      0;
    commRate = Math.round((parseFloat(String(rawTotal).replace('%', '')) || 0) * 100) / 100;
    sellerRate =
      Math.round(
        (parseFloat(String(aff?.seller_commission_rate ?? p.seller_commission_rate ?? 0).replace('%', '')) || 0) *
          100
      ) / 100;
    shopeeRate =
      Math.round(
        (parseFloat(String(aff?.shopee_commission_rate ?? p.shopee_commission_rate ?? 0).replace('%', '')) || 0) *
          100
      ) / 100;

    if (commRate === 0 && (sellerRate > 0 || shopeeRate > 0)) {
      commRate = Math.round((sellerRate + shopeeRate) * 100) / 100;
    }
    if (aff?.has_commission === false) {
      commRate = 0;
    }

    const explicitMoney = Number(aff?.commission_money ?? aff?.commission ?? p.commission_money ?? 0) || 0;
    commMoney =
      explicitMoney > 0
        ? Math.round(explicitMoney * 100) / 100
        : price > 0 && commRate > 0
        ? Math.round(price * (commRate / 100) * 100) / 100
        : 0;
    commStatus = commRate > 0 ? 'ok' : 'zero';
  }

  return {
    item_id: itemId,
    shop_id: shopId,
    shop_name: String(p.shop_name || ''),
    category_id: Number(p.catid || p.category_id || 0) || 0,
    name: String(p.name || p.title || p.productName || ''),
    price,
    sold_30d: sold,
    historical_sold: histSold,
    rating_star: ratingStar,
    rating_count: ratingCount,
    image_url: imageUrl,
    url: String(productLink),
    offer_link: offerLink,
    ...(hasCommInfo
      ? {
          commission_rate: commRate,
          seller_commission_rate: sellerRate,
          shopee_commission_rate: shopeeRate,
          commission_money: commMoney,
          commission_status: commStatus,
        }
      : {}),
  };
}

async function callPartnerEndpoint(baseUrl, pathname, { method = 'GET', apiKey, body = undefined, timeoutMs = 120000 } = {}) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    throw new Error('Chưa nhập Viet69 Partner API Key (v69_ptn_...).');
  }
  const base = String(baseUrl || DEFAULT_VIET69_BASE_URL).replace(/\/+$/, '');
  const url = `${base}${pathname}`;

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const headers = {
      'X-API-Key': cleanKey,
      Accept: 'application/json',
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const resp = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ac.signal,
    });
    const text = await resp.text();
    if (resp.status === 530 || resp.status === 521 || resp.status === 522 || resp.status === 523 || resp.status === 525) {
      const err = new Error(
        `Server đối tác viet69.phmax.vn đang mất kết nối Cloudflare Tunnel (HTTP ${resp.status} — máy chủ bên Viet69 đang tắt/bảo trì, không phải lỗi Cookie hay máy bạn)`
      );
      err.isOriginDown = true;
      err.httpStatus = resp.status;
      throw err;
    }
    if (resp.status === 524 || resp.status === 504 || resp.status === 502 || resp.status === 503) {
      const err = new Error(`Cloudflare HTTP ${resp.status} (Quá giới hạn 100 giây/lượt hoặc máy chủ Viet69 đang quá tải tạm thời)`);
      err.isGatewayTimeout = true;
      err.httpStatus = resp.status;
      throw err;
    }
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (_) {
      throw new Error(`Partner API trả về dữ liệu không phải JSON (HTTP ${resp.status}): ${text.slice(0, 140)}`);
    }
    if (!resp.ok || json?.success === false) {
      throw new Error(json?.error || json?.message || `Partner API lỗi HTTP ${resp.status}`);
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `GET /api/partner/me` — Kiểm tra hạn mức ngày còn lại (không trừ lượt gọi)
 */
export async function checkViet69PartnerMe({ apiKey, baseUrl = DEFAULT_VIET69_BASE_URL }) {
  const t0 = Date.now();
  const data = await callPartnerEndpoint(baseUrl, '/api/partner/me', {
    method: 'GET',
    apiKey,
    timeoutMs: 15000,
  });
  return {
    ok: true,
    latencyMs: Date.now() - t0,
    quota: data.quota || {},
    stats: data.stats || {},
  };
}

/**
 * `POST /api/partner/search-products` — Cào Tìm SP Shopee SG (1..20 từ khoá/lượt, 50..max SP + check % Hoa hồng Xtra & Sàn)
 */
export async function partnerSearchProducts({
  apiKey,
  baseUrl = DEFAULT_VIET69_BASE_URL,
  country = 'sg',
  keywords = [],
  cookies = [],
  commissionCookies = [],
  maxProducts = 150,
  sortBy = 'relevancy',
  checkCommission = true,
  onlyWithCommission = false,
  minCommissionRate = 0,
}) {
  const cookieArr = cleanCookieLines(cookies);
  if (!cookieArr.length) {
    throw new Error(
      'Partner API yêu cầu ít nhất 1 dòng Cookie Shopee SG ("cookie" hoặc "cookie | proxy") ở ô Bể Cookie Shopee SG.'
    );
  }
  const commCookieArr = cleanCookieLines(commissionCookies);
  const kwArr = (Array.isArray(keywords) ? keywords : [keywords])
    .map((k) => String(k || '').trim())
    .filter(Boolean)
    .slice(0, 20);
  if (!kwArr.length) {
    throw new Error('Vui lòng nhập ít nhất 1 từ khoá để tìm sản phẩm.');
  }

  const payload = {
    country: String(country || 'sg').toLowerCase(),
    keywords: kwArr,
    maxProducts: maxProducts === 'max' ? 'max' : Number(maxProducts) || 150,
    sortBy: sortBy || 'relevancy',
    checkCommission: Boolean(checkCommission),
    onlyWithCommission: Boolean(onlyWithCommission),
    cookies: cookieArr,
  };
  if (commCookieArr.length > 0) {
    payload.commissionCookies = commCookieArr;
  }
  if (Number(minCommissionRate) > 0) {
    payload.minCommissionRate = Number(minCommissionRate);
  }

  const data = await callPartnerEndpoint(baseUrl, '/api/partner/search-products', {
    method: 'POST',
    apiKey,
    body: payload,
    timeoutMs: 180000,
  });

  // Support `data.products`, `data.items`, `data.data`, or per-keyword grouped results
  let rawList = [];
  if (Array.isArray(data.products)) rawList = data.products;
  else if (Array.isArray(data.items)) rawList = data.items;
  else if (Array.isArray(data.data)) rawList = data.data;
  else if (Array.isArray(data.results)) {
    for (const entry of data.results) {
      const entryKw = String(entry?.keyword || '').trim();
      if (Array.isArray(entry?.products)) {
        for (const p of entry.products) {
          rawList.push(entryKw && !p?.keyword ? { ...p, keyword: entryKw } : p);
        }
      } else if (entry?.item_id) {
        rawList.push(entry);
      }
    }
  }

  const normalized = [];
  const seen = new Set();
  for (const raw of rawList) {
    const item = normalizePartnerProduct(raw);
    if (item && !seen.has(item.item_id)) {
      if (raw?.keyword) item.keyword = String(raw.keyword).trim();
      seen.add(item.item_id);
      normalized.push(item);
    }
  }

  return {
    ok: true,
    items: normalized,
    rawTotal: Number(data.total ?? data.total_products ?? normalized.length),
    blocked: Boolean(data.blocked),
    meta: data.quota || data.meta || null,
  };
}

/**
 * `POST /api/partner/check-commission` — Check riêng % Hoa hồng Xtra + Sàn theo mảng link / item_id (tối đa 500 SP/lượt)
 */
export async function partnerCheckCommission({
  apiKey,
  baseUrl = DEFAULT_VIET69_BASE_URL,
  country = 'sg',
  links = [],
  items = [],
  cookies = [],
  priceByItemId = null,
}) {
  const cookieArr = cleanCookieLines(cookies);
  if (!cookieArr.length) {
    throw new Error(
      'Partner API yêu cầu ít nhất 1 dòng Cookie Shopee SG / Affiliate SG ("cookie" hoặc "cookie | proxy") để check hoa hồng.'
    );
  }

  const payload = {
    country: String(country || 'sg').toLowerCase(),
    cookies: cookieArr,
  };
  if (Array.isArray(items) && items.length > 0) {
    payload.items = items.slice(0, 500).map((x) => ({
      shop_id: x.shop_id ? String(x.shop_id) : undefined,
      item_id: String(x.item_id),
    }));
  }
  if (Array.isArray(links) && links.length > 0) {
    payload.links = links.slice(0, 500);
  }

  const data = await callPartnerEndpoint(baseUrl, '/api/partner/check-commission', {
    method: 'POST',
    apiKey,
    body: payload,
    timeoutMs: 150000,
  });

  // `data.results` can be a map `{ [item_id]: { commission_rate, seller_commission_rate, shopee_commission_rate, has_commission, name, price, sales } }`
  // OR an array of items/products. Normalize into a Map keyed by String(item_id).
  const resultMap = new Map();
  const rawResults = data.results ?? data.items ?? data.products ?? {};

  const recordHit = (fallbackId, hit) => {
    if (!hit || typeof hit !== 'object') return;
    const itemId = String(hit.item_id ?? hit.itemid ?? fallbackId ?? '').trim();
    if (!itemId) return;
    const shopId = String(hit.shop_id ?? hit.shopid ?? '').trim();
    const totalPct = Math.round((parseFloat(String(hit.commission_rate ?? 0).replace('%', '')) || 0) * 100) / 100;
    const sellerPct = Math.round((parseFloat(String(hit.seller_commission_rate ?? 0).replace('%', '')) || 0) * 100) / 100;
    const shopeePct = Math.round((parseFloat(String(hit.shopee_commission_rate ?? 0).replace('%', '')) || 0) * 100) / 100;
    const finalRate = totalPct > 0 ? totalPct : Math.round((sellerPct + shopeePct) * 100) / 100;
    const hasComm = hit.has_commission != null ? Boolean(hit.has_commission) && finalRate > 0 : finalRate > 0;
    const hitPrice = normalizeSgdPrice(hit.price ?? 0);
    const knownPrice =
      priceByItemId instanceof Map
        ? Number(priceByItemId.get(itemId) || 0)
        : priceByItemId && typeof priceByItemId === 'object'
        ? Number(priceByItemId[itemId] || 0)
        : 0;
    const price = hitPrice > 0 ? hitPrice : knownPrice > 0 ? Math.round(knownPrice * 100) / 100 : 0;
    const sales = Math.max(0, Number(hit.sales ?? hit.sold ?? 0) || 0);
    const explicitMoney = Number(hit.commission_money ?? hit.commission ?? hit.commission_amount ?? 0) || 0;
    const money =
      explicitMoney > 0
        ? Math.round(explicitMoney * 100) / 100
        : price > 0 && finalRate > 0
        ? Math.round(price * (finalRate / 100) * 100) / 100
        : 0;

    resultMap.set(itemId, {
      item_id: itemId,
      shop_id: shopId,
      name: String(hit.name || ''),
      shop_name: String(hit.shop_name || ''),
      price,
      sold_30d: sales,
      historical_sold: sales,
      commission_rate: hasComm ? finalRate : 0,
      seller_commission_rate: sellerPct,
      shopee_commission_rate: shopeePct,
      commission_money: hasComm ? money : 0,
      commission_status: hasComm ? 'ok' : 'zero',
      offer_link: String(hit.offer_link || hit.short_link || ''),
      url: hit.product_link || hit.link || (shopId ? `https://shopee.sg/product/${shopId}/${itemId}` : ''),
      note: String(hit.note || ''),
      checked: hit.checked !== false,
      is_dead_link: Boolean(hit.is_dead_link),
      is_error_link: Boolean(hit.is_error_link),
      is_sold_out: Boolean(hit.is_sold_out),
    });
  };

  if (Array.isArray(rawResults)) {
    for (const r of rawResults) recordHit(r?.item_id, r);
  } else if (rawResults && typeof rawResults === 'object') {
    for (const [k, v] of Object.entries(rawResults)) {
      // Key might be "item_id" or "shop_id/item_id"
      const cleanId = k.includes('/') ? k.split('/').pop() : k;
      recordHit(cleanId, v);
    }
  }

  let deadLinkCount = 0;
  let errorLinkCount = 0;
  let withCommissionCount = 0;
  for (const v of resultMap.values()) {
    if (v.is_dead_link) deadLinkCount++;
    if (v.is_error_link) errorLinkCount++;
    if (v.commission_rate > 0) withCommissionCount++;
  }
  const rawSummary = data.summary && typeof data.summary === 'object' ? data.summary : {};
  const checkedCount =
    rawSummary.checked !== undefined && rawSummary.checked !== null
      ? Number(rawSummary.checked) || 0
      : resultMap.size;

  return {
    ok: true,
    blocked: Boolean(data.blocked),
    message: data.message || '',
    summary: {
      requestedItems: Number(rawSummary.requested_items ?? (items.length || links.length)) || 0,
      checkedCount,
      withCommissionCount,
      deadLinkCount,
      errorLinkCount,
      source: String(rawSummary.source || ''),
    },
    resultMap,
  };
}
