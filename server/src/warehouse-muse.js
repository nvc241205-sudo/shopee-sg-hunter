/**
 * Step 3 & Step 5 Engine:
 * - Step 3 ("Chat Bot Lọc Sản Phẩm Theo Nhu Cầu"): Filters products crawled in Step 2 (or all unchecked products)
 *   using natural-language Vietnamese/English rules + optional deep `muse.ai` semantic selection,
 *   strips out GWP / Not For Sale / fake S$999 items, and prepares the exact filtered list for Step 4 (Cào Ảnh).
 * - Step 5 ("Thành Phẩm Cuối Cùng: Link Đã Có Ảnh SP"): Queries strictly products that ALREADY have
 *   verified product images (`images_count > 0` and `image_url <> ''`) ready for export, copy, or Google Sheets.
 */

import crypto from 'node:crypto';

const STEP3_CHAT_KEY = 'step3_filter_muse_chat_v1';
const MAX_WH_MESSAGES = 70;

const GIFT_FAKE_SQL_CLAUSE = `(
  LOWER(name) NOT LIKE '%not for sale%'
  AND LOWER(name) NOT LIKE '%[gwp]%'
  AND LOWER(name) NOT LIKE '%gwp %'
  AND LOWER(name) NOT LIKE '% gwp%'
  AND LOWER(name) NOT LIKE '%free gift%'
  AND LOWER(name) NOT LIKE '%gift with purchase%'
  AND LOWER(name) NOT LIKE '%do not buy%'
  AND LOWER(name) NOT LIKE '%complimentary%'
  AND NOT (COALESCE(price, 0) >= 980 AND COALESCE(sold_30d, 0) = 0)
)`;

function getDefaultStep3Welcome() {
  return [
    {
      id: 's3msg_welcome',
      role: 'assistant',
      source: 'Chat Bot Lọc SP (Bước 3)',
      ts: Date.now(),
      text:
        'Xin chào! Đây là **Bước 3: Chat Bot Lọc Sản Phẩm Theo Nhu Cầu** (trước khi đưa sang **Bước 4: Cào Ảnh SP Đã Lọc**).\n\n' +
        'Hãy gõ nhu cầu lọc của bạn bằng tiếng Việt tự nhiên, bảng bên trái sẽ **tự động lọc ngay**:\n' +
        '• **Lọc SP bán thật & hoa hồng tốt**: *"Lọc SP có HH từ 10%, bán trên 20 đơn, bỏ hàng tặng GWP / giá ảo"*\n' +
        '• **Lọc theo khoảng giá & đánh giá**: *"Giá từ 15 đến 150 S$, đánh giá trên 4.7 sao, có Shop Xtra"*\n' +
        '• **Loại trừ phụ kiện / gói lẻ**: *"Bỏ chữ sachet, refill, case, mini"*\n' +
        '• Lọc ưng ý xong, bấm nút **`➡️ Bước 4: Cào Ảnh N SP Đã Lọc Ngay`** ngay trong tin nhắn trả lời!',
    },
  ];
}

export async function getWarehouseChatHistory(db) {
  const row = await db.get(`SELECT value_json FROM app_settings WHERE key = ?`, [STEP3_CHAT_KEY]);
  if (!row?.value_json) return getDefaultStep3Welcome();
  try {
    const arr = JSON.parse(row.value_json);
    return Array.isArray(arr) && arr.length ? arr : getDefaultStep3Welcome();
  } catch (_) {
    return getDefaultStep3Welcome();
  }
}

async function saveWarehouseChatHistory(db, messages) {
  const trimmed = messages.slice(-MAX_WH_MESSAGES);
  await db.run(
    `INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    [STEP3_CHAT_KEY, JSON.stringify(trimmed), Date.now()]
  );
  return trimmed;
}

export async function clearWarehouseChatHistory(db) {
  const fresh = getDefaultStep3Welcome();
  await saveWarehouseChatHistory(db, fresh);
  return fresh;
}

export async function getWarehouseOverviewStats(db) {
  const row = await db.get(
    `SELECT
       COUNT(*) AS total,
       SUM(CASE WHEN COALESCE(in_warehouse, 0) = 0 THEN 1 ELSE 0 END) AS crawled_only,
       SUM(CASE WHEN COALESCE(in_warehouse, 0) = 1 THEN 1 ELSE 0 END) AS in_warehouse,
       SUM(CASE WHEN images_count IS NULL THEN 1 ELSE 0 END) AS unchecked_images,
       SUM(CASE WHEN images_count IS NOT NULL THEN 1 ELSE 0 END) AS checked_images,
       SUM(CASE WHEN images_count IS NOT NULL AND images_count > 0 AND COALESCE(image_url, '') <> '' THEN 1 ELSE 0 END) AS final_with_images,
       SUM(CASE WHEN COALESCE(in_warehouse, 0) = 1 AND images_count IS NOT NULL AND images_count > 0 AND COALESCE(image_url, '') <> '' THEN 1 ELSE 0 END) AS final_in_warehouse,
       SUM(CASE WHEN COALESCE(in_warehouse, 0) = 1 AND (commission_status = 'zero' OR COALESCE(commission_rate, 0) = 0) THEN 1 ELSE 0 END) AS zero_in_warehouse,
       SUM(CASE WHEN COALESCE(exported_at, 0) > 0 THEN 1 ELSE 0 END) AS exported_count,
       SUM(CASE WHEN images_count IS NOT NULL AND (images_count = 0 OR COALESCE(image_url, '') = '') THEN 1 ELSE 0 END) AS zero_images,
       SUM(CASE WHEN images_count IS NOT NULL AND images_count > 0 AND images_count < 5 THEN 1 ELSE 0 END) AS checked_lt5,
       SUM(CASE WHEN images_count IS NOT NULL AND images_count >= 5 AND images_count < 10 THEN 1 ELSE 0 END) AS checked_5_9,
       SUM(CASE WHEN images_count IS NOT NULL AND images_count >= 10 THEN 1 ELSE 0 END) AS checked_gte10,
       SUM(CASE WHEN commission_status = 'ok' AND COALESCE(commission_rate, 0) > 0 THEN 1 ELSE 0 END) AS comm_ok,
       SUM(CASE WHEN commission_status = 'zero' OR COALESCE(commission_rate, 0) = 0 THEN 1 ELSE 0 END) AS comm_zero,
       SUM(CASE WHEN COALESCE(seller_commission_rate, 0) > 0 THEN 1 ELSE 0 END) AS xtra_count
     FROM products
     WHERE region = 'sg'`
  );
  return {
    total: Number(row?.total) || 0,
    crawledOnly: Number(row?.crawled_only) || 0,
    inWarehouse: Number(row?.in_warehouse) || 0,
    uncheckedImages: Number(row?.unchecked_images) || 0,
    checkedImages: Number(row?.checked_images) || 0,
    finalWithImages: Number(row?.final_with_images) || 0,
    finalInWarehouse: Number(row?.final_in_warehouse) || 0,
    zeroInWarehouse: Number(row?.zero_in_warehouse) || 0,
    exportedCount: Number(row?.exported_count) || 0,
    zeroImages: Number(row?.zero_images) || 0,
    checkedLt5: Number(row?.checked_lt5) || 0,
    checked5To9: Number(row?.checked_5_9) || 0,
    checkedGte10: Number(row?.checked_gte10) || 0,
    commOk: Number(row?.comm_ok) || 0,
    commZero: Number(row?.comm_zero) || 0,
    xtraCount: Number(row?.xtra_count) || 0,
  };
}

export async function queryWarehouseProducts(db, filters = {}, { forExport = false, onlyIds = false } = {}) {
  const getVal = (k) => {
    if (filters instanceof URLSearchParams) return filters.get(k);
    return filters[k];
  };

  const where = [`region = 'sg'`];
  const params = [];

  const whState = String(getVal('warehouse_state') || '').trim();
  if (whState === 'warehouse') {
    where.push(`COALESCE(in_warehouse, 0) = 1`);
  } else if (whState === 'crawled') {
    where.push(`COALESCE(in_warehouse, 0) = 0`);
  }

  if (String(getVal('hide_exported') || '') === '1' || getVal('hide_exported') === true) {
    where.push(`COALESCE(exported_at, 0) = 0`);
  }

  // Optional campaign_id filter (e.g., "Đợt vừa cào ở Bước 2")
  const campId = String(getVal('campaign_id') || '').trim();
  if (campId === '__EMPTY__') {
    where.push(`1 = 0`);
  } else if (campId) {
    where.push(`source_campaign_id = ?`);
    params.push(campId);
  }

  // Image pipeline state:
  // - 'unchecked'   => Step 3 products waiting for image crawl
  // - 'has_images'  => Step 5 FINAL products: link ALREADY HAS product images (`images_count > 0` & `image_url <> ''`)
  // - 'checked'     => Any image-checked product
  // - 'zero_images' => Checked but 0 images
  // - 'all'         => Entire warehouse
  const imgState = String(getVal('img_state') || 'all').trim();
  if (imgState === 'unchecked') {
    where.push(`images_count IS NULL`);
  } else if (imgState === 'has_images') {
    where.push(`images_count IS NOT NULL AND images_count > 0 AND COALESCE(image_url, '') <> ''`);
  } else if (imgState === 'checked') {
    where.push(`images_count IS NOT NULL`);
  } else if (imgState === 'zero_images') {
    where.push(`images_count IS NOT NULL AND (images_count = 0 OR COALESCE(image_url, '') = '')`);
  }

  // Specific image count bounds
  const maxImgRaw = getVal('max_images');
  if (maxImgRaw !== null && maxImgRaw !== undefined && maxImgRaw !== '' && Number(maxImgRaw) > 0) {
    where.push(`images_count IS NOT NULL AND images_count < ?`);
    params.push(Number(maxImgRaw));
  }
  const minImgRaw = getVal('min_images');
  if (minImgRaw !== null && minImgRaw !== undefined && minImgRaw !== '' && Number(minImgRaw) >= 0) {
    where.push(`images_count IS NOT NULL AND images_count >= ?`);
    params.push(Number(minImgRaw));
  }

  // Exclude GWP / Not For Sale / Fake S$999 gifts!
  if (String(getVal('exclude_gifts') || '') === '1' || getVal('exclude_gifts') === true) {
    where.push(GIFT_FAKE_SQL_CLAUSE);
  }

  // Exclude specific negative keywords in title
  const exWordsRaw = String(getVal('exclude_words') || '').trim();
  if (exWordsRaw) {
    const words = exWordsRaw
      .split(/[,;|]+/)
      .map((w) => w.trim().toLowerCase())
      .filter(Boolean)
      .slice(0, 12);
    for (const w of words) {
      where.push(`LOWER(name) NOT LIKE ?`);
      params.push(`%${w}%`);
    }
  }

  // Exact `picked_ids` selected semantically by Muse.ai
  const pickedCsv = String(getVal('picked_ids') || '').trim();
  if (pickedCsv) {
    const idList = pickedCsv
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean)
      .slice(0, 500);
    if (idList.length > 0) {
      where.push(`item_id IN (${idList.map(() => '?').join(',')})`);
      params.push(...idList);
    }
  }

  const commStatus = String(getVal('comm_status') || '').trim();
  if (commStatus === 'ok') {
    where.push(`commission_status = 'ok' AND COALESCE(commission_rate, 0) > 0`);
  } else if (commStatus === 'zero') {
    where.push(`(commission_status = 'zero' OR COALESCE(commission_rate, 0) = 0)`);
  }

  if (String(getVal('only_xtra') || '') === '1' || getVal('only_xtra') === true) {
    where.push(`COALESCE(seller_commission_rate, 0) > 0`);
  }

  const numClauses = [
    ['min_comm_rate', 'COALESCE(commission_rate, 0) >= ?'],
    ['min_comm_money', 'COALESCE(commission_money, 0) >= ?'],
    ['min_price', 'COALESCE(price, 0) >= ?'],
    ['max_price', 'COALESCE(price, 0) <= ?'],
    ['min_sold', 'COALESCE(sold_30d, 0) >= ?'],
    ['max_sold', 'COALESCE(sold_30d, 0) <= ?'],
    ['min_rating', 'COALESCE(rating_star, 0) >= ?'],
    ['max_rating', 'COALESCE(rating_star, 0) <= ?'],
  ];
  for (const [key, sqlClause] of numClauses) {
    const raw = getVal(key);
    if (raw !== null && raw !== undefined && raw !== '' && Number.isFinite(Number(raw)) && Number(raw) > 0) {
      where.push(sqlClause);
      params.push(Number(raw));
    }
  }

  const q = String(getVal('q') || '').trim();
  if (q) {
    where.push(`(LOWER(name) LIKE ? OR item_id = ? OR shop_id = ? OR LOWER(shop_name) LIKE ? OR LOWER(source_target) LIKE ?)`);
    const like = `%${q.toLowerCase()}%`;
    params.push(like, q, q, like, like);
  }

  const sortMap = {
    comm_money: 'COALESCE(commission_money, 0) DESC, sold_30d DESC',
    comm_rate: 'COALESCE(commission_rate, 0) DESC, COALESCE(commission_money, 0) DESC',
    sold_30d: 'COALESCE(sold_30d, 0) DESC, COALESCE(commission_money, 0) DESC',
    opportunity: 'COALESCE(opportunity_score, 0) DESC, COALESCE(commission_money, 0) DESC',
    images_asc: 'CASE WHEN images_count IS NULL THEN 999999 ELSE images_count END ASC, COALESCE(commission_money, 0) DESC',
    images_desc: 'COALESCE(images_count, -1) DESC, COALESCE(commission_money, 0) DESC',
    price_asc: 'COALESCE(price, 0) ASC',
    price_desc: 'COALESCE(price, 0) DESC',
    recent: 'images_checked_at DESC, last_seen_at DESC',
  };
  const sortKey = String(getVal('sort') || 'comm_money');
  const orderBy = sortMap[sortKey] || sortMap.comm_money;

  const whereSql = `WHERE ${where.join(' AND ')}`;
  const countRow = await db.get(`SELECT COUNT(*) AS total FROM products ${whereSql}`, params);
  const total = Number(countRow?.total) || 0;

  if (onlyIds) {
    const idRows = await db.all(`SELECT item_id FROM products ${whereSql} ORDER BY ${orderBy} LIMIT 100000`, params);
    return { ok: true, total, item_ids: idRows.map((r) => String(r.item_id)) };
  }

  const limit = forExport ? 50000 : Math.min(500, Math.max(10, Number(getVal('limit')) || 50));
  const offset = forExport ? 0 : Math.max(0, Number(getVal('offset')) || 0);

  const rows = await db.all(`SELECT * FROM products ${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`, [
    ...params,
    limit,
    offset,
  ]);

  return { ok: true, total, limit, offset, rows };
}

export function parseNaturalLanguageWarehouseIntent(rawText, currentFilters = {}) {
  const text = String(rawText || '').trim();
  const lc = text.toLowerCase();
  const patch = { picked_ids: '' };
  let hasFilterChange = false;
  const notes = [];

  if (/\b(bỏ lọc|xoá lọc|xóa lọc|reset lọc|hiện tất cả|tất cả sản phẩm)\b/i.test(lc)) {
    return {
      hasFilterChange: true,
      isReset: true,
      patch: {
        img_state: currentFilters.img_state || 'unchecked',
        comm_status: 'all',
        only_xtra: '',
        exclude_gifts: '',
        exclude_words: '',
        picked_ids: '',
        min_comm_rate: '',
        min_comm_money: '',
        min_price: '',
        max_price: '',
        min_sold: '',
        min_rating: '',
        max_images: '',
        min_images: '',
        q: '',
        sort: 'comm_money',
      },
      notes: ['Đặt lại toàn bộ điều kiện lọc'],
    };
  }

  // Image state switching if explicitly mentioned
  if (/chưa\s*(?:check|cào|kiểm\s*tra|quét)\s*ảnh|chưa\s*có\s*ảnh/i.test(lc)) {
    patch.img_state = 'unchecked';
    hasFilterChange = true;
    notes.push('Mục: Chưa cào ảnh');
  } else if (/đã\s*(?:check|cào|có)\s*ảnh/i.test(lc)) {
    patch.img_state = 'has_images';
    hasFilterChange = true;
    notes.push('Mục: Đã có ảnh SP');
  }

  // Exclude GWP / Not For Sale / Fake S$999 gifts
  if (
    /bỏ\s*hàng\s*tặng|loại\s*hàng\s*tặng|gwp|not\s*for\s*sale|giá\s*ảo|bán\s*thật|hàng\s*thật|ngon\s*nhất|tiềm\s*năng|làm\s*video|dễ\s*nổ\s*đơn/i.test(
      lc
    )
  ) {
    patch.exclude_gifts = '1';
    hasFilterChange = true;
    notes.push('Loại bỏ GWP / Not For Sale / Giá ảo');
  }

  // Negative keywords (`bỏ chữ sachet, mini, case` or `không lấy phụ kiện, vỏ`)
  const exMatch = text.match(/(?:bỏ\s*chữ|loại\s*bỏ\s*chữ|không\s*lấy\s*chữ|trừ\s*chữ)\s*[:：]?\s*([^.?!;\n]+)/i);
  if (exMatch) {
    const cleanEx = exMatch[1]
      .split(/[,/]+|\s+và\s+/)
      .map((s) => s.replace(/["'“”`]/g, '').trim())
      .filter((s) => s.length >= 2)
      .join(', ');
    if (cleanEx) {
      patch.exclude_words = cleanEx;
      hasFilterChange = true;
      notes.push(`Loại trừ chữ: ${cleanEx}`);
    }
  }

  // Image counts
  const ltImg = lc.match(/(?:dưới|ít\s*hơn|nhỏ\s*hơn|<|<=)\s*(\d{1,3})\s*ảnh/i);
  if (ltImg) {
    patch.max_images = Number(ltImg[1]);
    hasFilterChange = true;
    notes.push(`Số ảnh < ${ltImg[1]}`);
  }
  const gteImg = lc.match(/(?:trên|từ|nhiều\s*hơn|lớn\s*hơn|>=|>)\s*(\d{1,3})\s*ảnh/i);
  if (gteImg) {
    patch.min_images = Number(gteImg[1]);
    hasFilterChange = true;
    notes.push(`Số ảnh ≥ ${gteImg[1]}`);
  }

  // Commission status & rate
  if (/0\s*%\s*(?:hoa\s*hồng|hh)|không\s*(?:có\s*)?(?:hoa\s*hồng|hh)|sp\s*0%/i.test(lc)) {
    patch.comm_status = 'zero';
    patch.min_comm_rate = '';
    patch.min_comm_money = '';
    patch.only_xtra = '';
    hasFilterChange = true;
    notes.push('Trạng thái: 0% Hoa hồng');
  } else {
    if (/có\s*(?:hoa\s*hồng|hh)|ngon\s*nhất|tiềm\s*năng|dễ\s*nổ\s*đơn|làm\s*video/i.test(lc)) {
      patch.comm_status = 'ok';
      hasFilterChange = true;
      notes.push('Có Hoa hồng (> 0%)');
    }
    if (/xtra|thưởng\s*shop/i.test(lc)) {
      patch.only_xtra = '1';
      patch.comm_status = 'ok';
      hasFilterChange = true;
      notes.push('Có thưởng Shop Xtra');
    }
    const rateMatch =
      lc.match(/(?:hoa\s*hồng|hh|rate)\s*(?:trên|từ|>=|>|ít\s*nhất|tối\s*thiểu)?\s*(\d+(?:[.,]\d+)?)\s*%/i) ||
      lc.match(/(?:trên|từ|>=|>)\s*(\d+(?:[.,]\d+)?)\s*%\s*(?:hoa\s*hồng|hh)?/i);
    if (rateMatch) {
      const val = Number(rateMatch[1].replace(',', '.'));
      if (val > 0) {
        patch.comm_status = 'ok';
        patch.min_comm_rate = val;
        hasFilterChange = true;
        notes.push(`% HH ≥ ${val}%`);
      }
    }
  }

  // Commission money S$
  const moneyMatch = lc.match(
    /(?:tiền\s*(?:hoa\s*hồng|hh)|mức\s*hh|hoa\s*hồng)\s*(?:trên|từ|>=|>|tối\s*thiểu)?\s*(?:s\$|\$)?\s*(\d+(?:[.,]\d+)?)\s*(?:s\$|\$|sgd|đô)/i
  );
  if (moneyMatch) {
    const val = Number(moneyMatch[1].replace(',', '.'));
    if (val > 0) {
      patch.comm_status = 'ok';
      patch.min_comm_money = val;
      hasFilterChange = true;
      notes.push(`Tiền HH ≥ S$ ${val}`);
    }
  }

  // Price range `giá từ A đến B` or `giá dưới B` / `giá trên A`
  const rangePrice = lc.match(/giá\s*từ\s*(?:s\$|\$)?\s*(\d+(?:[.,]\d+)?)\s*(?:s\$|\$|đô)?\s*(?:đến|tới|-)\s*(?:s\$|\$)?\s*(\d+(?:[.,]\d+)?)/i);
  if (rangePrice) {
    patch.min_price = Number(rangePrice[1].replace(',', '.'));
    patch.max_price = Number(rangePrice[2].replace(',', '.'));
    hasFilterChange = true;
    notes.push(`Giá S$ ${patch.min_price} – ${patch.max_price}`);
  } else {
    const maxPriceMatch = lc.match(/giá\s*(?:dưới|nhỏ\s*hơn|<|<=|tối\s*đa)\s*(?:s\$|\$)?\s*(\d+(?:[.,]\d+)?)/i);
    if (maxPriceMatch) {
      patch.max_price = Number(maxPriceMatch[1].replace(',', '.'));
      hasFilterChange = true;
      notes.push(`Giá ≤ S$ ${patch.max_price}`);
    }
    const minPriceMatch = lc.match(/giá\s*(?:trên|từ|lớn\s*hơn|>|>=|tối\s*thiểu)\s*(?:s\$|\$)?\s*(\d+(?:[.,]\d+)?)/i);
    if (minPriceMatch) {
      patch.min_price = Number(minPriceMatch[1].replace(',', '.'));
      hasFilterChange = true;
      notes.push(`Giá ≥ S$ ${patch.min_price}`);
    }
  }

  // Sold 30d
  const soldMatch = lc.match(/(?:đã\s*bán|bán|lượt\s*bán|sold)\s*(?:30d\s*)?(?:trên|từ|>=|>|ít\s*nhất|tối\s*thiểu)\s*(\d+)/i);
  if (soldMatch) {
    patch.min_sold = Number(soldMatch[1]);
    hasFilterChange = true;
    notes.push(`Bán 30d ≥ ${patch.min_sold}`);
  } else if (/có\s*lượt\s*bán|có\s*đơn/i.test(lc)) {
    patch.min_sold = 1;
    hasFilterChange = true;
    notes.push('Có lượt bán (≥ 1)');
  }

  // Rating
  const minRatingMatch = lc.match(/(?:đánh\s*giá|rating|sao)\s*(?:trên|từ|>=|>)\s*(\d(?:[.,]\d)?)/i);
  if (minRatingMatch) {
    patch.min_rating = Number(minRatingMatch[1].replace(',', '.'));
    hasFilterChange = true;
    notes.push(`Đánh giá ≥ ${patch.min_rating}★`);
  }

  // Include keyword
  const quotedMatch = text.match(/["“”'‘’]([a-zA-Z0-9\u00C0-\u024F\u1E00-\u1EFF\s-]{2,40})["“”'‘’]/);
  const nicheMatch = text.match(
    /(?:ngách|sản\s*phẩm\s*về|tìm\s*chữ|chỉ\s*lấy\s*sp)\s+([a-zA-Z0-9\s-]{2,32}?)(?:\s+(?:có|hoa\s*hồng|hh|đã|chưa|giá|bán|bỏ|để)|[,.?!]|$)/i
  );
  if (quotedMatch) {
    patch.q = quotedMatch[1].trim();
    hasFilterChange = true;
    notes.push(`Tên chứa: "${patch.q}"`);
  } else if (nicheMatch) {
    const cand = nicheMatch[1].trim();
    if (!/^(sp|sản phẩm|kho|bảng|danh sách|top|bán thật)$/i.test(cand)) {
      patch.q = cand;
      hasFilterChange = true;
      notes.push(`Tên chứa: "${patch.q}"`);
    }
  }

  // Sorting
  if (/bán\s*chạy\s*nhất|nhiều\s*lượt\s*bán|sold\s*cao/i.test(lc)) {
    patch.sort = 'sold_30d';
    hasFilterChange = true;
    notes.push('Sắp xếp: Bán chạy nhất');
  } else if (/%\s*(?:hoa\s*hồng|hh)\s*cao|tỷ\s*lệ\s*hh\s*cao/i.test(lc)) {
    patch.sort = 'comm_rate';
    hasFilterChange = true;
    notes.push('Sắp xếp: % Hoa hồng cao nhất');
  } else if (/điểm\s*cơ\s*hội|tiềm\s*năng\s*nhất|dễ\s*nổ\s*đơn/i.test(lc)) {
    patch.sort = 'opportunity';
    hasFilterChange = true;
    notes.push('Sắp xếp: Điểm Cơ Hội cao nhất');
  } else if (/giá\s*rẻ\s*nhất|giá\s*thấp/i.test(lc)) {
    patch.sort = 'price_asc';
    hasFilterChange = true;
    notes.push('Sắp xếp: Giá thấp → cao');
  }

  const effectiveFilters = { ...currentFilters, ...patch };
  return { hasFilterChange, isReset: false, patch, effectiveFilters, notes };
}

async function ensureChatbotMuseSession({ db, chromeManager, accountId }) {
  const acc = accountId
    ? await db.get(`SELECT * FROM muse_accounts WHERE id = ? AND COALESCE(pool, 'chatbot') = 'chatbot'`, [accountId])
    : await db.get(
        `SELECT * FROM muse_accounts WHERE COALESCE(pool, 'chatbot') = 'chatbot' ORDER BY last_login_at DESC LIMIT 1`
      );
  if (!acc) return null;

  const list = await chromeManager.listInstances();
  const running = list.some((c) => c.id === acc.chrome_instance_id && c.is_running);
  if (!running) {
    const cookies = JSON.parse(acc.cookies_json || '[]');
    await chromeManager.injectCookiesAndOpen(acc.chrome_instance_id, cookies, acc.muse_url, {
      headless: true,
      waitAfterNavMs: 2600,
    });
  }
  return acc;
}

export async function syncWebMuseToWarehouseChat({ db, chromeManager }, accountId = '') {
  const acc = await ensureChatbotMuseSession({ db, chromeManager, accountId });
  if (!acc) {
    throw new Error('Chưa có tài khoản Cookie Muse nào. Hãy nạp Cookie ở Bước 1 (Tìm Từ Khoá).');
  }
  const domData = await chromeManager.extractMuseDomData(acc.chrome_instance_id, acc.muse_url);
  const latestBlock =
    Array.isArray(domData.blocks) && domData.blocks.length
      ? domData.blocks.slice(-2).join('\n\n')
      : String(domData.conversationText || '').trim();
  if (!latestBlock) {
    throw new Error('Chưa có nội dung hội thoại nào trên màn hình Muse.ai.');
  }
  const history = await getWarehouseChatHistory(db);
  const msg = {
    id: 's3msg_' + crypto.randomUUID().slice(0, 8),
    role: 'assistant',
    source: `Muse.ai [${acc.name}]`,
    ts: Date.now(),
    text: latestBlock.slice(0, 3200),
  };
  history.push(msg);
  const saved = await saveWarehouseChatHistory(db, history);
  return { ok: true, reply: msg, messages: saved };
}

function buildStep3AnalyticalReply({ parsedIntent, totalMatched, sampleRows }) {
  const lines = [];
  if (parsedIntent.hasFilterChange && parsedIntent.notes.length) {
    lines.push(`🎯 **Đã lọc bảng theo nhu cầu**: ${parsedIntent.notes.join(' · ')}`);
    lines.push('');
  }

  lines.push(`✅ **Khớp nhu cầu: ${totalMatched.toLocaleString('vi-VN')} sản phẩm** sẵn sàng đưa sang **Bước 4: Cào Ảnh SP Đã Lọc**.`);

  if (!sampleRows.length) {
    lines.push('');
    lines.push('⚠️ Không có sản phẩm nào khớp đồng thời các điều kiện này. Hãy thử nới lỏng mức hoa hồng / lượt bán hoặc bấm **"↺ Xoá lọc"**.');
    return lines.join('\n');
  }

  let sumMoney = 0;
  let sumRate = 0;
  let sumPrice = 0;
  let sumSold = 0;
  let xtraCnt = 0;
  for (const r of sampleRows) {
    sumMoney += Number(r.commission_money) || 0;
    sumRate += Number(r.commission_rate) || 0;
    sumPrice += Number(r.price) || 0;
    sumSold += Number(r.sold_30d) || 0;
    if (Number(r.seller_commission_rate) > 0) xtraCnt++;
  }
  const n = sampleRows.length;
  lines.push('');
  lines.push(
    `📊 **Chất lượng nhóm đầu bảng (Top ${n} SP)**: Giá TB **S$ ${(sumPrice / n).toFixed(2)}** · HH TB **S$ ${(sumMoney / n).toFixed(2)} (${(sumRate / n).toFixed(1)}%)** · Bán 30d TB **${Math.round(sumSold / n).toLocaleString('vi-VN')} đơn** · Shop Xtra **${xtraCnt}/${n}**`
  );

  const topShow = sampleRows.slice(0, 5);
  lines.push('');
  lines.push(`🏆 **Top ${topShow.length} SP tiêu biểu sau khi lọc:**`);
  topShow.forEach((r, idx) => {
    const titleShort = String(r.name || r.item_id).slice(0, 54);
    lines.push(
      `${idx + 1}. **${titleShort}** (\`${r.item_id}\`)\n` +
        `   ↳ Giá **S$ ${Number(r.price || 0).toFixed(2)}** · HH **S$ ${Number(r.commission_money || 0).toFixed(2)}** (**${Number(r.commission_rate || 0).toFixed(1)}%**) · Bán 30d: **${Number(r.sold_30d || 0)}**`
    );
  });

  lines.push('');
  lines.push(`👉 Bấm nút **➡️ Bước 4: Cào Ảnh SP Đã Lọc** bên dưới để cào ảnh ngay và nhận link thành phẩm đã có ảnh ở **Bước 5**!`);

  return lines.join('\n');
}

async function filterSemanticallyWithWebMuse({ db, chromeManager, accountId, userText, sampleRows, totalMatched }) {
  const acc = await ensureChatbotMuseSession({ db, chromeManager, accountId });
  if (!acc) {
    return { ok: false, error: 'Chưa có tài khoản Cookie Muse — đã áp dụng bộ lọc nhanh trên máy.' };
  }

  const compactDataset = sampleRows.slice(0, 20).map((r, i) => {
    return `${i + 1}) ID:${r.item_id} | ${String(r.name || '').slice(0, 58)} | S$${Number(r.price || 0).toFixed(1)} | HH:S$${Number(r.commission_money || 0).toFixed(2)}(${Number(r.commission_rate || 0).toFixed(1)}%) | Sold30d:${r.sold_30d || 0}`;
  });

  const promptForMuse =
    `Bạn là trợ lý lọc sản phẩm Shopee Singapore. Nhu cầu của tôi: "${userText}". ` +
    `Trong ${compactDataset.length} sản phẩm ứng viên dưới đây (từ ${totalMatched} SP đang lọc):\n` +
    compactDataset.join('\n') +
    `\nHãy chọn ra các sản phẩm ĐÚNG nhu cầu nhất (bỏ hàng tặng/phụ kiện rác nếu không phù hợp), liệt kê rõ mã ID:... của từng sản phẩm được chọn và giải thích ngắn gọn bằng tiếng Việt.`;

  const beforeDom = await chromeManager.extractMuseDomData(acc.chrome_instance_id, acc.muse_url).catch(() => ({ blocks: [] }));
  const prevLast = beforeDom.blocks?.length ? beforeDom.blocks[beforeDom.blocks.length - 1] : '';

  const sent = await chromeManager.sendPromptToMuseTab(acc.chrome_instance_id, promptForMuse, acc.muse_url);
  if (!sent || !sent.ok) {
    return { ok: false, error: `Không gửi được vào ô chat Muse.ai [${acc.name}].` };
  }

  let latestReply = '';
  let lastLen = 0;
  let stableTicks = 0;
  for (let i = 0; i < 15; i++) {
    await new Promise((r) => setTimeout(r, 1700));
    const afterDom = await chromeManager.extractMuseDomData(acc.chrome_instance_id, acc.muse_url).catch(() => null);
    if (afterDom?.blocks?.length) {
      const cand = afterDom.blocks[afterDom.blocks.length - 1];
      if (cand && cand !== prevLast && !cand.includes('ứng viên dưới đây') && cand.length > 20) {
        latestReply = cand;
        if (cand.length === lastLen && cand.length > 40) {
          stableTicks++;
          if (stableTicks >= 2) break;
        } else {
          lastLen = cand.length;
          stableTicks = 0;
        }
      }
    }
  }

  if (!latestReply) {
    return { ok: false, error: 'Muse.ai đang phản hồi chậm — đã áp dụng bộ lọc nhanh bên dưới.' };
  }

  const candidateIds = new Set(sampleRows.map((r) => String(r.item_id)));
  const pickedIds = [];
  const numMatches = latestReply.match(/\b\d{8,14}\b/g) || [];
  for (const m of numMatches) {
    if (candidateIds.has(m) && !pickedIds.includes(m)) pickedIds.push(m);
  }

  return {
    ok: true,
    accountName: acc.name,
    replyText: latestReply.slice(0, 3600),
    pickedIds,
  };
}

export async function handleWarehouseMuseChat({ db, chromeManager }, body = {}) {
  const userText = String(body.message || '').trim();
  if (!userText) throw new Error('Vui lòng nhập nhu cầu lọc sản phẩm.');

  const engine = String(body.engine || 'instant'); // 'instant' | 'muse_semantic'
  const accountId = String(body.account_id || '').trim();
  const currentFilters = body.current_filters && typeof body.current_filters === 'object' ? body.current_filters : {};

  const history = await getWarehouseChatHistory(db);
  history.push({
    id: 's3msg_' + crypto.randomUUID().slice(0, 8),
    role: 'user',
    ts: Date.now(),
    text: userText,
  });

  const parsedIntent = parseNaturalLanguageWarehouseIntent(userText, currentFilters);
  const queryFilters = {
    ...(parsedIntent.isReset ? parsedIntent.patch : { ...currentFilters, ...parsedIntent.patch }),
    limit: 25,
    offset: 0,
  };

  const [overview, matchedData] = await Promise.all([
    getWarehouseOverviewStats(db),
    queryWarehouseProducts(db, queryFilters),
  ]);

  const sampleRows = matchedData.rows || [];
  let recommendedIds = sampleRows.slice(0, 20).map((r) => String(r.item_id));
  let finalPatch = parsedIntent.hasFilterChange ? { ...parsedIntent.patch } : null;
  let finalMatchedTotal = matchedData.total;
  let replyText = '';
  let sourceLabel = 'Chat Bot Lọc SP';

  if (engine === 'muse_semantic' && sampleRows.length > 0) {
    const webOut = await filterSemanticallyWithWebMuse({
      db,
      chromeManager,
      accountId,
      userText,
      sampleRows,
      totalMatched: matchedData.total,
    });
    if (webOut.ok) {
      sourceLabel = `Muse.ai Lọc Theo Nghĩa [${webOut.accountName}]`;
      if (webOut.pickedIds.length > 0) {
        recommendedIds = webOut.pickedIds;
        finalPatch = { ...(finalPatch || {}), picked_ids: webOut.pickedIds.join(',') };
        finalMatchedTotal = webOut.pickedIds.length;
      }
      const hdr =
        webOut.pickedIds.length > 0
          ? `🎯 **Muse.ai đã lọc giữ lại đúng ${webOut.pickedIds.length} sản phẩm phù hợp nhất trên bảng:**\n\n`
          : parsedIntent.hasFilterChange && parsedIntent.notes.length
          ? `🎯 **Đã áp bộ lọc**: ${parsedIntent.notes.join(' · ')} *(Khớp **${matchedData.total.toLocaleString('vi-VN')}** SP)*\n\n`
          : '';
      replyText = `${hdr}${webOut.replyText}`;
    } else {
      replyText = `ℹ️ *${webOut.error}*\n\n${buildStep3AnalyticalReply({
        parsedIntent,
        totalMatched: matchedData.total,
        sampleRows,
      })}`;
    }
  } else {
    replyText = buildStep3AnalyticalReply({
      parsedIntent,
      totalMatched: matchedData.total,
      sampleRows,
    });
  }

  const assistantMsg = {
    id: 's3msg_' + crypto.randomUUID().slice(0, 8),
    role: 'assistant',
    source: sourceLabel,
    ts: Date.now(),
    text: replyText,
    actions: {
      filterPatch: finalPatch,
      isReset: parsedIntent.isReset,
      matchedTotal: finalMatchedTotal,
      recommendedIds,
    },
  };

  history.push(assistantMsg);
  const saved = await saveWarehouseChatHistory(db, history);

  return {
    ok: true,
    reply: assistantMsg,
    messages: saved,
    filterPatch: finalPatch,
    isReset: parsedIntent.isReset,
    overview,
  };
}
