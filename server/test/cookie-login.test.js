import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseUniversalCookies } from '../src/cookie-utils.js';
import { startServer } from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_DIR = path.resolve(__dirname, '../../extension');

async function runCookieTests() {
  console.log('=== Starting Muse Cookie Login & Auto-Prompt E2E Test ===');

  // 1. Unit test all 4 cookie formats
  const editorJson = JSON.stringify([
    { name: 'c_user', value: '1000998877', domain: '.meta.ai', path: '/', secure: true, sameSite: 'no_restriction' },
    { name: 'xs', value: 'secret_xs_token', domain: '.meta.ai', path: '/', httpOnly: true, sameSite: 'unspecified' },
    { name: '__Host-sess', value: 'host_locked_val', domain: 'www.meta.ai', path: '/chat', secure: false },
  ]);
  const p1 = parseUniversalCookies(editorJson);
  assert.equal(p1.targetUrl, 'https://www.meta.ai');
  assert.equal(p1.cookies.length, 3);
  const hostCk = p1.cookies.find((c) => c.name === '__Host-sess');
  assert.equal(hostCk.domain, undefined, '__Host- cookie must omit domain for CDP');
  assert.equal(hostCk.secure, true);
  assert.equal(hostCk.path, '/');

  const j2teamJson = JSON.stringify({
    url: 'https://muse.meta.com/',
    cookies: [{ name: 'datr', value: 'j2team_datr', domain: '.meta.com' }],
  });
  const p2 = parseUniversalCookies(j2teamJson);
  assert.equal(p2.targetUrl, 'https://muse.meta.com/');

  const netscapeTxt = `.meta.ai\tTRUE\t/\tTRUE\t1893456000\tc_user\t998877\n#HttpOnly_.meta.ai\tTRUE\t/\tTRUE\t1893456000\txs\ttoken123`;
  const p3 = parseUniversalCookies(netscapeTxt);
  assert.equal(p3.cookies.length, 2);
  assert.equal(p3.cookies[1].httpOnly, true);

  const rawHeader = 'Cookie: c_user=554433; xs=raw_token_abc; datr=xyz987';
  const p4 = parseUniversalCookies(rawHeader, 'https://www.meta.ai');
  assert.equal(p4.cookies.length, 3);
  console.log('✓ Universal Cookie Parser verified (Cookie-Editor, J2Team, Netscape, Raw Header, __Host- RFC)');

  // 2. Mock Muse Web UI Server (verifies injected cookies + receives auto-typed chat prompt!)
  let lastSeenCookieHeader = '';
  let submittedChatPrompts = [];

  const mockMuseWeb = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/submit-chat') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        submittedChatPrompts.push(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200);
        res.end('ok');
      });
      return;
    }
    lastSeenCookieHeader = req.headers['cookie'] || '';
    const isLogged = lastSeenCookieHeader.includes('muse_session=valid_cookie_token_777');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html>
<html>
<head><title>${isLogged ? 'Muse AI — Logged In Workspace' : 'Login Required'}</title></head>
<body>
  ${
    isLogged
      ? `<textarea id="chatbox" style="width:400px;height:80px;" placeholder="Ask Muse..."></textarea>
         <button aria-label="Send message" onclick="fetch('/submit-chat',{method:'POST',body:document.getElementById('chatbox').value})">Send</button>`
      : `<h1>Please Log In</h1>`
  }
</body></html>`);
  });
  await new Promise((r) => mockMuseWeb.listen(0, '127.0.0.1', r));
  const musePort = mockMuseWeb.address().port;
  const mockMuseUrl = `http://127.0.0.1:${musePort}/`;

  // 3. Start Local Server & test /api/muse/accounts/login + /send-prompt on REAL Chrome 158
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-cookie-e2e-'));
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

  try {
    const loginRes = await api('/api/muse/accounts/login', 'POST', {
      id: 'MUSE-MAIN',
      name: 'Muse Nick Chính',
      muse_url: mockMuseUrl,
      cookie_raw: 'muse_session=valid_cookie_token_777; muse_user=viet_team',
      headless: true,
    });
    assert.equal(loginRes.ok, true);
    assert.equal(loginRes.injected.applied, 2);
    assert.equal(loginRes.injected.finalTitle, 'Muse AI — Logged In Workspace');
    assert.ok(lastSeenCookieHeader.includes('muse_session=valid_cookie_token_777'));
    console.log('✓ Real Chrome 158 CDP Cookie Login verified (authenticated session active!)');

    // Create a Shopee SG hunting task and auto-dispatch straight into the logged-in Muse chat box!
    const taskRes = await api('/api/muse/tasks', 'POST', {
      title: 'Săn 50 link Bình giữ nhiệt Singapore',
      niche_brief: 'Tìm bình giữ nhiệt inox 304 bán chạy tại Singapore',
      target_link_count: 50,
    });

    const sendRes = await api('/api/muse/accounts/MUSE-MAIN/send-prompt', 'POST', {
      task_id: taskRes.task.id,
    });
    assert.equal(sendRes.ok, true);

    // Give mock fetch 400ms to hit /submit-chat
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(submittedChatPrompts.length, 1);
    assert.ok(submittedChatPrompts[0].includes('Săn 50 link Bình giữ nhiệt Singapore'));
    console.log('✓ Auto-Prompt Dispatcher typed & submitted task directly into logged-in Muse chat box!');

    console.log('\n🎉 ALL COOKIE LOGIN & AUTO-CHAT DISPATCH TESTS PASSED!');
  } finally {
    await app.close();
    await new Promise((r) => mockMuseWeb.close(r));
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

runCookieTests().catch((err) => {
  console.error('❌ Cookie Test Failed:', err);
  process.exit(1);
});
