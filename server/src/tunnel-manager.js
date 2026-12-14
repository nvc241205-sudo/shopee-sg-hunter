import { spawn } from 'node:child_process';
import fs from 'node:fs';

function commandExistsWinOrPosix(cmdName) {
  if (process.platform === 'win32') {
    const sys32 = process.env.SystemRoot || 'C:\\Windows';
    if (cmdName === 'ssh') {
      const sshPath = `${sys32}\\System32\\OpenSSH\\ssh.exe`;
      if (fs.existsSync(sshPath)) return sshPath;
    }
  }
  return cmdName;
}

/**
 * Manages a 1-click HTTPS public tunnel on the user's local PC so Meta Muse Web (cloud)
 * can connect directly to the local MCP server (http://127.0.0.1:PORT/mcp) without needing a VPS!
 * Supports:
 *  - cloudflared Quick Tunnel (*.trycloudflare.com) if installed
 *  - Windows/Linux built-in OpenSSH tunnel via localhost.run (*.lhr.life) with zero extra install!
 */
export class LocalTunnelManager {
  constructor(getLocalPort) {
    this.getLocalPort = getLocalPort;
    this.proc = null;
    this.publicUrl = '';
    this.provider = '';
    this.status = 'stopped'; // 'stopped' | 'starting' | 'running' | 'error'
    this.lastError = '';
  }

  getState(teamApiKey = '') {
    const keySuffix = teamApiKey ? `?key=${encodeURIComponent(teamApiKey)}` : '';
    return {
      status: this.status,
      provider: this.provider,
      publicBaseUrl: this.publicUrl,
      publicMcpUrl: this.publicUrl ? `${this.publicUrl}/mcp${keySuffix}` : '',
      lastError: this.lastError,
    };
  }

  async start(preferredProvider = 'auto') {
    if (this.proc && this.status === 'running' && this.publicUrl) {
      return this.getState();
    }
    await this.stop();

    const port = this.getLocalPort();
    this.status = 'starting';
    this.lastError = '';
    this.publicUrl = '';

    // Try cloudflared first if explicitly requested, otherwise built-in OpenSSH localhost.run (installed by default on Windows 10/11)
    const useSsh = preferredProvider !== 'cloudflared';

    if (useSsh) {
      return this._startSshLocalhostRun(port);
    }
    return this._startCloudflared(port);
  }

  _startSshLocalhostRun(port) {
    this.provider = 'localhost.run (Built-in OpenSSH)';
    const sshBin = commandExistsWinOrPosix('ssh');

    return new Promise((resolve) => {
      const args = [
        '-o', 'StrictHostKeyChecking=no',
        '-o', 'UserKnownHostsFile=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'),
        '-o', 'ServerAliveInterval=25',
        '-o', 'ExitOnForwardFailure=yes',
        '-T',
        '-R', `80:127.0.0.1:${port}`,
        'nokey@localhost.run',
      ];

      const proc = spawn(sshBin, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.proc = proc;

      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(this.getState());
      };

      const onChunk = (chunk) => {
        const text = String(chunk);
        const m = text.match(/https:\/\/[a-z0-9-]+\.lhr\.life/i);
        if (m && !this.publicUrl) {
          this.publicUrl = m[0];
          this.status = 'running';
          finish();
        }
      };

      proc.stdout.on('data', onChunk);
      proc.stderr.on('data', onChunk);

      proc.on('error', (err) => {
        this.status = 'error';
        this.lastError = 'Không gọi được OpenSSH: ' + err.message;
        this.proc = null;
        finish();
      });

      proc.on('exit', (code) => {
        if (this.proc === proc) {
          this.proc = null;
          if (this.status !== 'error') {
            this.status = 'stopped';
            if (!this.publicUrl) {
              this.status = 'error';
              this.lastError = `Tunnel đóng sớm (mã ${code}). Kiểm tra kết nối mạng.`;
            }
          }
          this.publicUrl = '';
          finish();
        }
      });

      const timer = setTimeout(() => {
        if (!this.publicUrl) {
          this.status = 'error';
          this.lastError = 'Quá 12s chưa nhận được URL HTTPS từ localhost.run.';
          this.stop().catch(() => {});
        }
        finish();
      }, 12000);
    });
  }

  _startCloudflared(port) {
    this.provider = 'Cloudflare Quick Tunnel';
    return new Promise((resolve) => {
      const proc = spawn('cloudflared', ['tunnel', '--url', `http://127.0.0.1:${port}`], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.proc = proc;

      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(this.getState());
      };

      const onChunk = (chunk) => {
        const text = String(chunk);
        const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
        if (m && !this.publicUrl) {
          this.publicUrl = m[0];
          this.status = 'running';
          finish();
        }
      };

      proc.stdout.on('data', onChunk);
      proc.stderr.on('data', onChunk);

      proc.on('error', () => {
        this.status = 'error';
        this.lastError = 'Chưa cài cloudflared trên máy — hãy chọn chế độ Built-in SSH Tunnel.';
        this.proc = null;
        finish();
      });

      proc.on('exit', () => {
        if (this.proc === proc) {
          this.proc = null;
          this.publicUrl = '';
          if (this.status !== 'error') this.status = 'stopped';
          finish();
        }
      });

      const timer = setTimeout(finish, 12000);
    });
  }

  async stop() {
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      try { p.kill(); } catch (_) {}
    }
    this.publicUrl = '';
    this.status = 'stopped';
    return this.getState();
  }
}
