(function () {
  'use strict';

  const PAGE_SIZE = 5;
  let currentOffset = 0;
  let currentTotal = 0;
  let currentRowsCache = [];
  const selectedProductIds = new Set();
  let lastClickedProdIdx = -1;
  let viewScope = 'all'; // 'session' | 'all'
  let sessionRunId = '';
  let sessionItemCount = 0;
  let commPollTimer = null;
  let pollInFlight = false;
  let lastPolledDoneTargets = -1;
  let lastPolledStatus = '';
  let productsAbortCtrl = null;
  let searchDebounceTimer = null;
  let cachedMuseAccounts = []; // Strictly 'chatbot' pool (Shopee SG Chat & Task Dispatch)
  let cachedProjectMuseAccounts = []; // Strictly 'project' pool (Other Projects Auto-Login Batch)

  // ==========================================================================
  // AUTH HEADER & TOPBAR HELPERS (Themes handled by ascii-theme-engine.js)
  // ==========================================================================

  const keyInput = document.getElementById('teamKeyInput');
  keyInput.value = localStorage.getItem('sg_team_key') || '';
  keyInput.addEventListener('change', () => {
    localStorage.setItem('sg_team_key', keyInput.value.trim());
    refreshAll();
  });

  document.getElementById('openDataDirBtn').addEventListener('click', () => {
    api('/api/local/open-folder', { method: 'POST' }).catch(() => {});
  });

  // Minimalist Mode: hide rarely-used power-user tools by default; 1-click toggle when needed
  const advToggleBtn = document.getElementById('btnToggleAdvMode');
  function applyAdvMode(on) {
    document.body.classList.toggle('adv-mode-on', Boolean(on));
    if (advToggleBtn) {
      advToggleBtn.textContent = on ? '✓ Đang hiện nâng cao' : '⚙️ Nâng cao';
    }
  }
  applyAdvMode(localStorage.getItem('sg_adv_mode') === '1');
  advToggleBtn?.addEventListener('click', () => {
    const next = !document.body.classList.contains('adv-mode-on');
    localStorage.setItem('sg_adv_mode', next ? '1' : '0');
    applyAdvMode(next);
  });

  document.getElementById('btnToggleMoreActions')?.addEventListener('click', (e) => {
    const row = document.getElementById('prodMoreActionsRow');
    if (!row) return;
    const isHidden = row.classList.toggle('hidden');
    e.currentTarget.textContent = isHidden ? '⋯ Thêm' : '✕ Đóng thêm';
  });
  document.getElementById('btnToggleMoreFilters')?.addEventListener('click', (e) => {
    const row = document.getElementById('prodMoreFiltersRow');
    if (!row) return;
    const isHidden = row.classList.toggle('hidden');
    e.currentTarget.textContent = isHidden ? '⚙️ Lọc thêm' : '▲ Thu gọn lọc';
  });

  // ==========================================================================
  // PER-USER ISOLATED WORKSPACE (`?user=ten` / `X-Workspace`)
  // ==========================================================================
  function sanitizeWs(raw) {
    const clean = String(raw || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '')
      .slice(0, 32);
    if (!clean || clean === 'default' || clean === 'main' || clean === 'admin') return 'default';
    return clean;
  }

  const urlParamsBoot = new URLSearchParams(window.location.search);
  const urlWsParam = urlParamsBoot.get('user') || urlParamsBoot.get('ws');
  let activeWorkspace = urlWsParam ? sanitizeWs(urlWsParam) : 'default';
  localStorage.setItem('sg_workspace', activeWorkspace);

  function syncWorkspaceBadge() {
    const lbl = document.getElementById('workspaceCurrentLabel');
    if (lbl) {
      lbl.textContent = activeWorkspace === 'default' ? 'Kho chính' : `User: ${activeWorkspace}`;
    }
  }
  syncWorkspaceBadge();

  function appendWsParam(params) {
    if (activeWorkspace && activeWorkspace !== 'default') {
      params.set('ws', activeWorkspace);
    }
    return params;
  }

  function switchWorkspace(nextName) {
    const clean = sanitizeWs(nextName);
    localStorage.setItem('sg_workspace', clean);
    const u = new URL(window.location.href);
    if (clean === 'default') {
      u.searchParams.delete('user');
      u.searchParams.delete('ws');
    } else {
      u.searchParams.set('user', clean);
      u.searchParams.delete('ws');
    }
    window.location.href = u.toString();
  }

  document.getElementById('btnOpenWorkspaceModal')?.addEventListener('click', async () => {
    let wsData = { current: activeWorkspace, workspaces: ['default'], productsCount: 0 };
    try {
      wsData = await api('/api/workspaces');
    } catch (_) {}
    const listHtml = (wsData.workspaces || ['default'])
      .map((w) => {
        const isCur = w === wsData.current;
        const label = w === 'default' ? 'Kho chính (Mặc định)' : `👤 ${esc(w)}`;
        const shareUrl = w === 'default' ? window.location.origin + '/' : `${window.location.origin}/?user=${encodeURIComponent(w)}`;
        return `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;border:1px solid var(--border-subtle);border-radius:8px;background:var(--surface-2);">
          <div>
            <strong>${label}</strong>${isCur ? ' <span class="badge badge-green">Đang mở</span>' : ''}
            <div class="prod-sub mono">${esc(shareUrl)}</div>
          </div>
          <div class="btn-group">
            <button type="button" class="btn btn-ghost btn-xs ws-copy-link" data-url="${esc(shareUrl)}">📋 Copy link</button>
            ${isCur ? '' : `<button type="button" class="btn btn-primary btn-xs ws-switch-btn" data-ws="${esc(w)}">Mở</button>`}
          </div>
        </div>`;
      })
      .join('');

    showModal(
      '👤 Không Gian Làm Việc Riêng (Tách KHO theo từng người)',
      `<div style="display:flex;flex-direction:column;gap:12px;">
        <p class="prod-sub" style="margin:0;">
          Mỗi người dùng link có đuôi <code>?user=ten</code> sẽ có <strong>database &amp; KHO độc lập 100%</strong> (không thấy và không xoá nhầm sản phẩm của bạn), nhưng vẫn dùng sẵn API &amp; tự nhận bản cập nhật mới mỗi khi F5.
        </p>
        <div style="display:flex;gap:8px;align-items:center;">
          <input type="text" id="wsNewNameInput" placeholder="Nhập tên người mới (VD: tester1, nhanvienA)..." style="flex:1;" />
          <button type="button" id="btnWsCreateCopy" class="btn btn-ghost btn-sm">📋 Copy link mới</button>
          <button type="button" id="btnWsCreateOpen" class="btn btn-primary btn-sm">Tạo &amp; Mở</button>
        </div>
        <div id="wsModalMsg" class="status-msg"></div>
        <div style="display:flex;flex-direction:column;gap:6px;max-height:260px;overflow:auto;">${listHtml}</div>
      </div>`
    );

    const msgEl = document.getElementById('wsModalMsg');
    document.querySelectorAll('.ws-switch-btn').forEach((b) => {
      b.addEventListener('click', () => switchWorkspace(b.dataset.ws));
    });
    document.querySelectorAll('.ws-copy-link').forEach((b) => {
      b.addEventListener('click', async () => {
        await navigator.clipboard.writeText(b.dataset.url || '');
        if (msgEl) {
          msgEl.textContent = `✓ Đã copy link: ${b.dataset.url}`;
          msgEl.className = 'status-msg text-green';
        }
      });
    });
    document.getElementById('btnWsCreateCopy')?.addEventListener('click', async () => {
      const clean = sanitizeWs(document.getElementById('wsNewNameInput')?.value || '');
      if (clean === 'default') {
        if (msgEl) {
          msgEl.textContent = 'Nhập tên không dấu viết liền (VD: tester1, banA).';
          msgEl.className = 'status-msg text-orange';
        }
        return;
      }
      const shareUrl = `${window.location.origin}/?user=${encodeURIComponent(clean)}`;
      await navigator.clipboard.writeText(shareUrl);
      if (msgEl) {
        msgEl.textContent = `✓ Đã copy link độc lập cho "${clean}": ${shareUrl}`;
        msgEl.className = 'status-msg text-green';
      }
    });
    document.getElementById('btnWsCreateOpen')?.addEventListener('click', () => {
      const clean = sanitizeWs(document.getElementById('wsNewNameInput')?.value || '');
      switchWorkspace(clean);
    });
  });

  async function api(path, opts = {}) {
    const headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
    const k = keyInput.value.trim();
    if (k) headers['X-Team-Key'] = k;
    if (activeWorkspace && activeWorkspace !== 'default') headers['X-Workspace'] = activeWorkspace;
    const res = await fetch(path, Object.assign({}, opts, { headers }));
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
    return json;
  }

  function esc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtSgd(v) {
    if (v == null || v === '') return '—';
    const n = Number(v);
    if (!Number.isFinite(n)) return '—';
    return 'S$ ' + n.toFixed(2);
  }

  function resolveCommMoney(r) {
    if (r.commission_money != null && r.commission_money !== '' && Number(r.commission_money) > 0) {
      return Number(r.commission_money);
    }
    if (Number(r.price) > 0 && Number(r.commission_rate) > 0) {
      return (Number(r.price) * Number(r.commission_rate)) / 100;
    }
    return r.commission_money;
  }

  function fmtTime(ts) {
    const n = Number(ts);
    if (!n) return '—';
    return new Date(n).toLocaleString('vi-VN', { hour12: false });
  }

  function dedupMultiline(textareaEl) {
    const lines = textareaEl.value
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    textareaEl.value = [...new Set(lines)].join('\n');
    textareaEl.dispatchEvent(new Event('input'));
  }

  function showModal(title, html) {
    document.getElementById('snapModalTitle').textContent = title;
    document.getElementById('snapModalBody').innerHTML = html;
    document.getElementById('snapModal').classList.remove('hidden');
  }
  document.getElementById('closeSnapModal').addEventListener('click', () => {
    document.getElementById('snapModal').classList.add('hidden');
  });

  // Top navigation tabs
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-pane').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(btn.dataset.tab).classList.add('active');
      if (btn.dataset.tab !== 'tab-step1-keywords' && typeof stopMuseLiveStream === 'function') {
        stopMuseLiveStream();
      }
      if (btn.dataset.tab === 'tab-commission') {
        loadProducts().catch(() => {});
        if (typeof loadWarehouseStats === 'function') loadWarehouseStats().catch(() => {});
      }
      if (btn.dataset.tab === 'tab-agent-pipeline' && typeof loadAgentPipeline === 'function') {
        loadAgentPipeline(false).catch(() => {});
      }
      if (btn.dataset.tab === 'tab-final-products' && typeof loadFinalProducts === 'function') {
        loadFinalProducts().catch(() => {});
      }
    });
  });

  // ==========================================================================
  // ==========================================================================
  // WORKFLOW #1: COMMISSION & PARTNER API RESOURCES
  // ==========================================================================
  document.getElementById('btnToggleResPanel')?.addEventListener('click', () => {
    document.getElementById('navApiSettings')?.click();
  });

  const sfPoolInput = document.getElementById('sfPoolInput');
  const affPoolInput = document.getElementById('affPoolInput');
  function countPoolLines(el) {
    return (el?.value || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && !s.startsWith('#')).length;
  }
  function updatePoolCounters() {
    const sfCount = countPoolLines(sfPoolInput);
    const affCount = countPoolLines(affPoolInput);
    document.getElementById('sfPoolCounter').textContent = `Cào: ${sfCount}`;
    document.getElementById('affPoolCounter').textContent = `HH riêng: ${affCount}`;
    const hint = document.getElementById('sfSpeedHintBadge');
    if (hint) {
      if (sfCount === 0) {
        hint.textContent = '⚠️ Chưa có Cookie — dán Cookie | Proxy hoặc dùng Shopee Open API';
        hint.className = 'badge badge-orange';
      } else if (sfCount < 3) {
        hint.textContent = `⚡ ${sfCount} Cookie → ${sfCount} luồng từ khóa song song (thêm 5–10 dòng để nhanh gấp 5×)`;
        hint.className = 'badge badge-blue';
      } else {
        hint.textContent = `🔥 ${sfCount} Cookie → Mở tối đa ${Math.min(16, sfCount)} luồng từ khóa song song + chế độ Max SP!`;
        hint.className = 'badge badge-green';
      }
    }
  }
  sfPoolInput.addEventListener('input', updatePoolCounters);
  affPoolInput.addEventListener('input', updatePoolCounters);
  document.getElementById('btnImportCookieTxt')?.addEventListener('click', () => {
    document.getElementById('cookieTxtFileInput')?.click();
  });
  document.getElementById('cookieTxtFileInput')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = (await file.text()).replace(/^\uFEFF/, '').trim();
      const st = document.getElementById('affPoolStatusMsg');
      if (text.startsWith('[') || text.startsWith('{')) {
        const res = await api('/api/shopee-accounts/import-json', {
          method: 'POST',
          body: JSON.stringify({
            raw_json: text,
            label: String(file.name || '').replace(/\.json$/i, ''),
            pool: 'storefront',
          }),
        });
        await Promise.all([loadCommissionResources(false), loadShopeeAccounts(false)]);
        if (st) {
          st.textContent = `✓ Đã tự chuyển đổi file JSON (${file.name}) & lưu ${res.total} nick vào Bể Cookie + Quản lý tài khoản!`;
          st.className = 'status-msg text-green';
        }
      } else {
        const lines = text.split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith('#'));
        if (lines.length) {
          const cur = sfPoolInput.value.trim();
          sfPoolInput.value = cur ? `${cur}\n${lines.join('\n')}` : lines.join('\n');
          dedupMultiline(sfPoolInput);
          updatePoolCounters();
          if (st) {
            st.textContent = `✓ Đã nạp ${lines.length} dòng từ ${file.name}. Bấm "Lưu Bể Cookie" để áp dụng!`;
            st.className = 'status-msg text-green';
          }
        }
      }
    } catch (err) {
      const st = document.getElementById('affPoolStatusMsg');
      if (st) { st.textContent = '✕ Lỗi đọc file: ' + (err?.message || err); st.className = 'status-msg text-red'; }
    }
    e.target.value = '';
  });
  document.getElementById('ptnApiKey').addEventListener('focus', (e) => {
    if (e.target.value.includes('••••')) e.target.select();
  });

  async function loadCommissionResources(autoCollapseIfReady = false) {
    const cfg = await api('/api/commission/resources');
    const ptn = cfg.partnerApi || {};
    const oa = cfg.openApi || {};
    const pools = cfg.pools || {};

    // Partner API state
    const ptnInput = document.getElementById('ptnApiKey');
    if (ptn.hasKey) {
      ptnInput.value = ptn.apiKeyMasked;
    } else {
      ptnInput.value = '';
    }
    ptnInput.placeholder = 'Dán mã v69_ptn_... vào đây';
    const ptnBadge = document.getElementById('ptnQuotaBadge');
    const ptnMsg = document.getElementById('ptnStatusMsg');
    if (ptn.hasKey) {
      ptnBadge.className = 'badge badge-green';
      ptnBadge.textContent = ptn.partnerName ? `Active · ${ptn.partnerName}` : 'Đã gắn Key';
      ptnMsg.textContent = '✓ ' + (ptn.statusNote || 'Đã kết nối Viet69 Partner API.');
      ptnMsg.className = 'status-msg text-green';
    } else {
      ptnBadge.className = 'badge badge-gray';
      ptnBadge.textContent = 'Chưa kết nối';
      ptnMsg.textContent = '';
    }

    // Open API backup state
    document.getElementById('oaAppId').value = oa.appId || '';
    document.getElementById('oaSecret').placeholder = oa.hasSecret ? `Đã lưu (${oa.secretMasked})` : 'Dán Secret vào đây';
    if (oa.statusNote) {
      const msg = document.getElementById('oaStatusMsg');
      msg.textContent = oa.statusNote;
      msg.className = 'status-msg ' + (oa.hasSecret ? 'text-green' : '');
    }

    sfPoolInput.value = pools.storefrontPoolText || '';
    affPoolInput.value = pools.affiliatePoolText || '';
    updatePoolCounters();

    // Update Global Readiness Pills
    const pillPtn = document.getElementById('pillPartnerApi');
    if (ptn.hasKey) {
      pillPtn.className = 'badge badge-green';
      pillPtn.textContent = ptn.partnerName ? `Partner API: ${ptn.partnerName}` : 'Partner API: Đã gắn';
    } else {
      pillPtn.className = 'badge badge-gray';
      pillPtn.textContent = 'Partner API: Chưa gắn';
    }

    const pillOa = document.getElementById('pillOpenApi');
    if (oa.appId && oa.hasSecret) {
      pillOa.className = 'badge badge-green';
      pillOa.textContent = oa.verified ? 'Open API: Đã xác thực' : 'Open API: Đã lưu Key';
    } else {
      pillOa.className = 'badge badge-gray';
      pillOa.textContent = 'Open API: Dự phòng';
    }

    const totalCookies = (pools.storefrontCount || 0) + (pools.affiliateCount || 0);
    const pillCk = document.getElementById('pillAffCookie');
    if (totalCookies > 0) {
      pillCk.className = 'badge badge-green';
      pillCk.textContent = `Cookie SG: ${pools.storefrontCount || 0} cào / ${pools.affiliateCount || 0} HH`;
    } else {
      pillCk.className = 'badge badge-orange';
      pillCk.textContent = 'Cookie SG: 0 (Cần dán Cookie)';
    }

    const fullyReady = (ptn.hasKey && totalCookies > 0) || (oa.appId && oa.hasSecret);
    if (typeof setUiAlert === 'function') {
      if (fullyReady) {
        setUiAlert(
          'apiSettingsAlert',
          'success',
          `API Shopee sẵn sàng: ${ptn.hasKey ? `Viet69 Partner API (${ptn.partnerName || 'Active'})` : 'Shopee Open API'} · ${pools.storefrontCount || 0} Cookie cào.`
        );
      } else {
        setUiAlert(
          'apiSettingsAlert',
          'warning',
          'Thiếu cấu hình API/Cookie Shopee SG. Hãy nhập Viet69 Partner API + Cookie SG (hoặc Shopee Open API) rồi bấm Lưu.'
        );
        setUiAlert(
          'agStatusAlert',
          'warning',
          'Chưa đủ cấu hình API/Cookie Shopee SG — bấm "Cài đặt API →" để thiết lập trước khi chạy.'
        );
      }
    }
  }

  document.getElementById('btnSaveTestPartnerApi').addEventListener('click', async () => {
    const msg = document.getElementById('ptnStatusMsg');
    const btn = document.getElementById('btnSaveTestPartnerApi');
    btn.disabled = true;
    msg.textContent = 'Đang kiểm tra hạn mức Partner API tại /api/partner/me...';
    msg.className = 'status-msg text-blue';
    try {
      const keyVal = document.getElementById('ptnApiKey').value.trim();
      const res = await api('/api/commission/resources', {
        method: 'POST',
        body: JSON.stringify({
          verifyPartnerNow: true,
          partnerApi: {
            apiKey: keyVal || undefined,
          },
        }),
      });
      msg.textContent = '✓ ' + (res.partnerApi.statusNote || 'Đã kết nối Partner API!');
      msg.className = 'status-msg text-green';
      await loadCommissionResources(false);
    } catch (e) {
      msg.textContent = '✕ ' + e.message;
      msg.className = 'status-msg text-red';
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('btnCheckPartnerQuota').addEventListener('click', async () => {
    const msg = document.getElementById('ptnStatusMsg');
    msg.textContent = 'Đang lấy thông tin hạn mức hôm nay (/api/partner/me)...';
    msg.className = 'status-msg text-blue';
    try {
      const me = await api('/api/commission/partner-me');
      const q = me.quota || {};
      const st = me.stats || {};
      const rem = q.daily_limit > 0 ? `Còn ${q.today_remaining}/${q.daily_limit} lượt` : `Không giới hạn lượt/ngày (Hôm nay đã gọi ${q.today_used || 0} lượt)`;
      msg.textContent = `✓ Đối tác: ${q.partner_name || 'OK'} · ${rem} · Đã cào tổng: ${(st.total_products_crawled || 0).toLocaleString()} SP · Hạn: ${q.expires_at || '—'}`;
      msg.className = 'status-msg text-green';
    } catch (e) {
      msg.textContent = '✕ ' + e.message;
      msg.className = 'status-msg text-red';
    }
  });

  document.getElementById('btnClearPartnerApi').addEventListener('click', async () => {
    await api('/api/commission/resources', {
      method: 'POST',
      body: JSON.stringify({ partnerApi: { clearKey: true } }),
    });
    document.getElementById('ptnApiKey').value = '';
    loadCommissionResources(false);
  });

  document.getElementById('btnSaveTestOpenApi').addEventListener('click', async () => {
    const msg = document.getElementById('oaStatusMsg');
    const btn = document.getElementById('btnSaveTestOpenApi');
    btn.disabled = true;
    msg.textContent = 'Đang kiểm tra kết nối chữ ký SHA-256 tới open-api.affiliate.shopee.sg...';
    msg.className = 'status-msg text-blue';
    try {
      const secretVal = document.getElementById('oaSecret').value.trim();
      const res = await api('/api/commission/resources', {
        method: 'POST',
        body: JSON.stringify({
          verifyNow: true,
          openApi: {
            appId: document.getElementById('oaAppId').value.trim(),
            secret: secretVal || undefined,
          },
        }),
      });
      document.getElementById('oaSecret').value = '';
      msg.textContent = '✓ ' + (res.openApi.statusNote || 'Đã kết nối Open API thành công!');
      msg.className = 'status-msg text-green';
      await loadCommissionResources(false);
    } catch (e) {
      msg.textContent = '✕ ' + e.message;
      msg.className = 'status-msg text-red';
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('btnClearOpenApi').addEventListener('click', async () => {
    await api('/api/commission/resources', {
      method: 'POST',
      body: JSON.stringify({ openApi: { appId: '', clearSecret: true } }),
    });
    document.getElementById('oaSecret').value = '';
    document.getElementById('oaStatusMsg').textContent = 'Đã xoá Open API Key.';
    loadCommissionResources(false);
  });

  document.getElementById('btnDedupAffPool').addEventListener('click', () => {
    dedupMultiline(sfPoolInput);
    dedupMultiline(affPoolInput);
  });
  document.getElementById('btnClearAffPool').addEventListener('click', () => {
    sfPoolInput.value = '';
    affPoolInput.value = '';
    updatePoolCounters();
  });

  document.getElementById('btnSaveAffPool').addEventListener('click', async () => {
    const msg = document.getElementById('affPoolStatusMsg');
    try {
      const res = await api('/api/commission/resources', {
        method: 'POST',
        body: JSON.stringify({
          pools: {
            storefrontPoolText: sfPoolInput.value,
            affiliatePoolText: affPoolInput.value,
          },
        }),
      });
      msg.textContent = `✓ Đã lưu Bể Cookie SG (${res.pools.storefrontCount} Cookie cào SP · ${res.pools.affiliateCount} Cookie HH riêng). Sẵn sàng chạy!`;
      msg.className = 'status-msg text-green';
      loadCommissionResources(false);
    } catch (e) {
      msg.textContent = '✕ ' + e.message;
      msg.className = 'status-msg text-red';
    }
  });

  document.getElementById('btnCheckLiveAffCookie').addEventListener('click', async () => {
    const msg = document.getElementById('affPoolStatusMsg');
    const btn = document.getElementById('btnCheckLiveAffCookie');
    btn.disabled = true;
    msg.textContent = 'Đang kiểm tra trạng thái Live từng Cookie trên affiliate.shopee.sg...';
    msg.className = 'status-msg text-blue';
    try {
      await api('/api/commission/resources', {
        method: 'POST',
        body: JSON.stringify({
          pools: {
            storefrontPoolText: sfPoolInput.value,
            affiliatePoolText: affPoolInput.value,
          },
        }),
      });
      const textToCheck = affPoolInput.value.trim() || sfPoolInput.value.trim();
      const rep = await api('/api/commission/check-cookies', {
        method: 'POST',
        body: JSON.stringify({ affiliatePoolText: textToCheck }),
      });
      if (!rep.total) {
        msg.textContent = 'Ô Cookie đang trống — hãy dán ít nhất 1 dòng cookie.';
        msg.className = 'status-msg text-orange';
      } else {
        const detailLines = rep.results
          .map((r) => `#${r.index} [${r.proxy}]: ${r.live ? 'LIVE' : 'CHƯA LIVE AFF'} — ${r.note}`)
          .join(' | ');
        msg.textContent = `Kết quả Affiliate trực tiếp: ${rep.liveCount}/${rep.total} Cookie Live. (${detailLines})`;
        msg.className = 'status-msg ' + (rep.liveCount > 0 ? 'text-green' : 'text-orange');
      }
      loadCommissionResources(false);
    } catch (e) {
      msg.textContent = '✕ ' + e.message;
      msg.className = 'status-msg text-red';
    } finally {
      btn.disabled = false;
    }
  });

  // ==========================================================================
  // WORKFLOW #1 EXECUTION: KEYWORD PRODUCT SEARCH & COMMISSION CHECK
  // ==========================================================================
  const cKeywordsInput = document.getElementById('cKeywordsInput');
  function updateKeywordsCounter() {
    const cnt = cKeywordsInput.value
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean).length;
    document.getElementById('cKeywordsCountBadge').textContent = `${cnt} từ khoá`;
  }
  cKeywordsInput?.addEventListener('input', updateKeywordsCounter);
  document.getElementById('btnDedupOfferKws')?.addEventListener('click', () => dedupMultiline(cKeywordsInput));
  document.getElementById('btnClearOfferKws')?.addEventListener('click', () => {
    cKeywordsInput.value = '';
    updateKeywordsCounter();
  });

  cKeywordsInput?.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.key === 'Enter') document.getElementById('btnStartDiscoverOffers').click();
  });

  async function launchCommissionRun() {
    const limVal = document.getElementById('cOfferLimit').value;
    const payload = {
      mode: 'discover_offers',
      engine: document.getElementById('cEngineSelect').value,
      keywords_text: cKeywordsInput.value,
      sort_by: document.getElementById('cOfferSort').value,
      limit_per_keyword: limVal === 'max' ? 'max' : Number(limVal) || 150,
      min_commission_rate: Number(document.getElementById('cMinCommRate').value) || 0,
      only_with_commission: document.getElementById('cOnlyWithComm').checked,
      auto_check_images: Boolean(document.getElementById('cAutoCheckImages')?.checked),
      shop_id: document.getElementById('cOfferShopId').value.trim(),
      only_xtra: document.getElementById('cOnlyXtra').checked,
      check_commission: true,
    };

    try {
      const res = await api('/api/commission/start', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (payload.auto_check_images && document.getElementById('fImgFilter')) {
        document.getElementById('fImgFilter').value = 'checked';
      }
      setScope('session');
      renderCommissionState(res.state);
      startPollingCommissionState();
    } catch (e) {
      showModal('Chưa thể bắt đầu Cào Tìm SP & Check Hoa Hồng', `<p class="text-red">${esc(e.message)}</p>`);
    }
  }

  document.getElementById('btnStartDiscoverOffers')?.addEventListener('click', launchCommissionRun);

  const cAutoCheckImagesEl = document.getElementById('cAutoCheckImages');
  if (cAutoCheckImagesEl) {
    const syncStartBtnText = () => {
      const btn = document.getElementById('btnStartDiscoverOffers');
      if (!btn) return;
      btn.textContent = cAutoCheckImagesEl.checked
        ? '🚀 Cào SP + Hoa Hồng + Cào Ảnh'
        : '🔍 Cào Sản Phẩm & Check Hoa Hồng';
    };
    cAutoCheckImagesEl.addEventListener('change', syncStartBtnText);
    syncStartBtnText();
  }

  let lastAutoImgRunId = '';

  async function stopActiveComm() {
    await api('/api/commission/stop', { method: 'POST' });
  }
  document.getElementById('btnStopComm2')?.addEventListener('click', stopActiveComm);

  function renderCommissionState(st) {
    if (!st || st.status === 'idle') return;
    const box = document.getElementById('commProgressBox');
    box.classList.remove('hidden');

    const isRunning = st.status === 'running';
    if (window.SGThemeStudio && typeof window.SGThemeStudio.setCrawling === 'function') {
      window.SGThemeStudio.setCrawling(isRunning);
    }
    document.getElementById('btnStartDiscoverOffers').disabled = isRunning;
    document.getElementById('btnStopComm2').classList.toggle('hidden', !isRunning);

    const total = Math.max(1, Number(st.totalTargets) || 1);
    const done = Number(st.doneTargets) || 0;
    const pct = st.status === 'completed' ? 100 : Math.min(99, Math.round((done / total) * 100));

    const totalCount = Number(st.itemCount ?? st.itemIds?.length ?? 0);
    document.getElementById('commProgressFill').style.width = `${pct}%`;
    document.getElementById('commRunSummary').textContent = isRunning
      ? `Đang chạy (${done}/${st.totalTargets}): ${st.currentLabel || '...'} [${st.engineUsed}]`
      : st.status === 'completed'
      ? st.imageCrawlTriggered
        ? `Bước 1/2 xong (${totalCount.toLocaleString()} SP Có HH) → 🖼️ Đang cào ảnh ${st.imageCrawlTotal} SP...`
        : `Hoàn tất phiên (${totalCount.toLocaleString()} SP)`
      : `Trạng thái: ${st.status}`;

    if (st.imageCrawlTriggered && st.runId && st.runId !== lastAutoImgRunId) {
      lastAutoImgRunId = st.runId;
      if (typeof loadImageChecker === 'function') {
        loadImageChecker(false).catch(() => {});
      }
    }

    document.getElementById('commStatOk').textContent = `Có HH: ${(st.countOk || 0).toLocaleString()}`;
    document.getElementById('commStatZero').textContent = st.onlyWithCommission
      ? `Đã bỏ (0% HH): ${(st.countZero || 0).toLocaleString()}`
      : `0% HH (Note đỏ): ${(st.countZero || 0).toLocaleString()}`;
    document.getElementById('commStatCache').textContent = `Trúng Cache: ${(st.cacheHits || 0).toLocaleString()}`;

    sessionRunId = st.runId || '';
    sessionItemCount = totalCount;
    document.getElementById('sessionCountSpan').textContent = totalCount.toLocaleString();

    const logBox = document.getElementById('commLogsBox');
    logBox.innerHTML = (st.logs || [])
      .slice(-40)
      .reverse()
      .map((l) => {
        const cls = l.level === 'err' ? 'text-red' : l.level === 'warn' ? 'text-orange' : l.level === 'ok' ? 'text-green' : '';
        return `<div class="log-line ${cls}"><span class="muted mono">[${new Date(l.ts).toLocaleTimeString('vi-VN')}]</span> ${esc(l.text)}</div>`;
      })
      .join('');
  }

  function startPollingCommissionState() {
    if (commPollTimer) clearInterval(commPollTimer);
    lastPolledDoneTargets = -1;
    lastPolledStatus = '';
    commPollTimer = setInterval(async () => {
      if (pollInFlight) return;
      pollInFlight = true;
      try {
        const st = await api('/api/commission/state');
        renderCommissionState(st);
        // Zero DOM thrashing: ONLY re-query & re-render table when a keyword finishes or run status changes!
        if (st.doneTargets !== lastPolledDoneTargets || st.status !== lastPolledStatus) {
          lastPolledDoneTargets = st.doneTargets;
          lastPolledStatus = st.status;
          await Promise.all([
            loadProducts(),
            loadStats(),
            typeof loadWarehouseStats === 'function' ? loadWarehouseStats().catch(() => {}) : Promise.resolve(),
          ]);
        }
        if (st.status !== 'running') {
          clearInterval(commPollTimer);
          commPollTimer = null;
        }
      } catch (_) {
      } finally {
        pollInFlight = false;
      }
    }, 1500);
  }

  // ==========================================================================
  // RESULTS TABLE (SESSION vs ALL, VIET69 RED-ROW HIGHLIGHT, 1-CLICK COPY)
  // ==========================================================================
  function setScope(nextScope) {
    viewScope = nextScope;
    document.getElementById('scopeCrawledBtn')?.classList.toggle('active', nextScope === 'crawled');
    document.getElementById('scopeWarehouseBtn')?.classList.toggle('active', nextScope === 'warehouse');
    document.getElementById('scopeSessionBtn')?.classList.toggle('active', nextScope === 'session');
    document.getElementById('scopeUncheckedBtn')?.classList.toggle('active', nextScope === 'unchecked');
    document.getElementById('scopeAllBtn')?.classList.toggle('active', nextScope === 'all');
    currentOffset = 0;
  }

  document.getElementById('scopeCrawledBtn')?.addEventListener('click', () => {
    setScope('crawled');
    selectedProductIds.clear();
    loadProducts();
  });
  document.getElementById('scopeWarehouseBtn')?.addEventListener('click', () => {
    setScope('warehouse');
    selectedProductIds.clear();
    loadProducts();
  });
  document.getElementById('scopeSessionBtn')?.addEventListener('click', () => {
    setScope('session');
    selectedProductIds.clear();
    loadProducts();
  });
  document.getElementById('scopeUncheckedBtn')?.addEventListener('click', () => {
    setScope('unchecked');
    selectedProductIds.clear();
    loadProducts();
  });
  document.getElementById('scopeAllBtn')?.addEventListener('click', () => {
    setScope('all');
    selectedProductIds.clear();
    loadProducts();
  });

  function buildFilterParams() {
    const p = new URLSearchParams();
    // Tab 1 strictly shows products NOT yet pushed to KHO (`in_warehouse = 0`);
    // once pushed to KHO, they disappear immediately from Tab 1 and live in Tab 2 (`KHO`).
    p.set('warehouse_state', 'crawled');
    if (viewScope === 'session') {
      p.set('campaign_id', sessionRunId && sessionItemCount > 0 ? sessionRunId : '__EMPTY__');
    }

    if (document.getElementById('fExcludeGiftsChk')?.checked) {
      p.set('exclude_gifts', '1');
    }
    if (document.getElementById('fHideExportedChk')?.checked) {
      p.set('hide_exported', '1');
    }

    const preset = document.getElementById('fCommPreset').value;
    if (preset === 'ok') p.set('comm_status', 'ok');
    else if (preset === 'zero') p.set('comm_status', 'zero');
    else if (preset === 'xtra') p.set('only_xtra', '1');
    else if (preset.startsWith('rate')) p.set('min_comm_rate', preset.replace('rate', ''));

    const minMoney = document.getElementById('fMinMoney').value.trim();
    if (minMoney) p.set('min_comm_money', minMoney);

    const minSold = document.getElementById('fMinSold').value.trim();
    if (minSold) p.set('min_sold', minSold);

    const minPrice = document.getElementById('fMinPrice')?.value.trim();
    if (minPrice) p.set('min_price', minPrice);

    const maxPrice = document.getElementById('fMaxPrice')?.value.trim();
    if (maxPrice) p.set('max_price', maxPrice);

    const excludeWords = document.getElementById('fExcludeWords')?.value.trim();
    if (excludeWords) p.set('exclude_words', excludeWords);

    const imgF = document.getElementById('fImgFilter')?.value || 'all';
    if (imgF && imgF !== 'all') {
      p.set('img_filter', imgF);
    } else if (viewScope === 'unchecked') {
      p.set('img_filter', 'unchecked');
    }

    const q = document.getElementById('fQuery').value.trim();
    if (q) p.set('q', q);

    p.set('sort', document.getElementById('fSort').value || 'comm_money');
    p.set('limit', String(PAGE_SIZE));
    p.set('offset', String(currentOffset));
    return p;
  }

  async function loadProducts() {
    if (!document.getElementById('productsTbody')) return;
    if (productsAbortCtrl) productsAbortCtrl.abort();
    productsAbortCtrl = new AbortController();
    const params = buildFilterParams();
    let data;
    try {
      data = await api('/api/products?' + params.toString(), { signal: productsAbortCtrl.signal });
    } catch (e) {
      if (e.name === 'AbortError') return;
      throw e;
    }
    currentTotal = data.total;
    currentRowsCache = data.rows || [];

    document.getElementById('prodCountLabel').textContent = `Hiển thị ${currentRowsCache.length} / ${currentTotal.toLocaleString()} sản phẩm`;
    const pageNum = Math.floor(currentOffset / PAGE_SIZE) + 1;
    const maxPage = Math.max(1, Math.ceil(currentTotal / PAGE_SIZE));
    document.getElementById('pageInfo').textContent = `Trang ${pageNum} / ${maxPage}`;
    document.getElementById('prevPageBtn').disabled = currentOffset <= 0;
    document.getElementById('nextPageBtn').disabled = currentOffset + PAGE_SIZE >= currentTotal;

    const tbody = document.getElementById('productsTbody');
    if (!currentRowsCache.length) {
      let emptyMsg = 'Không có sản phẩm khớp điều kiện lọc.';
      if (viewScope === 'session' && !sessionItemCount) {
        emptyMsg = 'Chưa chạy đợt cào từ khoá nào trong phiên này. Nhập từ khoá ở trên rồi bấm Cào.';
      } else if (viewScope === 'session' && sessionItemCount > 0 && document.getElementById('fImgFilter')?.value === 'checked') {
        emptyMsg = `🖼️ Đang tự động cào ảnh cho ${sessionItemCount.toLocaleString()} SP có hoa hồng — sản phẩm có đủ ảnh sẽ tự hiện tại đây ngay sau vài giây...`;
      } else if (viewScope === 'crawled') {
        emptyMsg = 'Chưa có sản phẩm mới cào nào đang chờ đẩy vào kho. Hãy cào thêm từ khoá ở trên hoặc xem tab "📦 Đã Đẩy Vào Kho".';
      } else if (viewScope === 'warehouse') {
        emptyMsg = 'Kho chưa có sản phẩm nào khớp bộ lọc. Hãy tích chọn SP ở tab "📥 SP Đã Cào" rồi bấm "📦 Đẩy Vào Kho".';
      }
      tbody.innerHTML = `<tr><td colspan="9" style="text-align:center;color:var(--muted);padding:28px;">${emptyMsg}</td></tr>`;
      syncProductSelectionUI();
      return;
    }

    lastClickedProdIdx = -1;
    tbody.innerHTML = currentRowsCache
      .map((r, idx) => {
        const isZero = r.commission_status === 'zero' || (r.commission_rate !== null && Number(r.commission_rate) === 0);
        const isChecked = selectedProductIds.has(String(r.item_id));
        const rowCls = [isZero ? 'row-zero-comm' : '', isChecked ? 'row-selected' : ''].filter(Boolean).join(' ');

        let commRateCell = `<span class="badge badge-gray">${esc(r.commission_status)}</span>`;
        let commMoneyCell = `<span class="muted">—</span>`;
        if (r.commission_status === 'ok' && Number(r.commission_rate) > 0) {
          const xtraBadge =
            Number(r.seller_commission_rate) > 0
              ? ` <span class="badge badge-orange" title="Hoa hồng thưởng thêm từ Shop">+${Number(r.seller_commission_rate).toFixed(1)}% Xtra</span>`
              : '';
          const splitNote =
            Number(r.shopee_commission_rate) > 0 || Number(r.seller_commission_rate) > 0
              ? `<div class="prod-sub">Sàn ${Number(r.shopee_commission_rate || 0).toFixed(1)}% + Xtra ${Number(r.seller_commission_rate || 0).toFixed(1)}%</div>`
              : '';
          commRateCell = `
            <div><span class="badge badge-green">${Number(r.commission_rate).toFixed(1)}%</span>${xtraBadge}</div>
            ${splitNote}
          `;
          commMoneyCell = `
            <div><strong class="text-green" style="font-size:14.5px;">${fmtSgd(resolveCommMoney(r))}</strong></div>
            <div class="prod-sub">EV 30d: ${fmtSgd(r.commission_ev_30d)}</div>
          `;
        } else if (isZero) {
          commRateCell = `<span class="badge badge-red">0% — Không Hoa Hồng</span>`;
          commMoneyCell = `<span class="muted">S$ 0.00</span>`;
        } else if (r.commission_status === 'miss') {
          commRateCell = `<span class="badge badge-orange">Chưa khớp tên</span>`;
        }

        const thumb = r.image_url
          ? `<img class="prod-thumb" src="${esc(r.image_url)}" alt="" loading="lazy" />`
          : '';
        const whStateBadge = '';
        const exportedBadge =
          Number(r.exported_at) > 0
            ? ` · <span class="badge-exported" title="Đã xuất Excel (${Number(r.export_count || 1)} lần)">✓ Đã xuất</span>`
            : '';
        const imgCountBadge =
          r.images_count !== null && r.images_count !== undefined && r.images_count !== ''
            ? ` · <button type="button" class="img-count-pill prod-open-media" data-id="${esc(r.item_id)}" style="font-size:10.5px;padding:1px 7px;" title="Bấm xem toàn bộ ảnh & mô tả sản phẩm">🖼️ ${Number(r.images_count)} ảnh</button>`
            : '';

        return `<tr class="${rowCls}" data-item-id="${esc(r.item_id)}">
          <td style="text-align:center;">
            <input type="checkbox" class="prod-row-chk" data-id="${esc(r.item_id)}" data-idx="${idx}" ${isChecked ? 'checked' : ''} />
          </td>
          <td class="mono muted">${currentOffset + idx + 1}</td>
          <td>
            <div class="prod-cell">
              ${thumb}
              <div>
                <a class="prod-title" href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.name || r.item_id)}</a>
                <div class="prod-sub">&#9733; ${Number(r.rating_star || 0).toFixed(1)} (${Number(r.rating_count || 0).toLocaleString()} ĐG)${whStateBadge}${exportedBadge}${imgCountBadge}</div>
              </div>
            </div>
          </td>
          <td>
            <div class="mono">${esc(r.item_id)}</div>
            <div class="prod-sub">Shop: ${esc(r.shop_name || r.shop_id || '—')}</div>
          </td>
          <td><strong>${fmtSgd(r.price)}</strong></td>
          <td>
            <strong>${Number(r.sold_30d || 0).toLocaleString()}</strong>
            <div class="prod-sub">Tổng: ${Number(r.historical_sold || 0).toLocaleString()}</div>
          </td>
          <td>${commRateCell}</td>
          <td>${commMoneyCell}</td>
          <td>
            <div class="btn-group">
              <a class="btn btn-ghost btn-xs" style="text-decoration:none;" href="${esc(r.url)}" target="_blank" rel="noopener">Link SP</a>
              ${
                Number(r.images_count) > 0
                  ? `<button type="button" class="btn btn-primary btn-xs prod-open-media" data-id="${esc(r.item_id)}" title="Xem toàn bộ ảnh & copy link ảnh">🖼️ ${Number(r.images_count)} ảnh</button>`
                  : `<span class="badge badge-gray" style="font-size:10.5px;">Chưa ảnh</span>`
              }
              ${
                r.offer_link
                  ? `<a class="btn btn-ghost btn-xs" style="text-decoration:none;" href="${esc(r.offer_link)}" target="_blank" rel="noopener">OfferLink</a>`
                  : ''
              }
              <button type="button" class="btn btn-danger btn-xs prod-del-one" data-id="${esc(r.item_id)}" title="Xoá sản phẩm này khỏi kho">✕</button>
            </div>
          </td>
        </tr>`;
      })
      .join('');

    // Bind row checkboxes with Shift+Click range selection!
    tbody.querySelectorAll('.prod-row-chk').forEach((chk) => {
      chk.addEventListener('click', (e) => {
        const idx = Number(chk.dataset.idx);
        const targetChecked = chk.checked;

        if (e.shiftKey && lastClickedProdIdx >= 0 && lastClickedProdIdx !== idx) {
          const from = Math.min(lastClickedProdIdx, idx);
          const to = Math.max(lastClickedProdIdx, idx);
          for (let i = from; i <= to; i++) {
            const rowItem = currentRowsCache[i];
            if (!rowItem) continue;
            const idStr = String(rowItem.item_id);
            if (targetChecked) selectedProductIds.add(idStr);
            else selectedProductIds.delete(idStr);
          }
          // Update visual checkbox state for range
          tbody.querySelectorAll('.prod-row-chk').forEach((c) => {
            const cId = String(c.dataset.id);
            const on = selectedProductIds.has(cId);
            c.checked = on;
            c.closest('tr')?.classList.toggle('row-selected', on);
          });
        } else {
          const idStr = String(chk.dataset.id);
          if (targetChecked) selectedProductIds.add(idStr);
          else selectedProductIds.delete(idStr);
          chk.closest('tr')?.classList.toggle('row-selected', targetChecked);
        }

        lastClickedProdIdx = idx;
        syncProductSelectionUI();
      });
    });

    // Bind 1-click single row delete button & image gallery modal button
    tbody.querySelectorAll('.prod-open-media').forEach((btn) => {
      btn.addEventListener('click', () => openWarehouseProductMediaModal(btn.dataset.id));
    });
    tbody.querySelectorAll('.prod-del-one').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const idStr = String(btn.dataset.id);
        btn.disabled = true;
        await deleteProductsByIds([idStr]);
      });
    });

    syncProductSelectionUI();
  }

  function syncProductSelectionUI() {
    const count = selectedProductIds.size;
    const topDelBtn = document.getElementById('btnDeleteSelectedTop');
    if (topDelBtn) {
      topDelBtn.disabled = count === 0;
      topDelBtn.textContent = `🗑️ Xoá Đã Chọn (${count.toLocaleString()})`;
    }

    const selAllFilterBtn = document.getElementById('btnSelectAllFiltered');
    if (selAllFilterBtn) {
      const allFilteredChosen = currentTotal > 0 && count >= currentTotal;
      selAllFilterBtn.disabled = currentTotal === 0;
      selAllFilterBtn.textContent = allFilteredChosen
        ? `✓ Đã chọn hết (${currentTotal.toLocaleString()})`
        : `☑ Chọn hết đã lọc (${currentTotal.toLocaleString()})`;
    }

    const bar = document.getElementById('prodSelectionBar');
    if (bar) {
      bar.classList.toggle('hidden', count === 0);
      const isAllFiltered = currentTotal > 0 && count >= currentTotal;
      document.getElementById('prodSelCountText').textContent = isAllFiltered
        ? `✓ Đã tích chọn HẾT toàn bộ ${count.toLocaleString()} sản phẩm khớp bộ lọc (tất cả các trang)`
        : `Đã tích chọn: ${count.toLocaleString()} / ${currentTotal.toLocaleString()} sản phẩm đang lọc`;
      document.getElementById('btnDeleteSelectedBar').textContent = `🗑️ Xoá ${count.toLocaleString()} SP Đã Chọn`;
      const runImgBarBtn = document.getElementById('btnRunSelectedImgCheckBar');
      if (runImgBarBtn) runImgBarBtn.textContent = `➡️ Bước 3: Cào Ảnh ${count.toLocaleString()} SP Ngay`;
      const sendImgBarBtn = document.getElementById('btnSendSelectedToImgCheck');
      if (sendImgBarBtn) sendImgBarBtn.textContent = `🖼️ Đưa Sang Bước 3 (${count.toLocaleString()})`;
      document.getElementById('btnCopySelectedRawLinks').textContent = `📋 Copy ${count.toLocaleString()} Link SP`;
      document.getElementById('btnCopySelectedOffer').textContent = `🔗 Copy ${count.toLocaleString()} OfferLink`;

      const onlyPageBtn = document.getElementById('btnSelectOnlyPage50');
      const expandAllBtn = document.getElementById('btnExpandAllFiltered');
      if (onlyPageBtn) {
        onlyPageBtn.classList.toggle('hidden', !(isAllFiltered && currentTotal > currentRowsCache.length));
        onlyPageBtn.textContent = `Chỉ chọn ${currentRowsCache.length} SP trang này`;
      }
      if (expandAllBtn) {
        const showExpand = count > 0 && count < currentTotal;
        expandAllBtn.classList.toggle('hidden', !showExpand);
        expandAllBtn.textContent = `☑ Chọn hết tất cả ${currentTotal.toLocaleString()} SP đã lọc`;
      }
    }

    const pushLbl = document.getElementById('btnPushCurrentLabel');
    if (pushLbl) {
      pushLbl.textContent = count > 0 ? `Đẩy ${count.toLocaleString()} SP Đã Chọn Lên Sheet` : 'Đẩy Lên Google Sheets';
    }

    const copyOkBtn = document.getElementById('btnCopyOkLinks');
    const copyOffBtn = document.getElementById('btnCopyOfferLinks');
    if (copyOkBtn) {
      copyOkBtn.textContent = count > 0 ? `Copy Link Đã Chọn (${count.toLocaleString()})` : 'Copy Link SP (Chỉ CÓ HH)';
    }
    if (copyOffBtn) {
      copyOffBtn.textContent = count > 0 ? `Copy OfferLink Đã Chọn (${count.toLocaleString()})` : 'Copy OfferLink Rút Gọn';
    }
    const expSelBarBtn = document.getElementById('btnExportSelectedXlsxBar');
    if (expSelBarBtn) {
      expSelBarBtn.textContent = `📥 Xuất Excel ${count.toLocaleString()} SP Đã Chọn`;
    }
    const expUnifiedTopBtn = document.getElementById('btnUnifiedExportXlsx');
    if (expUnifiedTopBtn) {
      expUnifiedTopBtn.textContent =
        count > 0 ? `📥 Xuất Excel Đã Chọn (${count.toLocaleString()})` : '📥 Xuất Excel (Link + Ảnh)';
    }
    const pushWhTopBtn = document.getElementById('btnPushToWarehouseTop');
    if (pushWhTopBtn) pushWhTopBtn.classList.add('hidden');
    const pushWhBarBtn = document.getElementById('btnPushSelectedToWarehouseBar');
    if (pushWhBarBtn) {
      pushWhBarBtn.classList.remove('hidden');
      pushWhBarBtn.textContent = `📦 Đẩy ${count.toLocaleString()} SP sang KHO`;
    }
    const rmWhBarBtn = document.getElementById('btnRemoveFromWarehouseBar');
    if (rmWhBarBtn) rmWhBarBtn.classList.add('hidden');

    const runStep2ImgBtn = document.getElementById('btnRunImgCheckFromStep2');
    if (runStep2ImgBtn) {
      runStep2ImgBtn.textContent =
        count > 0
          ? `➡️ Bước 3: Cào Ảnh ${count.toLocaleString()} SP Đã Chọn`
          : `➡️ Bước 3: Cào Ảnh SP Đã Lọc (${currentTotal.toLocaleString()})`;
    }
    const topImgBtn = document.getElementById('btnTopSendToImgCheck');
    if (topImgBtn) {
      topImgBtn.textContent = count > 0 ? `🖼️ Đưa Sang Bước 3 (${count.toLocaleString()})` : '🖼️ Đưa Sang Bước 3';
    }

    const pageAllChk = document.getElementById('prodSelectAllPageChk');
    if (pageAllChk) {
      const allFilteredSelected = currentTotal > 0 && count >= currentTotal;
      const allPageSelected =
        currentRowsCache.length > 0 && currentRowsCache.every((r) => selectedProductIds.has(String(r.item_id)));
      const someSelected = count > 0;
      pageAllChk.checked = allFilteredSelected || (currentTotal <= currentRowsCache.length && allPageSelected);
      pageAllChk.indeterminate = !pageAllChk.checked && someSelected;
    }
  }

  async function selectAllFilteredAcrossPages() {
    if (currentTotal <= 0) return;
    const params = buildFilterParams();
    const res = await api('/api/products/ids?' + params.toString());
    const ids = Array.isArray(res.item_ids) ? res.item_ids : [];
    selectedProductIds.clear();
    for (const id of ids) selectedProductIds.add(String(id));
    document.querySelectorAll('#productsTbody .prod-row-chk').forEach((c) => {
      const on = selectedProductIds.has(String(c.dataset.id));
      c.checked = on;
      c.closest('tr')?.classList.toggle('row-selected', on);
    });
    syncProductSelectionUI();
  }

  function clearAllSelectedProducts() {
    selectedProductIds.clear();
    document.querySelectorAll('#productsTbody .prod-row-chk').forEach((c) => {
      c.checked = false;
      c.closest('tr')?.classList.remove('row-selected');
    });
    syncProductSelectionUI();
  }

  async function copySelectedProductLinks(preferOffer = true) {
    const ids = [...selectedProductIds];
    if (!ids.length) return;
    const fb = document.getElementById('copyFeedbackMsg');
    const res = await api('/api/products/links', {
      method: 'POST',
      body: JSON.stringify({ item_ids: ids, prefer_offer: preferOffer }),
    });
    const links = res.links || [];
    if (!links.length) {
      fb.textContent = 'Không tìm thấy link cho các sản phẩm đã chọn.';
      fb.className = 'status-msg text-orange';
      return;
    }
    await navigator.clipboard.writeText(links.join('\n'));
    fb.textContent = `✓ Đã copy toàn bộ ${links.length.toLocaleString()} ${preferOffer ? 'OfferLink / Link Affiliate' : 'Link Sản Phẩm'} đã chọn vào Clipboard!`;
    fb.className = 'status-msg text-green';
  }

  async function deleteProductsByIds(ids = []) {
    const clean = [...new Set(ids.map((x) => String(x || '').trim()).filter(Boolean))];
    if (!clean.length) return;
    const fb = document.getElementById('copyFeedbackMsg');
    try {
      const res = await api('/api/products/delete', {
        method: 'POST',
        body: JSON.stringify({ item_ids: clean }),
      });
      for (const id of clean) selectedProductIds.delete(id);
      if (viewScope === 'session' && sessionItemCount > 0) {
        sessionItemCount = Math.max(0, sessionItemCount - (Number(res.deletedCount) || clean.length));
        const scEl = document.getElementById('sessionCountSpan'); if (scEl) scEl.textContent = sessionItemCount.toLocaleString();
      }
      if (fb) { fb.textContent = `✓ Đã xoá ${Number(res.deletedCount || clean.length).toLocaleString()} sản phẩm đã chọn khỏi kho!`; fb.className = 'status-msg text-green'; }
      await Promise.all([loadProducts(), loadStats(), loadGoogleSheets()]);
    } catch (e) {
      if (fb) { fb.textContent = '✕ Lỗi khi xoá sản phẩm: ' + e.message; fb.className = 'status-msg text-red'; }
    }
  }

  // Header checkbox selects/unselects ALL filtered products across ALL pages!
  document.getElementById('prodSelectAllPageChk')?.addEventListener('change', async (e) => {
    if (e.target.checked) {
      await selectAllFilteredAcrossPages();
    } else {
      clearAllSelectedProducts();
    }
  });

  // Dedicated "Chọn hết đã lọc (N)" button in Filter Bar & Expand button in Selection Bar
  document.getElementById('btnSelectAllFiltered')?.addEventListener('click', async () => {
    if (currentTotal > 0 && selectedProductIds.size >= currentTotal) {
      clearAllSelectedProducts();
    } else {
      await selectAllFilteredAcrossPages();
    }
  });
  document.getElementById('btnExpandAllFiltered')?.addEventListener('click', selectAllFilteredAcrossPages);

  // Fallback option to select ONLY the 50 items on the current visible page
  document.getElementById('btnSelectOnlyPage50')?.addEventListener('click', () => {
    selectedProductIds.clear();
    for (const r of currentRowsCache) selectedProductIds.add(String(r.item_id));
    document.querySelectorAll('#productsTbody .prod-row-chk').forEach((c) => {
      c.checked = true;
      c.closest('tr')?.classList.toggle('row-selected', true);
    });
    syncProductSelectionUI();
  });

  async function moveProductsWarehouseState(inWarehouse = 1, onlySelected = false) {
    const fb = document.getElementById('copyFeedbackMsg');
    let ids = [...selectedProductIds];
    if (!ids.length && !onlySelected) {
      const idRes = await api('/api/products/ids?' + buildFilterParams().toString());
      ids = idRes.item_ids || [];
    }
    if (!ids.length) {
      if (fb) {
        fb.textContent = 'Chưa có sản phẩm nào để chuyển trạng thái kho.';
        fb.className = 'status-msg text-orange';
      }
      return;
    }
    try {
      const res = await api('/api/products/warehouse-move', {
        method: 'POST',
        body: JSON.stringify({ item_ids: ids, in_warehouse: inWarehouse }),
      });
      selectedProductIds.clear();
      if (fb) {
        fb.textContent =
          inWarehouse === 1
            ? `✓ Đã đẩy ${Number(res.updatedCount || ids.length).toLocaleString()} sản phẩm sang tab 📦 KHO!`
            : `✓ Đã rút ${Number(res.updatedCount || ids.length).toLocaleString()} sản phẩm khỏi KHO!`;
        fb.className = 'status-msg text-green';
      }
      await Promise.all([
        loadProducts(),
        loadWarehouseStats(),
        loadStats(),
        typeof loadFinalProducts === 'function' ? loadFinalProducts().catch(() => {}) : Promise.resolve(),
      ]);
    } catch (e) {
      if (fb) {
        fb.textContent = '✕ Lỗi chuyển trạng thái kho: ' + e.message;
        fb.className = 'status-msg text-red';
      }
    }
  }

  document.getElementById('btnPushToWarehouseTop')?.addEventListener('click', () => moveProductsWarehouseState(1, false));
  document.getElementById('btnPushSelectedToWarehouseBar')?.addEventListener('click', () => moveProductsWarehouseState(1, true));
  document.getElementById('btnRemoveFromWarehouseBar')?.addEventListener('click', () => moveProductsWarehouseState(0, true));

  document.getElementById('btnDeleteSelectedTop')?.addEventListener('click', () => {
    deleteProductsByIds([...selectedProductIds]);
  });
  document.getElementById('btnDeleteSelectedBar')?.addEventListener('click', () => {
    deleteProductsByIds([...selectedProductIds]);
  });
  document.getElementById('btnClearSelectedProds')?.addEventListener('click', clearAllSelectedProducts);
  document.getElementById('btnCopySelectedRawLinks')?.addEventListener('click', () => copySelectedProductLinks(false));
  document.getElementById('btnCopySelectedOffer')?.addEventListener('click', () => copySelectedProductLinks(true));

  // Clear previous selection automatically whenever filter criteria change so stale hidden rows aren't accidentally deleted!
  function resetOffsetAndSelectionForNewFilter() {
    currentOffset = 0;
    selectedProductIds.clear();
    loadProducts();
  }

  document.getElementById('fCommPreset')?.addEventListener('change', resetOffsetAndSelectionForNewFilter);
  document.getElementById('fExcludeGiftsChk')?.addEventListener('change', resetOffsetAndSelectionForNewFilter);
  document.getElementById('fHideExportedChk')?.addEventListener('change', resetOffsetAndSelectionForNewFilter);
  document.getElementById('fImgFilter')?.addEventListener('change', resetOffsetAndSelectionForNewFilter);

  // 1-Click Deal Filter Presets ("Kèo Ngon")
  const DEAL_PRESETS = {
    easy_order: { comm: 'rate10', minMoney: '', minPrice: '10', maxPrice: '80', minSold: '20', sort: 'comm_money' },
    high_money: { comm: 'xtra', minMoney: '3', minPrice: '', maxPrice: '', minSold: '', sort: 'comm_money' },
    hot_xtra: { comm: 'xtra', minMoney: '', minPrice: '', maxPrice: '', minSold: '50', sort: 'sold_30d' },
    sweet_spot: { comm: 'rate10', minMoney: '', minPrice: '15', maxPrice: '120', minSold: '10', sort: 'comm_money' },
  };
  let activeDealPreset = '';
  document.querySelectorAll('.deal-preset-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.preset || '';
      if (activeDealPreset === key) {
        activeDealPreset = '';
        document.querySelectorAll('.deal-preset-chip').forEach((b) => b.classList.remove('active'));
        document.getElementById('btnResetFilter')?.click();
        return;
      }
      const cfg = DEAL_PRESETS[key];
      if (!cfg) return;
      activeDealPreset = key;
      document.querySelectorAll('.deal-preset-chip').forEach((b) => b.classList.toggle('active', b.dataset.preset === key));
      document.getElementById('fCommPreset').value = cfg.comm;
      document.getElementById('fMinMoney').value = cfg.minMoney;
      if (document.getElementById('fMinPrice')) document.getElementById('fMinPrice').value = cfg.minPrice;
      if (document.getElementById('fMaxPrice')) document.getElementById('fMaxPrice').value = cfg.maxPrice;
      document.getElementById('fMinSold').value = cfg.minSold;
      document.getElementById('fSort').value = cfg.sort;
      if (document.getElementById('fExcludeGiftsChk')) document.getElementById('fExcludeGiftsChk').checked = true;
      resetOffsetAndSelectionForNewFilter();
    });
  });
  document.getElementById('fSort')?.addEventListener('change', () => {
    currentOffset = 0;
    loadProducts();
  });
  ['fMinMoney', 'fMinPrice', 'fMaxPrice', 'fMinSold', 'fExcludeWords', 'fQuery'].forEach((id) => {
    document.getElementById(id)?.addEventListener('input', () => {
      if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
      searchDebounceTimer = setTimeout(resetOffsetAndSelectionForNewFilter, 220);
    });
    if (id !== 'fQuery') {
      document.getElementById(id)?.addEventListener('change', resetOffsetAndSelectionForNewFilter);
    }
  });
  document.getElementById('btnApplyFilter')?.addEventListener('click', resetOffsetAndSelectionForNewFilter);
  document.getElementById('btnResetFilter')?.addEventListener('click', () => {
    activeDealPreset = '';
    document.querySelectorAll('.deal-preset-chip').forEach((b) => b.classList.remove('active'));
    document.getElementById('fCommPreset').value = 'ok';
    if (document.getElementById('fExcludeGiftsChk')) document.getElementById('fExcludeGiftsChk').checked = true;
    if (document.getElementById('fHideExportedChk')) document.getElementById('fHideExportedChk').checked = false;
    if (document.getElementById('fImgFilter')) document.getElementById('fImgFilter').value = 'checked';
    document.getElementById('fMinMoney').value = '';
    if (document.getElementById('fMinPrice')) document.getElementById('fMinPrice').value = '';
    if (document.getElementById('fMaxPrice')) document.getElementById('fMaxPrice').value = '';
    document.getElementById('fMinSold').value = '';
    if (document.getElementById('fExcludeWords')) document.getElementById('fExcludeWords').value = '';
    document.getElementById('fQuery').value = '';
    resetOffsetAndSelectionForNewFilter();
  });

  document.getElementById('prevPageBtn')?.addEventListener('click', () => {
    currentOffset = Math.max(0, currentOffset - PAGE_SIZE);
    loadProducts();
  });
  document.getElementById('nextPageBtn')?.addEventListener('click', () => {
    currentOffset += PAGE_SIZE;
    loadProducts();
  });

  document.getElementById('btnCopyOkLinks')?.addEventListener('click', async () => {
    if (selectedProductIds.size > 0) {
      return copySelectedProductLinks(false);
    }
    const p = buildFilterParams();
    p.set('comm_status', 'ok');
    p.set('limit', '50000');
    p.set('offset', '0');
    const data = await api('/api/products?' + p.toString());
    const links = (data.rows || []).map((r) => r.url).filter(Boolean);
    const fb = document.getElementById('copyFeedbackMsg');
    if (!links.length) {
      fb.textContent = 'Không có sản phẩm nào CÓ Hoa hồng trong danh sách đang xem.';
      fb.className = 'status-msg text-orange';
      return;
    }
    await navigator.clipboard.writeText(links.join('\n'));
    fb.textContent = `✓ Đã copy ${links.length.toLocaleString()} Link SP có Hoa hồng (> 0%) vào Clipboard!`;
    fb.className = 'status-msg text-green';
  });

  document.getElementById('btnCopyOfferLinks')?.addEventListener('click', async () => {
    if (selectedProductIds.size > 0) {
      return copySelectedProductLinks(true);
    }
    const p = buildFilterParams();
    p.set('comm_status', 'ok');
    p.set('limit', '50000');
    p.set('offset', '0');
    const data = await api('/api/products?' + p.toString());
    const links = (data.rows || []).map((r) => r.offer_link || r.url).filter(Boolean);
    const fb = document.getElementById('copyFeedbackMsg');
    if (!links.length) {
      fb.textContent = 'Chưa có OfferLink nào.';
      fb.className = 'status-msg text-orange';
      return;
    }
    await navigator.clipboard.writeText(links.join('\n'));
    fb.textContent = `✓ Đã copy ${links.length.toLocaleString()} OfferLink / Link Affiliate vào Clipboard!`;
    fb.className = 'status-msg text-green';
  });

  document.getElementById('btnExportCsv')?.addEventListener('click', () => {
    const params = appendWsParam(buildFilterParams());
    const k = keyInput.value.trim();
    if (k) params.set('key', k);
    window.open('/api/products/export.csv?' + params.toString(), '_blank');
  });

  async function exportSelectedProductsXlsx(ids) {
    const cleanIds = [...new Set((ids || []).map((x) => String(x).trim()).filter(Boolean))];
    const fb = document.getElementById('copyFeedbackMsg');
    if (!cleanIds.length) {
      if (fb) {
        fb.textContent = 'Chưa tích chọn sản phẩm nào để xuất Excel.';
        fb.className = 'status-msg text-orange';
      }
      return;
    }
    try {
      if (fb) {
        fb.textContent = `⏳ Đang tạo file Excel cho ${cleanIds.length.toLocaleString()} sản phẩm đã chọn...`;
        fb.className = 'status-msg';
      }
      const headers = { 'Content-Type': 'application/json' };
      const k = keyInput.value.trim();
      if (k) headers['X-API-Key'] = k;
      if (activeWorkspace && activeWorkspace !== 'default') headers['X-Workspace'] = activeWorkspace;
      const resp = await fetch('/api/warehouse/export-selected', {
        method: 'POST',
        headers,
        body: JSON.stringify({ item_ids: cleanIds, fmt: 'xlsx_6col' }),
      });
      if (!resp.ok) {
        let errMsg = `HTTP ${resp.status}`;
        try {
          const j = await resp.json();
          if (j?.error) errMsg = j.error;
        } catch (_) {}
        throw new Error(errMsg);
      }
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `sp-da-chon-${cleanIds.length}sp-${Date.now()}.xlsx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      if (fb) {
        fb.textContent = `✓ Đã xuất file Excel gồm ${cleanIds.length.toLocaleString()} sản phẩm đã chọn (đã gắn nhãn ✓ Đã xuất)!`;
        fb.className = 'status-msg text-green';
      }
      loadProducts().catch(() => {});
      if (typeof loadFinalProducts === 'function') loadFinalProducts().catch(() => {});
    } catch (e) {
      if (fb) {
        fb.textContent = '✕ Lỗi xuất Excel: ' + e.message;
        fb.className = 'status-msg text-red';
      }
    }
  }

  document.getElementById('btnExportSelectedXlsxBar')?.addEventListener('click', () => {
    exportSelectedProductsXlsx([...selectedProductIds]);
  });

  document.getElementById('btnUnifiedExportXlsx')?.addEventListener('click', () => {
    if (selectedProductIds.size > 0) {
      return exportSelectedProductsXlsx([...selectedProductIds]);
    }
    const p = appendWsParam(buildFilterParams());
    p.delete('limit');
    p.delete('offset');
    p.set('fmt', 'xlsx_6col');
    const k = keyInput.value.trim();
    if (k) p.set('key', k);
    window.location.href = '/api/warehouse/export?' + p.toString();
    setTimeout(() => loadProducts().catch(() => {}), 1400);
  });

  document.getElementById('btnStopUnifiedImg')?.addEventListener('click', () => {
    document.getElementById('btnImgStop')?.click();
  });

  // ==========================================================================
  // STATS & SECONDARY TABS (MUSE AI, WEBHOOKS, CHROME & PROXY PING)
  // ==========================================================================
  async function loadStats() {
    if (!document.getElementById('pillTotalDb')) return;
    try {
      const s = await api('/api/stats');
      document.getElementById('pillTotalDb').textContent = `Kho SG: ${s.productsTotal.toLocaleString()} SP (${s.commissionOk} có HH)`;
    } catch (_) {}
  }

  // Proxy Ping Checker
  document.getElementById('btnPingProxies').addEventListener('click', async () => {
    const box = document.getElementById('pingProxyResult');
    box.classList.remove('hidden');
    box.innerHTML = 'Đang kiểm tra kết nối Proxy tới shopee.sg...';
    try {
      const res = await api('/api/commission/ping-proxies', {
        method: 'POST',
        body: JSON.stringify({ proxies_text: document.getElementById('pingProxyInput').value }),
      });
      box.innerHTML = (res.results || [])
        .map(
          (r) =>
            `<div class="log-line ${r.ok ? 'text-green' : 'text-red'}"><code>${esc(r.normalized || r.proxy)}</code> → ${
              r.ok ? `LIVE (${r.latencyMs}ms · HTTP ${r.status})` : `LỖI (${esc(r.error || 'Dead')})`
            }</div>`
        )
        .join('');
    } catch (e) {
      box.innerHTML = `<div class="text-red">${esc(e.message)}</div>`;
    }
  });

  // ==========================================================================
  // MUSE AUTO-LOGIN BATCH (EXCEL .XLSX IMPORT / SAMPLE / MULTI-MAIL 6-DIGIT OTP)
  // ==========================================================================
  let cachedAlRows = [];
  let alPollTimer = null;
  let alStatusFilter = 'all'; // 'all' | 'logged_in' | 'pending'
  const revealedPasswords = new Set();

  document.getElementById('alToggleHeader').addEventListener('click', () => {
    const body = document.getElementById('alBody');
    const chev = document.getElementById('alChev');
    const hidden = body.classList.toggle('hidden');
    chev.textContent = hidden ? '▶' : '▼';
  });

  document.getElementById('btnToggleAlPaste').addEventListener('click', () => {
    document.getElementById('alQuickPasteBox').classList.toggle('hidden');
  });
  document.getElementById('btnAlClosePaste').addEventListener('click', () => {
    document.getElementById('alQuickPasteBox').classList.add('hidden');
  });

  document.getElementById('alStatusFilters').addEventListener('click', (e) => {
    const btn = e.target.closest('.al-sfilter');
    if (!btn) return;
    alStatusFilter = btn.dataset.alFilter || 'all';
    document.querySelectorAll('.al-sfilter').forEach((b) => b.classList.toggle('active', b === btn));
    renderMuseAutoLoginTable(cachedAlRows);
  });

  function isRowLoggedIn(r) {
    if (r.status === 'success') return true;
    const expectedProjId = ('proj_' + String(r.profileId || '').replace(/^proj_/, '')).toLowerCase();
    return cachedProjectMuseAccounts.some(
      (a) => a.id.toLowerCase() === expectedProjId && Number(a.cookie_count) > 0
    );
  }

  async function loadProjectMuseAccounts() {
    try {
      const data = await api('/api/muse/accounts?pool=project');
      cachedProjectMuseAccounts = data.accounts || [];
      renderLoggedInProfilesStrip();
      renderMuseAutoLoginTable(cachedAlRows);
    } catch (_) {}
  }

  function renderLoggedInProfilesStrip() {
    const badge = document.getElementById('alSavedAccBadge');
    const grid = document.getElementById('alLoggedInList');
    if (!badge || !grid) return;

    const loggedInAccs = cachedProjectMuseAccounts.filter((a) => Number(a.cookie_count) > 0 || a.status === 'logged_in');
    const runningCnt = loggedInAccs.filter((a) => a.is_running).length;
    badge.textContent = `${loggedInAccs.length} đã đăng nhập${runningCnt ? ` (${runningCnt} đang mở)` : ''}`;

    if (!loggedInAccs.length) {
      grid.innerHTML = `<div class="prod-sub" style="grid-column:1/-1;padding:4px 2px;">Chưa có tài khoản Dự Án Khác nào đăng nhập trong kho này (tài khoản Chat Bot Shopee SG đã được tách sang kho riêng ở tab bên cạnh).</div>`;
      return;
    }

    grid.innerHTML = loggedInAccs
      .map((a) => {
        const loginTime = a.last_login_at ? fmtTime(a.last_login_at) : '';
        return `<div class="al-acc-pill-card">
          <div style="min-width:0;">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <strong>${esc(a.name)}</strong>
              <span class="badge badge-green">✓ Đã đăng nhập (${Number(a.cookie_count) || 0} cookie)</span>
              <span class="badge ${a.is_running ? 'badge-blue' : 'badge-gray'}">${a.is_running ? 'Đang mở' : 'Đã lưu phiên'}</span>
            </div>
            <div class="prod-sub" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(a.muse_url)}${loginTime ? ` · ${esc(loginTime)}` : ''}</div>
          </div>
          <div class="btn-group" style="flex-shrink:0;">
            <button type="button" class="btn btn-ghost btn-xs al-acc-copyck" data-id="${esc(a.id)}">Copy Cookie</button>
            <button type="button" class="btn btn-ghost btn-xs al-acc-shot" data-id="${esc(a.id)}">Màn hình</button>
            <button type="button" class="btn btn-ghost btn-xs al-acc-win" data-id="${esc(a.id)}">Cửa sổ</button>
            <button type="button" class="btn btn-danger btn-xs al-acc-del" data-id="${esc(a.id)}">Xoá</button>
          </div>
        </div>`;
      })
      .join('');

    grid.querySelectorAll('.al-acc-copyck').forEach((b) =>
      b.addEventListener('click', async () => {
        try {
          const res = await api(`/api/muse/accounts/${encodeURIComponent(b.dataset.id)}/cookies`);
          await navigator.clipboard.writeText(res.cookies_json || '[]');
          const orig = b.textContent;
          b.textContent = '✓ Đã copy';
          setTimeout(() => { b.textContent = orig; }, 1400);
        } catch (_) {}
      })
    );
    grid.querySelectorAll('.al-acc-shot').forEach((b) =>
      b.addEventListener('click', async () => {
        try {
          b.disabled = true;
          const shot = await api(`/api/muse/accounts/${encodeURIComponent(b.dataset.id)}/screenshot`);
          showModal(
            `Màn hình Hồ sơ Dự Án: ${b.dataset.id}`,
            `<img src="data:${shot.mimeType || 'image/jpeg'};base64,${shot.dataBase64}" style="width:100%;border-radius:8px;" />`
          );
        } catch (e) {
          showModal('Không chụp được màn hình', `<p class="text-red">${esc(e.message)}</p>`);
        } finally {
          b.disabled = false;
        }
      })
    );
    grid.querySelectorAll('.al-acc-win').forEach((b) =>
      b.addEventListener('click', async () => {
        await api(`/api/muse/accounts/${encodeURIComponent(b.dataset.id)}/open`, {
          method: 'POST',
          body: JSON.stringify({ headless: false }),
        });
        loadProjectMuseAccounts();
        loadChromeFleet();
      })
    );
    grid.querySelectorAll('.al-acc-del').forEach((b) =>
      b.addEventListener('click', async () => {
        await api(`/api/muse/accounts/${encodeURIComponent(b.dataset.id)}`, { method: 'DELETE' });
        loadProjectMuseAccounts();
        loadChromeFleet();
      })
    );
  }

  function renderMuseAutoLoginTable(rows = []) {
    cachedAlRows = rows;
    const selCount = rows.filter((r) => r.selected !== false).length;
    document.getElementById('alCountBadge').textContent = `${selCount} đã chọn / ${rows.length} nick`;

    const loggedInRowsCount = rows.filter((r) => isRowLoggedIn(r)).length;
    const failedRowsCount = rows.filter((r) => r.status === 'failed').length;
    const pendingRowsCount = Math.max(0, rows.length - loggedInRowsCount - failedRowsCount);

    // Combine batch logged-in count + saved PROJECT accounts count (isolated from chatbot pool!)
    const savedProjectCount = cachedProjectMuseAccounts.filter((a) => Number(a.cookie_count) > 0 || a.status === 'logged_in').length;
    const totalEffectiveLoggedIn = Math.max(loggedInRowsCount, savedProjectCount);

    document.getElementById('alKpiTotal').textContent = `Trong bảng: ${rows.length} nick`;
    document.getElementById('alKpiLoggedIn').textContent = `✓ Đã đăng nhập được: ${totalEffectiveLoggedIn} nick`;
    document.getElementById('alKpiPending').textContent = `⏳ Chờ / Đang chạy: ${pendingRowsCount}`;
    document.getElementById('alKpiFailed').textContent = `✕ Lỗi / Chờ tay: ${failedRowsCount}`;

    const tbody = document.getElementById('alRowsTbody');
    const allChk = document.getElementById('alSelectAllChk');
    if (allChk) {
      allChk.checked = rows.length > 0 && selCount === rows.length;
      allChk.disabled = rows.length === 0;
    }

    const filteredRows = rows.filter((r) => {
      if (alStatusFilter === 'logged_in') return isRowLoggedIn(r);
      if (alStatusFilter === 'pending') return !isRowLoggedIn(r);
      return true;
    });

    if (!filteredRows.length) {
      tbody.innerHTML = `<tr>
        <td colspan="7" class="al-empty-cell">${
          rows.length === 0
            ? 'Bảng đang trống. Bấm "Nhập từ Excel..." để nạp danh sách tài khoản Muse.'
            : 'Không có dòng nào khớp bộ lọc trạng thái hiện tại.'
        }</td>
      </tr>`;
      renderLoggedInProfilesStrip();
      return;
    }

    tbody.innerHTML = filteredRows
      .map((r) => {
        const origIdx = rows.indexOf(r);
        const loggedIn = isRowLoggedIn(r);
        const stBadge =
          loggedIn
            ? 'badge-green'
            : r.status === 'failed'
            ? 'badge-red'
            : r.status === 'running' || r.status === 'waiting_verify'
            ? 'badge-orange'
            : 'badge-gray';

        const passShown = revealedPasswords.has(r.rowId);
        const passCellHtml = r.mailPassword
          ? `<span class="al-pass-toggle mono" data-pass-id="${esc(r.rowId)}" title="Bấm để hiện/ẩn mật khẩu">${
              passShown ? esc(r.mailPassword) : '••••••••'
            }</span>`
          : `<span class="muted">—</span>`;

        const inboxCellHtml =
          r.mailLink && /^https?:\/\//i.test(r.mailLink)
            ? `<a href="${esc(r.mailLink)}" target="_blank" class="prod-sub" style="color:var(--primary);word-break:break-all;">${esc(
                r.mailLink
              )}</a>`
            : `<span class="prod-sub">${esc(r.mailLink || (r.hasCookie ? 'Vào thẳng bằng Cookie' : 'Tự nhận diện hộp thư'))}</span>`;

        const statusLabel =
          r.status === 'success'
            ? r.statusNote || `✓ Đã đăng nhập (${r.harvestedCookieCount || ''} cookie)`
            : loggedIn && r.status === 'ready'
            ? '✓ Đã đăng nhập sẵn trên máy'
            : r.statusNote || r.status;

        return `<tr>
          <td><input type="checkbox" class="al-row-chk" data-id="${esc(r.rowId)}" ${r.selected !== false ? 'checked' : ''} /></td>
          <td class="muted">${origIdx + 1}</td>
          <td><strong>${esc(r.name)}</strong></td>
          <td class="mono">${esc(r.email || '—')}</td>
          <td>${passCellHtml}</td>
          <td style="max-width:220px;">${inboxCellHtml}</td>
          <td>
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <span class="badge ${stBadge}">${esc(statusLabel)}</span>
              ${
                r.hasCookie
                  ? `<button type="button" class="btn btn-ghost btn-xs al-copy-ck" data-idx="${origIdx}">Copy Cookie</button>`
                  : ''
              }
            </div>
          </td>
        </tr>`;
      })
      .join('');

    tbody.querySelectorAll('.al-pass-toggle').forEach((el) =>
      el.addEventListener('click', () => {
        const id = el.dataset.passId;
        if (revealedPasswords.has(id)) revealedPasswords.delete(id);
        else revealedPasswords.add(id);
        renderMuseAutoLoginTable(cachedAlRows);
      })
    );

    tbody.querySelectorAll('.al-row-chk').forEach((chk) =>
      chk.addEventListener('change', async () => {
        const res = await api('/api/muse/autologin/toggle-select', {
          method: 'POST',
          body: JSON.stringify({ rowId: chk.dataset.id, selected: chk.checked }),
        });
        renderMuseAutoLoginTable(res.rows || []);
      })
    );

    tbody.querySelectorAll('.al-copy-ck').forEach((btn) =>
      btn.addEventListener('click', async () => {
        const row = cachedAlRows[Number(btn.dataset.idx)];
        if (row && row.cookieRaw) {
          await navigator.clipboard.writeText(row.cookieRaw);
          const orig = btn.textContent;
          btn.textContent = '✓ Đã copy';
          setTimeout(() => { btn.textContent = orig; }, 1400);
        }
      })
    );

    renderLoggedInProfilesStrip();
  }

  document.getElementById('alSelectAllChk').addEventListener('change', async (e) => {
    const res = await api('/api/muse/autologin/toggle-select', {
      method: 'POST',
      body: JSON.stringify({ all: e.target.checked }),
    });
    renderMuseAutoLoginTable(res.rows || []);
  });

  function renderMuseAutoLoginState(st) {
    if (!st || st.status === 'idle') return;
    const box = document.getElementById('alProgressBox');
    box.classList.remove('hidden');

    const active = st.status === 'running' || st.status === 'paused_verify';
    document.getElementById('btnAlRunSelected').disabled = active;
    document.getElementById('btnAlStopRun').classList.toggle('hidden', !active);

    document.getElementById('alProgressTitle').textContent =
      st.status === 'paused_verify'
        ? `⏳ Đang chờ bạn giải màn xác minh trên Chrome [${st.currentNick}]...`
        : active
        ? `🚀 Đang tự đăng nhập nick [${st.currentNick || '...'}] (${st.done}/${st.total})`
        : `🏁 Đã kết thúc lượt Tự đăng nhập Muse`;

    document.getElementById('alProgressStats').textContent = `${st.done}/${st.total} nick · Cookie: ${st.cookieDirectOk} · OTP: ${st.otpMailOk} · Lỗi: ${st.failedCount}`;

    const banner = document.getElementById('alSummaryBanner');
    if (st.summaryText && !active) {
      banner.textContent = st.summaryText;
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }

    const logBox = document.getElementById('alLiveLog');
    logBox.innerHTML = (st.logs || [])
      .slice(-40)
      .map(
        (l) =>
          `<div class="log-line ${l.level === 'error' ? 'text-red' : l.level === 'warn' ? 'text-orange' : ''}">[${new Date(
            l.ts
          ).toLocaleTimeString('vi-VN', { hour12: false })}] ${esc(l.text)}</div>`
      )
      .join('');
    logBox.scrollTop = logBox.scrollHeight;
  }

  function startAlPolling() {
    if (alPollTimer) return;
    alPollTimer = setInterval(async () => {
      try {
        const res = await api('/api/muse/autologin/state');
        renderMuseAutoLoginTable(res.rows || []);
        renderMuseAutoLoginState(res.state);
        if (res.state.status !== 'running' && res.state.status !== 'paused_verify') {
          clearInterval(alPollTimer);
          alPollTimer = null;
          loadProjectMuseAccounts();
          loadChromeFleet();
        }
      } catch (_) {}
    }, 1800);
  }

  async function loadMuseAutoLogin() {
    try {
      const res = await api('/api/muse/autologin/rows');
      renderMuseAutoLoginTable(res.rows || []);
      if (res.state && res.state.status !== 'idle') {
        renderMuseAutoLoginState(res.state);
        if (res.state.status === 'running' || res.state.status === 'paused_verify') {
          startAlPolling();
        }
      }
    } catch (_) {}
  }

  // Excel / CSV File Import
  const alExcelInput = document.getElementById('alExcelFileInput');
  document.getElementById('btnAlImportExcel').addEventListener('click', () => alExcelInput.click());
  alExcelInput.addEventListener('change', () => {
    const file = alExcelInput.files && alExcelInput.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const dataUrl = String(reader.result || '');
        const base64 = dataUrl.includes(',') ? dataUrl.split(',')[1] : dataUrl;
        const res = await api('/api/muse/autologin/import', {
          method: 'POST',
          body: JSON.stringify({ fileName: file.name, fileBase64: base64 }),
        });
        renderMuseAutoLoginTable(res.rows || []);
        alExcelInput.value = '';
      } catch (e) {
        showModal('Lỗi Nhập File Excel', `<p class="text-red">${esc(e.message)}</p>`);
      }
    };
    reader.readAsDataURL(file);
  });

  // Quick Multi-line Paste Import
  document.getElementById('btnAlConfirmPaste').addEventListener('click', async () => {
    const inp = document.getElementById('alQuickPasteInput');
    const rawText = inp.value.trim();
    if (!rawText) return;
    try {
      const res = await api('/api/muse/autologin/import', {
        method: 'POST',
        body: JSON.stringify({ rawText }),
      });
      inp.value = '';
      document.getElementById('alQuickPasteBox').classList.add('hidden');
      renderMuseAutoLoginTable(res.rows || []);
    } catch (e) {
      showModal('Lỗi Nạp Danh Sách', `<p class="text-red">${esc(e.message)}</p>`);
    }
  });

  // Remove selected rows from table
  document.getElementById('btnAlRemoveRows').addEventListener('click', async () => {
    const selectedIds = cachedAlRows.filter((r) => r.selected !== false).map((r) => r.rowId);
    if (!selectedIds.length && !cachedAlRows.length) return;
    const res = await api('/api/muse/autologin/remove', {
      method: 'POST',
      body: JSON.stringify(selectedIds.length ? { rowIds: selectedIds } : { clearAll: true }),
    });
    renderMuseAutoLoginTable(res.rows || []);
  });

  // Start & Stop Batch Run
  document.getElementById('btnAlRunSelected').addEventListener('click', async () => {
    const selectedIds = cachedAlRows.filter((r) => r.selected !== false).map((r) => r.rowId);
    try {
      const res = await api('/api/muse/autologin/start', {
        method: 'POST',
        body: JSON.stringify({
          rowIds: selectedIds,
          museUrl: document.getElementById('alMuseUrl').value.trim(),
          concurrency: Number(document.getElementById('alConcurrency').value) || 1,
          delaySec: Number(document.getElementById('alDelaySec').value ?? 25),
          solveVerification: document.getElementById('alSolveVerify').checked,
          waitMinutes: Number(document.getElementById('alWaitMin').value) || 15,
        }),
      });
      renderMuseAutoLoginState(res.state);
      startAlPolling();
    } catch (e) {
      showModal('Chưa thể bắt đầu Tự đăng nhập Muse', `<p class="text-red">${esc(e.message)}</p>`);
    }
  });

  document.getElementById('btnAlStopRun').addEventListener('click', async () => {
    const res = await api('/api/muse/autologin/stop', { method: 'POST' });
    renderMuseAutoLoginState(res.state);
  });

  // Muse Cookie Accounts & Tasks
  async function loginMuseWithCookie(headlessMode) {
    const msg = document.getElementById('museAccMsg');
    msg.textContent = 'Đang bơm Cookie vào phiên Chrome Muse...';
    try {
      const res = await api('/api/muse/accounts/login', {
        method: 'POST',
        body: JSON.stringify({
          pool: 'chatbot',
          name: document.getElementById('maName').value.trim() || undefined,
          muse_url: document.getElementById('maUrl').value.trim() || undefined,
          cookie_raw: document.getElementById('maCookie').value,
          headless: headlessMode,
        }),
      });
      msg.textContent = `✓ Đã nạp ${res.injected.applied} cookie vào [${res.account.name}]`;
      msg.className = 'status-msg text-green';
      document.getElementById('maCookie').value = '';
      loadMuseAccounts();
      loadChromeFleet();
    } catch (e) {
      msg.textContent = '✕ ' + e.message;
      msg.className = 'status-msg text-red';
    }
  }
  document.getElementById('btnLoginMuseHeadless')?.addEventListener('click', () => loginMuseWithCookie(true));
  document.getElementById('btnLoginMuseWindow')?.addEventListener('click', () => loginMuseWithCookie(false));

  async function loadMuseAccounts() {
    const data = await api('/api/muse/accounts?pool=chatbot');
    cachedMuseAccounts = data.accounts || [];
    const sel = document.getElementById('mDispatchAccount');
    if (sel) {
      sel.innerHTML =
        `<option value="">Chỉ xếp vào Hàng đợi MCP</option>` +
        cachedMuseAccounts.map((a) => `<option value="${esc(a.id)}">Gửi vào: ${esc(a.name)}</option>`).join('');
    }

    // Sync Muse Chat Engine dropdown (DEFAULT directly to Web Muse.ai Cookie account!)
    const chatEngSel = document.getElementById('museChatEngineSelect');
    if (chatEngSel) {
      const prevVal = chatEngSel.value;
      chatEngSel.innerHTML =
        cachedMuseAccounts
          .map((a) => `<option value="web:${esc(a.id)}">🌐 Muse.ai Trực Tiếp: [${esc(a.name)}]</option>`)
          .join('') +
        `<option value="local">⚡ Gợi ý từ khoá nhanh (Offline)</option>`;
      if (prevVal && [...chatEngSel.options].some((o) => o.value === prevVal)) {
        chatEngSel.value = prevVal;
      } else if (cachedMuseAccounts.length > 0) {
        chatEngSel.value = `web:${cachedMuseAccounts[0].id}`;
      }
    }

    const screenAccSel = document.getElementById('museScreenAccSelect');
    const screenUrlInp = document.getElementById('museScreenUrlInput');
    if (screenAccSel) {
      const prevAcc = screenAccSel.value;
      screenAccSel.innerHTML = cachedMuseAccounts.length
        ? cachedMuseAccounts.map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('')
        : `<option value="">Chưa có TK Cookie</option>`;
      if (prevAcc && cachedMuseAccounts.some((a) => a.id === prevAcc)) {
        screenAccSel.value = prevAcc;
      }
      const curAcc = cachedMuseAccounts.find((a) => a.id === screenAccSel.value) || cachedMuseAccounts[0];
      if (curAcc && screenUrlInp && !screenUrlInp.dataset.dirty) {
        screenUrlInp.value = curAcc.muse_url || 'https://www.meta.ai';
      }
    }

    const box = document.getElementById('museAccountsList');
    if (box) {
      box.innerHTML = cachedMuseAccounts.length
        ? cachedMuseAccounts
            .map(
              (a) => `<div class="list-item">
                <div><strong>${esc(a.name)}</strong> <span class="badge ${a.is_running ? 'badge-green' : 'badge-gray'}">${a.is_running ? 'Running' : 'Stopped'}</span><div class="prod-sub">${esc(a.muse_url)} · ${Number(a.cookie_count || 0)} cookie</div></div>
                <div class="btn-group">
                  <button class="btn btn-ghost btn-xs ma-shot" data-id="${esc(a.id)}">Xem Live</button>
                  <button class="btn btn-ghost btn-xs ma-win" data-id="${esc(a.id)}">Cửa sổ</button>
                  <button class="btn btn-danger btn-xs ma-del" data-id="${esc(a.id)}">Xoá</button>
                </div>
              </div>`
            )
            .join('')
        : `<div class="prod-sub">Chưa có tài khoản Cookie Muse nào. Dán Cookie bên dưới để kết nối <code>muse.ai</code>.</div>`;
      box.querySelectorAll('.ma-win').forEach((b) =>
        b.addEventListener('click', async () => {
          await api(`/api/muse/accounts/${encodeURIComponent(b.dataset.id)}/open`, { method: 'POST', body: JSON.stringify({ headless: false }) });
          loadMuseAccounts();
        })
      );
      box.querySelectorAll('.ma-del').forEach((b) =>
        b.addEventListener('click', async () => {
          await api(`/api/muse/accounts/${encodeURIComponent(b.dataset.id)}`, { method: 'DELETE' });
          loadMuseAccounts();
        })
      );
      box.querySelectorAll('.ma-shot').forEach((b) =>
        b.addEventListener('click', async () => {
          switchMuseRightView('screen');
          const screenSel = document.getElementById('museScreenAccSelect');
          if (screenSel) screenSel.value = b.dataset.id;
          await refreshMuseLiveScreen();
        })
      );
    }
    if (typeof syncStep1AccountDropdown === 'function') syncStep1AccountDropdown();
    if (typeof syncWhMuseAccountDropdown === 'function') syncWhMuseAccountDropdown();
  }

  // ==========================================================================
  // INTERACTIVE MUSE AI CHATBOT & LIVE WEB MUSE BROWSER SCREEN (IN WAREHOUSE)
  // ==========================================================================
  let museLiveTimer = null;
  let museScreenBusy = false;

  function formatChatMarkdown(raw) {
    return esc(raw)
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\*([^*\n]+)\*/g, '<em>$1</em>')
      .replace(/`([^`\n]+)`/g, '<code>$1</code>')
      .replace(/\n/g, '<br/>');
  }

  function switchMuseRightView(viewName) {
    document.querySelectorAll('.muse-vtab').forEach((b) => {
      b.classList.toggle('active', b.dataset.museView === viewName);
    });
    document.getElementById('museViewChat')?.classList.toggle('hidden', viewName !== 'chat');
    document.getElementById('museViewScreen')?.classList.toggle('hidden', viewName !== 'screen');
    document.getElementById('museViewCookie')?.classList.toggle('hidden', viewName !== 'cookie');
    if (viewName !== 'screen' && museLiveTimer) {
      stopMuseLiveStream();
    }
  }

  document.querySelectorAll('.muse-vtab').forEach((btn) => {
    btn.addEventListener('click', () => {
      switchMuseRightView(btn.dataset.museView);
      if (btn.dataset.museView === 'screen') {
        refreshMuseLiveScreen();
      }
    });
  });

  // ==========================================================================
  // DIRECT KEYWORD PUSH HELPER (MUSE CHAT / WEB MUSE -> TAB 1 KEYWORD SEARCH)
  // ==========================================================================
  let latestMuseKeywordsCache = [];

  const autoPushChk = document.getElementById('chkAutoPushMuseKws');
  if (autoPushChk) {
    autoPushChk.checked = localStorage.getItem('sg_auto_push_muse_kws') === '1';
    autoPushChk.addEventListener('change', () => {
      localStorage.setItem('sg_auto_push_muse_kws', autoPushChk.checked ? '1' : '0');
    });
  }

  function extractKeywordsClientFallback(rawText) {
    const out = [];
    const textStr = String(rawText || '').trim();
    if (!textStr || /^(?:you|bạn)\s*:/i.test(textStr)) return out;
    const ignore = /^(xin chào|khung chat này|chat thẳng|lấy hội thoại|gợi ý|nội dung trực tiếp|đã gửi|bấm|tìm kiếm|chats|today|connected|you\b|bạn muốn)/i;
    const lines = textStr
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (const line of lines) {
      if (!/^(?:\d{1,3}[.):-]|[-•*▪▸])\s+/.test(line)) continue;
      const clean = line
        .replace(/^\s*(?:\d{1,3}[.):-]|[-•*▪▸])\s+/, '')
        .replace(/\*+/g, '')
        .replace(/`+/g, '')
        .replace(/^["'“”]+|["'“”]+$/g, '')
        .split(/\s*[—–:]\s*/)[0]
        .trim();
      if (clean.length >= 2 && clean.length <= 58 && !/[?!.]$/.test(clean) && !ignore.test(clean) && clean.split(/\s+/).length <= 8) {
        if (!out.includes(clean)) out.push(clean);
      }
    }
    return out;
  }

  /**
   * Push an array of keywords directly into Tab 1 `#cKeywordsInput`!
   * @param {string[]} kws
   * @param {{ append?: boolean, switchTab?: boolean, startCrawl?: boolean, sourceLabel?: string }} opts
   */
  async function pushKeywordsToSearchTab(kws = [], opts = {}) {
    const clean = [...new Set((kws || []).map((s) => String(s || '').trim()).filter(Boolean))];
    if (!clean.length) {
      showModal('Chưa có từ khoá để đẩy', '<p>Chưa phát hiện danh sách từ khoá nào. Hãy yêu cầu Muse.ai liệt kê từ khoá hoặc bấm <strong>🔄 Đồng bộ từ Muse.ai</strong> trước nhé!</p>');
      return false;
    }

    latestMuseKeywordsCache = clean;

    if (opts.append && cKeywordsInput.value.trim()) {
      const existing = cKeywordsInput.value
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      cKeywordsInput.value = [...new Set([...existing, ...clean])].join('\n');
    } else {
      cKeywordsInput.value = clean.join('\n');
    }
    updateKeywordsCounter();

    const totalNow = cKeywordsInput.value.split(/\r?\n/).filter((s) => s.trim()).length;
    const msgText = opts.append
      ? `✓ Đã cộng nối thêm ${clean.length} từ khoá từ ${opts.sourceLabel || 'Muse AI'} (Tổng ô Tìm kiếm Tab 1 hiện có: ${totalNow} từ khoá)`
      : `✓ Đã đẩy thẳng ${clean.length} từ khoá từ ${opts.sourceLabel || 'Muse AI'} sang ô Tìm kiếm Từ khoá!`;

    const tab1Notice = document.getElementById('cKwPushNotice');
    if (tab1Notice) {
      tab1Notice.textContent = msgText;
      tab1Notice.classList.remove('hidden');
      setTimeout(() => tab1Notice.classList.add('hidden'), 8000);
    }

    const chatToast = document.getElementById('museChatPushToast');
    if (chatToast) {
      chatToast.textContent = msgText;
      chatToast.classList.remove('hidden');
      setTimeout(() => chatToast.classList.add('hidden'), 6500);
    }

    if (opts.switchTab !== false) {
      document.getElementById('navStep1Keywords')?.click();
      cKeywordsInput.classList.add('kw-flash-ring');
      (document.getElementById('sec-search') || cKeywordsInput).scrollIntoView({ behavior: 'smooth', block: 'start' });
      cKeywordsInput.focus({ preventScroll: true });
      setTimeout(() => cKeywordsInput.classList.remove('kw-flash-ring'), 1800);
    }

    if (opts.startCrawl) {
      await launchCommissionRun();
    }
    return true;
  }

  // Button right on Tab 1 above #cKeywordsInput: Pull directly from live Muse.ai!
  document.getElementById('btnPullKwsFromMuseOnTab1')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = '⏳ Đang hút từ Muse.ai...';
    try {
      const accId = cachedMuseAccounts[0]?.id || '';
      if (accId) {
        const dom = await api(`/api/muse/accounts/${encodeURIComponent(accId)}/dom-data`);
        if (Array.isArray(dom.keywords) && dom.keywords.length) {
          await pushKeywordsToSearchTab(dom.keywords, { append: false, switchTab: true, sourceLabel: `Muse.ai [${accId}]` });
          return;
        }
      }
      if (latestMuseKeywordsCache.length) {
        await pushKeywordsToSearchTab(latestMuseKeywordsCache, { append: false, switchTab: true, sourceLabel: 'Bước 1 (Muse.ai)' });
        return;
      }
      document.getElementById('navStep1Keywords')?.click();
    } catch (err) {
      showModal('Không lấy được từ khoá từ Muse.ai', `<p class="text-red">${esc(err.message)}</p>`);
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  });

  // ==========================================================================
  // BƯỚC 1 / 5: TÌM TỪ KHOÁ VỚI CHAT BOT MUSE.AI -> ĐẨY SANG BƯỚC 2
  // ==========================================================================
  const s1StagingInput = document.getElementById('s1StagingKeywords');
  const s1StagingBadge = document.getElementById('s1StagingCountBadge');

  function updateS1StagingCount() {
    if (!s1StagingInput || !s1StagingBadge) return;
    const kws = s1StagingInput.value
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    s1StagingBadge.textContent = `${kws.length} từ khoá`;
  }
  s1StagingInput?.addEventListener('input', updateS1StagingCount);

  function fillStep1StagingKeywords(kws = []) {
    const clean = [...new Set((kws || []).map((s) => String(s || '').trim()).filter(Boolean))];
    if (!clean.length || !s1StagingInput) return;
    latestMuseKeywordsCache = clean;
    s1StagingInput.value = clean.join('\n');
    updateS1StagingCount();
  }

  document.getElementById('btnS1DedupStaging')?.addEventListener('click', () => {
    if (s1StagingInput) dedupMultiline(s1StagingInput);
  });
  document.getElementById('btnS1ClearStaging')?.addEventListener('click', () => {
    if (s1StagingInput) {
      s1StagingInput.value = '';
      updateS1StagingCount();
    }
  });

  function getStep1StagingList() {
    const fromBox = (s1StagingInput?.value || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    return fromBox.length ? fromBox : latestMuseKeywordsCache;
  }

  function scrollToWorkspaceSection(sectionId) {
    const mainPane = document.getElementById('tab-step1-keywords');
    if (mainPane && !mainPane.classList.contains('active')) {
      document.getElementById('navStep1Keywords')?.click();
    }
    const target = document.getElementById(sectionId);
    if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  document.getElementById('btnJumpSecKeywords')?.addEventListener('click', () => scrollToWorkspaceSection('sec-keywords'));
  document.getElementById('btnJumpSecImgCheck')?.addEventListener('click', () => scrollToWorkspaceSection('sec-image-check'));
  document.getElementById('btnJumpToFinalTop')?.addEventListener('click', () => {
    document.getElementById('navStep5Final')?.click();
  });

  document.getElementById('btnS1PushToStep2')?.addEventListener('click', () => {
    pushKeywordsToSearchTab(getStep1StagingList(), { append: false, switchTab: true, sourceLabel: 'Phần 1 (Muse API)' });
  });
  document.getElementById('btnS1BannerToStep2')?.addEventListener('click', () => {
    scrollToWorkspaceSection('sec-search');
  });
  document.getElementById('btnS1PushAndRunStep2')?.addEventListener('click', () => {
    pushKeywordsToSearchTab(getStep1StagingList(), { append: false, switchTab: true, startCrawl: true, sourceLabel: 'Phần 1 (Muse API)' });
  });
  document.getElementById('btnStep2BackToStep1')?.addEventListener('click', () => {
    scrollToWorkspaceSection('sec-keywords');
  });

  function syncStep1AccountDropdown() {
    const sel = document.getElementById('s1AccountSelect');
    if (!sel) return;
    const prev = sel.value;
    if (cachedMuseAccounts.length > 0) {
      sel.innerHTML = cachedMuseAccounts
        .map((a) => `<option value="${esc(a.id)}">🌐 Muse.ai [${esc(a.name)}]</option>`)
        .join('');
      if (prev && cachedMuseAccounts.some((a) => a.id === prev)) sel.value = prev;
    } else {
      sel.innerHTML = `<option value="">⚡ Gợi ý nhanh (Chưa nạp Cookie)</option>`;
    }
  }

  function renderStep1ChatMessages(messages = []) {
    const box = document.getElementById('s1ChatMessages');
    if (!box) return;

    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.role !== 'user') {
        const kws =
          Array.isArray(m.actions?.keywords) && m.actions.keywords.length
            ? m.actions.keywords
            : m.id !== 'mmsg_welcome'
            ? extractKeywordsClientFallback(m.text)
            : [];
        if (kws.length) {
          if (!s1StagingInput?.value.trim()) fillStep1StagingKeywords(kws);
          else latestMuseKeywordsCache = kws;
          break;
        }
      }
    }

    box.innerHTML = messages
      .map((m) => {
        const isUser = m.role === 'user';
        const who = isUser ? 'Bạn' : esc(m.source || 'Muse.ai');
        const tStr = new Date(Number(m.ts) || Date.now()).toLocaleTimeString('vi-VN', {
          hour: '2-digit',
          minute: '2-digit',
        });
        let actionsHtml = '';
        if (!isUser) {
          const act = m.actions || {};
          const kws =
            Array.isArray(act.keywords) && act.keywords.length
              ? act.keywords
              : m.id !== 'mmsg_welcome'
              ? extractKeywordsClientFallback(m.text)
              : [];
          if (kws.length > 0) {
            const kwAttr = esc(JSON.stringify(kws));
            actionsHtml = `<div class="wh-msg-actions">
              <button type="button" class="btn btn-primary btn-xs s1-act-push" data-kws="${kwAttr}">➡️ Bước 2: Đẩy Sang Tìm Kiếm SP (${kws.length} từ)</button>
              <button type="button" class="btn btn-ghost btn-xs s1-act-run" data-kws="${kwAttr}">🚀 Đẩy Sang &amp; Chạy Tìm Kiếm Luôn</button>
              <button type="button" class="btn btn-ghost btn-xs s1-act-append" data-kws="${kwAttr}">➕ Cộng thêm</button>
              <button type="button" class="btn btn-ghost btn-xs s1-act-copy" data-kws="${kwAttr}">📋 Copy</button>
            </div>`;
          }
        }
        return `<div class="wh-msg ${isUser ? 'wh-msg-user' : 'wh-msg-assistant'}">
          <div class="wh-msg-meta">${who} · ${tStr}</div>
          <div class="wh-msg-bubble">${formatChatMarkdown(m.text || '')}${actionsHtml}</div>
        </div>`;
      })
      .join('');

    box.scrollTop = box.scrollHeight;

    box.querySelectorAll('.s1-act-push').forEach((btn) => {
      btn.addEventListener('click', () => {
        const kws = JSON.parse(btn.dataset.kws || '[]');
        fillStep1StagingKeywords(kws);
        pushKeywordsToSearchTab(kws, { append: false, switchTab: true, sourceLabel: 'Bước 1 (Muse.ai)' });
      });
    });
    box.querySelectorAll('.s1-act-run').forEach((btn) => {
      btn.addEventListener('click', () => {
        const kws = JSON.parse(btn.dataset.kws || '[]');
        fillStep1StagingKeywords(kws);
        pushKeywordsToSearchTab(kws, { append: false, switchTab: true, startCrawl: true, sourceLabel: 'Bước 1 (Muse.ai)' });
      });
    });
    box.querySelectorAll('.s1-act-append').forEach((btn) => {
      btn.addEventListener('click', () => {
        const kws = JSON.parse(btn.dataset.kws || '[]');
        pushKeywordsToSearchTab(kws, { append: true, switchTab: false, sourceLabel: 'Bước 1 (Muse.ai)' });
      });
    });
    box.querySelectorAll('.s1-act-copy').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const kws = JSON.parse(btn.dataset.kws || '[]');
        await navigator.clipboard.writeText(kws.join('\n'));
        const orig = btn.textContent;
        btn.textContent = '✓ Đã Copy!';
        setTimeout(() => { btn.textContent = orig; }, 1300);
      });
    });
  }

  function syncStep1EngineUI() {
    const mode = document.getElementById('s1EngineMode')?.value || 'muse_api';
    const isWeb = mode === 'web_cdp';
    document.getElementById('s1AccountSelect')?.classList.toggle('hidden', !isWeb);
    document.getElementById('btnS1SyncWebMuse')?.classList.toggle('hidden', !isWeb);
    document.getElementById('s1MuseApiPill')?.classList.toggle('hidden', mode !== 'muse_api');
  }
  document.getElementById('s1EngineMode')?.addEventListener('change', syncStep1EngineUI);

  async function loadMuseApiConfig() {
    try {
      const res = await api('/api/muse/api-config');
      const cfg = res.config || {};
      const urlEl = document.getElementById('museApiBaseUrl');
      const keyEl = document.getElementById('museApiKey');
      const modEl = document.getElementById('museApiModel');
      const pill = document.getElementById('s1MuseApiPill');
      const badge = document.getElementById('museApiBadge');
      const msg = document.getElementById('museApiStatusMsg');

      if (urlEl && cfg.base_url) urlEl.value = cfg.base_url;
      if (keyEl && cfg.api_key !== undefined) keyEl.value = cfg.api_key;
      if (modEl && cfg.model) modEl.value = cfg.model;
      if (pill) pill.textContent = `${cfg.base_url || 'http://127.0.0.1:18610'} · ${cfg.model || 'muse-spark'}`;

      if (badge && cfg.last_tested_at) {
        const ok = /Đã kết nối|tích hợp sẵn|Tự động đẩy|Đã kích hoạt|tự chuyển sang Muse/i.test(cfg.last_status || '');
        badge.textContent = ok ? 'Đã kết nối' : 'Chưa kết nối';
        badge.className = `badge ${ok ? 'badge-green' : 'badge-orange'}`;
        if (msg && cfg.last_status) {
          msg.textContent = (ok ? '✓ ' : '⚠️ ') + String(cfg.last_status).replace(/^[✓⚠️]\s*/, '');
          msg.className = `status-msg ${ok ? 'text-green' : 'text-orange'}`;
        }
      }
      syncStep1EngineUI();
      await loadBuiltinMuseState();
    } catch (_) {}
  }

  let museBuiltinLoginPoller = null;

  async function loadBuiltinMuseState() {
    try {
      const st = await api('/api/muse/builtin/state');
      const bBadge = document.getElementById('museBuiltinBadge');
      const bMsg = document.getElementById('museBuiltinStatusMsg');
      if (bBadge) {
        if (st.cookieCount > 0 && st.hasEssential) {
          bBadge.textContent = `✓ Muse Tích Hợp · ${st.cookieCount} cookie`;
          bBadge.className = 'badge badge-green';
        } else if (st.cookieCount > 0) {
          bBadge.textContent = `⚠️ Muse Tích Hợp · ${st.cookieCount} cookie`;
          bBadge.className = 'badge badge-orange';
        } else {
          bBadge.textContent = '✨ Muse Tích Hợp · Chưa nạp Cookie';
          bBadge.className = 'badge badge-blue';
        }
      }
      if (bMsg) {
        if (st.loginInProgress) {
          bMsg.textContent = '⏳ ' + (st.loginStatus || 'Đang chờ bạn đăng nhập trên cửa sổ Muse.ai...');
          bMsg.className = 'status-msg text-blue';
        } else if (st.lastStatus) {
          bMsg.textContent = st.lastStatus;
          bMsg.className = `status-msg ${st.cookieCount > 0 && st.hasEssential ? 'text-green' : 'muted'}`;
        }
      }
      if (!st.loginInProgress && museBuiltinLoginPoller) {
        clearInterval(museBuiltinLoginPoller);
        museBuiltinLoginPoller = null;
      }
    } catch (_) {}
  }

  document.getElementById('btnMuseBuiltinActivate')?.addEventListener('click', async () => {
    const msg = document.getElementById('museApiStatusMsg');
    try {
      const res = await api('/api/muse/builtin/activate', { method: 'POST', body: JSON.stringify({}) });
      await loadMuseApiConfig();
      if (msg) {
        msg.textContent = `✓ Đã tự động gắn Muse AI tích hợp (${res.endpointUrl}) & API Key!`;
        msg.className = 'status-msg text-green';
      }
    } catch (e) {
      if (msg) { msg.textContent = '✕ ' + e.message; msg.className = 'status-msg text-red'; }
    }
  });

  document.getElementById('btnMuseBuiltinLogin')?.addEventListener('click', async () => {
    const bMsg = document.getElementById('museBuiltinStatusMsg');
    try {
      const res = await api('/api/muse/builtin/browser-login', { method: 'POST', body: JSON.stringify({}) });
      if (bMsg) {
        bMsg.textContent = '⏳ ' + (res.status || 'Đã mở cửa sổ Muse.ai — hãy đăng nhập, App sẽ tự bắt Cookie!');
        bMsg.className = 'status-msg text-blue';
      }
      if (museBuiltinLoginPoller) clearInterval(museBuiltinLoginPoller);
      museBuiltinLoginPoller = setInterval(async () => {
        await loadBuiltinMuseState();
        await loadMuseApiConfig();
      }, 2000);
    } catch (e) {
      if (bMsg) { bMsg.textContent = '✕ ' + e.message; bMsg.className = 'status-msg text-red'; }
    }
  });

  document.getElementById('btnMuseBuiltinSaveCookie')?.addEventListener('click', async () => {
    const inp = document.getElementById('museBuiltinCookieInput');
    const bMsg = document.getElementById('museBuiltinStatusMsg');
    const raw = (inp?.value || '').trim();
    if (!raw) {
      if (bMsg) { bMsg.textContent = '⚠️ Hãy dán chuỗi Cookie muse.ai trước khi lưu.'; bMsg.className = 'status-msg text-orange'; }
      return;
    }
    try {
      await api('/api/muse/builtin/cookies', { method: 'POST', body: JSON.stringify({ cookie_raw: raw }) });
      if (inp) inp.value = '';
      await loadMuseApiConfig();
      if (bMsg) {
        bMsg.textContent = '✓ Đã lưu Cookie Muse.ai & tự kích hoạt Muse AI tích hợp!';
        bMsg.className = 'status-msg text-green';
      }
    } catch (e) {
      if (bMsg) { bMsg.textContent = '✕ ' + e.message; bMsg.className = 'status-msg text-red'; }
    }
  });

  document.getElementById('btnMuseBuiltinClear')?.addEventListener('click', async () => {
    await api('/api/muse/builtin/clear', { method: 'POST', body: JSON.stringify({}) }).catch(() => {});
    await loadBuiltinMuseState();
  });

  document.getElementById('btnMuseExportPreset')?.addEventListener('click', async () => {
    const bMsg = document.getElementById('museBuiltinStatusMsg');
    try {
      const res = await api('/api/muse/builtin/export-preset', {
        method: 'POST',
        body: JSON.stringify({ include_shopee: true }),
      });
      if (bMsg) {
        bMsg.textContent = `✓ Đã xuất cấu hình chia sẻ (${res.cookieCount} cookie Muse + API) tại ${res.path}. Chạy build-portable-app.ps1 -IncludeTeamPreset để đóng gói cho Team!`;
        bMsg.className = 'status-msg text-green';
      }
    } catch (e) {
      if (bMsg) { bMsg.textContent = '✕ ' + e.message; bMsg.className = 'status-msg text-red'; }
    }
  });

  document.getElementById('chkShowMuseApiKey')?.addEventListener('change', (e) => {
    const el = document.getElementById('museApiKey');
    if (el) el.type = e.target.checked ? 'text' : 'password';
  });

  document.getElementById('btnSaveTestMuseApi')?.addEventListener('click', async () => {
    const btn = document.getElementById('btnSaveTestMuseApi');
    const msg = document.getElementById('museApiStatusMsg');
    const badge = document.getElementById('museApiBadge');
    const pill = document.getElementById('s1MuseApiPill');
    btn.disabled = true;
    if (msg) {
      msg.textContent = '⏳ Đang kiểm tra kết nối tới Muse2API...';
      msg.className = 'status-msg muted';
    }
    try {
      const res = await api('/api/muse/api-config/test', {
        method: 'POST',
        body: JSON.stringify({
          base_url: document.getElementById('museApiBaseUrl')?.value.trim() || 'http://127.0.0.1:18610',
          api_key: document.getElementById('museApiKey')?.value.trim() || '',
          model: document.getElementById('museApiModel')?.value.trim() || 'muse-spark',
        }),
      });
      const cfg = res.config || {};
      if (document.getElementById('museApiModel') && cfg.model) {
        document.getElementById('museApiModel').value = cfg.model;
      }
      if (pill) pill.textContent = `${cfg.base_url || 'http://127.0.0.1:18610'} · ${cfg.model || 'muse-spark'}`;
      if (res.ok) {
        if (badge) { badge.textContent = 'Đã kết nối'; badge.className = 'badge badge-green'; }
        if (msg) { msg.textContent = '✓ ' + (res.test?.message || 'Đã kết nối Muse2API!'); msg.className = 'status-msg text-green'; }
      } else {
        if (badge) { badge.textContent = 'Lỗi kết nối'; badge.className = 'badge badge-red'; }
        if (msg) { msg.textContent = '✕ ' + (res.test?.error || 'Không kết nối được Muse2API'); msg.className = 'status-msg text-red'; }
      }
    } catch (e) {
      if (badge) { badge.textContent = 'Lỗi kết nối'; badge.className = 'badge badge-red'; }
      if (msg) { msg.textContent = '✕ ' + e.message; msg.className = 'status-msg text-red'; }
    } finally {
      btn.disabled = false;
    }
  });

  async function loadStep1KeywordChat() {
    try {
      syncStep1AccountDropdown();
      await loadMuseApiConfig();
      const res = await api('/api/muse/chat');
      renderStep1ChatMessages(res.messages || []);
    } catch (_) {}
  }

  async function sendStep1KeywordChat(customPrompt = '') {
    const inp = document.getElementById('s1ChatInput');
    const btn = document.getElementById('btnS1ChatSend');
    const text = (customPrompt || inp?.value || '').trim();
    if (!text) return;
    if (!customPrompt && inp) inp.value = '';

    const mode = document.getElementById('s1EngineMode')?.value || 'muse_api';
    const accountId = document.getElementById('s1AccountSelect')?.value || '';

    const box = document.getElementById('s1ChatMessages');
    if (box) {
      const uDiv = document.createElement('div');
      uDiv.className = 'wh-msg wh-msg-user';
      uDiv.innerHTML = `<div class="wh-msg-meta">Bạn · vừa xong</div><div class="wh-msg-bubble">${formatChatMarkdown(text)}</div>`;
      box.appendChild(uDiv);

      const tDiv = document.createElement('div');
      tDiv.className = 'wh-msg wh-msg-assistant';
      const waitLabel =
        mode === 'muse_api'
          ? '🔌 Đang gọi Muse API (/v1/chat/completions) lấy danh sách từ khoá...'
          : mode === 'local'
          ? '⚡ Đang tạo danh sách từ khoá Shopee SG...'
          : '🌐 Đang kết nối Web Muse.ai lấy danh sách từ khoá...';
      tDiv.innerHTML = `<div class="wh-msg-meta">Muse API · đang tìm từ khoá...</div><div class="wh-msg-bubble muted">${waitLabel}</div>`;
      box.appendChild(tDiv);
      box.scrollTop = box.scrollHeight;
    }

    if (btn) btn.disabled = true;
    try {
      const res = await api('/api/muse/chat', {
        method: 'POST',
        body: JSON.stringify({
          message: text,
          mode,
          account_id: accountId,
        }),
      });
      const kws =
        Array.isArray(res.reply?.actions?.keywords) && res.reply.actions.keywords.length
          ? res.reply.actions.keywords
          : extractKeywordsClientFallback(res.reply?.text || '');
      if (kws.length > 0) {
        fillStep1StagingKeywords(kws);
        if (document.getElementById('chkAutoPushMuseKws')?.checked) {
          await pushKeywordsToSearchTab(kws, { append: false, switchTab: false, sourceLabel: 'Bước 1 (Muse API)' });
        }
      }
      renderStep1ChatMessages(res.messages || []);
    } catch (e) {
      showModal('Lỗi tìm từ khoá Muse API', `<p class="text-red">${esc(e.message)}</p>`);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  document.getElementById('btnS1ChatSend')?.addEventListener('click', () => sendStep1KeywordChat());
  document.getElementById('s1ChatInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendStep1KeywordChat();
    }
  });
  document.querySelectorAll('.s1-kw-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      if (chip.dataset.prompt) sendStep1KeywordChat(chip.dataset.prompt);
    });
  });
  document.getElementById('btnS1ClearChat')?.addEventListener('click', async () => {
    const res = await api('/api/muse/chat', { method: 'DELETE' });
    renderStep1ChatMessages(res.messages || []);
  });

  // Sync live Web Muse screen -> Step 1 Keyword Chat & Staging Box
  async function triggerSyncFromWebMuse() {
    const btn = document.getElementById('btnS1SyncWebMuse');
    const orig = btn ? btn.textContent : '🔄 Hút từ khoá từ Muse.ai';
    if (btn) {
      btn.disabled = true;
      btn.textContent = '⏳ Đang hút...';
    }
    try {
      const accountId = document.getElementById('s1AccountSelect')?.value || getSelectedScreenAccId();
      const res = await api('/api/muse/chat/sync-web', {
        method: 'POST',
        body: JSON.stringify({ account_id: accountId }),
      });
      switchMuseRightView('chat');
      if (Array.isArray(res.extractedKeywords) && res.extractedKeywords.length) {
        fillStep1StagingKeywords(res.extractedKeywords);
        if (document.getElementById('chkAutoPushMuseKws')?.checked) {
          await pushKeywordsToSearchTab(res.extractedKeywords, { append: false, switchTab: false, sourceLabel: 'Muse.ai (Tự động)' });
        }
      }
      renderStep1ChatMessages(res.messages || []);
    } catch (e) {
      showModal('Chưa hút được dữ liệu từ Web Muse.ai', `<p class="text-red">${esc(e.message)}</p>`);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = orig;
      }
    }
  }

  document.getElementById('btnS1SyncWebMuse')?.addEventListener('click', triggerSyncFromWebMuse);

  // Toolbar 1-click Push Latest Keywords straight to Step 2 Keyword Search
  async function extractAndPushLiveMuseKwsToSearch(startCrawl = false) {
    if (lastExtractedScreenKws.length) {
      fillStep1StagingKeywords(lastExtractedScreenKws);
      return pushKeywordsToSearchTab(lastExtractedScreenKws, {
        append: false,
        switchTab: true,
        startCrawl,
        sourceLabel: 'Màn hình Muse.ai',
      });
    }
    const staged = getStep1StagingList();
    if (staged.length) {
      return pushKeywordsToSearchTab(staged, {
        append: false,
        switchTab: true,
        startCrawl,
        sourceLabel: 'Bước 1 (Muse.ai)',
      });
    }
    const accId = document.getElementById('s1AccountSelect')?.value || getSelectedScreenAccId();
    if (accId) {
      const dom = await api(`/api/muse/accounts/${encodeURIComponent(accId)}/dom-data`).catch(() => null);
      if (Array.isArray(dom?.keywords) && dom.keywords.length) {
        fillStep1StagingKeywords(dom.keywords);
        return pushKeywordsToSearchTab(dom.keywords, {
          append: false,
          switchTab: true,
          startCrawl,
          sourceLabel: `Muse.ai [${accId}]`,
        });
      }
    }
    return pushKeywordsToSearchTab([], {});
  }

  document.getElementById('btnToolbarPushKws')?.addEventListener('click', () => extractAndPushLiveMuseKwsToSearch(false));
  document.getElementById('btnScreenPushDirectTop')?.addEventListener('click', () => extractAndPushLiveMuseKwsToSearch(false));
  document.getElementById('btnScreenPushToSearch')?.addEventListener('click', () => extractAndPushLiveMuseKwsToSearch(false));

  // Live Interactive Web Muse Screen handlers + Live DOM Data Extractor
  let lastExtractedScreenKws = [];
  let lastExtractedScreenText = '';

  function getSelectedScreenAccId() {
    return document.getElementById('museScreenAccSelect')?.value || cachedMuseAccounts[0]?.id || '';
  }

  async function refreshScreenExtractedDomData(accId) {
    if (!accId) return;
    try {
      const dom = await api(`/api/muse/accounts/${encodeURIComponent(accId)}/dom-data`);
      const box = document.getElementById('museScreenDataBox');
      const title = document.getElementById('museScreenDataTitle');
      const content = document.getElementById('museScreenDataContent');
      if (!box || !content) return;

      const kws = Array.isArray(dom.keywords) ? dom.keywords : [];
      const txt = String(dom.conversationText || '').trim();
      if (!kws.length && !txt) {
        box.classList.add('hidden');
        return;
      }
      box.classList.remove('hidden');
      lastExtractedScreenKws = kws;
      lastExtractedScreenText = kws.length ? kws.join('\n') : txt;
      title.textContent = kws.length
        ? `📥 Đã bóc trực tiếp ${kws.length} từ khoá từ màn hình Muse.ai (bôi đen / copy trực tiếp được)`
        : `📥 Nội dung chữ bóc trực tiếp từ màn hình Muse.ai`;
      content.textContent = kws.length
        ? kws.map((k, i) => `${i + 1}. ${k}`).join('\n')
        : txt.slice(-1200);
    } catch (_) {}
  }

  function applyScreenShotToImg(shot) {
    if (!shot || !shot.dataBase64) return;
    const img = document.getElementById('museScreenImg');
    const ph = document.getElementById('museScreenPlaceholder');
    img.src = `data:${shot.mimeType || 'image/jpeg'};base64,${shot.dataBase64}`;
    img.classList.remove('hidden');
    ph.classList.add('hidden');
    const urlInp = document.getElementById('museScreenUrlInput');
    if (shot.url && urlInp && document.activeElement !== urlInp) {
      urlInp.value = shot.url;
    }
  }

  async function refreshMuseLiveScreen() {
    if (museScreenBusy) return;
    const accId = getSelectedScreenAccId();
    const ph = document.getElementById('museScreenPlaceholder');
    if (!accId) {
      if (ph) ph.innerHTML = `<p><strong>Chưa có tài khoản Cookie Muse</strong></p><p class="prod-sub">Hãy dán Cookie ở khung bên trái rồi bấm Đăng Nhập Ngầm trước.</p>`;
      return;
    }
    museScreenBusy = true;
    try {
      const shot = await api(`/api/muse/accounts/${encodeURIComponent(accId)}/screenshot`);
      applyScreenShotToImg(shot);
      refreshScreenExtractedDomData(accId);
    } catch (e) {
      if (ph) {
        ph.classList.remove('hidden');
        ph.innerHTML = `<p class="text-red"><strong>Chưa tải được màn hình:</strong> ${esc(e.message)}</p>`;
      }
    } finally {
      museScreenBusy = false;
    }
  }

  function stopMuseLiveStream() {
    if (museLiveTimer) {
      clearInterval(museLiveTimer);
      museLiveTimer = null;
    }
    const btn = document.getElementById('btnMuseScreenLive');
    if (btn) {
      btn.textContent = '🔴 Live';
      btn.classList.remove('btn-primary');
      btn.classList.add('btn-ghost');
    }
  }

  document.getElementById('btnMuseScreenRefresh')?.addEventListener('click', refreshMuseLiveScreen);
  document.getElementById('btnMuseScreenLive')?.addEventListener('click', () => {
    if (museLiveTimer) {
      stopMuseLiveStream();
    } else {
      refreshMuseLiveScreen();
      museLiveTimer = setInterval(refreshMuseLiveScreen, 2500);
      const btn = document.getElementById('btnMuseScreenLive');
      btn.textContent = '⏹ Đang Live';
      btn.classList.remove('btn-ghost');
      btn.classList.add('btn-primary');
    }
  });

  document.getElementById('museScreenUrlInput')?.addEventListener('input', (e) => {
    e.target.dataset.dirty = '1';
  });

  document.getElementById('btnMuseScreenGo')?.addEventListener('click', async () => {
    const accId = getSelectedScreenAccId();
    if (!accId) return;
    const url = document.getElementById('museScreenUrlInput').value.trim();
    const btn = document.getElementById('btnMuseScreenGo');
    btn.disabled = true;
    try {
      const shot = await api(`/api/muse/accounts/${encodeURIComponent(accId)}/navigate`, {
        method: 'POST',
        body: JSON.stringify({ url }),
      });
      applyScreenShotToImg(shot);
      loadMuseAccounts();
    } catch (e) {
      showModal('Lỗi điều hướng Web Muse', `<p class="text-red">${esc(e.message)}</p>`);
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('museScreenImg')?.addEventListener('click', async (e) => {
    const accId = getSelectedScreenAccId();
    if (!accId || museScreenBusy) return;
    const img = e.currentTarget;
    const rect = img.getBoundingClientRect();
    // Calculate accurate ratio inside object-fit: contain box
    const natW = img.naturalWidth || 1280;
    const natH = img.naturalHeight || 800;
    const scale = Math.min(rect.width / natW, rect.height / natH);
    const drawW = natW * scale;
    const drawH = natH * scale;
    const offX = (rect.width - drawW) / 2;
    const offY = (rect.height - drawH) / 2;
    const xRatio = (e.clientX - rect.left - offX) / drawW;
    const yRatio = (e.clientY - rect.top - offY) / drawH;
    if (xRatio < 0 || xRatio > 1 || yRatio < 0 || yRatio > 1) return;

    museScreenBusy = true;
    try {
      const shot = await api(`/api/muse/accounts/${encodeURIComponent(accId)}/click`, {
        method: 'POST',
        body: JSON.stringify({ xRatio, yRatio }),
      });
      applyScreenShotToImg(shot);
    } catch (_) {
    } finally {
      museScreenBusy = false;
    }
  });

  async function sendDirectPromptToWebMuseScreen() {
    const accId = getSelectedScreenAccId();
    const inp = document.getElementById('museScreenPromptInput');
    const prompt = inp.value.trim();
    if (!accId || !prompt) return;
    const btn = document.getElementById('btnMuseScreenSendText');
    btn.disabled = true;
    try {
      await api(`/api/muse/accounts/${encodeURIComponent(accId)}/send-prompt`, {
        method: 'POST',
        body: JSON.stringify({ prompt }),
      });
      inp.value = '';
      setTimeout(refreshMuseLiveScreen, 900);
    } catch (e) {
      showModal('Chưa gửi được chữ vào Web Muse', `<p class="text-red">${esc(e.message)}</p>`);
    } finally {
      btn.disabled = false;
    }
  }

  document.getElementById('btnMuseScreenSendText')?.addEventListener('click', sendDirectPromptToWebMuseScreen);
  document.getElementById('museScreenPromptInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      sendDirectPromptToWebMuseScreen();
    }
  });

  document.getElementById('btnMuseScreenOpenWin')?.addEventListener('click', async () => {
    const accId = getSelectedScreenAccId();
    if (!accId) return;
    await api(`/api/muse/accounts/${encodeURIComponent(accId)}/open`, {
      method: 'POST',
      body: JSON.stringify({ headless: false }),
    });
    loadMuseAccounts();
  });

  // Mouse wheel scrolling right on the live Muse.ai image!
  let wheelThrottle = false;
  document.getElementById('museScreenImg')?.addEventListener(
    'wheel',
    async (e) => {
      const accId = getSelectedScreenAccId();
      if (!accId || wheelThrottle || museScreenBusy) return;
      e.preventDefault();
      wheelThrottle = true;
      const img = e.currentTarget;
      const rect = img.getBoundingClientRect();
      const xRatio = Math.max(0.1, Math.min(0.9, (e.clientX - rect.left) / (rect.width || 1)));
      const yRatio = Math.max(0.1, Math.min(0.9, (e.clientY - rect.top) / (rect.height || 1)));
      try {
        const shot = await api(`/api/muse/accounts/${encodeURIComponent(accId)}/scroll`, {
          method: 'POST',
          body: JSON.stringify({ xRatio, yRatio, deltaY: e.deltaY }),
        });
        applyScreenShotToImg(shot);
      } catch (_) {
      } finally {
        setTimeout(() => { wheelThrottle = false; }, 220);
      }
    },
    { passive: false }
  );

  // Extracted Data Box quick actions under Live Screen
  document.getElementById('btnScreenToNativeChat')?.addEventListener('click', triggerSyncFromWebMuse);
  document.getElementById('btnScreenCopyKws')?.addEventListener('click', async (e) => {
    if (!lastExtractedScreenText) return;
    await navigator.clipboard.writeText(lastExtractedScreenText);
    const btn = e.currentTarget;
    const orig = btn.textContent;
    btn.textContent = '✓ Đã copy!';
    setTimeout(() => { btn.textContent = orig; }, 1300);
  });
  document.getElementById('btnScreenCrawlAll')?.addEventListener('click', () => extractAndPushLiveMuseKwsToSearch(true));

  // ==========================================================================
  // GOOGLE SHEETS DIRECT BATCH SYNC (AUTO-DETECT + MULTI-USER PROFILES)
  // ==========================================================================
  let cachedAppsScriptCode = '';
  let cachedGsReady = false;
  let activeGsProfileId = '';
  let cachedGsProfiles = [];

  function collectGsFormPayload() {
    const payload = {
      activeProfileId: activeGsProfileId || undefined,
      label: document.getElementById('gsProfileLabel').value.trim() || 'Sheet Chính — Shopee SG',
      sheetUrl: document.getElementById('gsSheetUrl').value.trim(),
      sheetName: document.getElementById('gsSheetName').value.trim() || 'Shopee_SG',
      minCommissionMoney: Number(document.getElementById('gsMinMoney').value) || 0,
      minCommissionRate: Number(document.getElementById('gsMinRate').value) || 0,
      minSold30d: Number(document.getElementById('gsMinSold').value) || 0,
      onlyXtra: document.getElementById('gsOnlyXtra').checked,
      dedupByItemId: document.getElementById('gsDedup').checked,
      autoPushAfterCrawl: document.getElementById('gsAutoPush').checked,
    };
    const rawSa = document.getElementById('gsSaJson').value.trim();
    if (rawSa) payload.serviceAccountJson = rawSa;
    return payload;
  }

  async function loadGoogleSheets() {
    if (!document.getElementById('gsSheetUrl')) return;
    const data = await api('/api/gsheets/config');
    const cfg = data.config || {};
    cachedAppsScriptCode = data.appsScriptCode || '';
    cachedGsProfiles = Array.isArray(cfg.profiles) ? cfg.profiles : [];
    activeGsProfileId = cfg.activeProfileId || (cachedGsProfiles[0]?.id ?? '');

    // Populate both Profile dropdowns (Tab 3 & Tab 1 Quick Picker)
    const optionsHtml = cachedGsProfiles
      .map(
        (p) =>
          `<option value="${esc(p.id)}" ${p.id === activeGsProfileId ? 'selected' : ''}>${esc(p.label)} [${esc(
            p.sheetName || 'Shopee_SG'
          )}]</option>`
      )
      .join('');
    document.getElementById('gsProfileSelect').innerHTML = optionsHtml;
    const tab1Sel = document.getElementById('tab1GsProfileSelect');
    if (tab1Sel) tab1Sel.innerHTML = optionsHtml;
    const whGsSel = document.getElementById('whGsProfileSelect');
    if (whGsSel) whGsSel.innerHTML = optionsHtml;
    const finGsSel = document.getElementById('finGsProfileSelect');
    if (finGsSel) finGsSel.innerHTML = optionsHtml;
    document.getElementById('btnDelGsProfile').disabled = cachedGsProfiles.length <= 1;

    document.getElementById('gsProfileLabel').value = cfg.label || 'Sheet Chính — Shopee SG';
    document.getElementById('gsSheetUrl').value = cfg.sheetUrl || '';
    const openLink = document.getElementById('gsOpenSheetLink');
    if (cfg.sheetUrl && /^https?:\/\//i.test(cfg.sheetUrl) && !cfg.sheetUrl.includes('script.google.com')) {
      openLink.href = cfg.sheetUrl;
      openLink.classList.remove('hidden');
    } else {
      openLink.classList.add('hidden');
    }
    document.getElementById('gsSheetName').value = cfg.sheetName || 'Shopee_SG';
    document.getElementById('gsMinMoney').value = cfg.minCommissionMoney ?? 0.5;
    document.getElementById('gsMinRate').value = cfg.minCommissionRate ?? 1;
    document.getElementById('gsMinSold').value = cfg.minSold30d ?? 0;
    document.getElementById('gsOnlyXtra').checked = Boolean(cfg.onlyXtra);
    document.getElementById('gsDedup').checked = cfg.dedupByItemId !== false;
    document.getElementById('gsAutoPush').checked = cfg.autoPushAfterCrawl !== false;

    const saBadge = document.getElementById('gsSaEmailBadge');
    if (cfg.hasServiceAccountKey && cfg.serviceAccountEmail) {
      saBadge.className = 'badge badge-green';
      saBadge.textContent = `Service Account: ${cfg.serviceAccountEmail}`;
    } else {
      saBadge.className = 'badge badge-gray';
      saBadge.textContent = 'Service Account: Chưa gắn';
    }

    const qCount = Number(data.qualifyingCount || 0);
    document.getElementById('gsQualifyingBadge').textContent = `Sẵn sàng đẩy: ${qCount.toLocaleString()} SP đạt chuẩn`;
    document.getElementById('btnPushSheetNow').textContent = `Lưu & Đẩy Ngay ${qCount.toLocaleString()} SP Lên Sheet`;

    cachedGsReady = Boolean(cfg.sheetUrl);

    const connBadge = document.getElementById('gsConnBadge');
    if (cachedGsReady) {
      connBadge.className = 'badge badge-green';
      connBadge.textContent = `Đã gắn [${cfg.sheetName || 'Shopee_SG'}]`;
    } else {
      connBadge.className = 'badge badge-orange';
      connBadge.textContent = 'Chưa dán Link Sheet';
    }

    const msg = document.getElementById('gsStatusMsg');
    if (cfg.lastSyncNote) {
      msg.textContent = '✓ ' + cfg.lastSyncNote;
      msg.className = 'status-msg text-green';
    } else {
      msg.textContent = '';
    }

    const colLetters = 'ABCDEFGHIJKLMN';
    document.getElementById('gsHeadersPreview').innerHTML = (data.headers || [])
      .map((h, idx) => `<span class="badge badge-gray">${colLetters[idx] || idx + 1}. ${esc(h)}</span>`)
      .join('');

    const logs = data.logs || [];
    const tbody = document.getElementById('gsLogsTbody');
    tbody.innerHTML = logs.length
      ? logs
          .map(
            (l) => `<tr>
              <td class="prod-sub">${fmtTime(l.ts)}</td>
              <td><strong>${esc(l.sheetTitle || 'Sheet')}</strong> <span class="badge badge-blue">${esc(l.tabName)}</span></td>
              <td>${Number(l.matched || 0).toLocaleString()}</td>
              <td><strong class="text-green">+${Number(l.inserted || 0).toLocaleString()}</strong></td>
              <td class="muted">${Number(l.skipped || 0).toLocaleString()}</td>
              <td class="mono prod-sub">${((Number(l.elapsedMs) || 0) / 1000).toFixed(1)}s</td>
            </tr>`
          )
          .join('')
      : `<tr><td colspan="6" style="text-align:center;color:var(--muted);padding:20px;">Chưa có lịch sử đẩy Google Sheet nào. Dán Link Google Sheet ở khung trái rồi bấm Đẩy Ngay!</td></tr>`;
  }

  document.getElementById('gsProfileSelect')?.addEventListener('change', async (e) => {
    await api('/api/gsheets/config', {
      method: 'POST',
      body: JSON.stringify({ switchOnly: true, activeProfileId: e.target.value }),
    });
    await loadGoogleSheets();
  });

  document.getElementById('tab1GsProfileSelect')?.addEventListener('change', async (e) => {
    await api('/api/gsheets/config', {
      method: 'POST',
      body: JSON.stringify({ switchOnly: true, activeProfileId: e.target.value }),
    });
    await loadGoogleSheets();
  });

  document.getElementById('whGsProfileSelect')?.addEventListener('change', async (e) => {
    await api('/api/gsheets/config', {
      method: 'POST',
      body: JSON.stringify({ switchOnly: true, activeProfileId: e.target.value }),
    });
    await loadGoogleSheets();
  });

  document.getElementById('btnNewGsProfile')?.addEventListener('click', async () => {
    await api('/api/gsheets/config', {
      method: 'POST',
      body: JSON.stringify({
        createNewProfile: true,
        label: `Sheet Nhân Sự ${cachedGsProfiles.length + 1}`,
        sheetName: 'Shopee_SG',
      }),
    });
    await loadGoogleSheets();
    document.getElementById('gsSheetUrl').focus();
  });

  document.getElementById('btnDelGsProfile')?.addEventListener('click', async () => {
    if (cachedGsProfiles.length <= 1) return;
    await api('/api/gsheets/config', {
      method: 'POST',
      body: JSON.stringify({ deleteProfileId: activeGsProfileId }),
    });
    await loadGoogleSheets();
  });

  // Live recount qualifying products & save profile edits when fields change
  for (const id of ['gsProfileLabel', 'gsSheetName', 'gsMinMoney', 'gsMinRate', 'gsMinSold', 'gsOnlyXtra']) {
    document.getElementById(id)?.addEventListener('change', async () => {
      try {
        const res = await api('/api/gsheets/config', {
          method: 'POST',
          body: JSON.stringify(collectGsFormPayload()),
        });
        const qCount = Number(res.qualifyingCount || 0);
        document.getElementById('gsQualifyingBadge').textContent = `Sẵn sàng đẩy: ${qCount.toLocaleString()} SP đạt chuẩn`;
        document.getElementById('btnPushSheetNow').textContent = `Lưu & Đẩy Ngay ${qCount.toLocaleString()} SP Lên Sheet`;
        await loadGoogleSheets();
      } catch (_) {}
    });
  }

  document.getElementById('btnShowAppsScriptGuide')?.addEventListener('click', () => {
    showModal(
      '3 Bước Nối File Google Sheet Của Bạn (Chỉ làm 1 lần — 30 giây)',
      `<div class="form-stack">
        <ol style="margin:0;padding-left:18px;line-height:1.65;font-size:13px;">
          <li>Mở file <strong>Google Sheet</strong> của bạn → Trên thanh menu bấm <strong>Tiện ích mở rộng (Extensions) → Apps Script</strong>.</li>
          <li>Xoá đoạn chữ <code>myFunction</code> mặc định, bấm nút <strong>Copy Mã Apps Script</strong> bên dưới rồi dán vào và bấm biểu tượng Đĩa mềm (Lưu).</li>
          <li>Góc phải trên bấm <strong>Triển khai (Deploy) → Tuỳ chọn triển khai mới (New deployment)</strong> → Chọn loại: <strong>Ứng dụng web (Web app)</strong> → Mục <em>Quyền truy cập (Who has access)</em> chọn <strong>Bất kỳ ai (Anyone)</strong> → Bấm Triển khai → Copy đường dẫn <code>https://script.google.com/macros/s/.../exec</code> dán vào tool!</li>
        </ol>
        <div class="btn-group">
          <button type="button" id="btnCopyAppsScriptModal" class="btn btn-primary btn-sm">Copy Toàn Bộ Mã Apps Script</button>
          <span id="copyAsFeedback" class="status-msg text-green"></span>
        </div>
        <pre class="mono" style="background:var(--surface-2);padding:10px;border-radius:8px;overflow:auto;max-height:42vh;font-size:11.5px;">${esc(
          cachedAppsScriptCode
        )}</pre>
      </div>`
    );
    document.getElementById('btnCopyAppsScriptModal')?.addEventListener('click', async () => {
      await navigator.clipboard.writeText(cachedAppsScriptCode);
      document.getElementById('copyAsFeedback').textContent = '✓ Đã copy mã Apps Script vào Clipboard!';
    });
  });

  document.getElementById('btnTestSheet')?.addEventListener('click', async () => {
    const msg = document.getElementById('gsStatusMsg');
    const btn = document.getElementById('btnTestSheet');
    btn.disabled = true;
    msg.textContent = 'Đang kiểm tra kết nối & khởi tạo dòng tiêu đề 14 cột trên Google Sheet...';
    msg.className = 'status-msg text-blue';
    try {
      const res = await api('/api/gsheets/test', {
        method: 'POST',
        body: JSON.stringify(collectGsFormPayload()),
      });
      document.getElementById('gsSaJson').value = '';
      msg.textContent = '✓ ' + res.note;
      msg.className = 'status-msg text-green';
      await loadGoogleSheets();
    } catch (e) {
      msg.textContent = '✕ ' + e.message;
      msg.className = 'status-msg text-red';
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('btnCopyTsvForSheet')?.addEventListener('click', async () => {
    const msg = document.getElementById('gsStatusMsg');
    const btn = document.getElementById('btnCopyTsvForSheet');
    btn.disabled = true;
    msg.textContent = 'Đang đóng gói bảng 14 cột chuẩn Google Sheets vào Clipboard...';
    msg.className = 'status-msg text-blue';
    try {
      const res = await api('/api/gsheets/tsv', {
        method: 'POST',
        body: JSON.stringify({ config: collectGsFormPayload() }),
      });
      await navigator.clipboard.writeText(res.tsv);
      msg.textContent = `✓ Đã Copy trọn vẹn ${Number(res.rowCount || 0).toLocaleString()} dòng (14 cột A→N) vào bộ nhớ tạm! Giờ bạn sang tab Google Sheet bấm vào ô A1 rồi nhấn Ctrl + V là ra nguyên bảng ngay!`;
      msg.className = 'status-msg text-green';
    } catch (e) {
      msg.textContent = '✕ ' + e.message;
      msg.className = 'status-msg text-red';
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('btnPushSheetNow')?.addEventListener('click', async () => {
    const msg = document.getElementById('gsStatusMsg');
    const btn = document.getElementById('btnPushSheetNow');
    btn.disabled = true;
    msg.textContent = 'Đang đồng bộ hàng loạt sản phẩm lên Google Sheet...';
    msg.className = 'status-msg text-blue';
    try {
      const res = await api('/api/gsheets/push', {
        method: 'POST',
        body: JSON.stringify({
          config: collectGsFormPayload(),
          trigger: 'manual_tab',
        }),
      });
      document.getElementById('gsSaJson').value = '';
      msg.textContent = '✓ ' + res.note;
      msg.className = 'status-msg text-green';
      await loadGoogleSheets();
    } catch (e) {
      msg.textContent = '✕ ' + e.message;
      msg.className = 'status-msg text-red';
    } finally {
      btn.disabled = false;
    }
  });

  // 1-click Push button right on Tab 1 Results Toolbar
  document.getElementById('btnPushCurrentToSheet')?.addEventListener('click', async () => {
    const selectedProfId = document.getElementById('tab1GsProfileSelect')?.value || activeGsProfileId;
    const selectedProf = cachedGsProfiles.find((p) => p.id === selectedProfId);
    if (!selectedProf || !selectedProf.sheetUrl) {
      document.querySelector('[data-tab="tab-gsheets"]').click();
      const msg = document.getElementById('gsStatusMsg');
      msg.textContent = 'Hãy dán Link File Google Sheet cho hồ sơ này rồi bấm Lưu & Đẩy Ngay!';
      msg.className = 'status-msg text-blue';
      document.getElementById('gsSheetUrl').focus();
      return;
    }
    const fb = document.getElementById('copyFeedbackMsg');
    const btn = document.getElementById('btnPushCurrentToSheet');
    btn.disabled = true;
    fb.textContent = `Đang đẩy sản phẩm đạt chuẩn lên [${selectedProf.label}]...`;
    fb.className = 'status-msg text-blue';
    try {
      const payload = {
        profileId: selectedProfId,
        trigger: 'tab1_quick_push',
        campaignId: selectedProductIds.size === 0 && viewScope === 'session' && sessionRunId ? sessionRunId : '',
        itemIds: selectedProductIds.size > 0 ? [...selectedProductIds] : undefined,
      };
      const res = await api('/api/gsheets/push', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      fb.textContent = '✓ ' + res.note;
      fb.className = 'status-msg text-green';
      loadGoogleSheets();
    } catch (e) {
      fb.textContent = '✕ ' + e.message;
      fb.className = 'status-msg text-red';
    } finally {
      btn.disabled = false;
    }
  });

  // Backup Chrome Fleet
  document.getElementById('btnSpawnChromeBatch').addEventListener('click', async () => {
    const msg = document.getElementById('chromeMsg');
    msg.textContent = 'Đang khởi tạo Chrome...';
    try {
      const res = await api('/api/chrome/batch', {
        method: 'POST',
        body: JSON.stringify({
          count: Number(document.getElementById('chBatchCount').value) || 1,
          prefix: document.getElementById('chPrefix').value.trim() || 'CHROME-SG',
          proxies_text: document.getElementById('chProxies').value,
          headless: document.getElementById('chHeadless').checked,
          start_now: true,
        }),
      });
      msg.textContent = `✓ Đã bật ${res.started.length} Chrome!`;
      msg.className = 'status-msg text-green';
      setTimeout(loadChromeFleet, 1200);
    } catch (e) {
      msg.textContent = '✕ ' + e.message;
      msg.className = 'status-msg text-red';
    }
  });

  async function loadChromeFleet() {
    const [cData, wData] = await Promise.all([api('/api/chrome/instances'), api('/api/workers')]);
    document.getElementById('chromeBinLabel').textContent = cData.chromeBinary ? `Chrome: ${cData.chromeBinary}` : '';
    const wMap = new Map((wData.workers || []).map((w) => [w.id, w]));
    const tbody = document.getElementById('chromeTbody');
    tbody.innerHTML = (cData.instances || [])
      .map((inst) => {
        const w = wMap.get(inst.id);
        return `<tr>
          <td><strong>${esc(inst.name)}</strong></td>
          <td><span class="badge ${inst.is_running ? 'badge-green' : 'badge-gray'}">${inst.is_running ? `PID ${inst.pid}` : 'Stopped'}</span></td>
          <td>${inst.runtime_headless ? 'Headless' : 'Cửa sổ'}</td>
          <td class="mono">${esc(inst.proxy_server || 'Direct')}</td>
          <td>${esc(w?.effective_status || '—')}</td>
          <td>
            <div class="btn-group">
              <button class="btn btn-ghost btn-xs chr-win" data-id="${esc(inst.id)}">Mở cửa sổ</button>
              ${
                inst.is_running
                  ? `<button class="btn btn-danger btn-xs chr-stop" data-id="${esc(inst.id)}">Tắt</button>`
                  : `<button class="btn btn-primary btn-xs chr-start" data-id="${esc(inst.id)}">Bật ngầm</button>`
              }
            </div>
          </td>
        </tr>`;
      })
      .join('');

    tbody.querySelectorAll('.chr-start').forEach((b) =>
      b.addEventListener('click', async () => {
        await api(`/api/chrome/instances/${encodeURIComponent(b.dataset.id)}/start`, { method: 'POST', body: JSON.stringify({ headless: true }) });
        setTimeout(loadChromeFleet, 1000);
      })
    );
    tbody.querySelectorAll('.chr-win').forEach((b) =>
      b.addEventListener('click', async () => {
        await api(`/api/chrome/instances/${encodeURIComponent(b.dataset.id)}/start`, { method: 'POST', body: JSON.stringify({ headless: false }) });
        setTimeout(loadChromeFleet, 1000);
      })
    );
    tbody.querySelectorAll('.chr-stop').forEach((b) =>
      b.addEventListener('click', async () => {
        await api(`/api/chrome/instances/${encodeURIComponent(b.dataset.id)}/stop`, { method: 'POST' });
        loadChromeFleet();
      })
    );
  }

  // ==========================================================================
  // TAB 2: SHOPEE PRODUCT IMAGE CHECKER (`shopee-image-api` INTEGRATED)
  // ==========================================================================
  const IMG_PAGE_SIZE = 100;
  let imgRowsList = []; // Ordered array of result records
  let imgRowsByUrl = new Map(); // url -> index in imgRowsList
  let imgFilterState = { mode: 'none', val: 0, query: '' }; // mode: 'none' | 'max' | 'min' | 'fail'
  let imgCurrentOffset = 0;
  let imgRenderTimer = null;
  let imgEventSource = null;

  const imgUrlsInput = document.getElementById('imgUrlsInput');
  const imgUrlCountBadge = document.getElementById('imgUrlCountBadge');

  function updateImgUrlCount() {
    if (!imgUrlsInput || !imgUrlCountBadge) return;
    const n = imgUrlsInput.value
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => /^https?:\/\//i.test(s)).length;
    imgUrlCountBadge.textContent = `${n.toLocaleString('vi-VN')} URL`;
  }
  imgUrlsInput?.addEventListener('input', updateImgUrlCount);

  document.getElementById('btnImgDedupUrls')?.addEventListener('click', () => {
    if (imgUrlsInput) dedupMultiline(imgUrlsInput);
  });
  document.getElementById('btnImgClearUrls')?.addEventListener('click', () => {
    if (imgUrlsInput) {
      imgUrlsInput.value = '';
      updateImgUrlCount();
    }
  });

  function switchToImageCheckTab() {
    scrollToWorkspaceSection('sec-image-check');
  }

  async function pullLinksFromTab1ToImageCheck({ onlySelected = false, startImmediately = false } = {}) {
    let links = [];
    if (selectedProductIds.size > 0) {
      const res = await api('/api/products/links', {
        method: 'POST',
        body: JSON.stringify({ item_ids: [...selectedProductIds], prefer_offer: false }),
      });
      links = res.links || [];
    } else if (!onlySelected) {
      const idRes = await api('/api/products/ids?' + buildFilterParams().toString());
      const allFilteredIds = idRes.item_ids || [];
      if (allFilteredIds.length) {
        const lnkRes = await api('/api/products/links', {
          method: 'POST',
          body: JSON.stringify({ item_ids: allFilteredIds, prefer_offer: false }),
        });
        links = lnkRes.links || [];
      }
    }
    if (!links.length) {
      const phaseEl = document.getElementById('imgPhaseText');
      if (phaseEl) {
        phaseEl.innerHTML = `<span class="text-orange">Chưa có sản phẩm nào khớp bộ lọc ở Bước 2 để đưa sang Cào Ảnh.</span>`;
      }
      switchToImageCheckTab();
      return;
    }
    imgUrlsInput.value = [...new Set(links)].join('\n');
    updateImgUrlCount();
    switchToImageCheckTab();
    const phaseEl = document.getElementById('imgPhaseText');
    if (startImmediately) {
      const startBtn = document.getElementById('btnImgStart');
      if (startBtn && !startBtn.disabled) {
        startBtn.click();
      } else if (phaseEl) {
        phaseEl.innerHTML = `<span class="text-orange">Đã nạp ${links.length.toLocaleString('vi-VN')} link từ Bước 2 (đang có phiên Cào Ảnh chạy, bấm lại khi xong).</span>`;
      }
    } else if (phaseEl) {
      phaseEl.innerHTML = `<span class="text-green">✓ Đã nạp ${links.length.toLocaleString('vi-VN')} link sản phẩm đã lọc từ Bước 2 — bấm "🖼️ Check Ảnh Ngay" để bắt đầu!</span>`;
    }
  }

  document.getElementById('btnRunImgCheckFromStep2')?.addEventListener('click', () =>
    pullLinksFromTab1ToImageCheck({ onlySelected: false, startImmediately: true })
  );
  document.getElementById('btnRunSelectedImgCheckBar')?.addEventListener('click', () =>
    pullLinksFromTab1ToImageCheck({ onlySelected: true, startImmediately: true })
  );
  document.getElementById('btnSendSelectedToImgCheck')?.addEventListener('click', () =>
    pullLinksFromTab1ToImageCheck({ onlySelected: true, startImmediately: false })
  );
  document.getElementById('btnTopSendToImgCheck')?.addEventListener('click', () =>
    pullLinksFromTab1ToImageCheck({ onlySelected: false, startImmediately: false })
  );
  document.getElementById('btnImgPullSelectedTab1')?.addEventListener('click', () => {
    if (selectedProductIds.size === 0) {
      const phaseEl = document.getElementById('imgPhaseText');
      if (phaseEl) {
        phaseEl.innerHTML = `<span class="text-orange">Bạn chưa tích chọn sản phẩm nào bên Bước 2. Có thể bấm "📥 Lấy SP Đã Lọc Ở Bước 2" bên cạnh!</span>`;
      }
      return;
    }
    pullLinksFromTab1ToImageCheck({ onlySelected: true, startImmediately: false });
  });

  // Telegram settings on Check Ảnh Tab
  function renderImgTelegramState(t) {
    const lbl = document.getElementById('imgTgStateLabel');
    const tokIn = document.getElementById('imgTgTokenInput');
    const chatIn = document.getElementById('imgTgChatInput');
    const minIn = document.getElementById('imgTgMinInput');
    if (!lbl) return;
    if (t && t.on) {
      lbl.innerHTML = `<span class="text-green">đang BẬT</span> · ${esc(t.tokenMasked || '')} → ${esc(t.chatId || '')}`;
      if (tokIn) tokIn.placeholder = `${t.tokenMasked || ''} (để trống = giữ token cũ)`;
      if (chatIn) chatIn.value = t.chatId || '';
    } else {
      lbl.innerHTML = `<span class="muted">đang tắt</span>`;
      if (tokIn) tokIn.placeholder = '8123456789:AAE...';
    }
    if (t && t.progressMin && minIn) minIn.value = t.progressMin;
  }

  document.getElementById('imgTgShowChk')?.addEventListener('change', (e) => {
    const tokIn = document.getElementById('imgTgTokenInput');
    if (tokIn) tokIn.type = e.target.checked ? 'text' : 'password';
  });

  async function saveImgTelegram(turnOff = false) {
    const fb = document.getElementById('imgTgFeedback');
    const btnSave = document.getElementById('btnImgTgSave');
    const btnOff = document.getElementById('btnImgTgOff');
    const payload = turnOff
      ? { botToken: '', chatId: '' }
      : {
          botToken: document.getElementById('imgTgTokenInput').value.trim(),
          chatId: document.getElementById('imgTgChatInput').value.trim(),
          progressMin: parseInt(document.getElementById('imgTgMinInput').value, 10) || 15,
        };
    if (fb) {
      fb.textContent = 'Đang lưu...';
      fb.className = 'status-msg muted';
    }
    btnSave.disabled = true;
    btnOff.disabled = true;
    try {
      const r = await api('/api/image-check/telegram', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (r.ok) {
        fb.textContent = '✓ ' + (r.message || 'Đã lưu');
        fb.className = 'status-msg text-green';
        document.getElementById('imgTgTokenInput').value = '';
      } else {
        fb.textContent = '✕ ' + (r.error || 'Lỗi Telegram');
        fb.className = 'status-msg text-red';
      }
      const st = await api('/api/image-check/state');
      renderImgTelegramState(st.telegram);
    } catch (e) {
      fb.textContent = '✕ ' + e.message;
      fb.className = 'status-msg text-red';
    } finally {
      btnSave.disabled = false;
      btnOff.disabled = false;
    }
  }
  document.getElementById('btnImgTgSave')?.addEventListener('click', () => saveImgTelegram(false));
  document.getElementById('btnImgTgOff')?.addEventListener('click', () => saveImgTelegram(true));

  function setImgExportEnabled(on) {
    ['btnImgExportXlsx', 'btnImgExportCsv', 'btnImgExportJson', 'btnImgPushGsheets', 'btnImgClearResults'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.disabled = !on;
    });
  }

  function updateImgTopStats(s) {
    if (!s) return;
    const done = Number(s.done) || 0;
    const total = Number(s.total) || 0;
    const ok = Number(s.ok) || 0;
    const fail = (Number(s.fail) || 0) + (Number(s.urlfail) || 0);
    const images = Number(s.images) || 0;
    const running = Number(s.running) || 0;

    document.getElementById('imgStatDone').textContent = done.toLocaleString('vi-VN');
    document.getElementById('imgStatTotal').textContent = total.toLocaleString('vi-VN');
    document.getElementById('imgStatOk').textContent = ok.toLocaleString('vi-VN');
    document.getElementById('imgStatFail').textContent = fail.toLocaleString('vi-VN');
    document.getElementById('imgStatImages').textContent = images.toLocaleString('vi-VN');
    document.getElementById('imgStatRunning').textContent = running.toLocaleString('vi-VN');
    document.getElementById('imgProgressBar').style.width = `${total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0}%`;

    const navBadge = document.getElementById('imgNavRunBadge');
    if (navBadge) {
      if (running > 0 || (total > 0 && done < total)) {
        navBadge.textContent = `${done}/${total}`;
        navBadge.classList.remove('hidden');
      } else {
        navBadge.classList.add('hidden');
      }
    }
  }

  function getFilteredImgRows() {
    let list = imgRowsList;
    const m = imgFilterState.mode;
    const v = Number(imgFilterState.val) || 0;
    if (m === 'max' && v > 0) {
      list = list.filter((r) => r && r.success && (Number(r.images_count) || 0) < v);
    } else if (m === 'min' && v >= 0) {
      list = list.filter((r) => r && r.success && (Number(r.images_count) || 0) >= v);
    } else if (m === 'fail') {
      list = list.filter((r) => r && !r.success);
    }
    const q = (imgFilterState.query || '').trim().toLowerCase();
    if (q) {
      list = list.filter(
        (r) =>
          String(r.url || '').toLowerCase().includes(q) ||
          String(r.name || '').toLowerCase().includes(q) ||
          String(r.item_id || '').toLowerCase().includes(q) ||
          String(r.shop_id || '').toLowerCase().includes(q)
      );
    }
    return list;
  }

  function updateImgDistributionBoxes() {
    const okList = imgRowsList.filter((r) => r && r.success);
    const tot = okList.length;
    const c = { b0: 0, b5: 0, b10: 0, b15: 0, b20: 0, b20p: 0 };
    for (const r of okList) {
      const n = Number(r.images_count) || 0;
      if (n < 1) c.b0++;
      if (n < 5) c.b5++;
      if (n < 10) c.b10++;
      if (n < 15) c.b15++;
      if (n < 20) c.b20++;
      else c.b20p++;
    }
    const pct = (num) => (tot > 0 ? ` (${Math.round((num * 1000) / tot) / 10}%)` : '');
    const pairs = [
      ['imgDist0', 'imgDistLbl0', c.b0],
      ['imgDist5', 'imgDistLbl5', c.b5],
      ['imgDist10', 'imgDistLbl10', c.b10],
      ['imgDist15', 'imgDistLbl15', c.b15],
      ['imgDist20', 'imgDistLbl20', c.b20],
      ['imgDist20p', 'imgDistLbl20p', c.b20p],
    ];
    for (const [valId, lblId, num] of pairs) {
      const vEl = document.getElementById(valId);
      const lEl = document.getElementById(lblId);
      if (vEl) {
        vEl.textContent = num.toLocaleString('vi-VN');
        vEl.title = `${num} / ${tot} link thành công`;
      }
      if (lEl) {
        const base = lEl.dataset.base || lEl.textContent;
        lEl.textContent = base + pct(num);
      }
    }

    document.querySelectorAll('.img-dist-btn').forEach((btn) => {
      const on =
        imgFilterState.mode === btn.dataset.mode &&
        Number(imgFilterState.val) === Number(btn.dataset.val);
      btn.classList.toggle('active', on);
    });
  }

  function openImgGalleryModal(url) {
    const idx = imgRowsByUrl.get(url);
    const rec = idx !== undefined ? imgRowsList[idx] : null;
    if (!rec) return;
    const imgs = Array.isArray(rec.samples) && rec.samples.length ? rec.samples : rec.image1 ? [rec.image1] : [];
    const galleryHtml = imgs.length
      ? `<div class="img-gallery-grid">
          ${imgs
            .map(
              (u, i) => `
            <div class="img-gallery-card">
              <a href="${esc(u)}" target="_blank" rel="noopener" style="border-top:none;padding:0;">
                <img src="${esc(u)}" alt="Ảnh ${i + 1}" loading="lazy" />
              </a>
              <a href="${esc(u)}" target="_blank" rel="noopener">Ảnh #${i + 1} ↗</a>
            </div>`
            )
            .join('')}
        </div>`
      : `<p class="muted">Sản phẩm này không có link ảnh nào trả về.</p>`;

    const descHtml = rec.desc
      ? `<div style="margin-top:12px;">
          <div style="font-size:12px;font-weight:700;margin-bottom:4px;color:var(--muted);">Mô tả sản phẩm (description):</div>
          <div style="max-height:150px;overflow-y:auto;padding:8px 10px;border-radius:8px;background:var(--surface-2);border:1px solid var(--border-subtle);white-space:pre-wrap;font-size:12.5px;">${esc(rec.desc)}</div>
        </div>`
      : '';

    const copyBtnHtml = imgs.length
      ? `<div class="btn-group" style="margin-bottom:10px;">
          <button type="button" id="btnModalCopyAllImgs" class="btn btn-primary btn-xs">📋 Copy tất cả ${imgs.length} link ảnh</button>
          <a href="${esc(rec.url)}" target="_blank" rel="noopener" class="btn btn-ghost btn-xs" style="text-decoration:none;">Mở trang Shopee ↗</a>
        </div>`
      : '';

    showModal(
      `🖼️ ${rec.name || rec.item_id || 'Chi tiết ảnh SP'} (${imgs.length} ảnh)`,
      `${copyBtnHtml}${galleryHtml}${descHtml}`
    );

    document.getElementById('btnModalCopyAllImgs')?.addEventListener('click', async (e) => {
      await navigator.clipboard.writeText(imgs.join('\n'));
      e.target.textContent = `✓ Đã copy ${imgs.length} link ảnh!`;
    });
  }

  function renderImgTableNow() {
    updateImgDistributionBoxes();
    const filtered = getFilteredImgRows();
    const totalFiltered = filtered.length;
    if (imgCurrentOffset >= totalFiltered && totalFiltered > 0) {
      imgCurrentOffset = Math.max(0, Math.floor((totalFiltered - 1) / IMG_PAGE_SIZE) * IMG_PAGE_SIZE);
    }

    const filterPill = document.getElementById('imgFilterStatusPill');
    if (filterPill) {
      const hasActiveFilter = imgFilterState.mode !== 'none' || Boolean(imgFilterState.query.trim());
      filterPill.classList.toggle('hidden', !hasActiveFilter);
      if (hasActiveFilter) {
        let label = `Đang lọc: ${totalFiltered.toLocaleString('vi-VN')} SP`;
        if (imgFilterState.mode === 'max') label += ` (< ${imgFilterState.val} ảnh)`;
        else if (imgFilterState.mode === 'min') label += ` (≥ ${imgFilterState.val} ảnh)`;
        else if (imgFilterState.mode === 'fail') label += ` (Link lỗi)`;
        filterPill.textContent = label;
      }
    }

    const slice = filtered.slice(imgCurrentOffset, imgCurrentOffset + IMG_PAGE_SIZE);
    const pageNum = Math.floor(imgCurrentOffset / IMG_PAGE_SIZE) + 1;
    const maxPage = Math.max(1, Math.ceil(totalFiltered / IMG_PAGE_SIZE));

    document.getElementById('imgTableSummary').textContent = `${totalFiltered.toLocaleString('vi-VN')} / ${imgRowsList.length.toLocaleString('vi-VN')} kết quả`;
    document.getElementById('imgPageCountLabel').textContent = `Hiển thị ${slice.length} / ${totalFiltered.toLocaleString('vi-VN')} dòng`;
    document.getElementById('imgPageInfo').textContent = `Trang ${pageNum} / ${maxPage}`;
    document.getElementById('imgPrevPageBtn').disabled = imgCurrentOffset <= 0;
    document.getElementById('imgNextPageBtn').disabled = imgCurrentOffset + IMG_PAGE_SIZE >= totalFiltered;

    setImgExportEnabled(imgRowsList.length > 0);

    const tbody = document.getElementById('imgResultsTbody');
    if (!slice.length) {
      tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;color:var(--muted);padding:26px;">${
        imgRowsList.length === 0
          ? 'Chưa có kết quả Check Ảnh. Dán danh sách URL hoặc bấm "📥 Lấy SP Đã Chọn (Tab 1)" rồi bấm "🖼️ Check Ảnh Ngay".'
          : 'Không có kết quả nào khớp bộ lọc số ảnh hiện tại.'
      }</td></tr>`;
      return;
    }

    tbody.innerHTML = slice
      .map((r, i) => {
        const rowNum = imgCurrentOffset + i + 1;
        const thumbCell = r.image1
          ? `<button type="button" class="img-thumb-btn img-open-gallery" data-url="${esc(r.url)}" title="Bấm xem toàn bộ ${r.images_count || 1} ảnh & mô tả">
               <img src="${esc(r.image1)}" alt="" loading="lazy" />
             </button>`
          : `<span class="muted">—</span>`;
        const countCell = r.success
          ? `<button type="button" class="img-count-pill img-open-gallery" data-url="${esc(r.url)}" title="Bấm xem album ảnh">🖼️ ${Number(r.images_count) || 0} ảnh</button>`
          : `<span class="muted">0</span>`;
        const statusCell = r.success
          ? `<span class="badge badge-green">✓ Thành công (${Number(r.images_count) || 0} ảnh)</span>`
          : `<span class="badge badge-red" title="${esc(r.error || 'Lỗi')}">✕ ${esc((r.error || 'Lỗi').slice(0, 48))}</span>`;
        const subMeta = [
          r.item_id ? `Item: ${r.item_id}` : '',
          r.shop_id ? `Shop: ${r.shop_id}` : '',
        ]
          .filter(Boolean)
          .join(' · ');

        return `<tr>
          <td class="mono muted">${rowNum}</td>
          <td>${thumbCell}</td>
          <td style="max-width:290px;word-break:break-all;">
            <a href="${esc(r.url)}" target="_blank" rel="noopener" style="font-size:12.5px;">${esc(r.url)}</a>
          </td>
          <td>${esc(r.country || '—')}</td>
          <td style="max-width:290px;">
            <div style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${esc(r.name || '')}">${esc(r.name || '—')}</div>
            ${subMeta ? `<div class="prod-sub mono">${esc(subMeta)}</div>` : ''}
          </td>
          <td>${countCell}</td>
          <td>${statusCell}</td>
        </tr>`;
      })
      .join('');

    tbody.querySelectorAll('.img-open-gallery').forEach((btn) => {
      btn.addEventListener('click', () => openImgGalleryModal(btn.dataset.url));
    });
  }

  function scheduleImgRender() {
    if (imgRenderTimer) return;
    imgRenderTimer = setTimeout(() => {
      imgRenderTimer = null;
      renderImgTableNow();
    }, 220);
  }

  function upsertImgRow(rec) {
    if (!rec || !rec.url) return;
    const existingIdx = imgRowsByUrl.get(rec.url);
    if (existingIdx !== undefined) {
      imgRowsList[existingIdx] = rec;
    } else {
      imgRowsByUrl.set(rec.url, imgRowsList.length);
      imgRowsList.push(rec);
    }
    scheduleImgRender();
  }

  function resetImgCheckTableUI() {
    imgRowsList = [];
    imgRowsByUrl.clear();
    imgCurrentOffset = 0;
    imgFilterState = { mode: 'none', val: 0, query: '' };
    if (document.getElementById('imgSearchInput')) document.getElementById('imgSearchInput').value = '';
    document.getElementById('imgSheetSyncInfo').textContent = '';
    updateImgTopStats({ done: 0, total: 0, ok: 0, fail: 0, urlfail: 0, images: 0, running: 0 });
    renderImgTableNow();
  }

  function connectImageCheckSse() {
    if (imgEventSource) {
      try { imgEventSource.close(); } catch (_) {}
      imgEventSource = null;
    }
    const k = keyInput.value.trim();
    const sseParams = appendWsParam(new URLSearchParams());
    if (k) sseParams.set('key', k);
    const sseUrl = '/api/image-check/events' + (sseParams.toString() ? `?${sseParams.toString()}` : '');
    const es = new EventSource(sseUrl);
    imgEventSource = es;

    es.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch (_) {
        return;
      }
      const { type, payload } = msg;
      const phaseEl = document.getElementById('imgPhaseText');
      const uImgRow = document.getElementById('unifiedImgProgressRow');
      const uImgText = document.getElementById('unifiedImgProgressText');
      const uImgCnt = document.getElementById('unifiedImgCountBadge');
      const uImgTot = document.getElementById('unifiedImgTotalBadge');
      const uImgStopBtn = document.getElementById('btnStopUnifiedImg');

      if (type === 'stats') {
        updateImgTopStats(payload);
        if (uImgRow && Number(payload?.total) > 0) {
          uImgRow.classList.remove('hidden');
          if (uImgCnt) uImgCnt.textContent = `${payload.done || 0}/${payload.total || 0} SP`;
          if (uImgTot) uImgTot.textContent = `${(payload.images || 0).toLocaleString()} ảnh`;
          if (Number(payload.running) > 0) {
            document.getElementById('commProgressBox')?.classList.remove('hidden');
            if (uImgText) uImgText.textContent = `🖼️ Đang tự động cào ảnh (${payload.done || 0}/${payload.total || 0} SP · thành công ${payload.ok || 0})...`;
            if (uImgStopBtn) uImgStopBtn.classList.remove('hidden');
          }
        }
      } else if (type === 'result') {
        upsertImgRow(payload);
        if (!window._unifiedImgRefreshTimer) {
          window._unifiedImgRefreshTimer = setTimeout(() => {
            window._unifiedImgRefreshTimer = null;
            loadProducts().catch(() => {});
          }, 2500);
        }
      } else if (type === 'started') {
        document.getElementById('btnImgStart').disabled = true;
        document.getElementById('btnImgStop').disabled = false;
        if (uImgRow) uImgRow.classList.remove('hidden');
        if (uImgStopBtn) uImgStopBtn.classList.remove('hidden');
        if (uImgText) uImgText.textContent = `🖼️ Đang tự động cào ảnh song song (${payload.concurrency} luồng)...`;
        if (phaseEl) phaseEl.innerHTML = `<span class="img-cyan-text">▶ Đang chạy Check Ảnh với ${payload.concurrency} luồng song song...</span>`;
      } else if (type === 'throttle') {
        if (phaseEl) {
          phaseEl.innerHTML =
            payload.waitMs > 0
              ? `<span class="text-orange">🐢 Server đang giới hạn tần suất — tạm nghỉ ${Math.round(payload.waitMs / 1000)}s (lần ${payload.hits})...</span>`
              : `<span class="text-orange">🐢 Server báo bận một số luồng — đang tự động thử lại và để vòng quét cuối mẻ xử lý...</span>`;
        }
      } else if (type === 'sweep') {
        if (phaseEl) {
          phaseEl.innerHTML = `<span class="text-orange">🔄 Đang quét lại ${payload.count} link lỗi tạm thời (vòng ${payload.sweep}/${payload.maxSweeps})...</span>`;
        }
      } else if (type === 'sheet') {
        const sInfo = document.getElementById('imgSheetSyncInfo');
        if (sInfo) {
          if (payload.ok) {
            sInfo.textContent = `✓ ${payload.note || `Đã đồng bộ Google Sheet: ${payload.synced} dòng (tab ${payload.sheet})`}`;
            sInfo.className = 'status-msg text-green';
          } else {
            sInfo.textContent = `✕ Đẩy Google Sheet lỗi: ${payload.error || 'Không rõ'}`;
            sInfo.className = 'status-msg text-red';
          }
        }
      } else if (type === 'done' || type === 'stopped') {
        document.getElementById('btnImgStart').disabled = false;
        document.getElementById('btnImgStop').disabled = true;
        updateImgTopStats({ ...payload, running: 0 });
        renderImgTableNow();
        if (uImgRow && Number(payload?.total) > 0) {
          uImgRow.classList.remove('hidden');
          if (uImgCnt) uImgCnt.textContent = `${payload.done || 0}/${payload.total || 0} SP`;
          if (uImgTot) uImgTot.textContent = `${(payload.images || 0).toLocaleString()} ảnh`;
          if (uImgStopBtn) uImgStopBtn.classList.add('hidden');
          if (uImgText) {
            uImgText.textContent =
              type === 'stopped'
                ? `⏹ Đã dừng cào ảnh (${payload.ok || 0}/${payload.total || 0} SP có ảnh).`
                : `✓ Hoàn tất cào ảnh: ${payload.ok || 0}/${payload.total || 0} SP đã có đủ ảnh (${(payload.images || 0).toLocaleString()} ảnh) — xem trực tiếp trong bảng bên dưới!`;
          }
        }
        loadProducts().catch(() => {});
        if (typeof loadWarehouseStats === 'function') loadWarehouseStats().catch(() => {});
        const sumEl = document.getElementById('commRunSummary');
        if (sumEl && type === 'done' && Number(payload?.total) > 0) {
          sumEl.textContent = `✓ Hoàn tất trọn gói: ${payload.ok || 0}/${payload.total || 0} SP đã có Hoa Hồng & Ảnh (${(payload.images || 0).toLocaleString()} ảnh)`;
        }
        const mins = Math.round((payload.elapsedMs || 0) / 600) / 100;
        const failTot = (Number(payload.fail) || 0) + (Number(payload.urlfail) || 0);
        if (phaseEl) {
          phaseEl.innerHTML =
            (type === 'stopped'
              ? `<span class="text-orange">⏹ Đã dừng</span>`
              : `<span class="text-green">✓ Hoàn tất Check Ảnh</span>`) +
            ` — ${payload.done}/${payload.total} link · thành công <strong>${payload.ok}</strong> · lỗi <strong>${failTot}</strong> · tổng <strong>${payload.images}</strong> ảnh · ${mins} phút` +
            (payload.sweeps ? ` · đã quét lại ${payload.sweeps} vòng` : '');
        }
        // Refresh Step 2 & Step 4 Final Products immediately when image crawl completes!
        loadProducts().catch(() => {});
        if (typeof loadWarehouseStats === 'function') loadWarehouseStats().catch(() => {});
        if (typeof loadFinalProducts === 'function') loadFinalProducts().catch(() => {});
      } else if (type === 'error') {
        document.getElementById('btnImgStart').disabled = false;
        document.getElementById('btnImgStop').disabled = true;
        if (phaseEl) phaseEl.innerHTML = `<span class="text-red">✕ Lỗi: ${esc(payload.error || 'Không rõ')}</span>`;
      }
    };
  }

  document.getElementById('btnImgStart')?.addEventListener('click', async () => {
    const urls = imgUrlsInput.value;
    const concurrency = Math.max(1, Math.min(50, parseInt(document.getElementById('imgConcInput').value, 10) || 8));
    const timeoutMs = Math.max(10, Math.min(180, parseInt(document.getElementById('imgTimeoutInput').value, 10) || 90)) * 1000;
    const sheetUrl = document.getElementById('imgSheetUrlInput').value.trim();
    const sheetName = document.getElementById('imgSheetNameInput').value.trim();
    const retry = document.getElementById('imgRetryChk').checked;
    const phaseEl = document.getElementById('imgPhaseText');

    try {
      resetImgCheckTableUI();
      const r = await api('/api/image-check/start', {
        method: 'POST',
        body: JSON.stringify({ urls, concurrency, timeoutMs, sheetUrl, sheetName, retry }),
      });
      document.getElementById('btnImgStart').disabled = true;
      document.getElementById('btnImgStop').disabled = false;
      document.getElementById('imgStatTotal').textContent = Number(r.total || 0).toLocaleString('vi-VN');
      if (phaseEl) phaseEl.innerHTML = `<span class="img-cyan-text">▶ Đang chạy ${r.concurrency} luồng cho ${r.total} URL...</span>`;
    } catch (e) {
      if (phaseEl) phaseEl.innerHTML = `<span class="text-red">✕ ${esc(e.message)}</span>`;
    }
  });

  document.getElementById('btnImgStop')?.addEventListener('click', async () => {
    await api('/api/image-check/stop', { method: 'POST' }).catch(() => {});
  });

  document.getElementById('btnImgClearResults')?.addEventListener('click', async () => {
    await api('/api/image-check/clear', { method: 'POST' });
    resetImgCheckTableUI();
    document.getElementById('imgPhaseText').textContent = 'Đã xoá bảng kết quả cũ.';
  });

  function buildImgExportUrl(fmt, useActiveFilter = false) {
    const p = appendWsParam(new URLSearchParams({ fmt }));
    const k = keyInput.value.trim();
    if (k) p.set('key', k);
    if (useActiveFilter) {
      if (imgFilterState.mode === 'max' && imgFilterState.val > 0) {
        p.set('max_images', String(imgFilterState.val));
      } else if (imgFilterState.mode === 'min' && imgFilterState.val >= 0) {
        p.set('min_images', String(imgFilterState.val));
      } else {
        p.set('only_ok', '1');
      }
    }
    return `/api/image-check/export?${p.toString()}`;
  }

  document.getElementById('btnImgExportXlsx')?.addEventListener('click', () => {
    window.location.href = buildImgExportUrl('xlsx', false);
  });
  document.getElementById('btnImgExportCsv')?.addEventListener('click', () => {
    window.location.href = buildImgExportUrl('csv', false);
  });
  document.getElementById('btnImgExportJson')?.addEventListener('click', () => {
    window.location.href = buildImgExportUrl('json', false);
  });
  document.getElementById('btnImgXlsxFiltered')?.addEventListener('click', () => {
    if (!getFilteredImgRows().length) return;
    window.location.href = buildImgExportUrl('xlsx', true);
  });
  document.getElementById('btnImgCsvFiltered')?.addEventListener('click', () => {
    if (!getFilteredImgRows().length) return;
    window.location.href = buildImgExportUrl('csv', true);
  });

  document.getElementById('btnImgCopyFiltered')?.addEventListener('click', async () => {
    const list =
      imgFilterState.mode !== 'none' || imgFilterState.query.trim()
        ? getFilteredImgRows()
        : imgRowsList.filter((r) => r && r.success);
    const sInfo = document.getElementById('imgSheetSyncInfo');
    if (!list.length) {
      if (sInfo) {
        sInfo.textContent = 'Không có link nào khớp bộ lọc để copy.';
        sInfo.className = 'status-msg text-orange';
      }
      return;
    }
    await navigator.clipboard.writeText(list.map((r) => r.url).join('\n'));
    if (sInfo) {
      sInfo.textContent = `✓ Đã copy ${list.length.toLocaleString('vi-VN')} link sản phẩm đang lọc vào Clipboard!`;
      sInfo.className = 'status-msg text-green';
    }
  });

  document.getElementById('btnImgPushGsheets')?.addEventListener('click', async () => {
    const btn = document.getElementById('btnImgPushGsheets');
    const sInfo = document.getElementById('imgSheetSyncInfo');
    btn.disabled = true;
    if (sInfo) {
      sInfo.textContent = 'Đang đẩy dữ liệu 6 cột lên Google Sheet...';
      sInfo.className = 'status-msg muted';
    }
    try {
      const payload = {
        sheetUrl: document.getElementById('imgSheetUrlInput').value.trim(),
        sheetName: document.getElementById('imgSheetNameInput').value.trim() || 'Check_Anh_SG',
        max_images: imgFilterState.mode === 'max' ? Number(imgFilterState.val) || 0 : 0,
        min_images: imgFilterState.mode === 'min' ? Number(imgFilterState.val) || 0 : 0,
        only_ok: true,
      };
      const out = await api('/api/image-check/push-gsheets', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (sInfo) {
        sInfo.textContent = `✓ ${out.note || `Đã đẩy ${out.inserted} dòng lên Google Sheet (${out.tabName})`}`;
        sInfo.className = 'status-msg text-green';
      }
    } catch (e) {
      if (sInfo) {
        sInfo.textContent = `✕ Lỗi đẩy Google Sheet: ${e.message}`;
        sInfo.className = 'status-msg text-red';
      }
    } finally {
      btn.disabled = imgRowsList.length === 0;
    }
  });

  // Distribution box click-to-filter + Filter toolbar
  document.querySelectorAll('.img-dist-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mode;
      const val = Number(btn.dataset.val) || 0;
      if (imgFilterState.mode === mode && Number(imgFilterState.val) === val) {
        imgFilterState.mode = 'none';
        imgFilterState.val = 0;
      } else {
        imgFilterState.mode = mode;
        imgFilterState.val = val;
        document.getElementById('imgFilterModeSelect').value = mode;
        document.getElementById('imgFilterNumInput').value = String(val);
      }
      imgCurrentOffset = 0;
      renderImgTableNow();
    });
  });

  document.getElementById('btnImgApplyFilter')?.addEventListener('click', () => {
    const mode = document.getElementById('imgFilterModeSelect').value;
    const val = Math.max(0, parseInt(document.getElementById('imgFilterNumInput').value, 10) || 0);
    imgFilterState.mode = mode;
    imgFilterState.val = mode === 'fail' ? 0 : val;
    imgFilterState.query = document.getElementById('imgSearchInput').value.trim();
    imgCurrentOffset = 0;
    renderImgTableNow();
  });

  document.getElementById('btnImgResetFilter')?.addEventListener('click', () => {
    imgFilterState = { mode: 'none', val: 0, query: '' };
    document.getElementById('imgSearchInput').value = '';
    imgCurrentOffset = 0;
    renderImgTableNow();
  });

  document.getElementById('imgSearchInput')?.addEventListener('input', (e) => {
    imgFilterState.query = e.target.value;
    imgCurrentOffset = 0;
    scheduleImgRender();
  });

  document.getElementById('imgPrevPageBtn')?.addEventListener('click', () => {
    imgCurrentOffset = Math.max(0, imgCurrentOffset - IMG_PAGE_SIZE);
    renderImgTableNow();
  });
  document.getElementById('imgNextPageBtn')?.addEventListener('click', () => {
    imgCurrentOffset += IMG_PAGE_SIZE;
    renderImgTableNow();
  });

  async function loadImageChecker(firstBoot = false) {
    try {
      const st = await api('/api/image-check/state');
      if (firstBoot && st.config) {
        if (st.config.concurrency) document.getElementById('imgConcInput').value = st.config.concurrency;
        if (st.config.requestTimeoutMs) document.getElementById('imgTimeoutInput').value = Math.round(st.config.requestTimeoutMs / 1000);
        if (st.config.sheetUrl) document.getElementById('imgSheetUrlInput').value = st.config.sheetUrl;
        if (st.config.sheetName) document.getElementById('imgSheetNameInput').value = st.config.sheetName;
        document.getElementById('imgRetryChk').checked = st.config.retry !== false;
      }
      renderImgTelegramState(st.telegram);
      if (st.stats) updateImgTopStats(st.stats);

      const isRunning = st.phase === 'running';
      document.getElementById('btnImgStart').disabled = isRunning;
      document.getElementById('btnImgStop').disabled = !isRunning;

      if (st.phase && st.phase !== 'idle') {
        const resData = await api('/api/image-check/results');
        imgRowsList = Array.isArray(resData.rows) ? resData.rows : [];
        imgRowsByUrl = new Map(imgRowsList.map((r, i) => [r.url, i]));
        if (resData.stats) updateImgTopStats(resData.stats);
        renderImgTableNow();
        const phaseEl = document.getElementById('imgPhaseText');
        if (phaseEl && (resData.phase === 'done' || resData.phase === 'stopped') && resData.stats) {
          const failTot = (Number(resData.stats.fail) || 0) + (Number(resData.stats.urlfail) || 0);
          phaseEl.innerHTML = `<span class="text-green">✓ Đã lưu phiên trước</span> — ${resData.stats.done}/${resData.stats.total} link · thành công <strong>${resData.stats.ok}</strong> · lỗi <strong>${failTot}</strong> · tổng <strong>${resData.stats.images}</strong> ảnh`;
        }
      }
      if (firstBoot) {
        connectImageCheckSse();
        updateImgUrlCount();
      }
    } catch (_) {}
  }

  // ==========================================================================
  // PIPELINE NAVIGATION & PRODUCT MEDIA GALLERY MODAL (STEPS 2 -> 3 -> 4)
  // ==========================================================================
  document.getElementById('btnStep2NextToStep3')?.addEventListener('click', () => {
    scrollToWorkspaceSection('sec-image-check');
  });
  document.getElementById('btnStep4BackToStep3')?.addEventListener('click', () => {
    scrollToWorkspaceSection('sec-search');
  });
  document.getElementById('btnStep4NextToStep5')?.addEventListener('click', () => {
    document.getElementById('navStep5Final')?.click();
  });
  document.getElementById('btnGoToStep5FromImg')?.addEventListener('click', () => {
    document.getElementById('navStep5Final')?.click();
  });
  document.getElementById('btnStep5BackToStep4')?.addEventListener('click', () => {
    document.getElementById('navAgentPipeline')?.click();
  });
  document.getElementById('btnImgPullFromStep3')?.addEventListener('click', () => {
    pullLinksFromTab1ToImageCheck({ onlySelected: false, startImmediately: false });
  });

  async function loadWarehouseStats() {
    try {
      const res = await api('/api/warehouse/stats');
      const ov = res.overview || {};
      const crawledCnt = Number(ov.crawledOnly || 0);
      const inWhCnt = Number(ov.inWarehouse || 0);
      const unchk = Number(ov.uncheckedImages || 0);
      const finImgs = Number(ov.finalWithImages || 0);

      if (document.getElementById('crawledCountSpan')) {
        document.getElementById('crawledCountSpan').textContent = crawledCnt.toLocaleString('vi-VN');
      }
      if (document.getElementById('allCountSpan')) {
        document.getElementById('allCountSpan').textContent = crawledCnt.toLocaleString('vi-VN');
      }
      if (document.getElementById('warehouseCountSpan')) {
        document.getElementById('warehouseCountSpan').textContent = inWhCnt.toLocaleString('vi-VN');
      }
      if (document.getElementById('uncheckedCountSpan')) {
        document.getElementById('uncheckedCountSpan').textContent = unchk.toLocaleString('vi-VN');
      }
      const finInWh = Number(ov.finalInWarehouse ?? ov.finalWithImages ?? 0);
      if (document.getElementById('finNavCountBadge')) {
        document.getElementById('finNavCountBadge').textContent = finInWh.toLocaleString('vi-VN');
      }
      if (document.getElementById('step4BannerFinalCnt')) {
        document.getElementById('step4BannerFinalCnt').textContent = finInWh.toLocaleString('vi-VN');
      }
      const purgeZeroBtn = document.getElementById('btnFinPurgeZero');
      if (purgeZeroBtn) {
        const zeroWh = Number(ov.zeroInWarehouse || 0);
        purgeZeroBtn.classList.toggle('hidden', zeroWh <= 0);
        purgeZeroBtn.textContent = `🗑️ Gỡ SP tụt 0% HH (${zeroWh.toLocaleString('vi-VN')})`;
      }

      // Step 4 Final Products quick image quality counters
      if (document.getElementById('finCntAll')) document.getElementById('finCntAll').textContent = finImgs.toLocaleString('vi-VN');
      if (document.getElementById('finCntLt5')) document.getElementById('finCntLt5').textContent = Number(ov.checkedLt5 || 0).toLocaleString('vi-VN');
      if (document.getElementById('finCntGte5')) {
        document.getElementById('finCntGte5').textContent = (Number(ov.checked5To9 || 0) + Number(ov.checkedGte10 || 0)).toLocaleString('vi-VN');
      }
    } catch (_) {}
  }

  async function openWarehouseProductMediaModal(itemId) {
    try {
      const data = await api(`/api/warehouse/product/${encodeURIComponent(itemId)}/media`);
      const imgs = Array.isArray(data.samples) ? data.samples : [];
      const galleryHtml = imgs.length
        ? `<div class="img-gallery-grid">
            ${imgs
              .map(
                (u, i) => `
              <div class="img-gallery-card">
                <a href="${esc(u)}" target="_blank" rel="noopener" style="border-top:none;padding:0;">
                  <img src="${esc(u)}" alt="Ảnh ${i + 1}" loading="lazy" />
                </a>
                <a href="${esc(u)}" target="_blank" rel="noopener">Ảnh #${i + 1} ↗</a>
              </div>`
              )
              .join('')}
          </div>`
        : `<p class="muted">Chưa có danh sách ảnh chi tiết.</p>`;

      const descHtml = data.description
        ? `<div style="margin-top:12px;">
            <div style="font-size:12px;font-weight:700;margin-bottom:4px;color:var(--muted);">Mô tả sản phẩm (description):</div>
            <div style="max-height:160px;overflow-y:auto;padding:8px 10px;border-radius:8px;background:var(--surface-2);border:1px solid var(--border-subtle);white-space:pre-wrap;font-size:12.5px;">${esc(data.description)}</div>
          </div>`
        : '';

      const topBtns = `<div class="btn-group" style="margin-bottom:10px;">
        ${imgs.length ? `<button type="button" id="btnWhModalCopyImgs" class="btn btn-primary btn-xs">📋 Copy ${imgs.length} link ảnh</button>` : ''}
        <a href="${esc(data.url)}" target="_blank" rel="noopener" class="btn btn-ghost btn-xs" style="text-decoration:none;">Mở Shopee ↗</a>
      </div>`;

      showModal(`🖼️ ${data.name || data.item_id} (${data.images_count ?? imgs.length} ảnh)`, `${topBtns}${galleryHtml}${descHtml}`);
      document.getElementById('btnWhModalCopyImgs')?.addEventListener('click', async (e) => {
        await navigator.clipboard.writeText(imgs.join('\n'));
        e.target.textContent = `✓ Đã copy ${imgs.length} link ảnh!`;
      });
    } catch (_) {}
  }

  async function deleteWarehouseProducts(ids = []) {
    await deleteProductsByIds(ids);
    await loadWarehouseStats();
  }

  // ==========================================================================
  // BƯỚC 5 / 5: SẢN PHẨM CUỐI CÙNG — LINK ĐÃ CÓ ẢNH SẢN PHẨM (`has_images`)
  // ==========================================================================
  const FIN_PAGE_SIZE = 50;
  let finQualityFilter = 'all'; // 'all' | 'gte5' | 'gte8' | 'lt5'
  let finOffset = 0;
  let finTotal = 0;
  let finRowsCache = [];
  const finSelectedIds = new Set();
  let finSearchTimer = null;

  function buildFinalFilterObj() {
    const obj = {
      img_state: 'has_images',
      warehouse_state: 'warehouse',
      sort: document.getElementById('finSort')?.value || 'recent',
    };
    if (document.getElementById('finExcludeGiftsChk')?.checked) {
      obj.exclude_gifts = '1';
    }
    if (document.getElementById('finHideExportedChk')?.checked) {
      obj.hide_exported = '1';
    }
    if (finQualityFilter === 'gte5') obj.min_images = 5;
    else if (finQualityFilter === 'gte8') obj.min_images = 8;
    else if (finQualityFilter === 'lt5') obj.max_images = 5;

    const preset = document.getElementById('finCommPreset')?.value || 'all';
    if (preset === 'ok') obj.comm_status = 'ok';
    else if (preset === 'xtra') {
      obj.comm_status = 'ok';
      obj.only_xtra = '1';
    } else if (preset.startsWith('rate')) {
      obj.comm_status = 'ok';
      obj.min_comm_rate = preset.replace('rate', '');
    }
    const minMoney = document.getElementById('finMinMoney')?.value.trim();
    if (minMoney) obj.min_comm_money = minMoney;
    const q = document.getElementById('finQuery')?.value.trim();
    if (q) obj.q = q;
    return obj;
  }

  function buildFinalParams() {
    const obj = buildFinalFilterObj();
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(obj)) {
      if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
    }
    p.set('limit', String(FIN_PAGE_SIZE));
    p.set('offset', String(finOffset));
    return p;
  }

  function syncFinalSelectionUI() {
    const count = finSelectedIds.size;
    const selBtn = document.getElementById('btnFinSelectAll');
    if (selBtn) {
      selBtn.disabled = finTotal === 0;
      selBtn.textContent =
        finTotal > 0 && count >= finTotal
          ? `✓ Đã chọn hết (${finTotal.toLocaleString('vi-VN')})`
          : `☑ Chọn hết thành phẩm (${finTotal.toLocaleString('vi-VN')})`;
    }
    const delBtn = document.getElementById('btnFinDeleteTop');
    if (delBtn) {
      delBtn.disabled = count === 0;
      delBtn.textContent = `🗑️ Xoá (${count.toLocaleString('vi-VN')})`;
    }
    const hdrChk = document.getElementById('finSelectAllChk');
    if (hdrChk) {
      hdrChk.checked = finTotal > 0 && count >= finTotal;
      hdrChk.indeterminate = !hdrChk.checked && count > 0;
    }
  }

  async function loadFinalProducts() {
    if (!document.getElementById('finProductsTbody')) return;
    try {
      const [data, gte8Res] = await Promise.all([
        api('/api/warehouse/products?' + buildFinalParams().toString()),
        api('/api/warehouse/products?img_state=has_images&min_images=8&limit=10&offset=0').catch(() => ({ total: 0 })),
      ]);
      if (document.getElementById('finCntGte8')) {
        document.getElementById('finCntGte8').textContent = Number(gte8Res.total || 0).toLocaleString('vi-VN');
      }

      finTotal = Number(data.total) || 0;
      finRowsCache = data.rows || [];

      const pageNum = Math.floor(finOffset / FIN_PAGE_SIZE) + 1;
      const maxPage = Math.max(1, Math.ceil(finTotal / FIN_PAGE_SIZE));
      document.getElementById('finCountLabel').textContent = `Hiển thị ${finRowsCache.length} / ${finTotal.toLocaleString('vi-VN')} link thành phẩm đã có ảnh`;
      document.getElementById('finPageInfo').textContent = `Trang ${pageNum} / ${maxPage}`;
      document.getElementById('finPrevPageBtn').disabled = finOffset <= 0;
      document.getElementById('finNextPageBtn').disabled = finOffset + FIN_PAGE_SIZE >= finTotal;

      const tbody = document.getElementById('finProductsTbody');
      if (!finRowsCache.length) {
        tbody.innerHTML = `<tr><td colspan="9" style="text-align:center;color:var(--muted);padding:28px;">
          Chưa có sản phẩm đã có ảnh nào khớp bộ lọc. Hãy lọc SP ở <strong>Bước 3</strong> rồi chạy <strong>Bước 4: Cào Ảnh Đã Lọc</strong>!
        </td></tr>`;
        syncFinalSelectionUI();
        return;
      }

      tbody.innerHTML = finRowsCache
        .map((r, idx) => {
          const isZero = r.commission_status === 'zero' || (r.commission_rate !== null && Number(r.commission_rate) === 0);
          const isChecked = finSelectedIds.has(String(r.item_id));
          const xtraBadge =
            Number(r.seller_commission_rate) > 0
              ? ` <span class="badge badge-orange">+${Number(r.seller_commission_rate).toFixed(1)}% Xtra</span>`
              : '';
          const splitNote =
            Number(r.shopee_commission_rate) > 0 || Number(r.seller_commission_rate) > 0
              ? `<div class="prod-sub">Sàn ${Number(r.shopee_commission_rate || 0).toFixed(1)}% + Xtra ${Number(r.seller_commission_rate || 0).toFixed(1)}%</div>`
              : '';
          let finRateCell = `<span class="badge badge-gray">${esc(r.commission_status || '—')}</span>`;
          let finMoneyCell = `<span class="muted">—</span>`;
          if (r.commission_status === 'ok' && Number(r.commission_rate) > 0) {
            finRateCell = `
              <div><span class="badge badge-green">${Number(r.commission_rate).toFixed(1)}%</span>${xtraBadge}</div>
              ${splitNote}
            `;
            finMoneyCell = `
              <div><strong class="text-green" style="font-size:14.5px;">${fmtSgd(resolveCommMoney(r))}</strong></div>
              <div class="prod-sub">EV 30d: ${fmtSgd(r.commission_ev_30d)}</div>
            `;
          } else if (isZero) {
            finRateCell = `<span class="badge badge-red">0% — Không HH</span>`;
            finMoneyCell = `<span class="muted">S$ 0.00</span>`;
          }

          return `<tr class="${isChecked ? 'row-selected' : ''}" data-item-id="${esc(r.item_id)}">
            <td style="text-align:center;">
              <input type="checkbox" class="fin-row-chk" data-id="${esc(r.item_id)}" ${isChecked ? 'checked' : ''} />
            </td>
            <td class="mono muted">${finOffset + idx + 1}</td>
            <td>
              <div class="fin-thumb-cell">
                <button type="button" class="fin-thumb-box fin-open-album" data-id="${esc(r.item_id)}" title="Bấm xem toàn bộ album ảnh & mô tả">
                  <img src="${esc(r.image_url)}" alt="" loading="lazy" />
                </button>
                <div style="display:flex;flex-direction:column;gap:4px;align-items:flex-start;">
                  <button type="button" class="img-count-pill fin-open-album" data-id="${esc(r.item_id)}">🖼️ ${Number(r.images_count)} ảnh</button>
                  <button type="button" class="btn btn-ghost btn-xs fin-copy-one-img" data-img="${esc(r.image_url)}" style="padding:1px 6px;font-size:10.5px;">Copy ảnh</button>
                </div>
              </div>
            </td>
            <td>
              <div style="font-weight:700;">
                <a href="${esc(r.url)}" target="_blank" rel="noopener" style="text-decoration:none;color:var(--text);">${esc(r.name || r.item_id)}</a>
              </div>
              <div style="margin-top:2px;">
                <a href="${esc(r.url)}" target="_blank" rel="noopener" class="mono" style="font-size:11.5px;">${esc(r.url)}</a>
              </div>
              <div class="prod-sub">★ ${Number(r.rating_star || 0).toFixed(1)} (${Number(r.rating_count || 0).toLocaleString()} ĐG) · Shop: ${esc(r.shop_name || r.shop_id || '—')}${Number(r.exported_at) > 0 ? ` · <span class="badge-exported">✓ Đã xuất</span>` : ''}</div>
            </td>
            <td><strong>${fmtSgd(r.price)}</strong></td>
            <td>
              <strong>${Number(r.sold_30d || 0).toLocaleString()}</strong>
              <div class="prod-sub">Tổng: ${Number(r.historical_sold || 0).toLocaleString()}</div>
            </td>
            <td>${finRateCell}</td>
            <td>${finMoneyCell}</td>
            <td>
              <div class="btn-group">
                <button type="button" class="btn btn-ghost btn-xs fin-copy-one-url" data-url="${esc(r.url)}">Copy Link</button>
                ${
                  r.offer_link
                    ? `<a class="btn btn-primary btn-xs" style="text-decoration:none;" href="${esc(r.offer_link)}" target="_blank" rel="noopener">OfferLink</a>`
                    : ''
                }
                <button type="button" class="btn btn-danger btn-xs fin-del-one" data-id="${esc(r.item_id)}" title="Xoá">✕</button>
              </div>
            </td>
          </tr>`;
        })
        .join('');

      tbody.querySelectorAll('.fin-row-chk').forEach((chk) => {
        chk.addEventListener('click', () => {
          const id = String(chk.dataset.id);
          if (chk.checked) finSelectedIds.add(id);
          else finSelectedIds.delete(id);
          chk.closest('tr')?.classList.toggle('row-selected', chk.checked);
          syncFinalSelectionUI();
        });
      });

      tbody.querySelectorAll('.fin-open-album').forEach((btn) => {
        btn.addEventListener('click', () => openWarehouseProductMediaModal(btn.dataset.id));
      });
      tbody.querySelectorAll('.fin-copy-one-img').forEach((btn) => {
        btn.addEventListener('click', async () => {
          await navigator.clipboard.writeText(btn.dataset.img || '');
          btn.textContent = '✓ Đã copy';
          setTimeout(() => { btn.textContent = 'Copy ảnh'; }, 1200);
        });
      });
      tbody.querySelectorAll('.fin-copy-one-url').forEach((btn) => {
        btn.addEventListener('click', async () => {
          await navigator.clipboard.writeText(btn.dataset.url || '');
          btn.textContent = '✓ Đã copy';
          setTimeout(() => { btn.textContent = 'Copy Link'; }, 1200);
        });
      });
      tbody.querySelectorAll('.fin-del-one').forEach((btn) => {
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          await deleteWarehouseProducts([btn.dataset.id]);
          await loadFinalProducts();
        });
      });

      syncFinalSelectionUI();
    } catch (_) {}
  }

  document.querySelectorAll('.fin-qtab').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.fin-qtab').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      finQualityFilter = btn.dataset.finQ || 'all';
      finOffset = 0;
      finSelectedIds.clear();
      loadFinalProducts();
    });
  });

  function resetFinalFilter() {
    finOffset = 0;
    finSelectedIds.clear();
    loadFinalProducts();
  }
  document.getElementById('finExcludeGiftsChk')?.addEventListener('change', resetFinalFilter);
  document.getElementById('finHideExportedChk')?.addEventListener('change', resetFinalFilter);
  document.getElementById('finCommPreset')?.addEventListener('change', resetFinalFilter);
  document.getElementById('finMinMoney')?.addEventListener('change', resetFinalFilter);
  document.getElementById('finMinMoney')?.addEventListener('input', () => {
    if (finSearchTimer) clearTimeout(finSearchTimer);
    finSearchTimer = setTimeout(resetFinalFilter, 220);
  });
  document.getElementById('finSort')?.addEventListener('change', () => {
    finOffset = 0;
    loadFinalProducts();
  });
  document.getElementById('finQuery')?.addEventListener('input', () => {
    if (finSearchTimer) clearTimeout(finSearchTimer);
    finSearchTimer = setTimeout(resetFinalFilter, 220);
  });
  document.getElementById('btnFinResetFilter')?.addEventListener('click', () => {
    finQualityFilter = 'all';
    document.querySelectorAll('.fin-qtab').forEach((b) => b.classList.toggle('active', b.dataset.finQ === 'all'));
    document.getElementById('finExcludeGiftsChk').checked = true;
    if (document.getElementById('finHideExportedChk')) document.getElementById('finHideExportedChk').checked = false;
    document.getElementById('finCommPreset').value = 'all';
    if (document.getElementById('finMinMoney')) document.getElementById('finMinMoney').value = '';
    document.getElementById('finQuery').value = '';
    resetFinalFilter();
  });

  // Idea 4: Re-check Commission for KHO + Purge 0% Commission Items
  let finRecheckTimer = null;
  document.getElementById('btnFinRecheckComm')?.addEventListener('click', async () => {
    const btn = document.getElementById('btnFinRecheckComm');
    const fb = document.getElementById('finFeedbackMsg');
    const ids = finSelectedIds.size > 0 ? [...finSelectedIds] : [];
    btn.disabled = true;
    if (fb) {
      fb.textContent = ids.length
        ? `⏳ Đang quét lại Hoa Hồng cho ${ids.length} SP đã chọn trong KHO...`
        : '⏳ Đang quét lại Hoa Hồng cho toàn bộ sản phẩm trong KHO...';
      fb.className = 'status-msg';
    }
    try {
      const res = await api('/api/warehouse/recheck-commission', {
        method: 'POST',
        body: JSON.stringify({ item_ids: ids }),
      });
      if (finRecheckTimer) clearInterval(finRecheckTimer);
      finRecheckTimer = setInterval(async () => {
        try {
          const st = await api('/api/commission/state');
          if (fb) {
            fb.textContent =
              st.status === 'running'
                ? `🔄 Đang quét lại HH KHO (${st.doneTargets || 0}/${st.totalTargets || res.count} SP · 🟢 ${st.countOk || 0} Có HH · 🔴 ${st.countZero || 0} Tụt 0%)...`
                : `✓ Hoàn tất quét lại HH KHO: 🟢 ${st.countOk || 0} Có HH · 🔴 ${st.countZero || 0} tụt về 0% HH!`;
            fb.className = 'status-msg ' + (st.status === 'running' ? '' : 'text-green');
          }
          if (st.status !== 'running') {
            clearInterval(finRecheckTimer);
            finRecheckTimer = null;
            btn.disabled = false;
            await Promise.all([loadFinalProducts(), loadWarehouseStats(), loadProducts()]);
          }
        } catch (_) {}
      }, 1500);
    } catch (e) {
      btn.disabled = false;
      if (fb) {
        fb.textContent = '✕ Chưa thể quét lại Hoa Hồng: ' + e.message;
        fb.className = 'status-msg text-red';
      }
    }
  });

  document.getElementById('btnFinPurgeZero')?.addEventListener('click', async () => {
    if (!confirm('Xoá toàn bộ sản phẩm trong KHO đã tụt về 0% hoa hồng?')) return;
    const fb = document.getElementById('finFeedbackMsg');
    try {
      const res = await api('/api/warehouse/purge-zero-commission', { method: 'POST', body: '{}' });
      if (fb) {
        fb.textContent = `✓ Đã gỡ sạch ${Number(res.removedCount || 0).toLocaleString()} sản phẩm tụt 0% HH khỏi KHO!`;
        fb.className = 'status-msg text-green';
      }
      await Promise.all([loadFinalProducts(), loadWarehouseStats(), loadProducts(), loadStats()]);
    } catch (e) {
      if (fb) {
        fb.textContent = '✕ Lỗi gỡ SP 0% HH: ' + e.message;
        fb.className = 'status-msg text-red';
      }
    }
  });

  // Idea 5: Generate AI Sales Hooks via Muse2API (stored in DB + exported as column 7 in Excel!)
  document.getElementById('btnFinGenerateHooks')?.addEventListener('click', async () => {
    const btn = document.getElementById('btnFinGenerateHooks');
    const fb = document.getElementById('finFeedbackMsg');
    const lang = document.getElementById('finHookLangSelect')?.value || 'vi';
    const ids = finSelectedIds.size > 0 ? [...finSelectedIds] : [];
    btn.disabled = true;
    const origTxt = btn.textContent;
    btn.textContent = '⏳ Đang viết Hook AI...';
    if (fb) {
      fb.textContent = ids.length
        ? `✨ Muse AI đang viết Hook bán hàng (${lang.toUpperCase()}) cho ${ids.length} SP đã chọn...`
        : `✨ Muse AI đang viết Hook bán hàng (${lang.toUpperCase()}) cho các SP trong KHO...`;
      fb.className = 'status-msg';
    }
    try {
      const res = await api('/api/warehouse/generate-hooks', {
        method: 'POST',
        body: JSON.stringify({ item_ids: ids, lang, overwrite: ids.length > 0 }),
      });
      if (fb) {
        if (res.count === 0) {
          fb.textContent = res.message || 'Tất cả SP trong KHO đã có sẵn Hook AI.';
          fb.className = 'status-msg text-green';
        } else {
          const srcNote = res.source === 'muse_api' ? `Muse API (${res.model})` : 'Chế độ dự phòng nhanh';
          fb.textContent = `✓ Đã tạo xong ${res.count} Hook bán hàng (${srcNote}) — tự động thêm thành cột "ai_hook" khi Xuất Excel!`;
          fb.className = 'status-msg text-green';
        }
      }
      await Promise.all([loadFinalProducts(), loadProducts()]);
    } catch (e) {
      if (fb) {
        fb.textContent = '✕ Lỗi tạo Hook AI: ' + e.message;
        fb.className = 'status-msg text-red';
      }
    } finally {
      btn.disabled = false;
      btn.textContent = origTxt;
    }
  });

  document.getElementById('finPrevPageBtn')?.addEventListener('click', () => {
    finOffset = Math.max(0, finOffset - FIN_PAGE_SIZE);
    loadFinalProducts();
  });
  document.getElementById('finNextPageBtn')?.addEventListener('click', () => {
    finOffset += FIN_PAGE_SIZE;
    loadFinalProducts();
  });

  async function getFinalTargetIds() {
    if (finSelectedIds.size > 0) return [...finSelectedIds];
    const res = await api('/api/warehouse/products/ids?' + buildFinalParams().toString());
    return res.item_ids || [];
  }

  async function selectAllFinalFiltered() {
    if (finTotal <= 0) return;
    const res = await api('/api/warehouse/products/ids?' + buildFinalParams().toString());
    finSelectedIds.clear();
    for (const id of res.item_ids || []) finSelectedIds.add(String(id));
    document.querySelectorAll('#finProductsTbody .fin-row-chk').forEach((c) => {
      c.checked = finSelectedIds.has(String(c.dataset.id));
      c.closest('tr')?.classList.toggle('row-selected', c.checked);
    });
    syncFinalSelectionUI();
  }

  document.getElementById('finSelectAllChk')?.addEventListener('change', async (e) => {
    if (e.target.checked) await selectAllFinalFiltered();
    else {
      finSelectedIds.clear();
      document.querySelectorAll('#finProductsTbody .fin-row-chk').forEach((c) => {
        c.checked = false;
        c.closest('tr')?.classList.remove('row-selected');
      });
      syncFinalSelectionUI();
    }
  });
  document.getElementById('btnFinSelectAll')?.addEventListener('click', async () => {
    if (finTotal > 0 && finSelectedIds.size >= finTotal) {
      finSelectedIds.clear();
      document.querySelectorAll('#finProductsTbody .fin-row-chk').forEach((c) => {
        c.checked = false;
        c.closest('tr')?.classList.remove('row-selected');
      });
      syncFinalSelectionUI();
    } else {
      await selectAllFinalFiltered();
    }
  });

  document.getElementById('btnFinDeleteTop')?.addEventListener('click', async () => {
    const ids = [...finSelectedIds];
    if (!ids.length) return;
    finSelectedIds.clear();
    await deleteWarehouseProducts(ids);
    await loadFinalProducts();
  });

  async function copyFinalDeliverableLinks({ preferOffer = false, linkKind = '' } = {}) {
    const fb = document.getElementById('finFeedbackMsg');
    const ids = await getFinalTargetIds();
    if (!ids.length) {
      if (fb) {
        fb.textContent = 'Chưa có sản phẩm thành phẩm nào để copy.';
        fb.className = 'status-msg text-orange';
      }
      return;
    }
    const res = await api('/api/products/links', {
      method: 'POST',
      body: JSON.stringify({ item_ids: ids, prefer_offer: preferOffer, link_kind: linkKind }),
    });
    const links = res.links || [];
    await navigator.clipboard.writeText(links.join('\n'));
    if (fb) {
      const label = linkKind === 'image' ? 'Link Ảnh Sản Phẩm' : preferOffer ? 'OfferLink Đã Có Ảnh' : 'Link Sản Phẩm Đã Có Ảnh';
      fb.textContent = `✓ Đã copy ${links.length.toLocaleString('vi-VN')} ${label} vào Clipboard!`;
      fb.className = 'status-msg text-green';
    }
  }

  document.getElementById('btnFinCopyRawLinks')?.addEventListener('click', () => copyFinalDeliverableLinks({ preferOffer: false }));
  document.getElementById('btnFinCopyOfferLinks')?.addEventListener('click', () => copyFinalDeliverableLinks({ preferOffer: true }));
  document.getElementById('btnFinCopyImgLinks')?.addEventListener('click', () => copyFinalDeliverableLinks({ linkKind: 'image' }));

  document.getElementById('btnFinExportXlsx6')?.addEventListener('click', () => {
    const p = appendWsParam(buildFinalParams());
    p.set('fmt', 'xlsx_6col');
    const k = keyInput.value.trim();
    if (k) p.set('key', k);
    window.location.href = '/api/warehouse/export?' + p.toString();
    setTimeout(() => loadFinalProducts().catch(() => {}), 1400);
  });
  document.getElementById('btnFinExportCsv')?.addEventListener('click', () => {
    const p = appendWsParam(buildFinalParams());
    p.set('fmt', 'csv');
    const k = keyInput.value.trim();
    if (k) p.set('key', k);
    window.location.href = '/api/warehouse/export?' + p.toString();
    setTimeout(() => loadFinalProducts().catch(() => {}), 1400);
  });

  document.getElementById('btnFinPushSheet6')?.addEventListener('click', async () => {
    const fb = document.getElementById('finFeedbackMsg');
    const btn = document.getElementById('btnFinPushSheet6');
    btn.disabled = true;
    if (fb) {
      fb.textContent = 'Đang đẩy Thành Phẩm (6 cột kèm Link Ảnh & Mô tả) lên Google Sheet...';
      fb.className = 'status-msg muted';
    }
    try {
      const ids = finSelectedIds.size > 0 ? [...finSelectedIds] : null;
      const out = await api('/api/warehouse/push-6col-gsheets', {
        method: 'POST',
        body: JSON.stringify({
          item_ids: ids,
          filters: buildFinalFilterObj(),
          sheetName: 'Thanh_Pham_Co_Anh_SG',
        }),
      });
      if (fb) {
        fb.textContent = '✓ ' + (out.note || `Đã đẩy ${out.inserted} thành phẩm lên Google Sheet!`);
        fb.className = 'status-msg text-green';
      }
    } catch (e) {
      if (fb) {
        fb.textContent = '✕ ' + e.message;
        fb.className = 'status-msg text-red';
      }
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('btnFinPushSheet14')?.addEventListener('click', async () => {
    const fb = document.getElementById('finFeedbackMsg');
    const btn = document.getElementById('btnFinPushSheet14');
    const profId = document.getElementById('finGsProfileSelect')?.value || activeGsProfileId;
    btn.disabled = true;
    if (fb) {
      fb.textContent = 'Đang đẩy Thành Phẩm (14 cột Affiliate) lên Google Sheet...';
      fb.className = 'status-msg muted';
    }
    try {
      const ids = await getFinalTargetIds();
      const out = await api('/api/gsheets/push', {
        method: 'POST',
        body: JSON.stringify({
          profileId: profId,
          itemIds: ids,
          trigger: 'final_step5_push',
        }),
      });
      if (fb) {
        fb.textContent = '✓ ' + (out.note || `Đã đẩy ${out.inserted} thành phẩm lên Google Sheet!`);
        fb.className = 'status-msg text-green';
      }
      await loadGoogleSheets();
    } catch (e) {
      if (fb) {
        fb.textContent = '✕ ' + e.message;
        fb.className = 'status-msg text-red';
      }
    } finally {
      btn.disabled = false;
    }
  });

  // ==========================================================================
  // AUTONOMOUS 5-STEP AI AGENT PIPELINE UI
  // ==========================================================================
  let agPollTimer = null;
  let agAllItems = [];
  let agPageOffset = 0;
  const AG_PAGE_SIZE = 10;
  let agResultPreset = 'all';

  function computeClientVideoScore(r) {
    if (typeof r.video_score === 'number') {
      const s = r.video_score;
      const tier = r.video_tier || (s >= 80 ? 'hot' : s >= 65 ? 'good' : s >= 45 ? 'normal' : 'hard');
      return { video_score: s, video_tier: tier };
    }
    const price = Number(r.price) || 0;
    const comm = Number(r.commission_money) || 0;
    const imgs = Number(r.images_count) || 0;
    const dlen = Number(r.desc_len) || 0;
    let pts = price >= 15 && price <= 90 ? 35 : price > 90 && price <= 160 ? 24 : price >= 10 && price < 15 ? 20 : price > 160 && price <= 300 ? 14 : price > 0 && price < 10 ? 12 : 5;
    pts += comm >= 5 ? 30 : comm >= 3 ? 25 : comm >= 2 ? 20 : comm >= 1.35 ? 14 : comm > 0 ? 8 : 0;
    pts += imgs >= 6 ? 20 : imgs >= 4 ? 15 : imgs >= 2 ? 9 : imgs >= 1 ? 4 : 0;
    pts += dlen >= 400 ? 15 : dlen >= 150 ? 11 : dlen >= 50 ? 6 : dlen > 0 ? 2 : 0;
    const score = Math.max(0, Math.min(100, pts));
    return { video_score: score, video_tier: score >= 80 ? 'hot' : score >= 65 ? 'good' : score >= 45 ? 'normal' : 'hard' };
  }

  function parseClientBlacklist(raw) {
    const arr = Array.isArray(raw) ? raw : String(raw || '').split(/[\r\n,;]+/);
    const seen = new Set();
    const out = [];
    for (const t of arr) {
      const c = String(t || '').trim().toLowerCase();
      if (!c || c.length < 2 || seen.has(c)) continue;
      seen.add(c);
      out.push(c);
    }
    return out;
  }

  function compileClientBlacklist() {
    const raw = document.getElementById('agBlacklistInput')?.value || '';
    return parseClientBlacklist(raw).map((term) => {
      const escRe = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (/^[a-z0-9]+$/i.test(term) && term.length <= 5) {
        return { term, re: new RegExp(`\\b${escRe}\\b`, 'i') };
      }
      return { term, re: new RegExp(escRe, 'i') };
    });
  }

  function updateBlacklistCounters(blockedCount = null) {
    const terms = parseClientBlacklist(document.getElementById('agBlacklistInput')?.value || '');
    const chipCnt = document.getElementById('agBlacklistChipCount');
    const totBadge = document.getElementById('agBlacklistTotalBadge');
    const hint = document.getElementById('agBlacklistMatchHint');
    if (chipCnt) {
      chipCnt.textContent = `${terms.length}`;
      chipCnt.classList.toggle('hidden', terms.length === 0);
      chipCnt.className = `badge ${terms.length > 0 ? 'badge-red' : 'badge-gray'}${terms.length === 0 ? ' hidden' : ''}`;
    }
    if (totBadge) {
      totBadge.textContent = `${terms.length} từ cấm`;
      totBadge.className = `badge ${terms.length > 0 ? 'badge-red' : 'badge-gray'}`;
    }
    if (hint && blockedCount !== null) {
      if (!terms.length) {
        hint.textContent = 'Chưa có từ cấm nào.';
        hint.className = 'status-msg muted';
      } else {
        hint.textContent = `✓ Đang bật ${terms.length} từ cấm — tự động ẩn ${blockedCount.toLocaleString()} SP dính từ cấm/brand khỏi bảng & file xuất.`;
        hint.className = 'status-msg text-green';
      }
    }
  }

  function getFilteredSortedAgItems() {
    const q = (document.getElementById('agSearchInput')?.value || '').trim().toLowerCase();
    const minPrice = Number(document.getElementById('agFilterMinPrice')?.value) || 0;
    const maxPrice = Number(document.getElementById('agFilterMaxPrice')?.value) || 0;
    const minImg = Number(document.getElementById('agFilterMinImg')?.value) || 0;
    const minComm = agResultPreset === 'high_comm' ? 5 : 0;
    const sortBy = document.getElementById('agSortBySelect')?.value || 'video_score';
    const blMatchers = compileClientBlacklist();
    let blockedByBl = 0;

    const list = agAllItems
      .map((r) => ({ ...r, ...computeClientVideoScore(r) }))
      .filter((r) => {
        const price = Number(r.price) || 0;
        const comm = Number(r.commission_money) || 0;
        const imgs = Number(r.images_count) || 0;
        if (blMatchers.length) {
          const titleHay = String(r.title || '');
          if (blMatchers.some((m) => m.re.test(titleHay))) {
            blockedByBl++;
            return false;
          }
        }
        if (minPrice > 0 && price < minPrice) return false;
        if (maxPrice > 0 && price > maxPrice) return false;
        if (minImg > 0 && imgs < minImg) return false;
        if (minComm > 0 && comm < minComm) return false;
        if (q) {
          const hay = `${r.title || ''} ${r.item_id || ''} ${r.shop_id || ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

    updateBlacklistCounters(blockedByBl);

    if (sortBy === 'commission_money') {
      list.sort((a, b) => (Number(b.commission_money) || 0) - (Number(a.commission_money) || 0));
    } else if (sortBy === 'price_asc') {
      list.sort((a, b) => (Number(a.price) || 0) - (Number(b.price) || 0));
    } else {
      list.sort(
        (a, b) =>
          (Number(b.video_score) || 0) - (Number(a.video_score) || 0) ||
          (Number(b.commission_money) || 0) - (Number(a.commission_money) || 0)
      );
    }
    return list;
  }

  function renderAgResultsPage() {
    const tbody = document.getElementById('agResultsTbody');
    const filtered = getFilteredSortedAgItems();

    const total = filtered.length;
    if (agPageOffset >= total) agPageOffset = 0;
    const pageRows = filtered.slice(agPageOffset, agPageOffset + AG_PAGE_SIZE);
    const pageNum = Math.floor(agPageOffset / AG_PAGE_SIZE) + 1;
    const maxPage = Math.max(1, Math.ceil(total / AG_PAGE_SIZE));

    const cntEl = document.getElementById('agResultCount');
    if (cntEl && agAllItems.length > 0) {
      cntEl.textContent =
        total === agAllItems.length
          ? `${agAllItems.length.toLocaleString()} sản phẩm đã xuất`
          : `${total.toLocaleString()} / ${agAllItems.length.toLocaleString()} SP khớp lọc`;
    }

    const lbl = document.getElementById('agPageCountLabel');
    if (lbl) {
      lbl.textContent =
        total > 0
          ? `Hiển thị ${agPageOffset + 1}–${agPageOffset + pageRows.length} / ${total.toLocaleString()} sản phẩm`
          : '0 sản phẩm';
    }
    const pInfo = document.getElementById('agPageInfo');
    if (pInfo) pInfo.textContent = `Trang ${pageNum} / ${maxPage}`;
    const prevBtn = document.getElementById('agPrevPageBtn');
    const nextBtn = document.getElementById('agNextPageBtn');
    if (prevBtn) prevBtn.disabled = agPageOffset <= 0;
    if (nextBtn) nextBtn.disabled = agPageOffset + AG_PAGE_SIZE >= total;

    if (!tbody) return;
    if (!pageRows.length) {
      tbody.innerHTML = `<tr><td colspan="8" style="text-align:center;color:var(--muted);padding:24px;">${
        agAllItems.length
          ? 'Không tìm thấy sản phẩm khớp bộ lọc hiện tại.'
          : 'Nhập ngách ở trên và bấm <strong>Chạy AI Agent 5 Bước</strong> để tự động xuất file <code>flow-video-mau.xlsx</code>.'
      }</td></tr>`;
      return;
    }

    const tierLabelMap = { hot: 'Rất dễ nổ', good: 'Tốt', normal: 'Khá', hard: 'Khó chốt' };

    tbody.innerHTML = pageRows
      .map(
        (r, i) => `<tr>
          <td class="mono muted">${agPageOffset + i + 1}</td>
          <td>
            <div class="prod-cell">
              ${r.image1 ? `<img class="prod-thumb" src="${esc(r.image1.split(/[,\n]/)[0])}" alt="" loading="lazy" />` : ''}
              <div><a class="prod-title" href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.title || r.item_id)}</a></div>
            </div>
          </td>
          <td>
            <span class="score-pill score-${esc(r.video_tier || 'normal')}">${r.video_tier === 'hot' ? '<span class="emj emj-flame-live" aria-hidden="true">🔥</span> ' : ''}${Number(r.video_score || 0)}/100</span>
            <div class="prod-sub">${tierLabelMap[r.video_tier] || 'Khá'}</div>
          </td>
          <td class="mono">${esc(r.item_id)}<div class="prod-sub">Shop: ${esc(r.shop_id || '—')}</div></td>
          <td><strong>${fmtSgd(r.price)}</strong></td>
          <td>
            <strong class="text-green">${Number(r.commission_money || 0) >= 10 ? '<span class="emj emj-coin" aria-hidden="true">💰</span> ' : ''}${fmtSgd(r.commission_money)}</strong>
            <div class="prod-sub">≈ $${Number(r.commission_usd || 0).toFixed(2)} USD (${Number(r.commission_rate || 0).toFixed(1)}%)</div>
          </td>
          <td><span class="badge badge-blue">${Number(r.images_count || 1)} ảnh</span><div class="prod-sub">Mô tả: ${Number(r.desc_len || 0)} ký tự</div></td>
          <td>
            <div class="btn-group" style="flex-wrap:nowrap;">
              <button type="button" class="btn btn-ghost btn-xs ag-copy-url-btn" data-url="${esc(r.url)}">Copy</button>
              <a class="btn btn-ghost btn-xs" style="text-decoration:none;" href="${esc(r.url)}" target="_blank" rel="noopener">Link SP</a>
            </div>
          </td>
        </tr>`
      )
      .join('');

    tbody.querySelectorAll('.ag-copy-url-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(btn.dataset.url || '');
          const orig = btn.textContent;
          btn.textContent = 'Đã copy';
          setTimeout(() => { btn.textContent = orig; }, 1200);
        } catch (_) {}
      });
    });
  }

  let agLatestLogs = [];
  let agLogFilterLevel = 'all';

  function setUiAlert(baseId, level, text, opts = {}) {
    const el = document.getElementById(baseId);
    const iconEl = document.getElementById(`${baseId}Icon`);
    const txtEl = document.getElementById(`${baseId}Text`);
    if (!el) return;
    const isRunning = Boolean(opts.running);
    const emojiMap = {
      success: '<span class="emj emj-tada" aria-hidden="true">🎉</span>',
      info: isRunning
        ? '<span class="emj emj-rocket" aria-hidden="true">🚀</span>'
        : '<span class="emj emj-sparkle-live" aria-hidden="true">✨</span>',
      warning: '<span class="emj emj-wiggle" aria-hidden="true">⚠️</span>',
      error: '<span class="emj emj-wiggle" aria-hidden="true">🚨</span>',
    };
    el.className = `ui-alert ui-alert-${level || 'info'}`;
    if (iconEl) {
      iconEl.classList.add('has-emj');
      iconEl.innerHTML = emojiMap[level] || emojiMap.info;
    }
    if (txtEl && text) txtEl.textContent = text;
  }

  function syncStyleguideChips() {
    const imgVal = document.getElementById('agImagesMode')?.value || 'first';
    document.querySelectorAll('#agImageModeChips .ui-chip').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.imgMode === imgVal);
    });
    const spdVal = document.getElementById('agSpeedPreset')?.value || 'turbo';
    document.querySelectorAll('#agSpeedModeChips .ui-chip').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.speedMode === spdVal);
    });
  }

  function renderAgLogsBox() {
    const logsBox = document.getElementById('agLogsBox');
    const navCnt = document.getElementById('agLogsNavCount');
    if (navCnt) navCnt.textContent = String(agLatestLogs.length);
    if (!logsBox) return;
    const q = (document.getElementById('agLogSearchInput')?.value || '').trim().toLowerCase();
    const filtered = agLatestLogs.filter((l) => {
      if (agLogFilterLevel !== 'all' && l.level !== agLogFilterLevel) return false;
      if (q && !String(l.text || '').toLowerCase().includes(q)) return false;
      return true;
    });
    logsBox.innerHTML =
      filtered
        .slice(-200)
        .reverse()
        .map((l) => {
          const cls = l.level === 'err' ? 'text-red' : l.level === 'warn' ? 'text-orange' : l.level === 'ok' ? 'text-green' : '';
          return `<div class="log-line ${cls}"><span class="muted mono">[${new Date(l.ts).toLocaleTimeString('vi-VN')}]</span> ${esc(l.text)}</div>`;
        })
        .join('') || '<div class="muted">Không có dòng nhật ký nào khớp bộ lọc.</div>';
  }

  document.querySelectorAll('#agImageModeChips .ui-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const sel = document.getElementById('agImagesMode');
      if (sel) {
        sel.value = btn.dataset.imgMode || 'first';
        sel.dataset.userTouched = '1';
      }
      syncStyleguideChips();
    });
  });

  const SPEED_CHIP_DEFAULTS = {
    safe: { threads: 6, batch: 5 },
    turbo: { threads: 12, batch: 8 },
    max: { threads: 20, batch: 10 },
  };

  document.querySelectorAll('#agSpeedModeChips .ui-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.speedMode || 'turbo';
      const sel = document.getElementById('agSpeedPreset');
      if (sel) {
        sel.value = mode;
        sel.dataset.userTouched = '1';
      }
      const def = SPEED_CHIP_DEFAULTS[mode];
      const thrEl = document.getElementById('agImgThreads');
      const batEl = document.getElementById('agImgBatchSize');
      if (def && thrEl) { thrEl.value = String(def.threads); thrEl.dataset.userTouched = '1'; }
      if (def && batEl) { batEl.value = String(def.batch); batEl.dataset.userTouched = '1'; }
      syncStyleguideChips();
    });
  });

  document.querySelectorAll('#agLogFilterChips .ui-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      agLogFilterLevel = btn.dataset.logLevel || 'all';
      document.querySelectorAll('#agLogFilterChips .ui-chip').forEach((b) => b.classList.toggle('active', b === btn));
      renderAgLogsBox();
    });
  });
  document.getElementById('agLogSearchInput')?.addEventListener('input', renderAgLogsBox);
  document.getElementById('btnJumpToLogsTab')?.addEventListener('click', () => document.getElementById('navAgentLogs')?.click());
  document.getElementById('btnAlertOpenSettings')?.addEventListener('click', () => document.getElementById('navApiSettings')?.click());
  document.getElementById('btnLogsDownloadXlsx')?.addEventListener('click', () => document.getElementById('btnAgentDownloadXlsx')?.click());
  document.getElementById('btnLogsOpenOutDir')?.addEventListener('click', () => document.getElementById('btnAgentOpenOutDir')?.click());
  document.getElementById('agNicheInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      document.getElementById('btnAgentStart')?.click();
    }
  });

  function renderAgentState(st, cfg) {
    if (cfg) {
      const setIfEmptyOrBoot = (id, val) => {
        const el = document.getElementById(id);
        if (el && val !== undefined && val !== null && !el.dataset.userTouched) el.value = val;
      };
      setIfEmptyOrBoot('agNicheInput', cfg.niche || 'smart kitchen gadgets');
      setIfEmptyOrBoot('agKwCount', cfg.keywordCount ?? 6);
      setIfEmptyOrBoot('agMinUsd', cfg.minUsd ?? 1.0);
      setIfEmptyOrBoot('agUsdToSgd', cfg.usdToSgd ?? 1.35);
      if (Number(cfg.minPriceSgd) > 0) setIfEmptyOrBoot('agPreMinPrice', cfg.minPriceSgd);
      if (Number(cfg.maxPriceSgd) > 0) setIfEmptyOrBoot('agPreMaxPrice', cfg.maxPriceSgd);
      setIfEmptyOrBoot('agMaxVideos', cfg.maxVideos ?? 10);
      setIfEmptyOrBoot('agOutputDir', cfg.outputDir || 'd:\\shopee-video-pipeline\\data');
      setIfEmptyOrBoot('agImagesMode', cfg.imagesMode || 'first');
      setIfEmptyOrBoot('agSpeedPreset', cfg.speedPreset || 'turbo');
      const defSpd = SPEED_CHIP_DEFAULTS[cfg.speedPreset || 'turbo'] || SPEED_CHIP_DEFAULTS.turbo;
      setIfEmptyOrBoot('agImgThreads', Number(cfg.imgConcurrency) > 0 ? cfg.imgConcurrency : defSpd.threads);
      setIfEmptyOrBoot('agImgBatchSize', Number(cfg.imgBatchSize) > 0 ? cfg.imgBatchSize : defSpd.batch);
      setIfEmptyOrBoot('agEngineMode', cfg.engineMode || 'auto');
      const uc = document.getElementById('agUseCacheChk');
      if (uc && !uc.dataset.userTouched) uc.checked = cfg.useAssetCache !== false;
      const pk = document.getElementById('agPushKhoChk');
      if (pk && !pk.dataset.userTouched) pk.checked = cfg.pushToKho === true;
      const cd = document.getElementById('agCleanDescChk');
      if (cd && !cd.dataset.userTouched) cd.checked = cfg.cleanDesc !== false;
      const blEl = document.getElementById('agBlacklistInput');
      if (blEl && !blEl.dataset.userTouched && Array.isArray(cfg.blacklistKeywords)) {
        blEl.value = cfg.blacklistKeywords.join(', ');
        updateBlacklistCounters();
      }
      syncStyleguideChips();
    }
    if (!st) return;

    const qRunning = Boolean(st.queue?.running);
    const isRunning = st.status === 'running' || qRunning;
    const startBtn = document.getElementById('btnAgentStart');
    const qStartBtn = document.getElementById('btnAgentStartQueue');
    const stopBtn = document.getElementById('btnAgentStop');
    if (startBtn) startBtn.disabled = isRunning;
    if (qStartBtn) qStartBtn.disabled = isRunning;
    if (stopBtn) stopBtn.classList.toggle('hidden', !isRunning);

    // Auto-Checkpoint Recovery Banner (survives internet drop, browser close, or PC restart)
    const resumeBanner = document.getElementById('agResumeBanner');
    const cp = st.checkpoint;
    if (resumeBanner) {
      const showBanner = Boolean(cp && cp.exists && !isRunning);
      resumeBanner.classList.toggle('hidden', !showBanner);
      if (showBanner) {
        const txtEl = document.getElementById('agResumeBannerText');
        const expBtn = document.getElementById('btnAgExportCheckpoint');
        const refCookieBtn = document.getElementById('btnAgRefreshShopeeCookie');
        const completedCnt = Number(cp.completedCount || 0);
        const pendingCnt = Number(cp.pendingCount || 0);
        const remKw = Number(cp.remainingKwCount || 0);
        const totalKw = Number(cp.totalKwCount || 0);
        const is418 = cp.pausedReason === 'shopee_418';
        const savedStr = cp.savedAt ? ` (lưu lúc ${new Date(cp.savedAt).toLocaleTimeString('vi-VN')})` : '';
        if (txtEl) {
          const parts = [
            is418
              ? `<strong>⚠️ Tạm dừng do Shopee gate 418 — "${esc(cp.niche || 'Shopee SG')}"</strong>${esc(savedStr)}:`
              : `<strong>Phiên cào dở "${esc(cp.niche || 'Shopee SG')}"</strong>${esc(savedStr)}:`,
            `đã giữ an toàn <strong>${completedCnt.toLocaleString()} SP có ảnh</strong>`,
          ];
          if (pendingCnt > 0) parts.push(`còn <strong>${pendingCnt.toLocaleString()} SP</strong> chờ cào ảnh`);
          if (remKw > 0) parts.push(`<strong>${remKw}/${totalKw}</strong> từ khóa chưa xong`);
          txtEl.innerHTML = parts.join(' · ');
        }
        if (refCookieBtn) {
          refCookieBtn.classList.toggle('hidden', !is418);
        }
        if (expBtn) {
          expBtn.classList.toggle('hidden', completedCnt <= 0);
          expBtn.textContent = `📥 Xuất ${completedCnt.toLocaleString()} SP đã cào được`;
        }
      }
    }

    const sumEl = document.getElementById('agSummaryText');
    if (sumEl) {
      const qPrefix = qRunning ? `[Hàng đợi ngách ${st.queue.currentIndex || 1}/${st.queue.total || 1}] ` : '';
      if (isRunning) {
        const eng = st.engineUsed ? ` [${st.engineUsed}]` : '';
        const msg = `${qPrefix}AI Agent Turbo${eng} đang chạy song song Bước ${st.currentStep}/5 cho ngách "${st.niche}"...`;
        sumEl.textContent = msg;
        setUiAlert('agStatusAlert', 'info', msg, { running: true });
      } else if (st.status === 'completed') {
        const sec = st.elapsedMs ? ` trong ${(st.elapsedMs / 1000).toFixed(1)}s` : '';
        const msg = `Hoàn tất 5 bước${sec}! Đã xuất ${Number(st.exportedCount || 0).toLocaleString()} SP (HH > $${st.minUsd} USD = S$${Number(st.minSgd || 1.35).toFixed(2)}) chuẩn flow-video-mau.xlsx.`;
        sumEl.textContent = msg;
        setUiAlert('agStatusAlert', 'success', msg);
      } else if (st.status === 'error') {
        const msg = `Lỗi chạy quy trình: ${st.error || 'Không rõ'}`;
        sumEl.textContent = msg;
        setUiAlert('agStatusAlert', 'error', msg);
      } else if (st.status === 'stopped') {
        const msg = 'Đã dừng quy trình AI Agent theo yêu cầu.';
        sumEl.textContent = msg;
        setUiAlert('agStatusAlert', 'warning', msg);
      } else {
        setUiAlert('agStatusAlert', 'info', 'Sẵn sàng chạy AI Agent 5 bước. Nhập ngách bên dưới và bấm "Chạy AI Agent 5 Bước".');
      }
    }

    const speedBadge = document.getElementById('agSpeedBadge');
    if (speedBadge) {
      if ((st.status === 'running' || st.status === 'completed') && (st.speedPerMin > 0 || st.elapsedMs > 0)) {
        const sec = (Number(st.elapsedMs || 0) / 1000).toFixed(1);
        const cacheTxt = st.cacheHits > 0 ? ` · Cache: ${st.cacheHits}` : '';
        const thrTxt = st.imgConcurrency ? ` · ${st.imgConcurrency} luồng ảnh` : '';
        speedBadge.textContent = `${Number(st.speedPerMin || 0).toLocaleString()} SP/phút · ${sec}s${thrTxt}${cacheTxt}`;
        speedBadge.classList.remove('hidden');
      } else {
        speedBadge.classList.add('hidden');
      }
    }

    const badge = document.getElementById('agOutputFileBadge');
    const dlBtn = document.getElementById('btnAgentDownloadXlsx');
    const dlBtnLogs = document.getElementById('btnLogsDownloadXlsx');
    if (st.outputPath) {
      if (badge) {
        badge.textContent = `✓ ${st.outputPath.split(/[\\/]/).pop()}`;
        badge.className = 'badge badge-green';
        badge.title = st.outputPath;
      }
      if (dlBtn) dlBtn.classList.remove('hidden');
      if (dlBtnLogs) dlBtnLogs.classList.remove('hidden');
    }

    const grid = document.getElementById('agStepsGrid');
    if (grid && Array.isArray(st.steps)) {
      let doneSteps = 0;
      grid.innerHTML = st.steps
        .map((s) => {
          if (s.status === 'done') doneSteps++;
          const cardCls =
            s.status === 'done'
              ? 'is-done'
              : s.status === 'running'
              ? 'is-running'
              : s.status === 'error'
              ? 'is-error'
              : '';
          const badgeCls =
            s.status === 'done'
              ? 'badge-green'
              : s.status === 'running'
              ? 'badge-blue'
              : s.status === 'error'
              ? 'badge-red'
              : 'badge-gray';
          const statusLbl =
            s.status === 'done'
              ? '<span class="emj emj-pop" aria-hidden="true">✅</span> Xong'
              : s.status === 'running'
              ? '<span class="emj emj-hourglass" aria-hidden="true">⏳</span> Đang chạy'
              : s.status === 'error'
              ? '<span class="emj emj-wiggle" aria-hidden="true">❌</span> Lỗi'
              : 'Chờ';
          return `<div class="ag-step-card ${cardCls}">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:5px;">
              <strong style="font-size:12px;">Bước ${s.num}</strong>
              <span class="badge ${badgeCls}">${statusLbl}</span>
            </div>
            <div style="font-size:12.5px;font-weight:600;line-height:1.35;">${esc(s.name)}</div>
            <div class="prod-sub" style="margin-top:4px;">${esc(s.detail || '—')}</div>
          </div>`;
        })
        .join('');
      const prog = document.getElementById('agProgressFill');
      if (prog) {
        const pct = st.status === 'completed' ? 100 : Math.min(100, Math.round((doneSteps / 5) * 100));
        prog.style.width = `${pct}%`;
      }
    }

    agLatestLogs = Array.isArray(st.logs) ? st.logs : [];
    renderAgLogsBox();

    const items = Array.isArray(st.outputItems) ? st.outputItems : [];
    const cntEl = document.getElementById('agResultCount');
    if (cntEl) {
      const totalExp = Number(st.exportedCount || items.length);
      cntEl.textContent = `${totalExp.toLocaleString()} sản phẩm đã xuất`;
    }
    if (items.length !== agAllItems.length || (items.length > 0 && items[0]?.item_id !== agAllItems[0]?.item_id)) {
      agAllItems = items;
      agPageOffset = 0;
      renderAgResultsPage();
    } else if (items.length === 0 && agAllItems.length === 0) {
      renderAgResultsPage();
    }
  }

  async function loadAgentPipeline(firstBoot = false) {
    try {
      const data = await api('/api/agent/pipeline/state');
      renderAgentState(data.state, firstBoot ? data.config : null);
      if (data.state?.status === 'running') startAgentPolling();
    } catch (_) {}
  }

  function startAgentPolling() {
    if (agPollTimer) clearInterval(agPollTimer);
    agPollTimer = setInterval(async () => {
      try {
        const data = await api('/api/agent/pipeline/state');
        renderAgentState(data.state, null);
        if (data.state?.status !== 'running' && !data.state?.queue?.running) {
          clearInterval(agPollTimer);
          agPollTimer = null;
        }
      } catch (_) {}
    }, 1500);
  }

  ['agNicheInput', 'agKwCount', 'agMinUsd', 'agUsdToSgd', 'agPreMinPrice', 'agPreMaxPrice', 'agMaxVideos', 'agOutputDir', 'agImagesMode', 'agSpeedPreset', 'agImgThreads', 'agImgBatchSize', 'agEngineMode', 'agUseCacheChk', 'agCleanDescChk', 'agPushKhoChk'].forEach((id) => {
    document.getElementById(id)?.addEventListener('change', (e) => {
      e.currentTarget.dataset.userTouched = '1';
    });
  });

  document.getElementById('btnPrePriceSweetSpot')?.addEventListener('click', () => {
    const minEl = document.getElementById('agPreMinPrice');
    const maxEl = document.getElementById('agPreMaxPrice');
    if (!minEl || !maxEl) return;
    if (minEl.value === '15' && maxEl.value === '90') {
      minEl.value = '';
      maxEl.value = '';
    } else {
      minEl.value = '15';
      maxEl.value = '90';
    }
    minEl.dataset.userTouched = '1';
    maxEl.dataset.userTouched = '1';
  });

  function collectAgentRunBasePayload() {
    const rawMaxV = document.getElementById('agMaxVideos')?.value?.trim();
    const rawMinP = document.getElementById('agPreMinPrice')?.value?.trim();
    const rawMaxP = document.getElementById('agPreMaxPrice')?.value?.trim();
    return {
      niche: document.getElementById('agNicheInput')?.value.trim(),
      keyword_count: Number(document.getElementById('agKwCount')?.value) || 15,
      min_usd: Number(document.getElementById('agMinUsd')?.value) || 1.0,
      usd_to_sgd: Number(document.getElementById('agUsdToSgd')?.value) || 1.35,
      min_price_sgd: rawMinP ? Math.max(0, Number(rawMinP) || 0) : 0,
      max_price_sgd: rawMaxP ? Math.max(0, Number(rawMaxP) || 0) : 0,
      max_videos: rawMaxV === '' || Number(rawMaxV) <= 0 ? 0 : Number(rawMaxV),
      output_dir: document.getElementById('agOutputDir')?.value.trim(),
      images_mode: document.getElementById('agImagesMode')?.value || 'first',
      speed_preset: document.getElementById('agSpeedPreset')?.value || 'turbo',
      img_concurrency: Math.min(64, Math.max(1, Number(document.getElementById('agImgThreads')?.value) || 12)),
      img_batch_size: Math.min(15, Math.max(1, Number(document.getElementById('agImgBatchSize')?.value) || 8)),
      engine_mode: document.getElementById('agEngineMode')?.value || 'auto',
      use_asset_cache: document.getElementById('agUseCacheChk')?.checked !== false,
      clean_desc: document.getElementById('agCleanDescChk')?.checked !== false,
      blacklist_keywords: parseClientBlacklist(document.getElementById('agBlacklistInput')?.value || ''),
      push_to_kho: Boolean(document.getElementById('agPushKhoChk')?.checked),
    };
  }

  document.getElementById('btnAgentStart')?.addEventListener('click', async () => {
    try {
      const payload = collectAgentRunBasePayload();
      const res = await api('/api/agent/pipeline/run', { method: 'POST', body: JSON.stringify(payload) });
      renderAgentState(res.state, null);
      startAgentPolling();
    } catch (e) {
      showModal('Chưa thể chạy AI Agent 5 Bước', `<p class="text-red">${esc(e.message)}</p>`);
    }
  });

  // --- SMART FEATURE 1: RESULT PRESETS, LIVE FILTER & BATCH SPLIT EXCEL EXPORT ---
  document.querySelectorAll('#agResultPresetChips .ui-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      agResultPreset = btn.dataset.resPreset || 'all';
      document.querySelectorAll('#agResultPresetChips .ui-chip').forEach((b) => b.classList.toggle('active', b === btn));
      const minP = document.getElementById('agFilterMinPrice');
      const maxP = document.getElementById('agFilterMaxPrice');
      const minI = document.getElementById('agFilterMinImg');
      const sortEl = document.getElementById('agSortBySelect');
      if (agResultPreset === 'video_win') {
        if (minP) minP.value = '15';
        if (maxP) maxP.value = '90';
        if (minI) minI.value = '4';
        if (sortEl) sortEl.value = 'video_score';
      } else if (agResultPreset === 'high_comm') {
        if (minP) minP.value = '';
        if (maxP) maxP.value = '';
        if (minI) minI.value = '3';
        if (sortEl) sortEl.value = 'commission_money';
      } else {
        if (minP) minP.value = '';
        if (maxP) maxP.value = '';
        if (minI) minI.value = '';
      }
      agPageOffset = 0;
      renderAgResultsPage();
    });
  });

  ['agFilterMinPrice', 'agFilterMaxPrice', 'agFilterMinImg', 'agSortBySelect'].forEach((id) => {
    document.getElementById(id)?.addEventListener('input', () => {
      agPageOffset = 0;
      renderAgResultsPage();
    });
    document.getElementById(id)?.addEventListener('change', () => {
      agPageOffset = 0;
      renderAgResultsPage();
    });
  });

  document.getElementById('btnAgExportFiltered')?.addEventListener('click', async () => {
    const btn = document.getElementById('btnAgExportFiltered');
    const msgEl = document.getElementById('agExportFilteredMsg');
    const batchSize = Number(document.getElementById('agSplitBatchSize')?.value) || 0;
    const payload = {
      query: (document.getElementById('agSearchInput')?.value || '').trim(),
      min_price: Number(document.getElementById('agFilterMinPrice')?.value) || 0,
      max_price: Number(document.getElementById('agFilterMaxPrice')?.value) || 0,
      min_images: Number(document.getElementById('agFilterMinImg')?.value) || 0,
      min_comm_sgd: agResultPreset === 'high_comm' ? 5 : 0,
      sort_by: document.getElementById('agSortBySelect')?.value || 'video_score',
      clean_desc: document.getElementById('agCleanDescChk')?.checked !== false,
      blacklist_keywords: parseClientBlacklist(document.getElementById('agBlacklistInput')?.value || ''),
      batch_size: batchSize,
      open_dir: batchSize > 0,
    };

    if (btn) btn.disabled = true;
    if (msgEl) {
      msgEl.classList.remove('hidden');
      msgEl.textContent = batchSize > 0 ? `Đang chia lô ${batchSize} SP/file...` : 'Đang tạo file Excel chuẩn flow-video-mau.xlsx...';
      msgEl.className = 'status-msg muted';
    }
    try {
      const headers = { 'Content-Type': 'application/json' };
      const k = keyInput.value.trim();
      if (k) headers['X-Team-Key'] = k;
      if (activeWorkspace && activeWorkspace !== 'default') headers['X-Workspace'] = activeWorkspace;

      const resp = await fetch('/api/agent/pipeline/export-filtered', {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      if (!resp.ok) {
        const errJson = await resp.json().catch(() => ({}));
        throw new Error(errJson.error || `Lỗi HTTP ${resp.status}`);
      }
      if (batchSize > 0) {
        const data = await resp.json();
        if (msgEl) {
          msgEl.textContent = `✓ Đã chia ${Number(data.totalItems || 0).toLocaleString()} SP thành ${data.batchCount} file (${batchSize} SP/file) tại: ${data.batchDir}`;
          msgEl.className = 'status-msg text-green';
        }
      } else {
        const blob = await resp.blob();
        const cnt = resp.headers.get('X-Exported-Count') || '';
        const disp = resp.headers.get('Content-Disposition') || '';
        const fnMatch = disp.match(/filename="([^"]+)"/i);
        const fname = fnMatch ? fnMatch[1] : 'flow-video-filtered.xlsx';
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fname;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
        if (msgEl) {
          msgEl.textContent = `✓ Đã tải ${fname}${cnt ? ` (${Number(cnt).toLocaleString()} SP đã lọc & dọn mô tả sạch)` : ''}!`;
          msgEl.className = 'status-msg text-green';
        }
      }
    } catch (e) {
      if (msgEl) {
        msgEl.textContent = `× ${e.message}`;
        msgEl.className = 'status-msg text-red';
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  // --- SMART FEATURE 4: BRAND & KEYWORD BLACKLIST DRAWER ---
  document.getElementById('btnToggleBlacklistDrawer')?.addEventListener('click', (e) => {
    const drawer = document.getElementById('agBlacklistDrawer');
    if (!drawer) return;
    const isHidden = drawer.classList.toggle('hidden');
    e.currentTarget.classList.toggle('active', !isHidden);
  });

  document.getElementById('agBlacklistInput')?.addEventListener('input', (e) => {
    e.currentTarget.dataset.userTouched = '1';
    agPageOffset = 0;
    renderAgResultsPage();
  });

  document.querySelectorAll('.ag-bl-pack-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const inp = document.getElementById('agBlacklistInput');
      if (!inp) return;
      const merged = parseClientBlacklist(`${inp.value || ''}, ${btn.dataset.pack || ''}`);
      inp.value = merged.join(', ');
      inp.dataset.userTouched = '1';
      agPageOffset = 0;
      renderAgResultsPage();
    });
  });

  document.getElementById('btnClearBlacklist')?.addEventListener('click', () => {
    const inp = document.getElementById('agBlacklistInput');
    if (!inp) return;
    inp.value = '';
    inp.dataset.userTouched = '1';
    agPageOffset = 0;
    renderAgResultsPage();
  });

  document.getElementById('btnSaveBlacklist')?.addEventListener('click', async () => {
    const btn = document.getElementById('btnSaveBlacklist');
    const hint = document.getElementById('agBlacklistMatchHint');
    const terms = parseClientBlacklist(document.getElementById('agBlacklistInput')?.value || '');
    if (btn) btn.disabled = true;
    try {
      const res = await api('/api/agent/blacklist', {
        method: 'POST',
        body: JSON.stringify({ blacklist_keywords: terms }),
      });
      const saved = Array.isArray(res.blacklistKeywords) ? res.blacklistKeywords : terms;
      const inp = document.getElementById('agBlacklistInput');
      if (inp) inp.value = saved.join(', ');
      agPageOffset = 0;
      renderAgResultsPage();
      if (hint) {
        hint.textContent = `✓ Đã lưu ${saved.length} từ cấm vào hệ thống (áp dụng tự động cho cả Bước 3 và Xuất Excel)!`;
        hint.className = 'status-msg text-green';
      }
    } catch (e) {
      if (hint) {
        hint.textContent = `× Lỗi lưu từ cấm: ${e.message}`;
        hint.className = 'status-msg text-red';
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  // --- SMART FEATURE 2: MULTI-NICHE BATCH QUEUE & DAILY AUTO-SCHEDULE ---
  function updateQueueNicheCount() {
    const inp = document.getElementById('agQueueNichesInput');
    const badge = document.getElementById('agQueueCountBadge');
    const lines = String(inp?.value || '').split(/\r?\n|;/).map((s) => s.trim()).filter(Boolean);
    if (badge) badge.textContent = `${lines.length} ngách`;
  }

  document.getElementById('btnToggleBatchDrawer')?.addEventListener('click', (e) => {
    const drawer = document.getElementById('agBatchScheduleDrawer');
    if (!drawer) return;
    const isHidden = drawer.classList.toggle('hidden');
    e.currentTarget.classList.toggle('active', !isHidden);
  });

  document.getElementById('agQueueNichesInput')?.addEventListener('input', updateQueueNicheCount);
  document.querySelectorAll('.ag-niche-preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const inp = document.getElementById('agQueueNichesInput');
      if (!inp) return;
      const cur = inp.value.trim();
      const add = btn.dataset.niches || '';
      inp.value = cur ? `${cur}\n${add}` : add;
      updateQueueNicheCount();
    });
  });

  document.getElementById('btnAgentStartQueue')?.addEventListener('click', async () => {
    try {
      const rawNiches = (document.getElementById('agQueueNichesInput')?.value || '').trim();
      if (!rawNiches) {
        showModal('Chưa nhập danh sách ngách', '<p>Hãy nhập ít nhất 1 ngách (mỗi dòng 1 ngách) trước khi bấm Chạy hàng đợi.</p>');
        return;
      }
      const payload = { ...collectAgentRunBasePayload(), niches: rawNiches };
      const res = await api('/api/agent/pipeline/queue', { method: 'POST', body: JSON.stringify(payload) });
      renderAgentState(res.state, null);
      startAgentPolling();
    } catch (e) {
      showModal('Chưa thể chạy hàng đợi nhiều ngách', `<p class="text-red">${esc(e.message)}</p>`);
    }
  });

  function renderScheduleUI(sched) {
    if (!sched) return;
    const chk = document.getElementById('agSchedEnabled');
    const timeEl = document.getElementById('agSchedTime');
    const badge = document.getElementById('agSchedStateBadge');
    const dot = document.getElementById('agSchedChipDot');
    const txt = document.getElementById('agSchedStatusText');
    const queueInp = document.getElementById('agQueueNichesInput');

    if (chk) chk.checked = Boolean(sched.enabled);
    if (timeEl && sched.timeHHMM) timeEl.value = sched.timeHHMM;
    if (queueInp && !queueInp.value.trim() && Array.isArray(sched.niches) && sched.niches.length) {
      queueInp.value = sched.niches.join('\n');
      updateQueueNicheCount();
    }
    if (dot) dot.classList.toggle('hidden', !sched.enabled);
    const clockEmj = document.getElementById('agSchedClockEmj');
    if (clockEmj) clockEmj.classList.toggle('is-ringing', Boolean(sched.enabled));
    if (badge) {
      badge.textContent = sched.enabled ? `Đang bật (${sched.timeHHMM})` : 'Đang tắt';
      badge.className = `badge ${sched.enabled ? 'badge-green' : 'badge-gray'}`;
    }
    if (txt) {
      if (sched.enabled) {
        txt.textContent = `✓ Tự chạy hằng ngày lúc ${sched.timeHHMM} cho ${(sched.niches || []).length} ngách.${sched.lastRunSummary ? ' · ' + sched.lastRunSummary : ''}`;
        txt.className = 'status-msg text-green';
      } else {
        txt.textContent = sched.lastRunSummary ? `Đang tắt. Lần gần nhất: ${sched.lastRunSummary}` : 'Chưa bật lịch tự chạy.';
        txt.className = 'status-msg muted';
      }
    }
  }

  async function loadAgentSchedule() {
    try {
      const res = await api('/api/agent/schedule');
      if (res?.schedule) renderScheduleUI(res.schedule);
    } catch (_) {}
  }

  document.getElementById('btnSaveAgentSchedule')?.addEventListener('click', async () => {
    const enabled = Boolean(document.getElementById('agSchedEnabled')?.checked);
    const timeHHMM = document.getElementById('agSchedTime')?.value || '06:30';
    const rawNiches =
      (document.getElementById('agQueueNichesInput')?.value || '').trim() ||
      (document.getElementById('agNicheInput')?.value || '').trim();
    const base = collectAgentRunBasePayload();
    try {
      const res = await api('/api/agent/schedule', {
        method: 'POST',
        body: JSON.stringify({
          enabled,
          timeHHMM,
          niches: rawNiches,
          keywordCount: base.keyword_count,
          minUsd: base.min_usd,
          usdToSgd: base.usd_to_sgd,
          maxVideos: base.max_videos,
          speedPreset: base.speed_preset,
          cleanDesc: base.clean_desc,
        }),
      });
      renderScheduleUI(res.schedule);
    } catch (e) {
      const txt = document.getElementById('agSchedStatusText');
      if (txt) {
        txt.textContent = `× Lỗi lưu lịch: ${e.message}`;
        txt.className = 'status-msg text-red';
      }
    }
  });

  document.getElementById('btnAgentStop')?.addEventListener('click', async () => {
    await api('/api/agent/pipeline/stop', { method: 'POST' }).catch(() => {});
  });

  // --- AUTO-CHECKPOINT RECOVERY BANNER HANDLERS ---
  document.getElementById('btnAgResumeCheckpoint')?.addEventListener('click', async () => {
    const btn = document.getElementById('btnAgResumeCheckpoint');
    if (btn) btn.disabled = true;
    try {
      const res = await api('/api/agent/pipeline/resume', { method: 'POST', body: JSON.stringify({}) });
      renderAgentState(res.state, null);
      startAgentPolling();
    } catch (e) {
      showModal('Chưa thể tiếp tục phiên cào dở', `<p class="text-red">${esc(e.message)}</p>`);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  document.getElementById('btnAgExportCheckpoint')?.addEventListener('click', async () => {
    const btn = document.getElementById('btnAgExportCheckpoint');
    if (btn) btn.disabled = true;
    try {
      const headers = { 'Content-Type': 'application/json' };
      const k = keyInput.value.trim();
      if (k) headers['X-Team-Key'] = k;
      if (activeWorkspace && activeWorkspace !== 'default') headers['X-Workspace'] = activeWorkspace;
      const resp = await fetch('/api/agent/pipeline/export-checkpoint', {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      if (!resp.ok) {
        const errJson = await resp.json().catch(() => ({}));
        throw new Error(errJson.error || `Lỗi HTTP ${resp.status}`);
      }
      const blob = await resp.blob();
      const disp = resp.headers.get('Content-Disposition') || '';
      const fnMatch = disp.match(/filename="([^"]+)"/i);
      const fname = fnMatch ? fnMatch[1] : 'flow-video-rescue.xlsx';
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fname;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      await loadAgentPipeline(false);
    } catch (e) {
      showModal('Lỗi xuất SP đã cào được', `<p class="text-red">${esc(e.message)}</p>`);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  document.getElementById('btnAgDiscardCheckpoint')?.addEventListener('click', async () => {
    const btn = document.getElementById('btnAgDiscardCheckpoint');
    if (btn) btn.disabled = true;
    try {
      const res = await api('/api/agent/pipeline/discard-checkpoint', { method: 'POST', body: JSON.stringify({}) });
      renderAgentState(res.state, null);
    } catch (e) {
      showModal('Lỗi xóa phiên dở', `<p class="text-red">${esc(e.message)}</p>`);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  // --- HUMAN-IN-THE-LOOP SHOPEE SG COOKIE SYNC (AFTER USER VERIFIES / SOLVES CAPTCHA) ---
  let shopeeVerifyPoller = null;

  function renderShopeeVerifyUi(st) {
    if (!st) return;
    const capBtnTab2 = document.getElementById('btnCaptureShopeeVerify');
    const capBtnTab1 = document.getElementById('btnAgCaptureShopeeCookie');
    const msgEl = document.getElementById('shopeeVerifyStatusMsg');
    const isOpen = Boolean(st.open);
    if (capBtnTab2) capBtnTab2.classList.toggle('hidden', !isOpen);
    if (capBtnTab1) capBtnTab1.classList.toggle('hidden', !isOpen);
    if (msgEl && st.note) {
      msgEl.textContent = st.note;
      msgEl.className = `status-msg ${st.captured ? 'text-green' : isOpen ? 'text-blue' : 'muted'}`;
    }
    if (st.captured) {
      loadCommissionResources(false);
    }
    if (!isOpen && shopeeVerifyPoller) {
      clearInterval(shopeeVerifyPoller);
      shopeeVerifyPoller = null;
    }
  }

  async function triggerOpenShopeeVerify() {
    const msgEl = document.getElementById('shopeeVerifyStatusMsg');
    try {
      const res = await api('/api/commission/cookies/open-verify', {
        method: 'POST',
        body: JSON.stringify({ pool: 'storefront' }),
      });
      renderShopeeVerifyUi(res.status);
      if (shopeeVerifyPoller) clearInterval(shopeeVerifyPoller);
      shopeeVerifyPoller = setInterval(async () => {
        try {
          const pollRes = await api('/api/commission/cookies/verify-status');
          renderShopeeVerifyUi(pollRes.status);
        } catch (_) {}
      }, 2000);
    } catch (e) {
      if (msgEl) {
        msgEl.textContent = '✕ ' + e.message;
        msgEl.className = 'status-msg text-red';
      } else {
        showModal('Không mở được cửa sổ xác minh Shopee.sg', `<p class="text-red">${esc(e.message)}</p>`);
      }
    }
  }

  async function triggerCaptureShopeeCookie() {
    const msgEl = document.getElementById('shopeeVerifyStatusMsg');
    try {
      const res = await api('/api/commission/cookies/capture-now', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      renderShopeeVerifyUi(res.status);
      if (res.status?.note) {
        setUiAlert('agStatusAlert', 'success', res.status.note);
      }
    } catch (e) {
      if (msgEl) {
        msgEl.textContent = '✕ ' + e.message;
        msgEl.className = 'status-msg text-red';
      } else {
        showModal('Chưa hút được Cookie Shopee.sg', `<p class="text-red">${esc(e.message)}</p>`);
      }
    }
  }

  document.getElementById('btnOpenShopeeVerify')?.addEventListener('click', triggerOpenShopeeVerify);
  document.getElementById('btnCaptureShopeeVerify')?.addEventListener('click', triggerCaptureShopeeCookie);
  document.getElementById('btnAgRefreshShopeeCookie')?.addEventListener('click', triggerOpenShopeeVerify);
  document.getElementById('btnAgCaptureShopeeCookie')?.addEventListener('click', triggerCaptureShopeeCookie);

  // ==========================================================================
  // MULTI-ACCOUNT SHOPEE SG MANAGER (ISOLATED PROFILES + WEB COOKIE LOGIN)
  // ==========================================================================
  let cachedSgAccounts = [];
  let sgAccPoller = null;

  function setSgAccMsg(text, level = 'muted') {
    const el = document.getElementById('sgAccStatusMsg');
    if (!el) return;
    el.textContent = text || '';
    el.className = `status-msg ${level === 'ok' ? 'text-green' : level === 'err' ? 'text-red' : level === 'info' ? 'text-blue' : 'muted'}`;
  }

  function renderSgAccountsTable(accounts = []) {
    cachedSgAccounts = accounts;
    const badge = document.getElementById('sgAccCountBadge');
    const tbody = document.getElementById('sgAccTbody');
    const withCk = accounts.filter((a) => a.has_cookie).length;
    if (badge) {
      badge.textContent = `${accounts.length} tài khoản · ${withCk} có Cookie`;
      badge.className = `badge ${withCk > 0 ? 'badge-green' : 'badge-blue'}`;
    }

    const anyOpen = accounts.some((a) => a.browser_open);
    if (anyOpen && !sgAccPoller) {
      sgAccPoller = setInterval(() => loadShopeeAccounts(true), 2500);
    } else if (!anyOpen && sgAccPoller) {
      clearInterval(sgAccPoller);
      sgAccPoller = null;
    }

    if (!tbody) return;
    if (!accounts.length) {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align:center;color:var(--muted);padding:20px;">Chưa có tài khoản nào. Bấm <strong>+ Thêm tài khoản</strong> hoặc <strong>⬇️ Nạp từ Bể Cookie</strong> để quản lý từng nick độc lập!</td></tr>`;
      return;
    }

    tbody.innerHTML = accounts
      .map((a, idx) => {
        const poolLbl = a.pool === 'affiliate' ? '<span class="badge badge-blue">Affiliate</span>' : '<span class="badge badge-gray">Cào SP</span>';
        const openBadge = a.browser_open ? '<span class="badge badge-blue">🟢 Đang mở</span>' : '';
        const ckBadge = a.has_cookie
          ? `<span class="badge badge-green">✓ ${Number(a.cookie_count || 0)} cookie</span>${a.spc_u ? ` <span class="mono prod-sub">SPC_U=${esc(a.spc_u)}</span>` : ''}`
          : `<span class="badge badge-orange">Chưa có Cookie</span>`;
        const noteLine = a.live_note || a.status_note || '';
        const timeStr = a.last_sync_at ? ` · ${new Date(a.last_sync_at).toLocaleTimeString('vi-VN')}` : '';
        return `<tr>
          <td class="mono muted">${idx + 1}</td>
          <td>
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <strong>${esc(a.label)}</strong> ${poolLbl} ${openBadge}
            </div>
            <div class="prod-sub" style="margin-top:3px;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              ${a.username ? `<span class="mono">${esc(a.username)}</span><button type="button" class="btn btn-ghost btn-xs sg-acc-copy-field" data-val="${esc(a.username)}">Copy User</button>` : '<span class="muted">Đăng nhập bằng Cookie Web</span>'}
              ${a.password ? `<button type="button" class="btn btn-ghost btn-xs sg-acc-copy-field" data-val="${esc(a.password)}">Copy Pass</button>` : ''}
            </div>
          </td>
          <td class="mono prod-sub">${a.proxy ? esc(a.proxy) : '<span class="muted">Trực tiếp</span>'}</td>
          <td>
            <div>${ckBadge}<span class="prod-sub">${esc(timeStr)}</span></div>
            ${noteLine ? `<div class="prod-sub" style="margin-top:3px;">${esc(noteLine)}</div>` : ''}
          </td>
          <td>
            <div class="btn-group" style="gap:6px;flex-wrap:wrap;">
              <button type="button" class="btn ${a.browser_open ? 'btn-ghost' : 'btn-primary'} btn-xs sg-acc-open" data-id="${esc(a.id)}">${a.has_cookie ? '🔑 Mở bằng Cookie' : '🌐 Mở đăng nhập'}</button>
              <button type="button" class="btn ${a.browser_open ? 'btn-primary' : 'btn-ghost'} btn-xs sg-acc-capture" data-id="${esc(a.id)}" title="Hút toàn bộ Cookie shopee.sg (kèm HttpOnly) từ cửa sổ đang mở &amp; đẩy vào Bể Cookie">📥 Lấy Cookie</button>
              <button type="button" class="btn btn-ghost btn-xs sg-acc-paste-ck" data-id="${esc(a.id)}" title="Dán Cookie Web hoặc nạp file .json mới vào nick này">🍪 Dán / JSON</button>
              ${a.cookies_json ? `<button type="button" class="btn btn-ghost btn-xs sg-acc-copy-json" data-id="${esc(a.id)}" title="Copy định dạng JSON Cookie-Editor">JSON</button>` : ''}
              ${a.has_cookie ? `<button type="button" class="btn btn-ghost btn-xs sg-acc-copy-ck" data-id="${esc(a.id)}">Copy</button>` : ''}
              <button type="button" class="btn btn-ghost btn-xs sg-acc-del" data-id="${esc(a.id)}" title="Xóa tài khoản &amp; Profile">✕</button>
            </div>
          </td>
        </tr>`;
      })
      .join('');

    tbody.querySelectorAll('.sg-acc-copy-field').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(btn.dataset.val || '');
          const orig = btn.textContent;
          btn.textContent = '✓ Đã copy';
          setTimeout(() => { btn.textContent = orig; }, 1100);
        } catch (_) {}
      });
    });

    tbody.querySelectorAll('.sg-acc-open').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.id;
        btn.disabled = true;
        try {
          const res = await api(`/api/shopee-accounts/${encodeURIComponent(id)}/open`, { method: 'POST', body: JSON.stringify({}) });
          setSgAccMsg(res.note || 'Đã mở cửa sổ trình duyệt riêng cho tài khoản.', 'info');
          await loadShopeeAccounts(false);
        } catch (e) {
          setSgAccMsg('✕ ' + e.message, 'err');
        } finally {
          btn.disabled = false;
        }
      });
    });

    tbody.querySelectorAll('.sg-acc-capture').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.id;
        btn.disabled = true;
        try {
          const res = await api(`/api/shopee-accounts/${encodeURIComponent(id)}/capture`, {
            method: 'POST',
            body: JSON.stringify({ close_after: true }),
          });
          setSgAccMsg(res.note || '✓ Đã lấy Cookie & cập nhật vào Bể Cookie!', 'ok');
          await Promise.all([loadShopeeAccounts(false), loadCommissionResources(false)]);
        } catch (e) {
          setSgAccMsg('✕ ' + e.message, 'err');
        } finally {
          btn.disabled = false;
        }
      });
    });

    tbody.querySelectorAll('.sg-acc-paste-ck').forEach((btn) => {
      btn.addEventListener('click', () => {
        const acc = cachedSgAccounts.find((x) => x.id === btn.dataset.id);
        if (!acc) return;
        showModal(
          `🍪 Nạp Cookie Web / JSON cho "${esc(acc.label)}"`,
          `<div class="form-stack">
            <div class="field-label-row">
              <p class="muted" style="margin:0;">Dán JSON (Cookie-Editor, J2Team, Key-Value) hoặc chuỗi Header <code>SPC_ST=...</code>.</p>
              <button type="button" id="btnModalPickJsonFile" class="btn btn-ghost btn-xs">📁 Chọn file .json</button>
              <input type="file" id="modalJsonFileInput" accept=".json,.txt" class="hidden" />
            </div>
            <textarea id="modalPasteSgCookie" rows="5" class="mono-input" placeholder='[{"name":"SPC_ST","value":"...","domain":".shopee.sg"}] hoặc SPC_ST=...; SPC_U=...'></textarea>
            <div id="modalJsonPreviewHint" class="prod-sub muted"></div>
            <div class="btn-group">
              <button type="button" id="btnModalSaveSgCk" class="btn btn-primary btn-sm">💾 Lưu &amp; Đẩy vào Bể Cookie</button>
              <button type="button" id="btnModalSaveOpenSgCk" class="btn btn-ghost btn-sm">🔑 Lưu &amp; Mở trình duyệt ngay</button>
            </div>
          </div>`
        );
        const updateModalPreview = () => {
          const hint = document.getElementById('modalJsonPreviewHint');
          const raw = (document.getElementById('modalPasteSgCookie')?.value || '').trim();
          if (!hint) return;
          const info = inspectWebJsonClient(raw);
          hint.textContent = info.text;
          hint.className = `prod-sub ${info.ok ? 'text-green' : info.err ? 'text-red' : 'muted'}`;
        };
        document.getElementById('modalPasteSgCookie')?.addEventListener('input', updateModalPreview);
        document.getElementById('btnModalPickJsonFile')?.addEventListener('click', () => {
          document.getElementById('modalJsonFileInput')?.click();
        });
        document.getElementById('modalJsonFileInput')?.addEventListener('change', async (ev) => {
          const f = ev.target.files?.[0];
          if (!f) return;
          const txt = await f.text();
          const ta = document.getElementById('modalPasteSgCookie');
          if (ta) ta.value = txt;
          updateModalPreview();
        });
        const saveCookieFromModal = async (andOpen) => {
          const raw = (document.getElementById('modalPasteSgCookie')?.value || '').trim();
          if (!raw) return;
          try {
            await api(`/api/shopee-accounts/${encodeURIComponent(acc.id)}`, {
              method: 'PATCH',
              body: JSON.stringify({ cookies_json: raw }),
            });
            document.getElementById('modalClose')?.click();
            if (andOpen) {
              await api(`/api/shopee-accounts/${encodeURIComponent(acc.id)}/open`, { method: 'POST', body: JSON.stringify({}) });
            }
            setSgAccMsg(`✓ Đã nạp Cookie Web mới cho "${acc.label}" & tự cập nhật Bể Cookie!`, 'ok');
            await Promise.all([loadShopeeAccounts(false), loadCommissionResources(false)]);
          } catch (e) {
            setSgAccMsg('✕ ' + e.message, 'err');
          }
        };
        document.getElementById('btnModalSaveSgCk')?.addEventListener('click', () => saveCookieFromModal(false));
        document.getElementById('btnModalSaveOpenSgCk')?.addEventListener('click', () => saveCookieFromModal(true));
      });
    });

    tbody.querySelectorAll('.sg-acc-copy-json').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const acc = cachedSgAccounts.find((x) => x.id === btn.dataset.id);
        if (!acc?.cookies_json) return;
        try {
          await navigator.clipboard.writeText(acc.cookies_json);
          const orig = btn.textContent;
          btn.textContent = '✓ JSON';
          setTimeout(() => { btn.textContent = orig; }, 1200);
        } catch (_) {}
      });
    });

    tbody.querySelectorAll('.sg-acc-copy-ck').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const acc = cachedSgAccounts.find((x) => x.id === btn.dataset.id);
        if (!acc?.cookie_header) return;
        try {
          await navigator.clipboard.writeText(acc.cookie_header);
          const orig = btn.textContent;
          btn.textContent = '✓ Đã copy';
          setTimeout(() => { btn.textContent = orig; }, 1200);
        } catch (_) {}
      });
    });

    tbody.querySelectorAll('.sg-acc-del').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.id;
        await api(`/api/shopee-accounts/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
        await loadShopeeAccounts(false);
      });
    });
  }

  async function loadShopeeAccounts(silent = false) {
    try {
      const prevWithCk = cachedSgAccounts.filter((a) => a.has_cookie).length;
      const res = await api('/api/shopee-accounts');
      const list = Array.isArray(res.accounts) ? res.accounts : [];
      renderSgAccountsTable(list);
      const nextWithCk = list.filter((a) => a.has_cookie).length;
      if (silent && nextWithCk > prevWithCk) {
        loadCommissionResources(false);
      }
    } catch (_) {}
  }

  function inspectWebJsonClient(raw) {
    const t = String(raw || '').replace(/^\uFEFF/, '').trim();
    if (!t) return { ok: false, err: false, text: 'Chưa dán JSON' };
    if (t.startsWith('[') || t.startsWith('{')) {
      try {
        const parsed = JSON.parse(t.replace(/,\s*([}\]])/g, '$1'));
        if (
          Array.isArray(parsed) &&
          parsed.length > 0 &&
          parsed.every((x) => x && typeof x === 'object' && (Array.isArray(x.cookies) || typeof x.cookie === 'string'))
        ) {
          return { ok: true, err: false, text: `✓ Phát hiện mảng ${parsed.length} tài khoản JSON sẵn sàng nhập` };
        }
        let arr = [];
        if (Array.isArray(parsed)) arr = parsed;
        else if (Array.isArray(parsed.cookies)) arr = parsed.cookies;
        else if (Array.isArray(parsed.data)) arr = parsed.data;
        else if (parsed && typeof parsed === 'object') {
          arr = Object.entries(parsed)
            .filter(([, v]) => v !== null && v !== undefined && typeof v !== 'object')
            .map(([name, value]) => ({ name, value: String(value) }));
        }
        if (!arr.length) return { ok: false, err: true, text: '✕ JSON rỗng, không thấy cookie nào' };
        const byName = new Map(arr.map((c) => [String(c.name || '').toLowerCase(), String(c.value ?? '')]));
        const spcU = byName.get('spc_u') || '';
        const hasSt = byName.has('spc_st');
        const hasCsrf = byName.has('csrftoken');
        const flags = [hasSt ? 'SPC_ST' : '', hasCsrf ? 'csrftoken' : ''].filter(Boolean).join(' + ');
        return {
          ok: true,
          err: false,
          text: `✓ JSON hợp lệ: ${arr.length} cookie${spcU && spcU !== '-' ? ` · SPC_U=${spcU}` : ''}${flags ? ` · có ${flags}` : ''}`,
        };
      } catch (e) {
        return { ok: false, err: true, text: '✕ JSON chưa đúng cú pháp: ' + e.message };
      }
    }
    const pairs = t.split(';').filter((s) => s.includes('=')).length;
    if (pairs > 0) return { ok: true, err: false, text: `✓ Chuỗi Cookie Header: ${pairs} cặp giá trị` };
    return { ok: false, err: true, text: '✕ Không nhận diện được định dạng Cookie JSON hoặc Header' };
  }

  function closeAllSgAccDrawers() {
    document.getElementById('sgAccJsonBox')?.classList.add('hidden');
    document.getElementById('sgAccAddBox')?.classList.add('hidden');
    document.getElementById('sgAccBulkBox')?.classList.add('hidden');
  }

  document.getElementById('btnToggleJsonSgAcc')?.addEventListener('click', () => {
    const box = document.getElementById('sgAccJsonBox');
    const willOpen = box?.classList.contains('hidden');
    closeAllSgAccDrawers();
    if (willOpen) box?.classList.remove('hidden');
  });
  document.getElementById('btnCancelJsonSgAcc')?.addEventListener('click', () => {
    document.getElementById('sgAccJsonBox')?.classList.add('hidden');
  });

  document.getElementById('sgJsonInput')?.addEventListener('input', (e) => {
    const hint = document.getElementById('sgJsonPreviewHint');
    if (!hint) return;
    const info = inspectWebJsonClient(e.target.value);
    hint.textContent = info.text;
    hint.className = `prod-sub ${info.ok ? 'text-green' : info.err ? 'text-red' : 'muted'}`;
  });

  document.getElementById('btnPickSgJsonFiles')?.addEventListener('click', () => {
    document.getElementById('sgJsonFileInput')?.click();
  });

  document.getElementById('sgJsonFileInput')?.addEventListener('change', async (ev) => {
    const files = Array.from(ev.target.files || []);
    ev.target.value = '';
    if (!files.length) return;
    try {
      const entries = [];
      for (const f of files) {
        const text = await f.text();
        const baseName = String(f.name || '').replace(/\.(json|txt)$/i, '').trim();
        entries.push({ label: baseName, raw: text });
      }
      const res = await api('/api/shopee-accounts/import-json', {
        method: 'POST',
        body: JSON.stringify({
          entries,
          proxy: document.getElementById('sgJsonProxy')?.value.trim() || '',
          pool: document.getElementById('sgJsonPool')?.value || 'storefront',
        }),
      });
      document.getElementById('sgAccJsonBox')?.classList.add('hidden');
      setSgAccMsg(
        `✓ Đã nhập ${res.total} file JSON Web (${res.createdCount} tạo mới · ${res.updatedCount} cập nhật theo SPC_U) & tự đồng bộ vào Bể Cookie!`,
        'ok'
      );
      await Promise.all([loadShopeeAccounts(false), loadCommissionResources(false)]);
    } catch (e) {
      setSgAccMsg('✕ Lỗi nhập file JSON: ' + e.message, 'err');
    }
  });

  async function submitSgJsonImport(openAfter = false) {
    const raw = (document.getElementById('sgJsonInput')?.value || '').trim();
    if (!raw) {
      setSgAccMsg('⚠️ Hãy dán nội dung JSON Cookie Web hoặc chọn file .json trước.', 'err');
      return;
    }
    try {
      const res = await api('/api/shopee-accounts/import-json', {
        method: 'POST',
        body: JSON.stringify({
          raw_json: raw,
          label: document.getElementById('sgJsonLabel')?.value.trim() || '',
          proxy: document.getElementById('sgJsonProxy')?.value.trim() || '',
          pool: document.getElementById('sgJsonPool')?.value || 'storefront',
        }),
      });
      ['sgJsonInput', 'sgJsonLabel', 'sgJsonProxy'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.value = '';
      });
      const hint = document.getElementById('sgJsonPreviewHint');
      if (hint) { hint.textContent = 'Chưa dán JSON'; hint.className = 'prod-sub muted'; }
      document.getElementById('sgAccJsonBox')?.classList.add('hidden');

      if (openAfter && res.firstAccountId) {
        await api(`/api/shopee-accounts/${encodeURIComponent(res.firstAccountId)}/open`, {
          method: 'POST',
          body: JSON.stringify({}),
        });
        setSgAccMsg(`✓ Đã nhập JSON Web & mở trình duyệt đăng nhập sẵn (${res.total} nick)!`, 'info');
      } else {
        setSgAccMsg(
          `✓ Đã nhập JSON Web (${res.createdCount} tạo mới · ${res.updatedCount} cập nhật) & tự đẩy vào Bể Cookie!`,
          'ok'
        );
      }
      await Promise.all([loadShopeeAccounts(false), loadCommissionResources(false)]);
    } catch (e) {
      setSgAccMsg('✕ ' + e.message, 'err');
    }
  }

  document.getElementById('btnDoImportSgJson')?.addEventListener('click', () => submitSgJsonImport(false));
  document.getElementById('btnDoImportOpenSgJson')?.addEventListener('click', () => submitSgJsonImport(true));

  document.getElementById('btnToggleAddSgAcc')?.addEventListener('click', () => {
    const box = document.getElementById('sgAccAddBox');
    const willOpen = box?.classList.contains('hidden');
    closeAllSgAccDrawers();
    if (willOpen) box?.classList.remove('hidden');
  });
  document.getElementById('btnCancelAddSgAcc')?.addEventListener('click', () => {
    document.getElementById('sgAccAddBox')?.classList.add('hidden');
  });
  document.getElementById('btnToggleBulkSgAcc')?.addEventListener('click', () => {
    const box = document.getElementById('sgAccBulkBox');
    const willOpen = box?.classList.contains('hidden');
    closeAllSgAccDrawers();
    if (willOpen) box?.classList.remove('hidden');
  });
  document.getElementById('btnCancelBulkSgAcc')?.addEventListener('click', () => {
    document.getElementById('sgAccBulkBox')?.classList.add('hidden');
  });

  async function submitNewSgAccount(openAfter = false) {
    const payload = {
      label: document.getElementById('sgAccLabel')?.value.trim(),
      username: document.getElementById('sgAccUser')?.value.trim(),
      password: document.getElementById('sgAccPass')?.value.trim(),
      proxy: document.getElementById('sgAccProxy')?.value.trim(),
      pool: document.getElementById('sgAccPool')?.value || 'storefront',
      cookie_header: document.getElementById('sgAccCookie')?.value.trim(),
    };
    try {
      const res = await api('/api/shopee-accounts', { method: 'POST', body: JSON.stringify(payload) });
      ['sgAccLabel', 'sgAccUser', 'sgAccPass', 'sgAccProxy', 'sgAccCookie'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.value = '';
      });
      document.getElementById('sgAccAddBox')?.classList.add('hidden');
      if (openAfter && res.account?.id) {
        await api(`/api/shopee-accounts/${encodeURIComponent(res.account.id)}/open`, { method: 'POST', body: JSON.stringify({}) });
        setSgAccMsg(`✓ Đã tạo & mở cửa sổ trình duyệt riêng cho "${res.account.label}"!`, 'info');
      } else {
        setSgAccMsg(`✓ Đã thêm tài khoản "${res.account?.label || ''}"!`, 'ok');
      }
      await Promise.all([loadShopeeAccounts(false), loadCommissionResources(false)]);
    } catch (e) {
      setSgAccMsg('✕ ' + e.message, 'err');
    }
  }

  document.getElementById('btnSaveNewSgAcc')?.addEventListener('click', () => submitNewSgAccount(false));
  document.getElementById('btnSaveAndOpenSgAcc')?.addEventListener('click', () => submitNewSgAccount(true));

  document.getElementById('btnDoBulkSgAcc')?.addEventListener('click', async () => {
    const raw = document.getElementById('sgAccBulkInput')?.value.trim();
    if (!raw) return;
    try {
      const res = await api('/api/shopee-accounts', {
        method: 'POST',
        body: JSON.stringify({ bulk_text: raw, pool: 'storefront' }),
      });
      document.getElementById('sgAccBulkInput').value = '';
      document.getElementById('sgAccBulkBox')?.classList.add('hidden');
      setSgAccMsg(`✓ Đã nhập ${res.count} tài khoản Shopee SG mới!`, 'ok');
      await loadShopeeAccounts(false);
    } catch (e) {
      setSgAccMsg('✕ ' + e.message, 'err');
    }
  });

  document.getElementById('btnImportPoolToAccs')?.addEventListener('click', async () => {
    try {
      const res = await api('/api/shopee-accounts/import-from-pool', { method: 'POST', body: JSON.stringify({}) });
      setSgAccMsg(
        res.imported > 0
          ? `✓ Đã nạp ${res.imported} nick từ Bể Cookie vào danh sách quản lý (bấm "🔑 Mở bằng Cookie" để mở trình duyệt đăng nhập sẵn)!`
          : 'Tất cả Cookie trong Bể đã có sẵn trong danh sách tài khoản.',
        res.imported > 0 ? 'ok' : 'muted'
      );
      await loadShopeeAccounts(false);
    } catch (e) {
      setSgAccMsg('✕ ' + e.message, 'err');
    }
  });

  document.getElementById('btnSyncAllSgAccs')?.addEventListener('click', async () => {
    try {
      const res = await api('/api/shopee-accounts/sync-all', { method: 'POST', body: JSON.stringify({}) });
      setSgAccMsg(`✓ Đã đồng bộ ${res.synced} tài khoản vào Bể Cookie (Tổng bể: ${res.totalPoolCount})!`, 'ok');
      await loadCommissionResources(false);
    } catch (e) {
      setSgAccMsg('✕ ' + e.message, 'err');
    }
  });

  document.getElementById('btnAgentDownloadXlsx')?.addEventListener('click', () => {
    const p = appendWsParam(new URLSearchParams());
    const k = keyInput.value.trim();
    if (k) p.set('key', k);
    window.location.href = '/api/agent/pipeline/download' + (p.toString() ? '?' + p.toString() : '');
  });

  document.getElementById('agSearchInput')?.addEventListener('input', () => {
    agPageOffset = 0;
    renderAgResultsPage();
  });
  document.getElementById('agPrevPageBtn')?.addEventListener('click', () => {
    agPageOffset = Math.max(0, agPageOffset - AG_PAGE_SIZE);
    renderAgResultsPage();
  });
  document.getElementById('agNextPageBtn')?.addEventListener('click', () => {
    agPageOffset += AG_PAGE_SIZE;
    renderAgResultsPage();
  });

  document.getElementById('btnAgentOpenOutDir')?.addEventListener('click', () => {
    api('/api/agent/pipeline/open-output-dir', { method: 'POST' }).catch(() => {});
  });

  // ==========================================================================
  // AUTO-UPDATE CHECKER & 1-CLICK GITHUB UPDATE IN HEADER
  // ==========================================================================
  let cachedUpdateInfo = null;

  function renderAppUpdateBtn(info) {
    cachedUpdateInfo = info || null;
    const btn = document.getElementById('btnAppUpdate');
    const lbl = document.getElementById('appVersionLabel');
    if (!btn || !lbl) return;
    const curVer = info?.current?.version || info?.version?.version || '2.1.0';
    if (info?.hasUpdate && info?.latest?.version) {
      btn.classList.remove('btn-ghost');
      btn.classList.add('btn-primary');
      lbl.innerHTML = `<span class="emj emj-tada" aria-hidden="true">⬆️</span> Cập nhật v${esc(info.latest.version)}`;
      btn.title = `Bấm để tải & cập nhật lên v${info.latest.version} ngay (${info.latest.notes || 'Bản mới từ GitHub'})`;
    } else {
      btn.classList.remove('btn-primary');
      btn.classList.add('btn-ghost');
      lbl.textContent = `v${curVer}`;
      btn.title = info?.configured
        ? `Đang dùng bản mới nhất v${curVer} (${info.repo}) — Bấm để kiểm tra lại`
        : `Phiên bản v${curVer} — Bấm để kiểm tra bản cập nhật GitHub`;
    }
  }

  async function checkAppUpdateSilent() {
    try {
      const info = await api('/api/system/check-update');
      renderAppUpdateBtn(info);
      return info;
    } catch (_) {
      return null;
    }
  }

  async function waitForServerBackOnline(expectedVersion) {
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 700));
      try {
        const r = await fetch('/api/health?t=' + Date.now(), { cache: 'no-store' });
        if (r.ok) {
          const j = await r.json().catch(() => ({}));
          if (!expectedVersion || j.version === expectedVersion || i >= 4) {
            window.location.reload();
            return;
          }
        }
      } catch (_) {}
    }
    window.location.reload();
  }

  document.getElementById('btnAppUpdate')?.addEventListener('click', async () => {
    const btn = document.getElementById('btnAppUpdate');
    const lbl = document.getElementById('appVersionLabel');
    if (btn) btn.disabled = true;
    try {
      const info = await checkAppUpdateSilent();
      if (!info) {
        showModal('Kiểm tra cập nhật', '<p class="text-red">Không kiểm tra được trạng thái cập nhật.</p>');
        return;
      }
      if (!info.configured) {
        showModal(
          `Phiên bản hiện tại: v${esc(info.current?.version || '2.1.0')}`,
          `<p>Chưa gắn địa chỉ GitHub Repo trong <code>updater-config.json</code>.</p><p class="muted">Sau khi đẩy lên GitHub, app sẽ tự kiểm tra & cập nhật mỗi lần khởi động lại.</p>`
        );
        return;
      }
      if (!info.ok) {
        showModal('Không kết nối được GitHub', `<p class="text-red">${esc(info.error || 'Lỗi mạng')}</p>`);
        return;
      }
      if (!info.hasUpdate) {
        showModal(
          `Đang dùng bản mới nhất (v${esc(info.current?.version || '')})`,
          `<p class="text-green">✓ App của bạn đã là bản mới nhất từ GitHub (<code>${esc(info.repo)}</code> · build ${Number(info.current?.build || 1)}).</p>` +
            `<p class="muted" style="margin-top:8px;">Mỗi lần khởi động lại <strong>ShopeeSGHunter.exe</strong>, app sẽ tự kiểm tra và tải bản mới (nếu có) mà vẫn giữ nguyên 100% Cookie, API Key & dữ liệu riêng của bạn.</p>`
        );
        return;
      }

      if (lbl) lbl.textContent = 'Đang cập nhật...';
      showModal(
        `Đang cập nhật lên v${esc(info.latest.version)}...`,
        `<p><strong>Ghi chú bản mới:</strong> ${esc(info.latest.notes || 'Cải tiến hiệu năng & sửa lỗi')}</p>` +
          `<p class="muted" style="margin-top:8px;">Đang tải gói mới từ GitHub (giữ nguyên toàn bộ dữ liệu & Cookie) và tự khởi động lại App...</p>`
      );
      const res = await api('/api/system/apply-update', {
        method: 'POST',
        body: JSON.stringify({ restart: true }),
      });
      if (res.ok && res.updated) {
        await waitForServerBackOnline(res.newVersion);
      } else {
        showModal('Cập nhật', `<p>${esc(res.message || 'Không có thay đổi mới.')}</p>`);
      }
    } catch (e) {
      showModal('Lỗi cập nhật', `<p class="text-red">${esc(e.message)}</p>`);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  async function refreshAll(firstBoot = false) {
    await Promise.all([
      loadCommissionResources(firstBoot),
      loadMuseApiConfig(),
      loadMuseAutoLogin(),
      loadProjectMuseAccounts(),
      loadChromeFleet(),
      loadAgentPipeline(firstBoot),
      loadAgentSchedule(),
      loadShopeeAccounts(false),
      firstBoot ? checkAppUpdateSilent() : Promise.resolve(),
    ]);
  }

  document.getElementById('refreshBtn').addEventListener('click', () => refreshAll(false));
  refreshAll(true);
})();
