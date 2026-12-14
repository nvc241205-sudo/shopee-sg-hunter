import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../src/index.js';
import { ingestProductsBatch } from '../src/scoring.js';

async function runTests() {
  console.log('=== Starting Shopee SG Team Intel E2E Verification ===');

  // 1. Start mock n8n Webhook receiver
  const receivedWebhooks = [];
  const n8nServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      receivedWebhooks.push({
        event: req.headers['x-shopee-intel-event'],
        secret: req.headers['x-webhook-secret'],
        body,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'received_by_n8n' }));
    });
  });
  await new Promise((r) => n8nServer.listen(0, '127.0.0.1', r));
  const n8nPort = n8nServer.address().port;
  const n8nUrl = `http://127.0.0.1:${n8nPort}/webhook/shopee-sg`;

  // 2. Start Central Server with isolated temp SQLite DB
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-intel-test-'));
  const app = await startServer({ port: 0, dataDir: tmpDir });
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

  try {
    // 3. Verify Health & Market Lock = Singapore (SGD)
    const health = await api('/api/health');
    assert.equal(health.market.region, 'sg');
    assert.equal(health.market.domain, 'shopee.sg');
    assert.equal(health.market.currency, 'SGD');
    console.log('✓ Market lock verified: shopee.sg (SGD)');

    // 4. Create Auto-Webhook Rule & test ping
    const testPing = await api('/api/webhooks/test', 'POST', {
      webhook_url: n8nUrl,
      secret_header: 'sg_secret_123',
    });
    assert.equal(testPing.ok, true);
    assert.equal(receivedWebhooks.length, 1);
    assert.equal(receivedWebhooks[0].secret, 'sg_secret_123');
    receivedWebhooks.length = 0;

    await api('/api/webhooks/rules', 'POST', {
      name: 'SG_Winning_To_n8n',
      webhook_url: n8nUrl,
      secret_header: 'sg_secret_123',
      min_commission_money: 2.0,
      min_commission_rate: 8,
      min_sold_30d: 100,
      min_velocity_daily: 15,
      min_opportunity_score: 60,
      max_saturation_score: 65,
      min_rating_star: 4.6,
      dedup_hours: 168,
      apply_existing: false,
    });
    console.log('✓ n8n Auto-Webhook Rule created & test ping verified');

    // 5. Register 3 GPM Singapore Worker Profiles
    await api('/api/workers/heartbeat', 'POST', {
      id: 'GPM-SG-01',
      name: 'GPM-SG-01',
      has_storefront: true,
      has_affiliate: false,
    });
    await api('/api/workers/heartbeat', 'POST', {
      id: 'GPM-SG-02',
      name: 'GPM-SG-02',
      has_storefront: true,
      has_affiliate: false,
    });
    await api('/api/workers/heartbeat', 'POST', {
      id: 'GPM-SG-AFF-01',
      name: 'GPM-SG-AFF-01',
      has_storefront: false,
      has_affiliate: true,
    });

    // 6. Create 7-page SG Keyword Campaign -> should shard into 3 micro-jobs (1-3, 4-6, 7-7)
    const campRes = await api('/api/campaigns', 'POST', {
      name: 'SG Home Storage Q4',
      mode: 'keyword',
      targets: 'foldable storage box|1-7',
      auto_commission: true,
    });
    assert.equal(campRes.jobsSpawned, 3);
    console.log('✓ Campaign sharded into 3 micro-jobs across GPM SG profiles');

    // 7. Test Circuit Breaker Failover when GPM-SG-01 hits CAPTCHA
    const lease1 = await api('/api/workers/lease', 'POST', { worker_id: 'GPM-SG-01' });
    assert.ok(lease1.job);
    const firstJobId = lease1.job.id;

    await api(`/api/jobs/${firstJobId}/fail`, 'POST', {
      worker_id: 'GPM-SG-01',
      reason: 'captcha',
      message: 'CAPTCHA triggered on shopee.sg',
    });

    // GPM-SG-01 is now isolated in paused_captcha and cannot lease jobs
    const blockedLease = await api('/api/workers/lease', 'POST', { worker_id: 'GPM-SG-01' });
    assert.equal(blockedLease.job, null);

    // GPM-SG-02 immediately takes over the exact failed job!
    const failoverLease = await api('/api/workers/lease', 'POST', { worker_id: 'GPM-SG-02' });
    assert.ok(failoverLease.job);
    assert.equal(failoverLease.job.id, firstJobId);
    console.log('✓ Circuit Breaker verified: CAPTCHA isolated GPM-SG-01 and failed over job to GPM-SG-02');

    // 8. Simulate T-24h baseline snapshot for 18 Singapore products so Time-Series Velocity is tested
    const t24hAgo = Date.now() - 24 * 3600 * 1000;
    const baseItems = [];
    for (let i = 1; i <= 16; i++) {
      baseItems.push({
        item_id: `10000${i}`,
        shop_id: '88801',
        shop_name: 'SG Store ' + i,
        category_id: 100636,
        name: `Storage Box Model ${i}`,
        price: 15 + i,
        sold_30d: 40 + i * 10,
        historical_sold: 1000 + i * 300, // older items
        rating_star: 4.7,
        rating_count: 400 + i * 120,
      });
    }
    // Our breakout rising star product on shopee.sg (low saturation, fast growth)
    baseItems.push({
      item_id: '900001',
      shop_id: '99901',
      shop_name: 'SG SmartHome Official',
      category_id: 100636,
      name: 'Magnetic Stackable Shoe Organizer Box SG',
      price: 28.5,
      sold_30d: 320,
      historical_sold: 360,
      rating_star: 4.95,
      rating_count: [68, 0, 0, 1, 5, 62], // Shopee 6-element rating_count array format
    });
    // Saturated giant competitor product (very high historical sales & 4500 reviews, low recent momentum)
    baseItems.push({
      item_id: '900002',
      shop_id: '99902',
      shop_name: 'Old Mega Store SG',
      category_id: 100636,
      name: 'Classic Plastic Container Box',
      price: 12.0,
      sold_30d: 90,
      historical_sold: 18000,
      rating_star: 4.6,
      rating_count: 6800,
    });

    await ingestProductsBatch(app.db, {
      region: 'sg',
      capturedAt: t24hAgo,
      forceSnapshot: true,
      items: baseItems,
    });

    // Now GPM-SG-02 completes the current scan (+24h later): rising star jumped +45 sales in 24h!
    const currentItems = baseItems.map((it) => {
      if (it.item_id === '900001') {
        return { ...it, sold_30d: 365, historical_sold: 405, rating_count: 74 };
      }
      return { ...it, sold_30d: it.sold_30d + 2, historical_sold: it.historical_sold + 2 };
    });

    const completeSearch = await api(`/api/jobs/${firstJobId}/complete`, 'POST', {
      worker_id: 'GPM-SG-02',
      items: currentItems,
      requests_used: 3,
    });
    assert.equal(completeSearch.processed, 18);
    assert.ok(completeSearch.commissionJobsSpawned >= 1);
    console.log('✓ Storefront items ingested with 24h Time-Series snapshots & auto-queued Commission jobs');

    // 9. Affiliate Worker (GPM-SG-AFF-01) leases Commission Lookup jobs & pushes Team Cache + Harvest
    let commLeasedCount = 0;
    while (true) {
      const l = await api('/api/workers/lease', 'POST', { worker_id: 'GPM-SG-AFF-01' });
      if (!l.job || l.job.job_type !== 'commission_lookup') break;
      commLeasedCount++;
      const entries = l.job.payload.items.map((it) => {
        if (it.item_id === '900001') return { item_id: '900001', status: 'ok', rate: 14.0, money: 3.99 };
        if (it.item_id === '900002') return { item_id: '900002', status: 'ok', rate: 4.0, money: 0.48 };
        return { item_id: it.item_id, status: 'zero', rate: 0, money: 0 };
      });
      // Add a bonus harvested SG offer
      entries.push({
        item_id: '955555',
        harvest: true,
        status: 'ok',
        rate: 15.0,
        money: 4.5,
        price: 30.0,
        name: 'Harvested Foldable Wardrobe SG',
        shop_id: '77701',
        category_id: 100636,
        sold_30d: 210,
        historical_sold: 240,
      });

      await api(`/api/jobs/${l.job.id}/complete`, 'POST', {
        worker_id: 'GPM-SG-AFF-01',
        entries,
        requests_used: 4,
      });
    }
    assert.ok(commLeasedCount >= 1);

    // Verify Shared Team Cache returns fresh commission immediately
    const cacheCheck = await api('/api/cache/commission-check', 'POST', {
      item_ids: ['900001', '955555', 'unknown_id'],
    });
    assert.equal(cacheCheck.cached['900001'].rate, 14);
    assert.equal(cacheCheck.cached['955555'].rate, 15);
    assert.equal(cacheCheck.cached['unknown_id'], undefined);
    console.log('✓ Shared Team SG Commission Cache & Affiliate Harvest verified');

    // 10. Verify Velocity, Saturation & Opportunity scores
    const prods = await api('/api/products?sort=opportunity&limit=20');
    const star = prods.rows.find((r) => r.item_id === '900001');
    const saturated = prods.rows.find((r) => r.item_id === '900002');
    assert.ok(star && saturated);
    assert.ok(star.velocity_daily >= 44 && star.velocity_daily <= 46, `Expected velocity ~45/day, got ${star.velocity_daily}`);
    assert.ok(star.opportunity_score > saturated.opportunity_score, 'Rising star must outscore saturated old item');
    assert.ok(star.saturation_score < saturated.saturation_score, 'Rising star must have lower saturation than 6800-review item');
    console.log(
      `✓ Scoring verified: Rising Star (Vel=${star.velocity_daily}/d, Opp=${star.opportunity_score}, Sat=${star.saturation_score}) vs Saturated (Opp=${saturated.opportunity_score}, Sat=${saturated.saturation_score})`
    );

    // 11. Flush & verify Auto-Webhook delivery to n8n + Idempotency (no duplicate send!)
    await api('/api/webhooks/flush', 'POST');
    const starWebhook = receivedWebhooks.find((w) => w.body?.product?.item_id === '900001');
    assert.ok(starWebhook, 'Qualified SG product 900001 should be POSTed automatically to n8n webhook');
    assert.equal(starWebhook.body.market.currency, 'SGD');
    assert.equal(starWebhook.body.product.commission_money, 3.99);
    const countBefore = receivedWebhooks.length;

    // Re-trigger rule with apply_existing: true -> dedup_hours must prevent duplicate webhook!
    const rules = await api('/api/webhooks/rules');
    await api('/api/webhooks/rules', 'POST', {
      ...rules.rules[0],
      apply_existing: true,
    });
    await api('/api/webhooks/flush', 'POST');
    assert.equal(receivedWebhooks.length, countBefore, 'Idempotency check failed: duplicate webhook sent');
    console.log('✓ Auto-Webhook JSON delivery & 168h deduplication verified');

    // 12. Verify Dashboard HTML & CSV Export
    const htmlRes = await fetch(baseUrl + '/');
    assert.equal(htmlRes.status, 200);
    const csvRes = await fetch(baseUrl + '/api/products/export.csv');
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert.ok(csvText.includes('Price (SGD)') && csvText.includes('900001'));
    console.log('✓ Web Dashboard & CSV backup export verified');

    console.log('\n🎉 ALL E2E TESTS PASSED SUCCESSFULLY!');
  } finally {
    await app.close();
    await new Promise((r) => n8nServer.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('❌ E2E Test Failed:', err);
  process.exit(1);
});
