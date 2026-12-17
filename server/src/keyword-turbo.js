// ============================================================================
// SHOPEE SINGAPORE TURBO KEYWORD ENGINE (Zero Cookie · Zero Proxy · ~105ms/req)
// Pulls live buyer-intent keywords directly from Shopee SG's public autocomplete
// endpoint (`shopee.sg/api/v4/search/search_hint`) across 10 parallel workers,
// with Vietnamese typo-safe translation, whole-word relevance filtering, and
// 3-tier expansion (Seeds -> Buyer Modifiers -> A-Z Deep Crawl).
// ============================================================================

const SHOPEE_HINT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

export const SG_NICHE_SEED_BOOST = [
  [/pet|thú cưng|thu cung|chó|mèo|cat|dog/i, ['automatic pet feeder', 'cat water fountain', 'pet grooming vacuum', 'self cleaning cat litter box', 'dog harness leash set', 'pet hair remover roller', 'pet carrier bag', 'pet water dispenser']],
  [/spice|gia vị|seasoning|kitchen|bếp|nhà bếp|nha bep/i, ['kitchen organizer', 'spice rack organizer', 'rotating spice jar set', 'electric pepper grinder', 'under sink kitchen organizer', 'oil dispenser bottle glass', 'dish drying rack', 'kitchen storage rack']],
  [/car|xe hơi|xe hoi|ô tô|o tô|oto|\bo to\b|sửa xe|phụ kiện xe|phu kien xe|auto|vehicle/i, ['car organizer', 'car phone holder', 'car vacuum cleaner', 'portable car tire inflator', 'car jump starter power bank', 'car dash cam', 'car charger fast charging', 'car seat gap organizer']],
  [/garden|làm vườn|lam vuon|cây|plant/i, ['garden hose spray nozzle', 'solar garden pathway lights', 'gardening pruning shears set', 'automatic plant watering kit', 'led plant grow light', 'collapsible garden hose']],
  [/network|ethernet|lan|dây mạng|day mang|wifi|router/i, ['cat8 ethernet cable', 'wifi 6 range extender', 'usb c gigabit ethernet adapter', 'flat cat6 lan cable', 'network cable crimping tool kit', 'mesh wifi router']],
  [/camera|cctv|webcam|dashcam/i, ['wifi indoor security camera', 'mini car dash cam', 'wireless outdoor cctv camera', '4k webcam with microphone', 'baby monitor wifi camera', 'magnetic mini body camera']],
  [/fan|quạt|quat|cooling|mát/i, ['portable neck fan rechargeable', 'clip on desk fan', 'high speed handheld mini fan', 'bladeless standing fan', 'usb stroller fan', 'air circulator table fan']],
  [/curtain|rèm|rem cua|blind|màn/i, ['blackout thermal curtains', 'magnetic mosquito door screen', 'no drill curtain rod', 'sheer linen window curtains', 'roller blinds blackout', 'motorized smart curtain']],
  [/pillow|chăn|gối|blanket|bedding|duvet/i, ['ergonomic memory foam pillow', 'cooling ice silk blanket', 'cervical neck support pillow', 'bamboo cooling bedsheet set', 'weighted blanket breathable', 'hotel goose down pillow']],
  [/bed|giường|mattress|nệm/i, ['foldable guest bed mattress', 'cooling gel mattress topper', 'under bed storage organizer', 'bedside caddy organizer', 'waterproof mattress protector', 'adjustable bed backrest']],
  [/keyboard|mouse|bàn phím|ban phim|chuột|desk|gaming/i, ['wireless mechanical keyboard', 'ergonomic vertical mouse', 'monitor light bar led', 'desk mat leather xl', 'laptop cooling stand aluminum', 'usb c docking station']],
  [/phone|điện thoại|dien thoai|charger|sạc|cable/i, ['magsafe wireless power bank', 'gan 65w fast charger', 'magnetic phone tripod stand', 'retractable car charger', 'wireless charging station 3 in 1', 'bluetooth selfie stick tripod']],
  [/beauty|skincare|makeup|làm đẹp|lam dep|mỹ phẩm|my pham/i, ['led makeup mirror rechargeable', 'rotating makeup organizer', 'facial cleansing brush electric', 'mini skincare fridge', 'hair straightener brush cordless', 'sonic facial massager']],
  [/clean|dọn dẹp|don dep|vệ sinh|ve sinh|vacuum|mop/i, ['electric spin scrubber', 'cordless handheld vacuum', 'flat spin mop bucket set', 'window glass cleaner magnetic', 'steam cleaner handheld', 'automatic soap dispenser']],
  [/necklace|vòng cổ|vong co|dây chuyền|day chuyen|jewelry|trang sức|trang suc|bracelet|vòng tay|earring|bông tai|ring|nhẫn/i, ['925 sterling silver necklace', '18k gold plated pendant necklace', 'freshwater pearl choker necklace', 'stainless steel waterproof necklace', 'minimalist layered gold necklace', 'zirconia heart pendant necklace']],
  [/home|gia dụng|gia dung|nhà cửa|nha cua|storage|organizer/i, ['foldable storage box', 'under sink organizer', 'wall mounted storage rack', 'wardrobe clothes organizer', 'stackable shoe storage box', 'bathroom caddy organizer']],
  [/camping|cắm trại|cam trai|outdoor|du lịch|du lich|travel/i, ['foldable camping chair', 'portable camping lantern', 'compression packing cubes', 'travel neck pillow memory foam', 'vacuum travel storage bags', 'portable travel electric kettle']],
  [/fitness|gym|thể thao|the thao|pilates|yoga/i, ['pilates reformer foldable', 'adjustable dumbbell set', 'resistance bands set', 'foldable walking pad treadmill', 'smart jump rope cordless', 'yoga mat non slip thick']],
  [/baby|mẹ và bé|me va be|bé yêu|be yeu|toddler|kids/i, ['portable bottle warmer', 'baby play mat foldable', 'stroller organizer bag', 'baby monitor camera wifi', 'silicone baby feeding set', 'ergonomic baby carrier']],
  [/keychain|móc khóa|moc khoa/i, ['leather car keychain', 'titanium carabiner keychain', 'mini flashlight keychain', 'cute plush bag charm keychain', 'airtag leather keychain holder', 'custom engraved metal keychain']],
];

// Fast 0ms Vietnamese (accented & unaccented typo-safe) -> English e-commerce map
const VI_ECOM_EXACT_MAP = new Map([
  ['o to', 'car'],
  ['o tô', 'car'],
  ['ô tô', 'car'],
  ['oto', 'car'],
  ['xe hoi', 'car'],
  ['xe hơi', 'car'],
  ['phu kien o to', 'car accessories'],
  ['phụ kiện ô tô', 'car accessories'],
  ['phu kien xe', 'car accessories'],
  ['nha bep', 'kitchen'],
  ['nhà bếp', 'kitchen'],
  ['do bep', 'kitchen'],
  ['đồ bếp', 'kitchen'],
  ['dung cu nha bep', 'kitchen tools'],
  ['dụng cụ nhà bếp', 'kitchen tools'],
  ['thu cung', 'pet'],
  ['thú cưng', 'pet'],
  ['cho meo', 'pet'],
  ['chó mèo', 'pet'],
  ['gia dung', 'home organizer'],
  ['gia dụng', 'home organizer'],
  ['nha cua', 'home storage'],
  ['nhà cửa', 'home storage'],
  ['noi that', 'home decor'],
  ['nội thất', 'home decor'],
  ['phong khach', 'living room decor'],
  ['phòng khách', 'living room decor'],
  ['phong ngu', 'bedroom organizer'],
  ['phòng ngủ', 'bedroom organizer'],
  ['phong tam', 'bathroom organizer'],
  ['phòng tắm', 'bathroom organizer'],
  ['dien thoai', 'phone accessories'],
  ['điện thoại', 'phone accessories'],
  ['phu kien dien thoai', 'phone accessories'],
  ['phụ kiện điện thoại', 'phone accessories'],
  ['thoi trang', 'women fashion'],
  ['thời trang', 'women fashion'],
  ['lam dep', 'beauty skincare'],
  ['làm đẹp', 'beauty skincare'],
  ['my pham', 'makeup organizer'],
  ['mỹ phẩm', 'makeup organizer'],
  ['the thao', 'fitness gym'],
  ['thể thao', 'fitness gym'],
  ['cam trai', 'camping'],
  ['cắm trại', 'camping'],
  ['du lich', 'travel accessories'],
  ['du lịch', 'travel accessories'],
  ['me va be', 'baby essentials'],
  ['mẹ và bé', 'baby essentials'],
  ['do choi', 'kids toys'],
  ['đồ chơi', 'kids toys'],
  ['van phong', 'desk organizer'],
  ['văn phòng', 'desk organizer'],
  ['lam vuon', 'gardening tools'],
  ['làm vườn', 'gardening tools'],
  ['sua chua', 'repair tool kit'],
  ['sửa chữa', 'repair tool kit'],
  ['moc khoa', 'keychain'],
  ['móc khóa', 'keychain'],
  ['vong co', 'necklace'],
  ['vòng cổ', 'necklace'],
  ['trang suc', 'jewelry'],
  ['trang sức', 'jewelry'],
  ['tui xach', 'handbag'],
  ['túi xách', 'handbag'],
  ['giay dep', 'shoes'],
  ['giày dép', 'shoes'],
  ['dong ho', 'watch'],
  ['đồng hồ', 'watch'],
  ['don dep', 'cleaning tools'],
  ['dọn dẹp', 'cleaning tools'],
]);

export const SUGGEST_JUNK_RE =
  /\b(near me|nearby|singapore|sg|shopee|lazada|amazon|qoo10|ikea|decathlon|courts|harvey norman|walmart|home depot|autozone|halfords|costco|target|best buy|argos|bunnings|review|reviews|reddit|wiki|meaning|definition|how to|diy|recipe|salary|job|course|pdf|download|free|cheap|used|second hand|repair shop|service|mechanic|rental|hire|in chinese|in malay|in vietnamese|length guide|size guide|size chart|how to wear|history of|translation|korean bbq|santa real)\b/i;

export const CONVERSATIONAL_JUNK_RE =
  /^(i'm|i am|im\s|you're|we're|it's|that's|who\s|what\s|why\s|how\s|where\s|when\s|is\s|are\s|was\s|were\s|want to\s|would you\s|done\b|here (are|is)\b|sure\b|certainly\b|below\b|list of\b|i added\b|i'll\s)/i;

// Reject truncated autocomplete fragments like "car phone holder for 3", "... with", "... ccc"
const TRUNCATED_FRAGMENT_RE =
  /(?:\b(?:for|with|and|or|to|in|on|of|by|at|from|the|a|an|per|vs)\s*(?:\d{1,2}|[a-z])?|\s+ccc)$/i;

// Niche-aware noise exclusion rules (e.g. adult car accessories shouldn't leak RC toy cars; phone shouldn't leak guitar)
const NICHE_EXCLUDE_RULES = [
  [/car|xe hơi|xe hoi|ô tô|o tô|oto|\bo to\b|phụ kiện xe|auto|vehicle/i, /\b(remote control|rc car|toy car|electric toy|diecast|hot wheels|lego|tamiya|stroller|baby walker|ride on|track set)\b/i],
  [/phone|điện thoại|dien thoai|charger|sạc/i, /\b(electric guitar|guitar|toy phone|kids phone|dummy phone)\b/i],
  [/pet|thú cưng|thu cung|chó|mèo|cat|dog/i, /\b(pet bottle|pet plastic|pet sheet|pet film|pet jar|pet tape|petite|peter|petroleum|petal)\b/i],
  [/kitchen|bếp|nhà bếp|nha bep/i, /\b(toy kitchen|play kitchen|pretend play|dollhouse|kids kitchen|miniature kitchen)\b/i],
];

const VIETNAMESE_DIACRITIC_RE =
  /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;

const VIETNAMESE_ASCII_HINT_RE =
  /\b(o to|oto|xe hoi|nha bep|do bep|phu kien|thoi trang|gia dung|thu cung|cho meo|dien thoai|do choi|lam dep|my pham|giay dep|tui xach|dong ho|noi that|phong khach|phong ngu|phong tam|the thao|van phong|du lich|cam trai|be yeu|me va be|nha cua|doi song|moc khoa|vong co|day chuyen|trang suc|sua chua|lam vuon|don dep)\b/i;

const FASHION_NICHE_RE =
  /necklace|vòng cổ|vong co|dây chuyền|jewelry|trang sức|bracelet|vòng tay|earring|bông tai|ring|nhẫn|dress|váy|shirt|áo|pants|quần|bag|túi|shoe|giày|hat|mũ|watch|đồng hồ|glasses|kính|scarf|khăn|fashion|thời trang|clothing/i;

const NICHE_SPECIFIC_MODIFIERS = [
  [/pet|thú cưng|thu cung|chó|mèo|cat|dog/i, ['feeder', 'water fountain', 'grooming', 'carrier', 'bed', 'litter box', 'harness', 'bowl', 'stroller', 'brush', 'toy', 'mat', 'house', 'collar']],
  [/car|xe hơi|xe hoi|ô tô|o tô|oto|\bo to\b|phụ kiện xe|auto|vehicle/i, ['organizer', 'phone holder', 'vacuum', 'charger', 'dash cam', 'seat cushion', 'sun shade', 'air freshener', 'tire inflator', 'jump starter', 'trash bin', 'floor mat', 'wash', 'accessories']],
  [/spice|gia vị|kitchen|bếp|nhà bếp|nha bep/i, ['organizer', 'rack', 'storage', 'chopper', 'scale', 'dispenser', 'drying rack', 'container', 'utensil', 'gadget', 'mat', 'blender', 'knife', 'accessories']],
  [FASHION_NICHE_RE, ['925 silver', '18k gold', 'stainless steel', 'minimalist', 'vintage', 'pearl', 'waterproof', 'pendant', 'gift set', 'for women', 'for men', 'korean']],
];

const ECOM_MODIFIERS = [
  'organizer',
  'holder',
  'accessories',
  'portable',
  'wireless',
  'rechargeable',
  'electric',
  'storage',
  'rack',
  'set',
  'kit',
  'cover',
  'light',
  'cleaning',
  'foldable',
  'waterproof',
];

function escapeRegExp(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizePhrase(raw) {
  return String(raw || '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function singularKey(phrase) {
  return normalizePhrase(phrase)
    .split(' ')
    .map((w) => (w.length > 4 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w))
    .join(' ');
}

function hasRepeatedWordSpam(phrase) {
  const words = phrase.split(' ');
  for (let i = 1; i < words.length; i++) {
    if (words[i] === words[i - 1]) return true;
  }
  if (words.length < 4) return false;
  const counts = new Map();
  for (const w of words) {
    if (w.length < 3) continue;
    const c = (counts.get(w) || 0) + 1;
    if (c >= 2 && words.length >= 4) return true;
    counts.set(w, c);
  }
  return false;
}

/**
 * Translate Vietnamese (including unaccented typos like "o tô", "nha bep") cleanly to English.
 */
export async function translateNicheToEnglish(text) {
  const cleaned = String(text || '').trim();
  if (!cleaned) return '';

  const lowKey = cleaned.toLowerCase().replace(/\s+/g, ' ');
  if (VI_ECOM_EXACT_MAP.has(lowKey)) {
    return VI_ECOM_EXACT_MAP.get(lowKey);
  }

  // Handle multi-part comma/newline list piece by piece
  const parts = cleaned
    .split(/[,;\r\n|]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length > 1) {
    const mapped = await Promise.all(parts.map((p) => translateNicheToEnglish(p)));
    return mapped.filter(Boolean).join(', ');
  }

  const looksVietnamese = VIETNAMESE_DIACRITIC_RE.test(cleaned) || VIETNAMESE_ASCII_HINT_RE.test(cleaned);
  if (/^[\x20-\x7E]+$/.test(cleaned) && !looksVietnamese) return cleaned;

  const sl = looksVietnamese ? 'vi' : 'auto';
  try {
    const q = encodeURIComponent(cleaned);
    const resp = await fetch(
      `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${sl}&tl=en&dt=t&q=${q}`,
      {
        headers: { 'User-Agent': SHOPEE_HINT_UA },
        signal: AbortSignal.timeout(5500),
      }
    );
    if (resp.ok) {
      const data = await resp.json();
      const out = (Array.isArray(data?.[0]) ? data[0] : []).map((x) => x?.[0] || '').join('').trim();
      if (out && !CONVERSATIONAL_JUNK_RE.test(out)) return out;
    }
  } catch (_) {}
  return cleaned;
}

/**
 * Query Shopee Singapore's official public Search Hint autocomplete API (~100ms, 0 Cookie, 0 Proxy).
 */
export async function fetchShopeeSgSearchHints(query, timeoutMs = 4500) {
  const q = String(query || '').trim();
  if (!q) return [];
  // Keep trailing space if caller passed one so Shopee expands phrases ("car " -> "car charger")
  const rawQ = String(query || '');
  try {
    const url = `https://shopee.sg/api/v4/search/search_hint?keyword=${encodeURIComponent(rawQ)}&search_type=0&version=1`;
    const resp = await fetch(url, {
      headers: {
        'User-Agent': SHOPEE_HINT_UA,
        Accept: 'application/json',
        Referer: 'https://shopee.sg/',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) return [];
    const data = await resp.json().catch(() => null);
    const list = Array.isArray(data?.keywords) ? data.keywords : [];
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const entry = list[i];
      const kw = normalizePhrase(entry?.keyword || '');
      if (!kw || kw.length < 3 || kw.length > 68) continue;
      if (!/^[\x20-\x7E]+$/.test(kw)) continue;
      if (SUGGEST_JUNK_RE.test(kw) || CONVERSATIONAL_JUNK_RE.test(kw)) continue;

      let rankScore = Math.max(0.1, 1.0 - i * 0.05);
      if (entry?.search_info) {
        try {
          const si = typeof entry.search_info === 'string' ? JSON.parse(entry.search_info) : entry.search_info;
          const rs = Array.isArray(si?.rank_scores) ? Number(si.rank_scores[0]) : 0;
          if (Number.isFinite(rs) && rs > 0) rankScore = rs;
        } catch (_) {}
      }
      out.push({ keyword: kw, score: rankScore, source: 'shopee_hint' });
    }
    return out;
  } catch (_) {
    return [];
  }
}

/**
 * Fallback/supplement: Google SG Autocomplete (`gl=sg&hl=en`).
 */
export async function fetchGoogleSgSuggestions(seed, timeoutMs = 4200) {
  try {
    const q = encodeURIComponent(String(seed || '').trim());
    if (!q) return [];
    const resp = await fetch(
      `https://suggestqueries.google.com/complete/search?client=firefox&gl=sg&hl=en&q=${q}`,
      {
        headers: { 'User-Agent': SHOPEE_HINT_UA },
        signal: AbortSignal.timeout(timeoutMs),
      }
    );
    if (!resp.ok) return [];
    const data = await resp.json();
    const list = Array.isArray(data?.[1]) ? data[1] : [];
    return list
      .map((s) => normalizePhrase(s))
      .filter(
        (s) =>
          s.length >= 4 &&
          s.length <= 68 &&
          /^[\x20-\x7E]+$/.test(s) &&
          !SUGGEST_JUNK_RE.test(s) &&
          !CONVERSATIONAL_JUNK_RE.test(s)
      )
      .map((keyword, i) => ({ keyword, score: Math.max(0.05, 0.45 - i * 0.03), source: 'google_sg' }));
  } catch (_) {
    return [];
  }
}

/**
 * Build whole-word relevance matchers from translated root phrases + curated seeds
 * so querying "car " NEVER accepts "cardigan" or "card holder", and "pet " NEVER accepts "petroleum jelly".
 */
function buildAnchorRegexes(enParts = [], boostSeeds = []) {
  const stopWords = new Set(['for', 'with', 'and', 'the', 'set', 'kit', 'box', 'bag', 'mini', 'smart', 'portable', 'new', 'best', 'high', 'tool', 'tools', 'accessories', 'organizer', 'holder', 'storage']);
  const tokens = new Set();
  for (const phrase of [...enParts, ...boostSeeds]) {
    const norm = normalizePhrase(phrase);
    if (!norm) continue;
    for (const w of norm.split(/\s+/)) {
      if (w.length >= 3 && !stopWords.has(w)) tokens.add(w);
    }
  }
  // If every word was a stopword (e.g. "organizer"), allow original words
  if (!tokens.size) {
    for (const phrase of enParts) {
      for (const w of normalizePhrase(phrase).split(/\s+/)) {
        if (w.length >= 2) tokens.add(w);
      }
    }
  }
  return [...tokens].map((t) => new RegExp(`\\b${escapeRegExp(t)}(?:s|es|ing)?\\b`, 'i'));
}

async function runParallelQueries(queries, workerFn, concurrency = 10) {
  const results = [];
  let cursor = 0;
  const count = Math.min(Math.max(1, concurrency), queries.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (cursor < queries.length) {
        const idx = cursor++;
        const q = queries[idx];
        const hits = await workerFn(q);
        if (Array.isArray(hits) && hits.length) results.push(...hits);
      }
    })
  );
  return results;
}

/**
 * Main Shopee SG Turbo Keyword Generator:
 * Pulls 15–500 high-converting Shopee SG buyer search keywords in ~0.8–2.5s (10 parallel threads).
 */
export async function generateShopeeTurboKeywords(niche, targetCount = 15, opts = {}) {
  const t0 = Date.now();
  const desired = Math.max(1, Math.min(500, Number(targetCount) || 15));
  const rawParts = String(niche || '')
    .split(/[,;\r\n|]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (!rawParts.length) {
    throw new Error('Vui lòng nhập chủ đề hoặc ngách sản phẩm để cào từ khóa.');
  }

  const translatedParts = await Promise.all(rawParts.map((p) => translateNicheToEnglish(p)));
  const enParts = translatedParts
    .flatMap((t) => String(t || '').split(/[,;\r\n|]+/))
    .map((s) => normalizePhrase(s.replace(/^["'`]+|["'`]+$/g, '')))
    .filter((s) => s.length >= 2 && /^[\x20-\x7E]+$/.test(s) && !CONVERSATIONAL_JUNK_RE.test(s));

  const combinedText = `${rawParts.join(' ')} ${enParts.join(' ')}`;
  const boostSeeds = [];
  for (const [re, boosts] of SG_NICHE_SEED_BOOST) {
    if (re.test(combinedText)) {
      for (const b of boosts) boostSeeds.push(normalizePhrase(b));
    }
  }

  const anchorRegexes = buildAnchorRegexes(enParts, boostSeeds);
  const matchesRelevance = (kw) => {
    if (!anchorRegexes.length) return true;
    return anchorRegexes.some((re) => re.test(kw));
  };

  const activeExcludeRes = NICHE_EXCLUDE_RULES.filter(([nRe]) => nRe.test(combinedText)).map(([, exRe]) => exRe);

  // Map keyed by singularKey -> best { keyword, score, source }
  const poolMap = new Map();
  let shopeeHintCount = 0;
  let googleFallbackCount = 0;

  const upsertCandidate = (kw, score, source, requireRelevance = true) => {
    const cleaned = normalizePhrase(kw);
    if (!cleaned || cleaned.length < 3 || cleaned.length > 68) return false;
    if (SUGGEST_JUNK_RE.test(cleaned) || CONVERSATIONAL_JUNK_RE.test(cleaned)) return false;
    if (TRUNCATED_FRAGMENT_RE.test(cleaned)) return false;
    if (activeExcludeRes.some((re) => re.test(cleaned))) return false;
    if (hasRepeatedWordSpam(cleaned)) return false;
    // Avoid 1-word overly generic root unless user asked for very few keywords or it's >= 6 chars
    const wordCount = cleaned.split(' ').length;
    if (wordCount === 1 && cleaned.length < 5) return false;
    if (requireRelevance && !matchesRelevance(cleaned)) return false;

    const sk = singularKey(cleaned);
    const existing = poolMap.get(sk);
    // Slightly boost crisp 2–5 word buyer-intent phrases
    const lengthBonus = wordCount >= 2 && wordCount <= 5 ? 0.15 : 0;
    const totalScore = Number(score || 0.2) + lengthBonus;
    if (!existing || totalScore > existing.score) {
      poolMap.set(sk, { keyword: cleaned, score: totalScore, source });
      return !existing;
    }
    return false;
  };

  // Seed curated high-converting SG buyer keywords first (moderate base score so live Shopee hints rank right alongside/above)
  for (const b of boostSeeds) {
    upsertCandidate(b, 0.55, 'curated_seed', false);
  }

  // ---- TIER 1: Direct Shopee SG search_hint on translated roots + curated seeds ----
  const tier1Queries = [];
  const seenQ = new Set();
  const pushQ = (q) => {
    const k = String(q || '').toLowerCase();
    if (k.trim().length >= 2 && !seenQ.has(k)) {
      seenQ.add(k);
      tier1Queries.push(q);
    }
  };

  for (const root of enParts) {
    pushQ(`${root} `);
    pushQ(root);
  }
  const matchedModEntry = NICHE_SPECIFIC_MODIFIERS.find(([re]) => re.test(combinedText));
  const activeMods = matchedModEntry ? matchedModEntry[1] : ECOM_MODIFIERS;
  const primaryRoots = enParts.slice(0, 3);
  const modSlice = desired <= 20 ? 6 : desired <= 60 ? 12 : activeMods.length;
  for (const root of primaryRoots) {
    for (const mod of activeMods.slice(0, modSlice)) {
      if (root.includes(mod)) continue;
      pushQ(`${root} ${mod}`);
    }
  }
  for (const b of boostSeeds.slice(0, desired <= 20 ? 5 : 8)) {
    pushQ(b);
  }

  const tier1Hits = await runParallelQueries(tier1Queries, (q) => fetchShopeeSgSearchHints(q), 10);
  for (const h of tier1Hits) {
    if (upsertCandidate(h.keyword, h.score + 0.35, 'shopee_hint', true)) {
      shopeeHintCount++;
    }
  }

  // ---- TIER 2 (Deep A–Z Shopee SG Expansion when user asks for > 35 keywords or Tier 1 fell short) ----
  if (poolMap.size < desired * 1.15 && primaryRoots.length > 0) {
    const azQueries = [];
    const letters = 'abcdefghiklmnoprstuvw'.split('');
    for (const root of primaryRoots.slice(0, 2)) {
      for (const ch of letters) {
        const q = `${root} ${ch}`;
        if (!seenQ.has(q)) {
          seenQ.add(q);
          azQueries.push(q);
        }
      }
    }
    const maxAz = desired > 100 ? azQueries.length : Math.min(18, azQueries.length);
    const tier2Hits = await runParallelQueries(azQueries.slice(0, maxAz), (q) => fetchShopeeSgSearchHints(q), 12);
    for (const h of tier2Hits) {
      if (upsertCandidate(h.keyword, h.score + 0.3, 'shopee_hint', true)) {
        shopeeHintCount++;
      }
    }
  }

  // ---- TIER 3 (Google SG Suggest supplement ONLY if Shopee hints returned fewer than requested) ----
  if (poolMap.size < desired) {
    const gSeeds = [...new Set([...enParts, ...boostSeeds.slice(0, 6)])].slice(0, 10);
    const gHits = await runParallelQueries(gSeeds, (s) => fetchGoogleSgSuggestions(s), 6);
    for (const h of gHits) {
      if (upsertCandidate(h.keyword, h.score, 'google_sg', true)) {
        googleFallbackCount++;
      }
    }
  }

  // ---- TIER 4 (Clean buyer-modifier expansion if user requested huge count like 200-500) ----
  if (poolMap.size < desired) {
    const basePool = [...new Set([...enParts, ...boostSeeds])].filter((s) => s.split(' ').length <= 3);
    for (const mod of activeMods) {
      for (const base of basePool) {
        if (poolMap.size >= desired) break;
        const cand = base.includes(mod) ? `${base} pro` : /^for\s+/i.test(mod) ? `${base} ${mod}` : `${mod} ${base}`;
        upsertCandidate(cand, 0.2, 'modifier_expand', false);
      }
      if (poolMap.size >= desired) break;
    }
  }

  // Apply Stem Diversity Cap: prevent 1 sub-product (e.g. 7x "car jump starter ...") from eating up the list!
  const rootTokens = new Set(
    enParts
      .flatMap((p) => p.split(/\s+/))
      .filter((w) => w.length >= 2)
  );
  const genericStemSkip = new Set(['for', 'with', 'and', 'the', 'mini', 'smart', 'portable', 'wireless', 'electric', 'rechargeable', 'foldable', 'waterproof', 'accessories', 'accessory', 'set', 'kit', 'new', 'pro', '2025', '2026']);
  const computeProductStem = (kw) => {
    const words = singularKey(kw)
      .split(' ')
      .filter((w) => w.length >= 2 && !rootTokens.has(w) && !genericStemSkip.has(w));
    if (words.length >= 2) return `${words[0]} ${words[1]}`;
    if (words.length === 1) return words[0];
    return singularKey(kw).split(' ').slice(0, 2).join(' ');
  };

  const sortedPool = [...poolMap.values()].sort((a, b) => b.score - a.score);
  const maxPerStem = desired <= 40 ? 2 : Math.max(2, Math.ceil(desired / 18));
  const stemCounts = new Map();
  const diversePick = [];
  const overflow = [];

  for (const item of sortedPool) {
    const stem = computeProductStem(item.keyword);
    const cur = stemCounts.get(stem) || 0;
    if (cur < maxPerStem) {
      stemCounts.set(stem, cur + 1);
      diversePick.push(item.keyword);
    } else {
      overflow.push(item.keyword);
    }
    if (diversePick.length >= desired) break;
  }
  // Fill any shortfall from overflow so we always satisfy requested count
  if (diversePick.length < desired) {
    for (const kw of overflow) {
      diversePick.push(kw);
      if (diversePick.length >= desired) break;
    }
  }
  const ranked = diversePick.slice(0, desired);

  if (!ranked.length) {
    throw new Error(`Không tìm được từ khóa Shopee SG hợp lệ cho "${niche}". Hãy thử nhập chủ đề rõ hơn.`);
  }

  return {
    keywords: ranked,
    model: 'shopee-sg-search-hint-turbo',
    base: 'https://shopee.sg/api/v4/search/search_hint',
    fallbackUsed: Boolean(opts.fallbackReason),
    fallbackReason: String(opts.fallbackReason || ''),
    translatedNiche: enParts.join(', '),
    shopeeHintCount,
    googleFallbackCount,
    distinctStems: stemCounts.size,
    elapsedMs: Date.now() - t0,
  };
}
