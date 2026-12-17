import { IMAGE_API_URL } from './image-checker.js';

export const NETWORK_DROP_RE =
  /fetch failed|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|network|socket|undici|terminated/i;

const DESC_BOILERPLATE_REGEX =
  /\b(shipping\s+policy|delivery\s+takes|return\s*&?\s*refund|refund\s+policy|warranty\s+terms|please\s+note\s+before|read\s+before\s+order|working\s+hours|business\s+hours|customer\s+service|chat\s+with\s+us|follow\s+our\s+(shop|store)|no\s+refund|no\s+exchange|warehouse\s+address|self[\s-]collection|dropship|wholesale\s+welcome|dm\s+us|pm\s+us|whatsapp|telegram)\b/i;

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

export function cleanDescriptionForVideoAI(rawDesc, title = '') {
  const src = String(rawDesc || '').trim();
  if (!src) return String(title || '').trim();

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

export function attachVideoScore(item) {
  if (!item) return item;
  const { video_score, video_tier } = computeVideoWinScore(item);
  return { ...item, video_score, video_tier };
}

export function formatDurationVi(ms) {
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

export function formatStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function slugifyNiche(raw) {
  return (
    String(raw || 'niche')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 36) || 'niche'
  );
}

export function formatImagesCell(images, mode = 'first') {
  const arr = (Array.isArray(images) ? images : []).map((u) => String(u || '').trim()).filter(Boolean);
  if (!arr.length) return '';
  if (mode === 'comma') return arr.join(', ');
  if (mode === 'newline') return arr.join('\n');
  return arr[0];
}

export function formatEnrichedOutputItem(r) {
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

export function parseRawAssetResult(first) {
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

export async function sleepInterruptible(ms, shouldStop = null) {
  const step = 250;
  let waited = 0;
  while (waited < ms) {
    if (shouldStop && shouldStop()) return;
    await new Promise((r) => setTimeout(r, Math.min(step, ms - waited)));
    waited += step;
  }
}

export async function fetchSingleProductAssets(url, cookieStr = '', maxRetries = 1, shouldStop = null, apiUrl = IMAGE_API_URL) {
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

export async function fetchBatchProductAssets(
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
