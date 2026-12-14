// Floating Quick Panel gọn nhẹ trên shopee.sg & affiliate.shopee.sg:
//  - Hiển thị trạng thái Worker của Profile GPM hiện tại
//  - Nút "Gửi SP trang này về Server" (lấy ngay dữ liệu vừa lướt mà không tốn thêm request!)
//  - Nút "Quét Shop / Từ khoá này" hoặc "Đưa Shop vào Watchlist 12h"
(function () {
  'use strict';
  if (window.top !== window.self) return;
  if (window.__sgIntelPanelMounted) return;
  window.__sgIntelPanelMounted = true;

  const Z = 2147483600;
  let collapsed = false;
  let capturedCount = 0;

  const root = document.createElement('div');
  root.id = 'sg-intel-panel';
  root.style.cssText =
    `position:fixed;bottom:16px;right:16px;z-index:${Z};font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;` +
    `background:#151b24;color:#e7ecf5;border:1px solid #2d384b;border-radius:12px;box-shadow:0 10px 28px rgba(0,0,0,.45);` +
    `width:276px;overflow:hidden;font-size:12.5px;`;

  root.innerHTML = `
    <div id="sgi-head" style="display:flex;align-items:center;justify-content:space-between;background:#ee4d2d;color:#fff;padding:7px 11px;cursor:move;font-weight:700;user-select:none;">
      <span>🇸🇬 SG Team Intel</span>
      <span style="display:flex;gap:8px;align-items:center;">
        <span id="sgi-dot" style="font-size:11px;background:rgba(0,0,0,.25);padding:1px 7px;border-radius:99px;">Connecting...</span>
        <span id="sgi-toggle" style="cursor:pointer;font-size:15px;padding:0 3px;" title="Thu gọn / Mở rộng">−</span>
      </span>
    </div>
    <div id="sgi-body" style="padding:10px 11px;display:flex;flex-direction:column;gap:7px;">
      <div id="sgi-worker-info" style="font-size:11.5px;color:#98a6bd;">Đang đọc cấu hình Worker...</div>
      <button id="sgi-push-page" style="background:#22c55e;color:#08140d;border:0;border-radius:7px;padding:7px 9px;font-weight:700;cursor:pointer;">
        ⚡ Đẩy SP trang đang xem (<span id="sgi-cap-cnt">0</span>)
      </button>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
        <button id="sgi-scan-ctx" style="background:#243044;color:#e7ecf5;border:1px solid #33425b;border-radius:7px;padding:6px 8px;font-weight:600;cursor:pointer;">
          🚀 Quét sâu (5 tr)
        </button>
        <button id="sgi-watch-shop" style="background:#243044;color:#e7ecf5;border:1px solid #33425b;border-radius:7px;padding:6px 8px;font-weight:600;cursor:pointer;">
          👁️ Watchlist 12h
        </button>
      </div>
      <button id="sgi-open-dash" style="background:transparent;color:#7dd3fc;border:1px dashed #33425b;border-radius:7px;padding:5px 8px;font-size:12px;cursor:pointer;">
        📊 Mở Central Dashboard
      </button>
      <div id="sgi-msg" style="font-size:11.5px;min-height:15px;color:#fbbf24;"></div>
    </div>
  `;

  document.body.appendChild(root);

  const bodyEl = root.querySelector('#sgi-body');
  const toggleEl = root.querySelector('#sgi-toggle');
  const msgEl = root.querySelector('#sgi-msg');
  const capCntEl = root.querySelector('#sgi-cap-cnt');

  toggleEl.addEventListener('click', () => {
    collapsed = !collapsed;
    bodyEl.style.display = collapsed ? 'none' : 'flex';
    toggleEl.textContent = collapsed ? '+' : '−';
    root.style.width = collapsed ? '210px' : '276px';
  });

  // Dragging
  (function () {
    const head = root.querySelector('#sgi-head');
    let dragging = false, dx = 0, dy = 0;
    head.addEventListener('mousedown', (e) => {
      if (e.target === toggleEl) return;
      dragging = true;
      const r = root.getBoundingClientRect();
      dx = e.clientX - r.left;
      dy = e.clientY - r.top;
      root.style.bottom = 'auto';
      root.style.right = 'auto';
      e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      root.style.left = Math.max(0, e.clientX - dx) + 'px';
      root.style.top = Math.max(0, e.clientY - dy) + 'px';
    });
    window.addEventListener('mouseup', () => { dragging = false; });
  })();

  function setMsg(text, color = '#4ade80') {
    msgEl.style.color = color;
    msgEl.textContent = text;
  }

  window.addEventListener('__sg_intel_capture', (ev) => {
    const items = (ev && ev.detail && ev.detail.items) || [];
    capturedCount = items.length;
    capCntEl.textContent = String(capturedCount);
  });

  // Detect current Shop ID or Keyword from shopee.sg URL
  function detectPageContext() {
    const u = new URL(location.href);
    const kw = u.searchParams.get('keyword');
    const shopParam = u.searchParams.get('shop');
    if (shopParam && /^\d+$/.test(shopParam)) return { mode: 'shop', target: shopParam };
    if (kw) return { mode: location.hostname.startsWith('affiliate.') ? 'affiliate_offer' : 'keyword', target: kw };
    let m = u.pathname.match(/\/shop\/(\d+)/) || u.pathname.match(/\/product\/(\d+)\/\d+/) || u.pathname.match(/i\.(\d+)\.\d+/);
    if (m) return { mode: 'shop', target: m[1] };
    return null;
  }

  root.querySelector('#sgi-push-page').addEventListener('click', () => {
    setMsg('Đang đẩy SP trang này về Server...', '#7dd3fc');
    chrome.runtime.sendMessage({ type: 'QUICK_PUSH_CAPTURED' }, (resp) => {
      if (chrome.runtime.lastError || !resp || !resp.ok) {
        setMsg('❌ ' + ((resp && resp.error) || 'Chưa bắt được SP trên trang (hãy lướt/F5)'), '#f87171');
        return;
      }
      setMsg(`✅ Đã lưu ${resp.upserted} SP · +${resp.commissionJobsSpawned || 0} job HH · Webhook: ${resp.webhooksQueued || 0}`);
    });
  });

  root.querySelector('#sgi-scan-ctx').addEventListener('click', () => {
    const ctx = detectPageContext();
    if (!ctx) {
      setMsg('⚠️ Hãy mở trang tìm kiếm hoặc trang Shop/SP trên shopee.sg', '#fbbf24');
      return;
    }
    setMsg(`Đang tạo chiến dịch quét ${ctx.mode}: ${ctx.target}...`, '#7dd3fc');
    chrome.runtime.sendMessage({ type: 'QUICK_CREATE_CAMPAIGN', mode: ctx.mode, target: ctx.target, maxPages: 5 }, (resp) => {
      if (!resp || !resp.ok) {
        setMsg('❌ ' + ((resp && resp.error) || 'Lỗi kết nối Server'), '#f87171');
        return;
      }
      setMsg(`✅ Đã chia ${resp.jobsSpawned} job quét "${ctx.target}" cho dàn SG!`);
    });
  });

  root.querySelector('#sgi-watch-shop').addEventListener('click', () => {
    const ctx = detectPageContext();
    if (!ctx || ctx.mode !== 'shop') {
      setMsg('⚠️ Mở 1 sản phẩm hoặc trang Shop đối thủ để lấy Shop ID', '#fbbf24');
      return;
    }
    chrome.runtime.sendMessage(
      { type: 'QUICK_CREATE_CAMPAIGN', mode: 'watchlist_shop', target: ctx.target, maxPages: 5, repeatHours: 12 },
      (resp) => {
        if (!resp || !resp.ok) {
          setMsg('❌ ' + ((resp && resp.error) || 'Lỗi kết nối Server'), '#f87171');
          return;
        }
        setMsg(`✅ Đã đưa Shop ${ctx.target} vào Watchlist quét lặp mỗi 12h!`);
      }
    );
  });

  root.querySelector('#sgi-open-dash').addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'OPEN_DASHBOARD' });
  });

  function refreshWorkerBadge() {
    chrome.runtime.sendMessage({ type: 'GET_WORKER_STATE' }, (st) => {
      if (chrome.runtime.lastError || !st) return;
      const dot = root.querySelector('#sgi-dot');
      const info = root.querySelector('#sgi-worker-info');
      dot.textContent = !st.enabled ? '⏸ Tạm dừng' : st.busy ? '⚡ Đang cào' : st.serverOk ? '🟢 Online' : '🔴 Mất kết nối';
      info.textContent = `Worker: ${st.workerName} · ${st.note || 'Sẵn sàng'}`;
    });
  }
  refreshWorkerBadge();
  setInterval(refreshWorkerBadge, 6000);
})();
