import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { gzipSync, createGzip } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createDatabase } from './db.js';
import { SG_META, COMMISSION_CACHE_TTL_MS, WORKER_OFFLINE_MS } from './constants.js';
import { ingestProductsBatch, applyCommissionUpdates, recomputeRegionScores } from './scoring.js';
import { evaluateProductsForWebhooks, flushWebhookQueue, drainWebhookQueue, sendTestWebhook } from './webhook.js';
import {
  GSHEETS_HEADER_ROW,
  APPS_SCRIPT_CODE,
  getGoogleSheetsConfig,
  saveGoogleSheetsConfig,
  getGoogleSheetsSyncLogs,
  queryQualifyingProductsForSheet,
  testGoogleSheetsConnection,
  pushProductsToGoogleSheets,
  pushImageCheckRowsToGoogleSheet,
} from './google-sheets.js';
import {
  getImageCheckerConfig,
  saveImageCheckerConfig,
  getImageCheckerState,
  getImageCheckerResults,
  startImageCheckBatch,
  stopImageCheckBatch,
  clearImageCheckResults,
  subscribeImageCheckEvents,
  parseTelegramInput,
  explainTelegramError,
  sendTelegramMessage,
  buildImageExportRows,
  buildImageCheckXlsxBuffer,
  buildImageCheckCsv,
  buildImageCheckJson,
} from './image-checker.js';
import {
  getWarehouseOverviewStats,
  queryWarehouseProducts,
  getWarehouseChatHistory,
  clearWarehouseChatHistory,
  handleWarehouseMuseChat,
  syncWebMuseToWarehouseChat,
} from './warehouse-muse.js';
import {
  parseTargetsInput,
  spawnJobsForCampaign,
  enqueueCommissionJobsIfNeeded,
  leaseNextJob,
  handleJobFailureOrBlock,
  runSchedulerMaintenance,
} from './scheduler.js';
import {
  waitForMuseWorkerCommand,
  resolveMuseWorkerCommand,
  recordItemsForMuseTask,
  appendMuseTaskLog,
  refreshMuseTaskLinkCount,
} from './muse.js';
import { executeMuseTaskLocally } from './muse-runner.js';
import { generateShopeeTurboKeywords } from './keyword-turbo.js';
import {
  getMuseApiConfig,
  saveMuseApiConfig,
  testMuseApiConnection,
  getMuseChatHistory,
  clearMuseChatHistory,
  handleMuseChatMessage,
  syncWebMuseConversationToChat,
  generateProductHooksViaMuseApi,
  ensureMuse2ApiRunning,
} from './muse-chat.js';
import {
  parseXlsxBuffer,
  parseCsvOrTsvText,
  buildXlsxBuffer,
  buildSampleMuseExcelBuffer,
  normalizeImportedRows,
  getMuseAutoLoginRows,
  saveMuseAutoLoginRows,
  getMuseAutoLoginState,
  startMuseAutoLoginBatch,
  stopMuseAutoLoginBatch,
} from './muse-autologin.js';
import {
  getScraperResources,
  saveScraperResources,
  checkLiveAffiliateCookiePool,
  checkViet69PartnerMe,
  pingSingleProxy,
  startCommissionWorkflow,
  getCommissionRunState,
  stopCommissionRun,
} from './commission-engine.js';
import {
  pushLiveShopeeCookieToDb,
  shopeeVerifyManager,
  listShopeeAccounts,
  createShopeeAccount,
  bulkImportShopeeAccounts,
  updateShopeeAccount,
  deleteShopeeAccount,
  openShopeeAccountBrowser,
  captureShopeeAccountCookie,
  syncAllAccountsToPool,
  importExistingPoolToAccounts,
  importShopeeJsonEntries,
  checkStorefrontCookieProxyPool,
  checkLiveShopeeCookieCaptchaPool,
} from './shopee-cookie-sync.js';
import {
  getAgentPipelineConfig,
  saveAgentPipelineConfig,
  getAgentPipelineState,
  startAgentPipeline,
  stopAgentPipeline,
  resumeAgentPipeline,
  exportCheckpointPartialResults,
  discardAgentCheckpoint,
  collectRescuableLinksSnapshot,
  recheckLinksCommissionPipeline,
  exportFilteredAgentResults,
  startAgentBatchQueue,
  getAgentScheduleConfig,
  saveAgentScheduleConfig,
  checkAndTriggerScheduledRuns,
  parseBlacklistTerms,
} from './agent-pipeline.js';
import {
  getLocalVersionInfo,
  getUpdaterConfig,
  checkForGitHubUpdate,
  applyGitHubUpdate,
} from './updater.js';
import {
  getBuiltinMuseState,
  saveBuiltinMuseCookies,
  clearBuiltinMuseCookies,
  bootstrapMuseConfigOnStartup,
  exportTeamPresetFile,
  builtinMuseEngine,
  handleBuiltinChatCompletions,
} from './muse-builtin.js';
import { MultiChromeManager, detectChromeExecutable } from './chrome-manager.js';
import { LocalTunnelManager } from './tunnel-manager.js';
import { parseUniversalCookies } from './cookie-utils.js';
import { handleMcpJsonRpc, MCP_TOOLS } from './mcp.js';
import { spawn } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Team-Key, X-API-Key, X-Workspace, Mcp-Session-Id',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id',
};

const COMPRESSIBLE_EXTS = new Set(['.html', '.css', '.js', '.json', '.svg']);
const GZIP_MIN_BYTES = 2048;

function acceptsGzip(req) {
  return /\bgzip\b/i.test(String(req?.headers?.['accept-encoding'] || ''));
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  if (body.length >= GZIP_MIN_BYTES && acceptsGzip(res.req)) {
    const compressed = gzipSync(body, { level: 6 });
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Encoding': 'gzip',
      'Content-Length': compressed.length,
      Vary: 'Accept-Encoding',
      ...CORS_HEADERS,
      ...extraHeaders,
    });
    res.end(compressed);
    return;
  }
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    ...CORS_HEADERS,
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (_) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function csvEscape(val) {
  if (val == null) return '';
  const s = String(val);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export async function startServer(opts = {}) {
  const dataDir = opts.dataDir || process.env.DATA_DIR || path.resolve(__dirname, '../../data');
  const extensionDir = opts.extensionDir || process.env.EXTENSION_DIR || path.resolve(__dirname, '../../extension');
  const rootDb = await createDatabase({ ...opts, dataDir });
  const db = rootDb;
  const workspacesDir = path.join(dataDir, 'workspaces');
  const workspaceDbMap = new Map(); // wsId -> SqliteAdapter

  function sanitizeWorkspaceId(raw) {
    const clean = String(raw || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '')
      .slice(0, 32);
    if (!clean || clean === 'default' || clean === 'main' || clean === 'admin') return 'default';
    return clean;
  }

  function resolveWorkspaceId(req, urlObj) {
    return sanitizeWorkspaceId(
      req.headers['x-workspace'] || urlObj.searchParams.get('ws') || urlObj.searchParams.get('user') || ''
    );
  }

  async function getWorkspaceDb(wsId) {
    const clean = sanitizeWorkspaceId(wsId);
    if (clean === 'default' || rootDb.kind !== 'sqlite') return rootDb;
    if (workspaceDbMap.has(clean)) return workspaceDbMap.get(clean);
    const wsDbFile = path.join(workspacesDir, `shopee_intel_${clean}.db`);
    const wsDb = await createDatabase({ dataDir: workspacesDir, dbFile: wsDbFile });
    // Seed ONLY shared crawl/AI API & Cookie config from host (if missing) so testers can crawl immediately with 0 products & 100% isolated DB!
    for (const settingKey of [
      'viet69_partner_api',
      'shopee_open_api',
      'cookie_pools',
      'muse_api_config_v1',
      'muse_builtin_state_v1',
      'image_checker_config',
    ]) {
      try {
        const hostRow = await rootDb.get(`SELECT value_json FROM app_settings WHERE key = ?`, [settingKey]);
        if (hostRow?.value_json) {
          await wsDb.run(
            `INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)
             ON CONFLICT (key) DO NOTHING`,
            [settingKey, hostRow.value_json, Date.now()]
          );
        }
      } catch (_) {}
    }
    workspaceDbMap.set(clean, wsDb);
    return wsDb;
  }

  function listExistingWorkspaces() {
    const list = ['default'];
    try {
      if (fs.existsSync(workspacesDir)) {
        for (const f of fs.readdirSync(workspacesDir)) {
          const m = f.match(/^shopee_intel_([a-z0-9_-]+)\.db$/i);
          if (m && m[1] && !list.includes(m[1])) list.push(m[1]);
        }
      }
    } catch (_) {}
    return list;
  }

  async function markProductsExported(targetDb, itemIds = []) {
    const cleanIds = [...new Set(itemIds.map((x) => String(x || '').trim()).filter(Boolean))];
    if (!cleanIds.length) return;
    const now = Date.now();
    try {
      for (let i = 0; i < cleanIds.length; i += 400) {
        const chunk = cleanIds.slice(i, i + 400);
        const ph = chunk.map(() => '?').join(',');
        await targetDb.run(
          `UPDATE products
           SET exported_at = ?, export_count = COALESCE(export_count, 0) + 1
           WHERE region = 'sg' AND item_id IN (${ph})`,
          [now, ...chunk]
        );
      }
    } catch (_) {}
  }
  const port = opts.port !== undefined ? Number(opts.port) : Number(process.env.PORT || 8787);
  const teamApiKey = (opts.teamApiKey ?? process.env.TEAM_API_KEY ?? '').trim();

  let actualPort = port;
  const chromeManager = new MultiChromeManager({
    db,
    dataDir,
    extensionDir,
    getServerPort: () => actualPort,
    teamApiKey,
  });
  const tunnelManager = new LocalTunnelManager(() => actualPort);

  // Active SSE sessions for legacy MCP HTTP+SSE clients (sessionId -> res)
  const mcpSseSessions = new Map();

  // Built-in Local Webhook Receiver Inbox (for instant testing without external n8n)
  const inboxJsonlPath = path.join(dataDir, 'webhook_inbox_sg.jsonl');
  let localWebhookInboxCount = 0;
  let localWebhookInboxItems = [];

  function checkAuth(req, urlObj) {
    if (!teamApiKey) return true;
    const headerKey = (req.headers['x-team-key'] || '').trim();
    const bearer = String(req.headers['authorization'] || '').replace(/^Bearer\s+/i, '').trim();
    const queryKey = (urlObj.searchParams.get('key') || '').trim();
    return headerKey === teamApiKey || bearer === teamApiKey || queryKey === teamApiKey;
  }

  async function buildProductsQuery(reqDb, searchParams, forExport = false, onlyIds = false) {
    const where = [`region = 'sg'`];
    const params = [];

    if (String(searchParams.get('hide_exported') || '') === '1') {
      where.push(`COALESCE(exported_at, 0) = 0`);
    }

    const q = (searchParams.get('q') || '').trim();
    if (q) {
      where.push(`(LOWER(name) LIKE ? OR item_id = ? OR shop_id = ? OR LOWER(shop_name) LIKE ? OR LOWER(source_target) LIKE ?)`);
      const like = `%${q.toLowerCase()}%`;
      params.push(like, q, q, like, like);
    }

    // Fast indexed session filter (`source_campaign_id = runId`) — replaces 85KB URL `ids_only` payloads!
    const campId = (searchParams.get('campaign_id') || '').trim();
    if (campId === '__EMPTY__') {
      where.push(`1 = 0`);
    } else if (campId) {
      where.push(`source_campaign_id = ?`);
      params.push(campId);
    }

    // Filter to specific session item_ids (legacy / small sets)
    const idsCsv = (searchParams.get('ids_only') || '').trim();
    if (idsCsv === '__EMPTY__') {
      where.push(`1 = 0`);
    } else if (idsCsv) {
      const idList = idsCsv.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 900);
      if (idList.length) {
        where.push(`item_id IN (${idList.map(() => '?').join(',')})`);
        params.push(...idList);
      }
    }

    if (searchParams.get('only_xtra') === '1') {
      where.push(`COALESCE(seller_commission_rate, 0) > 0`);
    }

    const commStatus = (searchParams.get('comm_status') || '').trim();
    if (commStatus && commStatus !== 'all') {
      where.push(`commission_status = ?`);
      params.push(commStatus);
    }

    const whState = (searchParams.get('warehouse_state') || '').trim();
    if (whState === 'crawled' || whState === '0') {
      where.push(`COALESCE(in_warehouse, 0) = 0`);
    } else if (whState === 'warehouse' || whState === '1') {
      where.push(`COALESCE(in_warehouse, 0) = 1`);
    }

    const imgFilter = (searchParams.get('img_filter') || '').trim();
    if (imgFilter === 'checked') {
      where.push(`images_count IS NOT NULL AND images_count > 0`);
    } else if (imgFilter === 'unchecked') {
      where.push(`images_count IS NULL`);
    } else if (imgFilter === 'lt5') {
      where.push(`images_count IS NOT NULL AND images_count < 5`);
    } else if (imgFilter === 'lt10') {
      where.push(`images_count IS NOT NULL AND images_count < 10`);
    } else if (imgFilter === 'gte5') {
      where.push(`images_count IS NOT NULL AND images_count >= 5`);
    } else if (imgFilter === 'gte10') {
      where.push(`images_count IS NOT NULL AND images_count >= 10`);
    }

    if (searchParams.get('exclude_gifts') === '1') {
      where.push(`(
        LOWER(name) NOT LIKE '%not for sale%'
        AND LOWER(name) NOT LIKE '%[gwp]%'
        AND LOWER(name) NOT LIKE '%gwp %'
        AND LOWER(name) NOT LIKE '% gwp%'
        AND LOWER(name) NOT LIKE '%free gift%'
        AND LOWER(name) NOT LIKE '%gift with purchase%'
        AND LOWER(name) NOT LIKE '%do not buy%'
        AND LOWER(name) NOT LIKE '%complimentary%'
        AND NOT (COALESCE(price, 0) >= 980 AND COALESCE(sold_30d, 0) = 0)
      )`);
    }

    const excludeWordsRaw = (searchParams.get('exclude_words') || '').trim();
    if (excludeWordsRaw) {
      const exList = excludeWordsRaw
        .split(/[,;|]+/)
        .map((w) => w.trim().toLowerCase())
        .filter((w) => w.length >= 2)
        .slice(0, 15);
      for (const w of exList) {
        where.push(`LOWER(name) NOT LIKE ?`);
        params.push(`%${w}%`);
      }
    }

    const numFilters = [
      ['min_comm_money', 'commission_money >= ?'],
      ['min_comm_rate', 'commission_rate >= ?'],
      ['min_sold', 'sold_30d >= ?'],
      ['min_price', 'price >= ?'],
      ['max_price', 'price > 0 AND price <= ?'],
      ['min_velocity', 'velocity_daily >= ?'],
      ['min_opp', 'opportunity_score >= ?'],
      ['min_rating', 'rating_star >= ?'],
    ];
    for (const [param, clause] of numFilters) {
      const raw = searchParams.get(param);
      if (raw !== null && raw !== '' && Number(raw) > 0) {
        where.push(clause);
        params.push(Number(raw));
      }
    }

    const maxSat = searchParams.get('max_sat');
    if (maxSat !== null && maxSat !== '' && Number(maxSat) < 100) {
      where.push(`saturation_score <= ?`);
      params.push(Number(maxSat));
    }

    const maxRc = searchParams.get('max_rcount');
    if (maxRc !== null && maxRc !== '' && Number(maxRc) > 0) {
      where.push(`rating_count <= ?`);
      params.push(Number(maxRc));
    }

    const sortMap = {
      opportunity: 'opportunity_score DESC, velocity_daily DESC',
      velocity: 'velocity_daily DESC, opportunity_score DESC',
      comm_money: 'COALESCE(commission_money, 0) DESC, sold_30d DESC',
      comm_rate: 'COALESCE(commission_rate, 0) DESC, sold_30d DESC',
      price_asc: 'CASE WHEN COALESCE(price, 0) <= 0 THEN 999999 ELSE price END ASC, sold_30d DESC',
      comm_ev: 'commission_ev_30d DESC',
      sold_30d: 'sold_30d DESC',
      low_sat: 'saturation_score ASC, opportunity_score DESC',
      recent: 'last_seen_at DESC',
    };
    const sortKey = searchParams.get('sort') || 'opportunity';
    const orderBy = sortMap[sortKey] || sortMap.opportunity;

    const whereSql = `WHERE ${where.join(' AND ')}`;
    const countRow = await reqDb.get(`SELECT COUNT(*) AS total FROM products ${whereSql}`, params);
    const total = Number(countRow?.total) || 0;

    if (onlyIds) {
      const idRows = await reqDb.all(
        `SELECT item_id FROM products ${whereSql} ORDER BY ${orderBy} LIMIT 100000`,
        params
      );
      return { ok: true, total, item_ids: idRows.map((r) => String(r.item_id)) };
    }

    const limit = forExport ? 50000 : Math.min(5000, Math.max(1, Number(searchParams.get('limit')) || 5));
    const offset = forExport ? 0 : Math.max(0, Number(searchParams.get('offset')) || 0);

    const rows = await reqDb.all(
      `SELECT * FROM products ${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );
    return { total, limit, offset, rows };
  }

  const mcpCtx = { db, chromeManager };

  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }

    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;
    const workspaceId = resolveWorkspaceId(req, urlObj);
    const db = await getWorkspaceDb(workspaceId);

    try {
      if (req.method === 'GET' && pathname === '/api/workspaces') {
        const countRow = await db.get(`SELECT COUNT(*) AS c FROM products WHERE region = 'sg'`);
        return sendJson(res, 200, {
          ok: true,
          current: workspaceId,
          workspaces: listExistingWorkspaces(),
          productsCount: Number(countRow?.c) || 0,
        });
      }

      // ======================================================================
      // AUTONOMOUS 5-STEP AI AGENT PIPELINE (MUSE -> SHOPEE -> >1 USD -> ASSETS -> EXCEL VIDEO)
      // ======================================================================
      if (req.method === 'GET' && pathname === '/api/agent/pipeline/state') {
        const lite = urlObj.searchParams.get('lite') === '1';
        const config = await getAgentPipelineConfig(db, workspaceId);
        return sendJson(res, 200, { ok: true, config, state: getAgentPipelineState(workspaceId, { lite }) });
      }

      if (req.method === 'POST' && pathname === '/api/agent/pipeline/run') {
        const body = await readJsonBody(req);
        const state = await startAgentPipeline({ db, workspaceId, dataDir }, body);
        return sendJson(res, 200, { ok: state.status !== 'error', state });
      }

      if (req.method === 'POST' && pathname === '/api/agent/keywords/turbo') {
        try {
          const body = await readJsonBody(req);
          const niche = String(body.niche || '').trim();
          const count = Math.max(1, Math.min(500, Number(body.count ?? body.keywordCount ?? 30) || 30));
          if (!niche) {
            return sendJson(res, 400, { ok: false, error: 'Vui lòng nhập chủ đề / ngách sản phẩm để cào từ khóa.' });
          }
          const result = await generateShopeeTurboKeywords(niche, count);
          return sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
        }
      }

      if (req.method === 'POST' && pathname === '/api/agent/config') {
        const body = await readJsonBody(req);
        const patch = {};
        if (body.keyword_source || body.keywordSource) {
          const ks = String(body.keyword_source || body.keywordSource).trim();
          if (['shopee_turbo', 'muse', 'hybrid'].includes(ks)) patch.keywordSource = ks;
        }
        if (body.limit_per_keyword !== undefined || body.limitPerKeyword !== undefined) {
          const lim = Number(body.limit_per_keyword ?? body.limitPerKeyword);
          patch.limitPerKeyword = Number.isFinite(lim) && lim > 0 ? Math.floor(lim) : 0;
        }
        if (body.sort_by || body.sortBy) {
          const sb = String(body.sort_by || body.sortBy).trim();
          if (['relevancy', 'sales', 'ctime'].includes(sb)) patch.sortBy = sb;
        }
        if (body.step4_mode || body.step4Mode) patch.step4Mode = body.step4_mode || body.step4Mode;
        if (body.cdp_browsers !== undefined || body.cdpBrowsers !== undefined) {
          patch.cdpBrowsers = Math.min(20, Math.max(1, Number(body.cdp_browsers ?? body.cdpBrowsers) || 10));
        }
        if (body.cdp_tabs !== undefined || body.cdpTabsPerBrowser !== undefined) {
          patch.cdpTabsPerBrowser = Math.min(4, Math.max(1, Number(body.cdp_tabs ?? body.cdpTabsPerBrowser) || 2));
        }
        if (body.image_api_endpoints !== undefined || body.imageApiEndpoints !== undefined) {
          const rawEps = body.image_api_endpoints ?? body.imageApiEndpoints;
          const arr = Array.isArray(rawEps) ? rawEps : String(rawEps || '').split(/[\r\n,;]+/);
          patch.imageApiEndpoints = arr.map((s) => String(s || '').trim().replace(/\/+$/, '')).filter((s) => /^https?:\/\//i.test(s));
        }
        const config = await saveAgentPipelineConfig(db, patch, workspaceId);
        return sendJson(res, 200, { ok: true, config });
      }

      if (req.method === 'POST' && pathname === '/api/agent/pipeline/stop') {
        return sendJson(res, 200, { ok: true, state: stopAgentPipeline(workspaceId) });
      }

      if (req.method === 'POST' && pathname === '/api/agent/pipeline/resume') {
        try {
          const state = await resumeAgentPipeline({ db, workspaceId, dataDir });
          return sendJson(res, 200, { ok: state.status !== 'error', state });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
        }
      }

      if (req.method === 'POST' && pathname === '/api/agent/pipeline/export-checkpoint') {
        try {
          const out = await exportCheckpointPartialResults(db, workspaceId);
          res.writeHead(200, {
            'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'Content-Disposition': `attachment; filename="${out.fileName}"`,
            'X-Exported-Count': String(out.totalItems),
            ...CORS_HEADERS,
          });
          res.end(out.buffer);
          return;
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
        }
      }

      if (req.method === 'POST' && pathname === '/api/agent/pipeline/discard-checkpoint') {
        const out = discardAgentCheckpoint(workspaceId);
        return sendJson(res, 200, out);
      }

      if (req.method === 'GET' && pathname === '/api/agent/pipeline/rescuable-links') {
        try {
          const snap = await collectRescuableLinksSnapshot(db, workspaceId, {
            include_checkpoint: urlObj.searchParams.get('checkpoint') !== '0',
            include_last_run: urlObj.searchParams.get('last_run') === '1',
            include_latest_excel: urlObj.searchParams.get('latest_excel') === '1',
            include_recent_cache: urlObj.searchParams.get('recent_cache') === '1',
          });
          return sendJson(res, 200, snap);
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
        }
      }

      if (req.method === 'POST' && pathname === '/api/agent/pipeline/recheck-links') {
        try {
          const body = await readJsonBody(req, 30 * 1024 * 1024);
          const state = await recheckLinksCommissionPipeline({ db, workspaceId, dataDir }, body);
          return sendJson(res, 200, { ok: state.status !== 'error', state });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
        }
      }

      if (req.method === 'GET' && pathname === '/api/agent/pipeline/download') {
        const st = getAgentPipelineState(workspaceId);
        const cfg = await getAgentPipelineConfig(db, workspaceId);
        const targetPath =
          (st.outputPath && fs.existsSync(st.outputPath) && st.outputPath) ||
          (st.latestPath && fs.existsSync(st.latestPath) && st.latestPath) ||
          path.join(cfg.outputDir || 'd:\\shopee-video-pipeline\\data', '05_flow_video_output.xlsx');
        if (!targetPath || !fs.existsSync(targetPath)) {
          return sendJson(res, 404, { ok: false, error: 'Chưa có file Excel nào được AI Agent xuất ra.' });
        }
        const buf = fs.readFileSync(targetPath);
        const fname = path.basename(targetPath);
        res.writeHead(200, {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': `attachment; filename="${fname}"`,
          ...CORS_HEADERS,
        });
        res.end(buf);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/agent/pipeline/open-output-dir') {
        const cfg = await getAgentPipelineConfig(db, workspaceId);
        const dir = cfg.outputDir || 'd:\\shopee-video-pipeline\\data';
        fs.mkdirSync(dir, { recursive: true });
        try {
          if (process.platform === 'win32') spawn('explorer', [dir], { detached: true, stdio: 'ignore' }).unref();
        } catch (_) {}
        return sendJson(res, 200, { ok: true, path: dir });
      }

      if (req.method === 'POST' && pathname === '/api/agent/pipeline/export-filtered') {
        const body = await readJsonBody(req);
        const out = await exportFilteredAgentResults(db, workspaceId, body);
        if (out.mode === 'batches') {
          if (body.open_dir && process.platform === 'win32') {
            try { spawn('explorer', [out.batchDir], { detached: true, stdio: 'ignore' }).unref(); } catch (_) {}
          }
          return sendJson(res, 200, out);
        }
        res.writeHead(200, {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': `attachment; filename="${out.fileName}"`,
          'X-Exported-Count': String(out.totalItems),
          ...CORS_HEADERS,
        });
        res.end(out.buffer);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/agent/pipeline/queue') {
        const body = await readJsonBody(req);
        const state = await startAgentBatchQueue({ db, workspaceId }, body);
        return sendJson(res, 200, { ok: true, state });
      }

      if (req.method === 'GET' && pathname === '/api/agent/schedule') {
        const schedule = await getAgentScheduleConfig(db);
        return sendJson(res, 200, { ok: true, schedule });
      }

      if (req.method === 'POST' && pathname === '/api/agent/schedule') {
        const body = await readJsonBody(req);
        const schedule = await saveAgentScheduleConfig(db, body);
        return sendJson(res, 200, { ok: true, schedule });
      }

      if (req.method === 'POST' && pathname === '/api/agent/blacklist') {
        const body = await readJsonBody(req);
        const terms = parseBlacklistTerms(body.blacklist_keywords ?? body.blacklistKeywords ?? body.terms ?? '');
        const config = await saveAgentPipelineConfig(db, { blacklistKeywords: terms }, workspaceId);
        return sendJson(res, 200, { ok: true, blacklistKeywords: config.blacklistKeywords || [], config });
      }
      // ======================================================================
      // A. ZERO-TOUCH CHROME WORKER BOOTSTRAP PAGE
      // ======================================================================
      if (req.method === 'GET' && pathname === '/worker-bootstrap') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>SG Chrome Worker Bootstrap</title></head>
<body style="background:#111827;color:#e5e7eb;font-family:sans-serif;padding:24px;">
  <h3>🇸🇬 Đang kích hoạt Shopee SG Chrome Worker...</h3>
  <p id="msg">Extension sẽ tự động nhận diện cấu hình và chuyển hướng sang shopee.sg.</p>
</body></html>`);
        return;
      }

      // ======================================================================
      // B. MODEL CONTEXT PROTOCOL (MCP) ENDPOINTS FOR META MUSE AI
      // ======================================================================
      if (pathname === '/mcp') {
        if (!checkAuth(req, urlObj)) return sendJson(res, 401, { error: 'Unauthorized MCP access' });

        if (req.method === 'POST') {
          const payload = await readJsonBody(req);
          const sessionId = req.headers['mcp-session-id'] || 'mcp_' + crypto.randomUUID();

          if (Array.isArray(payload)) {
            const responses = [];
            for (const item of payload) {
              const out = await handleMcpJsonRpc(mcpCtx, item);
              if (out) responses.push(out);
            }
            if (!responses.length) {
              res.writeHead(202, { ...CORS_HEADERS, 'Mcp-Session-Id': sessionId });
              res.end();
              return;
            }
            return sendJson(res, 200, responses, { 'Mcp-Session-Id': sessionId });
          }

          const singleOut = await handleMcpJsonRpc(mcpCtx, payload);
          if (!singleOut) {
            res.writeHead(202, { ...CORS_HEADERS, 'Mcp-Session-Id': sessionId });
            res.end();
            return;
          }
          return sendJson(res, 200, singleOut, { 'Mcp-Session-Id': sessionId });
        }

        if (req.method === 'GET') {
          const accept = String(req.headers['accept'] || '');
          if (accept.includes('text/event-stream')) {
            res.writeHead(200, {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache',
              Connection: 'keep-alive',
              ...CORS_HEADERS,
            });
            const ka = setInterval(() => res.write(': keepalive\n\n'), 20000);
            req.on('close', () => clearInterval(ka));
            return;
          }
          return sendJson(res, 200, {
            ok: true,
            protocol: 'MCP Streamable HTTP (2025-03-26 & 2024-11-05)',
            endpoint: '/mcp',
            sseEndpoint: '/mcp/sse',
            toolsCount: MCP_TOOLS.length,
            tools: MCP_TOOLS.map((t) => t.name),
          });
        }

        if (req.method === 'DELETE') {
          res.writeHead(200, CORS_HEADERS);
          res.end();
          return;
        }
      }

      if (pathname === '/mcp/sse' && req.method === 'GET') {
        if (!checkAuth(req, urlObj)) return sendJson(res, 401, { error: 'Unauthorized MCP SSE' });
        const sessionId = crypto.randomUUID();
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          ...CORS_HEADERS,
        });
        mcpSseSessions.set(sessionId, res);
        const keyParam = urlObj.searchParams.get('key') ? `&key=${encodeURIComponent(urlObj.searchParams.get('key'))}` : '';
        res.write(`event: endpoint\ndata: /mcp/messages?sessionId=${sessionId}${keyParam}\n\n`);
        const ka = setInterval(() => res.write(': ping\n\n'), 18000);
        req.on('close', () => {
          clearInterval(ka);
          mcpSseSessions.delete(sessionId);
        });
        return;
      }

      if (pathname === '/mcp/messages' && req.method === 'POST') {
        if (!checkAuth(req, urlObj)) return sendJson(res, 401, { error: 'Unauthorized' });
        const sessionId = urlObj.searchParams.get('sessionId') || '';
        const sseRes = mcpSseSessions.get(sessionId);
        const payload = await readJsonBody(req);
        const out = await handleMcpJsonRpc(mcpCtx, payload);
        if (out && sseRes) {
          sseRes.write(`event: message\ndata: ${JSON.stringify(out)}\n\n`);
        }
        res.writeHead(202, CORS_HEADERS);
        res.end('Accepted');
        return;
      }

      // ======================================================================
      // BUILT-IN NATIVE MUSE AI SERVER (OpenAI-Compatible `/v1/*` & `/healthz`)
      // ======================================================================
      if (req.method === 'GET' && pathname === '/healthz') {
        const bState = await getBuiltinMuseState(rootDb);
        return sendJson(res, 200, {
          ok: true,
          service: 'shopee-sg-hunter-muse-builtin',
          cookieCount: bState.cookieCount,
          hasEssential: bState.hasEssential,
          models: ['muse-spark'],
        });
      }

      if (req.method === 'GET' && pathname === '/v1/models') {
        return sendJson(res, 200, {
          object: 'list',
          data: [
            { id: 'muse-spark', object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'muse-builtin' },
          ],
        });
      }

      if (req.method === 'POST' && pathname === '/v1/chat/completions') {
        const bState = await getBuiltinMuseState(rootDb);
        const authHdr = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
        const remoteIp = String(req.socket?.remoteAddress || '');
        const isLocal = remoteIp === '127.0.0.1' || remoteIp === '::1' || remoteIp === '::ffff:127.0.0.1';
        if (!isLocal && bState.apiKey && authHdr !== bState.apiKey) {
          return sendJson(res, 401, { error: { message: 'Sai API Key (Bearer m2a_...) cho Muse AI tích hợp.' } });
        }
        const body = await readJsonBody(req);
        try {
          const completion = await handleBuiltinChatCompletions(rootDb, dataDir, body);
          return sendJson(res, 200, completion);
        } catch (err) {
          return sendJson(res, Number(err?.statusCode) || 500, {
            error: { message: err?.message || String(err) },
          });
        }
      }

      // ======================================================================
      // C. STATIC WEB DASHBOARD
      // ======================================================================
      if (!pathname.startsWith('/api/')) {
        const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const safePath = path.normalize(path.join(PUBLIC_DIR, relPath));
        if (!safePath.startsWith(PUBLIC_DIR)) return sendJson(res, 403, { error: 'Forbidden' });
        if (fs.existsSync(safePath)) {
          const stat = fs.statSync(safePath);
          if (stat.isFile()) {
            const ext = path.extname(safePath).toLowerCase();
            const useGzip = stat.size >= GZIP_MIN_BYTES && COMPRESSIBLE_EXTS.has(ext) && acceptsGzip(req);
            const headers = {
              'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
              'Cache-Control': 'no-store, no-cache, must-revalidate',
              ...(useGzip ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : { 'Content-Length': stat.size }),
            };
            res.writeHead(200, headers);
            const stream = fs.createReadStream(safePath);
            if (useGzip) {
              stream.pipe(createGzip({ level: 6 })).pipe(res);
            } else {
              stream.pipe(res);
            }
            return;
          }
        }
        return sendJson(res, 404, { error: 'Not found' });
      }

      if (pathname === '/api/health') {
        const verInfo = getLocalVersionInfo();
        return sendJson(res, 200, {
          ok: true,
          mode: 'local_web_app',
          version: verInfo.version,
          build: verInfo.build,
          market: SG_META,
          db: db.kind,
          dataDir,
          extensionDir,
          stdioScriptPath: path.resolve(__dirname, 'mcp-stdio.js'),
          chromeBinaryFound: Boolean(detectChromeExecutable()),
          chromeBinaryPath: detectChromeExecutable(),
          mcpEndpoint: '/mcp',
          tunnel: tunnelManager.getState(teamApiKey),
          authRequired: !!teamApiKey,
          serverTime: Date.now(),
        });
      }

      // ======================================================================
      // AUTO-UPDATE & VERSIONING ENDPOINTS (GitHub -> Local App Seamless Update)
      // ======================================================================
      if (req.method === 'GET' && pathname === '/api/system/version') {
        return sendJson(res, 200, {
          ok: true,
          version: getLocalVersionInfo(),
          updater: getUpdaterConfig(),
        });
      }

      if (req.method === 'GET' && pathname === '/api/system/check-update') {
        const info = await checkForGitHubUpdate(8000);
        return sendJson(res, 200, info);
      }

      if (req.method === 'POST' && pathname === '/api/system/apply-update') {
        const body = await readJsonBody(req);
        try {
          const out = await applyGitHubUpdate({ force: Boolean(body.force) });
          const shouldRestart = out.updated && body.restart !== false;
          sendJson(res, 200, { ...out, restarting: shouldRestart });
          if (shouldRestart) {
            const serverCwd = path.resolve(__dirname, '..');
            setTimeout(() => {
              try {
                if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
                server.close(() => {
                  try {
                    const child = spawn(process.execPath, ['src/index.js'], {
                      cwd: serverCwd,
                      detached: true,
                      stdio: 'ignore',
                      windowsHide: true,
                    });
                    child.unref();
                  } catch (_) {}
                  process.exit(0);
                });
              } catch (_) {
                process.exit(0);
              }
            }, 350);
          }
          return;
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
        }
      }

      if (req.method === 'POST' && pathname === '/api/system/shutdown') {
        const remoteIp = String(req.socket?.remoteAddress || '');
        const isLocal = remoteIp === '127.0.0.1' || remoteIp === '::1' || remoteIp === '::ffff:127.0.0.1';
        if (!isLocal) {
          return sendJson(res, 403, { ok: false, error: 'Chỉ cho phép tắt từ máy nội bộ.' });
        }
        sendJson(res, 200, { ok: true, shuttingDown: true });
        setTimeout(() => {
          try {
            if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
            server.close(() => process.exit(0));
          } catch (_) {
            process.exit(0);
          }
        }, 120);
        return;
      }

      // ======================================================================
      // BUILT-IN MUSE AI MANAGEMENT APIS (Cookie / 1-Click Login / Auto-Preset)
      // ======================================================================
      if (req.method === 'GET' && pathname === '/api/muse/builtin/state') {
        const bState = await getBuiltinMuseState(rootDb);
        return sendJson(res, 200, {
          ok: true,
          endpointUrl: `http://127.0.0.1:${actualPort}`,
          apiKey: bState.apiKey,
          cookieCount: bState.cookieCount,
          hasEssential: bState.hasEssential,
          accountLabel: bState.accountLabel,
          browserFound: bState.browserFound,
          lastStatus: bState.lastStatus,
          loginInProgress: builtinMuseEngine.loginInProgress,
          loginStatus: builtinMuseEngine.loginStatus,
        });
      }

      if (req.method === 'POST' && pathname === '/api/muse/builtin/cookies') {
        const body = await readJsonBody(req);
        try {
          const saved = await saveBuiltinMuseCookies(rootDb, body.cookie_raw || '', body.account_label || '');
          // Also automatically wire active Muse API config to built-in server!
          const endpointUrl = `http://127.0.0.1:${actualPort}`;
          await saveMuseApiConfig(db, {
            base_url: endpointUrl,
            api_key: saved.apiKey,
            model: 'muse-spark',
            last_status: saved.lastStatus,
            last_tested_at: Date.now(),
          });
          if (db !== rootDb) {
            await saveMuseApiConfig(rootDb, {
              base_url: endpointUrl,
              api_key: saved.apiKey,
              model: 'muse-spark',
              last_status: saved.lastStatus,
              last_tested_at: Date.now(),
            });
          }
          return sendJson(res, 200, { ok: true, endpointUrl, builtin: { ...saved, cookies: undefined } });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
        }
      }

      if (req.method === 'POST' && pathname === '/api/muse/builtin/browser-login') {
        try {
          const out = await builtinMuseEngine.startInteractiveLogin(rootDb, dataDir);
          const bState = await getBuiltinMuseState(rootDb);
          await saveMuseApiConfig(db, {
            base_url: `http://127.0.0.1:${actualPort}`,
            api_key: bState.apiKey,
            model: 'muse-spark',
          });
          return sendJson(res, 200, out);
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
        }
      }

      if (req.method === 'POST' && pathname === '/api/muse/builtin/activate') {
        const bState = await getBuiltinMuseState(rootDb);
        const endpointUrl = `http://127.0.0.1:${actualPort}`;
        const cfg = await saveMuseApiConfig(db, {
          base_url: endpointUrl,
          api_key: bState.apiKey,
          model: 'muse-spark',
          last_status: bState.cookieCount > 0
            ? `✓ Đã kích hoạt Muse AI tích hợp (${bState.cookieCount} cookie)`
            : `✓ Đã gắn Muse AI tích hợp (${endpointUrl}) — sẵn sàng kết nối`,
          last_tested_at: Date.now(),
        });
        return sendJson(res, 200, { ok: true, config: cfg, endpointUrl });
      }

      if (req.method === 'POST' && pathname === '/api/muse/builtin/clear') {
        const cleared = await clearBuiltinMuseCookies(rootDb);
        return sendJson(res, 200, { ok: true, builtin: { ...cleared, cookies: undefined } });
      }

      if (req.method === 'POST' && pathname === '/api/muse/builtin/export-preset') {
        const body = await readJsonBody(req);
        const out = await exportTeamPresetFile(rootDb, {
          publicMuseUrl: body.public_muse_url || '',
          includeShopee: Boolean(body.include_shopee),
        });
        return sendJson(res, 200, out);
      }

      // Built-in Local Webhook Receiver (accepts POST payloads from flushWebhookQueue / sendTestWebhook)
      if (req.method === 'POST' && pathname === '/api/webhooks/inbox') {
        const payload = await readJsonBody(req);
        localWebhookInboxCount++;
        localWebhookInboxItems.unshift({
          received_at: Date.now(),
          event: req.headers['x-shopee-intel-event'] || payload?.event || 'product.qualified',
          payload,
        });
        if (localWebhookInboxItems.length > 50) localWebhookInboxItems.length = 50;
        fs.promises.appendFile(inboxJsonlPath, JSON.stringify(payload) + '\n', 'utf8').catch(() => {});
        return sendJson(res, 200, { ok: true, received: true, inboxTotal: localWebhookInboxCount });
      }

      if (!checkAuth(req, urlObj)) {
        return sendJson(res, 401, { error: 'Sai hoặc thiếu X-Team-Key' });
      }

      // 1. Overview KPIs (Single-pass aggregated SQL for < 1ms response even at 50k+ rows)
      if (req.method === 'GET' && pathname === '/api/stats') {
        const now = Date.now();
        const [pAgg, sRow, jAgg, wAgg, mAgg] = await Promise.all([
          db.get(
            `SELECT COUNT(*) AS total,
                    SUM(CASE WHEN commission_status = 'ok' THEN 1 ELSE 0 END) AS comm_ok,
                    SUM(CASE WHEN opportunity_score >= 70 AND commission_status = 'ok' THEN 1 ELSE 0 END) AS hi_opp
             FROM products WHERE region = 'sg'`
          ),
          db.get(`SELECT COUNT(*) AS c FROM product_snapshots WHERE region = 'sg'`),
          db.get(
            `SELECT SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pend,
                    SUM(CASE WHEN status = 'leased' THEN 1 ELSE 0 END) AS leased
             FROM jobs WHERE region = 'sg'`
          ),
          db.get(
            `SELECT SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) AS sent,
                    SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pend
             FROM webhook_deliveries WHERE region = 'sg'`
          ),
          db.get(
            `SELECT SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pend,
                    SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END) AS act,
                    SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS done
             FROM muse_tasks`
          ),
        ]);
        const workers = await db.all(`SELECT status, last_heartbeat FROM workers WHERE region = 'sg'`);
        const onlineWorkers = workers.filter(
          (w) => now - Number(w.last_heartbeat) <= WORKER_OFFLINE_MS && w.status !== 'paused_captcha'
        ).length;
        const captchaWorkers = workers.filter((w) => w.status === 'paused_captcha').length;
        const chromeList = await chromeManager.listInstances();

        return sendJson(res, 200, {
          market: SG_META,
          productsTotal: Number(pAgg?.total) || 0,
          commissionOk: Number(pAgg?.comm_ok) || 0,
          highOpportunity: Number(pAgg?.hi_opp) || 0,
          snapshotsTotal: Number(sRow?.c) || 0,
          jobsPending: Number(jAgg?.pend) || 0,
          jobsLeased: Number(jAgg?.leased) || 0,
          webhooksSent: Number(wAgg?.sent) || 0,
          webhooksPending: Number(wAgg?.pend) || 0,
          workersOnline: onlineWorkers,
          workersCaptcha: captchaWorkers,
          workersTotal: workers.length,
          museTasksPending: Number(mAgg?.pend) || 0,
          museTasksActive: Number(mAgg?.act) || 0,
          museTasksDone: Number(mAgg?.done) || 0,
          chromeRunning: chromeList.filter((x) => x.is_running).length,
          chromeTotal: chromeList.length,
        });
      }

      // ======================================================================
      // 1B. LOCAL PC CONTROLS (HTTPS TUNNEL FOR META MUSE WEB & OPEN FOLDER)
      // ======================================================================
      if (req.method === 'GET' && pathname === '/api/local/tunnel') {
        return sendJson(res, 200, tunnelManager.getState(teamApiKey));
      }

      if (req.method === 'POST' && pathname === '/api/local/tunnel/start') {
        const body = await readJsonBody(req);
        await tunnelManager.start(body.provider || 'auto');
        return sendJson(res, 200, tunnelManager.getState(teamApiKey));
      }

      if (req.method === 'POST' && pathname === '/api/local/tunnel/stop') {
        await tunnelManager.stop();
        return sendJson(res, 200, tunnelManager.getState(teamApiKey));
      }

      if (req.method === 'POST' && pathname === '/api/local/open-folder') {
        if (process.platform === 'win32') {
          spawn('explorer.exe', [dataDir], { detached: true, stdio: 'ignore' }).unref();
        }
        return sendJson(res, 200, { ok: true, path: dataDir });
      }

      // ======================================================================
      // 1C. WORKFLOW #1: COMMISSION SCRAPING & LINK CHECKING APIS
      // ======================================================================
      if (req.method === 'GET' && pathname === '/api/commission/resources') {
        const cfg = await getScraperResources(db);
        delete cfg._rawPartnerKey;
        delete cfg._rawSecret;
        delete cfg._sfEntries;
        delete cfg._affEntries;
        return sendJson(res, 200, cfg);
      }

      if (req.method === 'GET' && pathname === '/api/commission/partner-me') {
        const cfg = await getScraperResources(db);
        if (!cfg._rawPartnerKey) {
          return sendJson(res, 400, { error: 'Chưa lưu Viet69 Partner API Key.' });
        }
        const me = await checkViet69PartnerMe({
          apiKey: cfg._rawPartnerKey,
          baseUrl: cfg.partnerApi?.baseUrl,
        });
        return sendJson(res, 200, me);
      }

      if (req.method === 'POST' && pathname === '/api/commission/resources') {
        const body = await readJsonBody(req);
        const saved = await saveScraperResources(db, body);
        return sendJson(res, 200, { ok: true, ...saved });
      }

      if (req.method === 'POST' && pathname === '/api/commission/check-cookies') {
        const body = await readJsonBody(req);
        const report = await checkLiveAffiliateCookiePool(body.affiliatePoolText || '');
        return sendJson(res, 200, { ok: true, ...report });
      }

      // 1-Click Live Cookie Sync (from Chrome Extension or Built-in Shopee Verification Window)
      if (req.method === 'POST' && pathname === '/api/commission/cookies/push-live') {
        const body = await readJsonBody(req);
        try {
          const out = await pushLiveShopeeCookieToDb(db, {
            cookieHeader: body.cookie_header || body.cookie || '',
            proxy: body.proxy || '',
            pool: body.pool || 'storefront',
          });
          return sendJson(res, 200, out);
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
        }
      }

      if (req.method === 'POST' && pathname === '/api/commission/cookies/open-verify') {
        const body = await readJsonBody(req);
        try {
          const st = await shopeeVerifyManager.openVerifyWindow({
            db,
            dataDir,
            proxy: body.proxy || '',
            pool: body.pool || 'storefront',
            targetUrl: body.target_url || 'https://shopee.sg/search?keyword=organizer',
          });
          return sendJson(res, 200, { ok: true, status: st });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
        }
      }

      if (req.method === 'GET' && pathname === '/api/commission/cookies/verify-status') {
        return sendJson(res, 200, { ok: true, status: shopeeVerifyManager.getStatus() });
      }

      if (req.method === 'POST' && pathname === '/api/commission/cookies/capture-now') {
        try {
          const out = await shopeeVerifyManager.captureNow(db, { closeAfter: true });
          return sendJson(res, 200, { ok: true, status: out, saved: out.saved });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
        }
      }

      // ======================================================================
      // MULTI-ACCOUNT SHOPEE SG MANAGER (ISOLATED PROFILES + WEB COOKIE LOGIN)
      // ======================================================================
      if (req.method === 'GET' && pathname === '/api/shopee-accounts') {
        const accounts = await listShopeeAccounts(db);
        return sendJson(res, 200, { ok: true, accounts });
      }

      if (req.method === 'POST' && pathname === '/api/shopee-accounts') {
        const body = await readJsonBody(req);
        try {
          if (body.bulk_text) {
            const out = await bulkImportShopeeAccounts(db, body.bulk_text, body.pool || 'storefront');
            return sendJson(res, 201, out);
          }
          const acc = await createShopeeAccount(db, body);
          return sendJson(res, 201, { ok: true, account: acc });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
        }
      }

      if (req.method === 'POST' && pathname === '/api/shopee-accounts/sync-all') {
        try {
          const out = await syncAllAccountsToPool(db);
          return sendJson(res, 200, out);
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
        }
      }

      if (req.method === 'POST' && pathname === '/api/shopee-accounts/import-from-pool') {
        const out = await importExistingPoolToAccounts(db);
        return sendJson(res, 200, out);
      }

      if (req.method === 'POST' && pathname === '/api/shopee/cookie-pool/health') {
        const body = await readJsonBody(req);
        try {
          let rawText = String(body.storefrontPoolText ?? body.text ?? '');
          if (!rawText.trim()) {
            const resCfg = await getScraperResources(db);
            rawText = String(resCfg.pools?.storefrontPoolText || '');
          }
          const out = await checkStorefrontCookieProxyPool(rawText);
          return sendJson(res, 200, out);
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
        }
      }

      if (req.method === 'POST' && pathname === '/api/shopee/cookie-pool/check-live-captcha') {
        const body = await readJsonBody(req);
        try {
          const rawText = String(body.storefrontPoolText ?? body.text ?? '');
          const out = await checkLiveShopeeCookieCaptchaPool(db, rawText);
          return sendJson(res, 200, out);
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
        }
      }

      if (req.method === 'POST' && pathname === '/api/shopee-accounts/import-json') {
        const body = await readJsonBody(req);
        try {
          const out = await importShopeeJsonEntries(db, {
            entries: Array.isArray(body.entries) ? body.entries : [],
            rawJson: body.raw_json || body.json || '',
            label: body.label || '',
            proxy: body.proxy || '',
            pool: body.pool || 'storefront',
          });
          return sendJson(res, 200, out);
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
        }
      }

      const sgAccOpenMatch = pathname.match(/^\/api\/shopee-accounts\/([^/]+)\/open$/);
      if (req.method === 'POST' && sgAccOpenMatch) {
        const accId = decodeURIComponent(sgAccOpenMatch[1]);
        const body = await readJsonBody(req);
        try {
          const out = await openShopeeAccountBrowser({
            db,
            dataDir,
            id: accId,
            targetUrl: body.target_url || '',
          });
          return sendJson(res, 200, out);
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
        }
      }

      const sgAccCapMatch = pathname.match(/^\/api\/shopee-accounts\/([^/]+)\/capture$/);
      if (req.method === 'POST' && sgAccCapMatch) {
        const accId = decodeURIComponent(sgAccCapMatch[1]);
        const body = await readJsonBody(req);
        try {
          const out = await captureShopeeAccountCookie({
            db,
            id: accId,
            closeAfter: body.close_after !== false,
          });
          return sendJson(res, 200, out);
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
        }
      }

      const sgAccItemMatch = pathname.match(/^\/api\/shopee-accounts\/([^/]+)$/);
      if (sgAccItemMatch && (req.method === 'PATCH' || req.method === 'PUT')) {
        const accId = decodeURIComponent(sgAccItemMatch[1]);
        const body = await readJsonBody(req);
        try {
          const account = await updateShopeeAccount(db, accId, body);
          return sendJson(res, 200, { ok: true, account });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
        }
      }

      if (sgAccItemMatch && req.method === 'DELETE') {
        const accId = decodeURIComponent(sgAccItemMatch[1]);
        const out = await deleteShopeeAccount(db, accId, dataDir);
        return sendJson(res, 200, out);
      }

      if (req.method === 'POST' && pathname === '/api/commission/ping-proxies') {
        const body = await readJsonBody(req);
        const lines = String(body.proxies_text || '')
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 50);
        const results = await Promise.all(lines.map((p) => pingSingleProxy(p)));
        return sendJson(res, 200, { ok: true, results });
      }

      if (req.method === 'GET' && pathname === '/api/commission/state') {
        return sendJson(res, 200, getCommissionRunState(false, workspaceId));
      }

      if (req.method === 'POST' && pathname === '/api/commission/start') {
        const body = await readJsonBody(req);
        const st = await startCommissionWorkflow({ db, workspaceId }, body);
        return sendJson(res, 200, { ok: true, state: st });
      }

      if (req.method === 'POST' && pathname === '/api/commission/stop') {
        return sendJson(res, 200, { ok: true, state: stopCommissionRun(workspaceId) });
      }

      // ======================================================================
      // 2. MULTI-CHROME SERVER FLEET MANAGEMENT APIS
      // ======================================================================
      if (req.method === 'GET' && pathname === '/api/chrome/instances') {
        const instances = await chromeManager.listInstances();
        return sendJson(res, 200, {
          chromeBinary: detectChromeExecutable(),
          instances,
        });
      }

      if (req.method === 'POST' && pathname === '/api/chrome/instances') {
        const body = await readJsonBody(req);
        const inst = await chromeManager.createOrUpdateInstance(body);
        let launchRes = null;
        if (body.start_now) {
          launchRes = await chromeManager.startInstance(inst.id, { headless: Boolean(inst.headless) });
        }
        return sendJson(res, 201, { ok: true, instance: inst, launched: launchRes });
      }

      if (req.method === 'POST' && pathname === '/api/chrome/batch') {
        const body = await readJsonBody(req);
        const proxies = String(body.proxies_text || '')
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        const created = await chromeManager.createBatchInstances({
          count: Number(body.count) || 3,
          prefix: body.prefix || 'CHROME-SG',
          headless: body.headless !== false,
          proxies,
        });
        const started = [];
        if (body.start_now !== false) {
          for (const c of created) {
            const r = await chromeManager.startInstance(c.id, { headless: body.headless !== false });
            started.push(r);
          }
        }
        return sendJson(res, 201, { ok: true, created, started });
      }

      const chrStartMatch = pathname.match(/^\/api\/chrome\/instances\/([^/]+)\/start$/);
      if (req.method === 'POST' && chrStartMatch) {
        const body = await readJsonBody(req);
        const out = await chromeManager.startInstance(decodeURIComponent(chrStartMatch[1]), {
          headless: body.headless !== undefined ? Boolean(body.headless) : undefined,
          openUrl: body.open_url || undefined,
        });
        return sendJson(res, 200, out);
      }

      const chrStopMatch = pathname.match(/^\/api\/chrome\/instances\/([^/]+)\/stop$/);
      if (req.method === 'POST' && chrStopMatch) {
        const out = await chromeManager.stopInstance(decodeURIComponent(chrStopMatch[1]));
        return sendJson(res, 200, out);
      }

      const chrShotMatch = pathname.match(/^\/api\/chrome\/instances\/([^/]+)\/screenshot$/);
      if (req.method === 'GET' && chrShotMatch) {
        const shot = await chromeManager.captureScreenshot(decodeURIComponent(chrShotMatch[1]));
        return sendJson(res, 200, shot);
      }

      const chrCookieMatch = pathname.match(/^\/api\/chrome\/instances\/([^/]+)\/cookies$/);
      if (req.method === 'POST' && chrCookieMatch) {
        const instId = decodeURIComponent(chrCookieMatch[1]);
        const body = await readJsonBody(req);
        const parsed = parseUniversalCookies(body.cookie_raw || '', body.target_url || 'https://shopee.sg');
        const out = await chromeManager.injectCookiesAndOpen(instId, parsed.cookies, parsed.targetUrl, {
          headless: body.headless !== undefined ? Boolean(body.headless) : undefined,
        });
        return sendJson(res, 200, { ok: true, targetUrl: parsed.targetUrl, ...out });
      }

      const chrDelMatch = pathname.match(/^\/api\/chrome\/instances\/([^/]+)$/);
      if (req.method === 'DELETE' && chrDelMatch) {
        await chromeManager.deleteInstance(decodeURIComponent(chrDelMatch[1]));
        return sendJson(res, 200, { ok: true });
      }

      // ======================================================================
      // 3. MUSE AI COOKIE ACCOUNTS & TASK DISPATCHER APIS
      // ======================================================================
      if (req.method === 'GET' && pathname === '/api/muse/accounts') {
        const reqPool = urlObj.searchParams.get('pool') === 'project' ? 'project' : 'chatbot';
        const rows = await db.all(
          `SELECT id, COALESCE(pool, 'chatbot') AS pool, name, muse_url, chrome_instance_id, cookie_count, proxy_server, status, status_note, last_login_at, created_at
           FROM muse_accounts
           WHERE COALESCE(pool, 'chatbot') = ?
           ORDER BY created_at ASC`,
          [reqPool]
        );
        const chromeList = await chromeManager.listInstances();
        const chrMap = new Map(chromeList.map((c) => [c.id, c]));
        const accounts = rows.map((a) => {
          const chr = chrMap.get(a.chrome_instance_id);
          return {
            ...a,
            is_running: Boolean(chr?.is_running),
            pid: chr?.pid || null,
            runtime_headless: chr ? chr.runtime_headless : true,
          };
        });
        return sendJson(res, 200, { pool: reqPool, accounts });
      }

      if (req.method === 'POST' && pathname === '/api/muse/accounts/login') {
        const body = await readJsonBody(req);
        const pool = body.pool === 'project' ? 'project' : 'chatbot';
        const rawCookie = String(body.cookie_raw || '').trim();
        const userUrl = String(body.muse_url || '').trim();
        const parsed = parseUniversalCookies(rawCookie, userUrl || 'https://www.meta.ai');
        const finalMuseUrl = userUrl || parsed.targetUrl;

        const baseSlug = String(body.id || body.name || `ACC-${Date.now().toString(36).slice(-4).toUpperCase()}`)
          .trim()
          .replace(/[^a-zA-Z0-9_-]/g, '-');
        const accId = pool === 'project' ? (baseSlug.startsWith('proj_') ? baseSlug : `proj_${baseSlug}`) : baseSlug.replace(/^proj_/, '');
        const accName = String(body.name || baseSlug).trim();
        const chrId = pool === 'project' ? `MUSE-PROJ-${baseSlug.replace(/^proj_/, '')}` : `MUSE-CHATBOT-${accId}`;
        const headless = body.headless !== false;
        const proxyServer = String(body.proxy_server || '').trim();
        const now = Date.now();

        // Register dedicated isolated Chrome profile for this specific pool
        await chromeManager.createOrUpdateInstance({
          id: chrId,
          name: pool === 'project' ? `[Muse Dự Án] ${accName}` : `[Muse ChatBot] ${accName}`,
          proxy_server: proxyServer,
          headless,
          auto_start: 0,
          allow_storefront: false,
          allow_affiliate: false,
          start_url: finalMuseUrl,
          notes: pool === 'project' ? 'Isolated Muse Profile (Other Projects)' : 'Dedicated Shopee SG Muse Chatbot Session',
        });

        const injected = await chromeManager.injectCookiesAndOpen(chrId, parsed.cookies, finalMuseUrl, {
          headless,
          waitAfterNavMs: 2500,
        });

        const note = `Đã nạp ${injected.applied} cookie → ${injected.finalTitle || injected.finalUrl}`;
        await db.run(
          `INSERT INTO muse_accounts
           (id, pool, name, muse_url, chrome_instance_id, cookie_count, cookies_json, proxy_server, status, status_note, last_login_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'logged_in', ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET
             pool = excluded.pool,
             name = excluded.name,
             muse_url = excluded.muse_url,
             chrome_instance_id = excluded.chrome_instance_id,
             cookie_count = excluded.cookie_count,
             cookies_json = excluded.cookies_json,
             proxy_server = excluded.proxy_server,
             status = 'logged_in',
             status_note = excluded.status_note,
             last_login_at = excluded.last_login_at`,
          [accId, pool, accName, finalMuseUrl, chrId, parsed.cookies.length, JSON.stringify(parsed.cookies), proxyServer, note, now, now]
        );

        const saved = await db.get(`SELECT id, pool, name, muse_url, chrome_instance_id, cookie_count, proxy_server, status, status_note, last_login_at FROM muse_accounts WHERE id = ?`, [accId]);
        return sendJson(res, 201, { ok: true, account: saved, injected });
      }

      const museAccOpenMatch = pathname.match(/^\/api\/muse\/accounts\/([^/]+)\/open$/);
      if (req.method === 'POST' && museAccOpenMatch) {
        const accId = decodeURIComponent(museAccOpenMatch[1]);
        const body = await readJsonBody(req);
        const acc = await db.get(`SELECT * FROM muse_accounts WHERE id = ?`, [accId]);
        if (!acc) return sendJson(res, 404, { error: 'Không tìm thấy tài khoản Muse' });

        const cookies = JSON.parse(acc.cookies_json || '[]');
        const headless = body.headless !== undefined ? Boolean(body.headless) : true;
        // Stop first if switching between headless <-> visible window
        await chromeManager.startInstance(acc.chrome_instance_id, { headless, openUrl: acc.muse_url });
        const injected = await chromeManager.injectCookiesAndOpen(acc.chrome_instance_id, cookies, acc.muse_url, {
          headless,
          waitAfterNavMs: 2000,
        });
        await db.run(`UPDATE muse_accounts SET status_note = ?, last_login_at = ? WHERE id = ?`, [
          `Đang chạy (${headless ? 'Headless ngầm' : 'Cửa sổ'}) · ${injected.finalTitle || acc.muse_url}`,
          Date.now(),
          accId,
        ]);
        return sendJson(res, 200, { ok: true, injected });
      }

      const museAccStopMatch = pathname.match(/^\/api\/muse\/accounts\/([^/]+)\/stop$/);
      if (req.method === 'POST' && museAccStopMatch) {
        const accId = decodeURIComponent(museAccStopMatch[1]);
        const acc = await db.get(`SELECT * FROM muse_accounts WHERE id = ?`, [accId]);
        if (acc) await chromeManager.stopInstance(acc.chrome_instance_id);
        return sendJson(res, 200, { ok: true });
      }

      const museAccShotMatch = pathname.match(/^\/api\/muse\/accounts\/([^/]+)\/screenshot$/);
      if (req.method === 'GET' && museAccShotMatch) {
        const accId = decodeURIComponent(museAccShotMatch[1]);
        const acc = await db.get(`SELECT * FROM muse_accounts WHERE id = ?`, [accId]);
        if (!acc) return sendJson(res, 404, { error: 'Không tìm thấy tài khoản Muse' });
        const chrList = await chromeManager.listInstances();
        const isRunning = chrList.some((c) => c.id === acc.chrome_instance_id && c.is_running);
        if (!isRunning) {
          const cookies = JSON.parse(acc.cookies_json || '[]');
          await chromeManager.injectCookiesAndOpen(acc.chrome_instance_id, cookies, acc.muse_url, {
            headless: true,
            waitAfterNavMs: 2200,
          });
        }
        const shot = await chromeManager.captureScreenshot(acc.chrome_instance_id, acc.muse_url);
        return sendJson(res, 200, shot);
      }

      const museAccNavMatch = pathname.match(/^\/api\/muse\/accounts\/([^/]+)\/navigate$/);
      if (req.method === 'POST' && museAccNavMatch) {
        const accId = decodeURIComponent(museAccNavMatch[1]);
        const body = await readJsonBody(req);
        const acc = await db.get(`SELECT * FROM muse_accounts WHERE id = ?`, [accId]);
        if (!acc) return sendJson(res, 404, { error: 'Không tìm thấy tài khoản Muse' });
        let targetUrl = String(body.url || acc.muse_url || 'https://www.meta.ai').trim();
        if (!/^https?:\/\//i.test(targetUrl)) targetUrl = 'https://' + targetUrl;

        await db.run(`UPDATE muse_accounts SET muse_url = ? WHERE id = ?`, [targetUrl, accId]);
        const chrList = await chromeManager.listInstances();
        const isRunning = chrList.some((c) => c.id === acc.chrome_instance_id && c.is_running);
        if (!isRunning) {
          const cookies = JSON.parse(acc.cookies_json || '[]');
          await chromeManager.injectCookiesAndOpen(acc.chrome_instance_id, cookies, targetUrl, {
            headless: true,
            waitAfterNavMs: 2200,
          });
          const shot = await chromeManager.captureScreenshot(acc.chrome_instance_id, targetUrl);
          return sendJson(res, 200, shot);
        }
        const shot = await chromeManager.navigateTab(acc.chrome_instance_id, targetUrl);
        return sendJson(res, 200, shot);
      }

      const museAccClickMatch = pathname.match(/^\/api\/muse\/accounts\/([^/]+)\/click$/);
      if (req.method === 'POST' && museAccClickMatch) {
        const accId = decodeURIComponent(museAccClickMatch[1]);
        const body = await readJsonBody(req);
        const acc = await db.get(`SELECT * FROM muse_accounts WHERE id = ?`, [accId]);
        if (!acc) return sendJson(res, 404, { error: 'Không tìm thấy tài khoản Muse' });
        const shot = await chromeManager.clickOnTab(acc.chrome_instance_id, body.xRatio, body.yRatio, acc.muse_url);
        return sendJson(res, 200, shot);
      }

      const museAccScrollMatch = pathname.match(/^\/api\/muse\/accounts\/([^/]+)\/scroll$/);
      if (req.method === 'POST' && museAccScrollMatch) {
        const accId = decodeURIComponent(museAccScrollMatch[1]);
        const body = await readJsonBody(req);
        const acc = await db.get(`SELECT * FROM muse_accounts WHERE id = ?`, [accId]);
        if (!acc) return sendJson(res, 404, { error: 'Không tìm thấy tài khoản Muse' });
        const shot = await chromeManager.scrollOnTab(
          acc.chrome_instance_id,
          body.xRatio,
          body.yRatio,
          body.deltaY,
          acc.muse_url
        );
        return sendJson(res, 200, shot);
      }

      const museAccDomMatch = pathname.match(/^\/api\/muse\/accounts\/([^/]+)\/dom-data$/);
      if (req.method === 'GET' && museAccDomMatch) {
        const accId = decodeURIComponent(museAccDomMatch[1]);
        const acc = await db.get(`SELECT * FROM muse_accounts WHERE id = ?`, [accId]);
        if (!acc) return sendJson(res, 404, { error: 'Không tìm thấy tài khoản Muse' });
        const dom = await chromeManager.extractMuseDomData(acc.chrome_instance_id, acc.muse_url);
        return sendJson(res, 200, dom);
      }

      if (req.method === 'POST' && pathname === '/api/muse/chat/sync-web') {
        const body = await readJsonBody(req);
        const out = await syncWebMuseConversationToChat({ db, chromeManager }, body.account_id || '');
        return sendJson(res, 200, out);
      }

      if (req.method === 'GET' && pathname === '/api/muse/chat') {
        const messages = await getMuseChatHistory(db);
        return sendJson(res, 200, { ok: true, messages });
      }

      if (req.method === 'POST' && pathname === '/api/muse/chat') {
        const body = await readJsonBody(req);
        const out = await handleMuseChatMessage({ db, chromeManager }, body);
        return sendJson(res, 200, out);
      }

      if (req.method === 'DELETE' && pathname === '/api/muse/chat') {
        const messages = await clearMuseChatHistory(db);
        return sendJson(res, 200, { ok: true, messages });
      }

      if (req.method === 'GET' && pathname === '/api/muse/api-config') {
        const cfg = await getMuseApiConfig(db);
        return sendJson(res, 200, { ok: true, config: cfg });
      }

      if (req.method === 'POST' && (pathname === '/api/muse/api-config' || pathname === '/api/muse/api-config/test')) {
        const body = await readJsonBody(req);
        const saved = await saveMuseApiConfig(db, {
          base_url: body.base_url,
          api_key: body.api_key,
          model: body.model,
          timeout_sec: body.timeout_sec,
        });
        if (pathname.endsWith('/test') || body.test !== false) {
          const testRes = await testMuseApiConnection(saved);
          const updated = await saveMuseApiConfig(db, {
            model: testRes.model || saved.model,
            last_status: testRes.ok ? testRes.message : testRes.error,
            last_tested_at: Date.now(),
          });
          return sendJson(res, 200, {
            ok: testRes.ok,
            config: updated,
            test: testRes,
          });
        }
        return sendJson(res, 200, { ok: true, config: saved });
      }

      // ======================================================================
      // 3B. MUSE AUTO-LOGIN BATCH (EXCEL .XLSX IMPORT, SAMPLE, MULTI-MAIL 6-DIGIT OTP)
      // ======================================================================
      if (req.method === 'GET' && pathname === '/api/muse/autologin/template.xlsx') {
        const buf = buildSampleMuseExcelBuffer();
        res.writeHead(200, {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': 'attachment; filename="mau-tu-dang-nhap-muse.xlsx"',
          'Content-Length': buf.length,
        });
        res.end(buf);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/muse/autologin/export.xlsx') {
        const rows = await getMuseAutoLoginRows(db);
        const sheetRows = [
          ['Tên tài khoản', 'Mail đăng nhập', 'Mật khẩu', 'Hộp thư lấy mã', 'COOKIE', 'Proxy', 'Trạng thái'],
          ...rows.map((r) => [
            r.name || '',
            r.email || '',
            r.mailPassword || '',
            r.mailLink || '',
            r.cookieRaw || '',
            r.proxyServer || '',
            r.statusNote || '',
          ]),
        ];
        const buf = buildXlsxBuffer(sheetRows, 'Ket_Qua_Muse');
        res.writeHead(200, {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': 'attachment; filename="ket-qua-cookie-muse.xlsx"',
          'Content-Length': buf.length,
        });
        res.end(buf);
        return;
      }

      const museAccCookieMatch = pathname.match(/^\/api\/muse\/accounts\/([^/]+)\/cookies$/);
      if (req.method === 'GET' && museAccCookieMatch) {
        const accId = decodeURIComponent(museAccCookieMatch[1]);
        const acc = await db.get(`SELECT id, name, cookie_count, cookies_json FROM muse_accounts WHERE id = ?`, [accId]);
        if (!acc) return sendJson(res, 404, { error: 'Không tìm thấy tài khoản Muse' });
        return sendJson(res, 200, {
          ok: true,
          id: acc.id,
          name: acc.name,
          cookie_count: acc.cookie_count,
          cookies_json: acc.cookies_json || '[]',
        });
      }

      if (req.method === 'GET' && pathname === '/api/muse/autologin/rows') {
        const rows = await getMuseAutoLoginRows(db);
        return sendJson(res, 200, { ok: true, rows, state: getMuseAutoLoginState() });
      }

      if (req.method === 'POST' && pathname === '/api/muse/autologin/import') {
        const body = await readJsonBody(req);
        let rows2d = [];
        const fileName = String(body.fileName || '').toLowerCase();
        if (body.fileBase64) {
          const buf = Buffer.from(String(body.fileBase64), 'base64');
          if (fileName.endsWith('.xlsx') || (buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50)) {
            rows2d = parseXlsxBuffer(buf);
          } else {
            rows2d = parseCsvOrTsvText(buf.toString('utf8'));
          }
        } else if (body.rawText) {
          // Support pasting lines directly (tab, comma, or newline combo strings)
          const lines = String(body.rawText)
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);
          rows2d = lines.map((line) => (line.includes('\t') ? line.split('\t') : [line]));
        }

        const imported = normalizeImportedRows(rows2d);
        if (!imported.length) {
          return sendJson(res, 400, {
            error: 'Không đọc được dòng tài khoản nào từ dữ liệu nhập. Hãy kiểm tra cột "Mail đăng nhập" hoặc bấm "Tải file mẫu".',
          });
        }

        const cur = body.replaceAll ? [] : await getMuseAutoLoginRows(db);
        // Merge by profileId ("trùng tên thì sửa hồ sơ đã có chứ không tạo thêm")
        const byProf = new Map(cur.map((r) => [r.profileId.toLowerCase(), r]));
        for (const item of imported) {
          const key = item.profileId.toLowerCase();
          if (byProf.has(key)) {
            const prev = byProf.get(key);
            byProf.set(key, Object.assign({}, prev, item, { rowId: prev.rowId }));
          } else {
            byProf.set(key, item);
          }
        }
        const saved = await saveMuseAutoLoginRows(db, [...byProf.values()]);
        return sendJson(res, 200, { ok: true, importedCount: imported.length, rows: saved });
      }

      if (req.method === 'POST' && pathname === '/api/muse/autologin/remove') {
        const body = await readJsonBody(req);
        const idsToRemove = new Set(Array.isArray(body.rowIds) ? body.rowIds : []);
        const cur = await getMuseAutoLoginRows(db);
        const kept = body.clearAll ? [] : cur.filter((r) => !idsToRemove.has(r.rowId));
        const saved = await saveMuseAutoLoginRows(db, kept);
        return sendJson(res, 200, { ok: true, rows: saved });
      }

      if (req.method === 'POST' && pathname === '/api/muse/autologin/toggle-select') {
        const body = await readJsonBody(req);
        const cur = await getMuseAutoLoginRows(db);
        for (const r of cur) {
          if (body.all !== undefined) r.selected = Boolean(body.all);
          else if (r.rowId === body.rowId) r.selected = Boolean(body.selected);
        }
        const saved = await saveMuseAutoLoginRows(db, cur);
        return sendJson(res, 200, { ok: true, rows: saved });
      }

      if (req.method === 'POST' && pathname === '/api/muse/autologin/start') {
        const body = await readJsonBody(req);
        const state = await startMuseAutoLoginBatch({ db, chromeManager }, body);
        return sendJson(res, 200, { ok: true, state });
      }

      if (req.method === 'POST' && pathname === '/api/muse/autologin/stop') {
        return sendJson(res, 200, { ok: true, state: stopMuseAutoLoginBatch() });
      }

      if (req.method === 'GET' && pathname === '/api/muse/autologin/state') {
        const rows = await getMuseAutoLoginRows(db);
        return sendJson(res, 200, { ok: true, state: getMuseAutoLoginState(), rows });
      }

      const museAccSendMatch = pathname.match(/^\/api\/muse\/accounts\/([^/]+)\/send-prompt$/);
      if (req.method === 'POST' && museAccSendMatch) {
        const accId = decodeURIComponent(museAccSendMatch[1]);
        const body = await readJsonBody(req);
        const acc = await db.get(`SELECT * FROM muse_accounts WHERE id = ?`, [accId]);
        if (!acc) return sendJson(res, 404, { error: 'Không tìm thấy tài khoản Muse' });

        // Auto-boot Muse Chrome session with stored cookies if not running yet
        const cookies = JSON.parse(acc.cookies_json || '[]');
        const chrList = await chromeManager.listInstances();
        const isRunning = chrList.some((c) => c.id === acc.chrome_instance_id && c.is_running);
        if (!isRunning) {
          await chromeManager.injectCookiesAndOpen(acc.chrome_instance_id, cookies, acc.muse_url, {
            headless: true,
            waitAfterNavMs: 3000,
          });
        }

        let promptText = String(body.prompt || '').trim();
        if (body.task_id) {
          const task = await db.get(`SELECT * FROM muse_tasks WHERE id = ?`, [String(body.task_id)]);
          if (task) {
            promptText =
              `Hãy thực hiện nhiệm vụ săn link sản phẩm Shopee Singapore mã "${task.id}" qua MCP Shopee SG:\n` +
              `- Tiêu đề: ${task.title}\n` +
              `- Yêu cầu ngách: ${task.niche_brief}\n` +
              `- Mục tiêu: thu đủ ${task.target_link_count} link sản phẩm sạch (Giá tối thiểu S$${task.min_price_sgd}, Sold 30d ≥ ${task.min_sold_30d}).\n` +
              `Hãy gọi công cụ muse_get_next_task(task_id="${task.id}"), tự bật Chrome Worker nếu cần, tìm kiếm từ khoá & khám phá các shop bán chạy trên shopee.sg để Extension hút link, lọc bỏ sản phẩm sai ngách rồi gọi muse_complete_task bàn giao kết quả!`;
            await appendMuseTaskLog(db, task.id, `🚀 Đã tự động gửi lệnh giao việc vào phiên Cookie của tài khoản Muse [${acc.name}]`);
          }
        }
        if (!promptText) return sendJson(res, 400, { error: 'Nội dung lệnh gửi Muse đang trống' });

        const sent = await chromeManager.sendPromptToMuseTab(acc.chrome_instance_id, promptText, acc.muse_url);
        return sendJson(res, sent.ok ? 200 : 422, sent);
      }

      const museAccDelMatch = pathname.match(/^\/api\/muse\/accounts\/([^/]+)$/);
      if (req.method === 'DELETE' && museAccDelMatch) {
        const accId = decodeURIComponent(museAccDelMatch[1]);
        const acc = await db.get(`SELECT * FROM muse_accounts WHERE id = ?`, [accId]);
        if (acc) {
          await chromeManager.deleteInstance(acc.chrome_instance_id).catch(() => {});
          await db.run(`DELETE FROM muse_accounts WHERE id = ?`, [accId]);
        }
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'GET' && pathname === '/api/muse/tasks') {
        const rows = await db.all(`SELECT * FROM muse_tasks ORDER BY created_at DESC LIMIT 100`);
        const tasks = rows.map((r) => ({
          ...r,
          keywords_explored: JSON.parse(r.keywords_explored_json || '[]'),
          shops_explored: JSON.parse(r.shops_explored_json || '[]'),
          activity_log: JSON.parse(r.activity_log_json || '[]'),
        }));
        return sendJson(res, 200, { tasks });
      }

      if (req.method === 'POST' && pathname === '/api/muse/tasks') {
        const body = await readJsonBody(req);
        const title = String(body.title || '').trim();
        const nicheBrief = String(body.niche_brief || '').trim();
        if (!nicheBrief) return sendJson(res, 400, { error: 'Vui lòng nhập mô tả ngách / yêu cầu săn link cho Muse AI' });

        const now = Date.now();
        const id = 'mtask_' + crypto.randomUUID().slice(0, 8);
        const taskTitle = title || nicheBrief.slice(0, 56);

        await db.run(
          `INSERT INTO muse_tasks (
            id, title, niche_brief, target_link_count,
            min_price_sgd, max_price_sgd, min_sold_30d, min_rating_star,
            require_commission, preferred_worker_id, auto_webhook,
            status, priority, activity_log_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
          [
            id,
            taskTitle,
            nicheBrief,
            Math.max(5, Number(body.target_link_count) || 100),
            Number(body.min_price_sgd) || 0,
            Number(body.max_price_sgd) || 0,
            Number(body.min_sold_30d) || 0,
            Number(body.min_rating_star) || 0,
            body.require_commission ? 1 : 0,
            String(body.preferred_worker_id || '').trim(),
            body.auto_webhook === false ? 0 : 1,
            Number(body.priority) || 10,
            JSON.stringify([{ ts: now, text: '📋 Đã tạo nhiệm vụ, đang chờ Muse AI nhận qua MCP...' }]),
            now,
          ]
        );
        const created = await db.get(`SELECT * FROM muse_tasks WHERE id = ?`, [id]);
        if (body.run_now) {
          await executeMuseTaskLocally({ db, chromeManager }, id, {
            museAccountId: body.muse_account_id || '',
          });
        }
        return sendJson(res, 201, { ok: true, task: created, startedLocalRun: Boolean(body.run_now) });
      }

      const museRunLocalMatch = pathname.match(/^\/api\/muse\/tasks\/([^/]+)\/run-local$/);
      if (req.method === 'POST' && museRunLocalMatch) {
        const tid = decodeURIComponent(museRunLocalMatch[1]);
        const body = await readJsonBody(req);
        const out = await executeMuseTaskLocally({ db, chromeManager }, tid, {
          museAccountId: body.muse_account_id || '',
        });
        return sendJson(res, 200, out);
      }

      const museTaskStatusMatch = pathname.match(/^\/api\/muse\/tasks\/([^/]+)\/status$/);
      if (req.method === 'POST' && museTaskStatusMatch) {
        const body = await readJsonBody(req);
        const tid = museTaskStatusMatch[1];
        const nextSt = body.status || 'pending';
        await db.run(`UPDATE muse_tasks SET status = ? WHERE id = ?`, [nextSt, tid]);
        await appendMuseTaskLog(db, tid, `Trạng thái chuyển sang: ${nextSt}`);
        return sendJson(res, 200, { ok: true });
      }

      const museTaskLinksMatch = pathname.match(/^\/api\/muse\/tasks\/([^/]+)\/links$/);
      if (req.method === 'GET' && museTaskLinksMatch) {
        const tid = museTaskLinksMatch[1];
        const rows = await db.all(
          `SELECT l.item_id, l.url, l.discovered_via, l.ai_kept, l.ai_note, l.captured_at,
                  p.name, p.shop_id, p.shop_name, p.price, p.commission_rate, p.commission_money,
                  p.sold_30d, p.historical_sold, p.velocity_daily, p.opportunity_score, p.saturation_score, p.rating_star
           FROM muse_task_links l
           LEFT JOIN products p ON p.region = 'sg' AND p.item_id = l.item_id
           WHERE l.task_id = ? AND l.ai_kept = 1
           ORDER BY COALESCE(p.opportunity_score, 0) DESC, l.captured_at DESC`,
          [tid]
        );
        return sendJson(res, 200, { task_id: tid, count: rows.length, links: rows });
      }

      const museExportTxtMatch = pathname.match(/^\/api\/muse\/tasks\/([^/]+)\/export\.txt$/);
      if (req.method === 'GET' && museExportTxtMatch) {
        const tid = museExportTxtMatch[1];
        const rows = await db.all(
          `SELECT url FROM muse_task_links WHERE task_id = ? AND ai_kept = 1 ORDER BY captured_at ASC`,
          [tid]
        );
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Disposition': `attachment; filename="muse-sg-links-${tid}.txt"`,
        });
        res.end(rows.map((r) => r.url).join('\r\n'));
        return;
      }

      const museExportCsvMatch = pathname.match(/^\/api\/muse\/tasks\/([^/]+)\/export\.csv$/);
      if (req.method === 'GET' && museExportCsvMatch) {
        const tid = museExportCsvMatch[1];
        const rows = await db.all(
          `SELECT l.url, l.item_id, l.discovered_via, p.name, p.shop_id, p.shop_name, p.price,
                  p.commission_rate, p.commission_money, p.sold_30d, p.historical_sold,
                  p.velocity_daily, p.opportunity_score, p.saturation_score, p.rating_star
           FROM muse_task_links l
           LEFT JOIN products p ON p.region = 'sg' AND p.item_id = l.item_id
           WHERE l.task_id = ? AND l.ai_kept = 1
           ORDER BY COALESCE(p.opportunity_score, 0) DESC`,
          [tid]
        );
        const cols = [
          ['url', 'Shopee SG Link'],
          ['item_id', 'Item ID'],
          ['name', 'Product Name'],
          ['price', 'Price (SGD)'],
          ['commission_rate', 'Comm (%)'],
          ['commission_money', 'Comm (SGD)'],
          ['sold_30d', 'Sold 30d'],
          ['historical_sold', 'Historical Sold'],
          ['velocity_daily', 'Velocity (/day)'],
          ['opportunity_score', 'Opportunity Score'],
          ['saturation_score', 'Saturation Score'],
          ['rating_star', 'Rating'],
          ['shop_id', 'Shop ID'],
          ['discovered_via', 'Discovered By Muse'],
        ];
        const csv =
          '\uFEFF' +
          [cols.map((c) => csvEscape(c[1])).join(','), ...rows.map((r) => cols.map((c) => csvEscape(r[c[0]])).join(','))].join('\r\n');
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="muse-sg-products-${tid}.csv"`,
        });
        res.end(csv);
        return;
      }

      const museTaskDelMatch = pathname.match(/^\/api\/muse\/tasks\/([^/]+)$/);
      if (req.method === 'DELETE' && museTaskDelMatch) {
        const tid = museTaskDelMatch[1];
        await db.run(`DELETE FROM muse_task_links WHERE task_id = ?`, [tid]);
        await db.run(`DELETE FROM muse_tasks WHERE id = ?`, [tid]);
        return sendJson(res, 200, { ok: true });
      }

      // Real-time Long-Poll for Extension Workers to receive Muse commands immediately
      if (req.method === 'GET' && pathname === '/api/muse/worker-poll') {
        const workerId = (urlObj.searchParams.get('worker_id') || '').trim();
        const waitMs = Math.min(20000, Math.max(0, Number(urlObj.searchParams.get('wait_ms') ?? 12000)));
        if (!workerId) return sendJson(res, 400, { error: 'Missing worker_id' });
        const pollAbort = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) pollAbort.abort();
        });
        const cmd = await waitForMuseWorkerCommand(workerId, waitMs, pollAbort.signal);
        if (pollAbort.signal.aborted) return;
        const activeTask = await db.get(`SELECT id, title, links_collected_count, target_link_count FROM muse_tasks WHERE status = 'in_progress' ORDER BY started_at DESC LIMIT 1`);
        return sendJson(res, 200, { command: cmd, activeMuseTask: activeTask || null });
      }

      if (req.method === 'POST' && pathname === '/api/muse/command-result') {
        const body = await readJsonBody(req);
        const ok = resolveMuseWorkerCommand(String(body.command_id || ''), body);
        return sendJson(res, 200, { ok });
      }

      // Passive Auto-Capture: whenever Extension captures items while an in_progress Muse task is running
      if (req.method === 'POST' && pathname === '/api/muse/passive-capture') {
        const body = await readJsonBody(req);
        const activeTask = body.task_id
          ? await db.get(`SELECT * FROM muse_tasks WHERE id = ?`, [String(body.task_id)])
          : await db.get(`SELECT * FROM muse_tasks WHERE status = 'in_progress' ORDER BY started_at DESC LIMIT 1`);
        if (!activeTask) return sendJson(res, 200, { ok: true, attached: false });

        const rec = await recordItemsForMuseTask(
          db,
          activeTask,
          body.items || [],
          body.discovered_via || 'passive_browse',
          body.worker_id || ''
        );
        return sendJson(res, 200, { ok: true, attached: true, task_id: activeTask.id, ...rec });
      }

      // ======================================================================
      // 4. WORKER HEARTBEAT, MICRO-JOBS, PRODUCTS, CAMPAIGNS & WEBHOOKS
      // ======================================================================
      if (req.method === 'POST' && pathname === '/api/workers/heartbeat') {
        const body = await readJsonBody(req);
        const id = String(body.id || '').trim();
        if (!id) return sendJson(res, 400, { error: 'Missing worker id' });
        const name = String(body.name || id).trim();
        const hasStorefront = body.has_storefront === false ? 0 : 1;
        const hasAffiliate = body.has_affiliate ? 1 : 0;
        const now = Date.now();

        const existing = await db.get(`SELECT * FROM workers WHERE id = ?`, [id]);
        let nextStatus = body.status || existing?.status || 'online';
        let note = body.status_note != null ? String(body.status_note) : (existing?.status_note || '');
        let cooldownUntil = Number(existing?.cooldown_until) || 0;

        if (cooldownUntil > now && nextStatus === 'online') {
          nextStatus = 'cooldown';
        } else if (existing?.status === 'paused_captcha' && !body.clear_captcha) {
          nextStatus = 'paused_captcha';
        } else if (body.clear_captcha) {
          nextStatus = 'online';
          cooldownUntil = 0;
          note = 'Đã gỡ CAPTCHA, sẵn sàng chạy tiếp';
        }

        await db.run(
          `INSERT INTO workers
           (id, name, region, has_storefront, has_affiliate, status, status_note, cooldown_until, last_heartbeat, created_at)
           VALUES (?, ?, 'sg', ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET
             name = excluded.name,
             has_storefront = excluded.has_storefront,
             has_affiliate = excluded.has_affiliate,
             status = excluded.status,
             status_note = excluded.status_note,
             cooldown_until = excluded.cooldown_until,
             last_heartbeat = excluded.last_heartbeat`,
          [id, name, hasStorefront, hasAffiliate, nextStatus, note, cooldownUntil, now, now]
        );

        const activeTask = await db.get(`SELECT id, title FROM muse_tasks WHERE status = 'in_progress' ORDER BY started_at DESC LIMIT 1`);
        return sendJson(res, 200, {
          ok: true,
          id,
          status: nextStatus,
          cooldown_until: cooldownUntil,
          activeMuseTask: activeTask || null,
          market: SG_META,
        });
      }

      if (req.method === 'GET' && pathname === '/api/workers') {
        const now = Date.now();
        const rows = await db.all(`SELECT * FROM workers WHERE region = 'sg' ORDER BY name ASC`);
        const enriched = rows.map((w) => {
          const isStale = now - Number(w.last_heartbeat) > WORKER_OFFLINE_MS;
          return {
            ...w,
            effective_status: isStale && w.status !== 'paused_captcha' ? 'offline' : w.status,
            cooldown_remaining_sec: Math.max(0, Math.ceil(((Number(w.cooldown_until) || 0) - now) / 1000)),
          };
        });
        return sendJson(res, 200, { workers: enriched });
      }

      if (req.method === 'POST' && pathname === '/api/workers/resume') {
        const body = await readJsonBody(req);
        const id = String(body.id || '').trim();
        await db.run(
          `UPDATE workers SET status = 'online', cooldown_until = 0, status_note = 'Đã kích hoạt lại từ Dashboard' WHERE id = ?`,
          [id]
        );
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/workers/lease') {
        const body = await readJsonBody(req);
        const workerId = String(body.worker_id || '').trim();
        if (!workerId) return sendJson(res, 400, { error: 'Missing worker_id' });
        const job = await leaseNextJob(db, workerId);
        return sendJson(res, 200, { job });
      }

      const jobCompleteMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/complete$/);
      if (req.method === 'POST' && jobCompleteMatch) {
        const jobId = jobCompleteMatch[1];
        const body = await readJsonBody(req);
        const job = await db.get(`SELECT * FROM jobs WHERE id = ?`, [jobId]);
        if (!job) return sendJson(res, 404, { error: 'Job not found' });

        const workerId = String(body.worker_id || job.assigned_worker_id || '');
        const payload = JSON.parse(job.payload_json || '{}');
        let affectedIds = [];
        let commJobsSpawned = 0;

        if (job.job_type === 'commission_lookup') {
          const resComm = await applyCommissionUpdates(db, {
            region: 'sg',
            workerId,
            entries: body.entries || [],
          });
          affectedIds = resComm.updatedIds;
        } else {
          const resIngest = await ingestProductsBatch(db, {
            region: 'sg',
            campaignId: job.campaign_id,
            sourceTarget: payload.target || '',
            workerId,
            forceSnapshot: !!payload.forceSnapshot,
            items: body.items || [],
          });
          affectedIds = resIngest.updatedIds;
          if (payload.autoCommission !== false && resIngest.needCommission.length) {
            commJobsSpawned = await enqueueCommissionJobsIfNeeded(db, resIngest.needCommission, job.campaign_id);
          }
        }

        const now = Date.now();
        await db.run(`UPDATE jobs SET status = 'done', finished_at = ?, error_text = '' WHERE id = ?`, [now, jobId]);
        if (workerId) {
          const itemCount = Array.isArray(body.items) ? body.items.length : (Array.isArray(body.entries) ? body.entries.length : 0);
          await db.run(
            `UPDATE workers
             SET status = CASE WHEN status = 'busy' THEN 'online' ELSE status END,
                 requests_total = requests_total + ?,
                 items_total = items_total + ?,
                 last_heartbeat = ?
             WHERE id = ?`,
            [Math.max(1, Number(body.requests_used) || 1), itemCount, now, workerId]
          );
        }

        const whRes = await evaluateProductsForWebhooks(db, 'sg', affectedIds);
        if (whRes.queued > 0) flushWebhookQueue(db).catch(() => {});

        return sendJson(res, 200, {
          ok: true,
          processed: affectedIds.length,
          commissionJobsSpawned: commJobsSpawned,
          webhooksQueued: whRes.queued,
        });
      }

      const jobFailMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/fail$/);
      if (req.method === 'POST' && jobFailMatch) {
        const jobId = jobFailMatch[1];
        const body = await readJsonBody(req);
        await handleJobFailureOrBlock(db, jobId, String(body.worker_id || ''), body);
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/cache/commission-check') {
        const body = await readJsonBody(req);
        const ids = Array.isArray(body.item_ids) ? body.item_ids.map(String).slice(0, 500) : [];
        if (!ids.length) return sendJson(res, 200, { cached: {} });
        const freshCutoff = Date.now() - COMMISSION_CACHE_TTL_MS;
        const placeholders = ids.map(() => '?').join(',');
        const rows = await db.all(
          `SELECT item_id, commission_status, commission_rate, commission_money
           FROM products
           WHERE region = 'sg' AND item_id IN (${placeholders})
             AND commission_status IN ('ok', 'zero') AND commission_updated_at >= ?`,
          [...ids, freshCutoff]
        );
        const cached = {};
        for (const r of rows) {
          cached[r.item_id] = { status: r.commission_status, rate: r.commission_rate, money: r.commission_money };
        }
        return sendJson(res, 200, { cached });
      }

      if (req.method === 'POST' && pathname === '/api/ingest/quick') {
        const body = await readJsonBody(req);
        if (Array.isArray(body.items) && body.items.length) {
          const resIngest = await ingestProductsBatch(db, {
            region: 'sg',
            campaignId: 'quick_panel',
            sourceTarget: body.source_target || 'quick_page',
            workerId: body.worker_id || '',
            forceSnapshot: !!body.force_snapshot,
            items: body.items,
          });
          let commJobs = 0;
          if (body.auto_commission !== false && resIngest.needCommission.length) {
            commJobs = await enqueueCommissionJobsIfNeeded(db, resIngest.needCommission, 'quick_panel');
          }
          const whRes = await evaluateProductsForWebhooks(db, 'sg', resIngest.updatedIds);
          if (whRes.queued > 0) flushWebhookQueue(db).catch(() => {});
          return sendJson(res, 200, {
            ok: true,
            upserted: resIngest.upserted,
            commissionJobsSpawned: commJobs,
            webhooksQueued: whRes.queued,
          });
        }

        if (body.target) {
          const mode = body.mode || 'shop';
          const targets = parseTargetsInput([body.target], mode, Number(body.max_pages) || 5);
          const campId = 'camp_' + crypto.randomUUID();
          const now = Date.now();
          const repeatHours = mode === 'watchlist_shop' ? (Number(body.repeat_hours) || 12) : 0;
          const camp = {
            id: campId,
            name: body.name || `[Quick SG] ${mode}: ${targets[0]?.target || body.target}`,
            region: 'sg',
            mode,
            targets_json: JSON.stringify(targets),
            auto_commission: body.auto_commission === false ? 0 : 1,
            repeat_hours: repeatHours,
            webhook_rule_id: '',
            status: 'active',
            created_at: now,
          };
          await db.run(
            `INSERT INTO campaigns (id, name, region, mode, targets_json, auto_commission, repeat_hours, status, created_at)
             VALUES (?, ?, 'sg', ?, ?, ?, ?, 'active', ?)`,
            [camp.id, camp.name, camp.mode, camp.targets_json, camp.auto_commission, camp.repeat_hours, now]
          );
          const jobsSpawned = await spawnJobsForCampaign(db, camp);
          return sendJson(res, 200, { ok: true, campaign_id: campId, jobsSpawned });
        }
        return sendJson(res, 400, { error: 'Missing items or target' });
      }

      if (req.method === 'GET' && pathname === '/api/products') {
        const data = await buildProductsQuery(db, urlObj.searchParams, false, false);
        return sendJson(res, 200, data);
      }

      if (req.method === 'GET' && pathname === '/api/products/ids') {
        const data = await buildProductsQuery(db, urlObj.searchParams, false, true);
        return sendJson(res, 200, data);
      }

      if (req.method === 'POST' && pathname === '/api/products/links') {
        const body = await readJsonBody(req);
        const ids = Array.isArray(body.item_ids)
          ? [...new Set(body.item_ids.map((x) => String(x || '').trim()).filter(Boolean))]
          : [];
        if (!ids.length) return sendJson(res, 200, { ok: true, links: [] });
        const preferOffer = body.prefer_offer !== false;
        const linkKind = String(body.link_kind || '').trim(); // 'image' | 'link_and_image' | ''
        const onlyOk = Boolean(body.only_ok);
        const links = [];
        const CHUNK = 400;
        for (let i = 0; i < ids.length; i += CHUNK) {
          const slice = ids.slice(i, i + CHUNK);
          const ph = slice.map(() => '?').join(',');
          const rows = await db.all(
            `SELECT item_id, url, offer_link, image_url, images_count, commission_status, commission_rate
             FROM products
             WHERE region = 'sg' AND item_id IN (${ph})`,
            slice
          );
          const rowMap = new Map(rows.map((r) => [String(r.item_id), r]));
          for (const id of slice) {
            const r = rowMap.get(id);
            if (!r) continue;
            if (onlyOk && !(r.commission_status === 'ok' && Number(r.commission_rate) > 0)) continue;
            if (linkKind === 'image') {
              if (r.image_url) links.push(r.image_url);
            } else if (linkKind === 'link_and_image') {
              const pUrl = preferOffer ? r.offer_link || r.url : r.url || r.offer_link;
              if (pUrl) links.push(`${pUrl}\t${r.image_url || ''}`);
            } else {
              const lnk = preferOffer ? r.offer_link || r.url : r.url || r.offer_link;
              if (lnk) links.push(lnk);
            }
          }
        }
        return sendJson(res, 200, { ok: true, count: links.length, links });
      }

      if (req.method === 'POST' && pathname === '/api/products/delete') {
        const body = await readJsonBody(req);
        let idsToDelete = [];

        if (Array.isArray(body.item_ids) && body.item_ids.length > 0) {
          idsToDelete = [...new Set(body.item_ids.map((x) => String(x || '').trim()).filter(Boolean))];
        } else if (body.by_filter && typeof body.filter_query === 'string') {
          const sp = new URLSearchParams(body.filter_query);
          const matched = await buildProductsQuery(db, sp, true);
          idsToDelete = (matched.rows || []).map((r) => String(r.item_id)).filter(Boolean);
        }

        if (!idsToDelete.length) {
          return sendJson(res, 200, { ok: true, deletedCount: 0 });
        }

        let deletedCount = 0;
        await db.transaction(async (tx) => {
          const CHUNK = 400;
          for (let i = 0; i < idsToDelete.length; i += CHUNK) {
            const slice = idsToDelete.slice(i, i + CHUNK);
            const ph = slice.map(() => '?').join(',');
            const r = await tx.run(`DELETE FROM products WHERE region = 'sg' AND item_id IN (${ph})`, slice);
            deletedCount += Number(r?.changes ?? slice.length);
            await tx.run(`DELETE FROM product_snapshots WHERE region = 'sg' AND item_id IN (${ph})`, slice);
            await tx.run(`DELETE FROM muse_task_links WHERE item_id IN (${ph})`, slice);
          }
        });

        return sendJson(res, 200, { ok: true, deletedCount });
      }

      if (req.method === 'POST' && pathname === '/api/products/warehouse-move') {
        const body = await readJsonBody(req);
        const idsToMove = Array.isArray(body.item_ids)
          ? [...new Set(body.item_ids.map((x) => String(x || '').trim()).filter(Boolean))]
          : [];
        if (!idsToMove.length) {
          return sendJson(res, 400, { error: 'Chưa chọn sản phẩm nào.' });
        }
        const targetState = Number(body.in_warehouse) === 0 ? 0 : 1;
        const pushedAt = targetState === 1 ? Date.now() : 0;
        let updatedCount = 0;
        const CHUNK = 400;
        await db.transaction(async (tx) => {
          for (let i = 0; i < idsToMove.length; i += CHUNK) {
            const slice = idsToMove.slice(i, i + CHUNK);
            const ph = slice.map(() => '?').join(',');
            const r = await tx.run(
              `UPDATE products SET in_warehouse = ?, warehouse_pushed_at = ? WHERE region = 'sg' AND item_id IN (${ph})`,
              [targetState, pushedAt, ...slice]
            );
            updatedCount += Number(r?.changes ?? slice.length);
          }
        });
        return sendJson(res, 200, { ok: true, updatedCount, in_warehouse: targetState });
      }

      if (req.method === 'GET' && pathname === '/api/products/export.csv') {
        const data = await buildProductsQuery(db, urlObj.searchParams, true);
        await markProductsExported(db, (data.rows || []).map((r) => r.item_id));
        const cols = [
          ['item_id', 'Item ID'],
          ['shop_id', 'Shop ID'],
          ['shop_name', 'Shop Name'],
          ['name', 'Product Name'],
          ['price', 'Price (SGD)'],
          ['commission_rate', 'Total Comm (%)'],
          ['seller_commission_rate', 'Shop Xtra Comm (%)'],
          ['commission_money', 'Comm Money (SGD)'],
          ['commission_status', 'Comm Status'],
          ['offer_link', 'Affiliate OfferLink'],
          ['url', 'Shopee SG URL'],
          ['sold_30d', 'Sold 30d'],
          ['historical_sold', 'Historical Sold'],
          ['rating_star', 'Rating Star'],
          ['rating_count', 'Rating Count'],
          ['opportunity_score', 'Opportunity Score'],
          ['saturation_score', 'Saturation Score'],
          ['velocity_daily', 'Velocity (/day)'],
          ['source_target', 'Source'],
        ];
        const headerLine = cols.map((c) => csvEscape(c[1])).join(',');
        const bodyLines = data.rows.map((r) => cols.map((c) => csvEscape(r[c[0]])).join(','));
        const csv = '\uFEFF' + [headerLine, ...bodyLines].join('\r\n');
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="shopee-sg-intel-${Date.now()}.csv"`,
        });
        res.end(csv);
        return;
      }

      const snapMatch = pathname.match(/^\/api\/products\/([^/]+)\/snapshots$/);
      if (req.method === 'GET' && snapMatch) {
        const itemId = snapMatch[1];
        const snaps = await db.all(
          `SELECT * FROM product_snapshots WHERE region = 'sg' AND item_id = ? ORDER BY captured_at ASC LIMIT 60`,
          [itemId]
        );
        return sendJson(res, 200, { item_id: itemId, snapshots: snaps });
      }

      if (req.method === 'GET' && pathname === '/api/campaigns') {
        const list = await db.all(`SELECT * FROM campaigns WHERE region = 'sg' ORDER BY created_at DESC LIMIT 100`);
        const out = [];
        for (const c of list) {
          const counts = await db.all(`SELECT status, COUNT(*) AS cnt FROM jobs WHERE campaign_id = ? GROUP BY status`, [c.id]);
          const jobStats = { pending: 0, leased: 0, done: 0, failed: 0 };
          for (const r of counts) jobStats[r.status] = Number(r.cnt) || 0;
          out.push({ ...c, targets: JSON.parse(c.targets_json || '[]'), jobStats });
        }
        return sendJson(res, 200, { campaigns: out });
      }

      if (req.method === 'POST' && pathname === '/api/campaigns') {
        const body = await readJsonBody(req);
        const mode = body.mode || 'keyword';
        const targets = parseTargetsInput(body.targets || '', mode, Number(body.max_pages) || 5);
        if (!targets.length) return sendJson(res, 400, { error: 'Nhập ít nhất 1 Shop ID hoặc Từ khoá hợp lệ' });

        const now = Date.now();
        const camp = {
          id: 'camp_' + crypto.randomUUID(),
          name: String(body.name || `SG ${mode} (${targets.length} mục)`).trim(),
          region: 'sg',
          mode,
          targets_json: JSON.stringify(targets),
          auto_commission: body.auto_commission === false ? 0 : 1,
          repeat_hours: Math.max(0, Number(body.repeat_hours) || 0),
          webhook_rule_id: String(body.webhook_rule_id || ''),
          status: 'active',
          created_at: now,
        };

        await db.run(
          `INSERT INTO campaigns
           (id, name, region, mode, targets_json, auto_commission, repeat_hours, webhook_rule_id, status, created_at)
           VALUES (?, ?, 'sg', ?, ?, ?, ?, ?, 'active', ?)`,
          [camp.id, camp.name, camp.mode, camp.targets_json, camp.auto_commission, camp.repeat_hours, camp.webhook_rule_id, now]
        );
        const jobsSpawned = await spawnJobsForCampaign(db, camp);
        return sendJson(res, 201, { ok: true, campaign: camp, jobsSpawned });
      }

      const campRunMatch = pathname.match(/^\/api\/campaigns\/([^/]+)\/run$/);
      if (req.method === 'POST' && campRunMatch) {
        const camp = await db.get(`SELECT * FROM campaigns WHERE id = ?`, [campRunMatch[1]]);
        if (!camp) return sendJson(res, 404, { error: 'Không tìm thấy chiến dịch' });
        const jobsSpawned = await spawnJobsForCampaign(db, camp);
        return sendJson(res, 200, { ok: true, jobsSpawned });
      }

      const campDelMatch = pathname.match(/^\/api\/campaigns\/([^/]+)$/);
      if (req.method === 'DELETE' && campDelMatch) {
        const cid = campDelMatch[1];
        await db.run(`DELETE FROM jobs WHERE campaign_id = ? AND status = 'pending'`, [cid]);
        await db.run(`DELETE FROM campaigns WHERE id = ?`, [cid]);
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'GET' && pathname === '/api/jobs') {
        const jobs = await db.all(`SELECT * FROM jobs WHERE region = 'sg' ORDER BY created_at DESC LIMIT 80`);
        return sendJson(res, 200, { jobs });
      }

      // ======================================================================
      // GOOGLE SHEETS DIRECT BATCH SYNC APIS
      // ======================================================================
      if (req.method === 'GET' && pathname === '/api/gsheets/config') {
        const [cfg, logs] = await Promise.all([getGoogleSheetsConfig(db), getGoogleSheetsSyncLogs(db)]);
        const qualifying = await queryQualifyingProductsForSheet(db, cfg, null);
        delete cfg._serviceAccountJson;
        return sendJson(res, 200, {
          ok: true,
          config: cfg,
          qualifyingCount: qualifying.length,
          headers: GSHEETS_HEADER_ROW,
          appsScriptCode: APPS_SCRIPT_CODE,
          logs,
        });
      }

      if (req.method === 'POST' && pathname === '/api/gsheets/config') {
        const body = await readJsonBody(req);
        const saved = await saveGoogleSheetsConfig(db, body);
        const fullCfg = await getGoogleSheetsConfig(db);
        const qualifying = await queryQualifyingProductsForSheet(db, fullCfg, null);
        return sendJson(res, 200, {
          ok: true,
          config: saved,
          qualifyingCount: qualifying.length,
        });
      }

      if (req.method === 'POST' && pathname === '/api/gsheets/test') {
        const body = await readJsonBody(req);
        if (Object.keys(body).length > 0) {
          await saveGoogleSheetsConfig(db, body);
        }
        const out = await testGoogleSheetsConnection(db);
        return sendJson(res, 200, out);
      }

      if (req.method === 'POST' && pathname === '/api/gsheets/tsv') {
        const body = await readJsonBody(req);
        if (body.config) {
          await saveGoogleSheetsConfig(db, body.config);
        }
        const cfg = await getGoogleSheetsConfig(db);
        const products = await queryQualifyingProductsForSheet(db, cfg, null);
        const cleanCell = (v) => String(v ?? '').replace(/[\t\r\n]+/g, ' ').trim();
        const lines = [GSHEETS_HEADER_ROW.map(cleanCell).join('\t')];
        for (const p of products) {
          const timeStr = new Date(Number(p.last_seen_at) || Date.now()).toLocaleString('vi-VN', { hour12: false });
          lines.push(
            [
              timeStr,
              cleanCell(p.source_target),
              cleanCell(p.name),
              Number(p.price || 0),
              Number(p.commission_rate || 0),
              Number(p.seller_commission_rate || 0),
              Number(p.commission_money || 0),
              Number(p.sold_30d || 0),
              Number(p.historical_sold || 0),
              Number(p.rating_star || 0),
              cleanCell(p.offer_link || p.url),
              cleanCell(p.url),
              cleanCell(p.shop_name || p.shop_id),
              cleanCell(p.item_id),
            ].join('\t')
          );
        }
        return sendJson(res, 200, {
          ok: true,
          rowCount: products.length,
          tsv: lines.join('\n'),
        });
      }

      if (req.method === 'POST' && pathname === '/api/gsheets/push') {
        const body = await readJsonBody(req);
        if (body.config) {
          await saveGoogleSheetsConfig(db, body.config);
        }
        const out = await pushProductsToGoogleSheets(db, {
          campaignId: body.campaignId || '',
          profileId: body.profileId || '',
          specificItemIds: Array.isArray(body.itemIds) ? body.itemIds : null,
          trigger: body.trigger || 'manual',
        });
        return sendJson(res, 200, out);
      }

      if (req.method === 'GET' && pathname === '/api/webhooks/rules') {
        const rules = await db.all(`SELECT * FROM webhook_rules ORDER BY created_at DESC`);
        return sendJson(res, 200, { rules });
      }

      if (req.method === 'POST' && pathname === '/api/webhooks/rules') {
        const body = await readJsonBody(req);
        const url = String(body.webhook_url || '').trim();
        if (!/^https?:\/\//i.test(url)) return sendJson(res, 400, { error: 'URL Webhook phải bắt đầu bằng http:// hoặc https://' });
        const now = Date.now();
        const id = body.id ? String(body.id) : 'rule_' + crypto.randomUUID();

        await db.run(
          `INSERT INTO webhook_rules (
            id, name, region, webhook_url, secret_header,
            min_commission_money, min_commission_rate, min_sold_30d, min_velocity_daily,
            min_opportunity_score, max_saturation_score, min_rating_star, max_rating_count,
            require_commission_ok, dedup_hours, enabled, created_at
          ) VALUES (?, ?, 'sg', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (id) DO UPDATE SET
            name = excluded.name,
            webhook_url = excluded.webhook_url,
            secret_header = excluded.secret_header,
            min_commission_money = excluded.min_commission_money,
            min_commission_rate = excluded.min_commission_rate,
            min_sold_30d = excluded.min_sold_30d,
            min_velocity_daily = excluded.min_velocity_daily,
            min_opportunity_score = excluded.min_opportunity_score,
            max_saturation_score = excluded.max_saturation_score,
            min_rating_star = excluded.min_rating_star,
            max_rating_count = excluded.max_rating_count,
            require_commission_ok = excluded.require_commission_ok,
            dedup_hours = excluded.dedup_hours,
            enabled = excluded.enabled`,
          [
            id,
            String(body.name || 'SG Qualified Products -> n8n').trim(),
            url,
            String(body.secret_header || '').trim(),
            Number(body.min_commission_money) || 0,
            Number(body.min_commission_rate) || 0,
            Number(body.min_sold_30d) || 0,
            Number(body.min_velocity_daily) || 0,
            Number(body.min_opportunity_score) || 0,
            body.max_saturation_score != null && body.max_saturation_score !== '' ? Number(body.max_saturation_score) : 100,
            Number(body.min_rating_star) || 0,
            Number(body.max_rating_count) || 0,
            body.require_commission_ok === false ? 0 : 1,
            body.dedup_hours != null && body.dedup_hours !== '' ? Number(body.dedup_hours) : 168,
            body.enabled === false ? 0 : 1,
            now,
          ]
        );

        let retroactiveQueued = 0;
        if (body.apply_existing) {
          const allIds = (await db.all(`SELECT item_id FROM products WHERE region = 'sg'`)).map((r) => r.item_id);
          const ev = await evaluateProductsForWebhooks(db, 'sg', allIds);
          retroactiveQueued = ev.queued;
          if (retroactiveQueued > 0) drainWebhookQueue(db).catch(() => {});
        }
        return sendJson(res, 201, { ok: true, id, retroactiveQueued });
      }

      if (req.method === 'GET' && pathname === '/api/webhooks/inbox') {
        return sendJson(res, 200, {
          totalReceived: localWebhookInboxCount,
          jsonlPath: inboxJsonlPath,
          latestItems: localWebhookInboxItems.slice(0, 20),
        });
      }

      if (req.method === 'DELETE' && pathname === '/api/webhooks/inbox') {
        localWebhookInboxCount = 0;
        localWebhookInboxItems = [];
        fs.promises.writeFile(inboxJsonlPath, '', 'utf8').catch(() => {});
        return sendJson(res, 200, { ok: true });
      }

      const ruleDelMatch = pathname.match(/^\/api\/webhooks\/rules\/([^/]+)$/);
      if (req.method === 'DELETE' && ruleDelMatch) {
        await db.run(`DELETE FROM webhook_rules WHERE id = ?`, [ruleDelMatch[1]]);
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/webhooks/test') {
        const body = await readJsonBody(req);
        const url = String(body.webhook_url || '').trim();
        if (!/^https?:\/\//i.test(url)) return sendJson(res, 400, { error: 'URL Webhook không hợp lệ' });
        const result = await sendTestWebhook(url, String(body.secret_header || ''), 'sg');
        return sendJson(res, 200, result);
      }

      if (req.method === 'GET' && pathname === '/api/webhooks/deliveries') {
        const [rows, counts] = await Promise.all([
          db.all(
            `SELECT d.id, d.rule_id, r.name AS rule_name, d.item_id, d.status, d.http_status,
                    d.attempts, d.response_snippet, d.sent_at, d.created_at
             FROM webhook_deliveries d
             LEFT JOIN webhook_rules r ON r.id = d.rule_id
             WHERE d.region = 'sg'
             ORDER BY d.created_at DESC
             LIMIT 80`
          ),
          db.get(
            `SELECT SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) AS sent,
                    SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
                    SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
             FROM webhook_deliveries WHERE region = 'sg'`
          ),
        ]);
        return sendJson(res, 200, {
          deliveries: rows,
          summary: {
            sent: Number(counts?.sent) || 0,
            pending: Number(counts?.pending) || 0,
            failed: Number(counts?.failed) || 0,
          },
        });
      }

      if (req.method === 'POST' && pathname === '/api/webhooks/flush') {
        const out = await flushWebhookQueue(db, 50);
        return sendJson(res, 200, { ok: true, ...out });
      }

      if (req.method === 'POST' && pathname === '/api/scores/recompute') {
        const count = await recomputeRegionScores(db, 'sg');
        return sendJson(res, 200, { ok: true, count });
      }

      // ======================================================================
      // SHOPEE PRODUCT IMAGE CHECKER APIS (`shopee-image-api` INTEGRATED)
      // ======================================================================
      if (req.method === 'GET' && pathname === '/api/image-check/state') {
        const st = await getImageCheckerState(db, workspaceId);
        return sendJson(res, 200, st);
      }

      if (req.method === 'GET' && pathname === '/api/image-check/events') {
        subscribeImageCheckEvents(req, res, workspaceId);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/image-check/results') {
        const out = await getImageCheckerResults(db, workspaceId);
        return sendJson(res, 200, out);
      }

      if (req.method === 'POST' && pathname === '/api/image-check/start') {
        const body = await readJsonBody(req);
        try {
          const out = await startImageCheckBatch(db, body, workspaceId);
          return sendJson(res, 200, out);
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
        }
      }

      if (req.method === 'POST' && pathname === '/api/image-check/stop') {
        const out = stopImageCheckBatch(workspaceId);
        return sendJson(res, 200, out);
      }

      if (req.method === 'POST' && pathname === '/api/image-check/clear') {
        const out = await clearImageCheckResults(db, workspaceId);
        return sendJson(res, 200, out);
      }

      if (req.method === 'POST' && pathname === '/api/image-check/telegram') {
        const body = await readJsonBody(req);
        const curCfg = await getImageCheckerConfig(db);
        const parsed = parseTelegramInput(body, curCfg.telegramBotToken);
        if (!parsed.ok) {
          return sendJson(res, 400, { ok: false, error: parsed.error });
        }
        await saveImageCheckerConfig(db, {
          telegramBotToken: parsed.values.botToken,
          telegramChatId: parsed.values.chatId,
          telegramProgressMin: parsed.values.progressMin,
        });
        if (parsed.off) {
          return sendJson(res, 200, { ok: true, off: true, message: 'Đã TẮT thông báo Telegram cho Check Ảnh.' });
        }
        if (body.test === false) {
          return sendJson(res, 200, { ok: true, saved: true, message: 'Đã lưu cấu hình Telegram.' });
        }
        try {
          const d = await sendTelegramMessage(
            parsed.values.botToken,
            parsed.values.chatId,
            '🔔 <b>Thử thông báo Check Ảnh Shopee</b>\nTool Shopee SG Hunter đã nối thành công với Telegram.\nSẽ tự báo khi: bắt đầu · tiến độ định kỳ · lỗi tăng cao · chạy xong.'
          );
          if (d && d.ok) {
            return sendJson(res, 200, {
              ok: true,
              saved: true,
              sent: true,
              message: 'Đã lưu & gửi thử thành công — mở Telegram xem tin nhắn từ bot!',
            });
          }
          return sendJson(res, 200, {
            ok: false,
            saved: true,
            error: explainTelegramError(d && d.description),
          });
        } catch (err) {
          return sendJson(res, 200, {
            ok: false,
            saved: true,
            error: 'Đã lưu nhưng không gửi thử được (lỗi mạng): ' + (err?.message || String(err)),
          });
        }
      }

      if (req.method === 'POST' && pathname === '/api/image-check/push-gsheets') {
        const body = await readJsonBody(req);
        const resData = await getImageCheckerResults(db, workspaceId);
        const maxImages = Math.max(0, Number(body.max_images) || 0);
        const minImages = Math.max(0, Number(body.min_images) || 0);
        const filteredRows = buildImageExportRows(resData.rows || [], {
          maxImages,
          minImages,
          onlyOk: body.only_ok !== false,
        });
        if (!filteredRows.length) {
          return sendJson(res, 400, { ok: false, error: 'Không có dòng kết quả thành công nào khớp điều kiện để đẩy lên Google Sheet.' });
        }
        const sheetUrl = typeof body.sheetUrl === 'string' ? body.sheetUrl.trim() : '';
        const sheetName = typeof body.sheetName === 'string' && body.sheetName.trim() ? body.sheetName.trim() : 'Check_Anh_SG';
        if (sheetUrl) {
          await saveImageCheckerConfig(db, { sheetUrl, sheetName });
        }
        const out = await pushImageCheckRowsToGoogleSheet(db, {
          sheetUrl,
          sheetName,
          rows: filteredRows,
          dedup: body.dedup !== false,
        });
        return sendJson(res, 200, out);
      }

      if (req.method === 'GET' && pathname === '/api/image-check/export') {
        const resData = await getImageCheckerResults(db, workspaceId);
        if (!resData.rows || !resData.rows.length) {
          return sendJson(res, 400, { ok: false, error: 'Chưa có dữ liệu Check Ảnh để xuất.' });
        }
        const fmt = String(urlObj.searchParams.get('fmt') || 'xlsx').toLowerCase();
        const maxImages = Math.max(0, Number(urlObj.searchParams.get('max_images')) || 0);
        const minImages = Math.max(0, Number(urlObj.searchParams.get('min_images')) || 0);
        const onlyOk = urlObj.searchParams.get('only_ok') === '1';
        const exportRows = buildImageExportRows(resData.rows, { maxImages, minImages, onlyOk });
        const d = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        const stamp = `${pad(d.getDate())}-${pad(d.getMonth() + 1)}-${pad(d.getHours())}h${pad(d.getMinutes())}p${pad(d.getSeconds())}`;
        const suffix = maxImages > 0 ? `-duoi-${maxImages}-anh` : minImages > 0 ? `-tu-${minImages}-anh` : '';

        if (fmt === 'csv') {
          const csv = buildImageCheckCsv(exportRows);
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="check-anh${suffix}-${stamp}.csv"`,
            ...CORS_HEADERS,
          });
          res.end(csv);
          return;
        }
        if (fmt === 'json') {
          const jsonText = buildImageCheckJson(exportRows);
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Disposition': `attachment; filename="check-anh${suffix}-${stamp}.json"`,
            ...CORS_HEADERS,
          });
          res.end(jsonText);
          return;
        }
        const xlsxBuf = buildImageCheckXlsxBuffer(exportRows);
        res.writeHead(200, {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': `attachment; filename="check-anh${suffix}-${stamp}.xlsx"`,
          ...CORS_HEADERS,
        });
        res.end(xlsxBuf);
        return;
      }

      // ======================================================================
      // DEDICATED PRODUCT WAREHOUSE (`CHƯA CHECK ẢNH` / `ĐÃ CHECK ẢNH`) & MUSE ANALYST
      // ======================================================================
      if (req.method === 'GET' && pathname === '/api/warehouse/stats') {
        const overview = await getWarehouseOverviewStats(db);
        return sendJson(res, 200, { ok: true, overview });
      }

      if (req.method === 'GET' && pathname === '/api/warehouse/products') {
        const data = await queryWarehouseProducts(db, urlObj.searchParams, { forExport: false, onlyIds: false });
        return sendJson(res, 200, data);
      }

      if (req.method === 'GET' && pathname === '/api/warehouse/products/ids') {
        const data = await queryWarehouseProducts(db, urlObj.searchParams, { forExport: false, onlyIds: true });
        return sendJson(res, 200, data);
      }

      const whMediaMatch = pathname.match(/^\/api\/warehouse\/product\/([^/]+)\/media$/);
      if (req.method === 'GET' && whMediaMatch) {
        const itemId = decodeURIComponent(whMediaMatch[1]);
        const [prod, imgRow] = await Promise.all([
          db.get(
            `SELECT item_id, shop_id, name, url, image_url, images_count, product_description
             FROM products WHERE region = 'sg' AND item_id = ?`,
            [itemId]
          ),
          db.get(`SELECT images_json, image1, description, images_count FROM image_check_results WHERE item_id = ? LIMIT 1`, [itemId]),
        ]);
        if (!prod) return sendJson(res, 404, { ok: false, error: 'Không tìm thấy sản phẩm trong kho' });
        let samples = [];
        if (imgRow?.images_json) {
          try {
            samples = JSON.parse(imgRow.images_json || '[]');
          } catch (_) {}
        }
        if (!samples.length && prod.image_url) samples = [prod.image_url];
        return sendJson(res, 200, {
          ok: true,
          item_id: prod.item_id,
          name: prod.name,
          url: prod.url,
          images_count: prod.images_count ?? samples.length,
          description: prod.product_description || imgRow?.description || '',
          samples,
        });
      }

      if (req.method === 'POST' && pathname === '/api/warehouse/recheck-commission') {
        const body = await readJsonBody(req);
        let rows = [];
        const specificIds = Array.isArray(body.item_ids)
          ? [...new Set(body.item_ids.map((x) => String(x || '').trim()).filter(Boolean))]
          : [];
        if (specificIds.length > 0) {
          for (let i = 0; i < specificIds.length; i += 400) {
            const chunk = specificIds.slice(i, i + 400);
            const ph = chunk.map(() => '?').join(',');
            const part = await db.all(
              `SELECT item_id, shop_id, url FROM products WHERE region = 'sg' AND item_id IN (${ph})`,
              chunk
            );
            rows.push(...part);
          }
        } else {
          rows = await db.all(
            `SELECT item_id, shop_id, url FROM products
             WHERE region = 'sg' AND COALESCE(in_warehouse, 0) = 1
             ORDER BY commission_updated_at ASC LIMIT 500`
          );
        }
        const links = rows
          .map((r) => r.url || (r.shop_id && r.item_id ? `https://shopee.sg/product/${r.shop_id}/${r.item_id}` : ''))
          .filter(Boolean);
        if (!links.length) {
          return sendJson(res, 400, { ok: false, error: 'KHO chưa có sản phẩm nào để quét lại hoa hồng.' });
        }
        const state = await startCommissionWorkflow(
          { db, workspaceId },
          {
            mode: 'check_links',
            engine: 'auto',
            bypass_cache: true,
            links_text: links.join('\n'),
          }
        );
        return sendJson(res, 200, { ok: true, count: links.length, state });
      }

      if (req.method === 'POST' && pathname === '/api/warehouse/purge-zero-commission') {
        const del = await db.run(
          `DELETE FROM products
           WHERE region = 'sg'
             AND COALESCE(in_warehouse, 0) = 1
             AND (commission_status = 'zero' OR COALESCE(commission_rate, 0) = 0)`
        );
        return sendJson(res, 200, { ok: true, removedCount: Number(del?.changes) || 0 });
      }

      if (req.method === 'POST' && pathname === '/api/warehouse/generate-hooks') {
        const body = await readJsonBody(req);
        const lang = body.lang === 'en' ? 'en' : 'vi';
        const overwrite = Boolean(body.overwrite);
        const specificIds = Array.isArray(body.item_ids)
          ? [...new Set(body.item_ids.map((x) => String(x || '').trim()).filter(Boolean))]
          : [];
        let rows = [];
        if (specificIds.length > 0) {
          for (let i = 0; i < specificIds.length; i += 400) {
            const chunk = specificIds.slice(i, i + 400);
            const ph = chunk.map(() => '?').join(',');
            const part = await db.all(
              `SELECT item_id, name, price, sold_30d, commission_rate, product_description, ai_hook
               FROM products WHERE region = 'sg' AND item_id IN (${ph})`,
              chunk
            );
            rows.push(...part);
          }
          if (!overwrite) {
            const missing = rows.filter((r) => !String(r.ai_hook || '').trim());
            if (missing.length > 0) rows = missing;
          }
        } else {
          rows = await db.all(
            `SELECT item_id, name, price, sold_30d, commission_rate, product_description, ai_hook
             FROM products
             WHERE region = 'sg' AND COALESCE(in_warehouse, 0) = 1
               ${overwrite ? '' : "AND COALESCE(ai_hook, '') = ''"}
             ORDER BY COALESCE(commission_money, 0) DESC
             LIMIT 30`
          );
        }
        rows = rows.slice(0, 50);
        if (!rows.length) {
          return sendJson(res, 200, { ok: true, count: 0, source: 'none', message: 'Tất cả sản phẩm trong KHO đã có sẵn Hook AI.' });
        }
        const gen = await generateProductHooksViaMuseApi(db, rows, { lang });
        let updated = 0;
        await db.transaction(async (tx) => {
          for (const [itemId, hookText] of gen.hooks.entries()) {
            await tx.run(
              `UPDATE products SET ai_hook = ? WHERE region = 'sg' AND item_id = ?`,
              [String(hookText || '').trim(), String(itemId)]
            );
            updated++;
          }
        });
        return sendJson(res, 200, {
          ok: true,
          count: updated,
          source: gen.source,
          model: gen.model,
          warning: gen.warning || '',
        });
      }

      if (req.method === 'POST' && pathname === '/api/warehouse/export-selected') {
        const body = await readJsonBody(req);
        const ids = [...new Set((Array.isArray(body.item_ids) ? body.item_ids : []).map((x) => String(x || '').trim()).filter(Boolean))];
        if (!ids.length) {
          return sendJson(res, 400, { ok: false, error: 'Chưa chọn sản phẩm nào để xuất Excel.' });
        }
        const rows = [];
        for (let i = 0; i < ids.length; i += 400) {
          const chunk = ids.slice(i, i + 400);
          const ph = chunk.map(() => '?').join(',');
          const part = await db.all(
            `SELECT item_id, shop_id, name, url, image_url, product_description, ai_hook, commission_money
             FROM products
             WHERE region = 'sg' AND item_id IN (${ph})`,
            chunk
          );
          rows.push(...part);
        }
        rows.sort((a, b) => (Number(b.commission_money) || 0) - (Number(a.commission_money) || 0));
        await markProductsExported(db, rows.map((r) => r.item_id));
        const mapped = rows.map((r) => ({
          url: r.url,
          item_id: r.item_id,
          shop_id: r.shop_id,
          name: r.name,
          image1: r.image_url,
          desc: r.product_description || '',
          ai_hook: r.ai_hook || '',
        }));
        const stamp = Date.now();
        const buf = buildImageCheckXlsxBuffer(mapped);
        res.writeHead(200, {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': `attachment; filename="sp-da-chon-${mapped.length}sp-${stamp}.xlsx"`,
          ...CORS_HEADERS,
        });
        res.end(buf);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/warehouse/export') {
        const fmt = String(urlObj.searchParams.get('fmt') || 'csv').toLowerCase();
        const data = await queryWarehouseProducts(db, urlObj.searchParams, { forExport: true, onlyIds: false });
        const rows = data.rows || [];
        await markProductsExported(db, rows.map((r) => r.item_id));
        const stamp = Date.now();

        if (fmt === 'xlsx_6col' || fmt === 'csv_6col') {
          const mapped = rows.map((r) => ({
            url: r.url,
            item_id: r.item_id,
            shop_id: r.shop_id,
            name: r.name,
            image1: r.image_url,
            desc: r.product_description || '',
            ai_hook: r.ai_hook || '',
          }));
          if (fmt === 'xlsx_6col') {
            const buf = buildImageCheckXlsxBuffer(mapped);
            res.writeHead(200, {
              'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              'Content-Disposition': `attachment; filename="kho-sp-6cot-${stamp}.xlsx"`,
              ...CORS_HEADERS,
            });
            res.end(buf);
            return;
          }
          const csv6 = buildImageCheckCsv(mapped);
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="kho-sp-6cot-${stamp}.csv"`,
            ...CORS_HEADERS,
          });
          res.end(csv6);
          return;
        }

        const cols = [
          ['item_id', 'Item ID'],
          ['shop_id', 'Shop ID'],
          ['shop_name', 'Shop Name'],
          ['name', 'Product Name'],
          ['price', 'Price (SGD)'],
          ['commission_rate', 'Total Comm (%)'],
          ['seller_commission_rate', 'Shop Xtra Comm (%)'],
          ['commission_money', 'Comm Money (SGD)'],
          ['commission_status', 'Comm Status'],
          ['images_count', 'Images Count'],
          ['offer_link', 'Affiliate OfferLink'],
          ['url', 'Shopee SG URL'],
          ['image_url', 'First Image URL'],
          ['sold_30d', 'Sold 30d'],
          ['historical_sold', 'Historical Sold'],
          ['rating_star', 'Rating Star'],
          ['rating_count', 'Rating Count'],
          ['opportunity_score', 'Opportunity Score'],
          ['source_target', 'Keyword Source'],
          ['product_description', 'Product Description'],
        ];
        const headerLine = cols.map((c) => csvEscape(c[1])).join(',');
        const bodyLines = rows.map((r) => cols.map((c) => csvEscape(r[c[0]])).join(','));
        const csv = '\uFEFF' + [headerLine, ...bodyLines].join('\r\n');
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="kho-shopee-sg-${stamp}.csv"`,
          ...CORS_HEADERS,
        });
        res.end(csv);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/warehouse/chat') {
        const [messages, overview] = await Promise.all([
          getWarehouseChatHistory(db),
          getWarehouseOverviewStats(db),
        ]);
        return sendJson(res, 200, { ok: true, messages, overview });
      }

      if (req.method === 'POST' && pathname === '/api/warehouse/chat') {
        const body = await readJsonBody(req);
        const out = await handleWarehouseMuseChat({ db, chromeManager }, body);
        return sendJson(res, 200, out);
      }

      if (req.method === 'POST' && pathname === '/api/warehouse/chat/sync-web') {
        const body = await readJsonBody(req);
        const out = await syncWebMuseToWarehouseChat({ db, chromeManager }, String(body.account_id || '').trim());
        return sendJson(res, 200, out);
      }

      if (req.method === 'POST' && pathname === '/api/warehouse/chat/clear') {
        const messages = await clearWarehouseChatHistory(db);
        return sendJson(res, 200, { ok: true, messages });
      }

      if (req.method === 'POST' && pathname === '/api/warehouse/push-6col-gsheets') {
        const body = await readJsonBody(req);
        let rowsToPush = [];
        if (Array.isArray(body.item_ids) && body.item_ids.length > 0) {
          const ids = [...new Set(body.item_ids.map((x) => String(x || '').trim()).filter(Boolean))];
          const CHUNK = 400;
          for (let i = 0; i < ids.length; i += CHUNK) {
            const slice = ids.slice(i, i + CHUNK);
            const ph = slice.map(() => '?').join(',');
            const chunkRows = await db.all(
              `SELECT item_id, shop_id, name, url, image_url, product_description
               FROM products WHERE region = 'sg' AND item_id IN (${ph})`,
              slice
            );
            rowsToPush.push(...chunkRows);
          }
        } else {
          const filters = body.filters && typeof body.filters === 'object' ? body.filters : { img_state: 'has_images' };
          const qData = await queryWarehouseProducts(db, filters, { forExport: true });
          rowsToPush = qData.rows || [];
        }
        if (!rowsToPush.length) {
          return sendJson(res, 400, { ok: false, error: 'Không có sản phẩm đã có ảnh nào để đẩy lên Google Sheet.' });
        }
        const mapped = rowsToPush.map((r) => ({
          url: r.url,
          item_id: r.item_id,
          shop_id: r.shop_id,
          name: r.name,
          image1: r.image_url,
          desc: r.product_description || '',
        }));
        const out = await pushImageCheckRowsToGoogleSheet(db, {
          sheetUrl: String(body.sheetUrl || '').trim(),
          sheetName: String(body.sheetName || 'Thanh_Pham_Co_Anh_SG').trim() || 'Thanh_Pham_Co_Anh_SG',
          rows: mapped,
          dedup: true,
        });
        return sendJson(res, 200, out);
      }

      return sendJson(res, 404, { error: 'Unknown API endpoint: ' + pathname });
    } catch (err) {
      console.error('[API Error]', req.method, pathname, err);
      return sendJson(res, 500, { error: err && err.message ? err.message : String(err) });
    }
  });

  const maintTimer = setInterval(() => {
    runSchedulerMaintenance(db).catch((e) => console.error('[Maint]', e));
    flushWebhookQueue(db).catch((e) => console.error('[WebhookTimer]', e));
  }, 15000);
  maintTimer.unref();

  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', resolve);
  });

  actualPort = server.address().port;
  console.log(`[Shopee SG Intel] Dashboard & MCP Server listening on http://localhost:${actualPort} (MCP: /mcp, DB: ${db.kind})`);

  if (!opts.skipChromeAutoStart) {
    chromeManager.autoStartConfigured().catch((e) => console.error('[ChromeAutoStart]', e));
  }

  // Auto-bootstrap built-in Muse AI & optional private `team-preset.json` on EVERY startup!
  bootstrapMuseConfigOnStartup(rootDb, actualPort)
    .then((bState) => {
      console.log(
        `[Muse AI Built-in] Sẵn sàng tại http://127.0.0.1:${actualPort}/v1/chat/completions (${bState.cookieCount} cookie muse.ai).`
      );
    })
    .catch((e) => console.error('[Muse AI Built-in]', e?.message || e));

  // Lightweight 30s ticker for per-workspace daily auto-scheduled AI Agent queues
  const schedTimer = setInterval(() => {
    checkAndTriggerScheduledRuns(getWorkspaceDb, listExistingWorkspaces).catch(() => {});
  }, 30000);
  if (typeof schedTimer.unref === 'function') schedTimer.unref();

  return {
    server,
    db,
    chromeManager,
    port: actualPort,
    close: async () => {
      clearInterval(maintTimer);
      clearInterval(schedTimer);
      await tunnelManager.stop();
      await chromeManager.stopAll();
      for (const sse of mcpSseSessions.values()) {
        try { sse.end(); } catch (_) {}
      }
      mcpSseSessions.clear();
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await db.close();
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const shouldOpenBrowser = process.argv.includes('--open');
  startServer()
    .then((app) => {
      if (shouldOpenBrowser && process.platform === 'win32') {
        spawn('cmd.exe', ['/c', 'start', '', `http://localhost:${app.port}`], {
          detached: true,
          stdio: 'ignore',
        }).unref();
      }
    })
    .catch((err) => {
      console.error('Failed to start Shopee SG Intel Local Web App:', err);
      process.exit(1);
    });
}
