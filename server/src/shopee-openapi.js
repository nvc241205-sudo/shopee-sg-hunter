import crypto from 'node:crypto';

export const DEFAULT_SG_OPENAPI_ENDPOINT = 'https://open-api.affiliate.shopee.sg/graphql';

/**
 * Compute Official Shopee Affiliate Open API SHA-256 Authorization Header:
 * Signature = SHA256(AppId + Timestamp + Payload + Secret)
 */
export function buildOpenApiAuthHeader(appId, secret, payloadString, timestampSec = Math.floor(Date.now() / 1000)) {
  const cleanAppId = String(appId || '').trim();
  const cleanSecret = String(secret || '').trim();
  const rawToSign = `${cleanAppId}${timestampSec}${payloadString}${cleanSecret}`;
  const signature = crypto.createHash('sha256').update(rawToSign, 'utf8').digest('hex');
  return `SHA256 Credential=${cleanAppId}, Timestamp=${timestampSec}, Signature=${signature}`;
}

export async function callShopeeOpenApi({ appId, secret, query, variables = undefined, endpoint = DEFAULT_SG_OPENAPI_ENDPOINT, timeoutMs = 15000 }) {
  if (!appId || !secret) {
    throw new Error('Chưa cấu hình App ID và Secret của Shopee Affiliate Open API.');
  }
  const bodyObj = variables ? { query, variables } : { query };
  const payloadStr = JSON.stringify(bodyObj);
  const ts = Math.floor(Date.now() / 1000);
  const authHeader = buildOpenApiAuthHeader(appId, secret, payloadStr, ts);

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const resp = await fetch(endpoint || DEFAULT_SG_OPENAPI_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: authHeader,
      },
      body: payloadStr,
      signal: ac.signal,
    });
    const json = await resp.json().catch(() => null);
    if (!resp.ok) {
      throw new Error(`Open API HTTP ${resp.status}: ${json ? JSON.stringify(json).slice(0, 180) : 'Unknown error'}`);
    }
    if (json && Array.isArray(json.errors) && json.errors.length) {
      const msg = json.errors.map((e) => e.message).join('; ');
      throw new Error(`Shopee Open API lỗi: ${msg}`);
    }
    return (json && json.data) || {};
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Self-calibrating rate converter: Shopee Open API returns decimal strings like "0.125" (= 12.5%),
 * while internal endpoints sometimes return "12.5". Cross-checks with commission/price when available.
 */
function parseOpenApiRatePct(rawRate, price = 0, commissionMoney = 0) {
  if (rawRate == null || rawRate === '') return 0;
  const v = parseFloat(String(rawRate).replace('%', ''));
  if (!Number.isFinite(v) || v <= 0) return 0;

  if (price > 0 && commissionMoney > 0) {
    const impliedPct = (commissionMoney / price) * 100;
    const asDecimalPct = v * 100;
    if (Math.abs(asDecimalPct - impliedPct) < Math.abs(v - impliedPct)) {
      return Math.round(asDecimalPct * 100) / 100;
    }
  }

  // Standard Shopee Open API GraphQL returns ratio <= 1.0 (e.g. "0.14" -> 14%)
  const pct = v <= 1.0 ? v * 100 : v;
  return Math.round(pct * 100) / 100;
}

export function normalizeOpenApiNode(node) {
  if (!node || !node.itemId) return null;
  const itemId = String(node.itemId);
  const shopId = String(node.shopId || '');
  const price = Number(node.priceMin ?? node.price ?? node.priceMax ?? 0) || 0;
  const rawCommMoney = Number(node.commission ?? 0) || 0;
  const totalRate = parseOpenApiRatePct(node.commissionRate, price, rawCommMoney);
  const sellerRate = parseOpenApiRatePct(node.sellerCommissionRate);
  const shopeeRate = parseOpenApiRatePct(node.shopeeCommissionRate);
  const commMoney =
    rawCommMoney > 0
      ? Math.round(rawCommMoney * 100) / 100
      : price > 0 && totalRate > 0
      ? Math.round(price * (totalRate / 100) * 100) / 100
      : 0;

  const sales = Math.max(0, Number(node.sales ?? node.soldCount ?? 0) || 0);
  const ratingStar = Math.round((Number(node.ratingStar) || 0) * 100) / 100;

  return {
    item_id: itemId,
    shop_id: shopId,
    shop_name: String(node.shopName || ''),
    name: String(node.productName || ''),
    price: Math.round(price * 100) / 100,
    commission_rate: totalRate,
    seller_commission_rate: sellerRate,
    shopee_commission_rate: shopeeRate,
    commission_money: commMoney,
    commission_status: totalRate > 0 ? 'ok' : 'zero',
    sold_30d: sales,
    historical_sold: sales,
    rating_star: ratingStar,
    image_url: String(node.imageUrl || ''),
    url: String(node.productLink || (shopId ? `https://shopee.sg/product/${shopId}/${itemId}` : '')),
    offer_link: String(node.offerLink || ''),
  };
}

/**
 * Query productOfferV2 on Shopee Affiliate Open API (`open-api.affiliate.shopee.sg/graphql`).
 */
export async function queryProductOfferV2({
  appId,
  secret,
  endpoint,
  keyword = '',
  shopId = null,
  itemId = null,
  sortType = 2,
  page = 1,
  limit = 50,
  isAMSOffer = undefined,
}) {
  const args = [];
  if (keyword) args.push(`keyword: ${JSON.stringify(String(keyword))}`);
  if (shopId && /^\d+$/.test(String(shopId))) args.push(`shopId: ${String(shopId)}`);
  if (itemId && /^\d+$/.test(String(itemId))) args.push(`itemId: ${String(itemId)}`);
  if (sortType) args.push(`sortType: ${Number(sortType) || 2}`);
  args.push(`page: ${Math.max(1, Number(page) || 1)}`);
  args.push(`limit: ${Math.min(50, Math.max(1, Number(limit) || 50))}`);
  if (typeof isAMSOffer === 'boolean') args.push(`isAMSOffer: ${isAMSOffer}`);

  const fullFields = `itemId productName shopId shopName priceMin priceMax sales ratingStar imageUrl productLink offerLink commissionRate sellerCommissionRate shopeeCommissionRate commission`;
  const minimalFields = `itemId productName priceMin sales ratingStar imageUrl productLink offerLink commissionRate commission`;

  const buildQuery = (fields) =>
    `query { productOfferV2(${args.join(', ')}) { nodes { ${fields} } pageInfo { page limit hasNextPage } } }`;

  let data;
  try {
    data = await callShopeeOpenApi({ appId, secret, endpoint, query: buildQuery(fullFields) });
  } catch (err) {
    // Fallback to minimal fields if regional GraphQL schema omits shopName or sellerCommissionRate
    if (/Cannot query field/i.test(err.message)) {
      data = await callShopeeOpenApi({ appId, secret, endpoint, query: buildQuery(minimalFields) });
    } else {
      throw err;
    }
  }

  const res = (data && data.productOfferV2) || {};
  const nodes = Array.isArray(res.nodes) ? res.nodes : [];
  const items = nodes.map(normalizeOpenApiNode).filter(Boolean);
  const hasNextPage = Boolean(res.pageInfo && res.pageInfo.hasNextPage);

  return { items, hasNextPage, pageInfo: res.pageInfo || {} };
}

export async function verifyOpenApiCredentials({ appId, secret, endpoint }) {
  const t0 = Date.now();
  const res = await queryProductOfferV2({
    appId,
    secret,
    endpoint,
    sortType: 2,
    page: 1,
    limit: 1,
  });
  return {
    ok: true,
    latencyMs: Date.now() - t0,
    sampleItem: res.items[0] || null,
  };
}

export async function generateAffiliateShortLink({ appId, secret, endpoint, originUrl, subIds = [] }) {
  const cleanSubs = (Array.isArray(subIds) ? subIds : [])
    .map((s) => String(s || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32))
    .filter(Boolean)
    .slice(0, 5);

  const query = `mutation { generateShortLink(input: { originUrl: ${JSON.stringify(originUrl)}, subIds: ${JSON.stringify(cleanSubs)} }) { shortLink } }`;
  const data = await callShopeeOpenApi({ appId, secret, endpoint, query });
  return (data && data.generateShortLink && data.generateShortLink.shortLink) || '';
}
