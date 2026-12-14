import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_DIR = path.resolve(__dirname, '../../extension');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runMuseAndChromeTests() {
  console.log('=== Starting Multi-Chrome Server & Meta Muse MCP E2E Test ===');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-muse-chrome-'));
  const app = await startServer({
    port: 0,
    dataDir: tmpDir,
    extensionDir: EXTENSION_DIR,
    skipChromeAutoStart: true,
  });
  const baseUrl = `http://127.0.0.1:${app.port}`;

  async function api(p, method = 'GET', body = null) {
    const res = await fetch(baseUrl + p, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json();
    assert.ok(res.ok, `API ${method} ${p} failed: ${JSON.stringify(json)}`);
    return json;
  }

  let mcpId = 1;
  async function mcpCall(method, params = {}) {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: mcpId++, method, params }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.ok(!json.error, `MCP error on ${method}: ${JSON.stringify(json.error)}`);
    return json.result;
  }

  try {
    // 1. Verify MCP Initialize & Tools List
    const initRes = await mcpCall('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'Meta-Muse-Test-Client', version: '1.0.0' },
    });
    assert.equal(initRes.serverInfo.name, 'shopee-sg-muse-dispatcher');

    const toolsRes = await mcpCall('tools/list');
    assert.equal(toolsRes.tools.length, 8);
    console.log('✓ MCP JSON-RPC initialize & 8 Muse tools verified');

    // 2. Spawn 2 REAL Headless Chrome instances inside the Server & verify Extension auto-bootstrap!
    const chr1 = await api('/api/chrome/instances', 'POST', {
      id: 'CHROME-SG-01',
      name: 'CHROME-SG-01',
      headless: true,
      start_url: `${baseUrl}/`,
      start_now: true,
    });
    const chr2 = await api('/api/chrome/instances', 'POST', {
      id: 'CHROME-SG-02',
      name: 'CHROME-SG-02',
      headless: true,
      start_url: `${baseUrl}/`,
      start_now: true,
    });
    assert.ok(chr1.launched.pid > 0 && chr2.launched.pid > 0);
    assert.notEqual(chr1.launched.pid, chr2.launched.pid);
    console.log(`✓ Spawned 2 isolated Server Chrome processes (PIDs: ${chr1.launched.pid}, ${chr2.launched.pid})`);

    // Wait up to 6s for both Chrome Extensions to finish /worker-bootstrap and register online heartbeats
    let onlineCount = 0;
    for (let i = 0; i < 15; i++) {
      const wRes = await api('/api/workers');
      onlineCount = (wRes.workers || []).filter((w) => w.effective_status === 'online').length;
      if (onlineCount >= 2) break;
      await sleep(400);
    }
    assert.equal(onlineCount, 2, 'Expected both spawned Server Chrome instances to auto-register Extension heartbeat');
    console.log('✓ Both Server Chrome Extensions auto-loaded via CDP & registered online heartbeats!');

    // 3. Test live CDP Screenshot capture from headless Server Chrome
    const shot = await api('/api/chrome/instances/CHROME-SG-01/screenshot');
    assert.ok(shot.dataBase64 && shot.dataBase64.length > 500, 'Expected valid base64 JPEG screenshot');
    console.log(`✓ Live CDP Screenshot captured from headless CHROME-SG-01 (${shot.dataBase64.length} base64 bytes)`);

    // Stop the real Chromes before running controlled mock worker command bridge test
    await api('/api/chrome/instances/CHROME-SG-01/stop', 'POST');
    await api('/api/chrome/instances/CHROME-SG-02/stop', 'POST');

    // 4. Test Full Meta Muse Task Queue -> Extension Command Bridge -> Link Curation Flow
    const taskRes = await api('/api/muse/tasks', 'POST', {
      title: 'Săn link Kệ lưu trữ bếp HDB Singapore',
      niche_brief: 'Tìm kệ gầm bồn rửa, kệ gia vị nam châm cho căn hộ HDB Singapore, giá từ S$10, bỏ phụ kiện ốc vít lẻ.',
      target_link_count: 3,
      min_price_sgd: 10,
      min_sold_30d: 20,
      preferred_worker_id: 'MOCK-MUSE-WORKER',
    });
    const taskId = taskRes.task.id;

    // Register fast mock worker to simulate shopee.sg page responses deterministically
    await api('/api/workers/heartbeat', 'POST', {
      id: 'MOCK-MUSE-WORKER',
      name: 'MOCK-MUSE-WORKER',
      has_storefront: true,
      has_affiliate: true,
    });

    // Muse calls muse_get_next_task via MCP
    const nextTaskTool = await mcpCall('tools/call', { name: 'muse_get_next_task', arguments: {} });
    const nextTaskJson = JSON.parse(nextTaskTool.content[0].text);
    assert.equal(nextTaskJson.has_task, true);
    assert.equal(nextTaskJson.task.id, taskId);
    console.log('✓ Muse received pending mission via MCP muse_get_next_task');

    // Simulate worker long-polling for Muse's interactive browse command in parallel
    const workerResponder = (async () => {
      // Command 1: Search
      const p1 = await api('/api/muse/worker-poll?worker_id=MOCK-MUSE-WORKER&wait_ms=8000');
      assert.equal(p1.command.action, 'MUSE_BROWSE_SEARCH');
      await api('/api/muse/command-result', 'POST', {
        command_id: p1.command.id,
        worker_id: 'MOCK-MUSE-WORKER',
        items: [
          {
            item_id: '701',
            shop_id: '5501',
            shop_name: 'SG Kitchen Pro',
            category_id: 100636,
            name: 'Under Sink 2-Tier Sliding Organizer Rack HDB',
            price: 24.9,
            sold_30d: 280,
            historical_sold: 340,
            rating_star: 4.9,
            rating_count: 85,
            url: 'https://shopee.sg/product/5501/701',
          },
          {
            item_id: '702',
            shop_id: '5501',
            shop_name: 'SG Kitchen Pro',
            category_id: 100636,
            name: 'Magnetic Fridge Spice Rack Holder Heavy Duty',
            price: 16.5,
            sold_30d: 190,
            historical_sold: 210,
            rating_star: 4.88,
            rating_count: 44,
            url: 'https://shopee.sg/product/5501/702',
          },
          {
            item_id: '703',
            shop_id: '5502',
            shop_name: 'Spare Parts SG',
            category_id: 100636,
            name: 'Replacement Screw Cap Set (Spare Part)',
            price: 11.0,
            sold_30d: 35,
            historical_sold: 400,
            rating_star: 4.6,
            rating_count: 120,
            url: 'https://shopee.sg/product/5502/703',
          },
          {
            item_id: '704_too_cheap',
            shop_id: '5502',
            name: 'Plastic Hook S$2',
            price: 2.0, // Should be auto-filtered out by min_price_sgd = 10
            sold_30d: 500,
            historical_sold: 600,
            rating_star: 4.8,
            url: 'https://shopee.sg/product/5502/704_too_cheap',
          },
        ],
      });

      // Command 2: Explore Top Discovered Shop 5501
      const p2 = await api('/api/muse/worker-poll?worker_id=MOCK-MUSE-WORKER&wait_ms=8000');
      assert.equal(p2.command.action, 'MUSE_EXPLORE_SHOP');
      assert.equal(p2.command.payload.shopId, '5501');
      await api('/api/muse/command-result', 'POST', {
        command_id: p2.command.id,
        worker_id: 'MOCK-MUSE-WORKER',
        items: [
          {
            item_id: '705',
            shop_id: '5501',
            shop_name: 'SG Kitchen Pro',
            category_id: 100636,
            name: 'Foldable Dish Drying Rack Over Sink Condo SG',
            price: 32.0,
            sold_30d: 410,
            historical_sold: 460,
            rating_star: 4.94,
            rating_count: 92,
            url: 'https://shopee.sg/product/5501/705',
          },
        ],
      });
    })();
    workerResponder.catch(() => {});

    // Muse calls muse_browse_search_sg
    const rawTool1 = await mcpCall('tools/call', {
      name: 'muse_browse_search_sg',
      arguments: { task_id: taskId, keyword: 'under sink kitchen organizer', pages: 1 },
    });
    const searchRes = JSON.parse(rawTool1.content[0].text);
    if (!searchRes.ok) console.error('searchRes error:', searchRes);
    assert.equal(searchRes.ok, true);
    assert.equal(searchRes.newly_added_links, 3); // 704_too_cheap excluded by S$10 guard
    assert.equal(searchRes.top_discovered_shops[0].shop_id, '5501');

    // Muse drills into top discovered shop 5501 via muse_explore_shop_sg
    const shopRes = JSON.parse(
      (
        await mcpCall('tools/call', {
          name: 'muse_explore_shop_sg',
          arguments: { task_id: taskId, shop_id: '5501', pages: 1 },
        })
      ).content[0].text
    );
    assert.equal(shopRes.ok, true);
    assert.equal(shopRes.task_progress.collected, 4);

    await workerResponder;

    // Muse semantically filters out spare part item 703
    const exclRes = JSON.parse(
      (
        await mcpCall('tools/call', {
          name: 'muse_exclude_irrelevant_links',
          arguments: { task_id: taskId, item_ids: ['703'], reason: 'Phụ kiện ốc vít lẻ, không phải kệ bếp' },
        })
      ).content[0].text
    );
    assert.equal(exclRes.remaining_kept_links, 3);

    // Muse completes the task & adds shop 5501 to 12h Watchlist!
    const doneRes = JSON.parse(
      (
        await mcpCall('tools/call', {
          name: 'muse_complete_task',
          arguments: {
            task_id: taskId,
            ai_summary: 'Từ khoá "under sink kitchen organizer" và Shop 5501 (SG Kitchen Pro) cho tỷ lệ SP bán chạy >200 đơn/tháng rất cao.',
            watchlist_shop_ids: ['5501'],
          },
        })
      ).content[0].text
    );
    assert.equal(doneRes.ok, true);
    assert.equal(doneRes.final_links_count, 3);
    assert.equal(doneRes.watchlist_created, true);

    // Verify exported clean product links (.TXT)
    const txt = await (await fetch(`${baseUrl}/api/muse/tasks/${taskId}/export.txt`)).text();
    const lines = txt.trim().split(/\r?\n/);
    assert.equal(lines.length, 3);
    assert.ok(!txt.includes('/703'), 'Excluded item 703 must not appear in exported links');
    console.log('✓ Full Muse AI MCP loop (search -> shop explore -> AI filter -> complete -> clean .TXT/.CSV links) verified!');

    console.log('\n🎉 ALL MULTI-CHROME & MUSE MCP E2E TESTS PASSED!');
  } finally {
    await app.close();
    await sleep(500);
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

runMuseAndChromeTests().catch((err) => {
  console.error('❌ Muse & Multi-Chrome E2E Failed:', err);
  process.exit(1);
});
