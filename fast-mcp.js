#!/usr/bin/env node
/*
 * Fast MCP — launcher
 *
 * Starts the MCP server, opens a Cloudflare quick tunnel, and opens the
 * web dashboard in your browser. No terminal UI — everything happens on
 * the web page.
 *
 * Usage:
 *   node fast-mcp.js [project-folder] [--port 9494] [--funnel] [--no-tunnel] [--no-open]
 *                    [--read-only] [--enable-shell] [--token <token>]
 *                    [--dangerously-skip-jail]  (no folder jail: whole machine)
 */
'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const https = require('https');

let VERSION = '0.0.0';
try { VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version || VERSION; } catch {}

// npx caches the downloaded tarball, so an installed copy never updates
// itself. Check GitHub for a newer release (or a newer build of the same
// version) and tell the user how to refresh. Silent on any failure.
function checkForUpdate() {
  const req = https.get('https://api.github.com/repos/Saijayaranjan/fastmcp/releases/latest', { headers: { 'User-Agent': 'fast-mcp' }, timeout: 4000 }, (res) => {
    let body = '';
    res.on('data', d => { body += d; });
    res.on('end', () => {
      try {
        const rel = JSON.parse(body);
        const latest = String(rel.tag_name || '').replace(/^v/, '');

        if (latest && latest !== VERSION) {
          console.log(`\nUpdate available: v${latest} (you have v${VERSION}).`);
          console.log('To update, delete the npx cache folder, then run the same command again:');
          console.log(process.platform === 'win32' ? '  %LocalAppData%\\npm-cache\\_npx' : '  ~/.npm/_npx');
        }
      } catch {}
    });
  });
  req.on('error', () => {});
  req.on('timeout', () => req.destroy());
}

// Reuse existing credentials in place when upgrading an established profile.
const previousHome = path.join(os.homedir(), '.easy-mcp');
const defaultHome = path.join(os.homedir(), '.fast-mcp');
const profileHome = process.env.FAST_MCP_HOME || (fs.existsSync(defaultHome) || !fs.existsSync(previousHome) ? defaultHome : previousHome);
const args = process.argv.slice(2);
function argValue(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
let PORT = Number(argValue('--port', '9494'));
function loadToken() {
  const fromArg = argValue('--token', process.env.EASY_MCP_TOKEN || '');
  if (fromArg) return fromArg;
  const tokenFile = path.join(profileHome, 'token');
  if (!args.includes('--rotate-token')) {
    try {
      const saved = fs.readFileSync(tokenFile, 'utf8').trim();
      if (saved) return saved;
    } catch {}
  }
  const fresh = crypto.randomBytes(24).toString('hex');
  try {
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
    if (args.includes('--rotate-token')) {
      const temporary = tokenFile + '.' + crypto.randomUUID() + '.tmp';
      try {
        fs.writeFileSync(temporary, fresh + '\n', { mode: 0o600, flag: 'wx' });
        fs.renameSync(temporary, tokenFile);
      } finally { fs.rmSync(temporary, { force: true }); }
    } else {
      fs.writeFileSync(tokenFile, fresh + '\n', { mode: 0o600, flag: 'wx' });
    }
  } catch (error) {
    if (error.code === 'EEXIST') {
      const saved = fs.readFileSync(tokenFile, 'utf8').trim();
      if (saved) return saved;
    }
    throw new Error('Unable to save the Fast MCP token. Check your profile directory permissions.');
  }
  return fresh;
}
const TOKEN = loadToken();
const NO_TUNNEL = args.includes('--no-tunnel');
const TUNNEL_MODE = NO_TUNNEL ? 'none' : args.includes('--funnel') ? 'funnel' : args.includes('--cloudflare') ? 'cloudflare' : '';
const NO_OPEN = args.includes('--no-open');
const projectArg = args.find(a => !a.startsWith('--') && a !== argValue('--port', '') && a !== argValue('--token', ''));
const SKIP_JAIL = args.includes('--dangerously-skip-jail');
const projectDir = path.resolve(projectArg || (SKIP_JAIL ? path.parse(process.cwd()).root : process.cwd()));

function openBrowser(url) {
  const cmd = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const cmdArgs = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  execFile(cmd, cmdArgs, () => {});
}

function findFreePort(start) {
  return new Promise((resolve, reject) => {
    const tryPort = (port, left) => {
      const srv = require('net').createServer();
      srv.once('error', error => {
        if (error.code === 'EADDRINUSE' && left > 0 && port < 65535) tryPort(port + 1, left - 1);
        else reject(error);
      });
      srv.once('listening', () => srv.close(() => resolve(port)));
      srv.listen(port, '127.0.0.1');
    };
    tryPort(start, 20);
  });
}

async function main() {
  if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) throw new Error('Port must be between 1 and 65535');
  if (!fs.statSync(projectDir).isDirectory()) throw new Error('Choose a project folder');
  PORT = await findFreePort(PORT);
  process.env.EASY_MCP_PROJECT = projectDir;
  process.env.EASY_MCP_TOKEN = TOKEN;
  process.env.EASY_MCP_PORT = String(PORT);
  if (TUNNEL_MODE) process.env.EASY_MCP_TUNNEL = TUNNEL_MODE;
  const server = require('./server');
  server.once('listening', () => {
    const dashboard = `http://127.0.0.1:${PORT}/`;
    console.log(`Dashboard: ${dashboard}`);
    if (!NO_OPEN) openBrowser(dashboard);
    if (!NO_TUNNEL) checkForUpdate();
  });
}

main().catch(err => { console.error(err.message); process.exitCode = 1; });
