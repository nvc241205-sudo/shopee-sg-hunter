// Chạy ở MAIN world ngay tại document_start trên *.shopee.sg
// Bắt 100% response của api/v4/search/search_items và affiliate api/v3/offer/product/list
// trước khi SPA của Shopee kịp gọi request đầu tiên (xoá bỏ hoàn toàn lỗi kẹt trang 25s).
(function () {
  'use strict';
  if (window.__sgIntelMainHooked) return;
  window.__sgIntelMainHooked = true;

  const IMG_CDN = 'https://down-sg.img.susercontent.com/file/';

  function normRatingCount(rc) {
    if (Array.isArray(rc)) {
      const sum = rc.reduce((a, b) => a + (Number(b) || 0), 0);
      if (rc.length >= 6) {
        const first = Number(rc[0]) || 0;
        return first > 0 ? first : Math.max(0, sum - first);
      }
      return sum;
    }
    return Number(rc) || 0;
  }

  function parseSearchItemsJson(json, reqUrl) {
    if (!json || typeof json !== 'object') return null;
    // Chặn mềm: Shopee trả 200 nhưng error khác 0 và không có mảng items
    if (json.error && !Array.isArray(json.items)) {
      return { blocked: true, items: [], totalCount: 0 };
    }
    const rawItems = Array.isArray(json.items) ? json.items : [];
    const items = [];
    for (const entry of rawItems) {
      const b = (entry && entry.item_basic) || entry || {};
      const itemId = String(b.itemid || entry.itemid || '');
      const shopId = String(b.shopid || entry.shopid || '');
      if (!itemId) continue;

      const rawPrice =
        b.price ||
        b.price_min ||
        (b.item_card_display_price && b.item_card_display_price.price) ||
        0;
      const price = Math.round((Number(rawPrice) / 100000) * 100) / 100;
      const sold30d = Number(b.sold || 0) || 0;
      const histSold = Math.max(sold30d, Number(b.historical_sold || b.historical_sold_count || 0) || 0);
      const ratingStar = Number((b.item_rating && b.item_rating.rating_star) || 0) || 0;
      const ratingCount = normRatingCount(b.item_rating && b.item_rating.rating_count);
      const imgHash = b.image || (Array.isArray(b.images) && b.images[0]) || '';

      items.push({
        item_id: itemId,
        shop_id: shopId,
        shop_name: String(b.shop_name || ''),
        category_id: Number(b.catid || 0) || 0,
        name: String(b.name || ''),
        price,
        sold_30d: sold30d,
        historical_sold: histSold,
        rating_star: Math.round(ratingStar * 100) / 100,
        rating_count: ratingCount,
        liked_count: Number(b.liked_count || 0) || 0,
        item_ctime: Number(b.ctime || 0) || 0,
        image_url: imgHash ? (/^https?:\/\//i.test(imgHash) ? imgHash : IMG_CDN + imgHash) : '',
        url: shopId ? `https://shopee.sg/product/${shopId}/${itemId}` : '',
      });
    }
    return {
      blocked: false,
      kind: 'search_items',
      reqUrl,
      totalCount: Number(json.total_count || items.length) || 0,
      noMore: !!json.nomore || items.length === 0,
      items,
    };
  }

  function parseAffiliateOfferJson(json, reqUrl) {
    if (!json || typeof json !== 'object') return null;
    if (json.data == null) {
      return { blocked: true, kind: 'affiliate_offer', reqUrl, items: [] };
    }
    const list = Array.isArray(json.data.list) ? json.data.list : [];
    const items = [];
    for (const it of list) {
      const card = it.batch_item_for_item_card_full || {};
      const itemId = String(it.item_id || card.itemid || card.item_id || '');
      if (!itemId) continue;
      const shopId = String(card.shopid || card.shop_id || it.shop_id || it.shopid || '');
      const rawPrice = Number(card.price || card.price_min || it.price || 0);
      const price = Math.round((rawPrice / 100000) * 100) / 100;
      const rawComm =
        it.default_commission_rate ??
        it.commission_rate ??
        card.default_commission_rate ??
        card.commission_rate ??
        '0';
      const pct = parseFloat(String(rawComm).replace('%', '')) || 0;
      const commMoney = price > 0 && pct > 0 ? Math.round(price * (pct / 100) * 100) / 100 : 0;
      const sold30d = Number(card.sold || 0) || 0;
      const histSold = Math.max(sold30d, Number(card.historical_sold || 0) || 0);
      const imgHash = card.image || (Array.isArray(card.images) && card.images[0]) || '';

      items.push({
        item_id: itemId,
        shop_id: shopId,
        shop_name: String(card.shop_name || ''),
        category_id: Number(card.catid || 0) || 0,
        name: String(card.name || ''),
        price,
        commission_rate: pct,
        commission_money: commMoney,
        sold_30d: sold30d || histSold,
        historical_sold: histSold,
        rating_star: Number((card.item_rating && card.item_rating.rating_star) || 0) || 0,
        rating_count: normRatingCount(card.item_rating && card.item_rating.rating_count),
        liked_count: Number(card.liked_count || 0) || 0,
        item_ctime: Number(card.ctime || 0) || 0,
        image_url: imgHash ? (/^https?:\/\//i.test(imgHash) ? imgHash : IMG_CDN + imgHash) : '',
        url: it.product_link || (shopId ? `https://shopee.sg/product/${shopId}/${itemId}` : ''),
      });
    }
    return {
      blocked: false,
      kind: 'affiliate_offer',
      reqUrl,
      totalCount: items.length,
      noMore: items.length === 0,
      items,
    };
  }

  function emitCapture(detail) {
    if (!detail) return;
    window.__sgIntelLatest = Object.assign({ capturedAt: Date.now(), pageUrl: location.href }, detail);
    try {
      window.dispatchEvent(new CustomEvent('__sg_intel_capture', { detail: window.__sgIntelLatest }));
    } catch (_) {}
  }

  function inspectApiPayload(url, json) {
    if (!url || !json) return;
    if (url.includes('/api/v4/search/search_items')) {
      emitCapture(parseSearchItemsJson(json, url));
    } else if (url.includes('/api/v3/offer/product/list')) {
      emitCapture(parseAffiliateOfferJson(json, url));
    }
  }

  // 1. Hook window.fetch
  const origFetch = window.fetch;
  window.fetch = async function (...args) {
    const res = await origFetch.apply(this, args);
    try {
      const reqUrl = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
      if (reqUrl.includes('/api/v4/search/search_items') || reqUrl.includes('/api/v3/offer/product/list')) {
        const clone = res.clone();
        clone.json().then((j) => inspectApiPayload(reqUrl, j)).catch(() => {});
      }
    } catch (_) {}
    return res;
  };

  // 2. Hook XMLHttpRequest
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__sgReqUrl = typeof url === 'string' ? url : String(url || '');
    return origOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    const url = this.__sgReqUrl || '';
    if (url.includes('/api/v4/search/search_items') || url.includes('/api/v3/offer/product/list')) {
      this.addEventListener('load', function () {
        try {
          if (this.responseType === '' || this.responseType === 'text') {
            const j = JSON.parse(this.responseText);
            inspectApiPayload(url, j);
          } else if (this.responseType === 'json' && this.response) {
            inspectApiPayload(url, this.response);
          }
        } catch (_) {}
      });
    }
    return origSend.apply(this, args);
  };
})();
