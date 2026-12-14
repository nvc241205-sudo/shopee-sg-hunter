import {
  appendMuseTaskLog,
  pickOnlineSgWorker,
  sendInteractiveCommandToWorker,
  recordItemsForMuseTask,
  markMuseKeywordExplored,
  markMuseShopExplored,
  refreshMuseTaskLinkCount,
} from './muse.js';
import { getScraperResources } from './keyword-scraper.js';
import { partnerSearchProducts } from './viet69-partner-api.js';

const activeLocalRuns = new Set();

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Extract smart English Singapore search keywords from a task title/brief when running locally
 * (used if Muse Cookie Chat isn't logged in yet or as fallback alongside Muse's chat suggestions).
 */
export function deriveKeywordsFromTask(task) {
  const combined = `${task.title || ''} ${task.niche_brief || ''}`;
  const quoted = [];
  const qRegex = /["“”']([^"“”']{2,45})["“”']/g;
  let m;
  while ((m = qRegex.exec(combined)) !== null) {
    const clean = m[1].trim();
    if (clean && !quoted.includes(clean)) quoted.push(clean);
  }

  // Also check "từ khoá: xxx" pattern
  const colonMatch = String(task.title || '').match(/(?:từ\s*khoá|tu\s*khoa|keyword)\s*[:=-]\s*(.+)$/i);
  if (colonMatch) {
    const kw = colonMatch[1].trim();
    if (kw && !quoted.includes(kw)) quoted.unshift(kw);
  }

  const base = quoted[0] || String(task.title || 'storage organizer').replace(/^.*[:=-]\s*/, '').trim();
  const out = [];
  const add = (s) => {
    const k = String(s || '').trim();
    if (k && !out.includes(k)) out.push(k);
  };

  quoted.forEach(add);
  add(base);

  // Add 2 natural Singapore e-commerce variations if base is English
  if (/^[a-zA-Z0-9\s-]+$/.test(base)) {
    add(`${base} organizer`);
    add(`stackable ${base}`);
  }
  return out.slice(0, 5);
}

/**
 * Ask the Cookie-logged-in Muse Web tab via CDP to brainstorm Singapore Shopee keywords!
 * Works 100% locally via the user's Muse Cookie without needing any external HTTPS MCP tunnel!
 */
async function askCookieMuseForKeywords(chromeManager, museAccount, task, db) {
  try {
    const cookies = JSON.parse(museAccount.cookies_json || '[]');
    const list = await chromeManager.listInstances();
    const running = list.some((c) => c.id === museAccount.chrome_instance_id && c.is_running);
    if (!running) {
      await appendMuseTaskLog(db, task.id, `🍪 Đang khởi động phiên Cookie của tài khoản Muse [${museAccount.name}]...`);
      await chromeManager.injectCookiesAndOpen(museAccount.chrome_instance_id, cookies, museAccount.muse_url, {
        headless: true,
        waitAfterNavMs: 3000,
      });
    }

    const prompt =
      `You are an e-commerce keyword specialist for Shopee Singapore (shopee.sg). ` +
      `Task: ${task.niche_brief}. ` +
      `Reply ONLY with a JSON array of 4 concise high-converting English search keywords for shopee.sg, example: ["keyword 1", "keyword 2", "keyword 3", "keyword 4"]`;

    const sent = await chromeManager.sendPromptToMuseTab(
      museAccount.chrome_instance_id,
      prompt,
      museAccount.muse_url
    );
    if (!sent || !sent.ok) {
      await appendMuseTaskLog(db, task.id, `ℹ️ Phiên Muse Web chưa mở khung chat (${sent?.error || 'skip'}) — chuyển sang tự suy luận từ khoá ngách.`);
      return [];
    }

    await appendMuseTaskLog(db, task.id, `🤖 Đã gửi yêu cầu phân tích từ khoá vào chat Muse [${museAccount.name}], đang đợi Muse trả lời...`);

    // Poll DOM up to 14s for JSON array ["...", "..."] in latest assistant reply
    for (let i = 0; i < 7; i++) {
      await sleep(2000);
      const listNow = await chromeManager.listInstances();
      const inst = listNow.find((c) => c.id === museAccount.chrome_instance_id);
      if (!inst || !inst.debug_port) break;

      const ver = await (await fetch(`http://127.0.0.1:${inst.debug_port}/json/list`)).json().catch(() => []);
      const page = ver.find((p) => p.type === 'page' && !String(p.url).startsWith('chrome-extension://'));
      if (!page || !page.webSocketDebuggerUrl) break;

      const textBody = await new Promise((resolve) => {
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        const t = setTimeout(() => { try { ws.close(); } catch (_) {} resolve(''); }, 3000);
        ws.addEventListener('open', () => {
          ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'document.body.innerText', returnByValue: true } }));
        });
        ws.addEventListener('message', (ev) => {
          try {
            const msg = JSON.parse(String(ev.data));
            if (msg.id === 1) {
              clearTimeout(t);
              ws.close();
              resolve(msg.result?.result?.value || '');
            }
          } catch (_) {}
        });
      });

      // Find the last JSON string array in page text (excluding our example prompt)
      const matches = [...String(textBody).matchAll(/\[\s*"([^"\n]{2,45})"(?:\s*,\s*"([^"\n]{2,45})"){1,8}\s*\]/g)];
      const valid = matches.filter((m) => !m[0].includes('keyword 1'));
      if (valid.length > 0) {
        const lastArr = JSON.parse(valid[valid.length - 1][0]);
        if (Array.isArray(lastArr) && lastArr.length) {
          await appendMuseTaskLog(db, task.id, `✨ Muse AI đề xuất bộ từ khoá: ${lastArr.join(', ')}`);
          return lastArr.map(String).slice(0, 6);
        }
      }
    }
  } catch (e) {
    await appendMuseTaskLog(db, task.id, `ℹ️ Bỏ qua bước hỏi chat Muse (${e.message}) — dùng bộ từ khoá ngách trực tiếp.`);
  }
  return [];
}

/**
 * Execute a Muse Task end-to-end RIGHT ON THE LOCAL MACHINE:
 *  1) Ensures a Shopee SG Chrome Worker (with Extension) is booted & online
 *  2) Optionally consults Cookie-logged-in Muse AI tab for keyword expansion (no tunnel needed!)
 *  3) Drives the Chrome Extension on shopee.sg to human-scroll & harvest product links + explore top discovered shops
 *  4) Completes task when target_link_count is reached or keywords finish!
 */
export async function executeMuseTaskLocally({ db, chromeManager }, taskId, opts = {}) {
  if (activeLocalRuns.has(taskId)) {
    return { ok: true, alreadyRunning: true };
  }
  const task = await db.get(`SELECT * FROM muse_tasks WHERE id = ?`, [taskId]);
  if (!task) throw new Error('Không tìm thấy nhiệm vụ: ' + taskId);

  activeLocalRuns.add(taskId);
  const now = Date.now();
  await db.run(`UPDATE muse_tasks SET status = 'in_progress', started_at = ? WHERE id = ?`, [now, taskId]);
  await appendMuseTaskLog(db, taskId, '🚀 Bắt đầu chạy tiến trình săn link tự động ngay trên máy Local...');

  // Run asynchronously so HTTP request returns immediately while UI watches live progress
  (async () => {
    try {
      // Step 1: Check if Viet69 Partner API + Cookie SG is available (fast 0% CAPTCHA engine), otherwise boot Chrome Worker
      const resCfg = await getScraperResources(db);
      const canUsePartnerApi = Boolean(resCfg._rawPartnerKey && String(resCfg.pools?.storefrontPoolText || '').trim());

      // Step 2: Obtain keywords (from Cookie-logged-in Muse account if available, merged with task keywords)
      let keywords = [];
      const museAcc = opts.museAccountId
        ? await db.get(`SELECT * FROM muse_accounts WHERE id = ? AND COALESCE(pool, 'chatbot') = 'chatbot'`, [opts.museAccountId])
        : await db.get(`SELECT * FROM muse_accounts WHERE COALESCE(pool, 'chatbot') = 'chatbot' ORDER BY last_login_at DESC LIMIT 1`);

      if (museAcc) {
        const aiKws = await askCookieMuseForKeywords(chromeManager, museAcc, task, db);
        keywords.push(...aiKws);
      }
      for (const kw of deriveKeywordsFromTask(task)) {
        if (!keywords.includes(kw)) keywords.push(kw);
      }

      const targetCount = Math.max(1, Number(task.target_link_count) || 50);
      let currentLinks = await refreshMuseTaskLinkCount(db, taskId);
      const discoveredShops = [];

      if (canUsePartnerApi) {
        await appendMuseTaskLog(db, taskId, `⚡ Sử dụng động cơ Viet69 Partner API (${resCfg.partnerApi?.partnerName || 'SG'}) kết hợp Cookie SG để săn link 0% CAPTCHA...`);
        for (const kw of keywords) {
          if (currentLinks >= targetCount) break;
          await appendMuseTaskLog(db, taskId, `🔎 Đang quét từ khoá "${kw}" trên shopee.sg + check % Hoa hồng Xtra...`);
          await markMuseKeywordExplored(db, taskId, kw);

          const pRes = await partnerSearchProducts({
            apiKey: resCfg._rawPartnerKey,
            baseUrl: resCfg.partnerApi?.baseUrl,
            country: 'sg',
            keywords: [kw],
            cookies: resCfg.pools.storefrontPoolText,
            commissionCookies: resCfg.pools.affiliatePoolText,
            maxProducts: Math.min(150, Math.max(50, targetCount)),
            sortBy: 'relevancy',
            checkCommission: true,
          });

          const latestTask = await db.get(`SELECT * FROM muse_tasks WHERE id = ?`, [taskId]);
          const rec = await recordItemsForMuseTask(db, latestTask, pRes.items || [], `partner_kw:${kw}`, 'partner_api');
          currentLinks = rec.taskTotalLinks;
          await appendMuseTaskLog(
            db,
            taskId,
            `✓ Từ khoá "${kw}" → thu ${rec.totalCaptured} SP, lưu +${rec.newForTask} link đạt chuẩn (Tiến độ: ${currentLinks}/${targetCount})`
          );
          for (const s of rec.topShops || []) {
            if (s.shop_id && !discoveredShops.includes(s.shop_id)) discoveredShops.push(s.shop_id);
          }
        }
      } else {
        let worker = await pickOnlineSgWorker(db, task.preferred_worker_id, false);
        if (!worker) {
          await appendMuseTaskLog(db, taskId, '🌐 Chưa có Chrome Worker nào online — đang tự bật Chrome kèm Extension trên máy...');
          const allInst = await chromeManager.listInstances();
          let shopeeInst = allInst.find((x) => !x.id.startsWith('MUSE-BROWSER-') && !x.id.startsWith('MUSE-CHATBOT-') && !x.id.startsWith('MUSE-PROJ-'));
          if (!shopeeInst) {
            const created = await chromeManager.createBatchInstances({ count: 1, prefix: 'CHROME-SG', headless: true });
            shopeeInst = created[0];
          }
          await chromeManager.startInstance(shopeeInst.id, { headless: true });
          for (let i = 0; i < 14; i++) {
            await sleep(500);
            worker = await pickOnlineSgWorker(db, shopeeInst.id, false);
            if (worker) break;
          }
        }

        if (!worker) {
          throw new Error('Không kết nối được với Extension trên Chrome Worker. Hãy kiểm tra tab Đa Chrome Trên Máy.');
        }
        await appendMuseTaskLog(db, taskId, `🟢 Đã kết nối Chrome Worker [${worker.name}] kèm Shopee SG Extension.`);

        // Step 3: Browse Shopee SG for each keyword via Extension human-scroll + API/DOM capture
        for (const kw of keywords) {
          if (currentLinks >= targetCount) break;
          await appendMuseTaskLog(db, taskId, `🔎 Đang điều khiển [${worker.name}] mở shopee.sg tìm "${kw}" và cuộn trang hút link...`);
          await markMuseKeywordExplored(db, taskId, kw);

          const cmdRes = await sendInteractiveCommandToWorker(
            worker.id,
            'MUSE_BROWSE_SEARCH',
            { keyword: kw, pages: 1, sortBy: 'relevancy' },
            55000
          );

          const latestTask = await db.get(`SELECT * FROM muse_tasks WHERE id = ?`, [taskId]);
          const rec = await recordItemsForMuseTask(db, latestTask, cmdRes.items || [], `keyword:${kw}`, worker.id);
          currentLinks = rec.taskTotalLinks;

          await appendMuseTaskLog(
            db,
            taskId,
            `✓ Từ khoá "${kw}" → Extension bắt được ${rec.totalCaptured} SP, lưu ${rec.newForTask} link mới (Tiến độ: ${currentLinks}/${targetCount})`
          );

          for (const s of rec.topShops || []) {
            if (s.shop_id && !discoveredShops.includes(s.shop_id)) discoveredShops.push(s.shop_id);
          }

          if (rec.totalCaptured === 0) {
            await appendMuseTaskLog(
              db,
              taskId,
              `⚠️ Trang tìm kiếm "${kw}" trả 0 sản phẩm (Shopee SG có thể yêu cầu đăng nhập tài khoản trên Chrome [${worker.name}]).`
            );
            break;
          }
          await sleep(1500);
        }

        // Step 4: Explore top discovered Singapore shops if we still need more links
        for (const shopId of discoveredShops.slice(0, 2)) {
          if (currentLinks >= targetCount) break;
          await appendMuseTaskLog(db, taskId, `🏪 Khám phá tiếp Shop tiềm năng ID ${shopId} trên shopee.sg...`);
          await markMuseShopExplored(db, taskId, shopId);

          const cmdRes = await sendInteractiveCommandToWorker(
            worker.id,
            'MUSE_EXPLORE_SHOP',
            { shopId, pages: 1, sortBy: 'sales' },
            55000
          );
          const latestTask = await db.get(`SELECT * FROM muse_tasks WHERE id = ?`, [taskId]);
          const rec = await recordItemsForMuseTask(db, latestTask, cmdRes.items || [], `shop:${shopId}`, worker.id);
          currentLinks = rec.taskTotalLinks;
          await appendMuseTaskLog(
            db,
            taskId,
            `✓ Shop ${shopId} → thêm ${rec.newForTask} link sản phẩm (Tiến độ: ${currentLinks}/${targetCount})`
          );
        }
      }

      // Finalize status
      const finalCount = await refreshMuseTaskLinkCount(db, taskId);
      if (finalCount > 0) {
        const summary = `Đã thu thập tự động ${finalCount} link sản phẩm trên shopee.sg qua từ khoá [${keywords.slice(0, 3).join(', ')}]${discoveredShops.length ? ` và khám phá ${discoveredShops.length} Shop nổi bật` : ''}.`;
        await db.run(
          `UPDATE muse_tasks SET status = 'completed', ai_summary = ?, completed_at = ?, links_collected_count = ? WHERE id = ?`,
          [summary, Date.now(), finalCount, taskId]
        );
        await appendMuseTaskLog(db, taskId, `✅ Hoàn thành! Đã sẵn sàng Copy hoặc tải danh sách ${finalCount} link sản phẩm.`);
      } else {
        await db.run(`UPDATE muse_tasks SET status = 'pending' WHERE id = ?`, [taskId]);
        await appendMuseTaskLog(
          db,
          taskId,
          `⏸ Chưa thu được link (Shopee SG chặn khách chưa đăng nhập trên Chrome Headless). Hãy qua tab "🌐 Đa Chrome Trên Máy", bấm "🖥️ Cửa sổ" hoặc "🍪 Cookie" trên [${worker.name}] để đăng nhập tài khoản shopee.sg rồi bấm "▶ Chạy Cào Ngay" lại.`
        );
      }
    } catch (err) {
      await db.run(`UPDATE muse_tasks SET status = 'pending' WHERE id = ?`, [taskId]).catch(() => {});
      await appendMuseTaskLog(db, taskId, `❌ Dừng tạm thời: ${err.message}`);
    } finally {
      activeLocalRuns.delete(taskId);
    }
  })();

  return { ok: true, started: true, task_id: taskId };
}
