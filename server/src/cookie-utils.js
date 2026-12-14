/**
 * Universal Cookie Parser & Chrome DevTools Protocol (CDP) Normalizer.
 * Supports:
 *  1) Cookie-Editor / EditThisCookie JSON array: [{ name, value, domain, path, secure, httpOnly, sameSite, expirationDate }]
 *  2) J2Team Cookies JSON object: { url: "https://...", cookies: [...] }
 *  3) Netscape cookies.txt format (tab-separated lines)
 *  4) Raw HTTP Cookie header string: "c_user=123; xs=abc; datr=xyz" (or "Cookie: ...")
 */

function normalizeSameSite(raw) {
  if (!raw) return undefined;
  const s = String(raw).toLowerCase().trim();
  if (s === 'none' || s === 'no_restriction') return 'None';
  if (s === 'lax') return 'Lax';
  if (s === 'strict') return 'Strict';
  return undefined; // 'unspecified', 'default', etc. -> omit for CDP
}

/**
 * Infer best target URL (e.g. https://www.meta.ai) from cookie domains if user left URL default/blank.
 */
export function detectUrlFromCookies(cookies = [], fallbackUrl = 'https://www.meta.ai') {
  const domainFreq = new Map();
  for (const c of cookies) {
    const d = String(c.domain || '').trim().replace(/^\.+/, '').toLowerCase();
    if (!d) continue;
    domainFreq.set(d, (domainFreq.get(d) || 0) + 1);
  }
  if (!domainFreq.size) return fallbackUrl;

  const sorted = [...domainFreq.entries()].sort((a, b) => b[1] - a[1]).map((x) => x[0]);
  if (sorted.some((d) => d.includes('muse.meta.com'))) return 'https://muse.meta.com';
  if (sorted.some((d) => d.includes('meta.ai'))) return 'https://www.meta.ai';
  if (sorted.some((d) => d.includes('manus.im'))) return 'https://manus.im';
  if (sorted.some((d) => d.includes('muse.ai'))) return 'https://muse.ai';
  if (sorted.some((d) => d.includes('affiliate.shopee.sg'))) return 'https://affiliate.shopee.sg';
  if (sorted.some((d) => d.includes('shopee.sg'))) return 'https://shopee.sg';

  const top = sorted[0];
  return `https://${top.startsWith('www.') ? top : top}`;
}

export function toCdpCookieParam(rawCookie, fallbackUrl = 'https://www.meta.ai') {
  const name = String(rawCookie.name || '').trim();
  if (!name) return null;
  const value = String(rawCookie.value ?? '');

  let urlObj;
  try {
    urlObj = new URL(fallbackUrl);
  } catch (_) {
    urlObj = new URL('https://www.meta.ai');
  }

  let domain = rawCookie.domain ? String(rawCookie.domain).trim() : '';
  let path = rawCookie.path ? String(rawCookie.path).trim() : '/';
  let secure = rawCookie.secure !== undefined ? Boolean(rawCookie.secure) : urlObj.protocol === 'https:';
  const httpOnly = Boolean(rawCookie.httpOnly);
  const sameSite = normalizeSameSite(rawCookie.sameSite);

  if (sameSite === 'None') secure = true;

  const expiresRaw = rawCookie.expires ?? rawCookie.expirationDate;
  const expires =
    !rawCookie.session && expiresRaw != null && Number(expiresRaw) > 0
      ? Number(expiresRaw)
      : undefined;

  // RFC 6265bis __Host- prefix rules enforced strictly by Chrome CDP:
  // Must have Secure=true, Path="/", and NO Domain attribute (must supply `url` instead).
  if (name.startsWith('__Host-')) {
    const hostDomain = domain ? domain.replace(/^\.+/, '') : urlObj.hostname;
    const param = {
      name,
      value,
      url: `https://${hostDomain}/`,
      path: '/',
      secure: true,
      httpOnly,
    };
    if (sameSite) param.sameSite = sameSite;
    if (expires) param.expires = expires;
    return param;
  }

  if (name.startsWith('__Secure-')) {
    secure = true;
  }

  const param = {
    name,
    value,
    path: path || '/',
    secure,
    httpOnly,
  };

  if (domain) {
    param.domain = domain;
  } else {
    param.url = `${urlObj.protocol}//${urlObj.host}/`;
  }
  if (sameSite) param.sameSite = sameSite;
  if (expires) param.expires = expires;

  return param;
}

export function parseUniversalCookies(rawInput, fallbackUrl = 'https://www.meta.ai') {
  const text = String(rawInput || '').trim();
  if (!text) throw new Error('Nội dung Cookie đang để trống.');

  let rawList = [];
  let detectedUrl = '';

  // 1) JSON Array, J2Team Object ({ url, cookies: [...] }), or Key-Value Map ({ SPC_ST: "...", SPC_U: "..." })
  const cleanedText = text.replace(/^\uFEFF/, '').trim();
  if (cleanedText.startsWith('[') || cleanedText.startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(cleanedText);
    } catch (e) {
      // Tolerate trailing commas often hand-edited in JSON files
      try {
        parsed = JSON.parse(cleanedText.replace(/,\s*([}\]])/g, '$1'));
      } catch (_) {
        throw new Error('JSON Cookie không đúng cú pháp: ' + e.message);
      }
    }
    if (Array.isArray(parsed)) {
      rawList = parsed;
    } else if (parsed && Array.isArray(parsed.cookies)) {
      rawList = parsed.cookies;
      if (parsed.url && /^https?:\/\//i.test(parsed.url)) detectedUrl = parsed.url;
    } else if (parsed && Array.isArray(parsed.data)) {
      rawList = parsed.data;
    } else if (parsed && typeof parsed.cookie === 'string' && parsed.cookie.includes('=')) {
      const stripped = parsed.cookie.replace(/^cookie\s*:\s*/i, '').trim();
      for (const pair of stripped.split(';')) {
        const eqIdx = pair.indexOf('=');
        if (eqIdx <= 0) continue;
        rawList.push({ name: pair.slice(0, eqIdx).trim(), value: pair.slice(eqIdx + 1).trim() });
      }
    } else if (parsed && typeof parsed === 'object') {
      // Key-value JSON map: { "SPC_ST": "...", "SPC_U": "...", "csrftoken": "..." }
      for (const [k, v] of Object.entries(parsed)) {
        if (!k || v === null || v === undefined || typeof v === 'object') continue;
        rawList.push({ name: String(k).trim(), value: String(v) });
      }
      if (!rawList.length) {
        throw new Error('JSON Cookie phải là mảng [...], J2Team { cookies: [...] }, hoặc object { "SPC_ST": "..." }.');
      }
    } else {
      throw new Error('JSON Cookie phải là mảng [...] hoặc đối tượng { cookies: [...] }.');
    }
  } else if (cleanedText.includes('\t') && cleanedText.split(/\r?\n/).some((l) => l.split('\t').length >= 7)) {
    // 2) Netscape HTTP Cookie File format
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || (trimmed.startsWith('#') && !trimmed.startsWith('#HttpOnly_'))) continue;
      let httpOnly = false;
      let cleanLine = trimmed;
      if (cleanLine.startsWith('#HttpOnly_')) {
        httpOnly = true;
        cleanLine = cleanLine.slice('#HttpOnly_'.length);
      }
      const parts = cleanLine.split('\t');
      if (parts.length < 7) continue;
      rawList.push({
        domain: parts[0],
        path: parts[2] || '/',
        secure: parts[3].toUpperCase() === 'TRUE',
        expirationDate: Number(parts[4]) || undefined,
        name: parts[5],
        value: parts[6],
        httpOnly,
      });
    }
  } else {
    // 3) Raw Cookie Header string: "Cookie: a=1; b=2" or "a=1; b=2"
    const stripped = text.replace(/^cookie\s*:\s*/i, '').trim();
    for (const pair of stripped.split(';')) {
      const eqIdx = pair.indexOf('=');
      if (eqIdx <= 0) continue;
      const name = pair.slice(0, eqIdx).trim();
      const value = pair.slice(eqIdx + 1).trim();
      if (!name) continue;
      // Ignore cookie attribute keywords if user pasted Set-Cookie accidentally
      if (/^(path|domain|expires|max-age|samesite|secure|httponly)$/i.test(name)) continue;
      rawList.push({ name, value });
    }
  }

  if (!rawList.length) {
    throw new Error('Không đọc được cookie hợp lệ nào (hỗ trợ JSON Cookie-Editor/J2Team, Netscape hoặc chuỗi name=value; ...).');
  }

  const effectiveUrl = detectedUrl || detectUrlFromCookies(rawList, fallbackUrl);
  const cdpCookies = rawList.map((c) => toCdpCookieParam(c, effectiveUrl)).filter(Boolean);

  if (!cdpCookies.length) {
    throw new Error('Không chuyển đổi được cookie hợp lệ nào.');
  }

  return {
    targetUrl: effectiveUrl,
    cookies: cdpCookies,
  };
}
