import crypto from 'node:crypto';
import { getRegionMeta } from './constants.js';

export function buildWebhookPayload(product, rule) {
  const meta = getRegionMeta(product.region);
  return {
    event: 'product.qualified',
    triggered_rule: rule ? rule.name : 'Manual_Test',
    rule_id: rule ? rule.id : 'test',
    timestamp: new Date().toISOString(),
    market: {
      region: meta.region,
      domain: meta.domain,
      currency: product.currency || meta.currency,
    },
    product: {
      item_id: product.item_id,
      shop_id: product.shop_id,
      shop_name: product.shop_name,
      category_id: Number(product.category_id) || 0,
      name: product.name,
      url: product.url,
      offer_link: product.offer_link || product.url || '',
      image_url: product.image_url,
      price: Number(product.price) || 0,
      commission_rate_pct: product.commission_rate != null ? Number(product.commission_rate) : null,
      seller_commission_rate_pct: product.seller_commission_rate != null ? Number(product.seller_commission_rate) : null,
      shopee_commission_rate_pct: product.shopee_commission_rate != null ? Number(product.shopee_commission_rate) : null,
      commission_money: product.commission_money != null ? Number(product.commission_money) : null,
    },
    metrics: {
      sold_30d: Number(product.sold_30d) || 0,
      historical_sold: Number(product.historical_sold) || 0,
      velocity_daily: Number(product.velocity_daily) || 0,
      acceleration: Number(product.acceleration) || 0,
      momentum_ratio: Number(product.momentum_ratio) || 0,
      review_density: Number(product.review_density) || 0,
      rating_star: Number(product.rating_star) || 0,
      rating_count: Number(product.rating_count) || 0,
      liked_count: Number(product.liked_count) || 0,
    },
    scores: {
      opportunity_score: Number(product.opportunity_score) || 0,
      saturation_score: Number(product.saturation_score) || 0,
      commission_ev_30d: Number(product.commission_ev_30d) || 0,
      snapshot_count: Number(product.snapshot_count) || 1,
    },
    source: {
      campaign_id: product.source_campaign_id || '',
      keyword_or_shop: product.source_target || '',
      worker_profile: product.last_worker_id || '',
    },
  };
}

export function productMatchesRule(product, rule) {
  if (!rule || !Number(rule.enabled)) return false;
  if (rule.region && rule.region !== 'all' && rule.region !== product.region) return false;

  if (Number(rule.require_commission_ok)) {
    if (product.commission_status !== 'ok' || !(Number(product.commission_rate) > 0)) return false;
  }
  if (Number(rule.min_commission_money) > 0 && (Number(product.commission_money) || 0) < Number(rule.min_commission_money)) {
    return false;
  }
  if (Number(rule.min_commission_rate) > 0 && (Number(product.commission_rate) || 0) < Number(rule.min_commission_rate)) {
    return false;
  }
  if (Number(rule.min_sold_30d) > 0 && (Number(product.sold_30d) || 0) < Number(rule.min_sold_30d)) {
    return false;
  }
  if (Number(rule.min_velocity_daily) > 0 && (Number(product.velocity_daily) || 0) < Number(rule.min_velocity_daily)) {
    return false;
  }
  if (Number(rule.min_opportunity_score) > 0 && (Number(product.opportunity_score) || 0) < Number(rule.min_opportunity_score)) {
    return false;
  }
  if (Number(rule.max_saturation_score) < 100 && (Number(product.saturation_score) || 0) > Number(rule.max_saturation_score)) {
    return false;
  }
  if (Number(rule.min_rating_star) > 0 && (Number(product.rating_star) || 0) < Number(rule.min_rating_star)) {
    return false;
  }
  if (Number(rule.max_rating_count) > 0 && (Number(product.rating_count) || 0) > Number(rule.max_rating_count)) {
    return false;
  }
  return true;
}

/**
 * Evaluate updated products against active webhook rules and enqueue non-duplicate deliveries.
 */
export async function evaluateProductsForWebhooks(db, region, itemIds = []) {
  if (!itemIds.length) return { matched: 0, queued: 0 };

  const rules = await db.all(
    `SELECT * FROM webhook_rules WHERE enabled = 1 AND (region = 'all' OR region = ?)`,
    [region]
  );
  if (!rules.length) return { matched: 0, queued: 0 };

  const now = Date.now();
  let matched = 0;
  let queued = 0;

  // Fetch & enqueue inside a single fast transaction
  await db.transaction(async (tx) => {
    for (let i = 0; i < itemIds.length; i += 200) {
      const slice = itemIds.slice(i, i + 200);
      const placeholders = slice.map(() => '?').join(',');
      const products = await tx.all(
        `SELECT * FROM products WHERE region = ? AND item_id IN (${placeholders})`,
        [region, ...slice]
      );

      for (const prod of products) {
        for (const rule of rules) {
          if (!productMatchesRule(prod, rule)) continue;
          matched++;

          const dedupWindowMs = Math.max(0, Number(rule.dedup_hours ?? 168)) * 3600 * 1000;
          if (dedupWindowMs > 0) {
            const cutoff = now - dedupWindowMs;
            const dup = await tx.get(
              `SELECT id FROM webhook_deliveries
               WHERE rule_id = ? AND region = ? AND item_id = ?
                 AND status IN ('pending', 'sent') AND created_at >= ?
               LIMIT 1`,
              [rule.id, region, prod.item_id, cutoff]
            );
            if (dup) continue;
          }

          const payload = buildWebhookPayload(prod, rule);
          const deliveryId = 'whd_' + crypto.randomUUID();
          await tx.run(
            `INSERT INTO webhook_deliveries
             (id, rule_id, region, item_id, payload_json, status, attempts, next_retry_at, created_at)
             VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
            [deliveryId, rule.id, region, prod.item_id, JSON.stringify(payload), now, now]
          );
          queued++;
        }
      }
    }
  });

  return { matched, queued };
}

let flushing = false;

/**
 * Flush pending webhook deliveries with concurrency control and exponential backoff retry.
 */
export async function flushWebhookQueue(db, maxBatch = 25) {
  if (flushing) return { sent: 0, retried: 0, failed: 0 };
  flushing = true;
  let sent = 0;
  let retried = 0;
  let failed = 0;

  try {
    const now = Date.now();
    const pending = await db.all(
      `SELECT d.*, r.webhook_url, r.secret_header
       FROM webhook_deliveries d
       JOIN webhook_rules r ON r.id = d.rule_id
       WHERE d.status = 'pending' AND d.next_retry_at <= ?
       ORDER BY d.created_at ASC
       LIMIT ?`,
      [now, maxBatch]
    );
    if (!pending.length) return { sent: 0, retried: 0, failed: 0 };

    const concurrency = Math.max(1, Number(process.env.WEBHOOK_CONCURRENCY || 12));
    let cursor = 0;

    async function worker() {
      while (cursor < pending.length) {
        const job = pending[cursor++];
        const attempts = (Number(job.attempts) || 0) + 1;
        const headers = {
          'Content-Type': 'application/json',
          'X-Shopee-Intel-Event': 'product.qualified',
          'X-Shopee-Intel-Delivery': job.id,
        };
        if (job.secret_header) headers['X-Webhook-Secret'] = job.secret_header;

        let ok = false;
        let httpStatus = 0;
        let snippet = '';

        try {
          const ac = new AbortController();
          const timer = setTimeout(() => ac.abort(), 12000);
          let resp;
          try {
            resp = await fetch(job.webhook_url, {
              method: 'POST',
              headers,
              body: job.payload_json,
              signal: ac.signal,
            });
          } finally {
            clearTimeout(timer);
          }
          httpStatus = resp.status;
          const text = await resp.text().catch(() => '');
          snippet = text.slice(0, 220);
          ok = resp.ok;
        } catch (err) {
          snippet = (err && err.message ? err.message : String(err)).slice(0, 220);
        }

        const doneTs = Date.now();
        if (ok) {
          await db.run(
            `UPDATE webhook_deliveries
             SET status = 'sent', http_status = ?, attempts = ?, response_snippet = ?, sent_at = ?
             WHERE id = ?`,
            [httpStatus, attempts, snippet, doneTs, job.id]
          );
          sent++;
        } else if (attempts >= 5) {
          await db.run(
            `UPDATE webhook_deliveries
             SET status = 'failed', http_status = ?, attempts = ?, response_snippet = ?
             WHERE id = ?`,
            [httpStatus, attempts, snippet, job.id]
          );
          failed++;
        } else {
          const backoffMs = Math.min(30 * 60 * 1000, 15000 * Math.pow(2, attempts - 1));
          await db.run(
            `UPDATE webhook_deliveries
             SET http_status = ?, attempts = ?, next_retry_at = ?, response_snippet = ?
             WHERE id = ?`,
            [httpStatus, attempts, doneTs + backoffMs, snippet, job.id]
          );
          retried++;
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, worker));
    return { sent, retried, failed };
  } finally {
    flushing = false;
  }
}

export async function drainWebhookQueue(db, maxRounds = 30) {
  let totalSent = 0;
  for (let i = 0; i < maxRounds; i++) {
    const r = await flushWebhookQueue(db, 150);
    totalSent += r.sent;
    if (r.sent === 0 && r.retried === 0 && r.failed === 0) break;
  }
  return totalSent;
}

export async function sendTestWebhook(webhookUrl, secretHeader = '', region = 'sg') {
  const sampleProduct = {
    region,
    item_id: '99988877766',
    shop_id: '12345678',
    shop_name: 'Demo Official Store',
    category_id: 100636,
    name: '[TEST] Foldable Multi-Layer Storage Box',
    url: `https://${getRegionMeta(region).domain}/product/12345678/99988877766`,
    image_url: '',
    currency: getRegionMeta(region).currency,
    price: 19.9,
    commission_rate: 14.5,
    commission_money: 2.89,
    sold_30d: 540,
    historical_sold: 610,
    velocity_daily: 32.4,
    acceleration: 8.2,
    momentum_ratio: 0.885,
    review_density: 0.19,
    rating_star: 4.92,
    rating_count: 116,
    liked_count: 245,
    opportunity_score: 91.6,
    saturation_score: 16.4,
    commission_ev_30d: 1560.6,
    snapshot_count: 3,
    source_campaign_id: 'test_campaign',
    source_target: 'storage box',
    last_worker_id: 'GPM-TEST-01',
  };
  const payload = buildWebhookPayload(sampleProduct, { id: 'test_rule', name: 'Webhook_Connection_Test' });
  const headers = {
    'Content-Type': 'application/json',
    'X-Shopee-Intel-Event': 'webhook.test',
  };
  if (secretHeader) headers['X-Webhook-Secret'] = secretHeader;

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 10000);
  try {
    const resp = await fetch(webhookUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: ac.signal,
    });
    const body = (await resp.text().catch(() => '')).slice(0, 300);
    return { ok: resp.ok, status: resp.status, body, payload };
  } finally {
    clearTimeout(timer);
  }
}
