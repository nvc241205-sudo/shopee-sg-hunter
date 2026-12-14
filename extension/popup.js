(function () {
  'use strict';

  function render(st) {
    if (!st) return;
    document.getElementById('serverUrl').value = st.serverUrl || 'http://localhost:8787';
    document.getElementById('workerName').value = st.workerName || st.workerId || '';
    document.getElementById('teamKey').value = st.teamKey || '';
    document.getElementById('enabled').checked = st.enabled !== false;
    document.getElementById('allowStorefront').checked = st.allowStorefront !== false;
    document.getElementById('allowAffiliate').checked = st.allowAffiliate !== false;
    const apEl = document.getElementById('autoPushCookie');
    if (apEl) apEl.checked = st.autoPushCookie !== false;

    const pill = document.getElementById('connPill');
    pill.textContent = st.serverOk ? '🟢 Connected' : '🔴 Offline';
    pill.style.color = st.serverOk ? '#4ade80' : '#f87171';
    document.getElementById('statusNote').textContent = `ID: ${st.workerId} · ${st.note || ''}`;
  }

  chrome.runtime.sendMessage({ type: 'GET_WORKER_STATE' }, render);

  document.getElementById('saveBtn').addEventListener('click', () => {
    const nameVal = document.getElementById('workerName').value.trim();
    const cfg = {
      serverUrl: document.getElementById('serverUrl').value.trim() || 'http://localhost:8787',
      workerName: nameVal,
      workerId: nameVal ? nameVal.replace(/\s+/g, '-') : undefined,
      teamKey: document.getElementById('teamKey').value.trim(),
      enabled: document.getElementById('enabled').checked,
      allowStorefront: document.getElementById('allowStorefront').checked,
      allowAffiliate: document.getElementById('allowAffiliate').checked,
      autoPushCookie: document.getElementById('autoPushCookie')?.checked !== false,
    };
    document.getElementById('statusNote').textContent = 'Đang lưu & kết nối tới Server...';
    chrome.runtime.sendMessage({ type: 'UPDATE_CONFIG', config: cfg }, (resp) => {
      if (resp && resp.config) {
        render(Object.assign({}, resp.config, resp.runtime));
      }
    });
  });

  document.getElementById('pushCookieBtn')?.addEventListener('click', () => {
    const btn = document.getElementById('pushCookieBtn');
    const note = document.getElementById('statusNote');
    if (btn) btn.disabled = true;
    if (note) note.textContent = '⏳ Đang đọc Cookie shopee.sg (kèm HttpOnly) và đẩy lên App...';
    chrome.runtime.sendMessage({ type: 'PUSH_SHOPEE_COOKIE_NOW', pool: 'storefront' }, (resp) => {
      if (btn) btn.disabled = false;
      if (resp && resp.ok) {
        note.textContent = `✓ Đã ${resp.action === 'updated' ? 'cập nhật' : 'thêm mới'} Cookie SPC_U=${resp.spcU} (Tổng bể: ${resp.totalCount})!`;
      } else {
        note.textContent = '✕ ' + ((resp && resp.error) || 'Chưa đẩy được Cookie (kiểm tra App đã mở chưa).');
      }
    });
  });

  document.getElementById('dashBtn').addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'OPEN_DASHBOARD' });
  });
})();
