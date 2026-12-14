import crypto from 'node:crypto';
import {
  SG_META,
  COMMISSION_CACHE_TTL_MS,
  JOB_LEASE_TIMEOUT_MS,
  PAGES_PER_MICRO_JOB,
  COMMISSION_BATCH_SIZE,
} from './constants.js';

/**
 * Parse lines of Shop IDs or Keywords for Shopee Singapore:
 *  - "10208"          -> pages 1..defaultMaxPages
 *  - "10208|1-6"      -> pages 1..6
 *  - "10208|3"        -> pages 3..defaultMaxPages
 *  - "https://shopee.sg/shop/10208" -> extracts "10208"
 */
export function parseTargetsInput(rawInput, mode = 'keyword', defaultMaxPages = 5) {
  const lines = Array.isArray(rawInput)
    ? rawInput
    : String(rawInput || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);

  const maxCap = Math.max(1, Math.min(50, Number(defaultMaxPages) || 5));
  const out = [];

  for (const item of lines) {
    if (typeof item === 'object' && item !== null) {
      const target = String(item.target || '').trim();
      if (!target) continue;
      const startPage = Math.max(1, Number(item.startPage) || 1);
      const endPage = Math.max(startPage, Number(item.endPage) || maxCap);
      out.push({ target, startPage, endPage });
      continue;
    }

    const parts = String(item).split('|');
    let target = parts[0].trim();
    if (!target) continue;

    if (mode === 'shop' || mode === 'watchlist_shop') {
      const mShop = target.match(/\/shop\/(\d+)/i) || target.match(/^(\d+)$/);
      if (mShop) target = mShop[1];
    }

    let startPage = 1;
    let endPage = maxCap;

    if (parts[1]) {
      const spec = parts[1].trim();
      if (spec.includes('-')) {
        const [a, b] = spec.split('-').map((x) => parseInt(x.trim(), 10));
        if (!Number.isNaN(a) && a >= 1) startPage = a;
        if (!Number.isNaN(b) && b >= startPage) endPage = b;
      } else {
        const a = parseInt(spec, 10);
        if (!Number.isNaN(a) && a >= 1) {
          startPage = a;
          endPage = Math.max(a, maxCap);
        }
      }
    }

    out.push({ target, startPage, endPage });
  }

  return out;
}

/**
 * Shard a Singapore campaign into small 2-3 page micro-jobs so multiple GPM SG profiles
 * share the load smoothly without burning any single proxy IP.
 */
export async function spawnJobsForCampaign(db, campaign) {
  const targets = JSON.parse(campaign.targets_json || '[]');
  if (!targets.length) return 0;

  const now = Date.now();
  const mode = campaign.mode;
  const jobType =
    mode === 'affiliate_offer'
      ? 'affiliate_offer'
      : mode === 'shop' || mode === 'watchlist_shop'
      ? 'search_shop'
      : 'search_keyword';

  const jobsToInsert = [];
  for (const t of targets) {
    const start = Math.max(1, Number(t.startPage) || 1);
    const end = Math.max(start, Number(t.endPage) || start);
    for (let p = start; p <= end; p += PAGES_PER_MICRO_JOB) {
      const chunkEnd = Math.min(end, p + PAGES_PER_MICRO_JOB - 1);
      jobsToInsert.push({
        id: 'job_' + crypto.randomUUID(),
        campaign_id: campaign.id,
        region: SG_META.region,
        job_type: jobType,
        payload_json: JSON.stringify({
          target: t.target,
          startPage: p,
          endPage: chunkEnd,
          autoCommission: !!Number(campaign.auto_commission),
          forceSnapshot: mode === 'watchlist_shop' || Number(campaign.repeat_hours) > 0,
        }),
        created_at: now,
      });
    }
  }

  await db.transaction(async (tx) => {
    for (const j of jobsToInsert) {
      await tx.run(
        `INSERT INTO jobs (id, campaign_id, region, job_type, payload_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
        [j.id, j.campaign_id, j.region, j.job_type, j.payload_json, j.created_at]
      );
    }
    const repeatHours = Number(campaign.repeat_hours) || 0;
    const nextRun = repeatHours > 0 ? now + Math.round(repeatHours * 3600 * 1000) : 0;
    await tx.run(
      `UPDATE campaigns SET last_run_at = ?, next_run_at = ?, status = ? WHERE id = ?`,
      [now, nextRun, repeatHours > 0 ? 'active' : 'active', campaign.id]
    );
  });

  return jobsToInsert.length;
}

/**
 * Enqueue commission lookup micro-batches on affiliate.shopee.sg ONLY for products
 * whose commission is missing or older than COMMISSION_CACHE_TTL_MS in the Shared Team Cache.
 */
export async function enqueueCommissionJobsIfNeeded(db, candidates = [], campaignId = '') {
  if (!candidates.length) return 0;
  const now = Date.now();
  const freshCutoff = now - COMMISSION_CACHE_TTL_MS;

  const toLookup = [];
  for (const c of candidates) {
    const itemId = String(c.item_id || '').trim();
    if (!itemId || !c.name) continue;
    const row = await db.get(
      `SELECT commission_status, commission_updated_at FROM products WHERE region = 'sg' AND item_id = ?`,
      [itemId]
    );
    if (row) {
      const isFresh =
        (row.commission_status === 'ok' || row.commission_status === 'zero') &&
        Number(row.commission_updated_at) >= freshCutoff;
      if (isFresh || row.commission_status === 'queued') continue;
    }
    toLookup.push({ item_id: itemId, name: c.name, price: Number(c.price) || 0 });
  }

  if (!toLookup.length) return 0;

  let jobsCreated = 0;
  await db.transaction(async (tx) => {
    for (let i = 0; i < toLookup.length; i += COMMISSION_BATCH_SIZE) {
      const batch = toLookup.slice(i, i + COMMISSION_BATCH_SIZE);
      const jobId = 'job_' + crypto.randomUUID();
      await tx.run(
        `INSERT INTO jobs (id, campaign_id, region, job_type, payload_json, status, created_at)
         VALUES (?, ?, 'sg', 'commission_lookup', ?, 'pending', ?)`,
        [jobId, campaignId, JSON.stringify({ items: batch }), now]
      );
      for (const it of batch) {
        await tx.run(
          `UPDATE products SET commission_status = 'queued'
           WHERE region = 'sg' AND item_id = ? AND commission_status IN ('unknown', 'miss')`,
          [it.item_id]
        );
      }
      jobsCreated++;
    }
  });

  return jobsCreated;
}

/**
 * Lease the oldest compatible pending Singapore job for a GPM/AdsPower worker profile.
 */
export async function leaseNextJob(db, workerId) {
  const now = Date.now();
  const worker = await db.get(`SELECT * FROM workers WHERE id = ?`, [workerId]);
  if (!worker) return null;

  if (worker.status === 'paused_captcha') return null;
  if (Number(worker.cooldown_until) > now) return null;

  const allowedTypes = [];
  if (Number(worker.has_storefront)) {
    allowedTypes.push('search_shop', 'search_keyword');
  }
  if (Number(worker.has_affiliate)) {
    allowedTypes.push('commission_lookup', 'affiliate_offer');
  }
  if (!allowedTypes.length) return null;

  const placeholders = allowedTypes.map(() => '?').join(',');

  return db.transaction(async (tx) => {
    const job = await tx.get(
      `SELECT * FROM jobs
       WHERE region = 'sg' AND status = 'pending' AND job_type IN (${placeholders})
       ORDER BY CASE WHEN job_type = 'commission_lookup' THEN 0 ELSE 1 END, created_at ASC
       LIMIT 1`,
      allowedTypes
    );
    if (!job) return null;

    await tx.run(
      `UPDATE jobs SET status = 'leased', assigned_worker_id = ?, leased_at = ? WHERE id = ?`,
      [workerId, now, job.id]
    );
    await tx.run(
      `UPDATE workers SET status = 'busy', last_heartbeat = ? WHERE id = ?`,
      [now, workerId]
    );

    return {
      id: job.id,
      campaign_id: job.campaign_id,
      region: 'sg',
      domain: SG_META.domain,
      affiliate_domain: SG_META.affiliateDomain,
      job_type: job.job_type,
      payload: JSON.parse(job.payload_json || '{}'),
    };
  });
}

/**
 * Circuit Breaker: when a Singapore GPM profile hits rate-limit or CAPTCHA,
 * isolate that worker and immediately release its job for another SG profile!
 */
export async function handleJobFailureOrBlock(db, jobId, workerId, info = {}) {
  const now = Date.now();
  const reason = String(info.reason || 'error');
  const isCaptcha = reason === 'captcha';
  const isBlocked = isCaptcha || reason === 'blocked' || reason === 'rate_limit';

  await db.transaction(async (tx) => {
    if (workerId && isBlocked) {
      const cooldownMs = isCaptcha ? 0 : (Number(info.cooldownSeconds) || 120) * 1000;
      await tx.run(
        `UPDATE workers SET
           status = ?,
           status_note = ?,
           cooldown_until = ?,
           last_heartbeat = ?
         WHERE id = ?`,
        [
          isCaptcha ? 'paused_captcha' : 'cooldown',
          isCaptcha
            ? '🔐 Dính CAPTCHA trên shopee.sg — chờ giải tay (đã chuyển job sang Profile SG khác)'
            : `⏳ IP nóng / chặn mềm — tự nghỉ ${Math.round(cooldownMs / 1000)}s (đã chuyển job sang Profile SG khác)`,
          isCaptcha ? 0 : now + cooldownMs,
          now,
          workerId,
        ]
      );
    }

    if (!jobId) return;
    const job = await tx.get(`SELECT * FROM jobs WHERE id = ?`, [jobId]);
    if (!job || job.status === 'done') return;

    // Blocked/CAPTCHA due to a specific worker IP should NOT burn job retries prematurely if re-queued to a healthy profile
    const nextRetries = isBlocked ? Number(job.retries) : Number(job.retries) + 1;
    if (nextRetries < Number(job.max_retries || 3)) {
      await tx.run(
        `UPDATE jobs SET
           status = 'pending',
           assigned_worker_id = '',
           leased_at = 0,
           retries = ?,
           error_text = ?
         WHERE id = ?`,
        [nextRetries, String(info.message || reason).slice(0, 200), jobId]
      );
    } else {
      await tx.run(
        `UPDATE jobs SET
           status = 'failed',
           finished_at = ?,
           retries = ?,
           error_text = ?
         WHERE id = ?`,
        [now, nextRetries, String(info.message || reason).slice(0, 200), jobId]
      );
    }
  });
}

/**
 * Periodic maintenance tick:
 *  1) Recover orphaned leased jobs (> 4 min)
 *  2) Unfreeze workers whose cooldown expired
 *  3) Trigger recurring Singapore watchlist campaigns & mark one-shot campaigns completed
 */
export async function runSchedulerMaintenance(db) {
  const now = Date.now();

  // 1) Recover orphaned jobs
  const staleCutoff = now - JOB_LEASE_TIMEOUT_MS;
  await db.run(
    `UPDATE jobs
     SET status = 'pending', assigned_worker_id = '', leased_at = 0, retries = retries + 1,
         error_text = 'Lease timeout — tự thu hồi về hàng đợi'
     WHERE status = 'leased' AND leased_at > 0 AND leased_at < ? AND retries < max_retries`,
    [staleCutoff]
  );
  await db.run(
    `UPDATE jobs
     SET status = 'failed', finished_at = ?, error_text = 'Quá số lần thử lại (timeout)'
     WHERE status = 'leased' AND leased_at > 0 AND leased_at < ? AND retries >= max_retries`,
    [now, staleCutoff]
  );

  // 2) Clear expired worker cooldowns
  await db.run(
    `UPDATE workers
     SET status = 'online', cooldown_until = 0, status_note = 'Đã hết thời gian nghỉ nguội IP'
     WHERE status = 'cooldown' AND cooldown_until > 0 AND cooldown_until <= ?`,
    [now]
  );

  // 3) Check recurring watchlist campaigns
  const dueCampaigns = await db.all(
    `SELECT * FROM campaigns
     WHERE status = 'active' AND repeat_hours > 0 AND next_run_at > 0 AND next_run_at <= ?`,
    [now]
  );
  for (const c of dueCampaigns) {
    const activeJob = await db.get(
      `SELECT id FROM jobs WHERE campaign_id = ? AND status IN ('pending', 'leased') LIMIT 1`,
      [c.id]
    );
    if (!activeJob) {
      await spawnJobsForCampaign(db, c);
    }
  }

  // 4) Mark one-shot campaigns completed when all their jobs finish
  const activeOneShots = await db.all(
    `SELECT id FROM campaigns WHERE status = 'active' AND repeat_hours = 0 AND last_run_at > 0`
  );
  for (const c of activeOneShots) {
    const rem = await db.get(
      `SELECT id FROM jobs WHERE campaign_id = ? AND status IN ('pending', 'leased') LIMIT 1`,
      [c.id]
    );
    if (!rem) {
      await db.run(`UPDATE campaigns SET status = 'completed' WHERE id = ?`, [c.id]);
    }
  }
}
