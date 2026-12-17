import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { getMuseApiConfig, ensureMuse2ApiRunning } from './muse-chat.js';
import { getScraperResources } from './keyword-scraper.js';
import { partnerSearchProducts, partnerCheckCommission } from './viet69-partner-api.js';
import { queryProductOfferV2 } from './shopee-openapi.js';
import { callAffiliateOfferListHttp } from './commission-engine.js';
import { ingestProductsBatch } from './scoring.js';
import { IMAGE_API_URL, buildImageCheckXlsxBuffer, extractShopAndItemFromUrl } from './image-checker.js';
import { ShopeeCdpPdpPool } from './pdp-cdp-pool.js';
import { listShopeeAccounts } from './shopee-cookie-sync.js';
import {
  generateShopeeTurboKeywords,
  translateNicheToEnglish,
  CONVERSATIONAL_JUNK_RE,
} from './keyword-turbo.js';

const __agentDir = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_APP_DATA_DIR = path.resolve(__agentDir, '../../data');
const DEFAULT_OUTPUT_DIR = 'd:\\shopee-video-pipeline\\data';
const DEFAULT_PIPELINE_CFG = {
  niche: 'smart kitchen gadgets',
  keywordCount: 15,
  keywordSource: 'shopee_turbo', // 'shopee_turbo' (default 0.5-2s live Shopee SG) | 'muse' | 'hybrid'
  limitPerKeyword: 300, // 150 | 300 (Turbo sweet spot) | 500 | 0 (= max)
  sortBy: 'relevancy', // 'relevancy' | 'sales'
  minUsd: 1.0,
  usdToSgd: 1.35,
  minPriceSgd: 0,
  maxPriceSgd: 0,
  maxVideos: 0, // 0 = unlimited (export ALL qualifying links)
  imagesMode: 'first', // 'first' | 'comma' | 'newline'
  outputDir: DEFAULT_OUTPUT_DIR,
  sheetName: 'San pham',
  pushToKho: false,
  speedPreset: 'turbo', // 'safe' | 'turbo' | 'max'
  engineMode: 'auto', // 'auto' | 'openapi' | 'partner_api' | 'affiliate_cookie'
  step4Mode: 'image_api', // 'image_api' (Multi-Endpoint API - fastest & cleanest) | 'hybrid' | 'cdp_direct'
  cdpBrowsers: 10, // up to 20 parallel persistent Chrome/Edge CDP slots (32GB RAM ready!)
  cdpTabsPerBrowser: 2, // 1..4 concurrent tabs per browser
  imageApiEndpoints: [IMAGE_API_URL],
  useAssetCache: true,
  cleanDesc: true,
  blacklistKeywords: [],
};

export function parseImageApiEndpoints(raw) {
  const arr = Array.isArray(raw) ? raw : String(raw || '').split(/[\r\n,;]+/);
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const clean = String(item || '').trim().replace(/\/+$/, '');
    if (!clean || !/^https?:\/\//i.test(clean)) continue;
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out.length ? out : [IMAGE_API_URL];
}

export function parseBlacklistTerms(raw) {
  const arr = Array.isArray(raw) ? raw : String(raw || '').split(/[\r\n,;]+/);
  const seen = new Set();
  const out = [];
  for (const t of arr) {
    const clean = String(t || '').trim().toLowerCase();
    if (!clean || clean.length < 2) continue;
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function compileBlacklistMatchers(terms = []) {
  return parseBlacklistTerms(terms).map((term) => {
    // Use word boundaries for short ASCII alphanumeric brand tokens so "hp" never matches "shop" or "headphones"
    if (/^[a-z0-9]+$/i.test(term) && term.length <= 5) {
      return { term, re: new RegExp(`\\b${escapeRegExp(term)}\\b`, 'i') };
    }
    return { term, re: new RegExp(escapeRegExp(term), 'i') };
  });
}

export function matchBlacklistTerm(text, compiledMatchers = []) {
  if (!compiledMatchers.length) return '';
  const hay = String(text || '');
  if (!hay) return '';
  for (const m of compiledMatchers) {
    if (m.re.test(hay)) return m.term;
  }
  return '';
}

const DEFAULT_SCHEDULE_CFG = {
  enabled: false,
  timeHHMM: '06:30',
  niches: [],
  keywordCount: 15,
  minUsd: 1.0,
  usdToSgd: 1.35,
  maxVideos: 0,
  speedPreset: 'turbo',
  cleanDesc: true,
  lastRunDate: '',
  lastRunSummary: '',
};

const DESC_BOILERPLATE_REGEX =
  /\b(shipping\s+policy|delivery\s+takes|return\s*&?\s*refund|refund\s+policy|warranty\s+terms|please\s+note\s+before|read\s+before\s+order|working\s+hours|business\s+hours|customer\s+service|chat\s+with\s+us|follow\s+our\s+(shop|store)|no\s+refund|no\s+exchange|warehouse\s+address|self[\s-]collection|dropship|wholesale\s+welcome|dm\s+us|pm\s+us|whatsapp|telegram)\b/i;

/**
 * Clean noisy Shopee SG product descriptions into crisp selling points for AI Video script generation.
 */
export function cleanDescriptionForVideoAI(rawDesc, title = '') {
  const src = String(rawDesc || '').trim();
  if (!src) return String(title || '').trim();

  // Strip URLs and inline hashtag clusters
  let text = src
    .replace(/\r\n/g, '\n')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\bwww\.\S+/gi, ' ')
    .replace(/(?:^|\s)(?:#[\p{L}\p{N}_-]{2,}\s*){2,}/gu, ' ')
    .replace(/[#*_~=\-•★☆🔥✨🎉💥✅⭐⚡💎🎁🚀]{4,}/gu, ' ');

  const rawLines = text.split('\n');
  const seen = new Set();
  const kept = [];

  for (let line of rawLines) {
    line = line
      .replace(/^[\s\-–—•·*★☆►▸✅✔🔹🔸👉📌🔥✨🎉⭐⚡]+/, '')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
    if (!line || line.length < 3) continue;
    // Skip lines that are mostly hashtags or symbols
    if (/^(?:#\S+\s*)+$/.test(line)) continue;
    if (/^[\W_]+$/.test(line)) continue;
    if (DESC_BOILERPLATE_REGEX.test(line)) continue;
    const key = line.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(line);
  }

  let cleaned = kept.join('\n').trim();
  if (!cleaned) cleaned = String(title || src).trim();
  if (cleaned.length > 1400) {
    cleaned = cleaned.slice(0, 1397).replace(/\s+\S*$/, '').trim() + '...';
  }
  return cleaned;
}

/**
 * Compute Video Win Score (0–100) prioritizing impulse-buy price sweet spot (S$15–S$90),
 * healthy commission, rich image gallery (>=6), and detailed product description.
 */
export function computeVideoWinScore(item = {}) {
  const price = Number(item.price) || 0;
  const commSgd = Number(item.commission_money) || 0;
  const imgCnt = Number(item.images_count) || 0;
  const descLen = Number(item.desc_len ?? (item.desc ? String(item.desc).length : 0)) || 0;

  let pricePts = 5;
  if (price >= 15 && price <= 90) pricePts = 35;
  else if (price > 90 && price <= 160) pricePts = 24;
  else if (price >= 10 && price < 15) pricePts = 20;
  else if (price > 160 && price <= 300) pricePts = 14;
  else if (price > 0 && price < 10) pricePts = 12;

  let commPts = 0;
  if (commSgd >= 5) commPts = 30;
  else if (commSgd >= 3) commPts = 25;
  else if (commSgd >= 2) commPts = 20;
  else if (commSgd >= 1.35) commPts = 14;
  else if (commSgd > 0) commPts = 8;

  let imgPts = 0;
  if (imgCnt >= 6) imgPts = 20;
  else if (imgCnt >= 4) imgPts = 15;
  else if (imgCnt >= 2) imgPts = 9;
  else if (imgCnt >= 1) imgPts = 4;

  let descPts = 0;
  if (descLen >= 400) descPts = 15;
  else if (descLen >= 150) descPts = 11;
  else if (descLen >= 50) descPts = 6;
  else if (descLen > 0) descPts = 2;

  const score = Math.max(0, Math.min(100, pricePts + commPts + imgPts + descPts));
  const tier = score >= 80 ? 'hot' : score >= 65 ? 'good' : score >= 45 ? 'normal' : 'hard';
  return { video_score: score, video_tier: tier };
}

function attachVideoScore(item) {
  if (!item) return item;
  const { video_score, video_tier } = computeVideoWinScore(item);
  return { ...item, video_score, video_tier };
}

const SPEED_PRESET_THREADS = {
  safe: { imgConcurrency: 3, imgBatchSize: 8, maxKwPartner: 2, maxKwOpenApi: 3, maxKwAff: 3, label: 'An toàn (3×8 lô + Cookie)' },
  turbo: { imgConcurrency: 5, imgBatchSize: 8, maxKwPartner: 4, maxKwOpenApi: 6, maxKwAff: 6, label: 'Turbo (5×8 lô + Cookie)' },
  max: { imgConcurrency: 8, imgBatchSize: 10, maxKwPartner: 4, maxKwOpenApi: 8, maxKwAff: 8, label: 'Siêu tốc Max (8×10 lô + Cookie)' },
};

const GIFT_FAKE_REGEX = /not for sale|\[gwp\]|\bgwp\b|free gift|gift with purchase|do not buy|complimentary/i;

function normalizeWsKey(wsId) {
  return String(wsId || 'default').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'default';
}

function getWorkspacePaths(wsId = 'default') {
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

const checkpointSummaryCache = new Map(); // wsKey -> summary object (0ms RAM hit)
const checkpointWriteChains = new Map(); // wsKey -> serialized async write promise chain

function buildCheckpointSummaryFromObject(cp) {
  if (!cp || typeof cp !== 'object') return { exists: false };
  const keywords = Array.isArray(cp.keywords) ? cp.keywords : [];
  const doneKeywords = Array.isArray(cp.doneKeywords) ? cp.doneKeywords : [];
  const remainingKeywords = Array.isArray(cp.remainingKeywords)
    ? cp.remainingKeywords
    : keywords.filter((k) => !doneKeywords.includes(k));
  const completedItems = Array.isArray(cp.completedItems) ? cp.completedItems : [];
  const pendingProducts = Array.isArray(cp.pendingProducts) ? cp.pendingProducts : [];
  if (!completedItems.length && !pendingProducts.length && !remainingKeywords.length) {
    return { exists: false };
  }
  return {
    exists: true,
    runId: String(cp.runId || ''),
    niche: String(cp.niche || ''),
    completedCount: completedItems.length,
    pendingCount: pendingProducts.length,
    doneKwCount: doneKeywords.length,
    remainingKwCount: remainingKeywords.length,
    totalKwCount: keywords.length,
    savedAt: Number(cp.savedAt || 0),
    partialExcelPath: String(cp.partialExcelPath || ''),
    pausedReason: String(cp.pausedReason || ''),
  };
}

function readCheckpointFile(wsId = 'default') {
  const wsPaths = getWorkspacePaths(wsId);
  try {
    if (!fs.existsSync(wsPaths.checkpointFile)) return null;
    const raw = fs.readFileSync(wsPaths.checkpointFile, 'utf8');
    if (!raw || !raw.trim()) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const completed = Array.isArray(parsed.completedItems) ? parsed.completedItems : [];
    const pending = Array.isArray(parsed.pendingProducts) ? parsed.pendingProducts : [];
    const remainingKws = Array.isArray(parsed.remainingKeywords) ? parsed.remainingKeywords : [];
    if (!completed.length && !pending.length && !remainingKws.length) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

function writeCheckpointAtomic(wsPaths, data) {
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

function writeCheckpointAtomicAsync(wsPaths, data) {
  // Update in-memory summary immediately so live polls reflect progress without disk I/O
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

function deleteCheckpointFile(wsId = 'default') {
  const wsPaths = getWorkspacePaths(wsId);
  checkpointSummaryCache.set(wsPaths.key, { exists: false });
  for (const p of [wsPaths.checkpointFile, `${wsPaths.checkpointFile}.tmp`]) {
    try {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch (_) {}
  }
}

function getCheckpointSummary(wsId = 'default') {
  const key = normalizeWsKey(wsId);
  if (checkpointSummaryCache.has(key)) {
    return checkpointSummaryCache.get(key);
  }
  const summary = buildCheckpointSummaryFromObject(readCheckpointFile(key));
  checkpointSummaryCache.set(key, summary);
  return summary;
}

function createEmptyAgentRun() {
  return {
    runId: '',
    status: 'idle', // 'idle' | 'running' | 'completed' | 'stopped' | 'error'
    stopRequested: false,
    niche: '',
    currentStep: 0, // 1..5
    steps: [
      { num: 1, name: 'Tìm từ khóa (Shopee SG Turbo)', status: 'pending', detail: '', startedAt: 0, finishedAt: 0, durationMs: 0 },
      { num: 2, name: 'Tìm sản phẩm & Hoa hồng (Shopee API)', status: 'pending', detail: '', startedAt: 0, finishedAt: 0, durationMs: 0 },
      { num: 3, name: 'Lọc Hoa hồng > 1 USD (SGD)', status: 'pending', detail: '', startedAt: 0, finishedAt: 0, durationMs: 0 },
      { num: 4, name: 'Lấy ảnh & mô tả chi tiết', status: 'pending', detail: '', startedAt: 0, finishedAt: 0, durationMs: 0 },
      { num: 5, name: 'Xuất file Excel Video AI (San pham)', status: 'pending', detail: '', startedAt: 0, finishedAt: 0, durationMs: 0 },
    ],
    batchTiming: {
      searchBatchesDone: 0,
      searchTotalMs: 0,
      searchLastMs: 0,
      commBatchesDone: 0,
      commTotalMs: 0,
      commLastMs: 0,
      imgBatchesDone: 0,
      imgTotalMs: 0,
      imgLastMs: 0,
      imgAvgMs: 0,
      etaMs: 0,
      remainingImgCount: 0,
    },
    keywords: [],
    keywordSource: 'shopee_turbo',
    preFilteredSavedCount: 0,
    commCacheHits: 0,
    rawCount: 0,
    qualifiedCount: 0,
    assetsOkCount: 0,
    assetsFailedCount: 0,
    assetsRescuedCount: 0,
    cdpOkCount: 0,
    apiOkCount: 0,
    cdpActiveBrowsers: 0,
    step4Mode: 'image_api',
    imageEndpointsCount: 1,
    rescueTotalCount: 0,
    rescueDoneCount: 0,
    rescueActive: false,
    imgSuccessRate: 100,
    activeImgWorkers: 5,
    throttleCooldownMs: 0,
    exportedCount: 0,
    cacheHits: 0,
    engineUsed: '',
    speedPreset: 'turbo',
    kwConcurrency: 0,
    imgConcurrency: 24,
    cookieCount: 0,
    elapsedMs: 0,
    speedPerMin: 0,
    minUsd: 1.0,
    usdToSgd: 1.35,
    minSgd: 1.35,
    outputPath: '',
    latestPath: '',
    outputItems: [],
    logs: [],
    startedAt: 0,
    finishedAt: 0,
    error: '',
  };
}

const agentRunsByWs = new Map();
const hydratedWsSet = new Set();
const agentQueuesByWs = new Map(); // wsKey -> { running, stopRequested, total, currentIndex, niches, completedFiles, totalExported, combinedPath }

function getQueueState(wsId = 'default') {
  const key = normalizeWsKey(wsId);
  const q = agentQueuesByWs.get(key);
  if (!q) {
    return {
      running: false,
      total: 0,
      currentIndex: 0,
      niches: [],
      completedFiles: [],
      totalExported: 0,
      combinedPath: '',
    };
  }
  return {
    running: Boolean(q.running),
    total: Number(q.total || 0),
    currentIndex: Number(q.currentIndex || 0),
    niches: [...(q.niches || [])],
    completedFiles: [...(q.completedFiles || [])],
    totalExported: Number(q.totalExported || 0),
    combinedPath: String(q.combinedPath || ''),
  };
}

function getAgentRunSlot(wsId = 'default') {
  const key = normalizeWsKey(wsId);
  if (!agentRunsByWs.has(key)) agentRunsByWs.set(key, createEmptyAgentRun());
  return agentRunsByWs.get(key);
}

function appendAgentLog(run, text, level = 'info') {
  run.logs.push({ ts: Date.now(), level, text: String(text) });
  if (run.logs.length > 200) run.logs = run.logs.slice(-200);
}

function formatDurationVi(ms) {
  const safe = Math.max(0, Number(ms) || 0);
  if (safe < 60000) return `${(safe / 1000).toFixed(1)}s`;
  const totalSec = Math.round(safe / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  if (h > 0) return `${h}g ${pad(m)}p ${pad(s)}s`;
  return `${pad(m)}p ${pad(s)}s`;
}

function updateAgentStepStatus(run, num, status, detail = '') {
  const s = run.steps.find((x) => x.num === num);
  if (s) {
    const now = Date.now();
    if (status === 'running' && !s.startedAt) {
      s.startedAt = now;
    }
    if (status === 'done' || status === 'error') {
      if (!s.startedAt) s.startedAt = run.startedAt || now;
      s.finishedAt = now;
      s.durationMs = Math.max(10, s.finishedAt - s.startedAt);
    } else if (status === 'running' && s.startedAt) {
      s.durationMs = Math.max(0, now - s.startedAt);
    }
    s.status = status;
    if (detail !== undefined) s.detail = String(detail);
  }
  if (status === 'running') run.currentStep = Math.max(run.currentStep || 0, num);
}

function refreshRunSpeedMetrics(run, doneCount = 0) {
  if (!run.startedAt) return;
  const now = run.finishedAt || Date.now();
  const elapsedMs = Math.max(100, now - run.startedAt);
  run.elapsedMs = elapsedMs;
  const effectiveCount = Math.max(doneCount, run.assetsOkCount || 0, run.exportedCount || 0);
  run.speedPerMin = Math.round((effectiveCount / (elapsedMs / 60000)) || 0);
  if (run.batchTiming) {
    const remaining = Math.max(0, Number(run.batchTiming.remainingImgCount) || 0);
    if (run.status === 'running' && remaining > 0) {
      const ratePerMs = effectiveCount > 0 ? effectiveCount / elapsedMs : 0;
      if (ratePerMs > 0) {
        run.batchTiming.etaMs = Math.round(remaining / ratePerMs);
      } else if (run.batchTiming.imgAvgMs > 0) {
        const effBatch = Math.max(1, Number(run.imgConcurrency) || 1);
        run.batchTiming.etaMs = Math.round((remaining / (effBatch * 8)) * run.batchTiming.imgAvgMs);
      }
    } else if (run.status !== 'running') {
      run.batchTiming.etaMs = 0;
    }
  }
}

function formatStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function resolveSafeOutputDir(rawDir, wsPaths) {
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

export async function getAgentPipelineConfig(db, workspaceId = 'default') {
  const wsPaths = getWorkspacePaths(workspaceId);
  const baseCfg = { ...DEFAULT_PIPELINE_CFG, outputDir: wsPaths.defaultOutputDir };
  try {
    const row = await db.get(`SELECT value_json FROM app_settings WHERE key = 'agent_pipeline_config'`);
    if (row?.value_json) {
      const merged = { ...baseCfg, ...JSON.parse(row.value_json) };
      merged.outputDir = resolveSafeOutputDir(merged.outputDir, wsPaths);
      return merged;
    }
  } catch (_) {}
  return baseCfg;
}

export async function saveAgentPipelineConfig(db, partial = {}, workspaceId = 'default') {
  const cur = await getAgentPipelineConfig(db, workspaceId);
  const next = { ...cur, ...partial };
  await db.run(
    `INSERT INTO app_settings (key, value_json, updated_at) VALUES ('agent_pipeline_config', ?, ?)
     ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    [JSON.stringify(next), Date.now()]
  );
  return next;
}

function hydrateLastRunIfNeeded(wsId = 'default') {
  const wsPaths = getWorkspacePaths(wsId);
  const cur = getAgentRunSlot(wsPaths.key);
  if (hydratedWsSet.has(wsPaths.key) || cur.status !== 'idle') return cur;
  hydratedWsSet.add(wsPaths.key);
  try {
    if (fs.existsSync(wsPaths.lastRunFile)) {
      const saved = JSON.parse(fs.readFileSync(wsPaths.lastRunFile, 'utf8'));
      if (saved && saved.status && Array.isArray(saved.outputItems)) {
        const merged = {
          ...cur,
          ...saved,
          stopRequested: false,
          outputItems: saved.outputItems.map((it) => attachVideoScore(it)),
        };
        agentRunsByWs.set(wsPaths.key, merged);
        return merged;
      }
    }
  } catch (_) {}
  return cur;
}

export function getAgentPipelineState(workspaceId = 'default', opts = {}) {
  const cur = hydrateLastRunIfNeeded(workspaceId);
  if (cur.status === 'running') {
    refreshRunSpeedMetrics(cur, cur.assetsOkCount);
  }
  const lite = Boolean(opts && opts.lite);
  const rawItems = Array.isArray(cur.outputItems) ? cur.outputItems : [];
  const nowLive = Date.now();
  const base = {
    ...cur,
    steps: cur.steps.map((s) => ({
      ...s,
      durationMs:
        s.status === 'running' && s.startedAt
          ? Math.max(0, nowLive - s.startedAt)
          : Number(s.durationMs) || 0,
    })),
    batchTiming: cur.batchTiming ? { ...cur.batchTiming } : null,
    logs: cur.logs.slice(-120),
    queue: getQueueState(workspaceId),
    checkpoint: getCheckpointSummary(workspaceId),
  };
  if (lite) {
    base.outputItems = undefined;
    base.outputItemsOmitted = true;
    base.outputItemsCount = rawItems.length;
    return base;
  }
  let needsScore = false;
  for (let i = 0; i < rawItems.length; i++) {
    if (!rawItems[i] || typeof rawItems[i].video_score !== 'number') {
      needsScore = true;
      break;
    }
  }
  base.outputItems = needsScore
    ? rawItems.map((it) => (it && typeof it.video_score === 'number' ? it : attachVideoScore(it)))
    : rawItems;
  base.outputItemsCount = rawItems.length;
  return base;
}

export function stopAgentPipeline(workspaceId = 'default') {
  const key = normalizeWsKey(workspaceId);
  const q = agentQueuesByWs.get(key);
  if (q && q.running) q.stopRequested = true;
  const run = getAgentRunSlot(key);
  if (run.status === 'running') {
    run.stopRequested = true;
    appendAgentLog(run, '⏹ Đã nhận lệnh dừng quy trình AI Agent...', 'warn');
  }
  return getAgentPipelineState(key);
}

function loadProcessedIdsFile(filePath) {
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

function appendProcessedIdsFile(filePath, ids) {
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
// INSTANT LOCAL ASSET CACHE (0ms hit for previously fetched images & desc)
// ============================================================================
async function ensureAssetCacheTable(db) {
  try {
    await db.run(
      `CREATE TABLE IF NOT EXISTS agent_asset_cache (
        item_id TEXT PRIMARY KEY,
        shop_id TEXT,
        title TEXT,
        images_json TEXT NOT NULL,
        description TEXT,
        updated_at BIGINT NOT NULL
      )`
    );
  } catch (_) {}
}

const assetCacheMemByWs = new Map(); // wsKey -> warm Map<itemId, assetObj> (0ms startup on repeat runs!)

async function loadAssetCacheMap(db, wsKey = 'default') {
  if (assetCacheMemByWs.has(wsKey)) {
    return assetCacheMemByWs.get(wsKey);
  }
  const map = new Map();
  await ensureAssetCacheTable(db);
  try {
    const rows = await db.all(
      `SELECT item_id, shop_id, title, images_json, description FROM agent_asset_cache WHERE images_json <> '[]'`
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

  // Also warm cache from existing `products` table if item already has image + description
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

async function saveAssetCacheBatch(db, entries = []) {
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
// STEP 2 TURBO HELPERS: 24H SQLITE COMMISSION CACHE + SHARED 4-SLOT SEMAPHORE
// ============================================================================
const COMM_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

async function ensureCommCacheTable(db) {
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

async function loadCommCacheMap(db, ttlMs = COMM_CACHE_TTL_MS) {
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

  // Warm-load recent checked products from main `products` table as bonus 0ms hits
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

async function saveCommCacheBatch(db, entries = []) {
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

/**
 * Shared 4-slot concurrency coordinator for a single Viet69 Partner API Key (`MAX_CONCURRENT = 4`).
 * Ensures Phase 2A (`search-products`) and Phase 2C (`check-commission`) saturate 100% of the 1 API Key
 * without EVER triggering "vượt quá giới hạn 4 luồng". High-priority acquires let ready commission batches
 * stream straight into Step 4 immediately while search batches keep filling the pipeline!
 */
export function createPartnerKeySemaphore(maxSlots = 4) {
  const cap = Math.max(1, Math.min(4, Number(maxSlots) || 4));
  let active = 0;
  const highQ = [];
  const lowQ = [];
  const acquire = (highPriority = false) =>
    new Promise((resolve) => {
      if (active < cap) {
        active++;
        resolve();
      } else if (highPriority) {
        highQ.push(resolve);
      } else {
        lowQ.push(resolve);
      }
    });
  const release = () => {
    active = Math.max(0, active - 1);
    const next = highQ.length ? highQ.shift() : lowQ.shift();
    if (next) {
      active++;
      next();
    }
  };
  return { acquire, release, getActive: () => active, cap };
}

/**
 * Built-in Zero-Dependency Shopee SG Turbo Keyword Engine (powered by live `shopee.sg/api/v4/search/search_hint`).
 */
async function generateSmartKeywordsFallback(niche, keywordCount, fallbackReason = '') {
  return generateShopeeTurboKeywords(niche, keywordCount, { fallbackReason });
}

/**
 * Step 1: Call Muse2API (`/v1/chat/completions`) to generate clean English Shopee SG keywords.
 * Automatically falls back to the Shopee SG Turbo Keyword Engine if Muse2API is offline/slow.
 */
async function runStep1MuseKeywords(db, niche, keywordCount) {
  const cfg = await getMuseApiConfig(db);
  const base = String(cfg.base_url || 'http://127.0.0.1:18610').replace(/\/+$/, '');
  const auto = await ensureMuse2ApiRunning(base).catch((e) => ({ ok: false, error: String(e?.message || e) }));
  if (auto && auto.ok === false) {
    return generateSmartKeywordsFallback(niche, keywordCount, auto.error || 'Muse2API chưa chạy trên máy');
  }
  const model = cfg.model || 'muse-spark';
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (cfg.api_key) headers.Authorization = `Bearer ${cfg.api_key}`;

  const prompt =
    `Reply IMMEDIATELY from your own knowledge as plain text ONLY. Do NOT search memory, do NOT read/write CSV or sheet files, do NOT ask confirmation or follow-up questions.\n` +
    `Give me a numbered list of exactly ${keywordCount} high-converting, buyer-intent English product search keywords ` +
    `for Shopee Singapore (shopee.sg) in the niche: "${niche}".\n` +
    `Prefer practical products priced S$15–S$150 that earn good affiliate commission.\n` +
    `Output ONLY the numbered list (1. keyword), English only, 2-5 words per keyword, no intro, no outro.`;

  try {
    const resp = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        stream: false,
        messages: [
          {
            role: 'system',
            content:
              'You are a fast Shopee Singapore e-commerce keyword generator. Reply immediately in plain text ONLY. Never use file/CSV/memory tools and never ask follow-up questions. Output ONLY a numbered list of English search keywords.',
          },
          { role: 'user', content: prompt },
        ],
      }),
      signal: AbortSignal.timeout(45000),
    });

    if (!resp.ok) {
      const errTxt = await resp.text().catch(() => '');
      return generateSmartKeywordsFallback(niche, keywordCount, `Muse2API HTTP ${resp.status}: ${errTxt.slice(0, 80)}`);
    }

    const data = await resp.json();
    const content = String(data?.choices?.[0]?.message?.content || '').trim();
    const keywords = [];
    const seen = new Set();
    for (const line of content.split(/\r?\n/)) {
      const cleaned = line
        .trim()
        .replace(/^\s*(?:\d+[.)\-:]|[-*•])\s*/, '')
        .replace(/^["'`*]+|["'`*]+$/g, '')
        .replace(/\s*\([^)]*\)\s*$/g, '')
        .trim();
      if (!cleaned || cleaned.length < 3 || cleaned.length > 72) continue;
      if (CONVERSATIONAL_JUNK_RE.test(cleaned) || /[:?]\s*$/.test(cleaned)) continue;
      if (/\b(sheet|csv|priority-1|niches|duplicate|widget|confirm)\b/i.test(cleaned)) continue;
      if (cleaned.split(/\s+/).length > 7) continue;
      const low = cleaned.toLowerCase();
      if (!seen.has(low)) {
        seen.add(low);
        keywords.push(cleaned);
      }
      if (keywords.length >= keywordCount) break;
    }

    if (!keywords.length) {
      return generateSmartKeywordsFallback(niche, keywordCount, 'Muse2API không trả về danh sách từ khóa hợp lệ');
    }
    return { keywords, model, base, fallbackUsed: false };
  } catch (err) {
    return generateSmartKeywordsFallback(niche, keywordCount, String(err?.message || err));
  }
}

/**
 * Unified Step 1 dispatcher:
 * - 'shopee_turbo' (default): ~0.5–2s live Shopee SG `search_hint` (0 Cookie, 0 Proxy, 100% buyer keywords)
 * - 'muse': Muse AI with automatic fallback to Shopee SG Turbo
 * - 'hybrid': Runs Shopee SG Turbo + Muse AI in parallel and merges unique keywords
 */
async function runStep1Keywords(db, niche, keywordCount, keywordSource = 'shopee_turbo') {
  const mode = ['shopee_turbo', 'muse', 'hybrid'].includes(keywordSource) ? keywordSource : 'shopee_turbo';
  if (mode === 'shopee_turbo') {
    const res = await generateShopeeTurboKeywords(niche, keywordCount);
    return { ...res, sourceMode: 'shopee_turbo' };
  }
  if (mode === 'muse') {
    const res = await runStep1MuseKeywords(db, niche, keywordCount);
    return { ...res, sourceMode: res.fallbackUsed ? 'shopee_turbo' : 'muse' };
  }
  // 'hybrid': run Shopee SG Turbo & Muse AI side by side
  const half = Math.max(5, Math.ceil(keywordCount * 0.65));
  const [shRes, museRes] = await Promise.all([
    generateShopeeTurboKeywords(niche, keywordCount).catch(() => ({ keywords: [], elapsedMs: 0, shopeeHintCount: 0 })),
    runStep1MuseKeywords(db, niche, half).catch(() => ({ keywords: [], fallbackUsed: true })),
  ]);
  const merged = [];
  const seen = new Set();
  const museClean = museRes && !museRes.fallbackUsed ? museRes.keywords || [] : [];
  const shClean = shRes?.keywords || [];
  // Interleave Shopee SG real hints + Muse AI creative terms
  const maxLen = Math.max(shClean.length, museClean.length);
  for (let i = 0; i < maxLen && merged.length < keywordCount; i++) {
    for (const cand of [shClean[i], museClean[i]]) {
      if (!cand) continue;
      const low = cand.toLowerCase().trim();
      if (!low || seen.has(low)) continue;
      seen.add(low);
      merged.push(cand.trim());
      if (merged.length >= keywordCount) break;
    }
  }
  if (!merged.length) {
    return generateShopeeTurboKeywords(niche, keywordCount);
  }
  return {
    keywords: merged,
    model: museClean.length ? `hybrid (Shopee SG + ${museRes.model || 'Muse'})` : 'shopee-sg-search-hint-turbo',
    base: 'hybrid',
    fallbackUsed: false,
    sourceMode: 'hybrid',
    shopeeHintCount: shRes?.shopeeHintCount || 0,
    elapsedMs: shRes?.elapsedMs || 0,
  };
}

/**
 * Partition cookie|proxy list into DISJOINT per-worker slices so parallel Step 2 workers NEVER hammer
 * the same Shopee Cookie/Proxy at the exact same millisecond (prevents rate-limit / 90309999 / 418!).
 */
function partitionCookiesForWorker(cookies, workerIdx, totalWorkers = 1) {
  if (!Array.isArray(cookies) || cookies.length <= 1) return cookies || [];
  const wCount = Math.max(1, Number(totalWorkers) || 1);
  if (wCount === 1 || cookies.length < wCount) {
    const shift = workerIdx % cookies.length;
    return shift === 0 ? cookies : [...cookies.slice(shift), ...cookies.slice(0, shift)];
  }
  const own = [];
  for (let i = 0; i < cookies.length; i++) {
    if (i % wCount === workerIdx % wCount) own.push(cookies[i]);
  }
  return own.length ? own : cookies;
}

function hasCaptchaCertCookie(line) {
  return /(?:^|;\s*)AC_CERT_D=[^;\s|]+/i.test(String(line || ''));
}

function extractSpcUFromCookieLine(line) {
  const m = String(line || '').match(/(?:^|;\s*)SPC_U=([^;\s|]+)/i);
  return m && m[1] ? m[1].trim() : 'nick';
}

/**
 * Resolve best Shopee crawl engine & concurrency based on available resources + speed preset.
 */
function resolveShopeeEngineAndConcurrency(resCfg, engineMode = 'auto', speedPreset = 'turbo') {
  const allCrawlCookies = String(resCfg.pools.storefrontPoolText || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('#'));
  // Prefer ONLY proxy-bound cookies when available (Shopee SG enforces exact IP match; stray no-proxy cookies trigger 418!)
  const proxyBoundCrawl = allCrawlCookies.filter((line) => {
    const pipe = line.lastIndexOf('|');
    return pipe > 0 && line.slice(pipe + 1).trim().length > 0;
  });
  // Prioritize Captcha-verified cookies (with AC_CERT_D) ahead of unverified cookies
  const rawCrawlCookies = [...(proxyBoundCrawl.length > 0 ? proxyBoundCrawl : allCrawlCookies)].sort(
    (a, b) => Number(hasCaptchaCertCookie(b)) - Number(hasCaptchaCertCookie(a))
  );
  const rawAffCookies = String(resCfg.pools.affiliatePoolText || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('#'));

  const crawlCookies = rawCrawlCookies.length ? rawCrawlCookies : rawAffCookies;
  const hasPartner = Boolean(resCfg._rawPartnerKey && crawlCookies.length);
  const hasOpenApi = Boolean(resCfg.openApi.appId && resCfg._rawSecret);
  const hasAffPool = resCfg._affEntries.length > 0;

  let engineUsed = '';
  if (engineMode === 'openapi' && hasOpenApi) {
    engineUsed = 'openapi';
  } else if (engineMode === 'partner_api' && hasPartner) {
    engineUsed = 'partner_api';
  } else if (engineMode === 'affiliate_cookie' && hasAffPool) {
    engineUsed = 'affiliate_cookie';
  } else {
    // Auto fastest priority: Verified Shopee Open API (fastest, no cookie needed) -> Viet69 Partner API -> Cookie Affiliate
    if (hasOpenApi && resCfg.openApi.verified) engineUsed = 'openapi';
    else if (hasPartner) engineUsed = 'partner_api';
    else if (hasOpenApi) engineUsed = 'openapi';
    else if (hasAffPool) engineUsed = 'affiliate_cookie';
  }

  if (!engineUsed) {
    throw new Error('Chưa cấu hình API Shopee (Shopee Open API App ID+Secret hoặc Viet69 Partner API + Cookie SG) trong ⚙️ Cài đặt API / Cookie.');
  }

  const preset = SPEED_PRESET_THREADS[speedPreset] || SPEED_PRESET_THREADS.turbo;
  let kwConcurrency = 1;
  if (engineUsed === 'openapi') {
    kwConcurrency = preset.maxKwOpenApi;
  } else if (engineUsed === 'partner_api') {
    // Dynamically scale with Cookie|Proxy count! 2 cookies -> 2, 5 cookies -> 5, 10 cookies -> 10...
    kwConcurrency = Math.min(preset.maxKwPartner, Math.max(1, crawlCookies.length));
  } else {
    kwConcurrency = Math.min(preset.maxKwAff, Math.max(1, resCfg._affEntries.length));
  }

  return {
    engineUsed,
    crawlCookies,
    rawAffCookies,
    kwConcurrency,
    imgConcurrency: preset.imgConcurrency,
    imgBatchSize: preset.imgBatchSize || 8,
    presetLabel: preset.label,
  };
}

/**
 * Fetch products for ONE keyword using the selected Shopee engine.
 * - `openapi`: Parallel 4-page bursts (~0.4s/batch, no cookies!)
 * - `partner_api`: Dedicated rotated cookie slice per worker, auto-scales with cookie pool
 * - `affiliate_cookie`: Parallel page requests across cookie pool
 */
async function fetchOneKeywordProducts({
  engineUsed,
  resCfg,
  crawlCookies,
  rawAffCookies,
  deadCrawlCookies = null,
  kw,
  kwIdx,
  workerIdx,
  partnerMaxProducts,
  agentRun,
  logAgent,
}) {
  if (engineUsed === 'partner_api') {
    const aliveCrawl = deadCrawlCookies
      ? crawlCookies.filter((c) => !deadCrawlCookies.has(c))
      : crawlCookies;
    if (!aliveCrawl.length) {
      const noAliveErr = new Error('Tìm kiếm bị Shopee gate 418 ở SG trên tất cả nick trong bể.');
      noAliveErr.usedCookies = [];
      throw noAliveErr;
    }
    const effectiveWorkers = Math.min(agentRun.kwConcurrency || 1, aliveCrawl.length);
    const workerCookies = partitionCookiesForWorker(aliveCrawl, workerIdx, effectiveWorkers);
    const workerAffCookies = rawAffCookies.length
      ? partitionCookiesForWorker(rawAffCookies, workerIdx, effectiveWorkers)
      : [];
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (agentRun.stopRequested) return [];
      try {
        const sRes = await partnerSearchProducts({
          apiKey: resCfg._rawPartnerKey,
          baseUrl: resCfg.partnerApi.baseUrl,
          country: 'sg',
          keywords: [kw],
          cookies: workerCookies,
          commissionCookies: workerAffCookies,
          maxProducts: partnerMaxProducts,
          sortBy: 'relevancy',
          checkCommission: true,
          onlyWithCommission: true,
        });
        return (sRes.items || []).filter((it) => Number(it.commission_rate) > 0 && it.commission_status !== 'zero');
      } catch (kwErr) {
        kwErr.usedCookies = workerCookies;
        const msg = String(kwErr?.message || '');
        if (/vượt quá giới hạn.*luồng|quá nhiều luồng|rate limit|429/i.test(msg) && attempt < 3) {
          logAgent(`  ⏳ "${kw}" chạm trần luồng API Key → chờ 5.5s tự chạy lại (lần ${attempt}/2)...`, 'warn');
          await sleepInterruptible(5500, () => agentRun.stopRequested);
          continue;
        }
        if (kwErr.isGatewayTimeout || /524|504|abort|timeout/i.test(msg)) {
          logAgent(`  ⚠️ "${kw}" vượt 100s Cloudflare → tự hạ về 150 SP và cào lại...`, 'warn');
          const retryRes = await partnerSearchProducts({
            apiKey: resCfg._rawPartnerKey,
            baseUrl: resCfg.partnerApi.baseUrl,
            country: 'sg',
            keywords: [kw],
            cookies: workerCookies,
            commissionCookies: workerAffCookies,
            maxProducts: 150,
            sortBy: 'relevancy',
            checkCommission: true,
            onlyWithCommission: true,
          });
          return (retryRes.items || []).filter((it) => Number(it.commission_rate) > 0 && it.commission_status !== 'zero');
        }
        throw kwErr;
      }
    }
    return [];
  }

  if (engineUsed === 'openapi') {
    // Turbo Open API: Fetch pages in parallel bursts of 4 pages (200 items/burst in ~0.5s!)
    const allItems = [];
    for (let startPage = 1; startPage <= 12; startPage += 4) {
      if (agentRun.stopRequested) break;
      const pages = [startPage, startPage + 1, startPage + 2, startPage + 3].filter((p) => p <= 12);
      const batchRes = await Promise.all(
        pages.map((page) =>
          queryProductOfferV2({
            appId: resCfg.openApi.appId,
            secret: resCfg._rawSecret,
            endpoint: resCfg.openApi.endpoint,
            keyword: kw,
            sortType: 2,
            page,
            limit: 50,
          }).catch(() => ({ items: [], hasNextPage: false }))
        )
      );
      let anyMore = true;
      for (const q of batchRes) {
        const okPart = (q.items || []).filter((it) => Number(it.commission_rate) > 0);
        allItems.push(...okPart);
        if (!q.hasNextPage || (q.items || []).length < 50) anyMore = false;
      }
      if (!anyMore) break;
    }
    return allItems;
  }

  // affiliate_cookie: fetch 6 pages in 2 fast parallel bursts of 3
  const allItems = [];
  for (let startPage = 0; startPage < 6; startPage += 3) {
    if (agentRun.stopRequested) break;
    const pages = [startPage, startPage + 1, startPage + 2];
    const batchRes = await Promise.all(
      pages.map((page) => {
        const entry = resCfg._affEntries[(kwIdx + page) % resCfg._affEntries.length];
        return callAffiliateOfferListHttp(entry, { keyword: kw, pageOffset: page * 50, pageLimit: 50 }).catch(() => ({
          ok: false,
          items: [],
        }));
      })
    );
    let reachedEnd = false;
    for (const r of batchRes) {
      if (!r.ok) {
        reachedEnd = true;
        continue;
      }
      allItems.push(...(r.items || []).filter((it) => Number(it.commission_rate) > 0));
      if ((r.items || []).length < 50) reachedEnd = true;
    }
    if (reachedEnd) break;
  }
  return allItems;
}

function parseRawAssetResult(first) {
  if (!first || !first.success) return null;
  const rawImgs = Array.isArray(first.product_images) ? first.product_images : [];
  const imgs = rawImgs
    .map((x) => (typeof x === 'string' ? x.trim() : String(x?.url || x?.image || '').trim()))
    .filter(Boolean);
  return {
    ok: true,
    cached: false,
    item_id: String(first.item_id || '').trim(),
    shop_id: String(first.shop_id || '').trim(),
    title: String(first.product_name || '').trim(),
    description: String(first.product_description || '').trim(),
    images: imgs,
  };
}

const NETWORK_DROP_RE = /fetch failed|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|network|socket|undici|terminated/i;

async function sleepInterruptible(ms, shouldStop = null) {
  const step = 250;
  let waited = 0;
  while (waited < ms) {
    if (shouldStop && shouldStop()) return;
    await new Promise((r) => setTimeout(r, Math.min(step, ms - waited)));
    waited += step;
  }
}

/**
 * Step 4 helper: Fetch images & detailed description for 1 product URL via batch-analyze-images API (`delay: 0`, with user cookie).
 * Automatically backs off 3s/6s/10s on brief network drops so Wi-Fi hiccups don't lose items.
 */
async function fetchSingleProductAssets(url, cookieStr = '', maxRetries = 1, shouldStop = null, apiUrl = IMAGE_API_URL) {
  const endpoint = String(apiUrl || IMAGE_API_URL).trim() || IMAGE_API_URL;
  let lastErr = '';
  const netBackoffs = [2500, 5000];
  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    if (shouldStop && shouldStop()) break;
    let isNetErr = false;
    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ urls: [url], cookie: cookieStr || '', delay: 0 }),
        signal: AbortSignal.timeout(45000),
      });
      const data = await resp.json().catch(() => null);
      const first = Array.isArray(data?.results) ? data.results[0] : null;
      const parsed = parseRawAssetResult(first);
      if (parsed) return parsed;
      lastErr = String(first?.error || data?.error || data?.message || `HTTP ${resp.status}`);
    } catch (e) {
      lastErr = String(e.message || e);
      isNetErr = NETWORK_DROP_RE.test(lastErr);
    }
    if (attempt <= maxRetries) {
      const waitMs = isNetErr ? netBackoffs[Math.min(attempt - 1, netBackoffs.length - 1)] : 800 * attempt;
      await sleepInterruptible(waitMs, shouldStop);
    }
  }
  return { ok: false, cached: false, images: [], description: '', title: '', error: lastErr };
}

/**
 * Step 4 BATCH helper: Sends 1–30 URLs per HTTP request using healthy rotated SG cookies against `apiUrl`.
 * Uses generous dynamic timeout (60s–120s for batches, 45s for single-URL fallback) so slower API responses
 * never get prematurely aborted. Tracks per-cookie health to skip bad cookies automatically.
 */
async function fetchBatchProductAssets(
  urls = [],
  cookieList = [''],
  workerIdx = 0,
  shouldStop = null,
  cookieFails = null,
  apiUrl = IMAGE_API_URL
) {
  const endpoint = String(apiUrl || IMAGE_API_URL).trim() || IMAGE_API_URL;
  const out = new Map();
  if (!urls.length) return out;
  const rawCookies = Array.isArray(cookieList) && cookieList.length ? cookieList : [''];
  // Prefer cookies with fewest consecutive failures
  const ordered = [...rawCookies].sort((a, b) => (cookieFails?.get(a) || 0) - (cookieFails?.get(b) || 0));
  const healthyPool = ordered.filter((c) => (cookieFails?.get(c) || 0) < 3);
  const pool = healthyPool.length ? healthyPool : ordered;
  const primaryCookie = pool[workerIdx % pool.length] || '';
  const batchTimeoutMs = Math.min(120000, Math.max(60000, urls.length * 6000));
  const netBackoffs = [2500, 5000];

  for (let attempt = 1; attempt <= 2; attempt++) {
    if (shouldStop && shouldStop()) return out;
    const ck = attempt === 1 ? primaryCookie : pool[(workerIdx + 1) % pool.length] || primaryCookie;
    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ urls, cookie: ck, delay: 0 }),
        signal: AbortSignal.timeout(batchTimeoutMs),
      });
      const data = await resp.json().catch(() => null);
      const results = Array.isArray(data?.results) ? data.results : [];
      let gotAny = 0;
      for (let i = 0; i < results.length; i++) {
        const rec = results[i];
        const u = String(rec?.url || urls[i] || '').trim();
        const parsed = parseRawAssetResult(rec);
        if (u && parsed) {
          out.set(u, parsed);
          gotAny++;
        }
      }
      if (gotAny > 0) {
        if (cookieFails) cookieFails.set(ck, 0);
        break;
      }
      if (cookieFails) cookieFails.set(ck, (cookieFails.get(ck) || 0) + 1);
      // If batch got 0 hits and we have another cookie, retry once with alternate cookie
      if (attempt === 1 && pool.length > 1) continue;
      break;
    } catch (e) {
      const msg = String(e?.message || e);
      if (cookieFails) cookieFails.set(ck, (cookieFails.get(ck) || 0) + 1);
      if (attempt < 2) {
        await sleepInterruptible(NETWORK_DROP_RE.test(msg) ? netBackoffs[0] : 1000, shouldStop);
        continue;
      }
      break;
    }
  }

  // Parallel fast fallback for any remaining missing URLs (capped at 2 concurrent per worker to avoid API overload)
  const missing = urls.filter((u) => !out.has(u));
  if (missing.length > 0 && !(shouldStop && shouldStop())) {
    const altCookie = pool[(workerIdx + 1) % pool.length] || primaryCookie;
    const CHUNK = 2;
    for (let i = 0; i < missing.length; i += CHUNK) {
      if (shouldStop && shouldStop()) break;
      const slice = missing.slice(i, i + CHUNK);
      const settled = await Promise.all(
        slice.map(async (u, idx) => {
          const ck = pool[(workerIdx + 1 + idx) % pool.length] || altCookie;
          const single = await fetchSingleProductAssets(u, ck, 1, shouldStop, endpoint);
          return [u, single];
        })
      );
      for (const [u, res] of settled) {
        out.set(u, res);
      }
    }
  }
  return out;
}

/**
 * Adaptive Rate Limiter (Tự điều tốc thông minh) for Step 4 image-checking API:
 * - Caps cold-start concurrency to <=10 (hard ceiling <=16) even if user enters 64 threads,
 *   preventing DDoS self-throttling against apicheckvideoshopee.videoshopee.com.
 * - Monitors rolling pass rate of recent batches:
 *   - Drops concurrency & adds cooldown pacing if pass rate falls < 72% (or 2 consecutive poor batches).
 *   - Gently ramps concurrency back up & removes cooldown when pass rate stays >= 92% for 5+ batches.
 */
export function createAdaptiveImgThrottle(requestedThreads = 5, logFn = null, opts = {}) {
  const req = Math.min(64, Math.max(1, Number(requestedThreads) || 5));
  const hardCap = Math.min(req, Math.max(1, Number(opts.hardCap) || 16));
  const startLimit = Math.min(req, Math.max(1, Number(opts.startCap) || 10));
  const minLimit = Math.min(req, Math.max(1, Number(opts.minLimit) || 2));
  const downCooldownWindowMs = Number(opts.downCooldownWindowMs ?? 4000);
  const upCooldownWindowMs = Number(opts.upCooldownWindowMs ?? 8000);

  let currentLimit = startLimit;
  let cooldownMs = 0;
  let activeCount = 0;
  let goodStreak = 0;
  let badStreak = 0;
  let lastAdjustAt = 0;
  let throttleDownCount = 0;
  let throttleUpCount = 0;
  const recentBatches = [];
  const waiters = [];

  const pumpWaiters = () => {
    while (waiters.length > 0 && activeCount < currentLimit) {
      const next = waiters.shift();
      next();
    }
  };

  if (req > startLimit && typeof logFn === 'function') {
    logFn(
      `🛡️ Tự điều tốc: bắt đầu ở ${startLimit}/${req} luồng an toàn (trần cứng ${hardCap}) để tránh quá tải API check ảnh — sẽ tự tăng/giảm theo tỷ lệ đậu thực tế.`,
      'info'
    );
  }

  return {
    requested: req,
    hardCap,
    getSnapshot() {
      let sumOk = 0;
      let sumTotal = 0;
      for (const b of recentBatches) {
        sumOk += b.ok;
        sumTotal += b.total;
      }
      return {
        currentLimit,
        cooldownMs,
        activeCount,
        windowRate: sumTotal > 0 ? Math.round((sumOk / sumTotal) * 100) : 100,
        throttleDownCount,
        throttleUpCount,
      };
    },
    async acquire(shouldStop = null) {
      while (activeCount >= currentLimit) {
        if (shouldStop && shouldStop()) return false;
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            const idx = waiters.indexOf(wake);
            if (idx >= 0) waiters.splice(idx, 1);
            resolve();
          }, 300);
          const wake = () => {
            clearTimeout(timer);
            resolve();
          };
          waiters.push(wake);
        });
      }
      if (shouldStop && shouldStop()) return false;
      activeCount++;
      return true;
    },
    release() {
      activeCount = Math.max(0, activeCount - 1);
      pumpWaiters();
    },
    recordBatch(okCount, totalCount, nowTs = Date.now()) {
      const total = Math.max(0, Number(totalCount) || 0);
      if (total <= 0) return this.getSnapshot();
      const ok = Math.min(total, Math.max(0, Number(okCount) || 0));
      recentBatches.push({ ok, total });
      if (recentBatches.length > 10) recentBatches.shift();

      let sumOk = 0;
      let sumTotal = 0;
      for (const b of recentBatches) {
        sumOk += b.ok;
        sumTotal += b.total;
      }
      const batchRate = ok / total;
      const windowRate = sumTotal > 0 ? sumOk / sumTotal : 1;

      if (batchRate < 0.6) {
        badStreak++;
        goodStreak = 0;
      } else if (batchRate >= 0.9) {
        goodStreak++;
        badStreak = 0;
      } else {
        badStreak = 0;
      }

      if (
        batchRate < 0.85 &&
        (badStreak >= 2 || (recentBatches.length >= 3 && windowRate < 0.72)) &&
        nowTs - lastAdjustAt >= downCooldownWindowMs
      ) {
        const nextLimit = Math.max(minLimit, Math.floor(currentLimit * 0.65));
        const nextCooldown = Math.min(2500, cooldownMs === 0 ? 700 : Math.round(cooldownMs * 1.5));
        if (nextLimit !== currentLimit || nextCooldown !== cooldownMs) {
          currentLimit = nextLimit;
          cooldownMs = nextCooldown;
          throttleDownCount++;
          lastAdjustAt = nowTs;
          badStreak = 0;
          if (typeof logFn === 'function') {
            logFn(
              `🐢 Tự điều tốc: tỷ lệ đậu gần đây còn ${Math.round(windowRate * 100)}% → tự hạ xuống ${currentLimit} luồng + giãn nhịp ${cooldownMs}ms để chống rớt link!`,
              'warn'
            );
          }
        }
      } else if (
        goodStreak >= 5 &&
        windowRate >= 0.92 &&
        nowTs - lastAdjustAt >= upCooldownWindowMs &&
        (cooldownMs > 0 || currentLimit < hardCap)
      ) {
        if (cooldownMs > 0) {
          cooldownMs = Math.max(0, cooldownMs - 500);
        } else if (currentLimit < hardCap) {
          currentLimit = Math.min(hardCap, currentLimit + 1);
        }
        throttleUpCount++;
        lastAdjustAt = nowTs;
        goodStreak = 0;
        pumpWaiters();
        if (typeof logFn === 'function') {
          logFn(
            `⚡ Tự tăng tốc: API check ảnh ổn định (${Math.round(windowRate * 100)}% đậu) → nâng lên ${currentLimit} luồng${cooldownMs ? ` · giãn ${cooldownMs}ms` : ''}!`,
            'ok'
          );
        }
      }
      return this.getSnapshot();
    },
  };
}

function formatImagesCell(images, mode = 'first') {
  const arr = (Array.isArray(images) ? images : []).map((u) => String(u || '').trim()).filter(Boolean);
  if (!arr.length) return '';
  if (mode === 'comma') return arr.join(', ');
  if (mode === 'newline') return arr.join('\n');
  return arr[0];
}

function formatEnrichedOutputItem(r) {
  const desc = String(r.desc || '');
  const sc =
    typeof r.video_score === 'number' && r.video_tier
      ? { video_score: r.video_score, video_tier: r.video_tier }
      : computeVideoWinScore({
          price: r.price,
          commission_money: r.commission_money,
          images_count: r.images_count,
          desc_len: desc.length,
        });
  return {
    item_id: String(r.item_id || ''),
    shop_id: String(r.shop_id || ''),
    title: String(r.name || r.title || ''),
    url: String(r.url || ''),
    price: Number(r.price) || 0,
    commission_rate: Number(r.commission_rate) || 0,
    commission_money: Number(r.commission_money) || 0,
    commission_usd: Number(r.commission_usd) || 0,
    images_count: Number(r.images_count) || 1,
    image1: String(r.image1 || ''),
    desc_len: desc.length,
    desc,
    video_score: sc.video_score,
    video_tier: sc.video_tier,
  };
}

/**
 * Launch Autonomous 5-Step AI Agent Pipeline (Turbo Streaming Engine v2 + Auto-Checkpoint & Resume — Per-Workspace Isolated).
 */
export function parseDirectMultiLineKeywords(rawNiche = '') {
  const rawLines = String(rawNiche || '')
    .split(/\r?\n/)
    .map((line) =>
      line
        .trim()
        .replace(/^\s*(?:\d+[.)\-:]|[-*•])\s*/, '')
        .replace(/^["'`]+|["'`]+$/g, '')
        .trim()
    )
    .filter((s) => s.length >= 2);
  if (rawLines.length < 2) return [];
  const seen = new Set();
  const out = [];
  for (const l of rawLines) {
    const low = l.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    out.push(l);
  }
  return out.length >= 2 ? out : [];
}

async function resolveDirectMultiLineKeywords(lines = []) {
  const out = [];
  const seen = new Set();
  const resolved = await Promise.all(
    lines.map(async (line) => {
      if (/^[\x20-\x7E]+$/.test(line)) return line;
      try {
        const en = await translateNicheToEnglish(line);
        return String(en || line).trim() || line;
      } catch (_) {
        return line;
      }
    })
  );
  for (const kw of resolved) {
    const clean = String(kw || '').replace(/\s+/g, ' ').trim();
    const low = clean.toLowerCase();
    if (!clean || seen.has(low)) continue;
    seen.add(low);
    out.push(clean);
  }
  return { keywords: out, model: 'multiline-direct', fallbackUsed: false, multiLineDirect: true };
}

export async function startAgentPipeline(dbOrCtx, opts = {}) {
  const db = dbOrCtx && dbOrCtx.db ? dbOrCtx.db : dbOrCtx;
  const wsPaths = getWorkspacePaths(dbOrCtx && dbOrCtx.workspaceId ? dbOrCtx.workspaceId : opts.workspaceId || 'default');
  const existingRun = getAgentRunSlot(wsPaths.key);
  if (existingRun.status === 'running') {
    return getAgentPipelineState(wsPaths.key);
  }

  const resumeCp =
    opts.resumeFromCheckpoint && typeof opts.resumeFromCheckpoint === 'object' ? opts.resumeFromCheckpoint : null;

  const savedCfg = await getAgentPipelineConfig(db, wsPaths.key);
  const niche = String(opts.niche || resumeCp?.niche || savedCfg.niche || '').trim();
  const manualKeywords = Array.isArray(opts.keywords)
    ? opts.keywords.map((k) => String(k || '').trim()).filter(Boolean)
    : [];
  const resumeKeywords = Array.isArray(resumeCp?.keywords)
    ? resumeCp.keywords.map((k) => String(k || '').trim()).filter(Boolean)
    : [];
  const directMultiLineRaw =
    !resumeKeywords.length && !manualKeywords.length ? parseDirectMultiLineKeywords(niche) : [];
  if (!niche && !manualKeywords.length && !resumeKeywords.length) {
    throw new Error('Vui lòng nhập chủ đề / ngách sản phẩm (niche) cho AI Agent.');
  }

  const keywordCount = Math.max(1, Number(opts.keyword_count ?? opts.keywordCount ?? savedCfg.keywordCount) || 15);
  const rawKwSource = String(opts.keyword_source ?? opts.keywordSource ?? savedCfg.keywordSource ?? 'shopee_turbo').trim();
  const keywordSource = ['shopee_turbo', 'muse', 'hybrid'].includes(rawKwSource) ? rawKwSource : 'shopee_turbo';
  const rawSortBy = String(opts.sort_by ?? opts.sortBy ?? savedCfg.sortBy ?? 'relevancy').trim();
  const sortBy = ['relevancy', 'sales', 'ctime'].includes(rawSortBy) ? rawSortBy : 'relevancy';
  const rawMaxVidOpt = opts.max_videos ?? opts.maxVideos;
  const rawMaxVid =
    rawMaxVidOpt !== undefined && rawMaxVidOpt !== null && String(rawMaxVidOpt).trim() !== ''
      ? Number(rawMaxVidOpt)
      : Number(savedCfg.maxVideos ?? 0);
  // 0 (or empty) = UNLIMITED (export ALL qualified links without capping!)
  const maxVideos = Number.isFinite(rawMaxVid) && rawMaxVid > 0 ? Math.floor(rawMaxVid) : 0;
  const hasExplicitLimit = opts.limit_per_keyword !== undefined || opts.limitPerKeyword !== undefined;
  const rawLimitPerKw = hasExplicitLimit
    ? Number(opts.limit_per_keyword ?? opts.limitPerKeyword)
    : Number(savedCfg.limitPerKeyword ?? 300);
  // 0 = Max (up to 5,000 SP/keyword); default Turbo sweet spot = 300 SP/keyword
  const limitPerKeyword = Number.isFinite(rawLimitPerKw) && rawLimitPerKw > 0 ? Math.floor(rawLimitPerKw) : 0;
  const minUsd = Math.max(0, Number(opts.min_usd ?? opts.minUsd ?? savedCfg.minUsd) || 1.0);
  const usdToSgd = Math.max(0.1, Number(opts.usd_to_sgd ?? opts.usdToSgd ?? savedCfg.usdToSgd) || 1.35);
  const rawMinP = opts.min_price_sgd ?? opts.minPriceSgd;
  const rawMaxP = opts.max_price_sgd ?? opts.maxPriceSgd;
  const minPriceSgd =
    rawMinP !== undefined && rawMinP !== null && String(rawMinP).trim() !== ''
      ? Math.max(0, Number(rawMinP) || 0)
      : Math.max(0, Number(savedCfg.minPriceSgd) || 0);
  const maxPriceSgd =
    rawMaxP !== undefined && rawMaxP !== null && String(rawMaxP).trim() !== ''
      ? Math.max(0, Number(rawMaxP) || 0)
      : Math.max(0, Number(savedCfg.maxPriceSgd) || 0);
  const minSgd = Math.round(minUsd * usdToSgd * 10000) / 10000;
  const imagesMode = ['first', 'comma', 'newline'].includes(opts.images_mode || opts.imagesMode)
    ? opts.images_mode || opts.imagesMode
    : savedCfg.imagesMode || 'first';
  const outputDir = resolveSafeOutputDir(
    opts.output_dir || opts.outputDir || savedCfg.outputDir,
    wsPaths
  );
  const sheetName = String(opts.sheet_name || opts.sheetName || savedCfg.sheetName || 'San pham').trim() || 'San pham';
  const pushToKho = opts.push_to_kho !== undefined ? Boolean(opts.push_to_kho) : false;
  const speedPreset = SPEED_PRESET_THREADS[opts.speed_preset || opts.speedPreset]
    ? opts.speed_preset || opts.speedPreset
    : SPEED_PRESET_THREADS[savedCfg.speedPreset]
    ? savedCfg.speedPreset
    : 'turbo';
  const rawImgThreads = Number(opts.img_concurrency ?? opts.imgConcurrency ?? savedCfg.imgConcurrency ?? 0);
  const customImgConcurrency =
    Number.isFinite(rawImgThreads) && rawImgThreads >= 1 ? Math.min(64, Math.max(1, Math.floor(rawImgThreads))) : 0;
  const rawImgBatch = Number(opts.img_batch_size ?? opts.imgBatchSize ?? savedCfg.imgBatchSize ?? 0);
  const customImgBatchSize =
    Number.isFinite(rawImgBatch) && rawImgBatch >= 1 ? Math.min(30, Math.max(1, Math.floor(rawImgBatch))) : 0;
  const engineMode = ['auto', 'openapi', 'partner_api', 'affiliate_cookie'].includes(opts.engine_mode || opts.engineMode)
    ? opts.engine_mode || opts.engineMode
    : savedCfg.engineMode || 'auto';
  const rawStep4Mode = opts.step4_mode || opts.step4Mode || savedCfg.step4Mode || 'image_api';
  const step4Mode = ['hybrid', 'cdp_direct', 'image_api'].includes(rawStep4Mode) ? rawStep4Mode : 'image_api';
  const cdpBrowsers = Math.min(20, Math.max(1, Number(opts.cdp_browsers ?? opts.cdpBrowsers ?? savedCfg.cdpBrowsers ?? 10) || 10));
  const cdpTabsPerBrowser = Math.min(4, Math.max(1, Number(opts.cdp_tabs ?? opts.cdpTabsPerBrowser ?? savedCfg.cdpTabsPerBrowser ?? 2) || 2));
  const imageApiEndpoints = parseImageApiEndpoints(
    opts.image_api_endpoints ?? opts.imageApiEndpoints ?? savedCfg.imageApiEndpoints
  );
  const appDataDir = (dbOrCtx && dbOrCtx.dataDir) || opts.dataDir || DEFAULT_APP_DATA_DIR;
  const useAssetCache = opts.use_asset_cache !== undefined ? Boolean(opts.use_asset_cache) : savedCfg.useAssetCache !== false;
  const cleanDesc = opts.clean_desc !== undefined ? Boolean(opts.clean_desc) : savedCfg.cleanDesc !== false;
  const blacklistKeywords =
    opts.blacklist_keywords !== undefined || opts.blacklistKeywords !== undefined
      ? parseBlacklistTerms(opts.blacklist_keywords ?? opts.blacklistKeywords)
      : parseBlacklistTerms(savedCfg.blacklistKeywords);
  const blacklistMatchers = compileBlacklistMatchers(blacklistKeywords);
  const noMarkProcessed = Boolean(opts.no_mark_processed);
  const allowDuplicates = Boolean(opts.allow_duplicates);

  const runConfigSnapshot = {
    niche: niche || savedCfg.niche,
    keywordCount,
    keywordSource,
    limitPerKeyword,
    sortBy,
    minUsd,
    usdToSgd,
    minPriceSgd,
    maxPriceSgd,
    maxVideos,
    imagesMode,
    outputDir,
    sheetName,
    pushToKho,
    speedPreset,
    imgConcurrency: customImgConcurrency,
    imgBatchSize: customImgBatchSize,
    engineMode,
    step4Mode,
    cdpBrowsers,
    cdpTabsPerBrowser,
    imageApiEndpoints,
    useAssetCache,
    cleanDesc,
    blacklistKeywords,
    noMarkProcessed,
    allowDuplicates,
  };

  await saveAgentPipelineConfig(db, runConfigSnapshot, wsPaths.key);

  const runId = resumeCp?.runId || 'agent_' + crypto.randomUUID().slice(0, 8);
  const presetInfo = SPEED_PRESET_THREADS[speedPreset] || SPEED_PRESET_THREADS.turbo;
  const step1Name =
    keywordSource === 'muse'
      ? 'Tìm từ khóa (Muse AI)'
      : keywordSource === 'hybrid'
      ? 'Tìm từ khóa (Shopee + Muse)'
      : 'Tìm từ khóa (Shopee SG Turbo)';
  const agentRun = {
    runId,
    status: 'running',
    stopRequested: false,
    niche: niche || manualKeywords.join(', ') || resumeKeywords.join(', '),
    currentStep: 1,
    steps: [
      { num: 1, name: step1Name, status: 'pending', detail: '', startedAt: 0, finishedAt: 0, durationMs: 0 },
      { num: 2, name: 'Tìm sản phẩm & Hoa hồng (Shopee API)', status: 'pending', detail: '', startedAt: 0, finishedAt: 0, durationMs: 0 },
      { num: 3, name: `Lọc Hoa hồng > ${minUsd} USD (${minSgd.toFixed(2)} SGD)`, status: 'pending', detail: '', startedAt: 0, finishedAt: 0, durationMs: 0 },
      { num: 4, name: 'Lấy ảnh & mô tả chi tiết', status: 'pending', detail: '', startedAt: 0, finishedAt: 0, durationMs: 0 },
      { num: 5, name: `Xuất Excel Video AI (sheet "${sheetName}")`, status: 'pending', detail: '', startedAt: 0, finishedAt: 0, durationMs: 0 },
    ],
    batchTiming: {
      searchBatchesDone: 0,
      searchTotalMs: 0,
      searchLastMs: 0,
      commBatchesDone: 0,
      commTotalMs: 0,
      commLastMs: 0,
      imgBatchesDone: 0,
      imgTotalMs: 0,
      imgLastMs: 0,
      imgAvgMs: 0,
      etaMs: 0,
      remainingImgCount: 0,
    },
    keywords: [],
    keywordSource,
    preFilteredSavedCount: 0,
    commCacheHits: 0,
    rawCount: 0,
    qualifiedCount: 0,
    assetsOkCount: 0,
    assetsFailedCount: 0,
    assetsRescuedCount: 0,
    cdpOkCount: 0,
    apiOkCount: 0,
    cdpActiveBrowsers: 0,
    step4Mode,
    imageEndpointsCount: imageApiEndpoints.length,
    rescueTotalCount: 0,
    rescueDoneCount: 0,
    rescueActive: false,
    imgSuccessRate: 100,
    activeImgWorkers: 5,
    throttleCooldownMs: 0,
    exportedCount: 0,
    cacheHits: 0,
    engineUsed: '',
    speedPreset,
    kwConcurrency: 0,
    imgConcurrency: presetInfo.imgConcurrency,
    cookieCount: 0,
    elapsedMs: 0,
    speedPerMin: 0,
    minUsd,
    usdToSgd,
    minSgd,
    outputPath: '',
    latestPath: '',
    outputItems: [],
    logs: [],
    startedAt: Date.now(),
    finishedAt: 0,
    error: '',
  };
  agentRunsByWs.set(wsPaths.key, agentRun);
  hydratedWsSet.add(wsPaths.key);
  const logAgent = (text, level = 'info') => appendAgentLog(agentRun, text, level);
  const setStepStatus = (num, status, detail = '') => updateAgentStepStatus(agentRun, num, status, detail);

  logAgent(
    resumeCp
      ? `♻️ Tiếp tục phiên cào dở (${presetInfo.label}) cho ngách "${agentRun.niche}" | Auto-Checkpoint đang bảo vệ dữ liệu liên tục.`
      : `🚀 AI Agent Turbo bắt đầu (${presetInfo.label}) cho ngách "${agentRun.niche}" | HH > $${minUsd} USD (= S$${minSgd.toFixed(2)}) | Xuất: ${maxVideos > 0 ? maxVideos : 'TỐI ĐA'} · Auto-Checkpoint BẬT.`,
    'info'
  );

  const runnerPromise = (async () => {
    let step4PromiseRef = null;
    let cdpPool = null;
    let saveCheckpointNow = () => ({ saved: false, completedCount: 0, pendingCount: 0, remainingKwCount: 0 });
    let writePartialExcelSafe = () => '';
    let flushPendingCache = async () => {};
    let syncRescuedItemsToState = () => 0;

    try {
      // ---------------------------------------------------------------------
      // BƯỚC 1: CÀO TỪ KHÓA TURBO (Shopee SG search_hint / Muse AI / Lai)
      // ---------------------------------------------------------------------
      setStepStatus(
        1,
        'running',
        resumeCp
          ? 'Đang khôi phục từ khóa & tiến độ từ Checkpoint...'
          : keywordSource === 'muse'
          ? `Đang gọi Muse AI tìm ${keywordCount} từ khóa...`
          : keywordSource === 'hybrid'
          ? `Đang cào song song Shopee SG + Muse AI (${keywordCount} từ khóa)...`
          : `Đang cào ${keywordCount} từ khóa thật Shopee SG Turbo...`
      );
      const [s1OrManual, resCfg, assetCache, commCache] = await Promise.all([
        resumeCp && resumeKeywords.length
          ? Promise.resolve({ keywords: resumeKeywords, model: 'checkpoint' })
          : manualKeywords.length
          ? Promise.resolve({ keywords: manualKeywords, model: 'manual' })
          : directMultiLineRaw.length >= 2
          ? resolveDirectMultiLineKeywords(directMultiLineRaw)
          : runStep1Keywords(db, niche, keywordCount, keywordSource),
        getScraperResources(db),
        useAssetCache ? loadAssetCacheMap(db, wsPaths.key) : Promise.resolve(new Map()),
        loadCommCacheMap(db),
      ]);

      const keywords = s1OrManual.keywords;
      const isMultiLineDirect = Boolean(s1OrManual.multiLineDirect);
      agentRun.keywords = keywords;
      const s1MsLabel = s1OrManual.elapsedMs ? ` trong ${(s1OrManual.elapsedMs / 1000).toFixed(2)}s` : '';
      logAgent(
        resumeCp && resumeKeywords.length
          ? `♻️ Bước 1 khôi phục ${keywords.length} từ khóa từ phiên dở.`
          : manualKeywords.length
          ? `✓ Bước 1 dùng ${keywords.length} từ khóa chỉ định sẵn.`
          : isMultiLineDirect
          ? `⚡ Bước 1 nhận ${keywords.length} dòng từ khóa trực tiếp (mỗi từ khóa chạy 1 luồng riêng) → ${keywords.slice(0, 6).join(', ')}${keywords.length > 6 ? '...' : ''}`
          : s1OrManual.sourceMode === 'shopee_turbo' || s1OrManual.fallbackUsed
          ? `⚡ Bước 1 xong (Shopee SG Turbo${s1MsLabel} · 0 Cookie): ${keywords.length} từ khóa → ${keywords.slice(0, 6).join(', ')}${keywords.length > 6 ? '...' : ''}`
          : `✓ Bước 1 xong (${s1OrManual.model}${s1MsLabel}): ${keywords.length} từ khóa → ${keywords.slice(0, 6).join(', ')}${keywords.length > 6 ? '...' : ''}`,
        'ok'
      );
      setStepStatus(
        1,
        'done',
        isMultiLineDirect
          ? `${keywords.length} dòng từ khóa (1 luồng/từ khóa)`
          : `${keywords.length} từ khóa${s1MsLabel ? ` (${(s1OrManual.elapsedMs / 1000).toFixed(1)}s)` : ''}`
      );
      if (agentRun.stopRequested) throw new Error('Đã dừng theo yêu cầu người dùng.');

      // ---------------------------------------------------------------------
      // CHUẨN BỊ ĐỘNG CƠ TĂNG TỐC CHO STREAMING BƯỚC 2 + BƯỚC 3 + BƯỚC 4
      // ---------------------------------------------------------------------
      const enginePlan = resolveShopeeEngineAndConcurrency(resCfg, engineMode, speedPreset);
      const { engineUsed, crawlCookies, rawAffCookies } = enginePlan;
      // Respect Viet69 Partner API hard limit (<=4 concurrent requests per API key); Open API scales up to 10!
      const kwConcurrency = isMultiLineDirect
        ? engineUsed === 'partner_api'
          ? Math.min(4, Math.max(1, crawlCookies.length), keywords.length)
          : Math.min(keywords.length, Math.max(enginePlan.kwConcurrency, Math.min(keywords.length, 10)))
        : enginePlan.kwConcurrency;
      const imgConcurrency = customImgConcurrency || enginePlan.imgConcurrency;
      const imgBatchSize = customImgBatchSize || enginePlan.imgBatchSize;
      // CRITICAL: NEVER send the user's Shopee SG crawling cookies to `apicheckvideoshopee.videoshopee.com`!
      // videoshopee.com runs from a different server IP — sending proxy-bound cookies there causes instant
      // Shopee IP-mismatch `90309999 / gate 418` poisoning! videoshopee.com works 100% cookie-free (`cookie: ''`).
      const uniqueImgCookies = [''];
      agentRun.engineUsed = engineUsed;
      agentRun.kwConcurrency = kwConcurrency;
      agentRun.imgConcurrency = imgConcurrency;
      agentRun.cookieCount = crawlCookies.length;

      const partnerMaxProducts = limitPerKeyword > 0 ? limitPerKeyword : 'max';

      const processedFileIds = allowDuplicates ? new Set() : loadProcessedIdsFile(wsPaths.processedFile);
      const dbExportedIds = new Set();
      if (!allowDuplicates) {
        try {
          const expRows = await db.all(`SELECT item_id FROM products WHERE region = 'sg' AND COALESCE(exported_at, 0) > 0`);
          for (const r of expRows) dbExportedIds.add(String(r.item_id));
        } catch (_) {}
      }

      // Shared streaming state between Step 2+3 producers and Step 4 consumers
      const seenItemIds = new Set();
      const assetQueue = [];
      const inFlightProducts = new Set();
      const enriched = [];
      const newCacheEntries = [];
      const rawProductsForKho = [];
      const doneKeywords = new Set(Array.isArray(resumeCp?.doneKeywords) ? resumeCp.doneKeywords : []);

      // Hydrate checkpoint items & pending queue when resuming
      if (resumeCp) {
        for (const it of Array.isArray(resumeCp.completedItems) ? resumeCp.completedItems : []) {
          const id = String(it?.item_id || '').trim();
          if (!it?.url || !it?.image1) continue;
          if (id && seenItemIds.has(id)) continue;
          if (id) seenItemIds.add(id);
          enriched.push(it);
        }
        for (const p of Array.isArray(resumeCp.pendingProducts) ? resumeCp.pendingProducts : []) {
          const id = String(p?.item_id || '').trim();
          if (id && seenItemIds.has(id)) continue;
          if (id) seenItemIds.add(id);
          assetQueue.push(p);
        }
      }

      const keywordsToCrawl = keywords.filter((kw) => !doneKeywords.has(kw));
      let kwDoneCount = doneKeywords.size;
      let rawCount = Math.max(Number(resumeCp?.rawCount || 0), enriched.length + assetQueue.length);
      let qualifiedCount = Math.max(Number(resumeCp?.qualifiedCount || 0), enriched.length + assetQueue.length);
      let skippedDup = 0;
      let skippedGift = 0;
      let skippedBlacklist = 0;
      let skippedPrice = 0;
      let skippedLow = 0;
      let doneAssets = enriched.length;
      const failedProducts = [];
      const failedSeenIds = new Set();
      let step2Done = keywordsToCrawl.length === 0;
      let stopProducingEarly = false;
      const targetQueueCap = maxVideos > 0 ? Math.ceil(maxVideos * 1.25) : 0;

      agentRun.rawCount = rawCount;
      agentRun.qualifiedCount = maxVideos > 0 ? Math.min(maxVideos, qualifiedCount) : qualifiedCount;
      agentRun.assetsOkCount = enriched.length;
      agentRun.assetsFailedCount = 0;
      agentRun.assetsRescuedCount = 0;
      agentRun.rescueTotalCount = 0;
      agentRun.rescueDoneCount = 0;
      agentRun.rescueActive = false;
      agentRun.imgSuccessRate = 100;

      let lastCheckpointAt = 0;
      let itemsSinceCheckpoint = 0;
      let lastPartialSavedCount = enriched.length;
      let lastPartialPath = String(resumeCp?.partialExcelPath || '');
      let pausedReason = '';
      let consecutive418Count = 0;

      writePartialExcelSafe = () => {
        if (!enriched.length) return '';
        try {
          fs.mkdirSync(path.dirname(wsPaths.partialExcelFile), { recursive: true });
          const partialBuf = buildImageCheckXlsxBuffer(enriched, { sheetName });
          fs.writeFileSync(wsPaths.partialExcelFile, partialBuf);
          lastPartialPath = wsPaths.partialExcelFile;
          lastPartialSavedCount = enriched.length;
          return wsPaths.partialExcelFile;
        } catch (_) {
          return lastPartialPath;
        }
      };

      syncRescuedItemsToState = () => {
        if (!enriched.length) return 0;
        const formatted = enriched.map((r) => formatEnrichedOutputItem(r));
        formatted.sort(
          (a, b) =>
            (Number(b.video_score) || 0) - (Number(a.video_score) || 0) ||
            (Number(b.commission_money) || 0) - (Number(a.commission_money) || 0)
        );
        agentRun.outputItems = formatted;
        agentRun.exportedCount = formatted.length;
        if (lastPartialPath && fs.existsSync(lastPartialPath)) {
          agentRun.outputPath = lastPartialPath;
        }
        return formatted.length;
      };

      flushPendingCache = async () => {
        if (!newCacheEntries.length) return;
        const slice = newCacheEntries.splice(0, newCacheEntries.length);
        await saveAssetCacheBatch(db, slice).catch(() => {});
      };

      saveCheckpointNow = ({ sync = false } = {}) => {
        const pendingSnap = [];
        const pendingSeen = new Set();
        for (const p of [...inFlightProducts, ...assetQueue, ...failedProducts]) {
          const idKey = String(p?.item_id || p?.url || '').trim();
          if (!idKey || pendingSeen.has(idKey)) continue;
          pendingSeen.add(idKey);
          pendingSnap.push({
            item_id: String(p.item_id || ''),
            shop_id: String(p.shop_id || ''),
            name: String(p.name || ''),
            url: String(p.url || ''),
            image_url: String(p.image_url || ''),
            price: Number(p.price) || 0,
            sold_30d: Number(p.sold_30d) || 0,
            commission_rate: Number(p.commission_rate) || 0,
            commission_money: Number(p.commission_money) || 0,
            commission_usd: Number(p.commission_usd) || 0,
            keyword: String(p.keyword || ''),
          });
        }
        const remainingKws = keywords.filter((kw) => !doneKeywords.has(kw));
        if (!enriched.length && !pendingSnap.length && !remainingKws.length) {
          return { saved: false, completedCount: 0, pendingCount: 0, remainingKwCount: 0 };
        }
        const cpPayload = {
          version: 1,
          runId,
          niche: agentRun.niche,
          keywords,
          doneKeywords: [...doneKeywords],
          remainingKeywords: remainingKws,
          rawCount,
          qualifiedCount,
          completedItems: enriched,
          pendingProducts: pendingSnap,
          partialExcelPath: lastPartialPath,
          pausedReason,
          savedAt: Date.now(),
          config: runConfigSnapshot,
        };
        let ok = true;
        if (sync) {
          ok = writeCheckpointAtomic(wsPaths, cpPayload);
        } else {
          writeCheckpointAtomicAsync(wsPaths, cpPayload);
        }
        lastCheckpointAt = Date.now();
        itemsSinceCheckpoint = 0;
        return {
          saved: ok,
          completedCount: enriched.length,
          pendingCount: pendingSnap.length,
          remainingKwCount: remainingKws.length,
        };
      };

      const maybeSaveCheckpoint = (force = false) => {
        const now = Date.now();
        if (force || itemsSinceCheckpoint >= 16 || now - lastCheckpointAt >= 3500) {
          saveCheckpointNow({ sync: false });
        }
      };

      // Immediately save initial checkpoint after Step 1 so even an early crash preserves all keywords/queue
      saveCheckpointNow({ sync: false });

      const priceRangeNote =
        minPriceSgd > 0 || maxPriceSgd > 0
          ? ` · Lọc giá trước B4: S$${minPriceSgd || 0}–S$${maxPriceSgd || '∞'}`
          : '';
      if (resumeCp) {
        logAgent(
          `♻️ Khôi phục thành công: giữ nguyên ${enriched.length} SP đã có ảnh · còn ${assetQueue.length} SP chờ cào ảnh · ${keywordsToCrawl.length}/${keywords.length} từ khóa chưa xong.`,
          'ok'
        );
      }
      const verifiedCertCount = crawlCookies.filter((c) => hasCaptchaCertCookie(c)).length;
      const certTag =
        engineUsed === 'partner_api' && crawlCookies.length > 0
          ? ` · ${verifiedCertCount}/${crawlCookies.length} nick có AC_CERT_D`
          : '';
      logAgent(
        `⚡ Streaming B2+B3+B4: [${engineUsed}] · ${kwConcurrency} luồng từ khóa (${crawlCookies.length} Cookie|Proxy chia tách độc lập${certTag}) · B4 gom lô ${imgConcurrency}×${imgBatchSize} (không gửi Cookie sang API ảnh → bảo vệ nick 100%)${priceRangeNote} · Cache sẵn: ${assetCache.size.toLocaleString()} SP.`,
        'info'
      );
      if (engineUsed === 'partner_api' && crawlCookies.length > 0 && verifiedCertCount === 0) {
        logAgent(
          `💡 Lưu ý: Bể hiện tại chưa thấy trường AC_CERT_D (chứng chỉ xác minh Captcha Shopee SG). Nếu gặp 418, hãy mở shopee.sg qua đúng Proxy để giải xác minh rồi nạp lại Cookie.`,
          'warn'
        );
      }

      setStepStatus(2, 'running', `${kwDoneCount}/${keywords.length} từ khóa (${engineUsed} · ${kwConcurrency} luồng)`);
      setStepStatus(3, 'running', `Lọc live HH > S$${minSgd.toFixed(2)}${priceRangeNote}...`);
      setStepStatus(
        4,
        'running',
        enriched.length > 0
          ? `${doneAssets}/${qualifiedCount} SP (đã giữ ${enriched.length} SP từ checkpoint)`
          : `Chờ SP đạt chuẩn (${imgConcurrency}×${imgBatchSize} lô + Cookie)...`
      );

      // Lightweight async notifier to wake idle Step 4 workers instantaneously
      let waiters = [];
      const notifyAssetWorkers = () => {
        if (!waiters.length) return;
        const list = waiters;
        waiters = [];
        for (const resolve of list) resolve();
      };
      const waitForQueueOrEnd = () =>
        new Promise((resolve) => {
          if (assetQueue.length > 0 || step2Done || agentRun.stopRequested) return resolve();
          waiters.push(resolve);
        });

      const popBestAssetBatch = (maxCount) => {
        if (!assetQueue.length) return [];
        assetQueue.sort((a, b) => (Number(b.commission_money) || 0) - (Number(a.commission_money) || 0));
        return assetQueue.splice(0, Math.min(maxCount, assetQueue.length));
      };

      let cacheFlushCounter = 0;
      const imgCookieFails = new Map();
      const useImageApiEngine = step4Mode === 'hybrid' || step4Mode === 'image_api';
      const useCdpEngine = step4Mode === 'hybrid' || step4Mode === 'cdp_direct';

      // Independent adaptive throttle per Image API endpoint so multiple endpoints scale linearly!
      const perEndpointReqThreads = Math.max(1, Math.ceil(imgConcurrency / imageApiEndpoints.length));
      const endpointThrottles = imageApiEndpoints.map((epUrl, epIdx) => ({
        epUrl,
        epIdx,
        throttle: createAdaptiveImgThrottle(
          perEndpointReqThreads,
          epIdx === 0 ? logAgent : null,
          { startCap: Math.min(perEndpointReqThreads, 10), hardCap: Math.min(perEndpointReqThreads, 16) }
        ),
      }));

      const getTotalActiveApiWorkers = () =>
        endpointThrottles.reduce((sum, e) => sum + e.throttle.getSnapshot().currentLimit, 0);

      agentRun.activeImgWorkers = useImageApiEngine ? getTotalActiveApiWorkers() : 0;
      agentRun.throttleCooldownMs = 0;

      const updateStep4StatsAndCard = () => {
        const attempted = Math.max(doneAssets, enriched.length + agentRun.assetsFailedCount);
        agentRun.assetsOkCount = enriched.length;
        agentRun.imgSuccessRate = attempted > 0 ? Math.round((enriched.length / attempted) * 100) : 100;
        const activeApi = useImageApiEngine ? getTotalActiveApiWorkers() : 0;
        const activeCdp = cdpPool ? cdpPool.getActiveSlots().length : 0;
        agentRun.cdpActiveBrowsers = activeCdp;
        agentRun.activeImgWorkers = activeApi + activeCdp * cdpTabsPerBrowser;
        agentRun.throttleCooldownMs = endpointThrottles[0]?.throttle.getSnapshot().cooldownMs || 0;
        refreshRunSpeedMetrics(agentRun, enriched.length);
        const failPart = agentRun.assetsFailedCount > 0 ? ` · ${agentRun.assetsFailedCount} rớt` : '';
        const engPart =
          agentRun.cdpOkCount > 0 && agentRun.apiOkCount > 0
            ? ` · CDP:${agentRun.cdpOkCount} + API:${agentRun.apiOkCount}`
            : agentRun.cdpOkCount > 0
            ? ` · CDP:${agentRun.cdpOkCount}`
            : '';
        const cachePart = agentRun.cacheHits ? ` · ${agentRun.cacheHits} cache` : '';
        setStepStatus(
          4,
          'running',
          `${enriched.length}/${qualifiedCount} đậu${failPart} (${agentRun.imgSuccessRate}% · ${agentRun.speedPerMin} SP/phút${engPart}${cachePart})`
        );
      };

      const recordSingleProductOutcome = (prod, asset, url, parsed, itemIdKey, sourceTag = 'api') => {
        if (asset && asset.ok && asset.images.length > 0 && itemIdKey && !asset.cached) {
          const cacheObj = {
            ok: true,
            cached: true,
            item_id: itemIdKey,
            shop_id: asset.shop_id || prod.shop_id || parsed.shop_id || '',
            title: asset.title || prod.name || '',
            images: asset.images,
            description: asset.description || '',
          };
          assetCache.set(itemIdKey, cacheObj);
          newCacheEntries.push(cacheObj);
          cacheFlushCounter++;
        }

        inFlightProducts.delete(prod);
        doneAssets++;
        itemsSinceCheckpoint++;

        const finalImages = asset?.images?.length ? asset.images : prod.image_url ? [prod.image_url] : [];
        const finalTitle = asset?.title || prod.name || '';
        const rawDescText = asset?.description || '';
        const finalDesc = cleanDesc ? cleanDescriptionForVideoAI(rawDescText, finalTitle) : rawDescText;
        const finalShopId = asset?.shop_id || prod.shop_id || parsed.shop_id || '';
        const finalItemId = String(prod.item_id || asset?.item_id || parsed.item_id || '');
        const image1 = formatImagesCell(finalImages, imagesMode);

        if (url && image1) {
          if (asset?.cached) agentRun.cacheHits++;
          else if (sourceTag === 'cdp') agentRun.cdpOkCount++;
          else agentRun.apiOkCount++;
          enriched.push({
            url,
            item_id: finalItemId,
            shop_id: finalShopId,
            name: finalTitle,
            price: prod.price,
            commission_rate: prod.commission_rate,
            commission_money: prod.commission_money,
            commission_usd: prod.commission_usd,
            image1,
            images_count: finalImages.length,
            desc: finalDesc,
            asset_ok: Boolean(asset?.ok),
            cached: Boolean(asset?.cached),
          });
          agentRun.assetsOkCount = enriched.length;
          return true;
        }
        agentRun.assetsFailedCount++;
        const failKey = finalItemId || url;
        if (failKey && !failedSeenIds.has(failKey)) {
          failedSeenIds.add(failKey);
          failedProducts.push(prod);
        }
        return false;
      };

      // ---- ENGINE B: MULTI-ENDPOINT IMAGE API CONSUMERS (ADAPTIVE THROTTLE PER ENDPOINT) ----
      const assetWorker = async (workerIdx, epEntry) => {
        const { epUrl, throttle: epThrottle } = epEntry;
        if (workerIdx > 0) await sleepInterruptible(workerIdx * 240, () => agentRun.stopRequested);
        while (!agentRun.stopRequested) {
          if (maxVideos > 0 && agentRun.assetsOkCount >= maxVideos) {
            break;
          }
          const acquired = await epThrottle.acquire(() => agentRun.stopRequested);
          if (!acquired) break;

          let released = false;
          const safeRelease = () => {
            if (!released) {
              released = true;
              epThrottle.release();
            }
          };

          let batchProds = [];
          try {
            batchProds = popBestAssetBatch(imgBatchSize);
            if (!batchProds.length) {
              safeRelease();
              if (step2Done) break;
              await waitForQueueOrEnd();
              continue;
            }

            const thSnap = epThrottle.getSnapshot();
            if (thSnap.cooldownMs > 0) {
              await sleepInterruptible(thSnap.cooldownMs, () => agentRun.stopRequested);
              if (agentRun.stopRequested) {
                for (const p of batchProds) assetQueue.unshift(p);
                break;
              }
            }

            for (const p of batchProds) inFlightProducts.add(p);
            const imgBatchT0 = Date.now();

            const prepared = batchProds.map((prod) => {
              const url = String(prod.url || (prod.shop_id ? `https://shopee.sg/product/${prod.shop_id}/${prod.item_id}` : '')).trim();
              const parsed = extractShopAndItemFromUrl(url);
              const itemIdKey = String(prod.item_id || parsed.item_id || '');
              const cachedAsset = useAssetCache && itemIdKey ? assetCache.get(itemIdKey) : null;
              return { prod, url, parsed, itemIdKey, cachedAsset };
            });

            const toFetchUrls = prepared.filter((p) => !p.cachedAsset && p.url).map((p) => p.url);
            const fetchedMap = toFetchUrls.length
              ? await fetchBatchProductAssets(
                  toFetchUrls,
                  uniqueImgCookies.length ? uniqueImgCookies : [''],
                  workerIdx,
                  () => agentRun.stopRequested,
                  imgCookieFails,
                  epUrl
                )
              : new Map();

            let batchDoneCount = 0;
            let batchOkCount = 0;
            let batchNetAttempted = 0;
            let batchNetOk = 0;
            let batchFailCount = 0;

            for (const entry of prepared) {
              if (agentRun.stopRequested) break;
              const { prod, url, parsed, itemIdKey, cachedAsset } = entry;
              let asset = cachedAsset;
              if (!asset) {
                batchNetAttempted++;
                asset = fetchedMap.get(url) || { ok: false, cached: false, images: [], description: '', title: '' };
                if (asset.ok && asset.images.length > 0) batchNetOk++;
              }
              batchDoneCount++;
              const passed = recordSingleProductOutcome(prod, asset, url, parsed, itemIdKey, 'api');
              if (passed) batchOkCount++;
              else batchFailCount++;
            }

            if (batchNetAttempted > 0) {
              epThrottle.recordBatch(batchNetOk, batchNetAttempted);
            }

            if (cacheFlushCounter >= 32 && newCacheEntries.length > 0) {
              cacheFlushCounter = 0;
              flushPendingCache().catch(() => {});
            }
            if (enriched.length - lastPartialSavedCount >= 50) {
              writePartialExcelSafe();
            }
            const imgBatchElapsedMs = Math.max(10, Date.now() - imgBatchT0);
            if (batchDoneCount > 0 && agentRun.batchTiming) {
              agentRun.batchTiming.imgBatchesDone++;
              agentRun.batchTiming.imgTotalMs += imgBatchElapsedMs;
              agentRun.batchTiming.imgLastMs = imgBatchElapsedMs;
              agentRun.batchTiming.imgAvgMs = Math.round(
                agentRun.batchTiming.imgTotalMs / agentRun.batchTiming.imgBatchesDone
              );
              agentRun.batchTiming.remainingImgCount = assetQueue.length + inFlightProducts.size;
            }
            maybeSaveCheckpoint(false);
            updateStep4StatsAndCard();

            if (batchDoneCount > 0) {
              const epLabel = imageApiEndpoints.length > 1 ? ` [Node #${epEntry.epIdx + 1}]` : '';
              const bTimeStr = (imgBatchElapsedMs / 1000).toFixed(1) + 's';
              const avgTimeStr =
                agentRun.batchTiming?.imgAvgMs > 0
                  ? ` · TB ${(agentRun.batchTiming.imgAvgMs / 1000).toFixed(1)}s/lô`
                  : '';
              if (batchFailCount > 0) {
                logAgent(
                  `  [B4${epLabel} ${doneAssets}/${qualifiedCount}] ⚠️ Lô ${batchOkCount}/${batchDoneCount} SP đậu trong ${bTimeStr}${avgTimeStr} · ${batchFailCount} rớt (đưa vào Đợt 2 cứu) · Tổng ${enriched.length} đậu (${agentRun.imgSuccessRate}%)`,
                  'warn'
                );
              } else {
                logAgent(
                  `  [B4${epLabel} ${doneAssets}/${qualifiedCount}] ✓ Lô ${batchOkCount}/${batchDoneCount} SP đậu trong ${bTimeStr}${avgTimeStr} · Tổng ${enriched.length} đậu (${agentRun.imgSuccessRate}% · ${agentRun.speedPerMin} SP/phút · 💾 đã lưu tạm)`,
                  'ok'
                );
              }
            }
          } finally {
            safeRelease();
          }
        }
      };

      // ---- ENGINE A: DIRECT CHROME CDP PDP INTERCEPTOR POOL (COOKIE + PROXY PERSISTENT PROFILES) ----
      const startCdpStep4Workers = async () => {
        if (!useCdpEngine) return;
        try {
          const savedAccounts = await listShopeeAccounts(db).catch(() => []);
          const cdpAccounts = savedAccounts.filter((a) => a.has_cookie && a.cookie_header);
          if (!cdpAccounts.length) {
            if (step4Mode === 'cdp_direct') {
              logAgent('⚠️ Chưa có tài khoản trong Quản lý Tài khoản Shopee SG để chạy CDP trực tiếp — tự dùng API Check Ảnh.', 'warn');
            }
            return;
          }
          cdpPool = new ShopeeCdpPdpPool({
            accounts: cdpAccounts,
            dataDir: appDataDir,
            maxBrowsers: cdpBrowsers,
            tabsPerBrowser: cdpTabsPerBrowser,
            logFn: logAgent,
          });
          const boot = await cdpPool.init();
          agentRun.cdpActiveBrowsers = boot.started;
          if (!boot.started) return;
          logAgent(
            `🌐 Động cơ CDP Trực Tiếp đã khởi động: ${boot.started} trình duyệt (${boot.totalTabs} tab song song · chặn ảnh/CSS · gắn đúng Proxy từng nick)!`,
            'ok'
          );

          const runners = cdpPool.getAllTabRunners();
          await Promise.all(
            runners.map(async ({ slot, tab }) => {
              while (!agentRun.stopRequested && !slot.disabled) {
                if (maxVideos > 0 && agentRun.assetsOkCount >= maxVideos) break;
                const popped = popBestAssetBatch(1);
                if (!popped.length) {
                  if (step2Done) break;
                  await waitForQueueOrEnd();
                  continue;
                }
                const prod = popped[0];
                inFlightProducts.add(prod);
                const url = String(prod.url || (prod.shop_id ? `https://shopee.sg/product/${prod.shop_id}/${prod.item_id}` : '')).trim();
                const parsed = extractShopAndItemFromUrl(url);
                const itemIdKey = String(prod.item_id || parsed.item_id || '');
                const cachedAsset = useAssetCache && itemIdKey ? assetCache.get(itemIdKey) : null;

                let asset = cachedAsset;
                if (!asset && url) {
                  asset = await slot.fetchProductOnTab(
                    tab,
                    url,
                    { item_id: itemIdKey, shop_id: prod.shop_id || parsed.shop_id, title: prod.name },
                    12000
                  );
                }

                // In hybrid mode, if CDP failed/timed out/blocked on an item, ALWAYS hand it right back
                // to `assetQueue` so Image API completes it in Wave 1 with zero speed penalty!
                if ((!asset || !asset.ok) && useImageApiEngine && !agentRun.stopRequested) {
                  inFlightProducts.delete(prod);
                  assetQueue.push(prod);
                  notifyAssetWorkers();
                  // If 3+ CDP browsers got blocked with 0 successes, stop CDP pool early to avoid queue drag
                  const disabledCount = cdpPool ? cdpPool.slots.filter((s) => s.disabled).length : 0;
                  if (disabledCount >= 3 && agentRun.cdpOkCount === 0 && cdpPool) {
                    for (const s of cdpPool.slots) s.disabled = true;
                  }
                  continue;
                }

                recordSingleProductOutcome(prod, asset || { ok: false, images: [] }, url, parsed, itemIdKey, 'cdp');

                if (cacheFlushCounter >= 24 && newCacheEntries.length > 0) {
                  cacheFlushCounter = 0;
                  flushPendingCache().catch(() => {});
                }
                if (enriched.length - lastPartialSavedCount >= 50) {
                  writePartialExcelSafe();
                }
                maybeSaveCheckpoint(false);
                updateStep4StatsAndCard();
              }
            })
          );
        } catch (cdpErr) {
          logAgent(`⚠️ Động cơ CDP Trực Tiếp tạm dừng: ${cdpErr?.message || cdpErr}`, 'warn');
        } finally {
          if (cdpPool) {
            await cdpPool.closeAll().catch(() => {});
            agentRun.cdpActiveBrowsers = 0;
          }
        }
      };

      const step4Promises = [];
      if (useImageApiEngine) {
        let globalWIdx = 0;
        for (const epEntry of endpointThrottles) {
          const poolSize = epEntry.throttle.hardCap;
          for (let i = 0; i < poolSize; i++) {
            const idx = globalWIdx++;
            step4Promises.push(assetWorker(idx, epEntry));
          }
        }
      }
      if (useCdpEngine) {
        step4Promises.push(startCdpStep4Workers());
      }
      if (!step4Promises.length) {
        // Safety net: always have at least 1 Image API pool if neither was configured
        for (let i = 0; i < endpointThrottles[0].throttle.hardCap; i++) {
          step4Promises.push(assetWorker(i, endpointThrottles[0]));
        }
      }
      step4PromiseRef = Promise.all(step4Promises);

      // ---- STEP 2 + STEP 3 STREAMING PRODUCERS ----
      // For `partner_api`: 3-Phase Turbo Split Pipeline (Phase 2A Multi-Keyword Fast Search -> Phase 2B 0ms Pre-Filter + 24h SQLite Comm Cache -> Phase 2C Large-Batch check-commission)
      // coordinated by a single shared PartnerKeySemaphore(<=4) so 1 API Key runs at 100% saturation with ZERO 4-thread limit errors & ZERO 524 timeouts!
      const deadCrawlCookies = new Set();
      let preFilteredSavedCount = 0;
      let commCacheHits = 0;
      let rawSearchLinksCount = 0;
      const pendingCommCacheWrites = [];

      const flushPendingCommCache = async () => {
        if (!pendingCommCacheWrites.length) return;
        const slice = pendingCommCacheWrites.splice(0, pendingCommCacheWrites.length);
        await saveCommCacheBatch(db, slice).catch(() => {});
      };

      const emitQualifiedOrSkip = (p, sourceKw = '') => {
        const price = Number(p.price) || 0;
        const rate = Number(p.commission_rate) || 0;
        const commSgd =
          Number(p.commission_money) > 0
            ? Number(p.commission_money)
            : price > 0 && rate > 0
            ? Math.round(price * (rate / 100) * 100) / 100
            : 0;
        if (commSgd <= minSgd) {
          skippedLow++;
          return false;
        }
        qualifiedCount++;
        assetQueue.push({
          ...p,
          keyword: p.keyword || sourceKw || '',
          commission_money: Math.round(commSgd * 100) / 100,
          commission_usd: Math.round((commSgd / usdToSgd) * 100) / 100,
        });
        return true;
      };

      const activeKwWorkers = Math.min(kwConcurrency, keywordsToCrawl.length);

      if (engineUsed === 'partner_api' && keywordsToCrawl.length > 0) {
        const keyCap = Math.min(4, Math.max(1, crawlCookies.length));
        const partnerSem = createPartnerKeySemaphore(keyCap);
        const kwBatchSize =
          partnerMaxProducts === 'max' || Number(partnerMaxProducts) >= 500
            ? 1
            : Number(partnerMaxProducts) >= 200
            ? 2
            : 3;
        const COMM_BATCH_SIZE = 90;
        // Conservative mathematical floor: even at 45% commission, items priced below minSgd/0.45 cannot pass Step 3!
        const minFeasiblePriceSgd = minSgd > 0 ? Math.round((minSgd / 0.45) * 100) / 100 : 0;

        const searchBatchQueue = [];
        for (let idx = 0; idx < keywordsToCrawl.length; idx += kwBatchSize) {
          searchBatchQueue.push({
            kws: keywordsToCrawl.slice(idx, idx + kwBatchSize),
            retries: 0,
          });
        }

        const commPendingQueue = [];
        let oldestCommQueuedAt = 0;
        let searchPhaseDone = false;
        let inFlightSearchCount = 0;
        let commCheckedTotal = 0;
        let commWaiters = [];

        const notifyCommWorkers = () => {
          if (!commWaiters.length) return;
          const list = commWaiters;
          commWaiters = [];
          for (const resolve of list) resolve();
        };
        const waitForCommQueue = (timeoutMs = 1500) =>
          new Promise((resolve) => {
            if (commPendingQueue.length >= COMM_BATCH_SIZE || searchPhaseDone || agentRun.stopRequested || stopProducingEarly) {
              return resolve();
            }
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              clearTimeout(tm);
              resolve();
            };
            const tm = setTimeout(finish, timeoutMs);
            commWaiters.push(finish);
          });

        const updateTurboStep2And3Cards = () => {
          agentRun.rawCount = rawCount;
          agentRun.preFilteredSavedCount = preFilteredSavedCount;
          agentRun.commCacheHits = commCacheHits;
          agentRun.qualifiedCount = maxVideos > 0 ? Math.min(maxVideos, qualifiedCount) : qualifiedCount;
          const savedPart = preFilteredSavedCount > 0 ? ` · cắt ${preFilteredSavedCount} rác trước HH` : '';
          const cachePart = commCacheHits > 0 ? ` · ${commCacheHits} cache HH` : '';
          setStepStatus(
            2,
            'running',
            `${kwDoneCount}/${keywords.length} từ khóa · ${rawSearchLinksCount} link${savedPart}${cachePart}`
          );
          setStepStatus(
            3,
            'running',
            `${qualifiedCount} SP đạt > $${minUsd} USD (đã check HH: ${commCheckedTotal + commCacheHits} · đẩy sang B4)`
          );
        };

        logAgent(
          `🔥 Chế độ Cào Link Sản Phẩm Turbo 3 Pha (1 Key · Semaphore ${keyCap} khe): Pha 2A gom ${kwBatchSize} từ khóa/lô (${partnerMaxProducts === 'max' ? 'Max' : partnerMaxProducts} SP/từ khóa · sort=${sortBy}) → Pha 2B tiền lọc 0ms (giá sàn S$${minFeasiblePriceSgd.toFixed(2)} + Cache HH 24h sẵn ${commCache.size.toLocaleString()} SP) → Pha 2C batch Check HH ${COMM_BATCH_SIZE} SP/lô.`,
          'info'
        );

        // ---- PHASE 2C WORKERS: Large-Batch check-commission (high-priority slots on shared 4-slot semaphore) ----
        const runCommBatchWorker = async (commWorkerIdx) => {
          while (!agentRun.stopRequested && !stopProducingEarly) {
            const enoughFull = commPendingQueue.length >= COMM_BATCH_SIZE;
            const enoughEarly =
              commPendingQueue.length >= 30 && oldestCommQueuedAt > 0 && Date.now() - oldestCommQueuedAt >= 2500;
            const drainTail = searchPhaseDone && commPendingQueue.length > 0;

            if (!enoughFull && !enoughEarly && !drainTail) {
              if (searchPhaseDone) break;
              await waitForCommQueue(1200);
              continue;
            }

            const batch = commPendingQueue.splice(0, Math.min(COMM_BATCH_SIZE, commPendingQueue.length));
            if (!batch.length) continue;
            if (!commPendingQueue.length) oldestCommQueuedAt = 0;

            const commCookiePool = rawAffCookies.length
              ? rawAffCookies
              : crawlCookies.filter((c) => !deadCrawlCookies.has(c));
            if (!commCookiePool.length) {
              // Put batch back so remaining keywords can be preserved in checkpoint
              commPendingQueue.unshift(...batch);
              break;
            }
            const effCommWorkers = Math.min(keyCap, commCookiePool.length);
            const commSlice = partitionCookiesForWorker(commCookiePool, commWorkerIdx, effCommWorkers);
            const priceByItemId = new Map(batch.map((p) => [String(p.item_id), Number(p.price) || 0]));

            let commRes = null;
            let commErr = null;
            const commBatchT0 = Date.now();
            for (let attempt = 1; attempt <= 3; attempt++) {
              if (agentRun.stopRequested || stopProducingEarly) break;
              await partnerSem.acquire(true);
              try {
                commRes = await partnerCheckCommission({
                  apiKey: resCfg._rawPartnerKey,
                  baseUrl: resCfg.partnerApi.baseUrl,
                  country: 'sg',
                  items: batch.map((p) => ({ shop_id: p.shop_id, item_id: p.item_id })),
                  cookies: commSlice,
                  priceByItemId,
                });
                commErr = null;
                break;
              } catch (e) {
                commErr = e;
                const msg = String(e?.message || e);
                if (/vượt quá giới hạn.*luồng|quá nhiều luồng|rate limit|429/i.test(msg) && attempt < 3) {
                  await sleepInterruptible(5500, () => agentRun.stopRequested);
                  continue;
                }
                break;
              } finally {
                partnerSem.release();
              }
            }

            if (commErr) {
              const msg = String(commErr?.message || commErr);
              const is418 = /gate\s*418|http\s*418|418\s+ở\s+sg|90309999|captcha/i.test(msg);
              if (is418 && !rawAffCookies.length) {
                for (const fc of commSlice) deadCrawlCookies.add(fc);
                const remAlive = crawlCookies.filter((c) => !deadCrawlCookies.has(c));
                if (remAlive.length > 0) {
                  commPendingQueue.push(...batch);
                  notifyCommWorkers();
                  logAgent(
                    `  🛡️ [Pha 2C] Nick [${commSlice.map((c) => extractSpcUFromCookieLine(c)).join(', ')}] dính 418 khi check HH → cách ly, chuyển lô ${batch.length} SP sang ${remAlive.length} nick sống!`,
                    'warn'
                  );
                  continue;
                }
                // All cookies dead -> roll back unfinished batch keywords into checkpoint & pause
                for (const p of batch) {
                  if (p.keyword) doneKeywords.delete(p.keyword);
                }
                kwDoneCount = doneKeywords.size;
                if (!pausedReason) {
                  pausedReason = 'shopee_418';
                  agentRun.stopRequested = true;
                  stopProducingEarly = true;
                  logAgent(
                    '🛑 Tất cả Cookie|Proxy trong bể đều dính Shopee SG gate 418 ở Pha 2C → tự động tạm dừng & lưu Checkpoint!',
                    'err'
                  );
                }
                break;
              }
              logAgent(`  ⚠️ [Pha 2C] Lỗi check HH lô ${batch.length} SP: ${msg}`, 'warn');
              continue;
            }

            if (!commRes) continue;
            const rMap = commRes.resultMap || new Map();
            let batchWithComm = 0;
            let batchQualified = 0;
            const cacheEntries = [];

            for (const p of batch) {
              const id = String(p.item_id);
              const hit = rMap.get(id);
              const rate = Number(hit?.commission_rate || 0);
              const sellerRate = Number(hit?.seller_commission_rate || 0);
              const shopeeRate = Number(hit?.shopee_commission_rate || 0);
              const offerLink = String(hit?.offer_link || p.offer_link || '');
              const price = Number(p.price) || Number(hit?.price) || 0;
              const commMoney =
                Number(hit?.commission_money) > 0
                  ? Number(hit.commission_money)
                  : price > 0 && rate > 0
                  ? Math.round(price * (rate / 100) * 100) / 100
                  : 0;

              commCheckedTotal++;
              const cacheObj = {
                item_id: id,
                shop_id: p.shop_id || hit?.shop_id || '',
                commission_rate: rate,
                seller_commission_rate: sellerRate,
                shopee_commission_rate: shopeeRate,
                offer_link: offerLink,
                updated_at: Date.now(),
              };
              commCache.set(id, cacheObj);
              cacheEntries.push(cacheObj);

              if (rate > 0) {
                batchWithComm++;
                rawCount++;
                const merged = {
                  ...p,
                  price,
                  shop_name: p.shop_name || hit?.shop_name || '',
                  commission_rate: rate,
                  seller_commission_rate: sellerRate,
                  shopee_commission_rate: shopeeRate,
                  commission_money: commMoney,
                  commission_status: 'ok',
                  offer_link: offerLink,
                };
                if (emitQualifiedOrSkip(merged, p.keyword)) {
                  batchQualified++;
                }
              } else {
                skippedLow++;
              }
            }

            if (cacheEntries.length) {
              pendingCommCacheWrites.push(...cacheEntries);
              if (pendingCommCacheWrites.length >= 120) {
                flushPendingCommCache().catch(() => {});
              }
            }
            const commElapsedMs = Math.max(10, Date.now() - commBatchT0);
            if (agentRun.batchTiming) {
              agentRun.batchTiming.commBatchesDone++;
              agentRun.batchTiming.commTotalMs += commElapsedMs;
              agentRun.batchTiming.commLastMs = commElapsedMs;
            }
            if (batchQualified > 0) {
              notifyAssetWorkers();
            }
            maybeSaveCheckpoint(true);
            updateTurboStep2And3Cards();

            logAgent(
              `  💰 [Pha 2C] Check HH lô ${batch.length} SP sạch xong trong ${(commElapsedMs / 1000).toFixed(1)}s → ${batchWithComm} có HH · +${batchQualified} đạt > $${minUsd} USD (đẩy thẳng sang B4)`,
              'ok'
            );

            if (targetQueueCap > 0 && qualifiedCount >= targetQueueCap) {
              stopProducingEarly = true;
              logAgent(`⚡ Đã đủ ${qualifiedCount} SP đạt chuẩn (vượt mức cần xuất ${maxVideos} SP) → kết thúc sớm Bước 2!`, 'ok');
              break;
            }
          }
        };

        // ---- PHASE 2A + 2B WORKERS: Multi-Keyword Fast Search (checkCommission: false) + 0ms RAM Pre-Filter ----
        const runSearchBatchWorker = async (workerIdx) => {
          while (!agentRun.stopRequested && !stopProducingEarly) {
            const aliveNow = crawlCookies.filter((c) => !deadCrawlCookies.has(c));
            if (aliveNow.length === 0) break;
            if (workerIdx >= aliveNow.length) break;

            const task = searchBatchQueue.shift();
            if (!task) {
              if (inFlightSearchCount > 0) {
                await sleepInterruptible(150, () => agentRun.stopRequested);
                continue;
              }
              break;
            }

            const { kws: batchKws, retries } = task;
            const effSearchWorkers = Math.min(keyCap, aliveNow.length);
            const workerCookies = partitionCookiesForWorker(aliveNow, workerIdx, effSearchWorkers);
            const kwLabel = batchKws.length > 1 ? `${batchKws.length} từ khóa (${batchKws.join(', ')})` : `"${batchKws[0]}"`;
            logAgent(`  [Pha 2A · luồng #${workerIdx + 1}] Quét nhanh ${kwLabel}...`, 'info');

            let searchItems = [];
            let netFailed = false;
            let hit418Gate = false;
            const searchBatchT0 = Date.now();
            inFlightSearchCount++;
            try {
              for (let attempt = 1; attempt <= 3; attempt++) {
                if (agentRun.stopRequested || stopProducingEarly) break;
                await partnerSem.acquire(false);
                try {
                  const sRes = await partnerSearchProducts({
                    apiKey: resCfg._rawPartnerKey,
                    baseUrl: resCfg.partnerApi.baseUrl,
                    country: 'sg',
                    keywords: batchKws,
                    cookies: workerCookies,
                    maxProducts: partnerMaxProducts,
                    sortBy,
                    checkCommission: false,
                    onlyWithCommission: false,
                  });
                  searchItems = sRes.items || [];
                  consecutive418Count = 0;
                  break;
                } catch (kwErr) {
                  kwErr.usedCookies = workerCookies;
                  const msg = String(kwErr?.message || '');
                  if (/vượt quá giới hạn.*luồng|quá nhiều luồng|rate limit|429/i.test(msg) && attempt < 3) {
                    logAgent(`  ⏳ [Pha 2A] Chạm trần luồng API Key → chờ 5.5s tự chạy lại (lần ${attempt}/2)...`, 'warn');
                    await sleepInterruptible(5500, () => agentRun.stopRequested);
                    continue;
                  }
                  if ((kwErr.isGatewayTimeout || /524|504|abort|timeout/i.test(msg)) && attempt < 3) {
                    if (batchKws.length > 1) {
                      logAgent(`  ⚠️ [Pha 2A] Lô ${batchKws.length} từ khóa quá 100s → tự tách lẻ từng từ khóa chạy lại!`, 'warn');
                      for (const singleKw of batchKws) {
                        searchBatchQueue.push({ kws: [singleKw], retries: retries + 1 });
                      }
                      searchItems = null; // signal split
                      break;
                    }
                    logAgent(`  ⚠️ [Pha 2A] "${batchKws[0]}" vượt 100s Cloudflare → tự hạ về 150 SP và cào lại...`, 'warn');
                    const retryRes = await partnerSearchProducts({
                      apiKey: resCfg._rawPartnerKey,
                      baseUrl: resCfg.partnerApi.baseUrl,
                      country: 'sg',
                      keywords: batchKws,
                      cookies: workerCookies,
                      maxProducts: 150,
                      sortBy,
                      checkCommission: false,
                      onlyWithCommission: false,
                    });
                    searchItems = retryRes.items || [];
                    break;
                  }
                  throw kwErr;
                } finally {
                  partnerSem.release();
                }
              }
            } catch (err) {
              const msg = String(err?.message || err);
              netFailed = NETWORK_DROP_RE.test(msg);
              hit418Gate = /gate\s*418|http\s*418|418\s+ở\s+sg|90309999|captcha/i.test(msg);
              if (hit418Gate) {
                const failedSlice = Array.isArray(err?.usedCookies) ? err.usedCookies : workerCookies;
                for (const fc of failedSlice) deadCrawlCookies.add(fc);
                const failedIds = failedSlice.map((fc) => extractSpcUFromCookieLine(fc)).join(', ');
                const remainingAlive = crawlCookies.filter((c) => !deadCrawlCookies.has(c));
                if (remainingAlive.length > 0) {
                  if (retries < Math.max(2, crawlCookies.length)) {
                    searchBatchQueue.push({ kws: batchKws, retries: retries + 1 });
                  }
                  logAgent(
                    `  🛡️ [Pha 2A] Nick [${failedIds || `#${workerIdx + 1}`}] dính 418 → tự cách ly nick chết, chuyển ${kwLabel} sang ${remainingAlive.length}/${crawlCookies.length} nick sống còn lại!`,
                    'warn'
                  );
                  if (workerIdx >= remainingAlive.length) break;
                  await sleepInterruptible(1200, () => agentRun.stopRequested);
                  continue;
                }
                consecutive418Count++;
                logAgent(
                  `  ⚠️ Lỗi khi tìm ${kwLabel}: ${msg} (giữ lại trong checkpoint · hết nick sống ${deadCrawlCookies.size}/${crawlCookies.length})`,
                  'warn'
                );
                if (!pausedReason) {
                  pausedReason = 'shopee_418';
                  agentRun.stopRequested = true;
                  stopProducingEarly = true;
                  logAgent(
                    '🛑 Tất cả Cookie|Proxy trong bể đều dính Shopee SG gate 418 → tự động tạm dừng & lưu Checkpoint! Hãy nạp Cookie sạch có AC_CERT_D (cùng Proxy) rồi bấm "▶ Tiếp tục cào nốt".',
                    'err'
                  );
                  break;
                }
                continue;
              } else {
                logAgent(`  ⚠️ [Pha 2A] Lỗi ${kwLabel}: ${msg} (${netFailed ? 'giữ lại trong checkpoint' : 'tiếp tục lô kế'})`, 'warn');
                if (netFailed) continue;
              }
            } finally {
              inFlightSearchCount = Math.max(0, inFlightSearchCount - 1);
            }

            if (searchItems === null) continue; // split batch already re-queued

            if (!agentRun.stopRequested && !netFailed && !hit418Gate) {
              for (const k of batchKws) doneKeywords.add(k);
            }
            kwDoneCount = doneKeywords.size;

            // ---- PHASE 2B: 0ms In-RAM Pre-Filter + 24h SQLite Commission Cache Lookup ----
            let batchRaw = 0;
            let batchPreFiltered = 0;
            let batchCacheHits = 0;
            let batchCacheQualified = 0;
            let batchQueuedForComm = 0;

            for (const p of searchItems) {
              const itemId = String(p.item_id || '').trim();
              if (!itemId) continue;
              batchRaw++;
              rawSearchLinksCount++;
              if (seenItemIds.has(itemId)) {
                skippedDup++;
                preFilteredSavedCount++;
                batchPreFiltered++;
                continue;
              }
              seenItemIds.add(itemId);

              if (!allowDuplicates && (processedFileIds.has(itemId) || dbExportedIds.has(itemId))) {
                skippedDup++;
                preFilteredSavedCount++;
                batchPreFiltered++;
                continue;
              }
              const name = String(p.name || '');
              const price = Number(p.price) || 0;
              const sold30d = Number(p.sold_30d) || 0;
              if (GIFT_FAKE_REGEX.test(name) || (price >= 980 && sold30d === 0)) {
                skippedGift++;
                preFilteredSavedCount++;
                batchPreFiltered++;
                continue;
              }
              if (blacklistMatchers.length && matchBlacklistTerm(`${name} ${p.shop_name || ''}`, blacklistMatchers)) {
                skippedBlacklist++;
                preFilteredSavedCount++;
                batchPreFiltered++;
                continue;
              }
              if ((minPriceSgd > 0 && price < minPriceSgd) || (maxPriceSgd > 0 && price > maxPriceSgd)) {
                skippedPrice++;
                preFilteredSavedCount++;
                batchPreFiltered++;
                continue;
              }
              if (minFeasiblePriceSgd > 0 && price > 0 && price < minFeasiblePriceSgd) {
                skippedLow++;
                preFilteredSavedCount++;
                batchPreFiltered++;
                continue;
              }

              const kwTag = p.keyword || batchKws[0] || '';
              // Instant 0ms 24h SQLite Commission Cache hit!
              const cachedComm = commCache.get(itemId);
              if (cachedComm) {
                commCacheHits++;
                batchCacheHits++;
                const rate = Number(cachedComm.commission_rate) || 0;
                if (rate > 0) {
                  rawCount++;
                  const commMoney = price > 0 ? Math.round(price * (rate / 100) * 100) / 100 : 0;
                  const merged = {
                    ...p,
                    keyword: kwTag,
                    commission_rate: rate,
                    seller_commission_rate: Number(cachedComm.seller_commission_rate) || 0,
                    shopee_commission_rate: Number(cachedComm.shopee_commission_rate) || 0,
                    commission_money: commMoney,
                    commission_status: 'ok',
                    offer_link: cachedComm.offer_link || p.offer_link || '',
                  };
                  if (emitQualifiedOrSkip(merged, kwTag)) {
                    batchCacheQualified++;
                  }
                } else {
                  skippedLow++;
                }
                continue;
              }

              // Clean uncached item -> enqueue for Phase 2C batch check-commission
              if (!commPendingQueue.length) oldestCommQueuedAt = Date.now();
              commPendingQueue.push({ ...p, keyword: kwTag });
              batchQueuedForComm++;
            }

            if (batchCacheQualified > 0) notifyAssetWorkers();
            if (batchQueuedForComm > 0) notifyCommWorkers();
            updateTurboStep2And3Cards();

            const searchElapsedMs = Math.max(10, Date.now() - searchBatchT0);
            if (agentRun.batchTiming) {
              agentRun.batchTiming.searchBatchesDone++;
              agentRun.batchTiming.searchTotalMs += searchElapsedMs;
              agentRun.batchTiming.searchLastMs = searchElapsedMs;
            }
            const savedPct = batchRaw > 0 ? Math.round(((batchPreFiltered + batchCacheHits) / batchRaw) * 100) : 0;
            logAgent(
              `  ⚡ [Pha 2A+2B ${kwDoneCount}/${keywords.length}] ${kwLabel} xong trong ${(searchElapsedMs / 1000).toFixed(1)}s → +${batchRaw} link thô · cắt ${batchPreFiltered} rác${batchCacheHits ? ` + ${batchCacheHits} cache HH` : ''} (-${savedPct}% tải HH) → gửi ${batchQueuedForComm} SP sạch check HH`,
              'info'
            );

            if (targetQueueCap > 0 && qualifiedCount >= targetQueueCap) {
              stopProducingEarly = true;
              logAgent(`⚡ Đã đủ ${qualifiedCount} SP đạt chuẩn (vượt mức cần xuất ${maxVideos} SP) → kết thúc sớm Bước 2!`, 'ok');
              break;
            }
          }
        };

        const searchWorkerCount = Math.min(keyCap, searchBatchQueue.length);
        const commWorkerCount = Math.min(keyCap, Math.max(1, rawAffCookies.length || crawlCookies.length));
        const commWorkersPromise = Promise.all(
          Array.from({ length: commWorkerCount }, (_, cIdx) => runCommBatchWorker(cIdx))
        );
        await Promise.all(
          Array.from({ length: searchWorkerCount }, (_, wIdx) => runSearchBatchWorker(wIdx))
        );
        searchPhaseDone = true;
        notifyCommWorkers();
        await commWorkersPromise;
        // If stopped/paused with unchecked items still queued, roll back their keywords so Resume never skips them
        if (commPendingQueue.length > 0) {
          for (const p of commPendingQueue) {
            if (p?.keyword) doneKeywords.delete(p.keyword);
          }
          kwDoneCount = doneKeywords.size;
        }
        await flushPendingCommCache();
      } else if (activeKwWorkers > 0) {
        // ---- OPEN API / AFFILIATE COOKIE STREAMING PRODUCERS (commission returned directly in 1 call) ----
        const kwQueue = keywordsToCrawl.map((kw, idx) => ({ kw, idx, retries: 0 }));
        let inFlightKwCount = 0;
        const runKwWorker = async (workerIdx) => {
          while (!agentRun.stopRequested && !stopProducingEarly) {
            const task = kwQueue.shift();
            if (!task) {
              if (inFlightKwCount > 0) {
                await sleepInterruptible(150, () => agentRun.stopRequested);
                continue;
              }
              break;
            }
            const { kw, idx: i } = task;
            const displayNum = doneKeywords.size + 1;
            logAgent(`  [B2 ${displayNum}/${keywords.length}] Cào "${kw}" (${engineUsed}, luồng #${workerIdx + 1})...`, 'info');
            let items = [];
            let netFailed = false;
            let hit418Gate = false;
            inFlightKwCount++;
            try {
              items = await fetchOneKeywordProducts({
                engineUsed,
                resCfg,
                crawlCookies,
                rawAffCookies,
                deadCrawlCookies,
                kw,
                kwIdx: i,
                workerIdx,
                partnerMaxProducts,
                agentRun,
                logAgent,
              });
              consecutive418Count = 0;
            } catch (err) {
              const msg = String(err?.message || err);
              netFailed = NETWORK_DROP_RE.test(msg);
              hit418Gate = /gate\s*418|http\s*418|418\s+ở\s+sg|90309999|captcha/i.test(msg);
              if (hit418Gate) {
                consecutive418Count++;
                logAgent(`  ⚠️ Lỗi khi tìm "${kw}": ${msg} (giữ lại trong checkpoint · 418 ${consecutive418Count}/2)`, 'warn');
                if (consecutive418Count >= 2 && !pausedReason) {
                  pausedReason = 'shopee_418';
                  agentRun.stopRequested = true;
                  stopProducingEarly = true;
                  logAgent('🛑 Phát hiện Shopee SG gate 418 liên tiếp → tự động tạm dừng & lưu Checkpoint!', 'err');
                  break;
                }
                continue;
              } else {
                logAgent(`  ⚠️ Lỗi khi tìm "${kw}": ${msg} (${netFailed ? 'giữ lại trong checkpoint để chạy lại' : 'tiếp tục từ khóa kế'})`, 'warn');
                if (netFailed) continue;
              }
            } finally {
              inFlightKwCount = Math.max(0, inFlightKwCount - 1);
            }

            if (!agentRun.stopRequested && !netFailed && !hit418Gate) {
              doneKeywords.add(kw);
            }
            kwDoneCount = doneKeywords.size;

            let kwAddedQual = 0;
            if (items.length > 0) {
              if (pushToKho) rawProductsForKho.push({ kw, items });
              for (const p of items) {
                const itemId = String(p.item_id || '').trim();
                if (!itemId || seenItemIds.has(itemId)) continue;
                seenItemIds.add(itemId);
                rawCount++;

                if (!allowDuplicates && (processedFileIds.has(itemId) || dbExportedIds.has(itemId))) {
                  skippedDup++;
                  continue;
                }
                const name = String(p.name || '');
                const price = Number(p.price) || 0;
                const sold30d = Number(p.sold_30d) || 0;
                if (GIFT_FAKE_REGEX.test(name) || (price >= 980 && sold30d === 0)) {
                  skippedGift++;
                  continue;
                }
                if (blacklistMatchers.length && matchBlacklistTerm(`${name} ${p.shop_name || ''}`, blacklistMatchers)) {
                  skippedBlacklist++;
                  continue;
                }
                if ((minPriceSgd > 0 && price < minPriceSgd) || (maxPriceSgd > 0 && price > maxPriceSgd)) {
                  skippedPrice++;
                  continue;
                }
                if (emitQualifiedOrSkip(p, kw)) {
                  kwAddedQual++;
                }
              }
            }

            agentRun.rawCount = rawCount;
            agentRun.qualifiedCount = maxVideos > 0 ? Math.min(maxVideos, qualifiedCount) : qualifiedCount;
            setStepStatus(2, 'running', `${kwDoneCount}/${keywords.length} từ khóa · ${rawCount} SP (${engineUsed})`);
            setStepStatus(3, 'running', `${qualifiedCount} SP đạt > $${minUsd} USD (đang đẩy sang B4)`);

            if (kwAddedQual > 0) notifyAssetWorkers();
            maybeSaveCheckpoint(true);

            logAgent(
              `  ✓ [B2 ${kwDoneCount}/${keywords.length}] "${kw}" → +${items.length} SP (+${kwAddedQual} đạt > $${minUsd} USD → đẩy thẳng sang B4)`,
              'ok'
            );

            if (targetQueueCap > 0 && qualifiedCount >= targetQueueCap) {
              stopProducingEarly = true;
              logAgent(`⚡ Đã đủ ${qualifiedCount} SP đạt chuẩn (vượt mức cần xuất ${maxVideos} SP) → kết thúc sớm Bước 2!`, 'ok');
              break;
            }
          }
        };
        await Promise.all(Array.from({ length: activeKwWorkers }, (_, wIdx) => runKwWorker(wIdx)));
      }
      step2Done = true;
      notifyAssetWorkers();

      if (agentRun.stopRequested) {
        if (pausedReason === 'shopee_418') {
          throw new Error('Đã tự tạm dừng do Shopee SG gate 418 — bấm "🔑 Làm mới Cookie SG" để tự xác minh rồi bấm "▶ Tiếp tục cào nốt".');
        }
        throw new Error('Đã dừng theo yêu cầu người dùng.');
      }
      if (!rawCount && !rawSearchLinksCount && !enriched.length && !assetQueue.length) {
        throw new Error('Bước 2 không tìm được sản phẩm có hoa hồng nào trên Shopee SG.');
      }
      const turboB2Summary =
        engineUsed === 'partner_api' && rawSearchLinksCount > 0
          ? `${rawSearchLinksCount} link → ${rawCount} có HH (cắt ${preFilteredSavedCount} rác${commCacheHits ? ` · ${commCacheHits} cache` : ''})`
          : `${rawCount} SP có HH (${engineUsed}${activeKwWorkers ? ` · ${activeKwWorkers} luồng` : ' · từ checkpoint'})`;
      setStepStatus(2, 'done', turboB2Summary);
      setStepStatus(
        3,
        'done',
        `${qualifiedCount} SP đạt > $${minUsd} USD (bỏ ${skippedLow} thấp, ${skippedGift} ảo${skippedPrice ? `, ${skippedPrice} ngoài tầm giá` : ''}${skippedBlacklist ? `, ${skippedBlacklist} từ cấm` : ''}, ${skippedDup} trùng)`
      );
      if (!qualifiedCount && !enriched.length) {
        throw new Error(`Không có sản phẩm nào có hoa hồng > $${minUsd} USD (S$${minSgd.toFixed(2)} SGD). Hãy thử ngách khác hoặc tăng số từ khóa.`);
      }

      // Wait for all concurrent Step 4 Wave 1 workers to drain remaining queue
      await step4PromiseRef;
      if (agentRun.stopRequested) {
        if (pausedReason === 'shopee_418') {
          throw new Error('Đã tự tạm dừng do Shopee SG gate 418 — bấm "🔑 Làm mới Cookie SG" để tự xác minh rồi bấm "▶ Tiếp tục cào nốt".');
        }
        throw new Error('Đã dừng theo yêu cầu người dùng.');
      }

      // ---- WAVE 2 AUTO-RESCUE FOR FAILED/TIMED-OUT STEP 4 PRODUCTS ----
      if (
        !agentRun.stopRequested &&
        failedProducts.length > 0 &&
        (maxVideos === 0 || enriched.length < maxVideos)
      ) {
        const rescueQueue = failedProducts.splice(0, failedProducts.length);
        // Sort highest commission first so even if maxVideos cap is hit, best items are rescued first
        rescueQueue.sort((a, b) => (Number(b.commission_money) || 0) - (Number(a.commission_money) || 0));
        const rescueTotal = rescueQueue.length;
        const rescueThreads = Math.min(3, Math.max(1, imgConcurrency));
        const rescueBatchSize = 5;
        agentRun.rescueActive = true;
        agentRun.rescueTotalCount = rescueTotal;
        agentRun.rescueDoneCount = 0;
        agentRun.assetsRescuedCount = 0;
        agentRun.activeImgWorkers = rescueThreads;

        logAgent(
          `🛟 Đợt 2 cứu link rớt: Chờ 2s hạ nhiệt API rồi chạy lại ${rescueTotal} SP bị lỗi/timeout ở nhịp an toàn (${rescueThreads} luồng × ${rescueBatchSize} SP/lô)...`,
          'info'
        );
        setStepStatus(
          4,
          'running',
          `🛟 Đợt 2 cứu ${rescueTotal} SP rớt (${rescueThreads}×${rescueBatchSize} lô an toàn · hiện có ${enriched.length} đậu)...`
        );
        await sleepInterruptible(2000, () => agentRun.stopRequested);

        // Reset cookie failure penalties before rescue wave so healthy cookies rotate freshly
        imgCookieFails.clear();

        const rescueWorker = async (wIdx) => {
          if (wIdx > 0) await sleepInterruptible(wIdx * 500, () => agentRun.stopRequested);
          while (!agentRun.stopRequested && rescueQueue.length > 0) {
            if (maxVideos > 0 && enriched.length >= maxVideos) break;
            const batch = rescueQueue.splice(0, Math.min(rescueBatchSize, rescueQueue.length));
            if (!batch.length) break;
            for (const p of batch) inFlightProducts.add(p);

            const prepared = batch.map((prod) => {
              const url = String(prod.url || (prod.shop_id ? `https://shopee.sg/product/${prod.shop_id}/${prod.item_id}` : '')).trim();
              const parsed = extractShopAndItemFromUrl(url);
              const itemIdKey = String(prod.item_id || parsed.item_id || '');
              return { prod, url, parsed, itemIdKey };
            });

            const urls = prepared.map((p) => p.url).filter(Boolean);
            const rescueEp = imageApiEndpoints[wIdx % imageApiEndpoints.length] || IMAGE_API_URL;
            const fetchedMap = urls.length
              ? await fetchBatchProductAssets(
                  urls,
                  uniqueImgCookies.length ? uniqueImgCookies : [''],
                  wIdx + 3,
                  () => agentRun.stopRequested,
                  imgCookieFails,
                  rescueEp
                )
              : new Map();

            let batchRescued = 0;
            for (const { prod, url, parsed, itemIdKey } of prepared) {
              inFlightProducts.delete(prod);
              agentRun.rescueDoneCount++;
              itemsSinceCheckpoint++;
              if (agentRun.stopRequested) {
                failedProducts.push(prod);
                continue;
              }
              const asset = fetchedMap.get(url) || { ok: false, cached: false, images: [], description: '', title: '' };
              if (asset.ok && asset.images.length > 0 && itemIdKey) {
                const cacheObj = {
                  ok: true,
                  cached: true,
                  item_id: itemIdKey,
                  shop_id: asset.shop_id || prod.shop_id || parsed.shop_id || '',
                  title: asset.title || prod.name || '',
                  images: asset.images,
                  description: asset.description || '',
                };
                assetCache.set(itemIdKey, cacheObj);
                newCacheEntries.push(cacheObj);
                cacheFlushCounter++;
              }
              const finalImages = asset.images.length ? asset.images : prod.image_url ? [prod.image_url] : [];
              const finalTitle = asset.title || prod.name || '';
              const rawDescText = asset.description || '';
              const finalDesc = cleanDesc ? cleanDescriptionForVideoAI(rawDescText, finalTitle) : rawDescText;
              const finalShopId = asset.shop_id || prod.shop_id || parsed.shop_id || '';
              const finalItemId = String(prod.item_id || asset.item_id || parsed.item_id || '');
              const image1 = formatImagesCell(finalImages, imagesMode);

              if (url && image1) {
                batchRescued++;
                enriched.push({
                  url,
                  item_id: finalItemId,
                  shop_id: finalShopId,
                  name: finalTitle,
                  price: prod.price,
                  commission_rate: prod.commission_rate,
                  commission_money: prod.commission_money,
                  commission_usd: prod.commission_usd,
                  image1,
                  images_count: finalImages.length,
                  desc: finalDesc,
                  asset_ok: asset.ok,
                  cached: false,
                });
                agentRun.assetsRescuedCount++;
                agentRun.assetsOkCount = enriched.length;
                agentRun.assetsFailedCount = Math.max(0, agentRun.assetsFailedCount - 1);
              }
            }

            if (cacheFlushCounter >= 16 && newCacheEntries.length > 0) {
              cacheFlushCounter = 0;
              flushPendingCache().catch(() => {});
            }
            if (enriched.length - lastPartialSavedCount >= 30) {
              writePartialExcelSafe();
            }
            maybeSaveCheckpoint(false);
            refreshRunSpeedMetrics(agentRun, enriched.length);
            const totalAttempted = Math.max(qualifiedCount, enriched.length + agentRun.assetsFailedCount);
            agentRun.imgSuccessRate = totalAttempted > 0 ? Math.round((enriched.length / totalAttempted) * 100) : 100;
            setStepStatus(
              4,
              'running',
              `🛟 Cứu đợt 2: +${agentRun.assetsRescuedCount}/${rescueTotal} SP (${agentRun.rescueDoneCount}/${rescueTotal} thử · tổng ${enriched.length} đậu · ${agentRun.imgSuccessRate}%)`
            );
            if (batchRescued > 0) {
              logAgent(
                `  🛟 [Cứu Đợt 2 ${agentRun.rescueDoneCount}/${rescueTotal}] +${batchRescued}/${batch.length} SP cứu thành công → Tổng ${enriched.length} SP đậu (${agentRun.imgSuccessRate}%)`,
                'ok'
              );
            }
            if (rescueQueue.length > 0 && !agentRun.stopRequested) {
              await sleepInterruptible(850, () => agentRun.stopRequested);
            }
          }
        };

        await Promise.all(Array.from({ length: rescueThreads }, (_, wIdx) => rescueWorker(wIdx)));
        agentRun.rescueActive = false;
        if (agentRun.stopRequested) {
          throw new Error('Đã dừng theo yêu cầu người dùng.');
        }
        const finalRate = qualifiedCount > 0 ? Math.round((enriched.length / qualifiedCount) * 100) : 100;
        logAgent(
          `🛟 Hoàn tất Đợt 2 cứu link: cứu thêm +${agentRun.assetsRescuedCount}/${rescueTotal} SP → Tổng đạt chuẩn ${enriched.length}/${qualifiedCount} SP (${finalRate}%).`,
          agentRun.assetsRescuedCount > 0 ? 'ok' : 'info'
        );
      }

      // Persist newly fetched asset cache in 1 fast batch (for instant 0ms hits on future runs)
      await flushPendingCache();

      // Optional KHO sync only if explicitly enabled
      if (pushToKho && rawProductsForKho.length > 0) {
        for (const batch of rawProductsForKho) {
          try {
            await ingestProductsBatch(db, {
              region: 'sg',
              campaignId: runId,
              sourceTarget: batch.kw,
              workerId: `agent_${engineUsed}`,
              items: batch.items,
              skipScoreRecompute: true,
            });
          } catch (_) {}
        }
      }

      // Sort by Video Win Score (default smart ranking) or commission
      for (const r of enriched) {
        const sc = computeVideoWinScore({
          price: r.price,
          commission_money: r.commission_money,
          images_count: r.images_count,
          desc_len: String(r.desc || '').length,
        });
        r.video_score = sc.video_score;
        r.video_tier = sc.video_tier;
      }
      const sortMode = opts.sort_by || opts.sortBy || 'video_score';
      if (sortMode === 'commission_money') {
        enriched.sort((a, b) => b.commission_money - a.commission_money);
      } else {
        enriched.sort((a, b) => b.video_score - a.video_score || b.commission_money - a.commission_money);
      }
      const readyForVideo = maxVideos > 0 ? enriched.slice(0, maxVideos) : enriched;
      agentRun.assetsOkCount = readyForVideo.length;
      const denomQual = Math.max(readyForVideo.length, qualifiedCount);
      agentRun.imgSuccessRate = denomQual > 0 ? Math.round((readyForVideo.length / denomQual) * 100) : 100;
      refreshRunSpeedMetrics(agentRun, readyForVideo.length);
      const rescueSummary = agentRun.assetsRescuedCount > 0 ? ` · cứu đợt 2 +${agentRun.assetsRescuedCount}` : '';
      const failedSummary = agentRun.assetsFailedCount > 0 ? ` · ${agentRun.assetsFailedCount} rớt` : '';
      const engDoneNote =
        agentRun.cdpOkCount > 0 && agentRun.apiOkCount > 0
          ? ` · CDP:${agentRun.cdpOkCount} + API:${agentRun.apiOkCount}`
          : agentRun.cdpOkCount > 0
          ? ` · CDP:${agentRun.cdpOkCount}`
          : '';
      setStepStatus(
        4,
        'done',
        `${readyForVideo.length}/${denomQual} SP đậu (${agentRun.imgSuccessRate}%${engDoneNote}${rescueSummary}${failedSummary} · ${agentRun.speedPerMin} SP/phút${agentRun.cacheHits ? ` · ${agentRun.cacheHits} cache` : ''})`
      );

      if (!readyForVideo.length) {
        throw new Error('Bước 4 không lấy được ảnh hợp lệ cho sản phẩm nào.');
      }

      // ---------------------------------------------------------------------
      // BƯỚC 5: XUẤT FILE EXCEL CHUẨN `flow-video-mau.xlsx` (SHEET `San pham`)
      // ---------------------------------------------------------------------
      setStepStatus(5, 'running', `Đang xuất file Excel chuẩn flow-video-mau.xlsx...`);
      const xlsxBuf = buildImageCheckXlsxBuffer(readyForVideo, { sheetName });
      fs.mkdirSync(outputDir, { recursive: true });
      const stampedName = `flow-video-sg-${formatStamp()}.xlsx`;
      const stampedPath = path.join(outputDir, stampedName);
      const latestPath = path.join(outputDir, '05_flow_video_output.xlsx');
      fs.writeFileSync(stampedPath, xlsxBuf);
      fs.writeFileSync(latestPath, xlsxBuf);

      const exportedIds = readyForVideo.map((r) => r.item_id).filter(Boolean);
      if (!noMarkProcessed && exportedIds.length > 0) {
        appendProcessedIdsFile(wsPaths.processedFile, exportedIds);
      }

      agentRun.exportedCount = readyForVideo.length;
      agentRun.outputPath = stampedPath;
      agentRun.latestPath = latestPath;
      agentRun.outputItems = readyForVideo.map((r) => formatEnrichedOutputItem(r));

      agentRun.status = 'completed';
      agentRun.finishedAt = Date.now();
      if (agentRun.batchTiming) {
        agentRun.batchTiming.remainingImgCount = 0;
        agentRun.batchTiming.etaMs = 0;
      }
      refreshRunSpeedMetrics(agentRun, readyForVideo.length);
      const totalDurLabel = formatDurationVi(agentRun.elapsedMs);
      setStepStatus(5, 'done', `${readyForVideo.length} SP → ${stampedName} (⏱ ${totalDurLabel})`);
      const stepBreakdown = agentRun.steps
        .filter((s) => Number(s.durationMs) > 0)
        .map((s) => `B${s.num}: ${formatDurationVi(s.durationMs)}`)
        .join(' · ');
      const avgBatchNote =
        agentRun.batchTiming?.imgBatchesDone > 0
          ? ` · ${agentRun.batchTiming.imgBatchesDone} lô ảnh (TB ${(agentRun.batchTiming.imgAvgMs / 1000).toFixed(1)}s/lô)`
          : '';
      logAgent(
        `🏁 HOÀN TẤT LÔ TRONG ${totalDurLabel} (${stepBreakdown}${avgBatchNote} · ~${agentRun.speedPerMin} SP/phút · ${agentRun.cacheHits} cache hit)! Đã xuất ${readyForVideo.length} SP → ${stampedPath}`,
        'ok'
      );

      // Clean up checkpoint & partial file ONLY after Step 5 succeeds cleanly
      deleteCheckpointFile(wsPaths.key);
      try {
        if (fs.existsSync(wsPaths.partialExcelFile)) fs.unlinkSync(wsPaths.partialExcelFile);
      } catch (_) {}

      try {
        fs.mkdirSync(path.dirname(wsPaths.lastRunFile), { recursive: true });
        fs.writeFileSync(wsPaths.lastRunFile, JSON.stringify(agentRun), 'utf8');
      } catch (_) {}
    } catch (err) {
      // Allow brief grace window for in-flight workers to settle, then flush cache + partial Excel + atomic checkpoint!
      if (step4PromiseRef) {
        await Promise.race([step4PromiseRef.catch(() => {}), new Promise((r) => setTimeout(r, 1500))]);
      }
      await flushPendingCache().catch(() => {});
      writePartialExcelSafe();
      const cpInfo = saveCheckpointNow({ sync: true });
      const rescuedCount = syncRescuedItemsToState();

      agentRun.status = agentRun.stopRequested ? 'stopped' : 'error';
      agentRun.error = String(err.message || err);
      agentRun.finishedAt = Date.now();
      refreshRunSpeedMetrics(agentRun, agentRun.assetsOkCount);
      for (const s of agentRun.steps) {
        if (s.status === 'running') {
          s.finishedAt = agentRun.finishedAt;
          if (s.startedAt) s.durationMs = Math.max(10, s.finishedAt - s.startedAt);
          s.status = agentRun.stopRequested ? 'stopped' : 'error';
        }
      }
      logAgent(`❌ Dừng/Lỗi quy trình: ${agentRun.error}`, 'err');
      if (cpInfo.saved) {
        logAgent(
          `💾 Đã bảo toàn an toàn phiên dở: ${cpInfo.completedCount} SP đã có ảnh · ${cpInfo.pendingCount} SP chờ cào tiếp · ${cpInfo.remainingKwCount} từ khóa còn lại.${rescuedCount > 0 ? ' Bạn có thể bấm "Tiếp tục cào nốt" hoặc "Xuất SP đã cào được" ngay!' : ''}`,
          'ok'
        );
      }
    } finally {
      if (cdpPool) {
        await cdpPool.closeAll().catch(() => {});
        agentRun.cdpActiveBrowsers = 0;
      }
    }
  })();

  if (opts.wait_for_completion || opts.waitForCompletion) {
    await runnerPromise;
  }
  return getAgentPipelineState(wsPaths.key);
}

/**
 * Resume an interrupted AI Agent run from its atomic checkpoint (`checkpoint_agent_run.json`).
 * Skips Step 1 & completed keywords, preserves all already-fetched items, and resumes remaining queue & keywords.
 */
export async function resumeAgentPipeline(dbOrCtx) {
  const db = dbOrCtx && dbOrCtx.db ? dbOrCtx.db : dbOrCtx;
  const workspaceId = dbOrCtx && dbOrCtx.workspaceId ? dbOrCtx.workspaceId : 'default';
  const cp = readCheckpointFile(workspaceId);
  if (!cp) {
    throw new Error('Không tìm thấy phiên cào dở nào để tiếp tục.');
  }
  const baseCfg = cp.config && typeof cp.config === 'object' ? cp.config : {};
  return startAgentPipeline(
    { db, workspaceId },
    {
      ...baseCfg,
      niche: cp.niche || baseCfg.niche || '',
      resumeFromCheckpoint: cp,
    }
  );
}

/**
 * Rescue & export all already-completed items from an interrupted checkpoint as a standard 6-column Excel file,
 * and hydrate them into the UI results table.
 */
export async function exportCheckpointPartialResults(db, workspaceId = 'default') {
  const wsPaths = getWorkspacePaths(workspaceId);
  const cp = readCheckpointFile(wsPaths.key);
  if (!cp) {
    throw new Error('Không tìm thấy phiên cào dở nào để xuất.');
  }
  const completed = Array.isArray(cp.completedItems) ? cp.completedItems : [];
  if (!completed.length) {
    throw new Error('Phiên cào dở chưa có sản phẩm nào lấy xong ảnh để xuất. Hãy bấm "Tiếp tục cào nốt".');
  }

  const cfg = await getAgentPipelineConfig(db, wsPaths.key);
  const sheetName = String(cp.config?.sheetName || cfg.sheetName || 'San pham').trim() || 'San pham';
  const outputDir = resolveSafeOutputDir(cp.config?.outputDir || cfg.outputDir, wsPaths);

  const formatted = completed.map((r) => formatEnrichedOutputItem(r));
  formatted.sort(
    (a, b) =>
      (Number(b.video_score) || 0) - (Number(a.video_score) || 0) ||
      (Number(b.commission_money) || 0) - (Number(a.commission_money) || 0)
  );

  const xlsxRows = formatted.map((r) => ({
    url: r.url,
    item_id: r.item_id,
    shop_id: r.shop_id,
    name: r.title,
    image1: r.image1,
    desc: r.desc,
  }));

  const buffer = buildImageCheckXlsxBuffer(xlsxRows, { sheetName });
  fs.mkdirSync(outputDir, { recursive: true });
  const fileName = `flow-video-rescue-${formatStamp()}.xlsx`;
  const filePath = path.join(outputDir, fileName);
  fs.writeFileSync(filePath, buffer);

  // Also load rescued items into active run state so user can browse/filter them immediately in the UI
  const slot = getAgentRunSlot(wsPaths.key);
  if (slot.status !== 'running') {
    slot.niche = cp.niche || slot.niche;
    slot.outputItems = formatted;
    slot.exportedCount = formatted.length;
    slot.outputPath = filePath;
    if (slot.status === 'idle') slot.status = 'stopped';
    appendAgentLog(slot, `📥 Đã cứu & xuất ${formatted.length} SP từ phiên cào dở → ${filePath}`, 'ok');
    try {
      fs.mkdirSync(path.dirname(wsPaths.lastRunFile), { recursive: true });
      fs.writeFileSync(wsPaths.lastRunFile, JSON.stringify(slot), 'utf8');
    } catch (_) {}
  }

  return {
    ok: true,
    fileName,
    filePath,
    totalItems: formatted.length,
    buffer,
  };
}

/**
 * Cleanly discard an unfinished checkpoint file so the Recovery Banner is dismissed.
 */
export function discardAgentCheckpoint(workspaceId = 'default') {
  const wsPaths = getWorkspacePaths(workspaceId);
  deleteCheckpointFile(wsPaths.key);
  try {
    if (fs.existsSync(wsPaths.partialExcelFile)) fs.unlinkSync(wsPaths.partialExcelFile);
  } catch (_) {}
  return { ok: true, state: getAgentPipelineState(wsPaths.key) };
}


// ============================================================================
// SMART FEATURE 1: FILTERED EXPORT & BATCH SPLITTING (50 / 100 ITEMS PER FILE)
// ============================================================================
function slugifyNiche(raw) {
  return (
    String(raw || 'sg')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'sg'
  );
}

export async function exportFilteredAgentResults(db, workspaceId = 'default', opts = {}) {
  const wsPaths = getWorkspacePaths(workspaceId);
  const st = getAgentPipelineState(wsPaths.key);
  const cfg = await getAgentPipelineConfig(db, wsPaths.key);
  const sourceItems = Array.isArray(st.outputItems) ? st.outputItems : [];
  if (!sourceItems.length) {
    throw new Error('Chưa có sản phẩm nào trong kết quả AI Agent để lọc & xuất.');
  }

  const query = String(opts.query || '').trim().toLowerCase();
  const minPrice = Number(opts.min_price ?? opts.minPrice ?? 0) || 0;
  const maxPrice = Number(opts.max_price ?? opts.maxPrice ?? 0) || 0;
  const minImages = Number(opts.min_images ?? opts.minImages ?? 0) || 0;
  const minCommSgd = Number(opts.min_comm_sgd ?? opts.minCommSgd ?? 0) || 0;
  const minScore = Number(opts.min_score ?? opts.minScore ?? 0) || 0;
  const sortBy = String(opts.sort_by || opts.sortBy || 'video_score');
  const cleanDesc = opts.clean_desc !== undefined ? Boolean(opts.clean_desc) : true;
  const applyBlacklist = opts.apply_blacklist !== false;
  const blTerms = applyBlacklist
    ? parseBlacklistTerms(
        opts.blacklist_keywords !== undefined || opts.blacklistKeywords !== undefined
          ? opts.blacklist_keywords ?? opts.blacklistKeywords
          : cfg.blacklistKeywords
      )
    : [];
  const blMatchers = compileBlacklistMatchers(blTerms);
  const batchSize = Math.max(0, Math.floor(Number(opts.batch_size ?? opts.batchSize ?? 0) || 0));
  const sheetName = String(opts.sheet_name || cfg.sheetName || 'San pham').trim() || 'San pham';
  const outputDir = resolveSafeOutputDir(opts.output_dir || cfg.outputDir, wsPaths);

  let filtered = sourceItems.map((it) => attachVideoScore(it)).filter((r) => {
    const price = Number(r.price) || 0;
    const comm = Number(r.commission_money) || 0;
    const imgs = Number(r.images_count) || 0;
    const score = Number(r.video_score) || 0;
    if (minPrice > 0 && price < minPrice) return false;
    if (maxPrice > 0 && price > maxPrice) return false;
    if (minImages > 0 && imgs < minImages) return false;
    if (minCommSgd > 0 && comm < minCommSgd) return false;
    if (minScore > 0 && score < minScore) return false;
    if (blMatchers.length && matchBlacklistTerm(r.title || '', blMatchers)) return false;
    if (query) {
      const hay = `${r.title || ''} ${r.item_id || ''} ${r.shop_id || ''}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  if (!filtered.length) {
    throw new Error('Không có sản phẩm nào khớp bộ lọc hiện tại.');
  }

  if (sortBy === 'commission_money') {
    filtered.sort((a, b) => (Number(b.commission_money) || 0) - (Number(a.commission_money) || 0));
  } else if (sortBy === 'price_asc') {
    filtered.sort((a, b) => (Number(a.price) || 0) - (Number(b.price) || 0));
  } else {
    filtered.sort(
      (a, b) =>
        (Number(b.video_score) || 0) - (Number(a.video_score) || 0) ||
        (Number(b.commission_money) || 0) - (Number(a.commission_money) || 0)
    );
  }

  // Hydrate missing descriptions from SQLite cache or products table if older last_agent_run.json didn't store inline desc
  const needDescIds = filtered.filter((r) => !r.desc).map((r) => String(r.item_id || '')).filter(Boolean);
  const descLookup = new Map();
  if (needDescIds.length > 0 && db) {
    try {
      await ensureAssetCacheTable(db);
      const cacheRows = await db.all(`SELECT item_id, description FROM agent_asset_cache WHERE COALESCE(description, '') <> ''`);
      for (const r of cacheRows) descLookup.set(String(r.item_id), String(r.description));
    } catch (_) {}
    try {
      const prodRows = await db.all(
        `SELECT item_id, product_description FROM products WHERE region = 'sg' AND COALESCE(product_description, '') <> ''`
      );
      for (const r of prodRows) {
        const id = String(r.item_id);
        if (!descLookup.has(id)) descLookup.set(id, String(r.product_description));
      }
    } catch (_) {}
  }

  const xlsxRows = filtered.map((r) => {
    const rawDesc = String(r.desc || descLookup.get(String(r.item_id)) || '');
    const finalDesc = cleanDesc ? cleanDescriptionForVideoAI(rawDesc, r.title || '') : rawDesc;
    return {
      url: r.url,
      item_id: r.item_id,
      shop_id: r.shop_id,
      name: r.title || '',
      image1: r.image1 || '',
      desc: finalDesc,
    };
  });

  if (batchSize > 0) {
    const stamp = formatStamp();
    const batchDir = path.join(outputDir, `batches-${stamp}`);
    fs.mkdirSync(batchDir, { recursive: true });
    const files = [];
    const totalBatches = Math.ceil(xlsxRows.length / batchSize);
    for (let b = 0; b < totalBatches; b++) {
      const slice = xlsxRows.slice(b * batchSize, (b + 1) * batchSize);
      const num = String(b + 1).padStart(2, '0');
      const fname = `flow-video-batch-${num}-of-${String(totalBatches).padStart(2, '0')}.xlsx`;
      const fpath = path.join(batchDir, fname);
      fs.writeFileSync(fpath, buildImageCheckXlsxBuffer(slice, { sheetName }));
      files.push({ fileName: fname, filePath: fpath, count: slice.length });
    }
    return {
      ok: true,
      mode: 'batches',
      totalItems: xlsxRows.length,
      batchSize,
      batchCount: files.length,
      batchDir,
      files,
    };
  }

  const buffer = buildImageCheckXlsxBuffer(xlsxRows, { sheetName });
  const fileName = `flow-video-filtered-${formatStamp()}.xlsx`;
  if (opts.save_to_dir) {
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(path.join(outputDir, fileName), buffer);
  }
  return {
    ok: true,
    mode: 'single',
    totalItems: xlsxRows.length,
    fileName,
    buffer,
  };
}

// ============================================================================
// SMART FEATURE 2: MULTI-NICHE BATCH QUEUE & DAILY AUTO-SCHEDULE
// ============================================================================
function parseNicheList(raw) {
  const arr = Array.isArray(raw) ? raw : String(raw || '').split(/\r?\n|;/);
  const seen = new Set();
  const out = [];
  for (const line of arr) {
    const cleaned = String(line || '').trim();
    if (!cleaned) continue;
    const low = cleaned.toLowerCase();
    if (!seen.has(low)) {
      seen.add(low);
      out.push(cleaned);
    }
  }
  return out;
}

export async function startAgentBatchQueue(dbOrCtx, opts = {}) {
  const db = dbOrCtx && dbOrCtx.db ? dbOrCtx.db : dbOrCtx;
  const wsPaths = getWorkspacePaths(dbOrCtx && dbOrCtx.workspaceId ? dbOrCtx.workspaceId : opts.workspaceId || 'default');
  const existingRun = getAgentRunSlot(wsPaths.key);
  const existingQ = agentQueuesByWs.get(wsPaths.key);
  if (existingRun.status === 'running' || (existingQ && existingQ.running)) {
    return getAgentPipelineState(wsPaths.key);
  }

  const niches = parseNicheList(opts.niches);
  if (!niches.length) {
    throw new Error('Vui lòng nhập ít nhất 1 ngách (mỗi dòng 1 ngách) để chạy hàng đợi.');
  }

  const qState = {
    running: true,
    stopRequested: false,
    total: niches.length,
    currentIndex: 0,
    niches,
    completedFiles: [],
    totalExported: 0,
    combinedPath: '',
  };
  agentQueuesByWs.set(wsPaths.key, qState);

  const cfg = await getAgentPipelineConfig(db, wsPaths.key);
  const outputDir = resolveSafeOutputDir(opts.output_dir || opts.outputDir || cfg.outputDir, wsPaths);
  const sheetName = String(opts.sheet_name || cfg.sheetName || 'San pham').trim() || 'San pham';

  (async () => {
    const combinedById = new Map();
    const combinedLogs = [];
    try {
      for (let i = 0; i < niches.length; i++) {
        if (qState.stopRequested) break;
        qState.currentIndex = i + 1;
        const niche = niches[i];
        combinedLogs.push({
          ts: Date.now(),
          level: 'info',
          text: `📦 [Hàng đợi ${i + 1}/${niches.length}] Bắt đầu ngách "${niche}"...`,
        });

        await startAgentPipeline(
          { db, workspaceId: wsPaths.key },
          {
            ...opts,
            niche,
            wait_for_completion: true,
          }
        );

        const st = getAgentPipelineState(wsPaths.key);
        if (st.status === 'stopped' || qState.stopRequested) {
          qState.stopRequested = true;
          break;
        }
        if (st.status === 'completed' && Array.isArray(st.outputItems)) {
          // Save a clearly named copy per niche too
          if (st.outputPath && fs.existsSync(st.outputPath)) {
            const perNicheName = `flow-video-sg-${slugifyNiche(niche)}-${formatStamp()}.xlsx`;
            const perNichePath = path.join(outputDir, perNicheName);
            try {
              fs.copyFileSync(st.outputPath, perNichePath);
              qState.completedFiles.push({ niche, fileName: perNicheName, count: st.outputItems.length });
            } catch (_) {
              qState.completedFiles.push({ niche, fileName: path.basename(st.outputPath), count: st.outputItems.length });
            }
          }
          for (const it of st.outputItems) {
            if (it.item_id && !combinedById.has(it.item_id)) {
              combinedById.set(it.item_id, it);
            }
          }
          qState.totalExported = combinedById.size;
          combinedLogs.push({
            ts: Date.now(),
            level: 'ok',
            text: `✓ [Hàng đợi ${i + 1}/${niches.length}] Xong "${niche}" → +${st.outputItems.length} SP (Tổng gom: ${combinedById.size} SP).`,
          });
        } else {
          combinedLogs.push({
            ts: Date.now(),
            level: 'warn',
            text: `⚠️ [Hàng đợi ${i + 1}/${niches.length}] Ngách "${niche}" lỗi: ${st.error || 'Không có SP đạt chuẩn'} (tiếp tục ngách kế).`,
          });
        }
      }

      // Write combined Excel across all completed niches in the queue
      const allItems = [...combinedById.values()];
      if (allItems.length > 0 && niches.length > 1) {
        allItems.sort(
          (a, b) =>
            (Number(b.video_score) || 0) - (Number(a.video_score) || 0) ||
            (Number(b.commission_money) || 0) - (Number(a.commission_money) || 0)
        );
        const rows = allItems.map((r) => ({
          url: r.url,
          item_id: r.item_id,
          shop_id: r.shop_id,
          name: r.title || '',
          image1: r.image1 || '',
          desc: r.desc || '',
        }));
        const combName = `flow-video-sg-queue-all-${formatStamp()}.xlsx`;
        const combPath = path.join(outputDir, combName);
        fs.mkdirSync(outputDir, { recursive: true });
        fs.writeFileSync(combPath, buildImageCheckXlsxBuffer(rows, { sheetName }));
        fs.writeFileSync(path.join(outputDir, '05_flow_video_output.xlsx'), buildImageCheckXlsxBuffer(rows, { sheetName }));
        qState.combinedPath = combPath;

        const slot = getAgentRunSlot(wsPaths.key);
        slot.niche = `Hàng đợi ${niches.length} ngách (${niches.slice(0, 3).join(', ')}${niches.length > 3 ? '...' : ''})`;
        slot.exportedCount = allItems.length;
        slot.outputPath = combPath;
        slot.outputItems = allItems;
        slot.status = qState.stopRequested ? 'stopped' : 'completed';
        slot.logs = [...(slot.logs || []), ...combinedLogs].slice(-200);
        appendAgentLog(
          slot,
          `🏁 HOÀN TẤT HÀNG ĐỢI ${qState.completedFiles.length}/${niches.length} NGÁCH! Tổng ${allItems.length} SP không trùng → ${combPath}`,
          'ok'
        );
        try {
          fs.mkdirSync(path.dirname(wsPaths.lastRunFile), { recursive: true });
          fs.writeFileSync(wsPaths.lastRunFile, JSON.stringify(slot), 'utf8');
        } catch (_) {}
      }
    } finally {
      qState.running = false;
    }
  })();

  return getAgentPipelineState(wsPaths.key);
}

export async function getAgentScheduleConfig(db) {
  try {
    const row = await db.get(`SELECT value_json FROM app_settings WHERE key = 'agent_schedule_config'`);
    if (row?.value_json) {
      return { ...DEFAULT_SCHEDULE_CFG, ...JSON.parse(row.value_json) };
    }
  } catch (_) {}
  return { ...DEFAULT_SCHEDULE_CFG };
}

export async function saveAgentScheduleConfig(db, partial = {}) {
  const cur = await getAgentScheduleConfig(db);
  const niches =
    partial.niches !== undefined ? parseNicheList(partial.niches) : Array.isArray(cur.niches) ? cur.niches : [];
  const rawTime = String(partial.timeHHMM ?? partial.time_hhmm ?? cur.timeHHMM ?? '06:30').trim();
  const timeHHMM = /^\d{2}:\d{2}$/.test(rawTime) ? rawTime : '06:30';
  const next = {
    ...cur,
    enabled: partial.enabled !== undefined ? Boolean(partial.enabled) : Boolean(cur.enabled),
    timeHHMM,
    niches,
    keywordCount: Math.max(1, Number(partial.keywordCount ?? partial.keyword_count ?? cur.keywordCount) || 15),
    minUsd: Math.max(0, Number(partial.minUsd ?? partial.min_usd ?? cur.minUsd) || 1.0),
    usdToSgd: Math.max(0.1, Number(partial.usdToSgd ?? partial.usd_to_sgd ?? cur.usdToSgd) || 1.35),
    maxVideos: Math.max(0, Math.floor(Number(partial.maxVideos ?? partial.max_videos ?? cur.maxVideos) || 0)),
    speedPreset: SPEED_PRESET_THREADS[partial.speedPreset || partial.speed_preset]
      ? partial.speedPreset || partial.speed_preset
      : cur.speedPreset || 'turbo',
    cleanDesc: partial.cleanDesc !== undefined ? Boolean(partial.cleanDesc) : cur.cleanDesc !== false,
    lastRunDate: partial.lastRunDate !== undefined ? String(partial.lastRunDate) : cur.lastRunDate || '',
    lastRunSummary: partial.lastRunSummary !== undefined ? String(partial.lastRunSummary) : cur.lastRunSummary || '',
  };
  await db.run(
    `INSERT INTO app_settings (key, value_json, updated_at) VALUES ('agent_schedule_config', ?, ?)
     ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    [JSON.stringify(next), Date.now()]
  );
  return next;
}

function getLocalDateAndHHMM() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return {
    dateStr: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`,
    hhmm: `${p(d.getHours())}:${p(d.getMinutes())}`,
  };
}

export async function checkAndTriggerScheduledRuns(getDbForWs, listWorkspaces) {
  const { dateStr, hhmm } = getLocalDateAndHHMM();
  const wsList = typeof listWorkspaces === 'function' ? listWorkspaces() : ['default'];
  for (const wsId of wsList) {
    try {
      const db = await getDbForWs(wsId);
      const sched = await getAgentScheduleConfig(db);
      if (!sched.enabled || !sched.niches.length) continue;
      if (sched.timeHHMM !== hhmm || sched.lastRunDate === dateStr) continue;

      const curState = getAgentPipelineState(wsId);
      if (curState.status === 'running' || curState.queue?.running) continue;

      // Mark today's date BEFORE launching so it fires at most once per day
      await saveAgentScheduleConfig(db, {
        lastRunDate: dateStr,
        lastRunSummary: `Đã kích hoạt tự động lúc ${hhmm} ngày ${dateStr} (${sched.niches.length} ngách)`,
      });
      console.log(`[AI Agent Schedule] Tự động chạy lịch ${hhmm} cho workspace "${wsId}" (${sched.niches.length} ngách)...`);
      await startAgentBatchQueue(
        { db, workspaceId: wsId },
        {
          niches: sched.niches,
          keyword_count: sched.keywordCount,
          min_usd: sched.minUsd,
          usd_to_sgd: sched.usdToSgd,
          max_videos: sched.maxVideos,
          speed_preset: sched.speedPreset,
          clean_desc: sched.cleanDesc,
        }
      );
    } catch (e) {
      console.error(`[AI Agent Schedule] Lỗi workspace "${wsId}":`, e?.message || e);
    }
  }
}
