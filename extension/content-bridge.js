// Cầu nối Isolated Content Script (document_start): nhận dữ liệu bắt được từ MAIN world
// và chuyển thẳng về Background Service Worker + lưu đệm cho Quick Panel.
(function () {
  'use strict';
  if (window.__sgIntelBridgeLoaded) return;
  window.__sgIntelBridgeLoaded = true;

  let latestCapture = null;

  window.addEventListener('__sg_intel_capture', (ev) => {
    if (!ev || !ev.detail) return;
    latestCapture = ev.detail;
    try {
      chrome.runtime.sendMessage({
        type: 'SG_API_CAPTURED',
        payload: latestCapture,
      });
    } catch (_) {}
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === 'GET_LATEST_CAPTURE') {
      sendResponse({ capture: latestCapture, url: location.href });
      return false;
    }
  });
})();
