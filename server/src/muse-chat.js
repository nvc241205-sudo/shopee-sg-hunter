import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { startCommissionWorkflow, getCommissionRunState } from './commission-engine.js';

let museAutoStartPromise = null;

function isLocalMuseUrl(base) {
  try {
    const u = new URL(base);
    return ['127.0.0.1', 'localhost', '::1'].includes(u.hostname.toLowerCase());
  } catch (_) {
    return true;
  }
}

function findMuse2ApiInstall() {
  const home = os.homedir();
  const candidates = [
    process.env.MUSE2API_DIR,
    path.join(home, 'Downloads', 'Muse2API-1.6.8-da-co-key', 'muse2api-1.6.8'),
    'C:\\Users\\PC\\Downloads\\Muse2API-1.6.8-da-co-key\\muse2api-1.6.8',
    path.join(home, 'Downloads', 'muse2api-main', 'muse2api-main'),
    'd:\\muse2api',
    'd:\\Muse2API',
  ].filter(Boolean);

  for (const dir of candidates) {
    try {
      const py = path.join(dir, '.venv', 'Scripts', 'python.exe');
      const script = path.join(dir, 'windows_standalone.py');
      if (fs.existsSync(py) && fs.existsSync(script)) {
        return { dir, py, script };
      }
    } catch (_) {}
  }
  return null;
}

async function isMuse2ApiReachable(base, timeoutMs = 1800) {
  for (const ep of ['/healthz', '/v1/models']) {
    try {
      const r = await fetch(`${base}${ep}`, { signal: AbortSignal.timeout(timeoutMs) });
      if (r.status > 0 && r.status < 500) return true;
    } catch (_) {}
  }
  return false;
}

/**
 * Automatically launch Muse2API silently in the background if baseUrl is local and not responding yet.
 */
export async function ensureMuse2ApiRunning(rawBaseUrl = 'http://127.0.0.1:8787') {
  const base = normalizeMuseApiBase(rawBaseUrl);
  if (!isLocalMuseUrl(base)) return { ok: true, remote: true };
  // Built-in Muse AI server runs natively on our own port (8787) — always live!
  try {
    const u = new URL(base);
    if (String(u.port || '80') === String(process.env.PORT || '8787')) {
      return { ok: true, builtin: true };
    }
  } catch (_) {}
  if (await isMuse2ApiReachable(base, 1500)) return { ok: true, alreadyRunning: true };

  if (museAutoStartPromise) return museAutoStartPromise;

  museAutoStartPromise = (async () => {
    try {
      const inst = findMuse2ApiInstall();
      if (!inst) {
        return { ok: false, error: 'Không tìm thấy thư mục cài đặt Muse2API (.venv + windows_standalone.py).' };
      }
      const child = spawn(inst.py, [inst.script, 'run'], {
        cwd: inst.dir,
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
        env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      });
      child.unref();

      const deadline = Date.now() + 18000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 550));
        if (await isMuse2ApiReachable(base, 1500)) {
          return { ok: true, autoStarted: true, dir: inst.dir };
        }
      }
      return { ok: false, error: `Đã khởi chạy Muse2API tại ${inst.dir} nhưng cổng ${base} chưa kịp phản hồi sau 18s.` };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    } finally {
      museAutoStartPromise = null;
    }
  })();

  return museAutoStartPromise;
}

const CHAT_SETTINGS_KEY = 'muse_chat_history_v2';
const MUSE_API_CONFIG_KEY = 'muse_api_config_v1';
const MAX_CHAT_MESSAGES = 80;

function normalizeMuseApiBase(rawUrl) {
  let u = String(rawUrl || '').trim();
  if (!u) u = 'http://127.0.0.1:18610';
  if (!/^https?:\/\//i.test(u)) u = 'http://' + u;
  u = u.replace(/\/+$/, '');
  u = u.replace(/\/v1\/chat\/completions$/i, '');
  u = u.replace(/\/v1$/i, '');
  return u;
}

export async function getMuseApiConfig(db) {
  const defaults = {
    base_url: `http://127.0.0.1:${process.env.PORT || 8787}`,
    api_key: '',
    model: 'muse-spark',
    timeout_sec: 120,
    last_status: '',
    last_tested_at: 0,
  };
  const row = await db.get(`SELECT value_json FROM app_settings WHERE key = ?`, [MUSE_API_CONFIG_KEY]);
  if (!row || !row.value_json) return defaults;
  try {
    const parsed = JSON.parse(row.value_json);
    return {
      ...defaults,
      ...parsed,
      base_url: normalizeMuseApiBase(parsed.base_url || defaults.base_url),
      model: String(parsed.model || defaults.model).trim() || 'muse-spark',
      timeout_sec: Math.max(15, Math.min(600, Number(parsed.timeout_sec) || 120)),
    };
  } catch (_) {
    return defaults;
  }
}

export async function saveMuseApiConfig(db, patch = {}) {
  const cur = await getMuseApiConfig(db);
  const next = {
    base_url: normalizeMuseApiBase(patch.base_url !== undefined ? patch.base_url : cur.base_url),
    api_key: patch.api_key !== undefined ? String(patch.api_key).trim() : cur.api_key,
    model: String(patch.model !== undefined ? patch.model : cur.model).trim() || 'muse-spark',
    timeout_sec: Math.max(15, Math.min(600, Number(patch.timeout_sec !== undefined ? patch.timeout_sec : cur.timeout_sec) || 120)),
    last_status: patch.last_status !== undefined ? String(patch.last_status) : cur.last_status,
    last_tested_at: patch.last_tested_at !== undefined ? Number(patch.last_tested_at) : cur.last_tested_at,
  };
  await db.run(
    `INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    [MUSE_API_CONFIG_KEY, JSON.stringify(next), Date.now()]
  );
  return next;
}

export async function testMuseApiConnection(cfg) {
  const base = normalizeMuseApiBase(cfg.base_url);
  const apiKey = String(cfg.api_key || '').trim();
  const headers = { Accept: 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  // Auto-start Muse2API silently in background if local service is not running yet
  const autoRes = await ensureMuse2ApiRunning(base).catch(() => ({ ok: false }));

  let health = null;
  try {
    const hResp = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(6000) });
    if (hResp.ok) health = await hResp.json().catch(() => ({ ok: true }));
  } catch (_) {}

  let models = [];
  try {
    const mResp = await fetch(`${base}/v1/models`, {
      headers,
      signal: AbortSignal.timeout(8000),
    });
    if (mResp.status === 401 || mResp.status === 403) {
      return {
        ok: false,
        base_url: base,
        error: `Sai hoặc thiếu API Key (HTTP ${mResp.status}). Kiểm tra lại MUSE2API_KEY (m2a_...) trong Muse2API.`,
      };
    }
    if (!mResp.ok) {
      const txt = await mResp.text().catch(() => '');
      return {
        ok: false,
        base_url: base,
        error: `Muse API trả về HTTP ${mResp.status}: ${txt.slice(0, 180)}`,
      };
    }
    const mJson = await mResp.json().catch(() => ({}));
    if (Array.isArray(mJson.data)) {
      models = mJson.data.map((m) => String(m.id || m.name || '')).filter(Boolean);
    }
  } catch (err) {
    return {
      ok: false,
      base_url: base,
      error: `Không kết nối được tới ${base} (${err.message || err}). Hãy đảm bảo Muse2API (02_CHAY_MUSE2API.bat hoặc Muse2API_Studio.exe) đang chạy!`,
    };
  }

  let activeAccounts = null;
  try {
    const stResp = await fetch(`${base}/admin/status`, {
      headers,
      signal: AbortSignal.timeout(5000),
    });
    if (stResp.ok) {
      const stJson = await stResp.json().catch(() => null);
      if (stJson && typeof stJson.accounts_active === 'number') activeAccounts = stJson.accounts_active;
      else if (stJson && typeof stJson.accounts === 'number') activeAccounts = stJson.accounts;
    }
  } catch (_) {}

  const modelPicked = models.includes(cfg.model) ? cfg.model : models[0] || cfg.model || 'muse-spark';
  const accNote = activeAccounts !== null ? ` · ${activeAccounts} nick Muse sẵn sàng` : '';
  const autoNote = autoRes?.autoStarted ? ' (vừa tự động bật ngầm)' : '';
  return {
    ok: true,
    base_url: base,
    models: models.length ? models : ['muse-spark'],
    model: modelPicked,
    health,
    active_accounts: activeAccounts,
    auto_started: Boolean(autoRes?.autoStarted),
    message: `Đã kết nối Muse2API${autoNote} (${base}) · Model: ${modelPicked}${accNote}`,
  };
}

const SG_NICHE_PACKS = [
  {
    match: /bếp|gia dụng|nhà cửa|hdb|kệ|hộp|tủ|storage|kitchen|home|organizer/i,
    label: 'Gia dụng & Tổ chức nhà bếp HDB Singapore',
    keywords: [
      'under sink kitchen organizer',
      'foldable storage box stackable',
      'magnetic spice rack fridge',
      'dish drying rack over sink',
      'airtight food storage container',
      'rotating condiment organizer',
      'slim rolling utility cart',
      'air fryer silicone liner',
      'multifunctional electric cooker',
      'stainless steel thermal flask',
      'cordless handheld vacuum',
      'dehumidifier wardrobe',
    ],
  },
  {
    match: /quạt|điện|điện tử|công nghệ|bàn làm việc|văn phòng|desk|fan|tech|gadget|office|appliance/i,
    label: 'Thiết bị điện & Phụ kiện công nghệ Singapore',
    keywords: [
      'bladeless desk fan rechargeable',
      'electric toothbrush sonic',
      'ionic hair dryer high speed',
      'mini air purifier hepa',
      'robot vacuum cleaner mop',
      'mechanical keyboard wireless',
      'ergonomic laptop stand',
      'gan fast charger 65w',
      'portable usb blender',
      'wifi cctv camera',
      'garment steamer handheld',
      'smart wifi plug',
    ],
  },
  {
    match: /mỹ phẩm|làm đẹp|da|mụn|skincare|beauty|serum|kem chống nắng|cosmetic/i,
    label: 'Chăm sóc da & Làm đẹp (Skincare Singapore)',
    keywords: [
      'niacinamide serum dark spot',
      'sunscreen spf50 lightweight',
      'vitamin c brightening serum',
      'hyaluronic acid moisturizer',
      'salicylic acid cleanser acne',
      'retinol night cream',
      'centella soothing ampoule',
      'collagen sheet mask pack',
      'micellar cleansing water',
      'hair growth scalp tonic',
    ],
  },
  {
    match: /mẹ|bé|trẻ em|bỉm|sữa|baby|kids|toy/i,
    label: 'Mẹ & Bé (Baby & Kids Singapore)',
    keywords: [
      'baby stroller lightweight foldable',
      'silicone baby feeding set',
      'baby wipes pure water carton',
      'portable milk warmer wireless',
      'baby play mat foldable xpe',
      'diaper bag backpack waterproof',
      'uv sterilizer baby bottle',
      'baby carrier ergonomic breathable',
      'wooden montessori educational toy',
      'kids thermal water bottle straw',
    ],
  },
  {
    match: /thú cưng|chó|mèo|cún|mèo cưng|cát mèo|thức ăn chó|thức ăn mèo|pet|cat|dog|puppy|kitten|litter|feeder/i,
    label: 'Thú cưng & Phụ kiện Chó Mèo (Pet Supplies Singapore)',
    keywords: [
      'tofu cat litter clumping flushable',
      'automatic pet feeder smart wifi',
      'stainless steel cat water fountain',
      'pet grooming vacuum clipper kit',
      'charcoal dog pee pad super absorbent',
      'freeze dried cat treats salmon chicken',
      'orthopedic dog bed washable cover',
      'cat tree tower scratching post',
      'breathable pet carrier backpack',
      'no pull reflective dog harness',
      'retractable dog leash heavy duty',
      'hypoallergenic pet shampoo oatmeal',
      'pet hair remover roller sofa',
      'interactive automatic cat laser toy',
      'pet dental finger wipes tartar',
      'silicone lick mat for dogs',
      'airtight pet food storage container',
      'foldable lightweight pet stroller',
      'elevated ceramic cat food bowl',
      'cooling gel mat for dogs cats',
      'biodegradable dog poop bags roll',
      'cat cardboard scratcher lounge bed',
      'foldable metal dog training crate',
      'pet ear cleaner drops gentle',
      'catnip wall ball rotatable snack',
    ],
  },
  {
    match: /thể thao|tập gym|yoga|chạy bộ|du lịch|vali|sport|fitness|gym|travel|camping|outdoor/i,
    label: 'Thể thao, Gym & Du lịch (Sports & Travel Singapore)',
    keywords: [
      'non slip tpe yoga mat thick',
      'adjustable dumbbell set home gym',
      'resistance bands set workout',
      'massage gun deep tissue percussion',
      'cabin luggage hardcase spinner',
      'packing cubes travel organizer set',
      'foldable camping chair lightweight',
      'insulated sports water bottle 1l',
      'running waist belt waterproof',
      'portable luggage scale digital',
    ],
  },
  {
    match: /ô tô|xe hơi|xe máy|phụ kiện xe|car|auto|vehicle|dashcam/i,
    label: 'Phụ kiện Ô tô (Car Accessories Singapore)',
    keywords: [
      '4k front rear dash cam wifi',
      'magnetic wireless car phone mount',
      'cordless car vacuum cleaner high power',
      'portable tire inflator air compressor',
      'car sunshade windshield foldable umbrella',
      'car seat gap organizer leather',
      'microfiber car washing towel thick',
      'car air freshener diffuser clip',
    ],
  },
  {
    match: /thời trang|quần áo|túi xách|giày|dép|fashion|bag|shoes|dress|shirt/i,
    label: 'Thời trang & Phụ kiện (Fashion Singapore)',
    keywords: [
      'lightweight nylon crossbody bag',
      'canvas tote bag zipper laptop',
      'cloud slides anti slip EVA slippers',
      'seamless wireless sports bra',
      'oversized cotton basic t shirt',
      'polarized uv400 sunglasses retro',
      'minimalist RFID blocking wallet',
      'foldable UV protection compact umbrella',
    ],
  },
];

function getDefaultWelcomeMessages() {
  return [
    {
      id: 'mmsg_welcome',
      role: 'assistant',
      source: 'Muse API (Muse2API)',
      ts: Date.now(),
      text:
        'Xin chào! Khung chat này kết nối **trực tiếp qua API của Muse (`Muse2API` — `/v1/chat/completions`)**.\n\n' +
        '• **Cấu hình 1 lần**: Nhập **URL Muse2API** (mặc định `http://127.0.0.1:18610`) và **API Key (`m2a_...`)** ở khung **🔌 Cấu Hình Muse API** bên phải rồi bấm **Lưu & Kiểm Tra Kết Nối**.\n' +
        '• **Tìm từ khoá Shopee SG tức thì**: Gõ ngắn gọn bằng tiếng Việt hoặc tiếng Anh (VD: *"20 từ khóa đồ thú cưng"*, *"30 từ khóa gia dụng bếp"*) → Muse API trả về danh sách từ khoá tiếng Anh chuẩn `shopee.sg` để đẩy thẳng sang **Bước 2: Tìm Kiếm & Lọc SP**!',
    },
  ];
}

export async function getMuseChatHistory(db) {
  const row = await db.get(`SELECT value_json FROM app_settings WHERE key = ?`, [CHAT_SETTINGS_KEY]);
  if (!row || !row.value_json) return getDefaultWelcomeMessages();
  try {
    const parsed = JSON.parse(row.value_json);
    if (!Array.isArray(parsed) || !parsed.length) return getDefaultWelcomeMessages();
    return parsed.map((m) => {
      if (m && m.role === 'assistant') {
        const txt = String(m.text || '').trim();
        if (/^(?:you|bạn)\s*:/i.test(txt) || /\?$/.test(txt)) {
          return Object.assign({}, m, { actions: null });
        }
      }
      return m;
    });
  } catch (_) {
    return getDefaultWelcomeMessages();
  }
}

async function saveMuseChatHistory(db, messages) {
  const trimmed = messages.slice(-MAX_CHAT_MESSAGES);
  await db.run(
    `INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    [CHAT_SETTINGS_KEY, JSON.stringify(trimmed), Date.now()]
  );
  return trimmed;
}

export async function clearMuseChatHistory(db) {
  const fresh = getDefaultWelcomeMessages();
  await saveMuseChatHistory(db, fresh);
  return fresh;
}

export function parseKeywordsFromListText(rawText) {
  const kwSet = new Set();
  const plainCandidates = [];
  const ignoreRe =
    /^(chats|today|tomorrow|daily|connected|see all|agentic feature|here are|sure,|certainly|below is|let me know|i hope|these keywords|you|you:|bạn|bạn muốn|strict rules|output only|tìm từ khóa|tìm từ khoá)/i;

  function cleanItem(s) {
    let v = String(s || '')
      .replace(/^\s*(?:\d{1,3}[.):-]|[-•*▪▸])\s+/, '')
      .replace(/\*+/g, '')
      .replace(/`+/g, '')
      .replace(/^["'“”]+|["'“”]+$/g, '')
      .split(/\s*[—–]\s*/)[0]
      .trim();
    if (v.includes(':')) v = v.split(':')[0].trim();
    if (v.length < 2 || v.length > 58) return '';
    if (/[?!.]$/.test(v)) return '';
    if (ignoreRe.test(v)) return '';
    if (/bạn muốn bao nhiêu|danh sách đánh số|hay json/i.test(v)) return '';
    if (v.split(/\s+/).length > 8) return '';
    return v;
  }

  const textStr = String(rawText || '').trim();
  if (!textStr || /^(?:you|bạn)\s*:/i.test(textStr)) return [];

  const lines = textStr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    if (/^(?:you|bạn)\s*:?$/i.test(line)) continue;
    if (/^(?:\d{1,3}[.):-]|[-•*▪▸])\s+/.test(line)) {
      const kw = cleanItem(line);
      if (kw) kwSet.add(kw);
    } else if (line.includes(',') && lines.length <= 3 && !/[?]/.test(line)) {
      for (const part of line.split(',')) {
        const kw = cleanItem(part);
        if (kw) plainCandidates.push(kw);
      }
    } else {
      const kw = cleanItem(line);
      if (kw) plainCandidates.push(kw);
    }
  }

  if (kwSet.size === 0 && plainCandidates.length >= 4) {
    for (const kw of plainCandidates) kwSet.add(kw);
  }
  return [...kwSet].slice(0, 100);
}

/**
 * Normalize short Vietnamese/English niche requests (e.g. "tìm từ khóa thú cưng", "20 từ khóa đồ thú cưng")
 * into a crystal-clear prompt so Muse.ai NEVER asks follow-up clarification questions and ALWAYS outputs
 * a numbered list of English Shopee Singapore (`shopee.sg`) search keywords!
 */
function buildMuseKeywordPrompt(userText) {
  const raw = String(userText || '').trim();
  if (/numbered list/i.test(raw) && /english/i.test(raw)) {
    return raw;
  }

  const numMatch = raw.match(/\b(\d{1,2})\b/);
  const count = numMatch ? Math.max(5, Math.min(80, Number(numMatch[1]))) : 25;

  let niche = raw
    .replace(/\b\d{1,2}\s*(?:từ\s*khóa|từ\s*khoá|keywords?|kw)\b/gi, ' ')
    .replace(/^(?:hãy\s+)?(?:tìm|gợi\s*ý|cho\s*tôi|liệt\s*kê|xin|lấy)\s*(?:giúp\s*)?(?:danh\s*sách\s*)?(?:từ\s*khóa|từ\s*khoá|keywords?)?\s*(?:ngách|về|cho|mảng)?\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!niche || niche.length < 2) niche = raw;

  return (
    `Give me a numbered list of ${count} high-converting English product search keywords on Shopee Singapore (shopee.sg) ` +
    `for this niche/topic: "${niche}". ` +
    `Strict rules: English keywords only, 1 keyword per line formatted as "1. keyword", NO follow-up questions, NO intro, NO explanation.`
  );
}

function buildMatchingNichePackKeywords(userText, desiredCount = 25) {
  const raw = String(userText || '').trim();
  const matched = SG_NICHE_PACKS.find((p) => p.match.test(raw));
  if (!matched) return null;
  return {
    label: matched.label,
    keywords: matched.keywords.slice(0, Math.max(5, desiredCount)),
  };
}

async function ensureChatbotMuseSession({ db, chromeManager, accountId }) {
  const acc = accountId
    ? await db.get(`SELECT * FROM muse_accounts WHERE id = ? AND COALESCE(pool, 'chatbot') = 'chatbot'`, [accountId])
    : await db.get(`SELECT * FROM muse_accounts WHERE COALESCE(pool, 'chatbot') = 'chatbot' ORDER BY last_login_at DESC LIMIT 1`);
  if (!acc) return null;

  const list = await chromeManager.listInstances();
  const running = list.some((c) => c.id === acc.chrome_instance_id && c.is_running);
  if (!running) {
    const cookies = JSON.parse(acc.cookies_json || '[]');
    await chromeManager.injectCookiesAndOpen(acc.chrome_instance_id, cookies, acc.muse_url, {
      headless: true,
      waitAfterNavMs: 2800,
    });
  }
  return acc;
}

/**
 * PULL LIVE CONVERSATION & KEYWORDS DIRECTLY FROM WEB MUSE.AI INTO NATIVE CHAT (NO WAREHOUSE LOOKUP)
 */
export async function syncWebMuseConversationToChat({ db, chromeManager }, accountId = '') {
  const acc = await ensureChatbotMuseSession({ db, chromeManager, accountId });
  if (!acc) {
    throw new Error('Chưa có tài khoản Chat Bot Muse nào trong Kho Chat Bot. Hãy nạp Cookie ở khung bên trái.');
  }

  const domData = await chromeManager.extractMuseDomData(acc.chrome_instance_id, acc.muse_url);
  const kws = Array.isArray(domData.keywords) ? domData.keywords : [];
  const latestBlock =
    Array.isArray(domData.blocks) && domData.blocks.length
      ? domData.blocks.slice(-2).join('\n\n')
      : String(domData.conversationText || '').trim();

  if (!latestBlock && !kws.length) {
    throw new Error(`Chưa đọc được nội dung hội thoại nào trên màn hình ${acc.muse_url}. Hãy mở 1 đoạn chat trên Web Muse trước.`);
  }

  const bodyLines = [`🌐 **Nội dung trực tiếp từ Muse.ai (\`[${acc.name}]\`):**`, ''];
  if (kws.length > 0) {
    bodyLines.push(...kws.map((k, idx) => `${idx + 1}. \`${k}\``));
  } else {
    bodyLines.push(latestBlock.slice(0, 3000));
  }

  const history = await getMuseChatHistory(db);
  const msg = {
    id: 'mmsg_' + crypto.randomUUID().slice(0, 8),
    role: 'assistant',
    source: `Muse.ai [${acc.name}]`,
    ts: Date.now(),
    text: bodyLines.join('\n'),
    actions: kws.length
      ? {
          keywords: kws,
          nicheTitle: `Cào ${kws.length} từ khoá từ Muse.ai`,
        }
      : null,
  };
  history.push(msg);
  const saved = await saveMuseChatHistory(db, history);
  return { ok: true, extractedKeywords: kws, reply: msg, messages: saved };
}

/**
 * Send prompt directly to Web Muse.ai via CDP, wait until streaming stabilizes, and return pure Muse.ai response!
 */
async function chatViaWebMuseCdp({ db, chromeManager, accountId, userText }) {
  const acc = await ensureChatbotMuseSession({ db, chromeManager, accountId });
  const numMatch = String(userText || '').match(/\b(\d{1,2})\b/);
  const desiredCount = numMatch ? Math.max(5, Math.min(80, Number(numMatch[1]))) : 25;

  if (!acc) {
    const fallback = buildMatchingNichePackKeywords(userText, desiredCount);
    if (fallback) {
      return {
        ok: true,
        accountName: 'Gợi ý nhanh SG',
        replyText:
          `✨ **Bộ ${fallback.keywords.length} từ khoá tiếng Anh chuẩn \`shopee.sg\` — ${fallback.label}:**\n\n` +
          fallback.keywords.map((k, i) => `${i + 1}. \`${k}\``).join('\n'),
        actions: {
          keywords: fallback.keywords,
          nicheTitle: `Cào ${fallback.keywords.length} từ khoá ${fallback.label}`,
        },
      };
    }
    return {
      ok: false,
      replyText:
        '⚠️ Chưa có tài khoản Cookie Muse nào trong Kho Chat Bot. Hãy dán Cookie ở khung bên phải rồi bấm **Đăng Nhập Ngầm**.',
    };
  }

  const beforeDom = await chromeManager
    .extractMuseDomData(acc.chrome_instance_id, acc.muse_url)
    .catch(() => ({ blocks: [], assistantBlocks: [] }));
  const prevAssistantSet = new Set((beforeDom.assistantBlocks || beforeDom.blocks || []).map((b) => String(b).trim()));

  const outboundPrompt = buildMuseKeywordPrompt(userText);
  const sent = await chromeManager.sendPromptToMuseTab(acc.chrome_instance_id, outboundPrompt, acc.muse_url);
  if (!sent || !sent.ok) {
    const fallback = buildMatchingNichePackKeywords(userText, desiredCount);
    if (fallback) {
      return {
        ok: true,
        accountName: `${acc.name} · Dự phòng SG`,
        replyText:
          `⚠️ Phiên Web \`muse.ai\` chưa mở ô chat (có thể hết hạn Cookie), hệ thống đã tạo ngay **${fallback.keywords.length} từ khoá tiếng Anh chuẩn \`shopee.sg\` (${fallback.label})**:\n\n` +
          fallback.keywords.map((k, i) => `${i + 1}. \`${k}\``).join('\n'),
        actions: {
          keywords: fallback.keywords,
          nicheTitle: `Cào ${fallback.keywords.length} từ khoá ${fallback.label}`,
        },
      };
    }
    return {
      ok: false,
      accountName: acc.name,
      replyText: `⚠️ Không tìm thấy ô chat trên phiên **[${acc.name}]** (\`${sent?.url || acc.muse_url}\`). Hãy bấm qua tab **🖥️ Màn Hình Web Muse** để kiểm tra Cookie.`,
    };
  }

  // Poll until Muse.ai emits a NEW assistant block (ignoring "You: ..." user bubbles & thinking spinners)
  // and wait until its length stabilizes across 2 consecutive checks so full 20-50 keyword lists aren't cut off!
  let latestReply = '';
  let lastLen = 0;
  let stableTicks = 0;
  const normUser = userText.trim().toLowerCase();
  const normOutbound = outboundPrompt.trim().toLowerCase();

  function isInvalidCandidate(text) {
    const t = String(text || '').trim();
    if (!t || t.length < 10) return true;
    const low = t.toLowerCase();
    if (/^(?:you|bạn)\s*:/i.test(t) || /^you\r?\n/i.test(t)) return true;
    if (low === normUser || low === normOutbound) return true;
    if (low.includes('strict rules: english keywords only')) return true;
    if (/^(?:thinking|generating|searching|working|typing|loading)\.{0,3}$/i.test(t)) return true;
    return false;
  }

  for (let i = 0; i < 22; i++) {
    await new Promise((r) => setTimeout(r, 1400));
    const afterDom = await chromeManager.extractMuseDomData(acc.chrome_instance_id, acc.muse_url).catch(() => null);
    const pool = afterDom?.assistantBlocks?.length ? afterDom.assistantBlocks : afterDom?.blocks || [];
    if (!pool.length) continue;

    // Pick the latest valid assistant block that was NOT present before sending our prompt
    let candidate = '';
    for (let j = pool.length - 1; j >= 0; j--) {
      const b = String(pool[j] || '').trim();
      if (prevAssistantSet.has(b)) break;
      if (!isInvalidCandidate(b)) {
        candidate = b;
        break;
      }
    }

    if (candidate) {
      latestReply = candidate;
      if (candidate.length === lastLen && candidate.length > 25) {
        stableTicks++;
        if (stableTicks >= 2) break;
      } else {
        lastLen = candidate.length;
        stableTicks = 0;
      }
    }
  }

  // Parse keywords ONLY from latestReply (never fall back to stale page-wide DOM keywords from old turns!)
  let extractedKws = parseKeywordsFromListText(latestReply);

  // If Muse.ai timed out or asked a question with 0 keywords, supplement with matching SG niche pack if available
  if (!extractedKws.length) {
    const fallback = buildMatchingNichePackKeywords(userText, desiredCount);
    if (fallback) {
      return {
        ok: true,
        accountName: acc.name,
        replyText:
          (latestReply ? `${latestReply.slice(0, 600)}\n\n---\n` : '') +
          `✨ **Đã tạo ngay ${fallback.keywords.length} từ khoá tiếng Anh chuẩn \`shopee.sg\` (${fallback.label}):**\n\n` +
          fallback.keywords.map((k, i) => `${i + 1}. \`${k}\``).join('\n'),
        actions: {
          keywords: fallback.keywords,
          nicheTitle: `Cào ${fallback.keywords.length} từ khoá ${fallback.label}`,
        },
      };
    }
  }

  return {
    ok: true,
    accountName: acc.name,
    replyText: latestReply
      ? latestReply.slice(0, 3800)
      : `⏳ **Muse.ai [${acc.name}]** đang phản hồi chậm. Bạn có thể bấm **🔄 Hút từ khoá từ Muse.ai** sau vài giây hoặc kiểm tra ở tab **🖥️ Màn Hình Web Muse**.`,
    actions: extractedKws.length
      ? {
          keywords: extractedKws,
          nicheTitle: `Cào ${extractedKws.length} từ khoá từ Muse.ai`,
        }
      : null,
  };
}

/**
 * Fallback Local Keyword Helper (ONLY brainstorms keywords or triggers fresh crawl — ZERO warehouse data lookup!)
 */
async function runLocalKeywordHelper({ db, userText }) {
  const text = String(userText || '').trim();

  // Check if user commands a fresh keyword crawl ("cào từ khoá: a, b, c")
  const colonMatch = text.match(/(?:cào|quét|crawl)[^:\n]*:\s*(.+)$/is);
  const crawlKws = colonMatch
    ? colonMatch[1]
        .split(/[,;\n]+/)
        .map((s) => s.replace(/^\d+[.)]\s*/, '').replace(/^["'“”]+|["'“”]+$/g, '').trim())
        .filter((s) => s.length >= 2)
    : [];

  if (crawlKws.length > 0) {
    const curState = getCommissionRunState();
    if (curState && curState.status === 'running') {
      return {
        text: `⏳ Hệ thống đang chạy một phiên cào (**${curState.doneTargets}/${curState.totalTargets} từ khoá**). Bạn có thể nạp sẵn bộ từ khoá này vào ô chờ:`,
        actions: { keywords: crawlKws, startedCrawl: true },
      };
    }
    const st = await startCommissionWorkflow(
      { db },
      {
        mode: 'discover_offers',
        engine: 'auto',
        keywords_text: crawlKws.join('\n'),
        sort_by: 'relevancy',
        limit_per_keyword: 150,
        check_commission: true,
      }
    );
    return {
      text: `🚀 **Đã bắt đầu cào mới ${crawlKws.length} từ khoá trên \`shopee.sg\`:**\n${crawlKws.map((k) => `\`${k}\``).join(', ')}`,
      actions: { startedCrawl: true, runId: st.runId, keywords: crawlKws },
    };
  }

  const pack = SG_NICHE_PACKS.find((p) => p.match.test(text)) || SG_NICHE_PACKS[0];
  return {
    text:
      `✨ **Gợi ý từ khoá tìm kiếm mới trên Shopee Singapore — ${pack.label}:**\n\n` +
      pack.keywords.map((k, i) => `${i + 1}. \`${k}\``).join('\n'),
    actions: {
      keywords: pack.keywords,
      nicheTitle: `Cào ${pack.keywords.length} từ khoá ${pack.label}`,
    },
  };
}

/**
 * Call Muse2API OpenAI-compatible endpoint (`POST /v1/chat/completions`) directly!
 */
async function chatViaMuseApi({ db, userText }) {
  const cfg = await getMuseApiConfig(db);
  const base = normalizeMuseApiBase(cfg.base_url);
  const endpoint = `${base}/v1/chat/completions`;
  const model = cfg.model || 'muse-spark';
  const outboundPrompt = buildMuseKeywordPrompt(userText);

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (cfg.api_key) {
    headers.Authorization = `Bearer ${cfg.api_key}`;
  }

  let resp;
  try {
    resp = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        stream: false,
        messages: [
          {
            role: 'system',
            content:
              'You are a Shopee Singapore (shopee.sg) product keyword researcher. ' +
              'Output ONLY a clean numbered list (1. keyword) of high-converting English product search keywords for Shopee Singapore. ' +
              '1 English keyword per line, NO follow-up questions, NO intro, NO explanations.',
          },
          {
            role: 'user',
            content: outboundPrompt,
          },
        ],
      }),
      signal: AbortSignal.timeout((cfg.timeout_sec || 120) * 1000),
    });
  } catch (err) {
    return {
      ok: false,
      model,
      replyText:
        `⚠️ Không kết nối được tới **Muse API** (\`${endpoint}\`): ${err.message || err}.\n\n` +
        '• Hãy chắc chắn bạn đã bật **Muse2API** (`02_CHAY_MUSE2API.bat` hoặc `Muse2API_Studio.exe` ở cổng `18610`), sau đó kiểm tra lại URL & API Key (`m2a_...`) ở khung **🔌 Cấu Hình Muse API** bên phải.',
      actions: null,
    };
  }

  const rawText = await resp.text().catch(() => '');
  let data = null;
  try {
    data = JSON.parse(rawText);
  } catch (_) {}

  if (!resp.ok) {
    const detail = data?.detail || data?.error?.message || data?.error || rawText.slice(0, 260) || `HTTP ${resp.status}`;
    return {
      ok: false,
      model,
      replyText:
        `⚠️ **Muse API trả lỗi (HTTP ${resp.status})**: ${detail}\n\n` +
        (resp.status === 401 || resp.status === 403
          ? '• Kiểm tra lại **API Key (`MUSE2API_KEY`)** ở khung cấu hình bên phải.'
          : '• Kiểm tra xem trong giao diện quản trị Muse2API đã nạp Cookie tài khoản Muse hợp lệ chưa.'),
      actions: null,
    };
  }

  const content = String(
    data?.choices?.[0]?.message?.content ??
      data?.choices?.[0]?.text ??
      data?.output_text ??
      ''
  ).trim();

  if (!content) {
    return {
      ok: false,
      model,
      replyText: '⚠️ Muse API trả về nội dung rỗng. Hãy thử gửi lại hoặc kiểm tra trạng thái tài khoản trong Muse2API.',
      actions: null,
    };
  }

  const extractedKws = parseKeywordsFromListText(content);
  return {
    ok: true,
    model: data?.model || model,
    replyText: content.slice(0, 4500),
    actions: extractedKws.length
      ? {
          keywords: extractedKws,
          nicheTitle: `Cào ${extractedKws.length} từ khoá từ Muse API`,
        }
      : null,
  };
}

export async function handleMuseChatMessage({ db, chromeManager }, body = {}) {
  const userText = String(body.message || '').trim();
  if (!userText) throw new Error('Tin nhắn đang trống');
  const mode = body.mode === 'local' ? 'local' : body.mode === 'web_cdp' ? 'web_cdp' : 'muse_api';
  const accountId = String(body.account_id || '').trim();

  const history = await getMuseChatHistory(db);
  const userMsg = {
    id: 'mmsg_' + crypto.randomUUID().slice(0, 8),
    role: 'user',
    ts: Date.now(),
    text: userText,
  };
  history.push(userMsg);

  let assistantMsg;
  if (mode === 'muse_api') {
    const apiRes = await chatViaMuseApi({ db, userText });
    assistantMsg = {
      id: 'mmsg_' + crypto.randomUUID().slice(0, 8),
      role: 'assistant',
      source: `Muse API [${apiRes.model || 'muse-spark'}]`,
      ts: Date.now(),
      text: apiRes.replyText,
      actions: apiRes.actions || null,
    };
  } else if (mode === 'web_cdp') {
    const webRes = await chatViaWebMuseCdp({
      db,
      chromeManager,
      accountId,
      userText,
    });
    assistantMsg = {
      id: 'mmsg_' + crypto.randomUUID().slice(0, 8),
      role: 'assistant',
      source: webRes.accountName ? `Muse.ai [${webRes.accountName}]` : 'Muse.ai',
      ts: Date.now(),
      text: webRes.replyText,
      actions: webRes.actions || null,
    };
  } else {
    const localRes = await runLocalKeywordHelper({ db, userText });
    assistantMsg = {
      id: 'mmsg_' + crypto.randomUUID().slice(0, 8),
      role: 'assistant',
      source: 'Gợi ý Từ Khoá Nhanh',
      ts: Date.now(),
      text: localRes.text,
      actions: localRes.actions || null,
    };
  }

  history.push(assistantMsg);
  const saved = await saveMuseChatHistory(db, history);
  return {
    ok: true,
    reply: assistantMsg,
    messages: saved,
  };
}

function buildFallbackHook(prod, lang = 'vi') {
  const title = String(prod.name || '').replace(/\[[^\]]*\]|【[^】]*】/g, '').trim();
  const shortName = title.split(/[|,\-/]/)[0].trim().slice(0, 62) || title.slice(0, 62);
  const priceStr = Number(prod.price) > 0 ? `S$${Number(prod.price).toFixed(2)}` : '';
  const soldStr = Number(prod.sold_30d) > 0 ? `${Number(prod.sold_30d)} sold/mo` : '';
  if (lang === 'en') {
    return `${shortName}${priceStr ? ` — only ${priceStr}` : ''}${soldStr ? ` (${soldStr})` : ''}! Viral Shopee SG must-have.`;
  }
  return `Deal hời SG: ${shortName}${priceStr ? ` chỉ ${priceStr}` : ''}${Number(prod.sold_30d) > 0 ? ` (bán ${prod.sold_30d}/tháng)` : ''} — đáng mua ngay!`;
}

/**
 * Batch-generate concise affiliate sales hooks / selling points via Muse2API (`/v1/chat/completions`)
 * with clean numbered parsing and smart local fallback if Muse2API is temporarily unavailable.
 */
export async function generateProductHooksViaMuseApi(db, products = [], { lang = 'vi' } = {}) {
  const list = Array.isArray(products) ? products.filter((p) => p && p.item_id) : [];
  if (!list.length) return { hooks: new Map(), source: 'empty', model: '' };

  const cfg = await getMuseApiConfig(db);
  const base = normalizeMuseApiBase(cfg.base_url);
  const model = cfg.model || 'muse-spark';
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (cfg.api_key) headers.Authorization = `Bearer ${cfg.api_key}`;

  const hooks = new Map();
  let usedMuseApi = false;
  let lastError = '';

  const langInst =
    lang === 'en'
      ? 'Write each hook in crisp, catchy Singapore English (max 18 words, high CTR for TikTok/Shopee Video/Reels).'
      : 'Viết mỗi hook bằng tiếng Việt tự nhiên, ngắn gọn, bắt tai (tối đa 22 từ, đánh trúng lợi ích sản phẩm để làm caption/video affiliate Shopee SG).';

  const BATCH_SIZE = 10;
  for (let i = 0; i < list.length; i += BATCH_SIZE) {
    const batch = list.slice(i, i + BATCH_SIZE);
    const linesText = batch
      .map((p, idx) => {
        const descSnip = String(p.product_description || '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 140);
        return `${idx + 1}. ${String(p.name || '').slice(0, 110)} | Price: S$${Number(p.price || 0).toFixed(2)} | Sold30d: ${Number(p.sold_30d || 0)}${descSnip ? ` | Info: ${descSnip}` : ''}`;
      })
      .join('\n');

    const prompt =
      `You are a top Shopee Singapore affiliate copywriter.\n` +
      `${langInst}\n` +
      `Return ONLY a numbered list matching 1..${batch.length} (one hook per line, format "1. <hook>", NO intro, NO markdown bold, NO hashtags).\n\n` +
      linesText;

    try {
      const resp = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          stream: false,
          messages: [
            { role: 'system', content: 'Return strictly the numbered list of concise hooks, one line per product.' },
            { role: 'user', content: prompt },
          ],
        }),
        signal: AbortSignal.timeout(45000),
      });

      if (!resp.ok) {
        const errTxt = await resp.text().catch(() => '');
        throw new Error(`HTTP ${resp.status}: ${errTxt.slice(0, 120)}`);
      }
      const data = await resp.json();
      const rawReply = String(data?.choices?.[0]?.message?.content || '').trim();
      const parsedMap = new Map();
      for (const line of rawReply.split(/\r?\n/)) {
        const m = line.trim().match(/^(\d{1,2})\s*[.)\-:]\s*(.+)$/);
        if (m) {
          const num = Number(m[1]);
          const txt = m[2].replace(/^["'*]+|["'*]+$/g, '').trim();
          if (num >= 1 && num <= batch.length && txt.length >= 6) {
            parsedMap.set(num - 1, txt.slice(0, 220));
          }
        }
      }
      if (parsedMap.size > 0) {
        usedMuseApi = true;
        batch.forEach((p, idx) => {
          hooks.set(String(p.item_id), parsedMap.get(idx) || buildFallbackHook(p, lang));
        });
      } else {
        batch.forEach((p) => hooks.set(String(p.item_id), buildFallbackHook(p, lang)));
      }
    } catch (err) {
      lastError = String(err.message || err);
      batch.forEach((p) => hooks.set(String(p.item_id), buildFallbackHook(p, lang)));
    }
  }

  return {
    hooks,
    source: usedMuseApi ? 'muse_api' : 'local_fallback',
    model: usedMuseApi ? model : 'local',
    warning: usedMuseApi ? '' : lastError,
  };
}
