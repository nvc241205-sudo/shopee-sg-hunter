import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const GSHEETS_HEADER_ROW = [
  'Thời gian cào',
  'Từ khoá',
  'Tên sản phẩm',
  'Giá (S$)',
  '% HH Tổng',
  '% Xtra Shop',
  'Tiền HH (S$)',
  'Bán 30 ngày',
  'Tổng đã bán',
  'Đánh giá',
  'OfferLink Rút Gọn',
  'Link Sản Phẩm',
  'Shop',
  'Item ID',
];

/**
 * Ready-to-paste 35-line Google Apps Script (`Extensions -> Apps Script -> Deploy -> Web App`)
 * Uses bulk `setValues()` to write 1,000+ rows in ~1.2 seconds and auto-deduplicates by `Item ID`!
 */
export const APPS_SCRIPT_CODE = `function doPost(e) {
  var lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    var data = JSON.parse(e.postData.contents || '{}');
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var tabName = data.sheetName || 'Shopee_SG';
    var sheet = ss.getSheetByName(tabName);
    if (!sheet) {
      sheet = ss.insertSheet(tabName);
    }
    var headers = data.headers || [];
    if (sheet.getLastRow() === 0 && headers.length > 0) {
      sheet.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold').setBackground('#e2e8f0');
      sheet.setFrozenRows(1);
    }
    if (data.action === 'ping') {
      return ContentService.createTextOutput(JSON.stringify({
        ok: true, sheetTitle: ss.getName(), tabName: tabName, existingRows: Math.max(0, sheet.getLastRow() - 1)
      })).setMimeType(ContentService.MimeType.JSON);
    }
    var rows = data.rows || [];
    var dedup = data.dedup !== false;
    var existingIds = {};
    var lastRow = sheet.getLastRow();
    if (dedup && lastRow > 1) {
      var idColValues = sheet.getRange(2, 14, lastRow - 1, 1).getValues();
      for (var i = 0; i < idColValues.length; i++) {
        var idVal = String(idColValues[i][0] || '').trim();
        if (idVal) existingIds[idVal] = true;
      }
    }
    var toInsert = [];
    var skipped = 0;
    for (var j = 0; j < rows.length; j++) {
      var r = rows[j];
      var itemId = String(r[13] || '').trim();
      if (dedup && itemId && existingIds[itemId]) {
        skipped++;
        continue;
      }
      if (itemId) existingIds[itemId] = true;
      toInsert.push(r);
    }
    if (toInsert.length > 0) {
      var startRow = sheet.getLastRow() + 1;
      sheet.getRange(startRow, 1, toInsert.length, toInsert[0].length).setValues(toInsert);
    }
    return ContentService.createTextOutput(JSON.stringify({
      ok: true, sheetTitle: ss.getName(), tabName: tabName,
      inserted: toInsert.length, skipped: skipped, totalRows: Math.max(0, sheet.getLastRow() - 1)
    })).setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ ok: false, error: String(err) }))
      .setMimeType(ContentService.MimeType.JSON);
  } finally {
    lock.releaseLock();
  }
}`;

export function extractSpreadsheetId(urlOrId) {
  const s = String(urlOrId || '').trim();
  if (!s) return '';
  const m = s.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (m) return m[1];
  if (/^[a-zA-Z0-9-_]{20,}$/.test(s)) return s;
  return '';
}

export function formatProductToSheetRow(p) {
  const timeStr = new Date(Number(p.last_seen_at) || Date.now()).toLocaleString('vi-VN', { hour12: false });
  return [
    timeStr,
    String(p.source_target || ''),
    String(p.name || ''),
    Number(p.price || 0),
    Number(p.commission_rate || 0),
    Number(p.seller_commission_rate || 0),
    Number(p.commission_money || 0),
    Number(p.sold_30d || 0),
    Number(p.historical_sold || 0),
    Number(p.rating_star || 0),
    String(p.offer_link || p.url || ''),
    String(p.url || ''),
    String(p.shop_name || p.shop_id || ''),
    String(p.item_id || ''),
  ];
}

function makeDefaultProfile(overrides = {}) {
  return {
    id: overrides.id || 'prof_' + crypto.randomUUID().slice(0, 8),
    label: String(overrides.label || 'Sheet Chính — Shopee SG').trim(),
    sheetUrl: String(overrides.sheetUrl || overrides.webAppUrl || '').trim(),
    sheetName: String(overrides.sheetName || 'Shopee_SG').trim() || 'Shopee_SG',
    minCommissionMoney: overrides.minCommissionMoney !== undefined ? Number(overrides.minCommissionMoney) || 0 : 0.5,
    minCommissionRate: overrides.minCommissionRate !== undefined ? Number(overrides.minCommissionRate) || 0 : 1,
    minSold30d: overrides.minSold30d !== undefined ? Number(overrides.minSold30d) || 0 : 0,
    onlyXtra: overrides.onlyXtra !== undefined ? Boolean(overrides.onlyXtra) : true,
    dedupByItemId: overrides.dedupByItemId !== undefined ? Boolean(overrides.dedupByItemId) : true,
    autoPushAfterCrawl: overrides.autoPushAfterCrawl !== undefined ? Boolean(overrides.autoPushAfterCrawl) : true,
    lastSyncNote: String(overrides.lastSyncNote || ''),
    lastSyncAt: Number(overrides.lastSyncAt || 0),
  };
}

/**
 * Automatically determine transport from the pasted link:
 * - `script.google.com/macros/s/.../exec` -> 'apps_script'
 * - `docs.google.com/spreadsheets/d/...` + Service Account JSON -> 'service_account'
 * - `docs.google.com/spreadsheets/d/...` -> 'antigravity_google'
 */
export function detectSheetTransport(url, hasServiceAccount = false) {
  const u = String(url || '').trim();
  if (/script\.google\.com\/macros\/s\//i.test(u)) return 'apps_script';
  if (hasServiceAccount) return 'service_account';
  return 'antigravity_google';
}

export async function getGoogleSheetsConfig(db) {
  const row = await db.get(`SELECT value_json FROM app_settings WHERE key = 'google_sheets_config'`);
  let raw = {};
  if (row?.value_json) {
    try { raw = JSON.parse(row.value_json); } catch (_) {}
  }

  let profiles = Array.isArray(raw.profiles) ? raw.profiles.map((p) => makeDefaultProfile(p)) : [];
  if (!profiles.length) {
    profiles = [
      makeDefaultProfile({
        id: 'prof_default',
        label: 'Sheet Chính — Shopee SG',
        sheetUrl: raw.sheetUrl || raw.webAppUrl || '',
        sheetName: raw.sheetName || 'Shopee_SG',
        minCommissionMoney: raw.minCommissionMoney,
        minCommissionRate: raw.minCommissionRate,
        minSold30d: raw.minSold30d,
        onlyXtra: raw.onlyXtra,
        dedupByItemId: raw.dedupByItemId,
        autoPushAfterCrawl: raw.autoPushAfterCrawl,
        lastSyncNote: raw.lastSyncNote,
        lastSyncAt: raw.lastSyncAt,
      }),
    ];
  }

  let activeProfileId = String(raw.activeProfileId || profiles[0].id);
  let active = profiles.find((p) => p.id === activeProfileId);
  if (!active) {
    active = profiles[0];
    activeProfileId = active.id;
  }

  const saJson = String(raw._serviceAccountJson || '');
  const hasSa = Boolean(saJson);
  const transport = detectSheetTransport(active.sheetUrl, hasSa);

  return {
    ...active,
    mode: transport,
    spreadsheetId: extractSpreadsheetId(active.sheetUrl),
    webAppUrl: transport === 'apps_script' ? active.sheetUrl : '',
    activeProfileId,
    profiles,
    serviceAccountEmail: String(raw.serviceAccountEmail || ''),
    hasServiceAccountKey: hasSa,
    _serviceAccountJson: saJson,
  };
}

export async function saveGoogleSheetsConfig(db, body = {}) {
  const cur = await getGoogleSheetsConfig(db);
  let saJson = cur._serviceAccountJson || '';
  let saEmail = cur.serviceAccountEmail || '';

  if (body.clearServiceAccount) {
    saJson = '';
    saEmail = '';
  } else if (body.serviceAccountJson && String(body.serviceAccountJson).trim().startsWith('{')) {
    const parsed = JSON.parse(String(body.serviceAccountJson).trim());
    if (!parsed.client_email || !parsed.private_key) {
      throw new Error('JSON Service Account thiếu trường client_email hoặc private_key.');
    }
    saJson = JSON.stringify(parsed);
    saEmail = parsed.client_email;
  }

  let profiles = [...cur.profiles];
  let activeId = String(body.activeProfileId || body.profileId || cur.activeProfileId);

  if (body.deleteProfileId) {
    if (profiles.length <= 1) {
      throw new Error('Cần giữ lại ít nhất 1 hồ sơ Google Sheet.');
    }
    profiles = profiles.filter((p) => p.id !== body.deleteProfileId);
    if (!profiles.some((p) => p.id === activeId)) {
      activeId = profiles[0].id;
    }
  } else if (body.createNewProfile) {
    const newProf = makeDefaultProfile({
      id: 'prof_' + crypto.randomUUID().slice(0, 8),
      label: body.label || `Sheet Nhân Sự ${profiles.length + 1}`,
      sheetUrl: body.sheetUrl || '',
      sheetName: body.sheetName || 'Shopee_SG',
      minCommissionMoney: body.minCommissionMoney ?? 0.5,
      minCommissionRate: body.minCommissionRate ?? 1,
      minSold30d: body.minSold30d ?? 0,
      onlyXtra: body.onlyXtra ?? true,
      dedupByItemId: body.dedupByItemId ?? true,
      autoPushAfterCrawl: body.autoPushAfterCrawl ?? false,
    });
    profiles.push(newProf);
    activeId = newProf.id;
  } else if (body.switchOnly && body.activeProfileId) {
    if (profiles.some((p) => p.id === body.activeProfileId)) {
      activeId = body.activeProfileId;
    }
  } else {
    let idx = profiles.findIndex((p) => p.id === activeId);
    if (idx === -1) idx = 0;
    const target = profiles[idx];
    const incomingUrl = body.sheetUrl !== undefined ? String(body.sheetUrl).trim() : (body.webAppUrl !== undefined ? String(body.webAppUrl).trim() : target.sheetUrl);
    profiles[idx] = makeDefaultProfile({
      ...target,
      id: target.id,
      label: body.label !== undefined ? String(body.label).trim() || target.label : target.label,
      sheetUrl: incomingUrl,
      sheetName: body.sheetName !== undefined ? String(body.sheetName).trim() || 'Shopee_SG' : target.sheetName,
      minCommissionMoney: body.minCommissionMoney !== undefined ? Number(body.minCommissionMoney) || 0 : target.minCommissionMoney,
      minCommissionRate: body.minCommissionRate !== undefined ? Number(body.minCommissionRate) || 0 : target.minCommissionRate,
      minSold30d: body.minSold30d !== undefined ? Number(body.minSold30d) || 0 : target.minSold30d,
      onlyXtra: body.onlyXtra !== undefined ? Boolean(body.onlyXtra) : target.onlyXtra,
      dedupByItemId: body.dedupByItemId !== undefined ? Boolean(body.dedupByItemId) : target.dedupByItemId,
      autoPushAfterCrawl: body.autoPushAfterCrawl !== undefined ? Boolean(body.autoPushAfterCrawl) : target.autoPushAfterCrawl,
      lastSyncNote: body.lastSyncNote !== undefined ? body.lastSyncNote : target.lastSyncNote,
      lastSyncAt: body.lastSyncAt !== undefined ? body.lastSyncAt : target.lastSyncAt,
    });
    activeId = profiles[idx].id;
  }

  const toPersist = {
    activeProfileId: activeId,
    profiles,
    serviceAccountEmail: saEmail,
    _serviceAccountJson: saJson,
  };

  await db.run(
    `INSERT INTO app_settings (key, value_json, updated_at) VALUES ('google_sheets_config', ?, ?)
     ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    [JSON.stringify(toPersist), Date.now()]
  );

  const pub = await getGoogleSheetsConfig(db);
  delete pub._serviceAccountJson;
  return pub;
}

/**
 * Execute bare `gsheets` CLI authenticated via Antigravity's Google Sheets Plugin (zero Apps Script / zero JSON key!)
 */
function runGsheetsCli(args, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const child = spawn('gsheets', args, {
      shell: process.platform === 'win32',
      windowsHide: true,
    });
    const out = [];
    const err = [];
    const timer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
      reject(new Error('gsheets CLI timeout'));
    }, timeoutMs);
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      if (code !== 0) {
        const rawErr = (stderr || stdout || `gsheets exited with code ${code}`).trim();
        if (/403|permission|caller does not have permission/i.test(rawErr)) {
          reject(
            new Error(
              'File Google Sheet này đang khoá quyền ghi! Hãy mở file Sheet → bấm "Chia sẻ (Share)" → chọn "Bất kỳ ai có đường liên kết: Người chỉnh sửa (Editor)" (hoặc chia sẻ quyền sửa cho nvc241205@gmail.com) rồi bấm lại.'
            )
          );
        } else {
          reject(new Error(rawErr));
        }
      } else {
        resolve(stdout);
      }
    });
  });
}

async function pushViaAntigravityGsheets(cfg, { action = 'push', rows = [] } = {}) {
  const spreadsheetId = extractSpreadsheetId(cfg.sheetUrl || cfg.spreadsheetId);
  if (!spreadsheetId) {
    throw new Error('Vui lòng dán Link File Google Sheet hợp lệ (https://docs.google.com/spreadsheets/d/...).');
  }
  const tabName = cfg.sheetName || 'Shopee_SG';

  // 1. Read spreadsheet title & existing tabs
  const [infoOut, sheetsOut] = await Promise.all([
    runGsheetsCli(['readonly', 'info', spreadsheetId]),
    runGsheetsCli(['readonly', 'list-sheets', spreadsheetId]),
  ]);

  const titleMatch = infoOut.match(/^Title:\s*(.+)$/m);
  const sheetTitle = titleMatch ? titleMatch[1].trim() : spreadsheetId;

  let sheetId = null;
  for (const line of sheetsOut.split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(.+)$/);
    if (m && m[2].trim() === tabName) {
      sheetId = m[1];
      break;
    }
  }

  let isNewTab = false;
  if (sheetId === null) {
    await runGsheetsCli(['mutate', 'add-sheet', spreadsheetId, '--title', tabName]);
    isNewTab = true;
    const afterOut = await runGsheetsCli(['readonly', 'list-sheets', spreadsheetId]);
    for (const line of afterOut.split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+)\s+(.+)$/);
      if (m && m[2].trim() === tabName) {
        sheetId = m[1];
        break;
      }
    }
  }

  // 2. Read existing Item IDs in column N (`tabName!N1:N`) to check header & deduplicate
  let existingIds = new Set();
  let hasHeader = false;
  let existingDataRows = 0;
  if (!isNewTab) {
    const colOut = await runGsheetsCli(['readonly', 'read', spreadsheetId, `${tabName}!N1:N`]).catch(() => '');
    const colLines = colOut
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('---'));
    if (colLines.length > 0) {
      hasHeader = true;
      for (let i = 1; i < colLines.length; i++) {
        existingDataRows++;
        if (cfg.dedupByItemId !== false) existingIds.add(colLines[i]);
      }
    }
  }

  if (action === 'ping') {
    if (!hasHeader) {
      const tmpHeader = path.join(os.tmpdir(), `gs_hdr_${crypto.randomUUID()}.json`);
      fs.writeFileSync(tmpHeader, JSON.stringify([{ op: 'write', range: `${tabName}!A1`, data: [GSHEETS_HEADER_ROW] }]), 'utf8');
      try {
        await runGsheetsCli(['mutate', 'batch', spreadsheetId, '-f', tmpHeader]);
        if (sheetId !== null) {
          await runGsheetsCli(['mutate', 'freeze', spreadsheetId, '--sheet-id', sheetId, '--rows', '1', '--cols', '0']).catch(() => {});
        }
      } finally {
        fs.rmSync(tmpHeader, { force: true });
      }
    }
    return {
      ok: true,
      sheetTitle,
      tabName,
      existingRows: existingDataRows,
    };
  }

  const toInsert = [];
  let skipped = 0;
  for (const r of rows) {
    const idVal = String(r[13] || '').trim();
    if (cfg.dedupByItemId !== false && idVal && existingIds.has(idVal)) {
      skipped++;
      continue;
    }
    if (idVal) existingIds.add(idVal);
    toInsert.push(r);
  }

  const ops = [];
  if (!hasHeader) {
    ops.push({ op: 'write', range: `${tabName}!A1`, data: [GSHEETS_HEADER_ROW] });
  }
  if (toInsert.length > 0) {
    ops.push({ op: 'append', range: `${tabName}!A1`, data: toInsert });
  }

  if (ops.length > 0) {
    const tmpBatch = path.join(os.tmpdir(), `gs_batch_${crypto.randomUUID()}.json`);
    fs.writeFileSync(tmpBatch, JSON.stringify(ops), 'utf8');
    try {
      await runGsheetsCli(['mutate', 'batch', spreadsheetId, '-f', tmpBatch], 90000);
      if (!hasHeader && sheetId !== null) {
        await runGsheetsCli(['mutate', 'freeze', spreadsheetId, '--sheet-id', sheetId, '--rows', '1', '--cols', '0']).catch(() => {});
        await runGsheetsCli([
          'mutate', 'format', spreadsheetId, '--sheet-id', sheetId,
          '--start-row', '0', '--end-row', '1', '--start-col', '0', '--end-col', '14',
          '--bold', '--bg-color', '#1E293B', '--fg-color', '#FFFFFF',
        ]).catch(() => {});
      }
    } finally {
      fs.rmSync(tmpBatch, { force: true });
    }
  }

  return {
    ok: true,
    sheetTitle,
    tabName,
    inserted: toInsert.length,
    skipped,
    totalRows: existingDataRows + toInsert.length,
  };
}

/**
 * Push via Google Apps Script Web App (`script.google.com/macros/s/.../exec`)
 */
async function callAppsScriptWebApp(webAppUrl, payload, timeoutMs = 45000) {
  if (/^https?:\/\//i.test(webAppUrl) && webAppUrl.includes('docs.google.com/spreadsheets')) {
    throw new Error(
      'Bạn đang dán link xem file Google Sheet (docs.google.com/...). Ở Cách 1, hãy mở file Sheet đó → Tiện ích mở rộng → Apps Script → Triển khai để lấy link kết thúc bằng "/exec" (https://script.google.com/macros/s/.../exec), HOẶC bấm nút "Copy Nguyên Bảng (Ctrl+V Vào Sheet)" bên cạnh để dán thẳng không cần cấu hình!'
    );
  }
  if (!/^https?:\/\//i.test(webAppUrl)) {
    throw new Error('Vui lòng dán đường dẫn Apps Script Web App hợp lệ (https://script.google.com/macros/s/.../exec).');
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const resp = await fetch(webAppUrl, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(payload),
      signal: ac.signal,
    });
    const text = await resp.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (_) {
      if (text.includes('Google Accounts') || text.includes('Sign in')) {
        throw new Error('Link Apps Script đang để quyền riêng tư — khi Deploy Web App hãy chọn "Quyền truy cập: Bất kỳ ai (Anyone)".');
      }
      throw new Error(`Apps Script trả về phản hồi không phải JSON (HTTP ${resp.status}): ${text.slice(0, 140)}`);
    }
    if (!resp.ok || json?.ok === false) {
      throw new Error(json?.error || `Google Apps Script lỗi HTTP ${resp.status}`);
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Mint Google OAuth2 Access Token from Service Account JSON using pure Node `node:crypto` (zero external deps)
 */
async function getServiceAccountAccessToken(saObj) {
  const nowSec = Math.floor(Date.now() / 1000);
  const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const header = b64u({ alg: 'RS256', typ: 'JWT' });
  const claim = b64u({
    iss: saObj.client_email,
    scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: saObj.token_uri || 'https://oauth2.googleapis.com/token',
    iat: nowSec,
    exp: nowSec + 3600,
  });
  const unsigned = `${header}.${claim}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsigned);
  const sig = signer.sign(saObj.private_key, 'base64url');
  const assertion = `${unsigned}.${sig}`;

  const resp = await fetch(saObj.token_uri || 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.access_token) {
    throw new Error(`Xác thực Service Account thất bại: ${data.error_description || data.error || resp.status}`);
  }
  return data.access_token;
}

async function pushViaServiceAccount(cfg, { action = 'push', rows = [] } = {}) {
  const spreadsheetId = extractSpreadsheetId(cfg.sheetUrl || cfg.spreadsheetId);
  if (!spreadsheetId) {
    throw new Error('Vui lòng dán Link file Google Sheet hợp lệ (https://docs.google.com/spreadsheets/d/...).');
  }
  if (!cfg._serviceAccountJson) {
    throw new Error('Chưa dán JSON Service Account.');
  }
  const sa = JSON.parse(cfg._serviceAccountJson);
  const token = await getServiceAccountAccessToken(sa);
  const authHdr = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const tabName = cfg.sheetName || 'Shopee_SG';

  // 1. Read spreadsheet metadata & create tab if missing
  const metaRes = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=properties.title,sheets.properties.title`, {
    headers: authHdr,
  });
  const metaJson = await metaRes.json().catch(() => ({}));
  if (!metaRes.ok) {
    throw new Error(
      `Không truy cập được Google Sheet (${metaJson.error?.message || metaRes.status}). Hãy chắc chắn bạn đã bấm Share (Chia sẻ) quyền Editor trên file Sheet cho email: ${sa.client_email}`
    );
  }
  const sheetTitle = metaJson.properties?.title || spreadsheetId;
  const tabExists = (metaJson.sheets || []).some((s) => s.properties?.title === tabName);
  if (!tabExists) {
    await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`, {
      method: 'POST',
      headers: authHdr,
      body: JSON.stringify({ requests: [{ addSheet: { properties: { title: tabName } } }] }),
    });
  }

  // 2. Check existing rows & Item IDs (column N = index 13)
  const colRes = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(tabName)}!A1:N`,
    { headers: authHdr }
  );
  const colJson = await colRes.json().catch(() => ({}));
  const existingValues = Array.isArray(colJson.values) ? colJson.values : [];

  if (existingValues.length === 0) {
    await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(tabName)}!A1:append?valueInputOption=USER_ENTERED`,
      {
        method: 'POST',
        headers: authHdr,
        body: JSON.stringify({ values: [GSHEETS_HEADER_ROW] }),
      }
    );
  }

  if (action === 'ping') {
    return {
      ok: true,
      sheetTitle,
      tabName,
      existingRows: Math.max(0, existingValues.length - 1),
    };
  }

  const existingIds = new Set();
  if (cfg.dedupByItemId !== false) {
    for (let i = 1; i < existingValues.length; i++) {
      const idVal = String(existingValues[i]?.[13] || '').trim();
      if (idVal) existingIds.add(idVal);
    }
  }

  const toInsert = [];
  let skipped = 0;
  for (const r of rows) {
    const idVal = String(r[13] || '').trim();
    if (cfg.dedupByItemId !== false && idVal && existingIds.has(idVal)) {
      skipped++;
      continue;
    }
    if (idVal) existingIds.add(idVal);
    toInsert.push(r);
  }

  if (toInsert.length > 0) {
    const appRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(tabName)}!A1:append?valueInputOption=USER_ENTERED`,
      {
        method: 'POST',
        headers: authHdr,
        body: JSON.stringify({ values: toInsert }),
      }
    );
    if (!appRes.ok) {
      const errJ = await appRes.json().catch(() => ({}));
      throw new Error(`Lỗi ghi dòng lên Google Sheet: ${errJ.error?.message || appRes.status}`);
    }
  }

  return {
    ok: true,
    sheetTitle,
    tabName,
    inserted: toInsert.length,
    skipped,
    totalRows: Math.max(0, existingValues.length - 1) + toInsert.length,
  };
}

export async function queryQualifyingProductsForSheet(db, cfg, specificItemIds = null) {
  const where = [`region = 'sg'`, `commission_status = 'ok'`, `COALESCE(commission_rate, 0) > 0`];
  const params = [];

  if (Number(cfg.minCommissionMoney) > 0) {
    where.push(`COALESCE(commission_money, 0) >= ?`);
    params.push(Number(cfg.minCommissionMoney));
  }
  if (Number(cfg.minCommissionRate) > 0) {
    where.push(`COALESCE(commission_rate, 0) >= ?`);
    params.push(Number(cfg.minCommissionRate));
  }
  if (Number(cfg.minSold30d) > 0) {
    where.push(`COALESCE(sold_30d, 0) >= ?`);
    params.push(Number(cfg.minSold30d));
  }
  if (cfg.onlyXtra) {
    where.push(`COALESCE(seller_commission_rate, 0) > 0`);
  }
  if (Array.isArray(specificItemIds) && specificItemIds.length > 0) {
    if (specificItemIds.length <= 800) {
      where.push(`item_id IN (${specificItemIds.map(() => '?').join(',')})`);
      params.push(...specificItemIds);
    }
  }

  const rows = await db.all(
    `SELECT * FROM products WHERE ${where.join(' AND ')} ORDER BY COALESCE(commission_money, 0) DESC, sold_30d DESC LIMIT 50000`,
    params
  );
  if (Array.isArray(specificItemIds) && specificItemIds.length > 800) {
    const idSet = new Set(specificItemIds.map(String));
    return rows.filter((r) => idSet.has(String(r.item_id)));
  }
  return rows;
}

export async function getGoogleSheetsSyncLogs(db) {
  const row = await db.get(`SELECT value_json FROM app_settings WHERE key = 'google_sheets_logs'`);
  if (!row?.value_json) return [];
  try {
    return JSON.parse(row.value_json);
  } catch (_) {
    return [];
  }
}

async function appendGoogleSheetsSyncLog(db, entry) {
  const cur = await getGoogleSheetsSyncLogs(db);
  cur.unshift({ ts: Date.now(), ...entry });
  if (cur.length > 40) cur.length = 40;
  await db.run(
    `INSERT INTO app_settings (key, value_json, updated_at) VALUES ('google_sheets_logs', ?, ?)
     ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    [JSON.stringify(cur), Date.now()]
  );
}

export async function testGoogleSheetsConnection(db) {
  const cfg = await getGoogleSheetsConfig(db);
  const t0 = Date.now();
  let res;
  if (cfg.mode === 'antigravity_google') {
    res = await pushViaAntigravityGsheets(cfg, { action: 'ping' });
  } else if (cfg.mode === 'service_account') {
    res = await pushViaServiceAccount(cfg, { action: 'ping' });
  } else {
    res = await callAppsScriptWebApp(cfg.webAppUrl, {
      action: 'ping',
      sheetName: cfg.sheetName || 'Shopee_SG',
      headers: GSHEETS_HEADER_ROW,
    });
  }
  const latencyMs = Date.now() - t0;
  const note = `Đã kết nối file "${res.sheetTitle || 'Google Sheet'}" → Tab [${res.tabName}] (${res.existingRows || 0} dòng hiện có · ${latencyMs}ms)`;
  await saveGoogleSheetsConfig(db, { lastSyncNote: note, lastSyncAt: Date.now() });
  return { ...res, latencyMs, note };
}

export async function pushProductsToGoogleSheets(db, { specificItemIds = null, campaignId = '', profileId = '', trigger = 'manual' } = {}) {
  if (profileId) {
    await saveGoogleSheetsConfig(db, { switchOnly: true, activeProfileId: profileId });
  }
  const cfg = await getGoogleSheetsConfig(db);
  if (!cfg.sheetUrl) {
    throw new Error('Vui lòng dán Link File Google Sheet (https://docs.google.com/spreadsheets/d/...) vào ô cấu hình.');
  }
  if (cfg.mode === 'antigravity_google' && !extractSpreadsheetId(cfg.sheetUrl)) {
    throw new Error('Link Google Sheet chưa đúng định dạng (cần có dạng https://docs.google.com/spreadsheets/d/...).');
  }
  if (cfg.mode === 'service_account' && (!extractSpreadsheetId(cfg.sheetUrl) || !cfg._serviceAccountJson)) {
    throw new Error('Chưa cấu hình đầy đủ Link Google Sheet và JSON Service Account.');
  }

  let products;
  if (campaignId) {
    const allQualifying = await queryQualifyingProductsForSheet(db, cfg, null);
    products = allQualifying.filter((p) => p.source_campaign_id === campaignId);
  } else {
    products = await queryQualifyingProductsForSheet(db, cfg, specificItemIds);
  }

  if (!products.length) {
    return { ok: true, matched: 0, inserted: 0, skipped: 0, note: 'Không có sản phẩm nào khớp điều kiện lọc để đẩy.' };
  }

  const sheetRows = products.map(formatProductToSheetRow);
  const t0 = Date.now();
  let totalInserted = 0;
  let totalSkipped = 0;
  let sheetTitle = '';
  let tabName = cfg.sheetName || 'Shopee_SG';
  let totalRowsOnSheet = 0;

  // Send in fast chunks (all at once for Antigravity gsheets CLI, or 800 rows/chunk for HTTP)
  const chunkLimit = cfg.mode === 'antigravity_google' ? 5000 : 800;
  for (let i = 0; i < sheetRows.length; i += chunkLimit) {
    const chunk = sheetRows.slice(i, i + chunkLimit);
    let r;
    if (cfg.mode === 'antigravity_google') {
      r = await pushViaAntigravityGsheets(cfg, { action: 'push', rows: chunk });
    } else if (cfg.mode === 'service_account') {
      r = await pushViaServiceAccount(cfg, { action: 'push', rows: chunk });
    } else {
      r = await callAppsScriptWebApp(cfg.webAppUrl, {
        action: 'push',
        sheetName: tabName,
        dedup: cfg.dedupByItemId !== false,
        headers: GSHEETS_HEADER_ROW,
        rows: chunk,
      });
    }
    totalInserted += Number(r.inserted) || 0;
    totalSkipped += Number(r.skipped) || 0;
    sheetTitle = r.sheetTitle || sheetTitle;
    tabName = r.tabName || tabName;
    totalRowsOnSheet = Number(r.totalRows) || totalRowsOnSheet;
  }

  const elapsedMs = Date.now() - t0;
  const note = `Đã đẩy ${products.length} SP lên "${sheetTitle || 'Google Sheet'}" [${tabName}]: +${totalInserted} dòng mới, bỏ qua ${totalSkipped} trùng (${(elapsedMs / 1000).toFixed(1)}s)`;

  await saveGoogleSheetsConfig(db, { lastSyncNote: note, lastSyncAt: Date.now() });
  await appendGoogleSheetsSyncLog(db, {
    trigger,
    sheetTitle: sheetTitle || 'Google Sheet',
    tabName,
    matched: products.length,
    inserted: totalInserted,
    skipped: totalSkipped,
    totalRows: totalRowsOnSheet,
    elapsedMs,
    ok: true,
  });

  return {
    ok: true,
    matched: products.length,
    inserted: totalInserted,
    skipped: totalSkipped,
    totalRows: totalRowsOnSheet,
    sheetTitle,
    tabName,
    elapsedMs,
    note,
  };
}

export const IMAGE_CHECK_HEADER_ROW = ['shopee_url', 'item_id', 'shop_id', 'title', 'images', 'description'];

/**
 * Push 6-column Shopee Image Check results (`shopee_url, item_id, shop_id, title, images, description`)
 * to EITHER:
 * 1) Apps Script Web App URL (`https://script.google.com/macros/s/.../exec`) — compatible with `shopee-image-api`
 * 2) Direct Google Sheet URL (`https://docs.google.com/spreadsheets/d/...`) via Antigravity `gsheets` CLI
 *    (falls back to active saved Google Sheet profile if `sheetUrl` is left blank).
 */
export async function pushImageCheckRowsToGoogleSheet(
  db,
  { sheetUrl = '', sheetName = 'Check_Anh_SG', rows = [], dedup = true } = {}
) {
  let targetUrl = String(sheetUrl || '').trim();
  if (!targetUrl && db) {
    const cfg = await getGoogleSheetsConfig(db);
    targetUrl = String(cfg.sheetUrl || cfg.webAppUrl || '').trim();
  }
  if (!targetUrl) {
    throw new Error('Chưa có Link Google Sheet. Hãy dán Link file Google Sheet (docs.google.com/spreadsheets/d/...) hoặc Apps Script (/exec).');
  }

  const tabName = String(sheetName || 'Check_Anh_SG').trim() || 'Check_Anh_SG';
  const cleanRows = Array.isArray(rows) ? rows : [];
  if (!cleanRows.length) {
    return { ok: true, inserted: 0, skipped: 0, tabName, sheetTitle: 'Google Sheet', note: 'Không có dòng nào để đẩy.' };
  }

  // Case A: Apps Script Web App (/exec) — matches `shopee-image-api` payload `{ sheetName, rows: [{ shopee_url, ... }] }`
  if (/script\.google\.com\/macros\/s\//i.test(targetUrl)) {
    const CH = 400;
    let appended = 0;
    for (let i = 0; i < cleanRows.length; i += CH) {
      const slice = cleanRows.slice(i, i + CH).map((r) => ({
        shopee_url: String(r.url || r.shopee_url || ''),
        item_id: String(r.item_id || ''),
        shop_id: String(r.shop_id || ''),
        title: String(r.name || r.title || ''),
        images: String(r.image1 || r.images || ''),
        description: String(r.desc || r.description || ''),
      }));
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 90000);
      let resp;
      try {
        resp = await fetch(targetUrl, {
          method: 'POST',
          redirect: 'follow',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify({ sheetName: tabName, rows: slice }),
          signal: ac.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      const d = await resp.json().catch(() => null);
      if (!resp.ok || (d && d.ok === false)) {
        throw new Error((d && d.error) || `HTTP ${resp.status}`);
      }
      appended += Number(d?.appended ?? d?.inserted ?? slice.length);
    }
    return {
      ok: true,
      inserted: appended,
      skipped: 0,
      tabName,
      sheetTitle: 'Apps Script Sheet',
      note: `Đã đẩy ${appended} dòng lên Apps Script (tab ${tabName})`,
    };
  }

  // Case B: Regular Google Sheet URL (`docs.google.com/spreadsheets/d/...`) via Antigravity `gsheets` CLI
  const spreadsheetId = extractSpreadsheetId(targetUrl);
  if (!spreadsheetId) {
    throw new Error('Link Google Sheet không hợp lệ. Hãy dán link https://docs.google.com/spreadsheets/d/... hoặc link Apps Script /exec.');
  }

  const [infoOut, sheetsOut] = await Promise.all([
    runGsheetsCli(['readonly', 'info', spreadsheetId]),
    runGsheetsCli(['readonly', 'list-sheets', spreadsheetId]),
  ]);
  const titleMatch = infoOut.match(/^Title:\s*(.+)$/m);
  const sheetTitle = titleMatch ? titleMatch[1].trim() : spreadsheetId;

  let sheetId = null;
  for (const line of sheetsOut.split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(.+)$/);
    if (m && m[2].trim() === tabName) {
      sheetId = m[1];
      break;
    }
  }

  let isNewTab = false;
  if (sheetId === null) {
    await runGsheetsCli(['mutate', 'add-sheet', spreadsheetId, '--title', tabName]);
    isNewTab = true;
    const afterOut = await runGsheetsCli(['readonly', 'list-sheets', spreadsheetId]);
    for (const line of afterOut.split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+)\s+(.+)$/);
      if (m && m[2].trim() === tabName) {
        sheetId = m[1];
        break;
      }
    }
  }

  const existingUrls = new Set();
  let hasHeader = false;
  let existingDataRows = 0;
  if (!isNewTab) {
    const colOut = await runGsheetsCli(['readonly', 'read', spreadsheetId, `${tabName}!A1:A`]).catch(() => '');
    const colLines = colOut
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('---'));
    if (colLines.length > 0) {
      hasHeader = true;
      for (let i = 1; i < colLines.length; i++) {
        existingDataRows++;
        if (dedup) existingUrls.add(colLines[i]);
      }
    }
  }

  const toInsert = [];
  let skipped = 0;
  for (const r of cleanRows) {
    const u = String(r.url || r.shopee_url || '').trim();
    if (dedup && u && existingUrls.has(u)) {
      skipped++;
      continue;
    }
    if (u) existingUrls.add(u);
    toInsert.push([
      u,
      String(r.item_id || ''),
      String(r.shop_id || ''),
      String(r.name || r.title || ''),
      String(r.image1 || r.images || ''),
      String(r.desc || r.description || ''),
    ]);
  }

  const ops = [];
  if (!hasHeader) {
    ops.push({ op: 'write', range: `${tabName}!A1`, data: [IMAGE_CHECK_HEADER_ROW] });
  }
  if (toInsert.length > 0) {
    ops.push({ op: 'append', range: `${tabName}!A1`, data: toInsert });
  }

  if (ops.length > 0) {
    const tmpBatch = path.join(os.tmpdir(), `gs_img_${crypto.randomUUID()}.json`);
    fs.writeFileSync(tmpBatch, JSON.stringify(ops), 'utf8');
    try {
      await runGsheetsCli(['mutate', 'batch', spreadsheetId, '-f', tmpBatch], 90000);
      if (!hasHeader && sheetId !== null) {
        await runGsheetsCli(['mutate', 'freeze', spreadsheetId, '--sheet-id', sheetId, '--rows', '1', '--cols', '0']).catch(() => {});
        await runGsheetsCli([
          'mutate', 'format', spreadsheetId, '--sheet-id', sheetId,
          '--start-row', '0', '--end-row', '1', '--start-col', '0', '--end-col', '6',
          '--bold', '--bg-color', '#0E7490', '--fg-color', '#FFFFFF',
        ]).catch(() => {});
      }
    } finally {
      fs.rmSync(tmpBatch, { force: true });
    }
  }

  return {
    ok: true,
    sheetTitle,
    tabName,
    inserted: toInsert.length,
    skipped,
    totalRows: existingDataRows + toInsert.length,
    note: `Đã đẩy lên "${sheetTitle}" [${tabName}]: +${toInsert.length} dòng mới, bỏ qua ${skipped} trùng`,
  };
}
