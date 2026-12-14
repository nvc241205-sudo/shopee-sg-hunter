import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const APP_ROOT_DIR = path.resolve(__dirname, '..', '..');
const VERSION_FILE = path.join(APP_ROOT_DIR, 'version.json');
const CONFIG_FILE = path.join(APP_ROOT_DIR, 'updater-config.json');

// Whitelist of code/app paths that can be updated from GitHub.
// CRITICAL: `data/`, `runtime/`, `dist/`, `.git/`, and user Excel/DB files are NEVER touched!
const SYNC_ITEMS = [
  'version.json',
  'updater-config.json',
  'Chay-Web-Local.bat',
  'start-server.bat',
  'HUONG-DAN-TEAM.md',
  'server/package.json',
  'server/src',
  'extension',
  'scripts',
  'app-launcher',
];

function readJsonSafe(filePath, fallback = {}) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch (_) {}
  return { ...fallback };
}

export function getLocalVersionInfo() {
  const v = readJsonSafe(VERSION_FILE, {
    name: 'Shopee SG Hunter',
    version: '2.1.0',
    build: 1,
    releasedAt: '',
    notes: '',
  });
  return {
    name: String(v.name || 'Shopee SG Hunter'),
    version: String(v.version || '2.1.0'),
    build: Number(v.build || 1),
    releasedAt: String(v.releasedAt || ''),
    notes: String(v.notes || ''),
  };
}

const DEFAULT_GITHUB_REPO = 'nvc241205-sudo/shopee-sg-hunter';

export function getUpdaterConfig() {
  const cfg = readJsonSafe(CONFIG_FILE, {
    repo: DEFAULT_GITHUB_REPO,
    branch: 'main',
    autoUpdateOnLaunch: true,
  });
  const envRepo = String(process.env.SHOPEE_HUNTER_GITHUB_REPO || '').trim();
  const rawRepo = String(envRepo || cfg.repo || DEFAULT_GITHUB_REPO).trim();
  const cleanRepo = rawRepo
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  return {
    repo: cleanRepo || DEFAULT_GITHUB_REPO,
    branch: String(cfg.branch || 'main').trim() || 'main',
    autoUpdateOnLaunch: cfg.autoUpdateOnLaunch !== false,
  };
}

export function saveUpdaterConfig(partial = {}) {
  const cur = getUpdaterConfig();
  const next = {
    repo: partial.repo !== undefined ? String(partial.repo).trim() : cur.repo,
    branch: partial.branch !== undefined ? String(partial.branch).trim() || 'main' : cur.branch,
    autoUpdateOnLaunch:
      partial.autoUpdateOnLaunch !== undefined ? Boolean(partial.autoUpdateOnLaunch) : cur.autoUpdateOnLaunch,
  };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2) + '\n', 'utf8');
  return next;
}

export function compareSemver(a, b) {
  const pa = String(a || '0.0.0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0.0.0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

export function isRemoteNewer(localInfo, remoteInfo) {
  if (!remoteInfo || !remoteInfo.version) return false;
  const cmp = compareSemver(remoteInfo.version, localInfo.version);
  if (cmp > 0) return true;
  if (cmp < 0) return false;
  return Number(remoteInfo.build || 0) > Number(localInfo.build || 0);
}

export async function checkForGitHubUpdate(timeoutMs = 7000) {
  const current = getLocalVersionInfo();
  const cfg = getUpdaterConfig();
  if (!cfg.repo || !cfg.repo.includes('/')) {
    return {
      ok: true,
      configured: false,
      repo: cfg.repo,
      branch: cfg.branch,
      current,
      latest: null,
      hasUpdate: false,
      message: 'Chưa cấu hình GitHub Repo trong updater-config.json.',
    };
  }

  // Primary: GitHub Contents API (0-second freshness, bypasses Fastly 5-minute CDN cache on raw.githubusercontent.com!)
  const apiUrl = `https://api.github.com/repos/${cfg.repo}/contents/version.json?ref=${encodeURIComponent(cfg.branch)}`;
  const rawUrl = `https://raw.githubusercontent.com/${cfg.repo}/${cfg.branch}/version.json?t=${Date.now()}`;
  const zipUrl = `https://codeload.github.com/${cfg.repo}/zip/refs/heads/${cfg.branch}`;
  try {
    let remote = null;
    let lastStatus = 0;

    try {
      const apiResp = await fetch(apiUrl, {
        headers: {
          Accept: 'application/vnd.github.raw+json',
          'Cache-Control': 'no-cache',
          'User-Agent': 'ShopeeSGHunter-AutoUpdater/2.2',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      lastStatus = apiResp.status;
      if (apiResp.ok) {
        remote = await apiResp.json();
      }
    } catch (_) {}

    // Fallback to raw.githubusercontent.com only if GitHub API was rate-limited or unreachable
    if (!remote) {
      const resp = await fetch(rawUrl, {
        headers: {
          Accept: 'application/json',
          'Cache-Control': 'no-cache',
          'User-Agent': 'ShopeeSGHunter-AutoUpdater/2.2',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      lastStatus = resp.status;
      if (!resp.ok) {
        return {
          ok: false,
          configured: true,
          repo: cfg.repo,
          branch: cfg.branch,
          current,
          latest: null,
          hasUpdate: false,
          error: `Không đọc được version.json trên GitHub (HTTP ${lastStatus}).`,
        };
      }
      remote = await resp.json();
    }
    const latest = {
      name: String(remote.name || current.name),
      version: String(remote.version || ''),
      build: Number(remote.build || 1),
      releasedAt: String(remote.releasedAt || ''),
      notes: String(remote.notes || ''),
    };
    const hasUpdate = isRemoteNewer(current, latest);
    return {
      ok: true,
      configured: true,
      repo: cfg.repo,
      branch: cfg.branch,
      current,
      latest,
      hasUpdate,
      downloadUrl: zipUrl,
      message: hasUpdate
        ? `Có bản mới v${latest.version} (build ${latest.build}) trên GitHub!`
        : `Đang dùng bản mới nhất v${current.version} (build ${current.build}).`,
    };
  } catch (err) {
    return {
      ok: false,
      configured: true,
      repo: cfg.repo,
      branch: cfg.branch,
      current,
      latest: null,
      hasUpdate: false,
      offline: true,
      error: `Không kết nối được GitHub: ${err?.message || err}`,
    };
  }
}

function copyRecursiveSafe(src, dest) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    let count = 0;
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      const s = path.join(src, entry.name);
      const d = path.join(dest, entry.name);
      count += copyRecursiveSafe(s, d);
    }
    return count;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  return 1;
}

export async function applyGitHubUpdate({ force = false, onProgress = null } = {}) {
  const emit = (msg) => {
    if (typeof onProgress === 'function') onProgress(msg);
  };

  emit('Đang kiểm tra phiên bản mới trên GitHub...');
  const check = await checkForGitHubUpdate(10000);
  if (!check.configured) {
    throw new Error(check.message || 'Chưa cấu hình GitHub Repo.');
  }
  if (!check.ok) {
    throw new Error(check.error || 'Không kiểm tra được bản cập nhật từ GitHub.');
  }
  if (!check.hasUpdate && !force) {
    return {
      ok: true,
      updated: false,
      previousVersion: check.current.version,
      newVersion: check.current.version,
      message: check.message,
    };
  }

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'shopee-sg-upd-'));
  const zipPath = path.join(tmpBase, 'release.zip');
  const extractDir = path.join(tmpBase, 'extracted');

  try {
    emit(`Đang tải bản v${check.latest?.version || check.branch} từ GitHub...`);
    const resp = await fetch(check.downloadUrl, {
      headers: {
        'Cache-Control': 'no-cache',
        'User-Agent': 'ShopeeSGHunter-AutoUpdater/2.1',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(60000),
    });
    if (!resp.ok) {
      throw new Error(`Tải gói cập nhật thất bại (HTTP ${resp.status}).`);
    }
    const arrayBuf = await resp.arrayBuffer();
    if (!arrayBuf || arrayBuf.byteLength < 1024) {
      throw new Error('Gói cập nhật tải về không hợp lệ (file quá nhỏ).');
    }
    fs.writeFileSync(zipPath, Buffer.from(arrayBuf));

    emit('Đang giải nén gói cập nhật...');
    fs.mkdirSync(extractDir, { recursive: true });
    if (process.platform === 'win32') {
      try {
        await execFileAsync('tar.exe', ['-xf', zipPath, '-C', extractDir], { timeout: 60000, windowsHide: true });
      } catch (_) {
        await execFileAsync(
          'powershell.exe',
          [
            '-NoProfile',
            '-ExecutionPolicy',
            'Bypass',
            '-Command',
            `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
          ],
          { timeout: 60000, windowsHide: true }
        );
      }
    } else {
      await execFileAsync('unzip', ['-o', zipPath, '-d', extractDir], { timeout: 60000 });
    }

    const entries = fs.readdirSync(extractDir, { withFileTypes: true }).filter((e) => e.isDirectory());
    const sourceRoot = entries.length === 1 ? path.join(extractDir, entries[0].name) : extractDir;
    const sanityEntry = path.join(sourceRoot, 'server', 'src', 'index.js');
    if (!fs.existsSync(sanityEntry)) {
      throw new Error('Gói cập nhật trên GitHub không chứa mã nguồn hợp lệ (thiếu server/src/index.js).');
    }

    emit('Đang áp dụng bản mới (giữ nguyên toàn bộ dữ liệu & Cookie)...');
    let updatedFiles = 0;
    for (const rel of SYNC_ITEMS) {
      const srcPath = path.join(sourceRoot, rel);
      const dstPath = path.join(APP_ROOT_DIR, rel);
      if (!fs.existsSync(srcPath)) continue;
      updatedFiles += copyRecursiveSafe(srcPath, dstPath);
    }

    const after = getLocalVersionInfo();
    emit(`Đã cập nhật xong lên v${after.version} (${updatedFiles} tệp)!`);
    return {
      ok: true,
      updated: true,
      previousVersion: check.current.version,
      newVersion: after.version,
      build: after.build,
      notes: after.notes,
      updatedFiles,
    };
  } finally {
    try {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    } catch (_) {}
  }
}

// ============================================================================
// STANDALONE CLI MODE (Invoked silently by ShopeeSGHunter.exe on every launch!)
// ============================================================================
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const modeAuto = process.argv.includes('--auto-update');
  const modeCheck = process.argv.includes('--check');
  const modeForce = process.argv.includes('--force');

  (async () => {
    try {
      if (modeCheck) {
        const res = await checkForGitHubUpdate(6000);
        console.log(JSON.stringify(res));
        process.exit(0);
      }
      if (modeAuto || modeForce) {
        const cfg = getUpdaterConfig();
        if (!cfg.repo || !cfg.repo.includes('/')) {
          console.log('SKIP:NOT_CONFIGURED');
          process.exit(0);
        }
        if (!cfg.autoUpdateOnLaunch && !modeForce) {
          console.log('SKIP:DISABLED');
          process.exit(0);
        }
        console.log('STATUS:Đang kiểm tra bản cập nhật mới từ GitHub...');
        const check = await checkForGitHubUpdate(5500);
        if (!check.ok) {
          console.log(`OFFLINE:${check.error || 'No internet'}`);
          process.exit(0);
        }
        if (!check.hasUpdate && !modeForce) {
          console.log(`UP_TO_DATE:${check.current.version}`);
          process.exit(0);
        }
        console.log(`STATUS:Phát hiện bản mới v${check.latest?.version || ''} — đang tải tự động...`);
        const res = await applyGitHubUpdate({
          force: modeForce,
          onProgress: (m) => console.log(`STATUS:${m}`),
        });
        console.log(`UPDATED:${res.newVersion}`);
        process.exit(0);
      }
    } catch (e) {
      console.log(`ERROR:${e?.message || e}`);
      process.exit(0); // Never block app launch on transient updater errors
    }
  })();
}
