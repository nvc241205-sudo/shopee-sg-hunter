import { getRegionMeta, SNAPSHOT_MIN_INTERVAL_MS } from './constants.js';

export function normalizeRatingCount(raw) {
  if (Array.isArray(raw)) {
    const sum = raw.reduce((acc, v) => acc + (Number(v) || 0), 0);
    if (raw.length >= 6) {
      const first = Number(raw[0]) || 0;
      return first > 0 ? first : Math.max(0, sum - first);
    }
    return sum;
  }
  return Math.max(0, Math.round(Number(String(raw ?? '').replace(/[^\d.-]/g, '')) || 0));
}

export function normalizePrice(rawPrice) {
  const n = Number(rawPrice) || 0;
  if (n <= 0) return 0;
  // Shopee raw API prices are multiplied by 100,000; already-normalized prices are smaller or flagged
  return Math.round(n * 100) / 100;
}

export function buildImageUrl(rawImg, regionMeta) {
  if (!rawImg) return '';
  const s = String(rawImg).trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  return `${regionMeta.imgCdn}/file/${s}`;
}

export function buildProductUrl(shopId, itemId, rawUrl, regionMeta) {
  if (rawUrl && /^https?:\/\//i.test(rawUrl)) return rawUrl;
  if (shopId && itemId) return `https://${regionMeta.domain}/product/${shopId}/${itemId}`;
  return '';
}

function makePercentileFn(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const n = sorted.length;
  if (!n) return () => 0;
  return (x) => {
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sorted[mid] <= x) lo = mid + 1;
      else hi = mid;
    }
    return lo / n;
  };
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function round3(n) {
  return Math.round((Number(n) || 0) * 1000) / 1000;
}

/**
 * Compute per-item time-series velocity & acceleration from snapshot history.
 */
export function computeItemTimeMetrics(item, snapshots, nowMs = Date.now()) {
  const sold30d = Math.max(0, Number(item.sold_30d) || 0);
  const histSold = Math.max(sold30d, Number(item.historical_sold) || 0);
  const ratingCount = Math.max(0, Number(item.rating_count) || 0);

  const momentumRatio = histSold > 0 ? Math.min(1, round3(sold30d / histSold)) : (sold30d > 0 ? 1 : 0);
  const reviewDensity = histSold > 0 ? Math.min(1, round3(ratingCount / histSold)) : 0;

  let velocityDaily = 0;
  let acceleration = 0;

  // Snapshots sorted DESC by captured_at
  if (Array.isArray(snapshots) && snapshots.length >= 2) {
    const latest = snapshots[0];
    // Prefer a baseline at least 6 hours old (up to 7 days), otherwise use the oldest available snapshot
    let baseline = snapshots[snapshots.length - 1];
    for (let i = 1; i < snapshots.length; i++) {
      const ageHours = (latest.captured_at - snapshots[i].captured_at) / 3600000;
      if (ageHours >= 6) {
        baseline = snapshots[i];
        if (ageHours >= 24) break;
      }
    }
    const elapsedDays = (latest.captured_at - baseline.captured_at) / 86400000;
    if (elapsedDays >= 0.0005) {
      const deltaHist = Math.max(0, (Number(latest.historical_sold) || 0) - (Number(baseline.historical_sold) || 0));
      const delta30d = Math.max(0, (Number(latest.sold_30d) || 0) - (Number(baseline.sold_30d) || 0));
      const deltaUnits = Math.max(deltaHist, delta30d);
      velocityDaily = round2(deltaUnits / elapsedDays);
    }

    // Acceleration if we have >= 3 snapshots
    if (snapshots.length >= 3) {
      const mid = snapshots[Math.floor(snapshots.length / 2)];
      const d1 = (latest.captured_at - mid.captured_at) / 86400000;
      const d2 = (mid.captured_at - snapshots[snapshots.length - 1].captured_at) / 86400000;
      if (d1 >= 0.0005 && d2 >= 0.0005) {
        const vRecent = Math.max(0, (latest.historical_sold - mid.historical_sold)) / d1;
        const vOlder = Math.max(0, (mid.historical_sold - snapshots[snapshots.length - 1].historical_sold)) / d2;
        acceleration = round2(vRecent - vOlder);
      }
    }
  } else {
    // Cold-start estimation (1 snapshot): use item creation timestamp if available, else 30d average
    const ctimeSec = Number(item.item_ctime) || 0;
    if (ctimeSec > 1262304000) {
      const ageDays = Math.max(1, (nowMs / 1000 - ctimeSec) / 86400);
      velocityDaily = round2(sold30d / Math.min(30, ageDays));
    } else {
      velocityDaily = round2(sold30d / 30);
    }
  }

  const commMoney = item.commission_money != null ? Number(item.commission_money) || 0 : 0;
  const commissionEv30d = commMoney > 0 ? round2(sold30d * commMoney) : 0;

  return {
    sold_30d: sold30d,
    historical_sold: histSold,
    momentum_ratio: momentumRatio,
    review_density: reviewDensity,
    velocity_daily: velocityDaily,
    acceleration,
    commission_ev_30d: commissionEv30d,
  };
}

/**
 * Recompute calibrated percentile Opportunity & Saturation scores for all products in a region.
 * Groups by category_id when category sample size >= 15, otherwise falls back to region distribution.
 */
export async function recomputeRegionScores(db, region) {
  const rows = await db.all(
    `SELECT item_id, category_id, price, commission_status, commission_money, commission_ev_30d,
            sold_30d, historical_sold, rating_star, rating_count,
            velocity_daily, acceleration, momentum_ratio, review_density
     FROM products WHERE region = ?`,
    [region]
  );
  if (!rows.length) return 0;

  const buildDist = (subset) => ({
    pVel: makePercentileFn(subset.map((r) => Number(r.velocity_daily) || 0)),
    pMom: makePercentileFn(subset.map((r) => Number(r.momentum_ratio) || 0)),
    pEv: makePercentileFn(subset.map((r) => Number(r.commission_ev_30d) || 0)),
    pGmv: makePercentileFn(subset.map((r) => (Number(r.price) || 0) * (Number(r.sold_30d) || 0))),
    pRcountLog: makePercentileFn(subset.map((r) => Math.log1p(Math.max(0, Number(r.rating_count) || 0)))),
    pHistLog: makePercentileFn(subset.map((r) => Math.log1p(Math.max(0, Number(r.historical_sold) || 0)))),
    pRdens: makePercentileFn(subset.map((r) => Number(r.review_density) || 0)),
    pStar: makePercentileFn(subset.map((r) => Number(r.rating_star) || 0)),
  });

  const regionDist = buildDist(rows);
  const byCat = new Map();
  for (const r of rows) {
    const cid = Number(r.category_id) || 0;
    if (!cid) continue;
    if (!byCat.has(cid)) byCat.set(cid, []);
    byCat.get(cid).push(r);
  }
  const catDist = new Map();
  for (const [cid, list] of byCat.entries()) {
    if (list.length >= 15) catDist.set(cid, buildDist(list));
  }

  const updates = rows.map((r) => {
    const dist = catDist.get(Number(r.category_id) || 0) || regionDist;
    const vel = Number(r.velocity_daily) || 0;
    const mom = Number(r.momentum_ratio) || 0;
    const accBoost = (Number(r.acceleration) || 0) > 0 ? 0.05 : 0;
    const velSignal = Math.min(1, 0.65 * dist.pVel(vel) + 0.35 * dist.pMom(mom) + accBoost);

    // Saturation: high review accumulation + old high-volume sales with low recent momentum + dense review ratio
    const rcountLog = Math.log1p(Math.max(0, Number(r.rating_count) || 0));
    const histLog = Math.log1p(Math.max(0, Number(r.historical_sold) || 0));
    const satNorm = Math.min(
      1,
      Math.max(
        0,
        0.45 * dist.pRcountLog(rcountLog) +
          0.30 * dist.pHistLog(histLog) * (1 - 0.6 * mom) +
          0.25 * dist.pRdens(Number(r.review_density) || 0)
      )
    );
    const saturationScore = Math.round(satNorm * 1000) / 10; // 0..100

    let valueSignal = 0;
    if (r.commission_status === 'ok' && (Number(r.commission_money) || 0) > 0) {
      valueSignal = dist.pEv(Number(r.commission_ev_30d) || 0);
    } else if (r.commission_status === 'zero') {
      valueSignal = 0;
    } else {
      // Provisional value signal from 30d GMV before affiliate worker fills exact commission
      valueSignal = 0.75 * dist.pGmv((Number(r.price) || 0) * (Number(r.sold_30d) || 0));
    }

    const oppNorm =
      0.35 * valueSignal +
      0.35 * velSignal +
      0.20 * (1 - satNorm) +
      0.10 * dist.pStar(Number(r.rating_star) || 0);

    const opportunityScore = r.commission_status === 'zero'
      ? Math.round(oppNorm * 400) / 10 // cap 0% commission items low
      : Math.round(oppNorm * 1000) / 10;

    return {
      item_id: r.item_id,
      saturation_score: saturationScore,
      opportunity_score: opportunityScore,
    };
  });

  await db.transaction(async (tx) => {
    for (const u of updates) {
      await tx.run(
        `UPDATE products SET saturation_score = ?, opportunity_score = ? WHERE region = ? AND item_id = ?`,
        [u.saturation_score, u.opportunity_score, region, u.item_id]
      );
    }
  });

  return updates.length;
}

/**
 * Ingest a batch of scraped products, record time-series snapshots, recompute region scores,
 * and return the updated product records + items needing commission lookup.
 */
export async function ingestProductsBatch(db, payload = {}) {
  const meta = getRegionMeta(payload.region || payload.domain);
  const region = meta.region;
  const items = Array.isArray(payload.items) ? payload.items : [];
  if (!items.length) return { region, upserted: 0, snapshotsAdded: 0, needCommission: [], updatedIds: [] };

  const now = Number(payload.capturedAt) || Date.now();
  const forceSnapshot = !!payload.forceSnapshot;
  const campaignId = String(payload.campaignId || '');
  const sourceTarget = String(payload.sourceTarget || '');
  const workerId = String(payload.workerId || '');

  let upserted = 0;
  let snapshotsAdded = 0;
  const updatedIds = [];
  const needCommission = [];

  await db.transaction(async (tx) => {
  for (const raw of items) {
    const itemId = String(raw.item_id || raw.itemid || '').trim();
    if (!itemId) continue;

    const existing = await tx.get(
      `SELECT * FROM products WHERE region = ? AND item_id = ?`,
      [region, itemId]
    );

    const shopId = String(raw.shop_id || raw.shopid || existing?.shop_id || '').trim();
    const shopName = String(raw.shop_name || existing?.shop_name || '').trim();
    const categoryId = Number(raw.category_id || raw.catid || existing?.category_id || 0) || 0;
    const name = String(raw.name || raw.product_name || existing?.name || '').trim();
    const price = normalizePrice(raw.price ?? raw.product_price ?? existing?.price ?? 0);
    const sold30d = Math.max(0, Number(raw.sold_30d ?? raw.product_sold ?? existing?.sold_30d ?? 0) || 0);
    const historicalSold = Math.max(
      sold30d,
      Number(raw.historical_sold ?? raw.product_sold_history ?? existing?.historical_sold ?? 0) || 0
    );
    const ratingStar = round2(raw.rating_star ?? raw.product_rating ?? existing?.rating_star ?? 0);
    const ratingCount = raw.rating_count != null || raw.product_rating_count != null
      ? normalizeRatingCount(raw.rating_count ?? raw.product_rating_count)
      : (Number(existing?.rating_count) || 0);
    const likedCount = Math.max(0, Number(raw.liked_count ?? raw.product_liked_count ?? existing?.liked_count ?? 0) || 0);
    const itemCtime = Number(raw.item_ctime ?? raw.ctime ?? existing?.item_ctime ?? 0) || 0;
    const imageUrl = buildImageUrl(raw.image_url || raw.image, meta) || existing?.image_url || '';
    const url = buildProductUrl(shopId, itemId, raw.url || raw.product_link, meta) || existing?.url || '';

    // Merge commission info (incoming affiliate harvest overrides or preserves cached team commission)
    let commRate = existing?.commission_rate ?? null;
    let sellerCommRate = existing?.seller_commission_rate ?? null;
    let shopeeCommRate = existing?.shopee_commission_rate ?? null;
    let commMoney = existing?.commission_money ?? null;
    let commStatus = existing?.commission_status || 'unknown';
    let commUpdatedAt = Number(existing?.commission_updated_at) || 0;
    let offerLink = String(raw.offer_link || existing?.offer_link || '').trim();
    let aiCaption = String(raw.ai_caption || existing?.ai_caption || '').trim();

    if (raw.seller_commission_rate != null && raw.seller_commission_rate !== '') {
      sellerCommRate = round2(parseFloat(String(raw.seller_commission_rate).replace('%', '')) || 0);
    }
    if (raw.shopee_commission_rate != null && raw.shopee_commission_rate !== '') {
      shopeeCommRate = round2(parseFloat(String(raw.shopee_commission_rate).replace('%', '')) || 0);
    }

    if (raw.commission_rate != null && raw.commission_rate !== '') {
      const pct = parseFloat(String(raw.commission_rate).replace('%', '')) || 0;
      commRate = round2(pct);
      if (pct > 0) {
        commStatus = 'ok';
        commMoney =
          raw.commission_money != null && Number(raw.commission_money) > 0
            ? round2(raw.commission_money)
            : price > 0
            ? round2(price * (pct / 100))
            : null;
      } else {
        commStatus = 'zero';
        commMoney = 0;
      }
      commUpdatedAt = now;
    } else if (commStatus === 'ok' && commRate > 0 && price > 0 && !commMoney) {
      commMoney = round2(price * (commRate / 100));
    }

    // Decide whether to append a new time-series snapshot
    const lastSnap = await tx.get(
      `SELECT * FROM product_snapshots WHERE region = ? AND item_id = ? ORDER BY captured_at DESC LIMIT 1`,
      [region, itemId]
    );
    const metricsChanged =
      !lastSnap ||
      Number(lastSnap.historical_sold) !== historicalSold ||
      Number(lastSnap.sold_30d) !== sold30d ||
      Math.abs((Number(lastSnap.price) || 0) - price) > 0.001;
    const intervalElapsed = !lastSnap || now - Number(lastSnap.captured_at) >= SNAPSHOT_MIN_INTERVAL_MS;

    if (forceSnapshot || !lastSnap || (intervalElapsed && metricsChanged) || (now - Number(lastSnap.captured_at) >= 6 * 3600 * 1000)) {
      await tx.run(
        `INSERT INTO product_snapshots
         (region, item_id, captured_at, price, sold_30d, historical_sold, rating_star, rating_count, liked_count, commission_rate)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [region, itemId, now, price, sold30d, historicalSold, ratingStar, ratingCount, likedCount, commRate]
      );
      snapshotsAdded++;
    }

    const recentSnaps = await tx.all(
      `SELECT captured_at, price, sold_30d, historical_sold, rating_count
       FROM product_snapshots WHERE region = ? AND item_id = ?
       ORDER BY captured_at DESC LIMIT 12`,
      [region, itemId]
    );
    const snapCountRow = recentSnaps.length < 12
      ? { cnt: recentSnaps.length }
      : await tx.get(
          `SELECT COUNT(*) AS cnt FROM product_snapshots WHERE region = ? AND item_id = ?`,
          [region, itemId]
        );
    const snapshotCount = Number(snapCountRow?.cnt) || recentSnaps.length;

    const tm = computeItemTimeMetrics(
      {
        sold_30d: sold30d,
        historical_sold: historicalSold,
        rating_count: ratingCount,
        item_ctime: itemCtime,
        commission_money: commMoney,
      },
      recentSnaps,
      now
    );

    const firstSeenAt = existing ? Number(existing.first_seen_at) : now;

    await tx.run(
      `INSERT INTO products (
        region, item_id, shop_id, shop_name, category_id, name, url, image_url, currency, price,
        commission_rate, seller_commission_rate, shopee_commission_rate, commission_money,
        commission_status, commission_updated_at, offer_link, ai_caption,
        sold_30d, historical_sold, rating_star, rating_count, liked_count, item_ctime,
        velocity_daily, acceleration, momentum_ratio, review_density, commission_ev_30d,
        snapshot_count, source_campaign_id, source_target, last_worker_id, first_seen_at, last_seen_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?
      )
      ON CONFLICT (region, item_id) DO UPDATE SET
        shop_id = CASE WHEN excluded.shop_id <> '' THEN excluded.shop_id ELSE products.shop_id END,
        shop_name = CASE WHEN excluded.shop_name <> '' THEN excluded.shop_name ELSE products.shop_name END,
        category_id = CASE WHEN excluded.category_id > 0 THEN excluded.category_id ELSE products.category_id END,
        name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE products.name END,
        url = CASE WHEN excluded.url <> '' THEN excluded.url ELSE products.url END,
        image_url = CASE WHEN excluded.image_url <> '' THEN excluded.image_url ELSE products.image_url END,
        currency = excluded.currency,
        price = CASE WHEN excluded.price > 0 THEN excluded.price ELSE products.price END,
        commission_rate = excluded.commission_rate,
        seller_commission_rate = COALESCE(excluded.seller_commission_rate, products.seller_commission_rate),
        shopee_commission_rate = COALESCE(excluded.shopee_commission_rate, products.shopee_commission_rate),
        commission_money = excluded.commission_money,
        commission_status = excluded.commission_status,
        commission_updated_at = excluded.commission_updated_at,
        offer_link = CASE WHEN excluded.offer_link <> '' THEN excluded.offer_link ELSE products.offer_link END,
        ai_caption = CASE WHEN excluded.ai_caption <> '' THEN excluded.ai_caption ELSE products.ai_caption END,
        sold_30d = excluded.sold_30d,
        historical_sold = excluded.historical_sold,
        rating_star = CASE WHEN excluded.rating_star > 0 THEN excluded.rating_star ELSE products.rating_star END,
        rating_count = CASE WHEN excluded.rating_count > 0 THEN excluded.rating_count ELSE products.rating_count END,
        liked_count = CASE WHEN excluded.liked_count > 0 THEN excluded.liked_count ELSE products.liked_count END,
        item_ctime = CASE WHEN excluded.item_ctime > 0 THEN excluded.item_ctime ELSE products.item_ctime END,
        velocity_daily = excluded.velocity_daily,
        acceleration = excluded.acceleration,
        momentum_ratio = excluded.momentum_ratio,
        review_density = excluded.review_density,
        commission_ev_30d = excluded.commission_ev_30d,
        snapshot_count = excluded.snapshot_count,
        source_campaign_id = CASE WHEN excluded.source_campaign_id <> '' THEN excluded.source_campaign_id ELSE products.source_campaign_id END,
        source_target = CASE WHEN excluded.source_target <> '' THEN excluded.source_target ELSE products.source_target END,
        last_worker_id = CASE WHEN excluded.last_worker_id <> '' THEN excluded.last_worker_id ELSE products.last_worker_id END,
        last_seen_at = excluded.last_seen_at`,
      [
        region, itemId, shopId, shopName, categoryId, name, url, imageUrl, meta.currency, price,
        commRate, sellerCommRate, shopeeCommRate, commMoney,
        commStatus, commUpdatedAt, offerLink, aiCaption,
        tm.sold_30d, tm.historical_sold, ratingStar, ratingCount, likedCount, itemCtime,
        tm.velocity_daily, tm.acceleration, tm.momentum_ratio, tm.review_density, tm.commission_ev_30d,
        snapshotCount, campaignId, sourceTarget, workerId, firstSeenAt, now
      ]
    );

    upserted++;
    updatedIds.push(itemId);

    if (commStatus === 'unknown' || commStatus === 'miss') {
      if (name) needCommission.push({ item_id: itemId, name, price });
    }
  }
  });

  if (upserted > 0 && !payload.skipScoreRecompute) {
    await recomputeRegionScores(db, region);
  }

  return { region, upserted, snapshotsAdded, needCommission, updatedIds };
}

/**
 * Apply commission lookup + harvested affiliate offers to Shared Team Cache & Products table.
 */
export async function applyCommissionUpdates(db, payload = {}) {
  const meta = getRegionMeta(payload.region || payload.domain);
  const region = meta.region;
  const now = Date.now();
  const workerId = String(payload.workerId || '');

  // results: [{ item_id, status: 'ok'|'zero'|'miss', rate, money, name, price, shop_id, category_id, sold_30d, historical_sold, image_url }]
  const entries = Array.isArray(payload.entries) ? payload.entries : [];
  if (!entries.length) return { region, updated: 0, harvestedNew: 0, updatedIds: [] };

  let updated = 0;
  let harvestedNew = 0;
  const updatedIds = [];

  for (const e of entries) {
    const itemId = String(e.item_id || '').trim();
    if (!itemId) continue;

    const existing = await db.get(
      `SELECT * FROM products WHERE region = ? AND item_id = ?`,
      [region, itemId]
    );

    const pct = e.rate != null && e.rate !== '' ? round2(parseFloat(String(e.rate).replace('%', '')) || 0) : null;
    let status = e.status || (pct != null ? (pct > 0 ? 'ok' : 'zero') : 'miss');
    if (status === 'not_found') status = 'zero';

    if (existing) {
      const price = Number(existing.price) || normalizePrice(e.price || 0);
      let commRate = existing.commission_rate;
      let commMoney = existing.commission_money;

      if (status === 'ok' && pct > 0) {
        commRate = pct;
        commMoney = price > 0 ? round2(price * (pct / 100)) : (e.money != null ? round2(e.money) : null);
      } else if (status === 'zero') {
        commRate = 0;
        commMoney = 0;
      }

      const commEv = (commMoney || 0) > 0 ? round2((Number(existing.sold_30d) || 0) * commMoney) : 0;

      await db.run(
        `UPDATE products SET
          price = CASE WHEN price <= 0 AND ? > 0 THEN ? ELSE price END,
          commission_rate = ?,
          commission_money = ?,
          commission_status = ?,
          commission_updated_at = ?,
          commission_ev_30d = ?,
          last_worker_id = CASE WHEN ? <> '' THEN ? ELSE last_worker_id END
         WHERE region = ? AND item_id = ?`,
        [price, price, commRate, commMoney, status, now, commEv, workerId, workerId, region, itemId]
      );
      updated++;
      updatedIds.push(itemId);
    } else if (e.harvest && status === 'ok' && pct > 0) {
      // Bonus: harvested offer from affiliate search not yet in products table -> store in Team Cache!
      const price = normalizePrice(e.price || 0);
      const commMoney = price > 0 ? round2(price * (pct / 100)) : (e.money != null ? round2(e.money) : null);
      const shopId = String(e.shop_id || '');
      const histSold = Math.max(0, Number(e.historical_sold || e.sold || 0) || 0);
      const sold30d = Math.max(0, Number(e.sold_30d ?? histSold) || 0);
      const url = buildProductUrl(shopId, itemId, e.url, meta);
      const imageUrl = buildImageUrl(e.image_url || e.image, meta);
      const commEv = (commMoney || 0) > 0 ? round2(sold30d * commMoney) : 0;

      await db.run(
        `INSERT INTO products (
          region, item_id, shop_id, category_id, name, url, image_url, currency, price,
          commission_rate, commission_money, commission_status, commission_updated_at,
          sold_30d, historical_sold, velocity_daily, momentum_ratio, commission_ev_30d,
          snapshot_count, source_target, last_worker_id, first_seen_at, last_seen_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ok', ?, ?, ?, ?, ?, ?, 1, 'affiliate_harvest', ?, ?, ?)
        ON CONFLICT (region, item_id) DO NOTHING`,
        [
          region, itemId, shopId, Number(e.category_id) || 0, String(e.name || ''), url, imageUrl, meta.currency, price,
          pct, commMoney, now, sold30d, histSold, round2(sold30d / 30), histSold > 0 ? round3(sold30d / histSold) : 0,
          commEv, workerId, now, now
        ]
      );
      harvestedNew++;
    }
  }

  if (updated > 0 || harvestedNew > 0) {
    await recomputeRegionScores(db, region);
  }

  return { region, updated, harvestedNew, updatedIds };
}
