import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { normalizeProxyString, parseCookieProxyPool } from '../src/proxy-cookie-pool.js';
import { buildOpenApiAuthHeader, normalizeOpenApiNode } from '../src/shopee-openapi.js';
import { parseShopeeProductLink } from '../src/commission-engine.js';
import { startServer } from '../src/index.js';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runTests() {
  console.log('=== [1/4] Testing Proxy & Cookie Pool Parser ===');
  assert.equal(normalizeProxyString('103.12.34.56:8080'), 'http://103.12.34.56:8080');
  assert.equal(
    normalizeProxyString('103.12.34.56:8080:myuser:mypass'),
    'http://myuser:mypass@103.12.34.56:8080'
  );
  assert.equal(
    normalizeProxyString('http://103.12.34.56:3128:u1:p:with:colon'),
    'http://u1:p%3Awith%3Acolon@103.12.34.56:3128'
  );

  const poolText = [
    '# Comment line ignored',
    'SPC_EC=abc123; csrftoken=tok999 | 103.1.2.3:8080:user1:pass1',
    '[{"name":"SPC_EC","value":"jsonCookieVal"},{"name":"csrftoken","value":"tokJson"}] | 103.5.6.7:9000',
    'SPC_EC=abc123; csrftoken=tok999 | 103.1.2.3:8080:user1:pass1', // duplicate cookie deduped
  ].join('\n');

  const parsedPool = parseCookieProxyPool(poolText);
  assert.equal(parsedPool.length, 2, 'Should parse 2 unique cookie entries');
  assert.equal(parsedPool[0].csrftoken, 'tok999');
  assert.equal(parsedPool[0].proxy, 'http://user1:pass1@103.1.2.3:8080');
  assert.ok(parsedPool[1].cookie.includes('SPC_EC=jsonCookieVal'));
  assert.equal(parsedPool[1].csrftoken, 'tokJson');
  assert.equal(parsedPool[1].proxy, 'http://103.5.6.7:9000');

  console.log('=== [2/4] Testing Shopee SG Product Link & Slug Title Parser ===');
  const slugParsed = parseShopeeProductLink(
    'https://shopee.sg/Foldable-Storage-Box-Multi-Layer-i.91827364.24819203912?sp_atk=xyz'
  );
  assert.equal(slugParsed.shop_id, '91827364');
  assert.equal(slugParsed.item_id, '24819203912');
  assert.equal(slugParsed.slug_name, 'Foldable Storage Box Multi Layer');
  assert.equal(slugParsed.canonical_url, 'https://shopee.sg/product/91827364/24819203912');

  const bareParsed = parseShopeeProductLink('https://shopee.sg/product/112233/99887766');
  assert.equal(bareParsed.shop_id, '112233');
  assert.equal(bareParsed.item_id, '99887766');
  assert.equal(bareParsed.slug_name, '');

  const idOnlyParsed = parseShopeeProductLink('24819203912');
  assert.equal(idOnlyParsed.item_id, '24819203912');

  console.log('=== [3/4] Testing Shopee Open API SHA-256 Signature & Rate Normalization ===');
  const mockAppId = '1530099887';
  const mockSecret = 'SECRET_SG_KEY_2026';
  const samplePayload = '{"query":"{ productOfferV2(limit:1) { nodes { itemId } } }"}';
  const authHdr = buildOpenApiAuthHeader(mockAppId, mockSecret, samplePayload, 1765000000);
  const expectedSig = crypto
    .createHash('sha256')
    .update(`${mockAppId}1765000000${samplePayload}${mockSecret}`, 'utf8')
    .digest('hex');
  assert.equal(
    authHdr,
    `SHA256 Credential=${mockAppId}, Timestamp=1765000000, Signature=${expectedSig}`
  );

  const normNode = normalizeOpenApiNode({
    itemId: '24819203912',
    shopId: '91827364',
    shopName: 'SG Home Living Official',
    productName: 'Foldable Storage Box Multi Layer HDB Closet',
    priceMin: '25.00',
    sales: 340,
    ratingStar: '4.9',
    commissionRate: '0.14', // 14%
    sellerCommissionRate: '0.06', // 6% Xtra
    shopeeCommissionRate: '0.08', // 8% base
    commission: '3.50',
    productLink: 'https://shopee.sg/product/91827364/24819203912',
    offerLink: 'https://s.shopee.sg/defaultShort',
  });
  assert.equal(normNode.commission_rate, 14);
  assert.equal(normNode.seller_commission_rate, 6);
  assert.equal(normNode.shopee_commission_rate, 8);
  assert.equal(normNode.commission_money, 3.5);
  assert.equal(normNode.commission_status, 'ok');

  console.log('=== [4/4] Testing End-to-End Commission Workflow Server & 48h Cache ===');
  let graphqlCalls = 0;

  // Local Mock Shopee Affiliate Open API GraphQL Server
  const mockGraphqlServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      graphqlCalls++;
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const auth = String(req.headers['authorization'] || '');

      // Verify SHA-256 signature just like real open-api.affiliate.shopee.sg!
      const m = auth.match(/Credential=([^,]+),\s*Timestamp=(\d+),\s*Signature=([a-f0-9]+)/i);
      if (!m || m[1] !== mockAppId) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errors: [{ message: 'Invalid Credential' }] }));
        return;
      }
      const checkSig = crypto
        .createHash('sha256')
        .update(`${m[1]}${m[2]}${rawBody}${mockSecret}`, 'utf8')
        .digest('hex');
      if (checkSig !== m[3]) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errors: [{ message: 'Signature mismatch' }] }));
        return;
      }

      const parsed = JSON.parse(rawBody);
      const q = parsed.query || '';

      if (q.includes('generateShortLink')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: {
              generateShortLink: {
                shortLink: 'https://s.shopee.sg/customSubIdLink88',
              },
            },
          })
        );
        return;
      }

      // productOfferV2 mock responses
      let nodes = [];
      if (q.includes('itemId: 24819203912')) {
        nodes = [
          {
            itemId: '24819203912',
            shopId: '91827364',
            shopName: 'SG Home Living Official',
            productName: 'Foldable Storage Box Multi Layer',
            priceMin: '25.00',
            sales: 340,
            ratingStar: '4.9',
            imageUrl: 'https://down-sg.img.susercontent.com/file/sg-box',
            productLink: 'https://shopee.sg/product/91827364/24819203912',
            offerLink: 'https://s.shopee.sg/baseOffer1',
            commissionRate: '0.14',
            sellerCommissionRate: '0.05',
            shopeeCommissionRate: '0.09',
            commission: '3.50',
          },
        ];
      } else if (q.includes('itemId: 99000000000')) {
        // 0% commission item -> Open API returns empty offer nodes
        nodes = [];
      } else {
        // Keyword discovery or credential check
        nodes = [
          {
            itemId: '777111222',
            shopId: '555666',
            shopName: 'SG Kitchen Pro',
            productName: 'Under Sink Expandable Rack SG',
            priceMin: '32.00',
            sales: 520,
            ratingStar: '4.85',
            imageUrl: 'https://down-sg.img.susercontent.com/file/sg-rack',
            productLink: 'https://shopee.sg/product/555666/777111222',
            offerLink: 'https://s.shopee.sg/rackOffer',
            commissionRate: '0.18',
            sellerCommissionRate: '0.10',
            shopeeCommissionRate: '0.08',
            commission: '5.76',
          },
        ];
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: {
            productOfferV2: {
              nodes,
              pageInfo: { page: 1, limit: 50, hasNextPage: false },
            },
          },
        })
      );
    });
  });

  await new Promise((r) => mockGraphqlServer.listen(0, '127.0.0.1', r));
  const mockGqlPort = mockGraphqlServer.address().port;
  const mockEndpoint = `http://127.0.0.1:${mockGqlPort}/graphql`;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-comm-test-'));
  const app = await startServer({ port: 0, dataDir: tmpDir, skipChromeAutoStart: true });
  const baseUrl = `http://127.0.0.1:${app.port}`;

  try {
    // 1. Save & Verify Open API Credentials
    const saveRes = await fetch(`${baseUrl}/api/commission/resources`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        verifyNow: true,
        openApi: {
          appId: mockAppId,
          secret: mockSecret,
          endpoint: mockEndpoint,
        },
      }),
    }).then((r) => r.json());

    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.openApi.verified, true);
    assert.equal(saveRes.openApi.hasSecret, true);
    assert.ok(saveRes.openApi.secretMasked.includes('••••'), 'Secret must be masked in GET/POST response');

    // 2. Run Mode A: check_links (1 item with 14% HH + custom Sub_ID, 1 item with 0% HH red-row)
    const callsBeforeCheck = graphqlCalls;
    const startCheck = await fetch(`${baseUrl}/api/commission/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'check_links',
        engine: 'auto',
        links_text: [
          'https://shopee.sg/Foldable-Storage-Box-Multi-Layer-i.91827364.24819203912',
          'https://shopee.sg/No-Commission-Plain-Item-i.121212.99000000000',
        ].join('\n'),
        sub_id: 'sg_koc_01',
        generate_short_links: true,
      }),
    }).then((r) => r.json());
    assert.equal(startCheck.ok, true);

    // Poll until completed
    let st = null;
    for (let i = 0; i < 40; i++) {
      await sleep(120);
      st = await fetch(`${baseUrl}/api/commission/state`).then((r) => r.json());
      if (st.status !== 'running') break;
    }
    assert.equal(st.status, 'completed');
    assert.equal(st.engineUsed, 'openapi');
    assert.equal(st.countOk, 1);
    assert.equal(st.countZero, 1);
    assert.equal(st.cacheHits, 0);
    // 2 productOfferV2 calls + 1 generateShortLink call = 3 GraphQL calls
    assert.equal(graphqlCalls - callsBeforeCheck, 3);

    // Verify DB products via /api/products?ids_only=...
    const prods = await fetch(
      `${baseUrl}/api/products?ids_only=${encodeURIComponent(st.itemIds.join(','))}`
    ).then((r) => r.json());
    assert.equal(prods.total, 2);

    const okItem = prods.rows.find((x) => x.item_id === '24819203912');
    const zeroItem = prods.rows.find((x) => x.item_id === '99000000000');
    assert.ok(okItem);
    assert.equal(okItem.commission_status, 'ok');
    assert.equal(Number(okItem.commission_rate), 14);
    assert.equal(Number(okItem.seller_commission_rate), 5);
    assert.equal(Number(okItem.commission_money), 3.5);
    assert.equal(okItem.offer_link, 'https://s.shopee.sg/customSubIdLink88');

    assert.ok(zeroItem);
    assert.equal(zeroItem.commission_status, 'zero');
    assert.equal(Number(zeroItem.commission_rate), 0);
    assert.equal(zeroItem.name, 'No Commission Plain Item', '0% item retains parsed URL slug name');

    // 3. Re-run check_links on same 2 links -> MUST hit 48h SQLite Cache with ZERO new GraphQL calls!
    const callsBeforeCachedRun = graphqlCalls;
    await fetch(`${baseUrl}/api/commission/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'check_links',
        engine: 'auto',
        links_text: [
          'https://shopee.sg/Foldable-Storage-Box-Multi-Layer-i.91827364.24819203912',
          'https://shopee.sg/No-Commission-Plain-Item-i.121212.99000000000',
        ].join('\n'),
      }),
    });
    for (let i = 0; i < 25; i++) {
      await sleep(80);
      st = await fetch(`${baseUrl}/api/commission/state`).then((r) => r.json());
      if (st.status !== 'running') break;
    }
    assert.equal(st.status, 'completed');
    assert.equal(st.cacheHits, 2, 'Both links should hit 48h SQLite cache');
    assert.equal(graphqlCalls, callsBeforeCachedRun, '0 external API calls when cached');

    // 4. Run Mode B: discover_offers by keyword + only_xtra filter
    await fetch(`${baseUrl}/api/commission/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'discover_offers',
        engine: 'openapi',
        keywords_text: 'under sink rack',
        sort_by: 'commission',
        limit_per_keyword: 50,
        only_xtra: true,
      }),
    });
    for (let i = 0; i < 30; i++) {
      await sleep(100);
      st = await fetch(`${baseUrl}/api/commission/state`).then((r) => r.json());
      if (st.status !== 'running') break;
    }
    assert.equal(st.status, 'completed');
    assert.equal(st.countOk, 1);

    const xtraProds = await fetch(`${baseUrl}/api/products?only_xtra=1`).then((r) => r.json());
    assert.equal(xtraProds.total, 2, 'Should find both Xtra products (5% and 10%)');

    // 5. Test Viet69 Partner API (`v69_ptn_...`) Search + Commission Check E2E
    const mockPtnKey = 'v69_ptn_mock_unit_test_key_123456';
    const mockPartnerServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.headers['x-api-key'] !== mockPtnKey) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Invalid X-API-Key' }));
          return;
        }
        if (req.url === '/api/partner/me') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              success: true,
              quota: { partner_name: 'Tang 4 Test', daily_limit: 0, today_used: 5, max_products_per_keyword: 5000, allow_commission: true, expires_at: '2027-01-01' },
              stats: { total_requests: 5, total_products_crawled: 500 },
            })
          );
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (req.url === '/api/partner/search-products') {
          assert.equal(body.country, 'sg');
          assert.ok(Array.isArray(body.cookies) && body.cookies.length > 0);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              success: true,
              products: [
                {
                  item_id: '888000111',
                  shop_id: '333444',
                  shop_name: 'SG Smart Home',
                  name: 'Magnetic Spice Organizer HDB',
                  price: 18.5,
                  sold: 210,
                  rating_star: 4.9,
                  product_link: 'https://shopee.sg/product/333444/888000111',
                  affiliate: {
                    commission_rate: 16,
                    seller_commission_rate: 8,
                    shopee_commission_rate: 8,
                  },
                },
                {
                  item_id: '888000222',
                  shop_id: '333444',
                  name: 'No Comm Kitchen Hook',
                  price: 5.0,
                  sold: 90,
                  product_link: 'https://shopee.sg/product/333444/888000222',
                  affiliate: {
                    commission_rate: 0,
                    seller_commission_rate: 0,
                    shopee_commission_rate: 0,
                  },
                },
              ],
            })
          );
          return;
        }
        if (req.url === '/api/partner/check-commission') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              success: true,
              results: {
                '999888777': {
                  has_commission: true,
                  commission_rate: 12.5,
                  seller_commission_rate: 4.5,
                  shopee_commission_rate: 8.0,
                  price: 40,
                  name: 'Checked Via Partner API Item',
                },
              },
            })
          );
          return;
        }
      });
    });
    await new Promise((r) => mockPartnerServer.listen(0, '127.0.0.1', r));
    const ptnBaseUrl = `http://127.0.0.1:${mockPartnerServer.address().port}`;

    try {
      const ptnSave = await fetch(`${baseUrl}/api/commission/resources`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          verifyPartnerNow: true,
          partnerApi: { apiKey: mockPtnKey, baseUrl: ptnBaseUrl },
          pools: { storefrontPoolText: 'SPC_F=sgcookie1; csrftoken=abc | 103.1.2.3:8080:u:p' },
        }),
      }).then((r) => r.json());
      assert.equal(ptnSave.partnerApi.verified, true);
      assert.equal(ptnSave.partnerApi.partnerName, 'Tang 4 Test');

      // Test Partner API search-products
      await fetch(`${baseUrl}/api/commission/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'discover_offers',
          engine: 'partner_api',
          keywords_text: 'magnetic spice organizer',
          limit_per_keyword: 150,
          sort_by: 'relevancy',
        }),
      });
      for (let i = 0; i < 30; i++) {
        await sleep(80);
        st = await fetch(`${baseUrl}/api/commission/state`).then((r) => r.json());
        if (st.status !== 'running') break;
      }
      assert.equal(st.status, 'completed');
      assert.equal(st.engineUsed, 'partner_api');
      assert.equal(st.countOk, 1);
      assert.equal(st.countZero, 1);

      // Test Partner API check-commission
      await fetch(`${baseUrl}/api/commission/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'check_links',
          engine: 'partner_api',
          links_text: 'https://shopee.sg/Checked-Item-i.111222.999888777',
        }),
      });
      for (let i = 0; i < 30; i++) {
        await sleep(80);
        st = await fetch(`${baseUrl}/api/commission/state`).then((r) => r.json());
        if (st.status !== 'running') break;
      }
      assert.equal(st.status, 'completed');
      assert.equal(st.countOk, 1);
    } finally {
      await new Promise((r) => mockPartnerServer.close(r));
    }

    console.log('✅ ALL COMMISSION WORKFLOW #1 + PARTNER API TESTS PASSED!');
  } finally {
    await app.close();
    await new Promise((r) => mockGraphqlServer.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
