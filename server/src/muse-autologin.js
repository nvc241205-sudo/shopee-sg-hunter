import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { parseUniversalCookies } from './cookie-utils.js';

const TABLE_SETTINGS_KEY = 'muse_autologin_rows_v1';
const DEFAULT_MUSE_LOGIN_URL = 'https://muse.ai/';

const TEMPMAIL_PLUS_DOMAINS = new Set([
  'mailto.plus',
  'fexpost.com',
  'fexbox.org',
  'mailbox.in.ua',
  'rover.info',
  'chitthi.in',
  'fextemp.com',
  'any.pink',
  'merepost.com',
]);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ============================================================================
// 1. NATIVE ZERO-DEPENDENCY EXCEL (.XLSX) & CSV PARSER + .XLSX WRITER
// ============================================================================
function xmlUnescape(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&amp;/g, '&');
}

function xmlEscape(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function colLettersToIndex(letters) {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

function indexToColLetters(idx) {
  let n = idx + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/**
 * Minimal ZIP reader using Central Directory for reliable .xlsx extraction (handles data descriptors!).
 */
function unzipEntries(buf) {
  const entries = new Map();
  // Locate End of Central Directory (EOCD) signature 0x06054b50
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('File không đúng định dạng ZIP/Excel (.xlsx).');

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  let ptr = cdOffset;

  for (let n = 0; n < totalEntries && ptr + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) break;
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    if (localHeaderOffset + 30 > buf.length) continue;
    const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const rawSlice = buf.subarray(dataStart, dataStart + compSize);

    if (method === 0) {
      entries.set(name, rawSlice);
    } else if (method === 8) {
      entries.set(name, zlib.inflateRawSync(rawSlice));
    }
  }
  return entries;
}

/**
 * Parse an .xlsx buffer into a 2D array of string rows (`rows[0]` = header row).
 */
export function parseXlsxBuffer(buf) {
  const files = unzipEntries(buf);
  const sharedStrings = [];
  const ssBuf = files.get('xl/sharedStrings.xml');
  if (ssBuf) {
    const ssXml = ssBuf.toString('utf8');
    const siMatches = ssXml.match(/<si[\s>][\s\S]*?<\/si>/g) || [];
    for (const si of siMatches) {
      const texts = [...si.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => xmlUnescape(m[1]));
      sharedStrings.push(texts.join(''));
    }
  }

  // Pick first worksheet
  const sheetKey =
    [...files.keys()].filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k)).sort()[0] ||
    [...files.keys()].find((k) => k.startsWith('xl/worksheets/') && k.endsWith('.xml'));
  if (!sheetKey) throw new Error('Không tìm thấy trang tính (worksheet) trong file Excel.');

  const sheetXml = files.get(sheetKey).toString('utf8');
  const rowMatches = sheetXml.match(/<row[\s>][\s\S]*?<\/row>/g) || [];
  const rows = [];

  for (const rowXml of rowMatches) {
    const rowArr = [];
    const cellRegex = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm;
    let nextCol = 0;
    while ((cm = cellRegex.exec(rowXml)) !== null) {
      const attrs = cm[1] || '';
      const inner = cm[2] || '';
      const refMatch = attrs.match(/\br="([A-Z]+)\d+"/i);
      const colIdx = refMatch ? colLettersToIndex(refMatch[1].toUpperCase()) : nextCol;
      nextCol = colIdx + 1;

      const typeMatch = attrs.match(/\bt="([^"]+)"/);
      const cellType = typeMatch ? typeMatch[1] : '';
      let val = '';

      if (cellType === 'inlineStr') {
        val = [...inner.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => xmlUnescape(m[1])).join('');
      } else {
        const vMatch = inner.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/);
        const rawV = vMatch ? xmlUnescape(vMatch[1]) : '';
        if (cellType === 's') {
          const sIdx = parseInt(rawV, 10);
          val = Number.isFinite(sIdx) && sharedStrings[sIdx] !== undefined ? sharedStrings[sIdx] : rawV;
        } else {
          val = rawV;
        }
      }
      while (rowArr.length <= colIdx) rowArr.push('');
      rowArr[colIdx] = String(val).trim();
    }
    if (rowArr.some((c) => c !== '')) {
      rows.push(rowArr);
    }
  }
  return rows;
}

/**
 * Parse CSV or TSV text into 2D array of string rows.
 */
export function parseCsvOrTsvText(text) {
  const clean = String(text || '').replace(/^\uFEFF/, '');
  const firstLine = clean.split(/\r?\n/)[0] || '';
  const delim = firstLine.includes('\t') ? '\t' : firstLine.includes(';') && !firstLine.includes(',') ? ';' : ',';
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delim) {
      row.push(field.trim());
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && clean[i + 1] === '\n') i++;
      row.push(field.trim());
      field = '';
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some((c) => c !== '')) rows.push(row);
  return rows;
}

/**
 * Build a genuine, standard Microsoft Excel .xlsx buffer from a 2D array of strings!
 */
export function buildXlsxBuffer(rows2d, sheetName = 'Muse_Accounts') {
  const sheetRowsXml = rows2d
    .map((row, rIdx) => {
      const cells = row
        .map((val, cIdx) => {
          const ref = `${indexToColLetters(cIdx)}${rIdx + 1}`;
          return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(val ?? '')}</t></is></c>`;
        })
        .join('');
      return `<row r="${rIdx + 1}">${cells}</row>`;
    })
    .join('');

  const files = [
    {
      name: '[Content_Types].xml',
      content:
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
        `<Default Extension="xml" ContentType="application/xml"/>` +
        `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
        `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
        `</Types>`,
    },
    {
      name: '_rels/.rels',
      content:
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
        `</Relationships>`,
    },
    {
      name: 'xl/workbook.xml',
      content:
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
        `<sheets><sheet name="${xmlEscape(sheetName)}" sheetId="1" r:id="rId1"/></sheets>` +
        `</workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content:
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
        `</Relationships>`,
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      content:
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
        `<sheetData>${sheetRowsXml}</sheetData>` +
        `</worksheet>`,
    },
  ];

  // Pack ZIP archive (DEFLATE method 8 + CRC32)
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const rawBuf = Buffer.from(f.content, 'utf8');
    const compBuf = zlib.deflateRawSync(rawBuf);
    const crc = zlib.crc32(rawBuf) >>> 0;

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHdr.writeUInt16LE(8, 8); // DEFLATE
    localHdr.writeUInt16LE(0, 10);
    localHdr.writeUInt16LE(0, 12);
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(compBuf.length, 18);
    localHdr.writeUInt32LE(rawBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);

    localParts.push(localHdr, nameBuf, compBuf);

    const centralHdr = Buffer.alloc(46);
    centralHdr.writeUInt32LE(0x02014b50, 0);
    centralHdr.writeUInt16LE(20, 4);
    centralHdr.writeUInt16LE(20, 6);
    centralHdr.writeUInt16LE(0x0800, 8);
    centralHdr.writeUInt16LE(8, 10);
    centralHdr.writeUInt16LE(0, 12);
    centralHdr.writeUInt16LE(0, 14);
    centralHdr.writeUInt32LE(crc, 16);
    centralHdr.writeUInt32LE(compBuf.length, 20);
    centralHdr.writeUInt32LE(rawBuf.length, 24);
    centralHdr.writeUInt16LE(nameBuf.length, 28);
    centralHdr.writeUInt16LE(0, 30);
    centralHdr.writeUInt16LE(0, 32);
    centralHdr.writeUInt16LE(0, 34);
    centralHdr.writeUInt16LE(0, 36);
    centralHdr.writeUInt32LE(0, 38);
    centralHdr.writeUInt32LE(offset, 42);

    centralParts.push(centralHdr, nameBuf);
    offset += 30 + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

export function buildSampleMuseExcelBuffer() {
  return buildXlsxBuffer([
    ['Tên tài khoản', 'Mail đăng nhập', 'Mật khẩu', 'Hộp thư lấy mã', 'COOKIE', 'Proxy'],
    ['Muse_Nick_01', 'demo01@mailto.plus', '', 'https://tempmail.plus', '', ''],
    ['Muse_Nick_02', 'user02@monteam.net|MatKhauMail||http://mail.monteam.net:8025', '', '', '', ''],
    ['Muse_Nick_03', 'acc03@customdomain.site', 'Pass123', 'https://generator.email/customdomain.site/acc03', '', ''],
    ['Muse_Cookie_04', 'cookie04@gmail.com', '', '', 'datr=xxx; hatch_sess=yyy', ''],
  ]);
}

// ============================================================================
// 2. ROW NORMALIZATION & COMBO UNPACKING ("mail | link", "mail|pass||server")
// ============================================================================
function stripVietnameseAccents(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .trim();
}

function looksLikeCookieString(s) {
  const v = String(s || '').trim();
  if (!v) return false;
  if (v.startsWith('[{') && v.includes('"name"')) return true;
  return /(?:^|;\s*)(datr|hatch_sess|hatch_native_auth|c_user|xs|ps_n|sessionid|sid)=/i.test(v);
}

function looksLikeUrlOrMailHost(s) {
  const v = String(s || '').trim();
  return /^https?:\/\//i.test(v) || /(generator\.email|tempmail\.plus|tuan09\.site|monteam|:8025)/i.test(v);
}

export function unpackMailComboCell(rawMailCell, existingLink = '', existingCookie = '') {
  const raw = String(rawMailCell || '').trim();
  let email = raw;
  let mailPassword = '';
  let twoFa = '';
  let mailLink = String(existingLink || '').trim();
  let cookie = String(existingCookie || '').trim();

  if (raw.includes('|') && !looksLikeCookieString(raw)) {
    const parts = raw.split('|').map((p) => p.trim());
    email = parts[0] || '';
    if (parts.length === 2) {
      if (looksLikeCookieString(parts[1]) && !cookie) cookie = parts[1];
      else if (!mailLink) mailLink = parts[1];
    } else if (parts.length === 3) {
      // Could be "mail | pass | link" OR "name | mail | link"
      if (parts[1].includes('@') && !email.includes('@')) {
        email = parts[1];
        if (!mailLink) mailLink = parts[2];
      } else {
        mailPassword = parts[1];
        if (!mailLink) mailLink = parts[2];
      }
    } else if (parts.length >= 4) {
      // Standard 4-part combo: "mail|mật khẩu|2fa(trống)|link máy chủ mail"
      mailPassword = parts[1] || '';
      twoFa = parts[2] || '';
      if (!mailLink && parts[3]) mailLink = parts[3];
      if (!cookie && parts[4] && looksLikeCookieString(parts[4])) cookie = parts[4];
    }
  }

  // Auto-derive webmail link if blank and domain is recognized
  if (!mailLink && email.includes('@')) {
    const [localPart, domainRaw] = email.split('@');
    const domain = String(domainRaw || '').toLowerCase().trim();
    if (TEMPMAIL_PLUS_DOMAINS.has(domain)) {
      mailLink = `https://tempmail.plus/#!/${encodeURIComponent(email)}`;
    } else if (domain && !/^(gmail|yahoo|outlook|hotmail|icloud|live)\./i.test(domain)) {
      mailLink = `https://generator.email/${domain}/${localPart}`;
    }
  }

  if (mailLink && !/^https?:\/\//i.test(mailLink) && looksLikeUrlOrMailHost(mailLink)) {
    mailLink = (mailLink.includes(':8025') ? 'http://' : 'https://') + mailLink;
  }

  return { email, mailPassword, twoFa, mailLink, cookie };
}

export function normalizeImportedRows(rows2d) {
  if (!Array.isArray(rows2d) || !rows2d.length) return [];

  // Detect if row 0 is a header row
  const firstNorm = rows2d[0].map(stripVietnameseAccents);
  const hasHeader = firstNorm.some((h) =>
    /^(stt|mail|email|mail dang nhap|ten tai khoan|mat khau|password|hop thu lay ma|account|name|ho so|link lay ma|cookie|cookies)$/.test(h) ||
    h.includes('mail dang nhap') ||
    h.includes('ten tai khoan') ||
    h.includes('hop thu lay ma') ||
    h.includes('link lay ma')
  );

  let idxName = -1;
  let idxMail = -1;
  let idxPass = -1;
  let idxLink = -1;
  let idxCookie = -1;
  let idxProxy = -1;
  let startRow = 0;

  if (hasHeader) {
    startRow = 1;
    firstNorm.forEach((h, i) => {
      if (idxName < 0 && (h.includes('ten tai khoan') || h.includes('ho so') || h === 'name' || h === 'account' || h === 'ten')) idxName = i;
      else if (idxMail < 0 && (h.includes('mail') || h === 'email')) idxMail = i;
      else if (idxPass < 0 && (h.includes('mat khau') || h === 'password' || h === 'pass' || h === 'mk')) idxPass = i;
      else if (idxLink < 0 && (h.includes('link') || h.includes('hop thu') || h.includes('server'))) idxLink = i;
      else if (idxCookie < 0 && h.includes('cookie')) idxCookie = i;
      else if (idxProxy < 0 && h.includes('proxy')) idxProxy = i;
    });
    if (idxMail < 0) idxMail = idxName === 0 ? 1 : 0;
  }

  const out = [];
  for (let r = startRow; r < rows2d.length; r++) {
    const cells = rows2d[r];
    if (!cells || !cells.some((c) => String(c || '').trim())) continue;

    let rawName = '';
    let rawMail = '';
    let rawPass = '';
    let rawLink = '';
    let rawCookie = '';
    let rawProxy = '';

    if (hasHeader) {
      rawName = idxName >= 0 ? cells[idxName] || '' : '';
      rawMail = idxMail >= 0 ? cells[idxMail] || '' : '';
      rawPass = idxPass >= 0 ? cells[idxPass] || '' : '';
      rawLink = idxLink >= 0 ? cells[idxLink] || '' : '';
      rawCookie = idxCookie >= 0 ? cells[idxCookie] || '' : '';
      rawProxy = idxProxy >= 0 ? cells[idxProxy] || '' : '';
    } else if (cells.length === 1) {
      rawMail = cells[0];
    } else {
      // Heuristic when pasting without header
      if (cells[0].includes('@') || cells[0].includes('|')) {
        rawMail = cells[0];
        if (looksLikeCookieString(cells[1])) rawCookie = cells[1];
        else if (looksLikeUrlOrMailHost(cells[1])) rawLink = cells[1] || '';
        else {
          rawPass = cells[1] || '';
          rawLink = cells[2] || '';
        }
        rawCookie = rawCookie || cells[3] || '';
      } else {
        rawName = cells[0];
        rawMail = cells[1] || '';
        if (looksLikeCookieString(cells[2])) rawCookie = cells[2];
        else if (looksLikeUrlOrMailHost(cells[2])) rawLink = cells[2] || '';
        else {
          rawPass = cells[2] || '';
          rawLink = cells[3] || '';
        }
        rawCookie = rawCookie || cells[4] || '';
      }
    }

    const unpacked = unpackMailComboCell(rawMail, rawLink, rawCookie);
    if (rawPass && !unpacked.mailPassword) unpacked.mailPassword = String(rawPass).trim();
    if (!unpacked.email && !unpacked.cookie && !rawName) continue;

    const cleanName =
      String(rawName || '').trim() ||
      (unpacked.email.includes('@') ? unpacked.email.split('@')[0] : `Muse_${r + 1}`);

    const profileId = cleanName.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 48) || `muse-${r + 1}`;

    out.push({
      rowId: 'alrow_' + crypto.randomUUID().slice(0, 8),
      profileId,
      name: cleanName,
      email: unpacked.email,
      mailPassword: unpacked.mailPassword,
      mailLink: unpacked.mailLink,
      cookieRaw: unpacked.cookie,
      hasCookie: Boolean(unpacked.cookie),
      proxyServer: String(rawProxy || '').trim(),
      status: 'ready', // 'ready' | 'running' | 'waiting_verify' | 'success' | 'failed' | 'skipped'
      statusNote: unpacked.cookie ? 'Có Cookie → Sẵn sàng vào thẳng' : 'Không có Cookie → Sẽ đăng nhập Mail & đọc OTP 6 số',
      harvestedCookieCount: 0,
      selected: true,
    });
  }
  return out;
}

// ============================================================================
// 3. MULTI-PROVIDER 6-DIGIT OTP INBOX READER
//    Supports: tempmail.plus, generator.email, monteam (:8025 MailHog), tuan09.site & generic HTTP
// ============================================================================
function decodeQuotedPrintable(str) {
  return String(str || '')
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

export function extractSixDigitCodeFromText(rawText, emailToExclude = '') {
  if (!rawText) return '';
  const cleaned = decodeQuotedPrintable(String(rawText))
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/#[0-9a-fA-F]{6}\b/g, ' ') // Strip CSS hex colors like #1877f2 or #112233!
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ');

  const localDigits = String(emailToExclude || '').split('@')[0].match(/\d{6}/g) || [];
  const ignoreSet = new Set(['000000', '123456', ...localDigits]);

  // Priority 1: Code right near keywords (code, verification, confirm, mã, Muse, Meta, OTP)
  const contextual = [
    ...cleaned.matchAll(/(?:code|verification|confirm|otp|mã|pin|muse|meta)[^0-9]{0,45}\b(\d{6})\b/gi),
    ...cleaned.matchAll(/\b(\d{6})\b[^0-9]{0,35}(?:is your|là mã|verification|code)/gi),
  ];
  for (const m of contextual) {
    if (!ignoreSet.has(m[1])) return m[1];
  }

  // Priority 2: Any standalone 6-digit token (excluding 1990-2035 year+month combos only if better exists)
  const allSix = [...cleaned.matchAll(/(?:^|[^0-9])(\d{6})(?=[^0-9]|$)/g)].map((m) => m[1]);
  for (const code of allSix) {
    if (!ignoreSet.has(code)) return code;
  }
  return '';
}

async function fetchJsonOrText(url, opts = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), opts.timeoutMs || 9000);
  try {
    const res = await fetch(url, {
      method: opts.method || 'GET',
      headers: Object.assign(
        {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/135.0.0.0 Safari/537.36',
          Accept: 'application/json, text/html, text/plain, */*',
        },
        opts.headers || {}
      ),
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    return { ok: res.ok, status: res.status, text, json };
  } finally {
    clearTimeout(t);
  }
}

export async function fetchSixDigitOtpFromInbox({ email, mailLink, sinceTs = 0 }) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const link = String(mailLink || '').trim();
  const [localPart = '', domain = ''] = cleanEmail.split('@');

  // A. tempmail.plus family (@mailto.plus, @fexpost.com, @fexbox.org, @mailbox.in.ua, @rover.info, @fextemp.com, @any.pink, @merepost.com)
  if (TEMPMAIL_PLUS_DOMAINS.has(domain) || /tempmail\.plus/i.test(link)) {
    const listRes = await fetchJsonOrText(
      `https://tempmail.plus/api/mails?email=${encodeURIComponent(cleanEmail)}&limit=10&epin=`
    ).catch(() => null);
    const mailList = listRes?.json?.mail_list || [];
    for (const item of mailList.slice(0, 4)) {
      const itemTimeMs = item.time ? Number(item.time) * (Number(item.time) < 1e11 ? 1000 : 1) : 0;
      if (sinceTs && itemTimeMs && itemTimeMs < sinceTs - 90000) continue;
      const subjCode = extractSixDigitCodeFromText(item.subject || '', cleanEmail);
      if (subjCode) return { code: subjCode, provider: 'tempmail.plus' };

      if (item.mail_id) {
        const detail = await fetchJsonOrText(
          `https://tempmail.plus/api/mails/${encodeURIComponent(item.mail_id)}?email=${encodeURIComponent(cleanEmail)}&epin=`
        ).catch(() => null);
        const bodyText = `${detail?.json?.subject || ''} ${detail?.json?.text || ''} ${detail?.json?.html || ''}`;
        const code = extractSixDigitCodeFromText(bodyText, cleanEmail);
        if (code) return { code, provider: 'tempmail.plus' };
      }
    }
  }

  // B. monteam / MailHog server (e.g. http://mail.monteam.net:8025)
  if (/monteam|:8025|\/api\/v2\/messages|\/api\/v2\/search/i.test(link)) {
    if (!cleanEmail) {
      throw new Error('Máy chủ mail monteam yêu cầu phải có địa chỉ Mail đăng nhập kèm theo để tra mã.');
    }
    let origin = link;
    try {
      const u = new URL(/^https?:\/\//i.test(link) ? link : `http://${link}`);
      origin = `${u.protocol}//${u.host}`;
    } catch (_) {}

    const mhRes = await fetchJsonOrText(
      `${origin}/api/v2/search?kind=to&query=${encodeURIComponent(cleanEmail)}&limit=5`
    ).catch(() => null);
    const items = mhRes?.json?.items || (Array.isArray(mhRes?.json) ? mhRes.json : []);
    for (const msg of items.slice(0, 4)) {
      const createdMs = msg?.Created ? Date.parse(msg.Created) : 0;
      if (sinceTs && createdMs && createdMs < sinceTs - 90000) continue;
      const subj = msg?.Content?.Headers?.Subject?.join(' ') || '';
      const rawBody = msg?.Content?.Body || msg?.Raw?.Data || '';
      const code = extractSixDigitCodeFromText(`${subj}\n${rawBody}`, cleanEmail);
      if (code) return { code, provider: 'monteam' };
    }
  }

  // C. generator.email
  if (/generator\.email/i.test(link) || (!link && domain)) {
    const genUrl =
      /generator\.email/i.test(link) && /^https?:\/\//i.test(link)
        ? link
        : `https://generator.email/${domain}/${localPart}`;
    const res = await fetchJsonOrText(genUrl, {
      headers: {
        Cookie: `surl=${domain}/${localPart}`,
      },
    }).catch(() => null);
    if (res?.text) {
      const code = extractSixDigitCodeFromText(res.text, cleanEmail);
      if (code) return { code, provider: 'generator.email' };
    }
  }

  // D. tuan09.site or any custom webmail / API link in "Link lấy mã"
  if (link && /^https?:\/\//i.test(link) && !/tempmail\.plus|generator\.email|:8025/i.test(link)) {
    let fetchUrl = link.replace(/\{email\}/gi, encodeURIComponent(cleanEmail));
    if (cleanEmail && !fetchUrl.toLowerCase().includes(encodeURIComponent(localPart.toLowerCase())) && !fetchUrl.includes(localPart)) {
      const sep = fetchUrl.includes('?') ? '&' : '?';
      fetchUrl = `${fetchUrl}${sep}email=${encodeURIComponent(cleanEmail)}`;
    }
    const res = await fetchJsonOrText(fetchUrl).catch(() => null);
    if (res?.json) {
      const flat = JSON.stringify(res.json);
      const code = extractSixDigitCodeFromText(flat, cleanEmail);
      if (code) return { code, provider: 'custom_api' };
    }
    if (res?.text) {
      const code = extractSixDigitCodeFromText(res.text, cleanEmail);
      if (code) return { code, provider: 'custom_link' };
    }
  }

  return null;
}

// ============================================================================
// 4. PERSISTENT TABLE & BATCH AUTO-LOGIN EXECUTION ENGINE
// ============================================================================
let autoLoginRun = {
  status: 'idle', // 'idle' | 'running' | 'paused_verify' | 'completed' | 'stopped'
  total: 0,
  done: 0,
  cookieDirectOk: 0,
  otpMailOk: 0,
  failedCount: 0,
  currentNick: '',
  summaryText: '',
  stopRequested: false,
  startedAt: 0,
  finishedAt: 0,
  logs: [],
};

function pushAutoLog(text, level = 'info') {
  autoLoginRun.logs.push({ ts: Date.now(), level, text: String(text) });
  if (autoLoginRun.logs.length > 160) autoLoginRun.logs = autoLoginRun.logs.slice(-160);
}

export function getMuseAutoLoginState() {
  return { ...autoLoginRun };
}

export function stopMuseAutoLoginBatch() {
  autoLoginRun.stopRequested = true;
  pushAutoLog('⏹ Đã nhận lệnh dừng lượt chạy từ người dùng...', 'warn');
  return getMuseAutoLoginState();
}

export async function getMuseAutoLoginRows(db) {
  const row = await db.get(`SELECT value_json FROM app_settings WHERE key = ?`, [TABLE_SETTINGS_KEY]);
  if (!row?.value_json) return [];
  try {
    const arr = JSON.parse(row.value_json);
    return Array.isArray(arr) ? arr : [];
  } catch (_) {
    return [];
  }
}

export async function saveMuseAutoLoginRows(db, rows) {
  const clean = Array.isArray(rows) ? rows : [];
  await db.run(
    `INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    [TABLE_SETTINGS_KEY, JSON.stringify(clean), Date.now()]
  );
  return clean;
}

async function updateSingleRowInTable(db, rowId, patch) {
  const rows = await getMuseAutoLoginRows(db);
  const idx = rows.findIndex((r) => r.rowId === rowId);
  if (idx >= 0) {
    rows[idx] = Object.assign({}, rows[idx], patch);
    await saveMuseAutoLoginRows(db, rows);
  }
  return rows[idx] || null;
}

async function upsertMuseProfileInDb(db, chromeManager, { profileId, name, museUrl, proxyServer, headless, cookies, note }) {
  // Strictly isolated namespace for external-project Muse Auto-Login accounts ('proj_' + 'MUSE-PROJ-')
  // Never collides with or overwrites Shopee SG Chatbot accounts ('chatbot' pool)!
  const dbAccId = profileId.startsWith('proj_') ? profileId : `proj_${profileId}`;
  const chrId = `MUSE-PROJ-${profileId.replace(/^proj_/, '')}`;
  const existed = await db.get(`SELECT id FROM muse_accounts WHERE id = ? AND pool = 'project'`, [dbAccId]);
  const existingChr = await db.get(`SELECT id FROM chrome_instances WHERE id = ?`, [chrId]);

  await chromeManager.createOrUpdateInstance({
    id: chrId,
    name: `[Muse Dự Án] ${name}`,
    proxy_server: proxyServer || '',
    headless,
    auto_start: 0,
    allow_storefront: false,
    allow_affiliate: false,
    start_url: museUrl,
    notes: 'Isolated Muse Auto-Login Profile (Other Projects)',
  });

  const now = Date.now();
  const cookieArr = Array.isArray(cookies) ? cookies : [];
  await db.run(
    `INSERT INTO muse_accounts
     (id, pool, name, muse_url, chrome_instance_id, cookie_count, cookies_json, proxy_server, status, status_note, last_login_at, created_at)
     VALUES (?, 'project', ?, ?, ?, ?, ?, ?, 'logged_in', ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       pool = 'project',
       name = excluded.name,
       muse_url = excluded.muse_url,
       chrome_instance_id = excluded.chrome_instance_id,
       cookie_count = CASE WHEN excluded.cookie_count > 0 THEN excluded.cookie_count ELSE muse_accounts.cookie_count END,
       cookies_json = CASE WHEN excluded.cookie_count > 0 THEN excluded.cookies_json ELSE muse_accounts.cookies_json END,
       proxy_server = CASE WHEN excluded.proxy_server != '' THEN excluded.proxy_server ELSE muse_accounts.proxy_server END,
       status_note = excluded.status_note,
       last_login_at = excluded.last_login_at`,
    [dbAccId, name, museUrl, chrId, cookieArr.length, JSON.stringify(cookieArr), proxyServer || '', note, now, now]
  );

  return { dbAccId, chrId, existedBefore: Boolean(existed || existingChr) };
}

/**
 * Wait passively for user to complete human verification screen in visible Chrome UI if `solveVerification` is enabled.
 * NEVER attempts to solve or bypass any verification challenge automatically!
 */
async function handleVerificationGateIfPresent({
  db,
  chromeManager,
  chrId,
  museUrl,
  mailLink,
  row,
  solveVerification,
  waitMinutes,
  waitsUsedRef,
}) {
  const pageState = await chromeManager.inspectMuseLoginPage(chrId, museUrl);
  if (!pageState.hasVerificationChallenge) return { verifiedClear: true };

  if (!solveVerification) {
    return {
      verifiedClear: false,
      haltBatch: true,
      reason: `Gặp màn đòi xác minh từ Meta/Muse (${pageState.challengeHint || 'Verification'}) — dừng cả lượt để bạn mở cửa sổ xử lý tay.`,
    };
  }

  if (waitsUsedRef.count >= 3) {
    return {
      verifiedClear: false,
      haltBatch: true,
      reason: `Đã chờ giải màn xác minh đủ 3 lần trên nick [${row.name}] nhưng Meta vẫn yêu cầu xác minh thêm — dừng lượt.`,
    };
  }

  waitsUsedRef.count++;
  const maxWaitMs = Math.max(1, Number(waitMinutes) || 15) * 60 * 1000;
  const deadline = Date.now() + maxWaitMs;

  // Ensure window is visible so the human user can complete it directly in the visible UI, plus open inbox tab alongside
  const rtList = await chromeManager.listInstances();
  const curInst = rtList.find((c) => c.id === chrId);
  if (curInst && curInst.runtime_headless) {
    await chromeManager.startInstance(chrId, { headless: false, openUrl: museUrl });
  }
  if (mailLink && /^https?:\/\//i.test(mailLink)) {
    await chromeManager.openCompanionTab(chrId, mailLink).catch(() => {});
  }

  autoLoginRun.status = 'paused_verify';
  const waitMsg = `⏳ [${row.name}] Gặp màn xác minh (lần ${waitsUsedRef.count}/3) — đang giữ cửa sổ Chrome chờ bạn tự giải trên màn hình (tối đa ${waitMinutes} phút)...`;
  pushAutoLog(waitMsg, 'warn');
  await updateSingleRowInTable(db, row.rowId, { status: 'waiting_verify', statusNote: waitMsg });

  while (Date.now() < deadline && !autoLoginRun.stopRequested) {
    await sleep(3000);
    const st = await chromeManager.inspectMuseLoginPage(chrId, museUrl).catch(() => null);
    if (st && !st.hasVerificationChallenge) {
      autoLoginRun.status = 'running';
      pushAutoLog(`✓ [${row.name}] Bạn đã giải xong màn xác minh! Tool tự kéo tab Muse lên và chạy tiếp...`);
      await chromeManager.bringMuseTabToFront(chrId, museUrl).catch(() => {});
      return { verifiedClear: true };
    }
  }

  return {
    verifiedClear: false,
    haltBatch: true,
    reason: autoLoginRun.stopRequested
      ? 'Đã dừng lượt trong lúc chờ xác minh.'
      : `Hết thời gian chờ ${waitMinutes} phút giải màn xác minh trên [${row.name}] — bỏ nick và dừng lượt.`,
  };
}

/**
 * Process a single account row (Path A: Direct Cookie OR Path B: Email + 6-digit OTP + Harvest Cookie)
 */
async function processOneAutoLoginRow({ db, chromeManager, row, config }) {
  const museUrl = String(config.museUrl || DEFAULT_MUSE_LOGIN_URL).trim() || DEFAULT_MUSE_LOGIN_URL;
  const useVisibleWindow = Boolean(config.solveVerification);
  const waitsUsedRef = { count: 0 };

  // Pre-check if isolated project profile was already running before our batch
  const beforeList = await chromeManager.listInstances();
  const cleanProf = row.profileId.replace(/^proj_/, '');
  const chrIdExpected = `MUSE-PROJ-${cleanProf}`;
  const wasRunningBefore = beforeList.some((c) => c.id === chrIdExpected && c.is_running);

  await updateSingleRowInTable(db, row.rowId, {
    status: 'running',
    statusNote: row.cookieRaw ? '🍪 Đang bơm Cookie và mở thẳng Muse...' : '📧 Đang mở Muse và gõ Mail đăng nhập...',
  });

  // Ensure isolated project profile exists (updates existing project profile if duplicate name, never touches chatbot pool)
  const parsedCookies = row.cookieRaw ? parseUniversalCookies(row.cookieRaw, museUrl).cookies : [];
  const { dbAccId, chrId, existedBefore } = await upsertMuseProfileInDb(db, chromeManager, {
    profileId: cleanProf,
    name: row.name,
    museUrl,
    proxyServer: row.proxyServer,
    headless: !useVisibleWindow,
    cookies: parsedCookies,
    note: 'Đang tự đăng nhập...',
  });

  const restoreProfilePowerOnFail = async () => {
    // "hồ sơ do tool tạo thì tool tắt sẵn, hồ sơ bạn đã có từ trước thì tool không đụng vào công tắc"
    if (!existedBefore || !wasRunningBefore) {
      if (!useVisibleWindow) {
        await chromeManager.stopInstance(chrId).catch(() => {});
      }
    }
  };

  // ==========================================================================
  // PATH A: ROW HAS COOKIE -> INJECT DIRECTLY & HARVEST UPDATED MUSE COOKIE
  // ==========================================================================
  if (parsedCookies.length > 0) {
    pushAutoLog(`🍪 [${row.name}] Dòng có sẵn ${parsedCookies.length} Cookie → bơm thẳng vào hồ sơ và mở ${museUrl}`);
    await chromeManager.injectCookiesAndOpen(chrId, parsedCookies, museUrl, {
      headless: !useVisibleWindow,
      waitAfterNavMs: 3000,
    });

    const gate = await handleVerificationGateIfPresent({
      db,
      chromeManager,
      chrId,
      museUrl,
      mailLink: row.mailLink,
      row,
      solveVerification: config.solveVerification,
      waitMinutes: config.waitMinutes,
      waitsUsedRef,
    });
    if (!gate.verifiedClear) {
      await restoreProfilePowerOnFail();
      return { ok: false, haltBatch: gate.haltBatch, error: gate.reason };
    }

    const harvested = await chromeManager.harvestBrowserCookies(chrId, museUrl);
    const finalCookies = harvested.length ? harvested : parsedCookies;
    const note = `✓ Vào thẳng bằng Cookie · Đã thu ${finalCookies.length} cookie Muse`;

    await db.run(
      `UPDATE muse_accounts SET cookie_count = ?, cookies_json = ?, status = 'logged_in', status_note = ?, last_login_at = ? WHERE id = ?`,
      [finalCookies.length, JSON.stringify(finalCookies), note, Date.now(), dbAccId]
    );
    await updateSingleRowInTable(db, row.rowId, {
      status: 'success',
      statusNote: note,
      harvestedCookieCount: finalCookies.length,
      cookieRaw: JSON.stringify(finalCookies),
      hasCookie: true,
    });
    pushAutoLog(`✅ [${row.name}] ${note}`);
    return { ok: true, method: 'cookie' };
  }

  // ==========================================================================
  // PATH B: NO COOKIE -> TYPE EMAIL -> READ 6-DIGIT OTP FROM INBOX -> HARVEST COOKIE
  // ==========================================================================
  if (!row.email || !row.email.includes('@')) {
    await restoreProfilePowerOnFail();
    return { ok: false, haltBatch: false, error: 'Thiếu cả Cookie lẫn địa chỉ Mail đăng nhập hợp lệ.' };
  }

  const loginStartTs = Date.now();
  await chromeManager.startInstance(chrId, { headless: !useVisibleWindow, openUrl: museUrl });
  await sleep(2600);

  if (useVisibleWindow && row.mailLink && /^https?:\/\//i.test(row.mailLink)) {
    await chromeManager.openCompanionTab(chrId, row.mailLink).catch(() => {});
    await chromeManager.bringMuseTabToFront(chrId, museUrl).catch(() => {});
  }

  // Check initial verification gate before typing email
  let gate = await handleVerificationGateIfPresent({
    db,
    chromeManager,
    chrId,
    museUrl,
    mailLink: row.mailLink,
    row,
    solveVerification: config.solveVerification,
    waitMinutes: config.waitMinutes,
    waitsUsedRef,
  });
  if (!gate.verifiedClear) {
    await restoreProfilePowerOnFail();
    return { ok: false, haltBatch: gate.haltBatch, error: gate.reason };
  }

  // Type email and submit
  await chromeManager.bringMuseTabToFront(chrId, museUrl).catch(() => {});
  const emailTyped = await chromeManager.typeEmailOnMuseLogin(chrId, row.email, museUrl);
  if (!emailTyped.ok) {
    if (emailTyped.alreadyLoggedIn) {
      const harvested = await chromeManager.harvestBrowserCookies(chrId, museUrl);
      const note = `✓ Hồ sơ đã đăng nhập sẵn · Thu được ${harvested.length} cookie Muse`;
      await db.run(
        `UPDATE muse_accounts SET cookie_count = ?, cookies_json = ?, status = 'logged_in', status_note = ?, last_login_at = ? WHERE id = ?`,
        [harvested.length, JSON.stringify(harvested), note, Date.now(), dbAccId]
      );
      await updateSingleRowInTable(db, row.rowId, {
        status: 'success',
        statusNote: note,
        harvestedCookieCount: harvested.length,
        cookieRaw: JSON.stringify(harvested),
        hasCookie: harvested.length > 0,
      });
      pushAutoLog(`✅ [${row.name}] ${note}`);
      return { ok: true, method: 'otp' };
    }
    await restoreProfilePowerOnFail();
    return {
      ok: false,
      haltBatch: false,
      error: emailTyped.error || `Không tìm thấy ô nhập Email trên trang ${museUrl} (hồ sơ vẫn được giữ lại để đăng nhập tay).`,
    };
  }

  pushAutoLog(`📨 [${row.name}] Đã gõ mail ${row.email} → đang chờ đọc mã OTP 6 chữ số từ hộp thư...`);
  await updateSingleRowInTable(db, row.rowId, {
    status: 'running',
    statusNote: `📨 Đã gõ ${row.email} → đang quét hộp thư lấy mã 6 số...`,
  });

  await sleep(2500);

  // Meta can show a verification gate right after submitting email!
  gate = await handleVerificationGateIfPresent({
    db,
    chromeManager,
    chrId,
    museUrl,
    mailLink: row.mailLink,
    row,
    solveVerification: config.solveVerification,
    waitMinutes: config.waitMinutes,
    waitsUsedRef,
  });
  if (!gate.verifiedClear) {
    await restoreProfilePowerOnFail();
    return { ok: false, haltBatch: gate.haltBatch, error: gate.reason };
  }

  // Poll inbox up to 70s for 6-digit code
  let otpResult = null;
  for (let attempt = 0; attempt < 18 && !autoLoginRun.stopRequested; attempt++) {
    otpResult = await fetchSixDigitOtpFromInbox({
      email: row.email,
      mailLink: row.mailLink,
      sinceTs: loginStartTs,
    });
    if (otpResult && otpResult.code) break;

    // Also check if user manually typed OTP in visible window and already landed inside!
    if (useVisibleWindow) {
      const st = await chromeManager.inspectMuseLoginPage(chrId, museUrl).catch(() => null);
      if (st?.isLoggedIn) break;
    }
    await sleep(3800);
  }

  if (otpResult && otpResult.code) {
    pushAutoLog(`🔑 [${row.name}] Đọc được mã 6 số [${otpResult.code}] từ ${otpResult.provider} → tự kéo tab Muse lên và gõ mã...`);
    await updateSingleRowInTable(db, row.rowId, {
      status: 'running',
      statusNote: `🔑 Đã lấy mã ${otpResult.code} (${otpResult.provider}) → đang xác nhận...`,
    });

    await chromeManager.bringMuseTabToFront(chrId, museUrl).catch(() => {});
    await chromeManager.typeOtpOnMuseLogin(chrId, otpResult.code, museUrl);
    await sleep(3500);

    // Check if Meta inserted one more post-OTP verification screen
    gate = await handleVerificationGateIfPresent({
      db,
      chromeManager,
      chrId,
      museUrl,
      mailLink: row.mailLink,
      row,
      solveVerification: config.solveVerification,
      waitMinutes: config.waitMinutes,
      waitsUsedRef,
    });
    if (!gate.verifiedClear) {
      await restoreProfilePowerOnFail();
      return { ok: false, haltBatch: gate.haltBatch, error: gate.reason };
    }
  } else {
    const postCheck = await chromeManager.inspectMuseLoginPage(chrId, museUrl).catch(() => null);
    if (!postCheck?.isLoggedIn) {
      await restoreProfilePowerOnFail();
      return {
        ok: false,
        haltBatch: false,
        error: `Không nhận được mã 6 chữ số sau 70 giây từ hộp thư (${row.mailLink || row.email}). Hồ sơ vẫn được giữ lại để đăng nhập tay.`,
      };
    }
  }

  // Harvest Muse cookies regardless of how login finished
  const harvested = await chromeManager.harvestBrowserCookies(chrId, museUrl);
  const note = `✓ Đăng nhập Mail OTP thành công · Đã thu ${harvested.length} cookie Muse`;
  await db.run(
    `UPDATE muse_accounts SET cookie_count = ?, cookies_json = ?, status = 'logged_in', status_note = ?, last_login_at = ? WHERE id = ?`,
    [harvested.length, JSON.stringify(harvested), note, Date.now(), dbAccId]
  );
  await updateSingleRowInTable(db, row.rowId, {
    status: 'success',
    statusNote: note,
    harvestedCookieCount: harvested.length,
    cookieRaw: JSON.stringify(harvested),
    hasCookie: harvested.length > 0,
  });
  pushAutoLog(`✅ [${row.name}] ${note}`);
  return { ok: true, method: 'otp' };
}

/**
 * Start batch auto-login for selected rows!
 */
export async function startMuseAutoLoginBatch({ db, chromeManager }, opts = {}) {
  if (autoLoginRun.status === 'running' || autoLoginRun.status === 'paused_verify') {
    throw new Error('Đang có một lượt Tự đăng nhập Muse đang chạy. Hãy đợi xong hoặc bấm Dừng lượt.');
  }

  const allRows = await getMuseAutoLoginRows(db);
  const selectedIds = Array.isArray(opts.rowIds) && opts.rowIds.length ? new Set(opts.rowIds) : null;
  const targets = allRows.filter((r) => (selectedIds ? selectedIds.has(r.rowId) : r.selected !== false));

  if (!targets.length) {
    throw new Error('Chưa có dòng tài khoản nào được chọn trong bảng. Hãy Nhập từ Excel hoặc tích chọn nick cần chạy.');
  }

  const concurrency = Math.max(1, Math.min(5, Number(opts.concurrency) || 1));
  const delaySec = Math.max(0, Number(opts.delaySec ?? 25));
  const solveVerification = Boolean(opts.solveVerification);
  const waitMinutes = Math.max(1, Math.min(60, Number(opts.waitMinutes) || 15));
  const museUrl = String(opts.museUrl || DEFAULT_MUSE_LOGIN_URL).trim() || DEFAULT_MUSE_LOGIN_URL;

  autoLoginRun = {
    status: 'running',
    total: targets.length,
    done: 0,
    cookieDirectOk: 0,
    otpMailOk: 0,
    failedCount: 0,
    currentNick: targets[0]?.name || '',
    summaryText: '',
    stopRequested: false,
    startedAt: Date.now(),
    finishedAt: 0,
    logs: [],
  };

  pushAutoLog(
    `🚀 Bắt đầu Tự đăng nhập Muse cho ${targets.length} nick (${concurrency} luồng · nghỉ ${delaySec}s giữa các nick · URL: ${museUrl})...`
  );

  // Run worker queue asynchronously
  (async () => {
    let cursor = 0;
    let haltAll = false;
    let haltReason = '';

    async function workerLoop(workerIdx) {
      while (!autoLoginRun.stopRequested && !haltAll) {
        const myIndex = cursor++;
        if (myIndex >= targets.length) break;

        // Inter-account rest delay (skip before the first batch item per worker)
        if (myIndex >= concurrency && delaySec > 0) {
          pushAutoLog(`⏳ Nghỉ ${delaySec} giây trước khi chạy nick tiếp theo [${targets[myIndex].name}] để tránh Meta chặn IP...`);
          for (let s = 0; s < delaySec * 2 && !autoLoginRun.stopRequested && !haltAll; s++) {
            await sleep(500);
          }
          if (autoLoginRun.stopRequested || haltAll) break;
        }

        const row = targets[myIndex];
        autoLoginRun.currentNick = row.name;

        try {
          const res = await processOneAutoLoginRow({
            db,
            chromeManager,
            row,
            config: { solveVerification, waitMinutes, museUrl },
          });

          autoLoginRun.done++;
          if (res.ok) {
            if (res.method === 'cookie') autoLoginRun.cookieDirectOk++;
            else autoLoginRun.otpMailOk++;
          } else {
            autoLoginRun.failedCount++;
            await updateSingleRowInTable(db, row.rowId, {
              status: 'failed',
              statusNote: `✕ ${res.error}`,
            });
            pushAutoLog(`❌ [${row.name}] ${res.error}`, 'error');
            if (res.haltBatch) {
              haltAll = true;
              haltReason = res.error;
              break;
            }
          }
        } catch (err) {
          autoLoginRun.done++;
          autoLoginRun.failedCount++;
          const msg = err?.message || String(err);
          await updateSingleRowInTable(db, row.rowId, {
            status: 'failed',
            statusNote: `✕ Lỗi: ${msg}`,
          });
          pushAutoLog(`❌ [${row.name}] Lỗi: ${msg}`, 'error');
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, (_, i) => workerLoop(i)));

    autoLoginRun.finishedAt = Date.now();
    const okTotal = autoLoginRun.cookieDirectOk + autoLoginRun.otpMailOk;
    autoLoginRun.status = autoLoginRun.stopRequested || haltAll ? 'stopped' : 'completed';
    autoLoginRun.summaryText =
      `Tổng kết cuối lượt: Thành công ${okTotal}/${autoLoginRun.total} hồ sơ ` +
      `(Vào thẳng bằng Cookie: ${autoLoginRun.cookieDirectOk} · Đăng nhập Mail OTP: ${autoLoginRun.otpMailOk} · Không vào được / Chờ tay: ${autoLoginRun.failedCount}).` +
      (haltReason ? ` [Lý do dừng sớm: ${haltReason}]` : ' Tất cả hồ sơ đã được thu & lưu Cookie Muse.');

    pushAutoLog(`🏁 ${autoLoginRun.summaryText}`);
  })();

  return getMuseAutoLoginState();
}
