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
      advToggleBtn.textContent = on ? '✓ Đang bật nâng cao' : 'Nâng cao';
    }
  }
  applyAdvMode(localStorage.getItem('sg_adv_mode') === '1');
  advToggleBtn?.addEventListener('click', () => {
    const next = !document.body.classList.contains('adv-mode-on');
    localStorage.setItem('sg_adv_mode', next ? '1' : '0');
    applyAdvMode(next);
  });

  // Beginner 3-step quick guide modal
  document.getElementById('btnOpenBeginnerGuide')?.addEventListener('click', () => {
    showModal(
      'Hướng dẫn nhanh (3 bước cho người mới)',
      `<p class="muted" style="margin-top:0;">Bạn chỉ cần làm đúng 3 bước đơn giản dưới đây để có ngay file Excel sản phẩm chuẩn làm Video AI:</p>
      <div class="guide-steps-list">
        <div class="guide-step-item">
          <span class="setup-step-num">1</span>
          <div>
            <strong>Kết nối tài khoản (Chỉ làm 1 lần đầu)</strong>
            <p>Mở tab <strong>Kết nối &amp; Tài khoản</strong> → dán <strong>API Key</strong> và <strong>Cookie Shopee SG</strong> (hoặc bấm <em>Nạp file .json / .txt</em>) rồi bấm <strong>Lưu</strong>. Khi góc trên báo xanh <em>"● Đã kết nối sẵn sàng"</em> là xong.</p>
          </div>
        </div>
        <div class="guide-step-item">
          <span class="setup-step-num">2</span>
          <div>
            <strong>Nhập chủ đề &amp; Bấm "Bắt đầu tìm"</strong>
            <p>Quay lại tab <strong>Tìm sản phẩm</strong>, chọn nhanh 1 chủ đề gợi ý (VD: <em>Đồ nhà bếp</em>) hoặc gõ bất kỳ sản phẩm nào bạn muốn bán → bấm <strong>🚀 Bắt đầu tìm</strong>. Hệ thống đã bật sẵn cấu hình nhanh &amp; chuẩn nhất.</p>
          </div>
        </div>
        <div class="guide-step-item">
          <span class="setup-step-num">3</span>
          <div>
            <strong>Tải file Excel &amp; Đưa vào Tool Video AI</strong>
            <p>Chờ vài phút hệ thống tự lọc sản phẩm hoa hồng cao, tải đủ ảnh và dọn sạch mô tả. Xong là bấm <strong>📥 Tải file Excel</strong> (hoặc <em>Mở thư mục lưu</em>) để sử dụng ngay!</p>
          </div>
        </div>
      </div>`
    );
  });

  document.getElementById('btnReadinessQuick')?.addEventListener('click', () => {
    document.getElementById('navApiSettings')?.click();
  });

  // 1-click quick-pick topic chips for beginners
  document.querySelectorAll('.quick-niche-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const inp = document.getElementById('agNicheInput');
      if (!inp) return;
      inp.value = btn.dataset.quickNiche || '';
      inp.dataset.userTouched = '1';
      inp.focus();
      if (typeof updateAgNicheHint === 'function') updateAgNicheHint();
    });
  });

  // Collapsible extra table filters & batch split drawer
  document.getElementById('btnToggleTableMoreFilters')?.addEventListener('click', (e) => {
    const drawer = document.getElementById('agTableMoreFiltersDrawer');
    if (!drawer) return;
    const isHidden = drawer.classList.toggle('hidden');
    e.currentTarget.classList.toggle('active', !isHidden);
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

  function debounce(fn, wait = 120) {
    let t = null;
    return (...args) => {
      if (t) clearTimeout(t);
      t = setTimeout(() => {
        t = null;
        fn(...args);
      }, wait);
    };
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
      document.getElementById(btn.dataset.tab)?.classList.add('active');
      if (btn.dataset.tab === 'tab-agent-pipeline' && typeof loadAgentPipeline === 'function') {
        loadAgentPipeline(false).catch(() => {});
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
          const pxTxt = res.withProxyCount ? ` (${res.withProxyCount}/${res.total} có Proxy riêng)` : '';
          st.textContent = `✓ Đã nhập file JSON (${file.name}): ${res.total} nick${pxTxt} vào Quản lý tài khoản & Bể Cookie (cookie | proxy)!`;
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

    // Update Global Readiness Pills (keep adv-only so beginners only see the single friendly status pill)
    const pillPtn = document.getElementById('pillPartnerApi');
    if (pillPtn) {
      if (ptn.hasKey) {
        pillPtn.className = 'badge badge-green adv-only';
        pillPtn.textContent = ptn.partnerName ? `Partner API: ${ptn.partnerName}` : 'Partner API: Đã gắn';
      } else {
        pillPtn.className = 'badge badge-gray adv-only';
        pillPtn.textContent = 'Partner API: Chưa gắn';
      }
    }

    const pillOa = document.getElementById('pillOpenApi');
    if (pillOa) {
      if (oa.appId && oa.hasSecret) {
        pillOa.className = 'badge badge-green adv-only';
        pillOa.textContent = oa.verified ? 'Open API: Đã xác thực' : 'Open API: Đã lưu Key';
      } else {
        pillOa.className = 'badge badge-gray adv-only';
        pillOa.textContent = 'Open API: Dự phòng';
      }
    }

    const totalCookies = (pools.storefrontCount || 0) + (pools.affiliateCount || 0);
    const pillCk = document.getElementById('pillAffCookie');
    if (pillCk) {
      if (totalCookies > 0) {
        pillCk.className = 'badge badge-green adv-only';
        pillCk.textContent = `Cookie SG: ${pools.storefrontCount || 0} cào / ${pools.affiliateCount || 0} HH`;
      } else {
        pillCk.className = 'badge badge-orange adv-only';
        pillCk.textContent = 'Cookie SG: 0 (Cần dán Cookie)';
      }
    }

    const fullyReady = (ptn.hasKey && totalCookies > 0) || (oa.appId && oa.hasSecret);
    window.__agConnReady = fullyReady;

    const quickReadyBtn = document.getElementById('btnReadinessQuick');
    if (quickReadyBtn) {
      if (fullyReady) {
        quickReadyBtn.className = 'badge badge-green readiness-quick-btn';
        quickReadyBtn.textContent = `● Đã kết nối (${pools.storefrontCount || 0} tài khoản)`;
      } else {
        quickReadyBtn.className = 'badge badge-orange readiness-quick-btn';
        quickReadyBtn.textContent = '⚠️ Cần kết nối tài khoản →';
      }
    }

    if (typeof setUiAlert === 'function') {
      if (fullyReady) {
        setUiAlert(
          'apiSettingsAlert',
          'success',
          `Đã kết nối sẵn sàng (${pools.storefrontCount || 0} tài khoản Shopee SG). Bạn có thể quay lại tab "Tìm sản phẩm" để bắt đầu ngay!`
        );
        const topAlert = document.getElementById('agStatusAlert');
        if (topAlert && topAlert.classList.contains('ui-alert-warning')) {
          topAlert.classList.add('hidden');
        }
      } else {
        setUiAlert(
          'apiSettingsAlert',
          'warning',
          'Chưa đủ thông tin kết nối. Hãy điền Bước 1 (API Key) và Bước 2 (Cookie Shopee SG) bên dưới rồi bấm Lưu.'
        );
        setUiAlert(
          'agStatusAlert',
          'warning',
          'Chưa kết nối tài khoản Shopee SG — bấm "Mở Kết nối & Tài khoản →" để thiết lập 2 bước đơn giản trước khi tìm.'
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

  document.getElementById('btnCheckStorefrontPool')?.addEventListener('click', async () => {
    const btn = document.getElementById('btnCheckStorefrontPool');
    const msg = document.getElementById('affPoolStatusMsg');
    const box = document.getElementById('sfPoolHealthReport');
    const rawText = String(sfPoolInput?.value || '').trim();
    if (!rawText) {
      if (msg) {
        msg.textContent = 'Ô Bể Cookie cào SP đang trống — hãy dán ít nhất 1 dòng Cookie | Proxy.';
        msg.className = 'status-msg text-orange';
      }
      if (box) box.classList.add('hidden');
      return;
    }
    const orig = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '⏳ Đang check...';
    if (msg) {
      msg.textContent = 'Đang kiểm tra song song AC_CERT_D & kết nối Proxy cho từng nick (an toàn 100%, không chạm shopee.sg)...';
      msg.className = 'status-msg text-blue';
    }
    try {
      const rep = await api('/api/shopee/cookie-pool/health', {
        method: 'POST',
        body: JSON.stringify({ storefrontPoolText: rawText }),
      });
      if (msg) {
        const parts = [
          `✓ ${rep.readyCount}/${rep.total} sẵn sàng (có AC_CERT_D)`,
          rep.warnNoCertCount ? `⚠️ ${rep.warnNoCertCount} thiếu AC_CERT_D` : '',
          rep.warnNoProxyCount ? `⚠️ ${rep.warnNoProxyCount} thiếu Proxy` : '',
          rep.deadCount ? `❌ ${rep.deadCount} lỗi/chết` : '',
        ].filter(Boolean);
        msg.textContent = `Kết quả kiểm tra dàn Cookie | Proxy: ${parts.join(' · ')}`;
        msg.className =
          'status-msg ' + (rep.deadCount > 0 ? 'text-red' : rep.readyCount === rep.total ? 'text-green' : 'text-orange');
      }
      if (box) {
        const rowsHtml = (rep.results || [])
          .map((r) => {
            const badge =
              r.status === 'ready'
                ? '<span class="badge badge-green">✓ Sẵn sàng</span>'
                : r.status === 'dead'
                ? '<span class="badge badge-red">❌ Lỗi</span>'
                : '<span class="badge badge-orange">⚠️ Cảnh báo</span>';
            const certCell = r.hasAcCertD
              ? '<span class="text-green" style="font-weight:600;">✓ Có</span>'
              : '<span class="text-orange">Thiếu</span>';
            const prCell = r.hasProxy
              ? `<div class="mono" style="font-size:11px;word-break:break-all;">${esc(r.proxyHost)}</div><div style="font-size:11px;">${
                  r.proxyAlive
                    ? `<span class="text-green">✓ ${r.latencyMs}ms${r.exitIp ? ` · ${esc(r.exitIp)} ${esc(r.countryCode || '')}` : ''}</span>`
                    : '<span class="text-red">❌ Proxy chết</span>'
                }</div>`
              : '<span class="muted">Không Proxy</span>';
            const noteExtra =
              r.status === 'ready'
                ? ''
                : `<div class="prod-sub" style="margin-top:2px;white-space:normal;">${esc(r.note)}</div>`;
            return `<tr>
              <td>#${r.index}</td>
              <td class="mono" style="font-size:11.5px;">${esc(r.spcU)}</td>
              <td>${certCell}</td>
              <td>${prCell}</td>
              <td title="${esc(r.note)}">${badge}${noteExtra}</td>
            </tr>`;
          })
          .join('');
        const pruneBtnHtml =
          rep.deadCount > 0
            ? `<div style="margin-bottom:8px;display:flex;justify-content:flex-end;">
                 <button type="button" id="btnPruneDeadSfLines" class="btn btn-ghost btn-xs">🧹 Lọc bỏ ${rep.deadCount} dòng lỗi/Proxy chết</button>
               </div>`
            : '';
        box.innerHTML = `${pruneBtnHtml}<div class="table-wrap" style="max-height:220px;overflow:auto;"><table><thead><tr><th>#</th><th>SPC_U</th><th>AC_CERT_D</th><th>Proxy &amp; IP</th><th>Trạng thái</th></tr></thead><tbody>${rowsHtml}</tbody></table></div>`;
        box.classList.remove('hidden');

        const pruneBtn = document.getElementById('btnPruneDeadSfLines');
        if (pruneBtn) {
          pruneBtn.addEventListener('click', () => {
            const deadIndices = new Set((rep.results || []).filter((r) => r.status === 'dead').map((r) => r.index));
            const rawLines = String(sfPoolInput.value || '')
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean);
            let activeIdx = 0;
            const kept = [];
            for (const l of rawLines) {
              if (l.startsWith('#')) {
                kept.push(l);
                continue;
              }
              activeIdx++;
              if (!deadIndices.has(activeIdx)) kept.push(l);
            }
            sfPoolInput.value = kept.join('\n');
            updatePoolCounters();
            box.classList.add('hidden');
            if (msg) {
              msg.textContent = `🧹 Đã lọc bỏ ${deadIndices.size} dòng lỗi — còn ${kept.filter((l) => !l.startsWith('#')).length} dòng. Hãy bấm "Lưu Bể Cookie"!`;
              msg.className = 'status-msg text-green';
            }
          });
        }
      }
    } catch (e) {
      if (msg) {
        msg.textContent = '✕ Lỗi kiểm tra dàn Cookie | Proxy: ' + e.message;
        msg.className = 'status-msg text-red';
      }
    } finally {
      btn.disabled = false;
      btn.innerHTML = orig;
    }
  });

  document.getElementById('btnCheckLiveCaptchaPool')?.addEventListener('click', async () => {
    const btn = document.getElementById('btnCheckLiveCaptchaPool');
    const msg = document.getElementById('affPoolStatusMsg');
    const box = document.getElementById('sfPoolHealthReport');
    const rawText = String(sfPoolInput?.value || '').trim();
    if (!rawText) {
      if (msg) {
        msg.textContent = 'Ô Danh sách Cookie Shopee SG đang trống — hãy dán ít nhất 1 dòng Cookie | Proxy.';
        msg.className = 'status-msg text-orange';
      }
      if (box) box.classList.add('hidden');
      return;
    }
    const orig = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '⏳ Đang test Captcha & HH...';
    if (msg) {
      msg.textContent = '🔍 Đang kiểm tra thực tế từng Cookie trên Shopee SG (test Cào Tìm SP bị Captcha 418 không + test đọc Hoa Hồng Affiliate)...';
      msg.className = 'status-msg text-blue';
    }
    try {
      const rep = await api('/api/shopee/cookie-pool/check-live-captcha', {
        method: 'POST',
        body: JSON.stringify({ storefrontPoolText: rawText }),
      });
      if (msg) {
        const parts = [
          `✅ Cào SP sống: ${rep.searchLiveCount}/${rep.total}`,
          rep.captchaCount ? `🚨 Dính Captcha (418): ${rep.captchaCount}` : '',
          `💰 Check HH Affiliate sống: ${rep.affLiveCount}/${rep.total}`,
          rep.deadOrNoProxyCount ? `⚠️ Thiếu/lỗi Proxy: ${rep.deadOrNoProxyCount}` : '',
        ].filter(Boolean);
        msg.textContent = `Kết quả Test Live Shopee SG: ${parts.join(' · ')}`;
        msg.className =
          'status-msg ' + (rep.searchLiveCount > 0 ? (rep.captchaCount > 0 ? 'text-orange' : 'text-green') : 'text-red');
      }
      if (box) {
        const rowsHtml = (rep.results || [])
          .map((r) => {
            const searchBadge = r.searchLive
              ? `<span class="badge badge-green">${esc(r.searchNote)}</span>`
              : r.hitCaptcha
              ? `<span class="badge badge-red">${esc(r.searchNote)}</span>`
              : `<span class="badge badge-orange">${esc(r.searchNote)}</span>`;
            const affBadge = r.affLive
              ? `<span class="badge badge-green">${esc(r.affNote)}</span>`
              : `<span class="badge badge-gray">${esc(r.affNote)}</span>`;
            const prCell = r.hasProxy
              ? `<div class="mono" style="font-size:11px;word-break:break-all;">${esc(r.proxyHost)}</div><div style="font-size:11px;">${
                  r.proxyAlive
                    ? `<span class="text-green">✓ ${r.latencyMs}ms${r.exitIp ? ` · ${esc(r.exitIp)} ${esc(r.countryCode || '')}` : ''}</span>`
                    : '<span class="text-red">❌ Proxy chết</span>'
                }</div>`
              : '<span class="text-orange">⚠️ Thiếu Proxy</span>';
            const userSub = r.username ? `<div class="prod-sub">${esc(r.username)}</div>` : '';
            return `<tr>
              <td>#${r.index}</td>
              <td class="mono" style="font-size:11.5px;">${esc(r.spcU)}${userSub}</td>
              <td>${prCell}</td>
              <td>${searchBadge}</td>
              <td>${affBadge}</td>
            </tr>`;
          })
          .join('');
        const splitAffOnlyCount = (rep.results || []).filter((r) => !r.searchLive && r.affLive).length;
        const actionBtns = [];
        if (splitAffOnlyCount > 0) {
          actionBtns.push(
            `<button type="button" id="btnMoveCaptchaAffToAffPool" class="btn btn-ghost btn-xs" title="Chuyển các nick bị Captcha tìm kiếm nhưng vẫn sống Affiliate sang ô Cookie Affiliate riêng bên dưới để chuyên check hoa hồng!">💡 Chuyển ${splitAffOnlyCount} nick bị Captcha nhưng sống HH sang ô Affiliate riêng</button>`
          );
        }
        const deadAllCount = (rep.results || []).filter((r) => !r.searchLive && !r.affLive).length;
        if (deadAllCount > 0) {
          actionBtns.push(
            `<button type="button" id="btnRemoveDeadLiveCookies" class="btn btn-ghost btn-xs">🧹 Xoá ${deadAllCount} nick chết cả Cào &amp; HH</button>`
          );
        }
        const toolbarHtml = actionBtns.length
          ? `<div style="margin-bottom:8px;display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;">${actionBtns.join('')}</div>`
          : '';
        box.innerHTML = `${toolbarHtml}<div class="table-wrap" style="max-height:260px;overflow:auto;"><table><thead><tr><th>#</th><th>SPC_U / Nick</th><th>Proxy &amp; IP</th><th>Cào Tìm SP</th><th>Check Hoa Hồng</th></tr></thead><tbody>${rowsHtml}</tbody></table></div>`;
        box.classList.remove('hidden');

        document.getElementById('btnRemoveDeadLiveCookies')?.addEventListener('click', () => {
          const deadSet = new Set((rep.results || []).filter((r) => !r.searchLive && !r.affLive).map((r) => r.index));
          const lines = String(sfPoolInput.value || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
          let activeIdx = 0;
          const kept = [];
          for (const l of lines) {
            if (l.startsWith('#')) { kept.push(l); continue; }
            activeIdx++;
            if (!deadSet.has(activeIdx)) kept.push(l);
          }
          sfPoolInput.value = kept.join('\n');
          updatePoolCounters();
          box.classList.add('hidden');
          if (msg) {
            msg.textContent = `🧹 Đã xoá ${deadSet.size} dòng chết — hãy bấm "💾 Lưu tài khoản" để áp dụng!`;
            msg.className = 'status-msg text-green';
          }
        });

        document.getElementById('btnMoveCaptchaAffToAffPool')?.addEventListener('click', () => {
          const affOnlySet = new Set((rep.results || []).filter((r) => !r.searchLive && r.affLive).map((r) => r.index));
          const lines = String(sfPoolInput.value || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
          let activeIdx = 0;
          const keptSf = [];
          const movedAff = String(affPoolInput?.value || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
          for (const l of lines) {
            if (l.startsWith('#')) { keptSf.push(l); continue; }
            activeIdx++;
            if (affOnlySet.has(activeIdx)) movedAff.push(l);
            else keptSf.push(l);
          }
          sfPoolInput.value = keptSf.join('\n');
          if (affPoolInput) affPoolInput.value = [...new Set(movedAff)].join('\n');
          updatePoolCounters();
          box.classList.add('hidden');
          if (msg) {
            msg.textContent = `💡 Đã tách ${affOnlySet.size} nick dính Captcha tìm kiếm sang ô Cookie Affiliate riêng để chuyên check hoa hồng! Hãy bấm "💾 Lưu tài khoản".`;
            msg.className = 'status-msg text-green';
          }
        });
      }
    } catch (e) {
      if (msg) {
        msg.textContent = '✕ Lỗi Test Live Cookie: ' + e.message;
        msg.className = 'status-msg text-red';
      }
    } finally {
      btn.disabled = false;
      btn.innerHTML = orig;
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
          <td>${
            Number(r.images_count || 0) > 1 || Number(r.desc_len || 0) > 0
              ? `<span class="badge badge-blue">${Number(r.images_count || 1)} ảnh</span><div class="prod-sub">Mô tả: ${Number(r.desc_len || 0)} ký tự</div>`
              : `<span class="badge badge-green">Sẵn sàng</span><div class="prod-sub">${r.image1 ? 'Có ảnh bìa' : 'Bỏ check ảnh'}</div>`
          }</td>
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

  function syncOptimalPresetSummary() {
    const pill = document.getElementById('agOptimalPresetPill');
    if (!pill) return;
    const kwSrc = document.getElementById('agKwSource')?.value || 'shopee_turbo';
    const imgMode = document.getElementById('agImagesMode')?.value || 'first';
    const thr = Number(document.getElementById('agImgThreads')?.value) || 8;
    const bat = Number(document.getElementById('agImgBatchSize')?.value) || 10;
    const commThr = Number(document.getElementById('agCommThreads')?.value) || 12;
    const minUsdVal = Math.max(0, Number(document.getElementById('agMinUsd')?.value) || 0);
    const s4 = document.getElementById('agStep4Mode')?.value || 'skip';
    const useCache = document.getElementById('agUseCacheChk')?.checked !== false;
    const cleanDesc = document.getElementById('agCleanDescChk')?.checked !== false;

    const kwLabel = kwSrc === 'muse' ? 'Muse AI' : kwSrc === 'hybrid' ? 'Lai Shopee+Muse' : 'Shopee Turbo';
    const imgLabel = imgMode === 'comma' ? 'Dấu phẩy' : imgMode === 'newline' ? 'Xuống dòng' : 'Ảnh đầu';
    const s4Label =
      s4 === 'skip'
        ? 'Bỏ check ảnh'
        : s4 === 'hybrid'
        ? 'Lai CDP+API'
        : s4 === 'cdp_direct'
        ? 'Chỉ CDP'
        : 'Check ảnh API';
    const minTxt = minUsdVal > 0 ? `HH > $${minUsdVal}` : 'Không lọc HH tối thiểu';

    const isOptimal = kwSrc === 'shopee_turbo' && s4 === 'skip' && minUsdVal === 0;
    pill.className = isOptimal ? 'badge badge-green' : 'badge badge-blue';
    pill.textContent = isOptimal
      ? `⚡ Siêu tốc: Bỏ check ảnh · ${commThr} luồng HH (0 rớt link) · Không lọc HH tối thiểu`
      : s4 === 'skip'
      ? `⚙️ Đang tùy chỉnh: ${kwLabel} · ${commThr} luồng HH · ${minTxt}`
      : `⚙️ Đang tùy chỉnh: ${kwLabel} · ${commThr} luồng HH · ${minTxt} · ${s4Label}`;
    pill.title = `Chi tiết đang dùng: ${kwLabel} · ${commThr} luồng check HH (lô 6 SP) · ${minTxt} · ${s4Label} · ${imgLabel} · Cache:${useCache ? 'BẬT' : 'TẮT'} · Dọn mô tả:${cleanDesc ? 'BẬT' : 'TẮT'}`;
  }

  function syncStyleguideChips() {
    const kwSrcVal = document.getElementById('agKwSource')?.value || 'shopee_turbo';
    document.querySelectorAll('#agKwSourceChips .ui-chip').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.kwSource === kwSrcVal);
    });
    const imgVal = document.getElementById('agImagesMode')?.value || 'first';
    document.querySelectorAll('#agImageModeChips .ui-chip').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.imgMode === imgVal);
    });
    const spdVal = document.getElementById('agSpeedPreset')?.value || 'max';
    document.querySelectorAll('#agSpeedModeChips .ui-chip').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.speedMode === spdVal);
    });
    const s4Val = document.getElementById('agStep4Mode')?.value || 'skip';
    document.querySelectorAll('#agStep4ModeChips .ui-chip').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.step4Mode === s4Val);
    });
    syncOptimalPresetSummary();
  }

  document.getElementById('btnToggleAdvOptsDrawer')?.addEventListener('click', () => {
    const drawer = document.getElementById('agAdvancedOptsDrawer');
    const btn = document.getElementById('btnToggleAdvOptsDrawer');
    if (!drawer) return;
    const willOpen = drawer.classList.contains('hidden');
    drawer.classList.toggle('hidden', !willOpen);
    btn?.classList.toggle('active', willOpen);
    if (willOpen) {
      document.getElementById('agRecheckDrawer')?.classList.add('hidden');
      document.getElementById('agBlacklistDrawer')?.classList.add('hidden');
      document.getElementById('agBatchScheduleDrawer')?.classList.add('hidden');
      document.getElementById('btnToggleRecheckDrawer')?.classList.remove('active');
      document.getElementById('btnToggleBlacklistDrawer')?.classList.remove('active');
      document.getElementById('btnToggleBatchDrawer')?.classList.remove('active');
    }
  });

  document.getElementById('btnResetOptimalPreset')?.addEventListener('click', () => {
    const setVal = (id, val) => {
      const el = document.getElementById(id);
      if (el) {
        el.value = String(val);
        el.dataset.userTouched = '1';
      }
    };
    setVal('agKwSource', 'shopee_turbo');
    setVal('agImagesMode', 'first');
    setVal('agSpeedPreset', 'max');
    setVal('agStep4Mode', 'skip');
    setVal('agCommThreads', 12);
    setVal('agMinUsd', 0);
    setVal('agImgThreads', 8);
    setVal('agImgBatchSize', 10);
    setVal('agLimitPerKw', 300);
    setVal('agB2SortBy', 'relevancy');
    const uc = document.getElementById('agUseCacheChk');
    if (uc) { uc.checked = true; uc.dataset.userTouched = '1'; }
    const cd = document.getElementById('agCleanDescChk');
    if (cd) { cd.checked = true; cd.dataset.userTouched = '1'; }
    syncStyleguideChips();
  });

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

  document.querySelectorAll('#agKwSourceChips .ui-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const sel = document.getElementById('agKwSource');
      if (sel) {
        sel.value = btn.dataset.kwSource || 'shopee_turbo';
        sel.dataset.userTouched = '1';
      }
      syncStyleguideChips();
    });
  });

  document.getElementById('btnAgentTurboKeywords')?.addEventListener('click', async () => {
    const btn = document.getElementById('btnAgentTurboKeywords');
    const inp = document.getElementById('agNicheInput');
    const hint = document.getElementById('agNicheHint');
    const rawText = String(inp?.value || '').trim();
    if (!rawText) {
      showModal('Thiếu chủ đề', '<p>Hãy nhập 1 chủ đề/ngách sản phẩm (VD: <code>o tô</code>, <code>nhà bếp</code>, <code>thú cưng</code>) trước khi cào từ khóa nhanh.</p>');
      return;
    }
    const seedLine = rawText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || rawText;
    const count = Math.max(5, Math.min(500, Number(document.getElementById('agKwCount')?.value) || 30));
    const origHtml = btn ? btn.innerHTML : '';
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '⏳ Đang cào...';
    }
    try {
      const res = await api('/api/agent/keywords/turbo', {
        method: 'POST',
        body: JSON.stringify({ niche: seedLine, count }),
      });
      const list = Array.isArray(res.keywords) ? res.keywords : [];
      if (inp && list.length) {
        inp.value = list.join('\n');
        inp.dataset.userTouched = '1';
        updateAgNicheHint();
      }
      if (hint) {
        const sec = ((Number(res.elapsedMs) || 0) / 1000).toFixed(2);
        hint.innerHTML = `⚡ <strong>Shopee SG Turbo xong trong ${sec}s!</strong> Đã nạp <strong>${list.length} từ khóa thật Shopee SG</strong> (dịch: <code>${esc(res.translatedNiche || seedLine)}</code>) — bạn có thể chỉnh/xóa bớt dòng rồi bấm <strong>🚀 Chạy AI Agent 5 Bước</strong> ngay!`;
        hint.className = 'prod-sub text-green';
      }
    } catch (e) {
      if (hint) {
        hint.textContent = '✕ Lỗi cào từ khóa nhanh: ' + e.message;
        hint.className = 'prod-sub text-red';
      }
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = origHtml;
      }
    }
  });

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
    safe: { threads: 3, batch: 8 },
    turbo: { threads: 5, batch: 8 },
    max: { threads: 8, batch: 10 },
  };

  document.querySelectorAll('#agSpeedModeChips .ui-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.speedMode || 'max';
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

  document.querySelectorAll('#agStep4ModeChips .ui-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const sel = document.getElementById('agStep4Mode');
      if (sel) {
        sel.value = btn.dataset.step4Mode || 'skip';
        sel.dataset.userTouched = '1';
      }
      syncStyleguideChips();
    });
  });

  document.getElementById('btnSaveStep4EngineCfg')?.addEventListener('click', async () => {
    const msg = document.getElementById('agStep4CfgMsg');
    const cdpBrowsers = Math.min(20, Math.max(1, Number(document.getElementById('agCdpBrowsersInput')?.value) || 10));
    const cdpTabs = Math.min(4, Math.max(1, Number(document.getElementById('agCdpTabsInput')?.value) || 2));
    const rawEndpoints = String(document.getElementById('agImageEndpointsInput')?.value || '').trim();
    const step4Mode = document.getElementById('agStep4Mode')?.value || 'skip';
    try {
      const res = await api('/api/agent/config', {
        method: 'POST',
        body: JSON.stringify({
          step4_mode: step4Mode,
          cdp_browsers: cdpBrowsers,
          cdp_tabs: cdpTabs,
          image_api_endpoints: rawEndpoints,
        }),
      });
      const eps = Array.isArray(res.config?.imageApiEndpoints) ? res.config.imageApiEndpoints : [];
      const badge = document.getElementById('agStep4CfgBadge');
      if (badge) badge.textContent = `✓ ${cdpBrowsers} CDP × ${cdpTabs} tab · ${Math.max(1, eps.length)} API Node`;
      if (msg) {
        msg.textContent = `✓ Đã lưu cấu hình Động cơ Bước 4 (${cdpBrowsers} CDP × ${cdpTabs} tab · ${Math.max(1, eps.length)} endpoint API ảnh)!`;
        msg.className = 'status-msg text-green';
      }
    } catch (e) {
      if (msg) {
        msg.textContent = '✕ ' + e.message;
        msg.className = 'status-msg text-red';
      }
    }
  });

  document.querySelectorAll('#agLogFilterChips .ui-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      agLogFilterLevel = btn.dataset.logLevel || 'all';
      document.querySelectorAll('#agLogFilterChips .ui-chip').forEach((b) => b.classList.toggle('active', b === btn));
      renderAgLogsBox();
    });
  });
  const debouncedRenderAgLogs = debounce(renderAgLogsBox, 120);
  const debouncedRenderAgResults = debounce(() => {
    agPageOffset = 0;
    renderAgResultsPage();
  }, 120);
  document.getElementById('agLogSearchInput')?.addEventListener('input', debouncedRenderAgLogs);
  document.getElementById('btnJumpToLogsTab')?.addEventListener('click', () => document.getElementById('navAgentLogs')?.click());
  document.getElementById('btnAlertOpenSettings')?.addEventListener('click', () => document.getElementById('navApiSettings')?.click());
  document.getElementById('btnLogsDownloadXlsx')?.addEventListener('click', () => document.getElementById('btnAgentDownloadXlsx')?.click());
  document.getElementById('btnLogsOpenOutDir')?.addEventListener('click', () => document.getElementById('btnAgentOpenOutDir')?.click());
  function updateAgNicheHint() {
    const inp = document.getElementById('agNicheInput');
    const hint = document.getElementById('agNicheHint');
    if (!inp) return;
    const raw = String(inp.value || '');
    const lines = raw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    // Auto-adjust textarea rows smoothly between 2 and 5 lines
    if (inp.tagName === 'TEXTAREA') {
      const lineCount = Math.max(2, Math.min(6, raw.split(/\r?\n/).length));
      inp.rows = lineCount;
    }
    if (!hint) return;
    if (lines.length >= 2) {
      hint.innerHTML = `⚡ Đang có <strong>${lines.length} từ khóa</strong> — hệ thống sẽ tìm song song tất cả cùng lúc (nhấn <code>Ctrl+Enter</code> để chạy ngay).`;
      hint.className = 'prod-sub text-green';
      return;
    }
    const single = lines[0] || '';
    const words = single ? single.split(/\s+/).filter(Boolean).length : 0;
    if (single.length >= 65 || words >= 10) {
      hint.innerHTML = `⚠️ Bạn đang dán đoạn quá dài (${words} từ) trên <strong>1 dòng</strong> — hãy nhấn <strong>Enter xuống dòng</strong> tách riêng từng từ khóa nhé!`;
      hint.className = 'prod-sub text-orange';
    } else {
      hint.innerHTML =
        'Nhập 1 chủ đề bất kỳ rồi bấm <strong>Bắt đầu tìm</strong> (nhấn <strong>Enter</strong> xuống dòng nếu muốn nhập sẵn nhiều từ khóa).';
      hint.className = 'prod-sub muted';
    }
  }
  document.getElementById('agNicheInput')?.addEventListener('input', updateAgNicheHint);
  document.getElementById('agNicheInput')?.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.key === 'Enter') {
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
      updateAgNicheHint();
      setIfEmptyOrBoot('agKwCount', cfg.keywordCount ?? 15);
      setIfEmptyOrBoot('agKwSource', cfg.keywordSource || 'shopee_turbo');
      const limEl = document.getElementById('agLimitPerKw');
      if (limEl && !limEl.dataset.userTouched && cfg.limitPerKeyword !== undefined) {
        const vStr = String(Number(cfg.limitPerKeyword) || 0);
        if ([...limEl.options].some((o) => o.value === vStr)) limEl.value = vStr;
      }
      setIfEmptyOrBoot('agB2SortBy', cfg.sortBy || 'relevancy');
      setIfEmptyOrBoot('agMinUsd', cfg.minUsd ?? 0);
      setIfEmptyOrBoot('agUsdToSgd', cfg.usdToSgd ?? 1.35);
      if (Number(cfg.minPriceSgd) > 0) setIfEmptyOrBoot('agPreMinPrice', cfg.minPriceSgd);
      if (Number(cfg.maxPriceSgd) > 0) setIfEmptyOrBoot('agPreMaxPrice', cfg.maxPriceSgd);
      setIfEmptyOrBoot('agMaxVideos', cfg.maxVideos ?? 10);
      setIfEmptyOrBoot('agOutputDir', cfg.outputDir || 'd:\\shopee-video-pipeline\\data');
      setIfEmptyOrBoot('agImagesMode', cfg.imagesMode || 'first');
      setIfEmptyOrBoot('agSpeedPreset', cfg.speedPreset || 'max');
      const defSpd = SPEED_CHIP_DEFAULTS[cfg.speedPreset || 'max'] || SPEED_CHIP_DEFAULTS.max;
      setIfEmptyOrBoot('agCommThreads', Number(cfg.commConcurrency) > 0 ? Math.min(16, cfg.commConcurrency) : 12);
      setIfEmptyOrBoot('agImgThreads', Number(cfg.imgConcurrency) > 0 ? cfg.imgConcurrency : defSpd.threads);
      setIfEmptyOrBoot('agImgBatchSize', Number(cfg.imgBatchSize) > 0 ? cfg.imgBatchSize : defSpd.batch);
      setIfEmptyOrBoot('agEngineMode', cfg.engineMode || 'auto');
      setIfEmptyOrBoot('agStep4Mode', cfg.step4Mode || 'skip');
      setIfEmptyOrBoot('agCdpBrowsersInput', Number(cfg.cdpBrowsers) || 10);
      setIfEmptyOrBoot('agCdpTabsInput', Number(cfg.cdpTabsPerBrowser) || 2);
      const epEl = document.getElementById('agImageEndpointsInput');
      if (epEl && !epEl.dataset.userTouched && Array.isArray(cfg.imageApiEndpoints) && cfg.imageApiEndpoints.length) {
        epEl.value = cfg.imageApiEndpoints.join('\n');
      }
      const s4Badge = document.getElementById('agStep4CfgBadge');
      if (s4Badge) {
        const epCnt = Array.isArray(cfg.imageApiEndpoints) && cfg.imageApiEndpoints.length ? cfg.imageApiEndpoints.length : 1;
        s4Badge.textContent = `Sẵn sàng · ${Number(cfg.cdpBrowsers) || 10} CDP × ${Number(cfg.cdpTabsPerBrowser) || 2} tab · ${epCnt} API Node`;
      }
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

    function formatShortNicheLabel(raw, maxLen = 40) {
      const lines = String(raw || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (!lines.length) return 'Shopee SG';
      const first = lines[0].length > maxLen ? `${lines[0].slice(0, maxLen).trim()}…` : lines[0];
      return lines.length > 1 ? `${first} (+${lines.length - 1} từ khóa)` : first;
    }

    // Auto-Checkpoint Recovery Banner (survives internet drop, browser close, or PC restart)
    const resumeBanner = document.getElementById('agResumeBanner');
    const cp = st.checkpoint;
    if (resumeBanner) {
      const showBanner = Boolean(cp && cp.exists && !isRunning);
      resumeBanner.classList.toggle('hidden', !showBanner);
      if (showBanner) {
        const txtEl = document.getElementById('agResumeBannerText');
        const expBtn = document.getElementById('btnAgExportCheckpoint');
        const recheckCpBtn = document.getElementById('btnAgRecheckCheckpoint');
        const refCookieBtn = document.getElementById('btnAgRefreshShopeeCookie');
        const completedCnt = Number(cp.completedCount || 0);
        const pendingCnt = Number(cp.pendingCount || 0);
        const commPendingCnt = Number(cp.commPendingCount || 0);
        const rescuedCnt = Number(cp.rescuedLinkCount || completedCnt + pendingCnt + commPendingCnt);
        const remKw = Number(cp.remainingKwCount || 0);
        const totalKw = Number(cp.totalKwCount || 0);
        const is418 = cp.pausedReason === 'shopee_418';
        const is530 = cp.pausedReason === 'partner_530';
        const savedStr = cp.savedAt ? ` (lưu lúc ${new Date(cp.savedAt).toLocaleTimeString('vi-VN')})` : '';
        const shortCpNiche = formatShortNicheLabel(cp.niche, 38);
        if (txtEl) {
          const parts = [
            is418
              ? `<strong>⚠️ Tạm dừng do Shopee gate 418 — "${esc(shortCpNiche)}"</strong>${esc(savedStr)}:`
              : is530
              ? `<strong>⚠️ Tạm dừng do server Viet69 bảo trì (HTTP 530) — "${esc(shortCpNiche)}"</strong>${esc(savedStr)}:`
              : `<strong>Phiên cào dở "${esc(shortCpNiche)}"</strong>${esc(savedStr)}:`,
            `đã giữ an toàn <strong>${completedCnt.toLocaleString()} SP</strong>`,
          ];
          if (pendingCnt > 0) parts.push(`còn <strong>${pendingCnt.toLocaleString()} SP</strong> chờ xuất`);
          if (commPendingCnt > 0) parts.push(`<strong>${commPendingCnt.toLocaleString()} link</strong> chờ check HH`);
          if (remKw > 0) parts.push(`<strong>${remKw}/${totalKw}</strong> từ khóa chưa xong`);
          txtEl.innerHTML = parts.join(' · ');
        }
        if (refCookieBtn) {
          refCookieBtn.classList.toggle('hidden', !is418);
        }
        if (recheckCpBtn) {
          recheckCpBtn.classList.toggle('hidden', rescuedCnt <= 0);
          recheckCpBtn.textContent = `💰 Cứu & Cào lại HH (${rescuedCnt.toLocaleString()} link)`;
        }
        if (expBtn) {
          const quickExportable = completedCnt + pendingCnt;
          expBtn.classList.toggle('hidden', quickExportable <= 0);
          expBtn.textContent = `📥 Xuất nhanh ${quickExportable.toLocaleString()} SP`;
        }
      }
    }

    function formatDurationUi(ms) {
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
    function formatClockUi(ms) {
      const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
      const h = Math.floor(totalSec / 3600);
      const m = Math.floor((totalSec % 3600) / 60);
      const s = totalSec % 60;
      const pad = (n) => String(n).padStart(2, '0');
      return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
    }

    const sumEl = document.getElementById('agSummaryText');
    const topAlertEl = document.getElementById('agStatusAlert');
    if (sumEl) {
      const qPrefix = qRunning ? `[Ngách ${st.queue.currentIndex || 1}/${st.queue.total || 1}] ` : '';
      if (isRunning) {
        const kwCnt = Array.isArray(st.keywords) && st.keywords.length > 0 ? st.keywords.length : 0;
        const kwNote = kwCnt > 0 ? ` (${kwCnt} từ khóa)` : '';
        const isSkipImg = st.step4Mode === 'skip' || (Array.isArray(st.steps) && st.steps.some((x) => x.num === 4 && x.status === 'skipped'));
        const totalStepsNum = isSkipImg ? 4 : 5;
        const displayStepNum = isSkipImg && Number(st.currentStep) >= 5 ? 4 : Math.min(totalStepsNum, Number(st.currentStep) || 1);
        const msg = `${qPrefix}Đang tự động tìm sản phẩm — Bước ${displayStepNum}/${totalStepsNum}${kwNote}...`;
        sumEl.textContent = msg;
        if (topAlertEl && window.__agConnReady !== false) topAlertEl.classList.add('hidden');
      } else if (st.status === 'completed') {
        const durTxt = st.elapsedMs ? ` trong ${formatDurationUi(st.elapsedMs)}` : '';
        const minNote = Number(st.minUsd) > 0 ? ` (hoa hồng > $${st.minUsd} USD)` : ' có hoa hồng';
        const msg = `🎉 Đã xong${durTxt}! Tìm được ${Number(st.exportedCount || 0).toLocaleString()} sản phẩm${minNote}.`;
        sumEl.textContent = msg;
        if (topAlertEl && window.__agConnReady !== false) topAlertEl.classList.add('hidden');
      } else if (st.status === 'error') {
        const msg = `Có lỗi xảy ra: ${st.error || 'Không rõ nguyên nhân'}`;
        sumEl.textContent = msg;
        setUiAlert('agStatusAlert', 'error', msg);
      } else if (st.status === 'stopped') {
        const durTxt = st.elapsedMs ? ` (đã chạy ${formatDurationUi(st.elapsedMs)})` : '';
        const msg = `Đã tạm dừng theo yêu cầu${durTxt}.`;
        sumEl.textContent = msg;
        setUiAlert('agStatusAlert', 'warning', msg);
      } else {
        sumEl.textContent = 'Sẵn sàng — nhập chủ đề ở trên và bấm "Bắt đầu tìm".';
        if (topAlertEl && window.__agConnReady !== false) topAlertEl.classList.add('hidden');
      }
    }

    // Live Stopwatch Badge (#agElapsedBadge) & Batch Completion Timer Badge (#agBatchTimerBadge)
    const elapsedBadge = document.getElementById('agElapsedBadge');
    if (elapsedBadge) {
      if (window.__agStopwatchTimer) {
        clearInterval(window.__agStopwatchTimer);
        window.__agStopwatchTimer = null;
      }
      if (isRunning && st.startedAt) {
        const syncLiveClock = () => {
          const liveMs = Math.max(0, Date.now() - Number(st.startedAt));
          elapsedBadge.textContent = `⏱ Đang chạy: ${formatClockUi(liveMs)}`;
        };
        elapsedBadge.className = 'badge badge-blue mono';
        syncLiveClock();
        window.__agStopwatchTimer = setInterval(syncLiveClock, 1000);
      } else if (st.status === 'completed' && st.elapsedMs > 0) {
        elapsedBadge.className = 'badge badge-green mono';
        elapsedBadge.textContent = `🏁 Hoàn thành lô: ${formatDurationUi(st.elapsedMs)}`;
      } else if ((st.status === 'stopped' || st.status === 'error') && st.elapsedMs > 0) {
        elapsedBadge.className = 'badge badge-gray mono';
        elapsedBadge.textContent = `⏱ Đã chạy: ${formatDurationUi(st.elapsedMs)}`;
      } else {
        elapsedBadge.classList.add('hidden');
      }
    }

    const batchBadge = document.getElementById('agBatchTimerBadge');
    if (batchBadge) {
      const bt = st.batchTiming || null;
      if (bt && (bt.imgBatchesDone > 0 || bt.searchBatchesDone > 0 || bt.commBatchesDone > 0)) {
        const parts = [];
        if (bt.imgBatchesDone > 0) {
          const lastS = (bt.imgLastMs / 1000).toFixed(1);
          const avgS = (bt.imgAvgMs / 1000).toFixed(1);
          parts.push(
            isRunning
              ? `📦 Lô ảnh #${bt.imgBatchesDone}: ${lastS}s (TB ${avgS}s/lô)`
              : `📦 Xong ${bt.imgBatchesDone} lô ảnh · TB ${avgS}s/lô`
          );
        } else if (bt.commBatchesDone > 0) {
          parts.push(`💰 Lô HH #${bt.commBatchesDone}: ${(bt.commLastMs / 1000).toFixed(1)}s`);
        } else if (bt.searchBatchesDone > 0) {
          parts.push(`⚡ Lô link #${bt.searchBatchesDone}: ${(bt.searchLastMs / 1000).toFixed(1)}s`);
        }
        if (isRunning && bt.etaMs > 0 && bt.remainingImgCount > 0) {
          parts.push(`⏳ Còn ~${formatDurationUi(bt.etaMs)}`);
        }
        batchBadge.textContent = parts.join(' · ');
        batchBadge.className = isRunning ? 'badge badge-blue' : 'badge badge-gray';
      } else {
        batchBadge.classList.add('hidden');
      }
    }

    const speedBadge = document.getElementById('agSpeedBadge');
    if (speedBadge) {
      if ((st.status === 'running' || st.status === 'completed') && (st.speedPerMin > 0 || st.elapsedMs > 0)) {
        const cacheTxt = st.cacheHits > 0 ? ` · Cache: ${st.cacheHits}` : '';
        const activeThr = Number(st.activeImgWorkers || st.imgConcurrency || 0);
        const reqThr = Number(st.imgConcurrency || 0);
        const thrTxt =
          activeThr > 0
            ? reqThr > activeThr
              ? ` · ${activeThr}/${reqThr} luồng (tự điều tốc)`
              : ` · ${activeThr} luồng`
            : '';
        const rateTxt =
          typeof st.imgSuccessRate === 'number' && (st.assetsOkCount > 0 || st.assetsFailedCount > 0)
            ? ` · ${st.imgSuccessRate}% đậu`
            : '';
        const rescueTxt = st.rescueActive
          ? ` · 🛟 Cứu đợt 2 (${st.rescueDoneCount || 0}/${st.rescueTotalCount || 0})`
          : st.assetsRescuedCount > 0
          ? ` · 🛟 +${st.assetsRescuedCount} cứu`
          : '';
        const splitTxt =
          st.cdpOkCount > 0 || st.apiOkCount > 0
            ? ` · ${st.cdpOkCount > 0 ? `CDP:${st.cdpOkCount}` : ''}${st.cdpOkCount > 0 && st.apiOkCount > 0 ? '+' : ''}${st.apiOkCount > 0 ? `API:${st.apiOkCount}` : ''}`
            : '';
        speedBadge.textContent = `${Number(st.speedPerMin || 0).toLocaleString()} SP/phút${rateTxt}${rescueTxt}`;
        speedBadge.title = `${Number(st.speedPerMin || 0).toLocaleString()} SP/phút${thrTxt}${rateTxt}${splitTxt}${rescueTxt}${cacheTxt}`;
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
    const SIMPLE_STEP_TITLES = {
      1: 'Tìm từ khóa',
      2: 'Quét sản phẩm',
      3: 'Lọc hoa hồng',
      4: 'Tải ảnh & mô tả',
      5: 'Xuất file Excel',
    };
    if (grid && Array.isArray(st.steps)) {
      const visibleSteps = st.steps.filter((s) => !(s.num === 4 && (s.status === 'skipped' || st.step4Mode === 'skip')));
      grid.classList.toggle('is-4-steps', visibleSteps.length === 4);
      let doneSteps = 0;
      grid.innerHTML = visibleSteps
        .map((s, idx) => {
          if (s.status === 'done') doneSteps++;
          const displayNum = idx + 1;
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
              ? '<span class="emj emj-hourglass" aria-hidden="true">⏳</span> Đang làm'
              : s.status === 'error'
              ? '<span class="emj emj-wiggle" aria-hidden="true">❌</span> Lỗi'
              : 'Chờ';
          const durPill =
            Number(s.durationMs) > 0
              ? `<span class="mono muted" style="font-size:10.5px;font-weight:600;white-space:nowrap;">${esc(formatDurationUi(s.durationMs))}</span>`
              : '';
          const stepTitle = SIMPLE_STEP_TITLES[s.num] || s.name;
          return `<div class="ag-step-card ${cardCls}">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:4px;margin-bottom:5px;">
              <strong style="font-size:11.5px;white-space:nowrap;">Bước ${displayNum}</strong>
              <span class="badge ${badgeCls}" style="white-space:nowrap;">${statusLbl}</span>
            </div>
            <div style="display:flex;align-items:baseline;justify-content:space-between;gap:6px;">
              <div style="font-size:13px;font-weight:600;line-height:1.35;">${esc(stepTitle)}</div>
              ${durPill}
            </div>
            <div class="prod-sub" style="margin-top:4px;">${esc(s.detail || '—')}</div>
          </div>`;
        })
        .join('');
      const prog = document.getElementById('agProgressFill');
      if (prog) {
        const denom = Math.max(1, visibleSteps.length);
        const pct = st.status === 'completed' ? 100 : Math.min(100, Math.round((doneSteps / denom) * 100));
        prog.style.width = `${pct}%`;
      }
    }

    agLatestLogs = Array.isArray(st.logs) ? st.logs : [];
    renderAgLogsBox();

    const itemsOmitted = Boolean(st.outputItemsOmitted);
    const items = Array.isArray(st.outputItems) ? st.outputItems : [];
    const cntEl = document.getElementById('agResultCount');
    if (cntEl) {
      const totalExp = Number(st.exportedCount || st.outputItemsCount || (itemsOmitted ? agAllItems.length : items.length));
      cntEl.textContent = `${totalExp.toLocaleString()} sản phẩm đã xuất`;
    }
    if (!itemsOmitted) {
      if (items.length !== agAllItems.length || (items.length > 0 && items[0]?.item_id !== agAllItems[0]?.item_id)) {
        agAllItems = items;
        agPageOffset = 0;
        renderAgResultsPage();
      } else if (items.length === 0 && agAllItems.length === 0) {
        renderAgResultsPage();
      }
    }
  }

  async function loadAgentPipeline(firstBoot = false) {
    try {
      const data = await api('/api/agent/pipeline/state');
      renderAgentState(data.state, firstBoot ? data.config : null);
      if (data.state?.status === 'running' || data.state?.queue?.running) startAgentPolling();
    } catch (_) {}
  }

  function startAgentPolling() {
    if (agPollTimer) clearInterval(agPollTimer);
    agPollTimer = setInterval(async () => {
      try {
        const data = await api('/api/agent/pipeline/state?lite=1');
        renderAgentState(data.state, null);
        if (data.state?.status !== 'running' && !data.state?.queue?.running) {
          clearInterval(agPollTimer);
          agPollTimer = null;
          // Fetch full state once on run completion/stop to refresh outputItems table
          loadAgentPipeline(false).catch(() => {});
        }
      } catch (_) {}
    }, 1500);
  }

  ['agNicheInput', 'agKwCount', 'agKwSource', 'agCommThreads', 'agLimitPerKw', 'agB2SortBy', 'agMinUsd', 'agUsdToSgd', 'agPreMinPrice', 'agPreMaxPrice', 'agMaxVideos', 'agOutputDir', 'agImagesMode', 'agSpeedPreset', 'agImgThreads', 'agImgBatchSize', 'agEngineMode', 'agUseCacheChk', 'agCleanDescChk', 'agPushKhoChk'].forEach((id) => {
    document.getElementById(id)?.addEventListener('change', (e) => {
      e.currentTarget.dataset.userTouched = '1';
      syncOptimalPresetSummary();
    });
  });

  document.querySelectorAll('.ag-comm-thr-preset').forEach((btn) => {
    btn.addEventListener('click', () => {
      const el = document.getElementById('agCommThreads');
      if (!el) return;
      el.value = btn.dataset.commThr || '16';
      el.dataset.userTouched = '1';
      syncOptimalPresetSummary();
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
      keyword_source: document.getElementById('agKwSource')?.value || 'shopee_turbo',
      limit_per_keyword: Number(document.getElementById('agLimitPerKw')?.value ?? 300),
      sort_by: document.getElementById('agB2SortBy')?.value || 'relevancy',
      min_usd: Math.max(0, Number(document.getElementById('agMinUsd')?.value) || 0),
      usd_to_sgd: Number(document.getElementById('agUsdToSgd')?.value) || 1.35,
      min_price_sgd: rawMinP ? Math.max(0, Number(rawMinP) || 0) : 0,
      max_price_sgd: rawMaxP ? Math.max(0, Number(rawMaxP) || 0) : 0,
      max_videos: rawMaxV === '' || Number(rawMaxV) <= 0 ? 0 : Number(rawMaxV),
      output_dir: document.getElementById('agOutputDir')?.value.trim(),
      images_mode: document.getElementById('agImagesMode')?.value || 'first',
      speed_preset: document.getElementById('agSpeedPreset')?.value || 'max',
      comm_concurrency: Math.min(16, Math.max(1, Number(document.getElementById('agCommThreads')?.value) || 12)),
      img_concurrency: Math.min(64, Math.max(1, Number(document.getElementById('agImgThreads')?.value) || 8)),
      img_batch_size: Math.min(30, Math.max(1, Number(document.getElementById('agImgBatchSize')?.value) || 10)),
      engine_mode: document.getElementById('agEngineMode')?.value || 'auto',
      step4_mode: document.getElementById('agStep4Mode')?.value || 'skip',
      cdp_browsers: Math.min(20, Math.max(1, Number(document.getElementById('agCdpBrowsersInput')?.value) || 10)),
      cdp_tabs: Math.min(4, Math.max(1, Number(document.getElementById('agCdpTabsInput')?.value) || 2)),
      image_api_endpoints: String(document.getElementById('agImageEndpointsInput')?.value || '').trim(),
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

  ['agFilterMinPrice', 'agFilterMaxPrice', 'agFilterMinImg'].forEach((id) => {
    document.getElementById(id)?.addEventListener('input', debouncedRenderAgResults);
    document.getElementById(id)?.addEventListener('change', () => {
      agPageOffset = 0;
      renderAgResultsPage();
    });
  });
  document.getElementById('agSortBySelect')?.addEventListener('change', () => {
    agPageOffset = 0;
    renderAgResultsPage();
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
    if (!isHidden) {
      document.getElementById('agRecheckDrawer')?.classList.add('hidden');
      document.getElementById('agAdvancedOptsDrawer')?.classList.add('hidden');
      document.getElementById('agBatchScheduleDrawer')?.classList.add('hidden');
      document.getElementById('btnToggleRecheckDrawer')?.classList.remove('active');
      document.getElementById('btnToggleAdvOptsDrawer')?.classList.remove('active');
      document.getElementById('btnToggleBatchDrawer')?.classList.remove('active');
    }
  });

  document.getElementById('agBlacklistInput')?.addEventListener('input', (e) => {
    e.currentTarget.dataset.userTouched = '1';
    debouncedRenderAgResults();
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
    if (!isHidden) {
      document.getElementById('agRecheckDrawer')?.classList.add('hidden');
      document.getElementById('agAdvancedOptsDrawer')?.classList.add('hidden');
      document.getElementById('agBlacklistDrawer')?.classList.add('hidden');
      document.getElementById('btnToggleRecheckDrawer')?.classList.remove('active');
      document.getElementById('btnToggleAdvOptsDrawer')?.classList.remove('active');
      document.getElementById('btnToggleBlacklistDrawer')?.classList.remove('active');
    }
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

  // --- AUTO-CHECKPOINT RECOVERY BANNER & LINK RESCUE / COMMISSION RE-CHECK HANDLERS ---
  let stagedRecheckFiles = []; // [{ name, base64 }]

  function countValidRecheckLines() {
    const raw = String(document.getElementById('agRecheckLinksInput')?.value || '');
    const seen = new Set();
    for (const line of raw.split(/\r?\n/)) {
      const s = line.trim();
      if (!s || s.startsWith('#')) continue;
      if (/shopee\.|shp\.ee|\d{4,}[/:.\s]+\d{5,}|^\d{6,}$/i.test(s)) {
        seen.add(s.toLowerCase());
      }
    }
    return seen.size;
  }

  function refreshRecheckCounterBadge() {
    const badge = document.getElementById('agRecheckCountBadge');
    const filesBanner = document.getElementById('agRecheckFilesBanner');
    const lineCnt = countValidRecheckLines();
    const fileCnt = stagedRecheckFiles.length;
    if (badge) {
      if (lineCnt > 0 && fileCnt > 0) {
        badge.textContent = `${lineCnt.toLocaleString()} link + ${fileCnt} file`;
        badge.className = 'badge badge-green';
      } else if (lineCnt > 0) {
        badge.textContent = `${lineCnt.toLocaleString()} link sẵn sàng`;
        badge.className = 'badge badge-green';
      } else if (fileCnt > 0) {
        badge.textContent = `Đã chọn ${fileCnt} file`;
        badge.className = 'badge badge-green';
      } else {
        badge.textContent = '0 link sẵn sàng';
        badge.className = 'badge badge-gray';
      }
    }
    if (filesBanner) {
      if (fileCnt > 0) {
        filesBanner.textContent = `📎 Đã đính kèm ${fileCnt} file: ${stagedRecheckFiles.map((f) => f.name).join(', ')} (tự giữ nguyên Tên SP, Giá, Ảnh & Mô tả có sẵn trong file!)`;
        filesBanner.classList.remove('hidden');
      } else {
        filesBanner.textContent = '';
        filesBanner.classList.add('hidden');
      }
    }
  }

  async function refreshRescuableSourceButtonLabels() {
    try {
      const snap = await api('/api/agent/pipeline/rescuable-links?checkpoint=0');
      const c = snap?.counts || {};
      const cpTotal = Math.max(Number(c.checkpointCount || 0), Number(c.partialExcelCount || 0));
      const latestTotal = Math.max(Number(c.lastRunCount || 0), Number(c.latestExcelCount || 0));
      const cacheTotal = Number(c.recentCacheCount || 0);
      const cpBtn = document.getElementById('btnRecheckLoadCp');
      const latBtn = document.getElementById('btnRecheckLoadLatest');
      const cacheBtn = document.getElementById('btnRecheckLoadCache');
      if (cpBtn) cpBtn.textContent = cpTotal > 0 ? `💾 Nạp từ Phiên dở (${cpTotal.toLocaleString()})` : '💾 Nạp từ Phiên cào dở';
      if (latBtn) latBtn.textContent = latestTotal > 0 ? `📋 Nạp Lô gần nhất (${latestTotal.toLocaleString()})` : '📋 Nạp từ Lô gần nhất';
      if (cacheBtn) cacheBtn.textContent = cacheTotal > 0 ? `🧠 Cứu từ Bộ nhớ máy (${cacheTotal.toLocaleString()})` : '🧠 Cứu từ Bộ nhớ máy';
    } catch (_) {}
  }

  document.getElementById('btnToggleRecheckDrawer')?.addEventListener('click', () => {
    const drawer = document.getElementById('agRecheckDrawer');
    const btn = document.getElementById('btnToggleRecheckDrawer');
    if (!drawer) return;
    const willOpen = drawer.classList.contains('hidden');
    drawer.classList.toggle('hidden', !willOpen);
    btn?.classList.toggle('active', willOpen);
    if (willOpen) {
      document.getElementById('agAdvancedOptsDrawer')?.classList.add('hidden');
      document.getElementById('agBlacklistDrawer')?.classList.add('hidden');
      document.getElementById('agBatchScheduleDrawer')?.classList.add('hidden');
      document.getElementById('btnToggleAdvOptsDrawer')?.classList.remove('active');
      document.getElementById('btnToggleBlacklistDrawer')?.classList.remove('active');
      document.getElementById('btnToggleBatchDrawer')?.classList.remove('active');
      refreshRecheckCounterBadge();
      refreshRescuableSourceButtonLabels();
    }
  });

  document.getElementById('agRecheckLinksInput')?.addEventListener('input', refreshRecheckCounterBadge);

  document.getElementById('btnPickRecheckFiles')?.addEventListener('click', () => {
    document.getElementById('agRecheckFileInput')?.click();
  });

  document.getElementById('agRecheckFileInput')?.addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    const msgEl = document.getElementById('agRecheckStatusMsg');
    const readAsBase64 = (file) =>
      new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const dataUrl = String(reader.result || '');
          const b64 = dataUrl.includes(',') ? dataUrl.split(',')[1] : dataUrl;
          resolve({ name: file.name, base64: b64 });
        };
        reader.onerror = () => reject(new Error(`Không đọc được file ${file.name}`));
        reader.readAsDataURL(file);
      });
    try {
      const loaded = await Promise.all(files.map(readAsBase64));
      const byName = new Map(stagedRecheckFiles.map((f) => [f.name, f]));
      for (const f of loaded) byName.set(f.name, f);
      stagedRecheckFiles = [...byName.values()];
      e.target.value = '';
      refreshRecheckCounterBadge();
      if (msgEl) {
        msgEl.textContent = `✓ Đã nạp ${stagedRecheckFiles.length} file. Bấm "💰 Cào lại Hoa Hồng & Xuất Excel" để cào mới hoa hồng ngay!`;
        msgEl.className = 'status-msg text-green';
      }
    } catch (err) {
      if (msgEl) {
        msgEl.textContent = '✕ ' + err.message;
        msgEl.className = 'status-msg text-red';
      }
    }
  });

  async function appendRescuedLinksFromApi(queryParams, sourceDesc) {
    const msgEl = document.getElementById('agRecheckStatusMsg');
    const inp = document.getElementById('agRecheckLinksInput');
    if (msgEl) {
      msgEl.textContent = `⏳ Đang quét & gom link từ ${sourceDesc}...`;
      msgEl.className = 'status-msg text-blue';
    }
    try {
      const snap = await api(`/api/agent/pipeline/rescuable-links?${queryParams}`);
      const items = Array.isArray(snap?.items) ? snap.items : [];
      if (!items.length) {
        if (msgEl) {
          msgEl.textContent = `⚠️ Không tìm thấy link nào trong ${sourceDesc} trên máy này.`;
          msgEl.className = 'status-msg text-orange';
        }
        return;
      }
      const existingLines = String(inp?.value || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const seen = new Set(existingLines.map((s) => s.toLowerCase()));
      let added = 0;
      for (const it of items) {
        const u = String(it.url || (it.shop_id && it.item_id ? `https://shopee.sg/product/${it.shop_id}/${it.item_id}` : '')).trim();
        if (!u || seen.has(u.toLowerCase())) continue;
        seen.add(u.toLowerCase());
        existingLines.push(u);
        added++;
      }
      if (inp) inp.value = existingLines.join('\n');
      refreshRecheckCounterBadge();
      if (msgEl) {
        msgEl.textContent = `✓ Đã cứu & nạp +${added.toLocaleString()} link không trùng từ ${sourceDesc} (tổng ${existingLines.length.toLocaleString()} link — tự khôi phục tên, giá & ảnh sẵn có trong máy)!`;
        msgEl.className = 'status-msg text-green';
      }
    } catch (err) {
      if (msgEl) {
        msgEl.textContent = '✕ ' + err.message;
        msgEl.className = 'status-msg text-red';
      }
    }
  }

  document.getElementById('btnRecheckLoadCp')?.addEventListener('click', () => {
    appendRescuedLinksFromApi('checkpoint=1', 'Phiên cào dở');
  });
  document.getElementById('btnRecheckLoadLatest')?.addEventListener('click', () => {
    appendRescuedLinksFromApi('checkpoint=0&last_run=1&latest_excel=1', 'Lô gần nhất');
  });
  document.getElementById('btnRecheckLoadCache')?.addEventListener('click', () => {
    appendRescuedLinksFromApi('checkpoint=1&last_run=1&latest_excel=1&recent_cache=1', 'Bộ nhớ máy (Phiên dở + Cache SQLite)');
  });

  document.getElementById('btnClearRecheckInput')?.addEventListener('click', () => {
    const inp = document.getElementById('agRecheckLinksInput');
    if (inp) inp.value = '';
    stagedRecheckFiles = [];
    const fileInp = document.getElementById('agRecheckFileInput');
    if (fileInp) fileInp.value = '';
    refreshRecheckCounterBadge();
    const msgEl = document.getElementById('agRecheckStatusMsg');
    if (msgEl) {
      msgEl.textContent = 'Đã xoá danh sách link & file đính kèm.';
      msgEl.className = 'status-msg muted';
    }
  });

  document.getElementById('btnStartRecheckLinks')?.addEventListener('click', async () => {
    const btn = document.getElementById('btnStartRecheckLinks');
    const msgEl = document.getElementById('agRecheckStatusMsg');
    const rawLinks = String(document.getElementById('agRecheckLinksInput')?.value || '').trim();
    if (!rawLinks && !stagedRecheckFiles.length) {
      if (msgEl) {
        msgEl.textContent = '⚠️ Hãy chọn file (.xlsx/.csv/.txt), bấm nút Nạp ở trên hoặc dán ít nhất 1 link Shopee SG.';
        msgEl.className = 'status-msg text-orange';
      }
      return;
    }
    const base = collectAgentRunBasePayload();
    if (btn) btn.disabled = true;
    try {
      const res = await api('/api/agent/pipeline/recheck-links', {
        method: 'POST',
        body: JSON.stringify({
          ...base,
          raw_links: rawLinks,
          files: stagedRecheckFiles,
          use_recent_comm_cache: Boolean(document.getElementById('agRecheckUseCacheChk')?.checked),
          keep_zero_commission: Boolean(document.getElementById('agRecheckKeepZeroChk')?.checked),
        }),
      });
      renderAgentState(res.state, null);
      startAgentPolling();
      if (msgEl) {
        msgEl.textContent = '🚀 Đang cào lại hoa hồng mới nhất ở bên dưới — file Excel sẽ tự xuất khi chạy xong!';
        msgEl.className = 'status-msg text-blue';
      }
    } catch (e) {
      showModal('Chưa thể cào lại hoa hồng', `<p class="text-red">${esc(e.message)}</p>`);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  document.getElementById('btnAgRecheckCheckpoint')?.addEventListener('click', async () => {
    const btn = document.getElementById('btnAgRecheckCheckpoint');
    if (btn) btn.disabled = true;
    try {
      const base = collectAgentRunBasePayload();
      const res = await api('/api/agent/pipeline/recheck-links', {
        method: 'POST',
        body: JSON.stringify({
          ...base,
          from_checkpoint: true,
        }),
      });
      renderAgentState(res.state, null);
      startAgentPolling();
    } catch (e) {
      showModal('Lỗi cứu link & cào lại hoa hồng', `<p class="text-red">${esc(e.message)}</p>`);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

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
          <td class="mono prod-sub">
            ${
              a.proxy
                ? `<span class="badge badge-green" title="${esc(a.proxy)}">🌐 ${esc(String(a.proxy).replace(/^[a-z]+:\/\/(?:[^@]+@)?/i, ''))}</span>`
                : '<span class="badge badge-orange" title="Shopee mới cập nhật: phải dùng cùng Proxy lúc giải Captcha và lúc cào — khác IP sẽ bị 418!">⚠️ Chưa gắn Proxy</span>'
            }
          </td>
          <td>
            <div>${ckBadge}<span class="prod-sub">${esc(timeStr)}</span></div>
            ${noteLine ? `<div class="prod-sub" style="margin-top:3px;">${esc(noteLine)}</div>` : ''}
          </td>
          <td>
            <div class="btn-group" style="gap:6px;flex-wrap:wrap;">
              <button type="button" class="btn ${a.browser_open ? 'btn-ghost' : 'btn-primary'} btn-xs sg-acc-open" data-id="${esc(a.id)}">${a.has_cookie ? '🔑 Mở bằng Cookie' : '🌐 Mở đăng nhập'}</button>
              <button type="button" class="btn ${a.browser_open ? 'btn-primary' : 'btn-ghost'} btn-xs sg-acc-capture" data-id="${esc(a.id)}" title="Hút toàn bộ Cookie shopee.sg (kèm HttpOnly) từ cửa sổ đang mở &amp; đẩy vào Bể Cookie">📥 Lấy Cookie</button>
              <button type="button" class="btn btn-ghost btn-xs sg-acc-edit-proxy" data-id="${esc(a.id)}" title="Gắn / Đổi Proxy riêng để mở giải Captcha và cào trên ĐÚNG 1 IP (chống 418)">🌐 Proxy</button>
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

    tbody.querySelectorAll('.sg-acc-edit-proxy').forEach((btn) => {
      btn.addEventListener('click', () => {
        const acc = cachedSgAccounts.find((x) => x.id === btn.dataset.id);
        if (!acc) return;
        showModal(
          `🌐 Gắn Proxy trùng IP cho "${esc(acc.label)}"`,
          `<div class="form-stack">
            <p class="muted" style="margin:0;">Shopee yêu cầu <strong>trùng IP giữa lúc giải Captcha và lúc cào</strong> (khác IP sẽ bị gate <code>418</code>). Khi bấm Mở bằng Cookie, tool sẽ tự mở trình duyệt đi qua ĐÚNG Proxy này (tự điền user/pass, không hiện popup hỏi mật khẩu!).</p>
            <label for="modalSgProxyInput" style="font-size:12.5px;font-weight:600;">Proxy riêng (hỗ trợ <code>ip:port:user:pass</code> hoặc <code>http://user:pass@ip:port</code>)</label>
            <input type="text" id="modalSgProxyInput" class="mono" value="${esc(acc.proxy || '')}" placeholder="Ví dụ: 103.1.2.3:8080:user:pass hoặc http://user:pass@103.1.2.3:8080" />
            <div class="btn-group">
              <button type="button" id="btnModalSaveSgProxy" class="btn btn-ghost btn-sm">💾 Lưu Proxy &amp; Đồng bộ Bể</button>
              <button type="button" id="btnModalSaveOpenSgProxy" class="btn btn-primary btn-sm">🔑 Lưu &amp; Mở giải Captcha đúng IP này</button>
            </div>
          </div>`
        );
        const saveProxyFromModal = async (andOpen) => {
          const rawProxy = (document.getElementById('modalSgProxyInput')?.value || '').trim();
          try {
            await api(`/api/shopee-accounts/${encodeURIComponent(acc.id)}`, {
              method: 'PATCH',
              body: JSON.stringify({ proxy: rawProxy }),
            });
            document.getElementById('closeSnapModal')?.click();
            if (andOpen) {
              const op = await api(`/api/shopee-accounts/${encodeURIComponent(acc.id)}/open`, {
                method: 'POST',
                body: JSON.stringify({}),
              });
              setSgAccMsg(op.note || `✓ Đã lưu Proxy & mở "${acc.label}" đúng IP Proxy!`, 'info');
            } else {
              setSgAccMsg(
                rawProxy
                  ? `✓ Đã gắn Proxy cho "${acc.label}" & tự cập nhật cookie | proxy vào Bể Cookie!`
                  : `✓ Đã gỡ Proxy của "${acc.label}".`,
                'ok'
              );
            }
            await Promise.all([loadShopeeAccounts(false), loadCommissionResources(false)]);
          } catch (e) {
            setSgAccMsg('✕ ' + e.message, 'err');
          }
        };
        document.getElementById('btnModalSaveSgProxy')?.addEventListener('click', () => saveProxyFromModal(false));
        document.getElementById('btnModalSaveOpenSgProxy')?.addEventListener('click', () => saveProxyFromModal(true));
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
            document.getElementById('closeSnapModal')?.click();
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
          parsed.every((x) => x && typeof x === 'object' && (Array.isArray(x.cookies) || typeof x.cookie === 'string' || typeof x.cookie_header === 'string'))
        ) {
          const withPx = parsed.filter((x) => String(x.proxy || '').trim()).length;
          return {
            ok: true,
            err: false,
            text: `✓ Phát hiện mảng ${parsed.length} tài khoản JSON${withPx ? ` (${withPx}/${parsed.length} có kèm Proxy riêng!)` : ''} — sẵn sàng nhập`,
          };
        }
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && (typeof parsed.cookie === 'string' || typeof parsed.cookie_header === 'string')) {
          const hasPx = Boolean(String(parsed.proxy || '').trim());
          return {
            ok: true,
            err: false,
            text: `✓ Phát hiện 1 tài khoản JSON${parsed.username ? ` (${parsed.username})` : ''}${hasPx ? ' · có kèm Proxy riêng!' : ''}`,
          };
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
      const pxTxt = res.withProxyCount ? ` · ${res.withProxyCount}/${res.total} có kèm Proxy riêng` : '';
      setSgAccMsg(
        `✓ Đã nhập ${res.total} tài khoản từ file JSON (${res.createdCount} tạo mới · ${res.updatedCount} cập nhật theo SPC_U${pxTxt}) & tự đồng bộ cookie | proxy vào Bể Cookie!`,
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
        const pxTxt = res.withProxyCount ? ` · ${res.withProxyCount}/${res.total} có kèm Proxy riêng` : '';
        setSgAccMsg(
          `✓ Đã nhập ${res.total} tài khoản JSON (${res.createdCount} tạo mới · ${res.updatedCount} cập nhật${pxTxt}) & tự đẩy cookie | proxy vào Bể Cookie!`,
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

  document.getElementById('agSearchInput')?.addEventListener('input', debouncedRenderAgResults);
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
