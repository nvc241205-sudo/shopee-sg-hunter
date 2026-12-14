import crypto from 'node:crypto';
import { WORKER_OFFLINE_MS } from './constants.js';
import { ingestProductsBatch } from './scoring.js';
import { enqueueCommissionJobsIfNeeded } from './scheduler.js';
import { evaluateProductsForWebhooks, flushWebhookQueue } from './webhook.js';

// Real-time interactive command bridge between Meta Muse (MCP) and Chrome Extension Workers
// commandQueue: Map<workerId, Array<CommandObject>>
const workerCommandQueues = new Map();
// waitingPollers: Map<workerId, Set<(cmd) => void>>
const waitingWorkerPollers = new Map();
// pendingResults: Map<cmdId, { resolve, reject, timer, workerId }>
const pendingCommandResults = new Map();

function pushUniqueJsonList(rawJson, newVal) {
  let arr = [];
  try { arr = JSON.parse(rawJson || '[]'); } catch (_) { arr = []; }
  if (newVal && !arr.includes(newVal)) arr.push(newVal);
  return JSON.stringify(arr);
}

export async function appendMuseTaskLog(db, taskId, message) {
  const row = await db.get(`SELECT activity_log_json FROM muse_tasks WHERE id = ?`, [taskId]);
  if (!row) return;
  let logs = [];
  try { logs = JSON.parse(row.activity_log_json || '[]'); } catch (_) { logs = []; }
  logs.push({ ts: Date.now(), text: String(message) });
  if (logs.length > 120) logs = logs.slice(logs.length - 120);
  await db.run(`UPDATE muse_tasks SET activity_log_json = ? WHERE id = ?`, [JSON.stringify(logs), taskId]);
}

export async function refreshMuseTaskLinkCount(db, taskId) {
  const row = await db.get(
    `SELECT COUNT(*) AS cnt FROM muse_task_links WHERE task_id = ? AND ai_kept = 1`,
    [taskId]
  );
  const count = Number(row?.cnt) || 0;
  await db.run(`UPDATE muse_tasks SET links_collected_count = ? WHERE id = ?`, [count, taskId]);
  return count;
}

/**
 * Pick the best online GPM Singapore worker profile for an interactive Muse command.
 */
export async function pickOnlineSgWorker(db, preferredWorkerId = '', needAffiliate = false) {
  const now = Date.now();
  const rows = await db.all(`SELECT * FROM workers WHERE region = 'sg' ORDER BY last_heartbeat DESC`);
  const online = rows.filter(
    (w) =>
      now - Number(w.last_heartbeat) <= WORKER_OFFLINE_MS &&
      w.status !== 'paused_captcha' &&
      Number(w.cooldown_until) <= now &&
      (needAffiliate ? Number(w.has_affiliate) === 1 : Number(w.has_storefront) === 1)
  );
  if (!online.length) return null;
  if (preferredWorkerId) {
    const exact = online.find((w) => w.id === preferredWorkerId || w.name === preferredWorkerId);
    if (exact) return exact;
  }
  return online[0];
}

/**
 * Dispatch a real-time browser action to the Chrome Extension on a GPM SG profile
 * and await the captured product links & page observations!
 */
export function sendInteractiveCommandToWorker(workerId, action, payload = {}, timeoutMs = 45000) {
  const cmd = {
    id: 'mcmd_' + crypto.randomUUID(),
    worker_id: workerId,
    action,
    payload,
    created_at: Date.now(),
  };

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingCommandResults.delete(cmd.id);
      // Remove from queue if never picked up
      const q = workerCommandQueues.get(workerId) || [];
      const idx = q.findIndex((x) => x.id === cmd.id);
      if (idx >= 0) q.splice(idx, 1);
      reject(
        new Error(
          `Profile "${workerId}" không phản hồi sau ${Math.round(timeoutMs / 1000)}s (kiểm tra trình duyệt GPM đang mở Extension và không dính CAPTCHA).`
        )
      );
    }, timeoutMs);

    pendingCommandResults.set(cmd.id, { resolve, reject, timer, workerId });

    // Deliver immediately if worker has an open long-poll connection
    const pollers = waitingWorkerPollers.get(workerId);
    if (pollers && pollers.size > 0) {
      const firstPoller = pollers.values().next().value;
      pollers.delete(firstPoller);
      firstPoller(cmd);
    } else {
      if (!workerCommandQueues.has(workerId)) workerCommandQueues.set(workerId, []);
      workerCommandQueues.get(workerId).push(cmd);
    }
  });
}

/**
 * Long-poll endpoint handler for Extension Worker: returns immediately if a Muse command is queued,
 * or waits up to waitMs for Muse AI to issue a command.
 */
export function waitForMuseWorkerCommand(workerId, waitMs = 15000, abortSignal = null) {
  const q = workerCommandQueues.get(workerId);
  if (q && q.length > 0) {
    return Promise.resolve(q.shift());
  }
  if (waitMs <= 0) return Promise.resolve(null);

  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      const set = waitingWorkerPollers.get(workerId);
      if (set) set.delete(poller);
    };
    const poller = (cmd) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve(cmd);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(null);
    }, waitMs);

    if (abortSignal) {
      abortSignal.addEventListener(
        'abort',
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          cleanup();
          resolve(null);
        },
        { once: true }
      );
    }

    if (!waitingWorkerPollers.has(workerId)) waitingWorkerPollers.set(workerId, new Set());
    waitingWorkerPollers.get(workerId).add(poller);
  });
}

/**
 * Extension posts back the result of a Muse interactive command.
 */
export function resolveMuseWorkerCommand(cmdId, resultPayload) {
  const pending = pendingCommandResults.get(cmdId);
  if (!pending) return false;
  clearTimeout(pending.timer);
  pendingCommandResults.delete(cmdId);
  if (resultPayload && resultPayload.error) {
    pending.reject(new Error(resultPayload.error));
  } else {
    pending.resolve(resultPayload || {});
  }
  return true;
}

/**
 * Record scraped items into global products DB + associate qualifying product links with a Muse Task!
 */
export async function recordItemsForMuseTask(db, task, items = [], discoveredVia = '', workerId = '') {
  if (!Array.isArray(items) || !items.length) {
    return { totalCaptured: 0, newForTask: 0, taskTotalLinks: Number(task.links_collected_count) || 0, topShops: [], sampleItems: [] };
  }

  // 1) Ingest all items into Central Singapore Products + Time-Series DB
  const ingestRes = await ingestProductsBatch(db, {
    region: 'sg',
    campaignId: task.id,
    sourceTarget: discoveredVia || task.title,
    workerId,
    forceSnapshot: false,
    items,
  });

  if (ingestRes.needCommission.length) {
    await enqueueCommissionJobsIfNeeded(db, ingestRes.needCommission, task.id).catch(() => {});
  }

  // 2) Filter against task's hard numeric constraints (price SGD, min_sold_30d, min_rating_star, require_commission)
  const now = Date.now();
  let newForTask = 0;
  const shopCounter = new Map();

  for (const raw of items) {
    const itemId = String(raw.item_id || raw.itemid || '').trim();
    const shopId = String(raw.shop_id || raw.shopid || '').trim();
    if (!itemId) continue;

    const prod = await db.get(`SELECT * FROM products WHERE region = 'sg' AND item_id = ?`, [itemId]);
    const price = Number(prod?.price ?? raw.price ?? 0);
    const sold30d = Number(prod?.sold_30d ?? raw.sold_30d ?? 0);
    const ratingStar = Number(prod?.rating_star ?? raw.rating_star ?? 0);

    // Check task basic numeric guards before counting toward qualifying links & top discovered shops
    if (Number(task.min_price_sgd) > 0 && price > 0 && price < Number(task.min_price_sgd)) continue;
    if (Number(task.max_price_sgd) > 0 && price > Number(task.max_price_sgd)) continue;
    if (Number(task.min_sold_30d) > 0 && sold30d < Number(task.min_sold_30d)) continue;
    if (Number(task.min_rating_star) > 0 && ratingStar > 0 && ratingStar < Number(task.min_rating_star)) continue;
    if (Number(task.require_commission) === 1 && prod && prod.commission_status === 'zero') continue;

    if (shopId) {
      const prev = shopCounter.get(shopId) || { shop_id: shopId, shop_name: raw.shop_name || '', count: 0, total_sold_30d: 0 };
      prev.count++;
      prev.total_sold_30d += sold30d;
      if (raw.shop_name && !prev.shop_name) prev.shop_name = raw.shop_name;
      shopCounter.set(shopId, prev);
    }

    const url = prod?.url || raw.url || (shopId ? `https://shopee.sg/product/${shopId}/${itemId}` : '');
    if (!url) continue;

    const existsLink = await db.get(
      `SELECT item_id FROM muse_task_links WHERE task_id = ? AND item_id = ?`,
      [task.id, itemId]
    );
    if (!existsLink) {
      await db.run(
        `INSERT INTO muse_task_links (task_id, item_id, url, discovered_via, ai_kept, captured_at)
         VALUES (?, ?, ?, ?, 1, ?)`,
        [task.id, itemId, url, discoveredVia, now]
      );
      newForTask++;
    }
  }

  const taskTotalLinks = await refreshMuseTaskLinkCount(db, task.id);

  if (Number(task.auto_webhook)) {
    const wh = await evaluateProductsForWebhooks(db, 'sg', ingestRes.updatedIds);
    if (wh.queued > 0) flushWebhookQueue(db).catch(() => {});
  }

  const topShops = [...shopCounter.values()]
    .sort((a, b) => b.total_sold_30d - a.total_sold_30d)
    .slice(0, 8);

  // Pull enriched scored items for Muse AI reasoning feedback
  const sampleIds = items.map((x) => String(x.item_id || '')).filter(Boolean).slice(0, 15);
  let sampleItems = [];
  if (sampleIds.length) {
    const ph = sampleIds.map(() => '?').join(',');
    sampleItems = await db.all(
      `SELECT item_id, shop_id, shop_name, name, url, price, commission_rate, commission_money,
              sold_30d, historical_sold, velocity_daily, opportunity_score, saturation_score, rating_star
       FROM products WHERE region = 'sg' AND item_id IN (${ph})
       ORDER BY opportunity_score DESC`,
      sampleIds
    );
  }

  return {
    totalCaptured: items.length,
    newForTask,
    taskTotalLinks,
    topShops,
    sampleItems,
  };
}

export async function markMuseKeywordExplored(db, taskId, keyword) {
  const row = await db.get(`SELECT keywords_explored_json FROM muse_tasks WHERE id = ?`, [taskId]);
  if (!row) return;
  const updated = pushUniqueJsonList(row.keywords_explored_json, keyword);
  await db.run(`UPDATE muse_tasks SET keywords_explored_json = ? WHERE id = ?`, [updated, taskId]);
}

export async function markMuseShopExplored(db, taskId, shopId) {
  const row = await db.get(`SELECT shops_explored_json FROM muse_tasks WHERE id = ?`, [taskId]);
  if (!row) return;
  const updated = pushUniqueJsonList(row.shops_explored_json, String(shopId));
  await db.run(`UPDATE muse_tasks SET shops_explored_json = ? WHERE id = ?`, [updated, taskId]);
}
