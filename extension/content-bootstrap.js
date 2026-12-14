// Zero-Touch Bootstrap cho các tiến trình Chrome được khởi tạo tự động từ Central Server:
// Đọc thông số cấu hình từ URL /worker-bootstrap, cài vào Extension rồi chuyển thẳng sang shopee.sg.
(function () {
  'use strict';
  const u = new URL(location.href);
  if (!u.pathname.endsWith('/worker-bootstrap')) return;

  const workerId = u.searchParams.get('worker_id') || '';
  const workerName = u.searchParams.get('worker_name') || workerId;
  const serverUrl = u.searchParams.get('server_url') || location.origin;
  const teamKey = u.searchParams.get('team_key') || '';
  const allowStorefront = u.searchParams.get('allow_storefront') !== '0';
  const allowAffiliate = u.searchParams.get('allow_affiliate') !== '0';
  const nextUrl = u.searchParams.get('next_url') || 'https://shopee.sg';

  if (!workerId) return;

  chrome.runtime.sendMessage(
    {
      type: 'UPDATE_CONFIG',
      config: {
        serverUrl,
        teamKey,
        workerId,
        workerName,
        enabled: true,
        allowStorefront,
        allowAffiliate,
      },
    },
    () => {
      const el = document.getElementById('msg');
      if (el) el.textContent = `✅ Đã kích hoạt Worker [${workerName}]! Đang mở ${nextUrl}...`;
      setTimeout(() => {
        location.replace(nextUrl);
      }, 350);
    }
  );
})();
