import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const VERSION_FILE = path.join(ROOT, 'version.json');
const UPDATER_CFG_FILE = path.join(ROOT, 'updater-config.json');
// Stored STRICTLY inside gitignored `data/` — NEVER uploaded to GitHub or included in Portable ZIP!
const PUBLISHER_CRED_FILE = path.join(ROOT, 'data', 'github_publisher.json');

const IGNORE_DIRS = new Set(['data', 'runtime', 'dist', '.git', 'node_modules', '.vscode']);
const IGNORE_FILES = new Set(['team-preset.json', 'github_publisher.json']);
const IGNORE_EXTS = new Set(['.db', '.db-shm', '.db-wal', '.sqlite', '.sqlite3', '.log', '.xlsx', '.csv', '.zip', '.old', '.exe']);

function parseArgs(argv) {
  const out = { token: '', repo: '', branch: 'main', noBump: false, privateRepo: false, notesParts: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--token' && argv[i + 1]) { out.token = argv[++i].trim(); continue; }
    if (a === '--repo' && argv[i + 1]) { out.repo = argv[++i].trim(); continue; }
    if (a === '--branch' && argv[i + 1]) { out.branch = argv[++i].trim(); continue; }
    if (a === '--no-bump') { out.noBump = true; continue; }
    if (a === '--private') { out.privateRepo = true; continue; }
    if (a === '--init') { continue; }
    out.notesParts.push(a);
  }
  return out;
}

function readJsonSafe(p, fallback = {}) {
  try {
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (_) {}
  return { ...fallback };
}

async function ghApi(token, method, endpoint, body = null) {
  const url = endpoint.startsWith('http') ? endpoint : `https://api.github.com${endpoint}`;
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'User-Agent': 'ShopeeSGHunter-Publisher/2.1',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (body !== null) headers['Content-Type'] = 'application/json';
  const resp = await fetch(url, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const text = await resp.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (_) {}
  return { ok: resp.ok, status: resp.status, data: json, raw: text };
}

function collectCleanFiles(dir = ROOT, relBase = '') {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (IGNORE_DIRS.has(entry.name)) continue;
      files.push(...collectCleanFiles(full, rel));
    } else {
      const ext = path.extname(entry.name).toLowerCase();
      if (IGNORE_FILES.has(entry.name.toLowerCase()) || IGNORE_EXTS.has(ext) || entry.name.startsWith('.env')) continue;
      files.push({ rel, full });
    }
  }
  return files;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const savedCred = readJsonSafe(PUBLISHER_CRED_FILE, {});
  const updaterCfg = readJsonSafe(UPDATER_CFG_FILE, { repo: '', branch: 'main', autoUpdateOnLaunch: true });

  const token = args.token || process.env.GITHUB_TOKEN || savedCred.token || '';
  if (!token) {
    console.error('❌ Chưa có GitHub Token.');
    console.error('   Chạy lần đầu: node scripts/publish-release.mjs --token <GITHUB_PAT> --repo shopee-sg-hunter');
    process.exit(1);
  }

  // 1. Verify token & detect GitHub username
  const me = await ghApi(token, 'GET', '/user');
  if (!me.ok || !me.data?.login) {
    console.error(`❌ GitHub Token không hợp lệ (HTTP ${me.status}): ${me.data?.message || me.raw}`);
    process.exit(1);
  }
  const username = me.data.login;
  console.log(`✓ Đã đăng nhập GitHub: @${username}`);

  // Resolve owner/repo
  let targetRepo = args.repo || updaterCfg.repo || savedCred.repo || 'shopee-sg-hunter';
  targetRepo = targetRepo
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  if (!targetRepo.includes('/')) {
    targetRepo = `${username}/${targetRepo}`;
  }
  const [owner, repoName] = targetRepo.split('/');
  const branch = args.branch || updaterCfg.branch || 'main';

  // 2. Ensure repo exists (create Public repo automatically if missing)
  let repoCheck = await ghApi(token, 'GET', `/repos/${owner}/${repoName}`);
  if (repoCheck.status === 404) {
    console.log(`📦 Đang tạo Repo mới: https://github.com/${owner}/${repoName} (${args.privateRepo ? 'Private' : 'Public'})...`);
    const created = await ghApi(token, 'POST', '/user/repos', {
      name: repoName,
      description: 'Shopee SG Hunter — AI Agent 5 Bước & Auto-Update Desktop App (Shopee Singapore)',
      private: Boolean(args.privateRepo),
      auto_init: true,
    });
    if (!created.ok) {
      console.error(`❌ Không tạo được Repo (HTTP ${created.status}): ${created.data?.message || created.raw}`);
      process.exit(1);
    }
    // Wait briefly for GitHub to finish initializing default branch
    await new Promise((r) => setTimeout(r, 1500));
    repoCheck = created;
  } else if (!repoCheck.ok) {
    console.error(`❌ Lỗi kiểm tra Repo (HTTP ${repoCheck.status}): ${repoCheck.data?.message || repoCheck.raw}`);
    process.exit(1);
  }

  const defaultBranch = repoCheck.data?.default_branch || branch || 'main';

  // 3. Persist publisher credentials locally (in gitignored data/) and update updater-config.json
  fs.mkdirSync(path.dirname(PUBLISHER_CRED_FILE), { recursive: true });
  fs.writeFileSync(
    PUBLISHER_CRED_FILE,
    JSON.stringify({ token, repo: `${owner}/${repoName}`, branch: defaultBranch, username, savedAt: Date.now() }, null, 2) + '\n',
    'utf8'
  );
  fs.writeFileSync(
    UPDATER_CFG_FILE,
    JSON.stringify({ repo: `${owner}/${repoName}`, branch: defaultBranch, autoUpdateOnLaunch: true }, null, 2) + '\n',
    'utf8'
  );

  // 4. Bump version.json (unless --no-bump)
  const curVer = readJsonSafe(VERSION_FILE, { name: 'Shopee SG Hunter', version: '2.1.0', build: 1, notes: '' });
  let nextVer = { ...curVer };
  const notesInput = args.notesParts.join(' ').trim();
  if (!args.noBump) {
    const parts = String(curVer.version || '2.1.0').split('.').map((n) => parseInt(n, 10) || 0);
    while (parts.length < 3) parts.push(0);
    parts[2] += 1;
    nextVer = {
      ...curVer,
      version: parts.join('.'),
      build: Number(curVer.build || 1) + 1,
      releasedAt: new Date().toISOString(),
      notes: notesInput || `Cập nhật bản v${parts.join('.')}`,
    };
    fs.writeFileSync(VERSION_FILE, JSON.stringify(nextVer, null, 2) + '\n', 'utf8');
    console.log(`✓ Tăng phiên bản: v${curVer.version} (build ${curVer.build}) → v${nextVer.version} (build ${nextVer.build})`);
  } else {
    if (notesInput) nextVer.notes = notesInput;
    nextVer.releasedAt = new Date().toISOString();
    fs.writeFileSync(VERSION_FILE, JSON.stringify(nextVer, null, 2) + '\n', 'utf8');
    console.log(`✓ Giữ nguyên phiên bản: v${nextVer.version} (build ${nextVer.build})`);
  }

  // 5. Ensure target branch has an initial commit ref
  let refRes = await ghApi(token, 'GET', `/repos/${owner}/${repoName}/git/ref/heads/${defaultBranch}`);
  if (refRes.status === 409 || refRes.status === 404) {
    // Empty repo — seed README via Contents API to initialize default branch
    console.log('🌱 Kho trống — đang khởi tạo nhánh chính...');
    await ghApi(token, 'PUT', `/repos/${owner}/${repoName}/contents/README.md`, {
      message: 'Initial commit',
      content: Buffer.from(`# Shopee SG Hunter\n\nAI Agent 5 Bước & Auto-Update Desktop App.\n`).toString('base64'),
    });
    await new Promise((r) => setTimeout(r, 800));
    refRes = await ghApi(token, 'GET', `/repos/${owner}/${repoName}/git/ref/heads/${defaultBranch}`);
  }
  if (!refRes.ok || !refRes.data?.object?.sha) {
    console.error(`❌ Không lấy được nhánh ${defaultBranch} (HTTP ${refRes.status}): ${refRes.data?.message || refRes.raw}`);
    process.exit(1);
  }
  const parentCommitSha = refRes.data.object.sha;

  // 6. Upload all clean source files as blobs in parallel batches of 8
  const files = collectCleanFiles();
  console.log(`📤 Đang đẩy ${files.length} tệp mã nguồn sạch lên https://github.com/${owner}/${repoName} (${defaultBranch})...`);

  const treeEntries = [];
  const CONCURRENCY = 8;
  let cursor = 0;
  let done = 0;
  async function worker() {
    while (cursor < files.length) {
      const f = files[cursor++];
      const rawBuf = fs.readFileSync(f.full);
      const blob = await ghApi(token, 'POST', `/repos/${owner}/${repoName}/git/blobs`, {
        content: rawBuf.toString('base64'),
        encoding: 'base64',
      });
      if (!blob.ok || !blob.data?.sha) {
        throw new Error(`Upload tệp ${f.rel} thất bại (HTTP ${blob.status}): ${blob.data?.message || blob.raw}`);
      }
      treeEntries.push({
        path: f.rel,
        mode: '100644',
        type: 'blob',
        sha: blob.data.sha,
      });
      done++;
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, files.length) }, () => worker()));

  // 7. Create clean root tree (no base_tree so deleted old files are cleaned up too), commit, and move branch ref
  const treeRes = await ghApi(token, 'POST', `/repos/${owner}/${repoName}/git/trees`, {
    tree: treeEntries,
  });
  if (!treeRes.ok || !treeRes.data?.sha) {
    throw new Error(`Tạo Git Tree thất bại (HTTP ${treeRes.status}): ${treeRes.data?.message || treeRes.raw}`);
  }

  const commitRes = await ghApi(token, 'POST', `/repos/${owner}/${repoName}/git/commits`, {
    message: `Release v${nextVer.version} (build ${nextVer.build}): ${nextVer.notes}`,
    tree: treeRes.data.sha,
    parents: [parentCommitSha],
  });
  if (!commitRes.ok || !commitRes.data?.sha) {
    throw new Error(`Tạo Git Commit thất bại (HTTP ${commitRes.status}): ${commitRes.data?.message || commitRes.raw}`);
  }

  const updRef = await ghApi(token, 'PATCH', `/repos/${owner}/${repoName}/git/refs/heads/${defaultBranch}`, {
    sha: commitRes.data.sha,
    force: false,
  });
  if (!updRef.ok) {
    throw new Error(`Cập nhật nhánh ${defaultBranch} thất bại (HTTP ${updRef.status}): ${updRef.data?.message || updRef.raw}`);
  }

  console.log('');
  console.log(`🚀 PHÁT HÀNH THÀNH CÔNG v${nextVer.version} (build ${nextVer.build})!`);
  console.log(`   Repo GitHub : https://github.com/${owner}/${repoName}`);
  console.log(`   Commit SHA  : ${commitRes.data.sha.slice(0, 8)} (${done} tệp mã nguồn sạch — 0 tệp dữ liệu/cookie)`);
  console.log('   Tất cả người dùng chỉ cần tắt & mở lại ShopeeSGHunter.exe là tự động cập nhật ngay!');
}

main().catch((err) => {
  console.error('❌ Lỗi phát hành:', err?.message || err);
  process.exit(1);
});
