import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_OUTPUT_DIR = 'd:\\shopee-video-pipeline\\data';
export const COMM_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export function normalizeWsKey(wsId) {
  return String(wsId || 'default').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'default';
}

export function getWorkspacePaths(wsId = 'default') {
  const key = normalizeWsKey(wsId);
  const baseDir = key === 'default' ? DEFAULT_OUTPUT_DIR : path.join(DEFAULT_OUTPUT_DIR, 'workspaces', key);
  return {
    key,
    defaultOutputDir: baseDir,
    processedFile: path.join(baseDir, 'processed_ids.txt'),
    lastRunFile: path.join(baseDir, 'last_agent_run.json'),
    checkpointFile: path.join(baseDir, 'checkpoint_agent_run.json'),
    partialExcelFile: path.join(baseDir, '05_flow_video_partial.xlsx'),
  };
}

export function resolveSafeOutputDir(rawDir, wsPaths) {
  const cleaned = String(rawDir || '').trim();
  if (!cleaned) return wsPaths.defaultOutputDir;
  if (
    wsPaths.key !== 'default' &&
    path.resolve(cleaned).toLowerCase() === path.resolve(DEFAULT_OUTPUT_DIR).toLowerCase()
  ) {
    return wsPaths.defaultOutputDir;
  }
  return cleaned;
}

// ============================================================================
// ATOMIC CHECKPOINT PERSISTENCE (WITH 0ms IN-RAM SUMMARY CACHE)
// ============================================================================
const checkpointSummaryCache = new Map(); // wsKey -> summary object (0ms RAM hit)
const checkpointWriteChains = new Map(); // wsKey -> serialized async write promise chain

export function buildCheckpointSummaryFromObject(cp) {
  if (!cp || typeof cp !== 'object') return { exists: false };
  const keywords = Array.isArray(cp.keywords) ? cp.keywords : [];
  const doneKeywords = Array.isArray(cp.doneKeywords) ? cp.doneKeywords : [];
  const remainingKeywords = Array.isArray(cp.remainingKeywords)
    ? cp.remainingKeywords
    : keywords.filter((k) => !doneKeywords.includes(k));
  const completedItems = Array.isArray(cp.completedItems) ? cp.completedItems : [];
  const pendingProducts = Array.isArray(cp.pendingProducts) ? cp.pendingProducts : [];
  const commPendingProducts = Array.isArray(cp.commPendingProducts) ? cp.commPendingProducts : [];
  if (!completedItems.length && !pendingProducts.length && !commPendingProducts.length && !remainingKeywords.length) {
    return { exists: false };
  }
  const uniqueIds = new Set();
  for (const list of [completedItems, pendingProducts, commPendingProducts]) {
    for (const it of list) {
      const k = String(it?.item_id || it?.url || '').trim();
      if (k) uniqueIds.add(k);
    }
  }
  return {
    exists: true,
    runId: String(cp.runId || ''),
    niche: String(cp.niche || ''),
    completedCount: completedItems.length,
    pendingCount: pendingProducts.length,
    commPendingCount: commPendingProducts.length,
    rescuedLinkCount: uniqueIds.size,
    doneKwCount: doneKeywords.length,
    remainingKwCount: remainingKeywords.length,
    totalKwCount: keywords.length,
    savedAt: Number(cp.savedAt || 0),
    partialExcelPath: String(cp.partialExcelPath || ''),
    pausedReason: String(cp.pausedReason || ''),
  };
}

export function readCheckpointFile(wsId = 'default') {
  const wsPaths = getWorkspacePaths(wsId);
  try {
    if (!fs.existsSync(wsPaths.checkpointFile)) return null;
    const raw = fs.readFileSync(wsPaths.checkpointFile, 'utf8');
    if (!raw || !raw.trim()) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const completed = Array.isArray(parsed.completedItems) ? parsed.completedItems : [];
    const pending = Array.isArray(parsed.pendingProducts) ? parsed.pendingProducts : [];
    const commPending = Array.isArray(parsed.commPendingProducts) ? parsed.commPendingProducts : [];
    const remainingKws = Array.isArray(parsed.remainingKeywords) ? parsed.remainingKeywords : [];
    if (!completed.length && !pending.length && !commPending.length && !remainingKws.length) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

export function writeCheckpointAtomic(wsPaths, data) {
  try {
    fs.mkdirSync(path.dirname(wsPaths.checkpointFile), { recursive: true });
    const tmpPath = `${wsPaths.checkpointFile}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data), 'utf8');
    fs.renameSync(tmpPath, wsPaths.checkpointFile);
    checkpointSummaryCache.set(wsPaths.key, buildCheckpointSummaryFromObject(data));
    return true;
  } catch (_) {
    return false;
  }
}

export function writeCheckpointAtomicAsync(wsPaths, data) {
  checkpointSummaryCache.set(wsPaths.key, buildCheckpointSummaryFromObject(data));
  const payload = JSON.stringify(data);
  const prev = checkpointWriteChains.get(wsPaths.key) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      await fs.promises.mkdir(path.dirname(wsPaths.checkpointFile), { recursive: true });
      const tmpPath = `${wsPaths.checkpointFile}.tmp`;
      await fs.promises.writeFile(tmpPath, payload, 'utf8');
      await fs.promises.rename(tmpPath, wsPaths.checkpointFile);
      return true;
    })
    .catch(() => false);
  checkpointWriteChains.set(wsPaths.key, next);
  return next;
}

export function deleteCheckpointFile(wsId = 'default') {
  const wsPaths = getWorkspacePaths(wsId);
  checkpointSummaryCache.set(wsPaths.key, { exists: false });
  for (const p of [wsPaths.checkpointFile, `${wsPaths.checkpointFile}.tmp`]) {
    try {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch (_) {}
  }
}

export function getCheckpointSummary(wsId = 'default') {
  const key = normalizeWsKey(wsId);
  if (checkpointSummaryCache.has(key)) {
    return checkpointSummaryCache.get(key);
  }
  const summary = buildCheckpointSummaryFromObject(readCheckpointFile(key));
  checkpointSummaryCache.set(key, summary);
  return summary;
}

// ============================================================================
// PROCESSED IDS FILE I/O
// ============================================================================
export function loadProcessedIdsFile(filePath) {
  const set = new Set();
  try {
    if (fs.existsSync(filePath)) {
      const txt = fs.readFileSync(filePath, 'utf8');
      for (const line of txt.split(/\r?\n/)) {
        const id = line.trim();
        if (id) set.add(id);
      }
    }
  } catch (_) {}
  return set;
}

export function appendProcessedIdsFile(filePath, ids) {
  const existing = loadProcessedIdsFile(filePath);
  const toAdd = [];
  for (const raw of ids) {
    const id = String(raw || '').trim();
    if (id && !existing.has(id)) {
      existing.add(id);
      toAdd.push(id);
    }
  }
  if (!toAdd.length) return 0;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, toAdd.join('\n') + '\n', 'utf8');
  return toAdd.length;
}

// ============================================================================
// INSTANT LOCAL ASSET CACHE (0ms WARM RAM + SQLITE `agent_asset_cache`)
// ============================================================================
export async function ensureAssetCacheTable(db) {
  try {
    await db.run(
      `CREATE TABLE IF NOT EXISTS agent_asset_cache (
         item_id TEXT PRIMARY KEY,
         shop_id TEXT DEFAULT '',
         title TEXT DEFAULT '',
         images_json TEXT DEFAULT '[]',
         description TEXT DEFAULT '',
         updated_at BIGINT DEFAULT 0
       )`
    );
  } catch (_) {}
}

const assetCacheMemByWs = new Map(); // wsKey -> warm Map<itemId, assetObj>

export async function loadAssetCacheMap(db, wsKey = 'default') {
  const cached = assetCacheMemByWs.get(wsKey);
  if (cached && cached.size > 0) {
    return cached;
  }
  await ensureAssetCacheTable(db);
  const map = new Map();
  try {
    const rows = await db.all(
      `SELECT item_id, shop_id, title, images_json, description FROM agent_asset_cache WHERE COALESCE(images_json, '') <> ''`
    );
    for (const r of rows) {
      try {
        const imgs = JSON.parse(r.images_json || '[]');
        if (Array.isArray(imgs) && imgs.length > 0) {
          map.set(String(r.item_id), {
            ok: true,
            cached: true,
            item_id: String(r.item_id),
            shop_id: String(r.shop_id || ''),
            title: String(r.title || ''),
            images: imgs,
            description: String(r.description || ''),
          });
        }
      } catch (_) {}
    }
  } catch (_) {}

  try {
    const prodRows = await db.all(
      `SELECT item_id, shop_id, name, image_url, product_description
       FROM products
       WHERE region = 'sg' AND COALESCE(images_count, 0) > 0 AND COALESCE(image_url, '') <> '' AND COALESCE(product_description, '') <> ''`
    );
    for (const r of prodRows) {
      const id = String(r.item_id || '');
      if (id && !map.has(id)) {
        map.set(id, {
          ok: true,
          cached: true,
          item_id: id,
          shop_id: String(r.shop_id || ''),
          title: String(r.name || ''),
          images: [String(r.image_url)],
          description: String(r.product_description || ''),
        });
      }
    }
  } catch (_) {}
  assetCacheMemByWs.set(wsKey, map);
  return map;
}

export async function saveAssetCacheBatch(db, entries = []) {
  if (!entries.length) return;
  await ensureAssetCacheTable(db);
  const validEntries = entries.filter((e) => e && e.item_id && Array.isArray(e.images) && e.images.length > 0);
  if (!validEntries.length) return;
  const now = Date.now();
  const upsertSql = `INSERT INTO agent_asset_cache (item_id, shop_id, title, images_json, description, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (item_id) DO UPDATE SET
           shop_id = excluded.shop_id,
           title = excluded.title,
           images_json = excluded.images_json,
           description = excluded.description,
           updated_at = excluded.updated_at`;
  try {
    const runBatch = async (tx) => {
      for (const e of validEntries) {
        await tx.run(upsertSql, [
          String(e.item_id),
          String(e.shop_id || ''),
          String(e.title || ''),
          JSON.stringify(e.images),
          String(e.description || ''),
          now,
        ]);
      }
    };
    if (typeof db.transaction === 'function') {
      await db.transaction(runBatch);
    } else {
      await runBatch(db);
    }
  } catch (_) {}
}

// ============================================================================
// 24H SQLITE COMMISSION CACHE (`agent_comm_cache` + `products` BONUS HITS)
// ============================================================================
export async function ensureCommCacheTable(db) {
  await db.run(`
    CREATE TABLE IF NOT EXISTS agent_comm_cache (
      item_id TEXT PRIMARY KEY,
      shop_id TEXT DEFAULT '',
      commission_rate REAL DEFAULT 0,
      seller_commission_rate REAL DEFAULT 0,
      shopee_commission_rate REAL DEFAULT 0,
      offer_link TEXT DEFAULT '',
      updated_at BIGINT DEFAULT 0
    )
  `);
}

export async function loadCommCacheMap(db, ttlMs = COMM_CACHE_TTL_MS) {
  const map = new Map();
  const minTs = Date.now() - ttlMs;
  try {
    await ensureCommCacheTable(db);
    const rows = await db.all(
      `SELECT item_id, shop_id, commission_rate, seller_commission_rate, shopee_commission_rate, offer_link, updated_at
       FROM agent_comm_cache
       WHERE updated_at > ?`,
      [minTs]
    );
    for (const r of rows) {
      const id = String(r.item_id || '').trim();
      if (!id) continue;
      map.set(id, {
        commission_rate: Number(r.commission_rate) || 0,
        seller_commission_rate: Number(r.seller_commission_rate) || 0,
        shopee_commission_rate: Number(r.shopee_commission_rate) || 0,
        offer_link: String(r.offer_link || ''),
        updated_at: Number(r.updated_at) || 0,
      });
    }
  } catch (_) {}

  try {
    const prodRows = await db.all(
      `SELECT item_id, commission_rate, seller_commission_rate, shopee_commission_rate, offer_link, commission_checked_at
       FROM products
       WHERE region = 'sg' AND commission_status IN ('ok', 'zero') AND COALESCE(commission_checked_at, 0) > ?`,
      [minTs]
    );
    for (const r of prodRows) {
      const id = String(r.item_id || '').trim();
      if (!id || map.has(id)) continue;
      map.set(id, {
        commission_rate: Number(r.commission_rate) || 0,
        seller_commission_rate: Number(r.seller_commission_rate) || 0,
        shopee_commission_rate: Number(r.shopee_commission_rate) || 0,
        offer_link: String(r.offer_link || ''),
        updated_at: Number(r.commission_checked_at) || 0,
      });
    }
  } catch (_) {}
  return map;
}

export async function saveCommCacheBatch(db, entries = []) {
  if (!entries.length) return;
  try {
    await ensureCommCacheTable(db);
    const now = Date.now();
    const sql = `INSERT INTO agent_comm_cache (item_id, shop_id, commission_rate, seller_commission_rate, shopee_commission_rate, offer_link, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (item_id) DO UPDATE SET
        shop_id = excluded.shop_id,
        commission_rate = excluded.commission_rate,
        seller_commission_rate = excluded.seller_commission_rate,
        shopee_commission_rate = excluded.shopee_commission_rate,
        offer_link = excluded.offer_link,
        updated_at = excluded.updated_at`;
    const run = async (tx) => {
      for (const e of entries) {
        if (!e || !e.item_id) continue;
        await tx.run(sql, [
          String(e.item_id),
          String(e.shop_id || ''),
          Number(e.commission_rate) || 0,
          Number(e.seller_commission_rate) || 0,
          Number(e.shopee_commission_rate) || 0,
          String(e.offer_link || ''),
          now,
        ]);
      }
    };
    if (typeof db.transaction === 'function') await db.transaction(run);
    else await run(db);
  } catch (_) {}
}

// ============================================================================
// PHASE 2A RAW SCRAPED LINKS VAULT (`agent_scraped_links` — ZERO LINK LOSS)
// ============================================================================
export async function ensureScrapedLinksTable(db) {
  if (!db) return;
  await db.run(`
    CREATE TABLE IF NOT EXISTS agent_scraped_links (
      item_id TEXT PRIMARY KEY,
      shop_id TEXT DEFAULT '',
      name TEXT DEFAULT '',
      url TEXT DEFAULT '',
      price REAL DEFAULT 0,
      image_url TEXT DEFAULT '',
      keyword TEXT DEFAULT '',
      updated_at BIGINT DEFAULT 0
    )
  `);
}

export async function saveScrapedLinksBatch(db, items = [], fallbackKeyword = '') {
  if (!db || !Array.isArray(items) || !items.length) return;
  try {
    await ensureScrapedLinksTable(db);
    const now = Date.now();
    const sql = `INSERT INTO agent_scraped_links (item_id, shop_id, name, url, price, image_url, keyword, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (item_id) DO UPDATE SET
        shop_id = CASE WHEN excluded.shop_id <> '' THEN excluded.shop_id ELSE agent_scraped_links.shop_id END,
        name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE agent_scraped_links.name END,
        url = CASE WHEN excluded.url <> '' THEN excluded.url ELSE agent_scraped_links.url END,
        price = CASE WHEN excluded.price > 0 THEN excluded.price ELSE agent_scraped_links.price END,
        image_url = CASE WHEN excluded.image_url <> '' THEN excluded.image_url ELSE agent_scraped_links.image_url END,
        keyword = CASE WHEN excluded.keyword <> '' THEN excluded.keyword ELSE agent_scraped_links.keyword END,
        updated_at = excluded.updated_at`;
    const run = async (tx) => {
      for (const p of items) {
        const itemId = String(p?.item_id || '').trim();
        if (!itemId) continue;
        const shopId = String(p?.shop_id || '').trim();
        const url = String(p?.url || (shopId ? `https://shopee.sg/product/${shopId}/${itemId}` : '')).trim();
        await tx.run(sql, [
          itemId,
          shopId,
          String(p?.name || p?.title || '').trim(),
          url,
          Number(p?.price) || 0,
          String(p?.image_url || p?.image1 || '').trim(),
          String(p?.keyword || fallbackKeyword || '').trim(),
          now,
        ]);
      }
    };
    if (typeof db.transaction === 'function') await db.transaction(run);
    else await run(db);
  } catch (_) {}
}
