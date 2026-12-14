#!/usr/bin/env node
// Local STDIO MCP Bridge cho Meta Muse Desktop / MCP Clients nội bộ:
// Chuyển tiếp mọi lệnh JSON-RPC 2.0 qua HTTP tới Central Server (mặc định http://127.0.0.1:8787/mcp)
import readline from 'node:readline';

const SERVER_URL = (process.env.SHOPEE_INTEL_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '') + '/mcp';
const TEAM_KEY = process.env.TEAM_API_KEY || '';

const rl = readline.createInterface({ input: process.stdin, terminal: false });

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (_) {
    return;
  }

  try {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (TEAM_KEY) headers['X-Team-Key'] = TEAM_KEY;
    const res = await fetch(SERVER_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(parsed),
    });
    if (res.status === 202 || parsed.id === undefined) return;
    const text = await res.text();
    if (text) process.stdout.write(text.trim() + '\n');
  } catch (err) {
    if (parsed.id !== undefined) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: parsed.id,
          error: { code: -32000, message: 'Cannot connect to Shopee SG Central Server: ' + err.message },
        }) + '\n'
      );
    }
  }
});
