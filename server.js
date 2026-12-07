#!/usr/bin/env node
/*
 * Fast MCP — server
 *
 * A small, dependency-free MCP server that exposes one local project folder
 * to web AI clients, plus a plain web dashboard for the human running it.
 *
 * Routes (all token-gated except none):
 *   POST /mcp            JSON-RPC 2.0 (initialize, tools/list, tools/call, ping)
 *   GET  /sse            MCP SSE transport (endpoint event -> /messages)
 *   POST /messages       MCP SSE transport messages
 *   POST /call           { name, arguments } convenience tool call
 *   GET  /               dashboard page
 *   GET  /api/dashboard  dashboard JSON
 *   POST /api/set-project { path }
 *   POST /api/set-public-url { url }   (called by the launcher)
 *   POST /api/stop-job   { id }
 *
 * Auth: Authorization: Bearer <token>, x-easy-mcp-token header, or ?token=.
 * Binds 127.0.0.1 only; remote access goes through the tunnel.
 */
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const os = require('os');
const crypto = require('crypto');
const dns = require('dns');

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

// Reuse existing credentials in place when upgrading an established profile.
const previousHome = path.join(os.homedir(), '.easy-mcp');
const defaultHome = path.join(os.homedir(), '.fast-mcp');
const profileHome = process.env.FAST_MCP_HOME || (fs.existsSync(defaultHome) || !fs.existsSync(previousHome) ? defaultHome : previousHome);
const args = process.argv.slice(2);
function argValue(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
let PORT = Number(process.env.EASY_MCP_PORT || argValue('--port', '9494'));
let TOKEN = process.env.EASY_MCP_TOKEN || argValue('--token', '');
// Fail closed: never run unauthenticated. If no token was passed in (direct
// `node server.js` run), load or create the persistent one the launcher uses.
if (!TOKEN) {
  const tokenFile = path.join(profileHome, 'token');
  try { TOKEN = fs.readFileSync(tokenFile, 'utf8').trim(); } catch {}
  if (!TOKEN) {
    TOKEN = crypto.randomBytes(24).toString('hex');
    try {
      fs.mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tokenFile, TOKEN + '\n', { mode: 0o600 });
    } catch {}
  }
}
// Per-process secret for the local dashboard control plane (/api/*). Embedded
// in the dashboard HTML, which is only served to loopback requests.
const ADMIN_SECRET = crypto.randomBytes(32).toString('hex');
function sha256hex(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ba.length === bb.length && ba.length > 0 && crypto.timingSafeEqual(ba, bb);
}
// Shell is OFF by default. Modern web models reason and search on their own
// cloud VMs; Fast MCP only syncs files. Shell is an opt-in for local test
// runs: --enable-shell at startup, or the dashboard toggle at runtime.
// (--disable-shell is still accepted for compatibility; it is the default.)
let DISABLE_SHELL = !args.includes('--enable-shell') && process.env.EASY_MCP_ENABLE_SHELL !== '1';
let READ_ONLY = args.includes('--read-only') || process.env.EASY_MCP_READ_ONLY === '1';
let SKIP_JAIL = args.includes('--dangerously-skip-jail') || process.env.EASY_MCP_SKIP_JAIL === '1';
let projectRoot = path.resolve(process.env.EASY_MCP_PROJECT || args.find(a => !a.startsWith('--')) || process.cwd());
let publicUrl = (process.env.EASY_MCP_PUBLIC_URL || '').replace(/\/+$/, '');

// ---------------------------------------------------------------------------
// Tunnel manager — Cloudflare quick tunnel (default) or Tailscale Funnel
// (persistent link). Mode persists in ~/.easy-mcp/config.json.
// ---------------------------------------------------------------------------
const easyMcpHome = profileHome;
const configFile = path.join(easyMcpHome, 'config.json');
function loadConfig() { try { return JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch { return {}; } }
function writePrivateFile(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, value, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}
function saveConfig(patch) {
  try {
    fs.mkdirSync(easyMcpHome, { recursive: true });
    writePrivateFile(configFile, JSON.stringify({ ...loadConfig(), ...patch }, null, 2) + '\n');
  } catch {}
}
let tunnelMode = process.env.EASY_MCP_TUNNEL || loadConfig().tunnel || 'cloudflare';
if (!['cloudflare', 'funnel', 'none'].includes(tunnelMode)) tunnelMode = 'cloudflare';
let tunnelProc = null;
let tunnelError = '';
let switchingTunnel = false;
const execFileAsync = require('node:util').promisify(execFile);

function cloudflaredPath() {
  return path.join(easyMcpHome, 'bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
}
async function ensureCloudflared() {
  const bin = cloudflaredPath();
  if (fs.existsSync(bin)) return bin;
  const platform = process.platform === 'win32' ? 'windows' : process.platform;
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
  const suffix = platform === 'darwin' ? '.tgz' : platform === 'windows' ? '.exe' : '';
  const asset = 'cloudflared-' + platform + '-' + arch + suffix;
  const base = 'https://github.com/cloudflare/cloudflared/releases/latest/download/';
  await fs.promises.mkdir(path.dirname(bin), { recursive: true, mode: 0o700 });
  const dir = await fs.promises.mkdtemp(path.join(path.dirname(bin), '.install-'));
  try {
    const signal = AbortSignal.timeout(120000);
    const response = await fetch(base + asset, { signal });
    if (!response.ok) throw new Error('cloudflared download failed: HTTP ' + response.status);
    const download = path.join(dir, asset);
    await require('node:stream/promises').pipeline(response.body, fs.createWriteStream(download, { mode: 0o600 }), { signal });
    const staged = suffix === '.tgz' ? path.join(dir, 'cloudflared') : download;
    if (suffix === '.tgz') await execFileAsync('tar', ['-xzf', download, '-C', dir], { timeout: 30000 });
    if (platform !== 'windows') await fs.promises.chmod(staged, 0o755);
    await fs.promises.rename(staged, bin);
    return bin;
  } finally { await fs.promises.rm(dir, { recursive: true, force: true }); }
}

function stopTunnel() {
  if (tunnelProc) { try { tunnelProc.kill(); } catch {} tunnelProc = null; }
  // Note: Funnel is left ON in tailscaled when switching away — turning it off
  // requires the Tailscale owner's session, and it proxies the same port anyway.
  publicUrl = '';
}

async function startTunnel(mode) {
  tunnelError = '';
  if (mode === 'none') { tunnelMode = 'none'; return; }
  if (mode === 'funnel') {
    tunnelMode = 'funnel';
    await execFileAsync('tailscale', ['funnel', '--bg', String(PORT)], { timeout: 20000, windowsHide: true });
    const status = await execFileAsync('tailscale', ['status', '--json'], { timeout: 15000, windowsHide: true });
    const dns = JSON.parse(status.stdout || '{}').Self?.DNSName?.replace(/\.$/, '') || process.env.EASY_MCP_FUNNEL_HOST;
    if (!dns) {
      tunnelError = 'Tailscale not found or not signed in. Install: https://tailscale.com/download';
      tunnelMode = 'funnel';
      return;
    }
    tunnelMode = 'funnel';
    publicUrl = 'https://' + dns;
    console.log('Public endpoint ready. Copy the connection link from the local dashboard.');
    return;
  }
  // cloudflare
  tunnelMode = 'cloudflare';
  const bin = await ensureCloudflared();
  tunnelProc = spawn(bin, ['tunnel', '--url', `http://127.0.0.1:${PORT}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  const child = tunnelProc;
  const onData = (d) => {
    if (child !== tunnelProc) return;
    const m = String(d).match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/);
    if (m && !publicUrl) {
      publicUrl = m[0];
      console.log('Public endpoint ready. Copy the connection link from the local dashboard.');
    }
  };
  tunnelProc.stdout.on('data', onData);
  tunnelProc.stderr.on('data', onData);
  function disconnected(message) {
    if (tunnelProc !== child) return;
    tunnelProc = null;
    publicUrl = '';
    tunnelError = message;
  }
  child.on('error', () => disconnected('Could not start cloudflared. Check its installation and retry.'));
  child.on('exit', () => disconnected('Cloudflare disconnected. Select Cloudflare again to reconnect.'));

}

async function setTunnel(mode) {
  if (!['cloudflare', 'funnel', 'none'].includes(mode)) throw new Error('Unknown tunnel mode: ' + mode);
  if (switchingTunnel) throw new Error('Tunnel setup is already in progress');
  switchingTunnel = true;
  try {
    stopTunnel();
    saveConfig({ tunnel: mode });
    await startTunnel(mode);
  } catch (err) {
    tunnelError = err.code === 'ENOENT' ? 'Tunnel executable unavailable. Install it and retry.' : 'Tunnel setup failed. Check network access and tunnel configuration.';
  } finally {
    switchingTunnel = false;
  }
}
const startedAt = Date.now();
const recentFile = path.join(profileHome, 'recent-projects.json');
function loadRecents() {
  try {
    const list = JSON.parse(fs.readFileSync(recentFile, 'utf8'));
    return Array.isArray(list) ? list.filter(x => typeof x === 'string') : [];
  } catch { return []; }
}
function saveRecents() {
  try {
    fs.mkdirSync(path.dirname(recentFile), { recursive: true });
    writePrivateFile(recentFile, JSON.stringify(recentProjects.slice(0, 10), null, 2));
  } catch {}
}
const recentProjects = [...new Set([projectRoot, ...loadRecents()])].slice(0, 10);

// ---------------------------------------------------------------------------
// Stats / activity
// ---------------------------------------------------------------------------

let totalCalls = 0;
let totalErrors = 0;
const recentCalls = []; // { ts, tool, ok, ms }
function recordCall(tool, ok, ms) {
  totalCalls++;
  if (!ok) totalErrors++;
  recentCalls.unshift({ ts: new Date().toISOString(), tool, ok, ms });
  if (recentCalls.length > 100) recentCalls.length = 100;
}

// ---------------------------------------------------------------------------
// Path jail
// ---------------------------------------------------------------------------

function realpathOrAncestor(abs) {
  let cur = abs;
  for (;;) {
    try { return path.join(fs.realpathSync(cur), path.relative(cur, abs)); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      // A dangling symlink is an existing entry, never a new file to create.
      if (fs.lstatSync(cur, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Cannot resolve symbolic link');
    }
    const parent = path.dirname(cur);
    if (parent === cur) return cur;
    cur = parent;
  }
}
function resolveInProject(p) {
  const abs = path.resolve(projectRoot, String(p || '.'));
  if (SKIP_JAIL) return abs; // --dangerously-skip-jail: any path on the machine
  const root = realpathOrAncestor(projectRoot);
  const rel = path.relative(projectRoot, abs);
  if ((rel === '..' || rel.startsWith('..' + path.sep)) || path.isAbsolute(rel)) {
    throw new Error(`Path escapes project folder: ${p}`);
  }
  // Symlink escape: the real location must also stay inside the project.
  const real = realpathOrAncestor(abs);
  const realRel = path.relative(root, real);
  if ((realRel === '..' || realRel.startsWith('..' + path.sep)) || path.isAbsolute(realRel)) {
    throw new Error(`Path escapes project folder: ${p}`);
  }
  return abs;
}
// When the shell is disabled, writes into .git internals could smuggle command
// execution back in through git itself (config keys, hooks). Block those.
function assertNotGitInternal(abs) {
  if (!DISABLE_SHELL) return;
  const rel = path.relative(realpathOrAncestor(projectRoot), realpathOrAncestor(abs)).split(path.sep).join('/');
  if (rel === '.gitmodules' || rel === '.git/config' || rel.startsWith('.git/hooks/')) {
    throw new Error('Writing git internals is blocked while the shell is disabled');
  }
}
function relOf(abs) {
  const r = path.relative(projectRoot, abs);
  if (r.startsWith('..') || path.isAbsolute(r)) return abs.split(path.sep).join('/');
  return r === '' ? '.' : r.split(path.sep).join('/');
}

// ---------------------------------------------------------------------------
// Background jobs
// ---------------------------------------------------------------------------

const jobs = new Map(); // id -> { id, command, pid, startedAt, status, exitCode, log }

// Kill the whole process tree: on Windows a job often runs through cmd.exe
// (npm run dev -> node), and killing only the parent leaves the dev server
// alive holding its port.
function killJob(job, signal = 'SIGKILL') {
  if (!job?.pid || (job.status && job.status !== 'running')) return;
  if (process.platform === 'win32') {
    try { execFile('taskkill', ['/PID', String(job.pid), '/T', '/F'], { windowsHide: true }, () => {}); return; } catch {}
  }
  try { process.kill(-job.pid, signal); } catch {}
}
let jobSeq = 0;

function shellCommand(command) {
  return process.platform === 'win32'
    ? { file: 'cmd.exe', args: ['/d', '/s', '/c', command] }
    : { file: '/bin/sh', args: ['-c', command] };
}

function startJob(command) {
  const id = `job-${++jobSeq}`;
  const { file, args: sargs } = shellCommand(command);
  const child = spawn(file, sargs, { cwd: projectRoot, windowsHide: true, detached: process.platform !== 'win32' });
  const job = { id, command, pid: child.pid, startedAt: new Date().toISOString(), status: 'running', exitCode: null, log: '' };
  const push = d => { job.log += d.toString(); if (job.log.length > 200000) job.log = job.log.slice(-200000); };
  child.stdout.on('data', push);
  child.stderr.on('data', push);
  child.on('close', code => {
    if (job.status === 'running') job.status = 'exited';
    job.exitCode = code;
    job.pid = null;
    const finished = [...jobs.values()].filter(item => !item.pid);
    for (const old of finished.slice(0, -50)) jobs.delete(old.id);
  });
  child.on('error', err => { job.status = 'error'; job.log += `\n${err.message}`; });
  jobs.set(id, job);
  return job;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const SKIP_DIRS = new Set(['node_modules', '.git', '.next', 'dist', 'build', '__pycache__']);

function walkFiles(dir, checkedPath) {
  let filesFound = 0;
  function* visit(folder, depth) {
    if (depth > 12 || filesFound > 5000) return;
    // Give the caller a chance to yield even in an empty directory tree.
    yield null;
    let entries;
    try { entries = fs.readdirSync(checkedPath(folder), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) yield* visit(path.join(folder, entry.name), depth + 1);
      } else if (entry.isFile()) {
        filesFound++;
        yield { folder, name: entry.name };
      }
    }
  }
  return visit(dir, 0);
}

const MAX_READ_BYTES = 10 * 1024 * 1024;
const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SEARCH_HITS = 200;
const SEARCH_SLICE_MS = 2;
function readTextFile(abs, maxBytes = MAX_READ_BYTES, regularFileOnly = false) {
  const stat = regularFileOnly ? fs.lstatSync(abs) : fs.statSync(abs);
  if (regularFileOnly && !stat.isFile()) throw new Error('Cannot search a non-regular file');
  const { size } = stat;
  if (size > maxBytes) throw new Error(`File too large to read as text (${(size / 1048576).toFixed(1)} MB, limit ${maxBytes / 1048576} MB)`);
  const buf = fs.readFileSync(abs);
  if (buf.includes(0)) throw new Error('Binary file, cannot read as text');
  return buf.toString('utf8');
}

const commands = new Set();
function runCommand(command, timeoutMs = 120000, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const { file, args: sargs } = shellCommand(command);
    const child = spawn(file, sargs, { cwd: projectRoot, windowsHide: true, detached: process.platform !== 'win32' });
    commands.add(child);
    child.once('close', () => commands.delete(child));
    let out = '';
    const push = d => { out += d.toString(); if (out.length > 300000) out = out.slice(-300000); };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    const abort = () => {
      clearTimeout(timer);
      killJob({ pid: child.pid }, 'SIGKILL');
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
    const timer = setTimeout(() => { killJob({ pid: child.pid }); out += '\n[timed out]'; }, timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    child.on('close', code => {
      cleanup();
      if (signal?.aborted) return reject(signal.reason);
      resolve({ exitCode: code, output: out.trim() });
    });
    child.on('error', err => { cleanup(); resolve({ exitCode: -1, output: err.message }); });
  });
}

// git runs WITHOUT a shell (argv array), so tool input can never become a
// command. Anti-execution flags stop git config/attributes from spawning
// external programs (pager, fsmonitor, external diff drivers).
function runGit(gitArgs, timeoutMs = 30000) {
  const safeArgs = ['--no-pager', '-c', 'core.pager=cat', '-c', 'core.fsmonitor=false', '-c', 'diff.external=', ...gitArgs];
  const env = { ...process.env };
  if (!SKIP_JAIL) env.GIT_CEILING_DIRECTORIES = path.dirname(realpathOrAncestor(projectRoot));
  return new Promise((resolve) => {
    execFile('git', safeArgs, { cwd: projectRoot, shell: false, windowsHide: true, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024, env }, (err, stdout, stderr) => {
      if (err && err.code === 'ENOENT') return resolve({ exitCode: -1, output: 'git not found on this machine' });
      resolve({ exitCode: err ? (typeof err.code === 'number' ? err.code : -1) : 0, output: ((stdout || '') + (stderr || '')).trim() });
    });
  });
}

// fetch_url runs on this machine, so it must never reach private addresses
// (loopback, LAN, link-local) — the model only ever needs public docs.
function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '::' || h === '0.0.0.0') return true;
  if (h.includes(':')) {
    // Only global unicast IPv6 is routable here. Exclude transition and documentation prefixes.
    return !/^[23][0-9a-f]{3}:/.test(h) || /^(?:2001:0*:|2001:db8:|2002:)/.test(h);
  }
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a >= 224 || a === 127 || a === 10 || a === 0 || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

function fetchUrl(url, signal, hops = 0) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    if (!/^https:\/\//.test(url)) return reject(new Error('Only https:// URLs are allowed'));
    let host;
    try { host = new URL(url).hostname; } catch { return reject(new Error('Invalid URL')); }
    if (isPrivateHost(host)) return reject(new Error('Blocked: private/loopback addresses are not allowed'));
    if (hops > 5) return reject(new Error('Too many redirects (limit 5)'));
    // Validate the addresses used by the connection itself, including on redirects.
    function lookup(hostname, options, callback) {
      dns.lookup(hostname, { all: true, family: options.family || 0 }, (error, addresses) => {
        if (error) return callback(error);
        if (!addresses.length || addresses.some(entry => isPrivateHost(entry.address)))
          return callback(new Error('Host does not resolve to a public address'));
        if (options.all) return callback(null, addresses);
        callback(null, addresses[0].address, addresses[0].family);
      });
    }
    const request = https.get(url, { lookup, headers: { 'User-Agent': 'fast-mcp' }, timeout: 20000, signal }, res => {
      res.on('error', reject);
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        try { resolve(fetchUrl(new URL(res.headers.location, url).toString(), signal, hops + 1)); }
        catch { reject(new Error('Invalid redirect destination')); }
        return;
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        body += chunk;
        if (body.length >= 300000) {
          resolve(body.slice(0, 300000));
          res.destroy();
        }
      });
      res.on('end', () => resolve(body));
    });
    request.on('timeout', () => request.destroy(new Error('URL request timed out')));
    request.on('error', reject);
  });
}

const TOOLS = [
  {
    name: 'read_file',
    description: 'Read a UTF-8 text file from the project folder. Returns line-numbered content.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    run: ({ path: p }) => {
      const abs = resolveInProject(p);
      const lines = readTextFile(abs).split('\n');
      return `File: ${relOf(abs)} (${lines.length} lines)\n\n` + lines.map((l, i) => `${String(i + 1).padStart(4)} | ${l}`).join('\n');
    }
  },
  {
    name: 'read_files',
    description: 'Read several text files at once.',
    inputSchema: { type: 'object', properties: { paths: { type: 'array', items: { type: 'string' } } }, required: ['paths'] },
    run: ({ paths }) => paths.map(p => {
      try { return `===== ${p} =====\n${readTextFile(resolveInProject(p))}`; }
      catch (e) { return `===== ${p} =====\n[error] ${e.message}`; }
    }).join('\n\n')
  },
  {
    name: 'write_file',
    description: 'Create or overwrite a text file in the project folder.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
    write: true,
    run: ({ path: p, content }) => {
      const abs = resolveInProject(p);
      assertNotGitInternal(abs);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
      return `Wrote ${relOf(abs)} (${Buffer.byteLength(content)} bytes)`;
    }
  },
  {
    name: 'write_files',
    description: 'Create or overwrite several text files at once.',
    inputSchema: { type: 'object', properties: { files: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } } }, required: ['files'] },
    write: true,
    run: ({ files }) => files.map(f => {
      const abs = resolveInProject(f.path);
      assertNotGitInternal(abs);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, f.content, 'utf8');
      return `Wrote ${relOf(abs)}`;
    }).join('\n')
  },
  {
    name: 'edit_file',
    description: 'Replace an exact text snippet in a file. Fails if old_text is not found or not unique.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' } }, required: ['path', 'old_text', 'new_text'] },
    write: true,
    run: ({ path: p, old_text, new_text }) => {
      const abs = resolveInProject(p);
      assertNotGitInternal(abs);
      const text = readTextFile(abs);
      const first = text.indexOf(old_text);
      if (first < 0) throw new Error('old_text not found');
      if (text.indexOf(old_text, first + 1) >= 0) throw new Error('old_text is not unique');
      fs.writeFileSync(abs, text.slice(0, first) + new_text + text.slice(first + old_text.length), 'utf8');
      return `Edited ${relOf(abs)}`;
    }
  },
  {
    name: 'list_directory',
    description: 'List files and folders in a project directory.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
    run: ({ path: p }) => {
      const abs = resolveInProject(p || '.');
      const entries = fs.readdirSync(abs, { withFileTypes: true });
      const lines = entries.map(e => {
        const full = path.join(abs, e.name);
        if (e.isDirectory()) return `[DIR]  ${e.name}/`;
        let size = 0; try { size = fs.statSync(full).size; } catch {}
        return `[FILE] ${e.name} (${size} bytes)`;
      });
      return `Directory: ${relOf(abs)}\n\n${lines.join('\n') || '(empty)'}`;
    }
  },
  {
    name: 'search_files',
    description: 'Search file contents for a text query across the project (skips node_modules/.git and binary files).',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, path: { type: 'string' } }, required: ['query'] },
    run: async ({ query, path: p }, signal) => {
      const project = projectRoot;
      const skipJail = SKIP_JAIL;
      const base = resolveInProject(p || '.');
      const root = skipJail ? null : fs.realpathSync.native(project);
      const checkedPath = abs => {
        if (skipJail) return abs;
        const real = fs.realpathSync.native(abs);
        const rel = path.relative(root, real);
        if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
          throw new Error('Path escapes project folder');
        }
        return real;
      };
      const directories = new Map();
      const checkedDirectory = folder => {
        if (!directories.has(folder)) directories.set(folder, checkedPath(folder));
        return directories.get(folder);
      };
      const isDirectory = fs.statSync(base).isDirectory();
      const files = isDirectory ? walkFiles(base, checkedDirectory) : [{ name: base }];
      const hits = [];
      let deadline = performance.now() + SEARCH_SLICE_MS;
      for (const entry of files) {
        if (performance.now() >= deadline) {
          await new Promise(resolve => setImmediate(resolve));
          signal?.throwIfAborted();
          if (projectRoot !== project || SKIP_JAIL !== skipJail) {
            throw new Error('Project folder or jail setting changed during search');
          }
          // A directory or entry may have been replaced while another request ran.
          directories.clear();
          deadline = performance.now() + SEARCH_SLICE_MS;
        }
        if (entry === null) continue;
        let text;
        try {
          const file = isDirectory
            ? path.join(checkedDirectory(entry.folder), entry.name)
            : checkedPath(entry.name);
          text = readTextFile(file, MAX_SEARCH_FILE_BYTES, isDirectory);
        } catch { continue; }
        if (!text.includes(query)) continue;
        const file = isDirectory ? path.join(entry.folder, entry.name) : entry.name;
        const lines = text.split('\n');
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          if (line.includes(query)) {
            hits.push(`${relOf(file)}:${i + 1}: ${line.trim().slice(0, 200)}`);
            if (hits.length === MAX_SEARCH_HITS) return hits.join('\n');
          }
        }
      }
      return hits.length ? hits.join('\n') : 'No matches.';
    }
  },
  {
    name: 'get_file_info',
    description: 'Get size, type and timestamps for a file or folder.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    run: ({ path: p }) => {
      const abs = resolveInProject(p);
      const st = fs.statSync(abs);
      return JSON.stringify({ path: relOf(abs), type: st.isDirectory() ? 'directory' : 'file', size: st.size, modified: st.mtime.toISOString(), created: st.birthtime.toISOString() }, null, 2);
    }
  },
  {
    name: 'execute_command',
    description: 'Run a shell command inside the project folder (cmd on Windows, sh elsewhere). Returns exit code and output. Shell is OFF by default — if this errors, ask the user to enable Shell in the Fast MCP dashboard.',
    inputSchema: { type: 'object', properties: { command: { type: 'string' }, timeout_ms: { type: 'number' } }, required: ['command'] },
    shell: true,
    run: async ({ command, timeout_ms }, signal) => {
      const r = await runCommand(command, Math.min(Number(timeout_ms) || 120000, 600000), signal);
      return `Exit code: ${r.exitCode}\n\n${r.output || '(no output)'}`;
    }
  },
  {
    name: 'start_job',
    description: 'Start a long-running background command (dev server, watcher). Returns a job id.',
    inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    shell: true,
    run: ({ command }) => {
      const job = startJob(command);
      return `Started ${job.id} (pid ${job.pid}): ${command}`;
    }
  },
  {
    name: 'job_status',
    description: 'Check a background job status and recent output.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    run: ({ id }) => {
      const job = jobs.get(id);
      if (!job) throw new Error(`Unknown job: ${id}`);
      return `${job.id}: ${job.status}${job.exitCode !== null ? ` (exit ${job.exitCode})` : ''}\nCommand: ${job.command}\nStarted: ${job.startedAt}\n\n${job.log.slice(-4000) || '(no output yet)'}`;
    }
  },
  {
    name: 'stop_job',
    description: 'Stop a background job.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    run: ({ id }) => {
      const job = jobs.get(id);
      if (!job) throw new Error(`Unknown job: ${id}`);
      if (job.status !== 'running') throw new Error('Job already finished');
      killJob(job);
      job.status = 'stopped';
      return `Stopped ${id}`;
    }
  },
  {
    name: 'list_jobs',
    description: 'List background jobs.',
    inputSchema: { type: 'object', properties: {} },
    run: () => jobs.size
      ? [...jobs.values()].map(j => `${j.id}: ${j.status} — ${j.command}`).join('\n')
      : 'No jobs.'
  },
  {
    name: 'git_status',
    description: 'Run git status in the project folder.',
    inputSchema: { type: 'object', properties: {} },
    run: async () => (await runGit(['status', '--short', '--branch'])).output || '(clean)'
  },
  {
    name: 'git_diff',
    description: 'Run git diff in the project folder (optionally for one path).',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
    run: async ({ path: p }) => {
      const args = ['diff', '--no-ext-diff', '--no-textconv'];
      if (p) {
        if (String(p).includes('\0')) throw new Error('Invalid path');
        const abs = resolveInProject(p);
        const rel = path.relative(projectRoot, abs).split(path.sep).join('/');
        if (!rel || (rel === '..' || rel.startsWith('..' + path.sep)) || path.isAbsolute(rel) || rel.startsWith(':')) throw new Error(`Path escapes project folder: ${p}`);
        args.push('--', rel);
      }
      return (await runGit(args)).output || '(no diff)';
    }
  },
  {
    name: 'fetch_url',
    description: 'Fetch an https URL (documentation, API reference) and return its text.',
    inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    run: ({ url }, signal) => fetchUrl(url, signal)
  },
  {
    name: 'get_current_project',
    description: 'Return the current project folder.',
    inputSchema: { type: 'object', properties: {} },
    run: () => projectRoot
  },
  {
    name: 'set_project',
    description: 'Switch the project folder all tools operate on.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    run: ({ path: p }) => { setProject(p); return `Project folder: ${projectRoot}`; }
  }
];

function setProject(p) {
  const abs = path.resolve(String(p));
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error(`Not a folder: ${p}`);
  projectRoot = abs;
  const i = recentProjects.indexOf(abs);
  if (i >= 0) recentProjects.splice(i, 1);
  recentProjects.unshift(abs);
  if (recentProjects.length > 10) recentProjects.length = 10;
  saveRecents();
}

const READ_ONLY_TOOLS = new Set(['read_file', 'read_files', 'list_directory', 'search_files', 'get_file_info', 'job_status', 'list_jobs', 'git_status', 'git_diff', 'fetch_url', 'get_current_project']);
const TOOLS_BY_NAME = new Map(TOOLS.map(tool => [tool.name, tool]));
const TOOL_CATALOG = TOOLS.map(tool => ({
  name: tool.name,
  description: tool.description,
  inputSchema: tool.inputSchema,
  annotations: READ_ONLY_TOOLS.has(tool.name)
    ? { readOnlyHint: true, destructiveHint: false, openWorldHint: tool.name === 'fetch_url' }
    : { readOnlyHint: false, destructiveHint: true, openWorldHint: false }
}));
const JAILED_TOOL_CATALOG = TOOL_CATALOG.filter(tool => tool.name !== 'set_project');
function toolList() {
  // The AI must not move its own jail: set_project is hidden while the folder
  // jail is on (the human switches projects in the dashboard instead).
  return SKIP_JAIL ? TOOL_CATALOG : JAILED_TOOL_CATALOG;
}

async function callTool(name, toolArgs, signal) {
  const tool = TOOLS_BY_NAME.get(name);
  const t0 = performance.now();
  try {
    if (!tool) throw new Error(`Unknown tool: ${name}`);
    if (name === 'set_project' && !SKIP_JAIL) throw new Error('set_project is disabled while the folder jail is on; switch projects in the Fast MCP dashboard');
    if (READ_ONLY && tool.write) throw new Error('Server is read-only');
    if (DISABLE_SHELL && tool.shell) throw new Error('Shell is off (the default). If you need to run tests or a build, ask the user to turn on Shell in the Fast MCP dashboard.');
    signal?.throwIfAborted();
    const result = await tool.run(toolArgs || {}, signal);
    signal?.throwIfAborted();
    recordCall(name, true, Math.round((performance.now() - t0) * 100) / 100);
    return String(result);
  } catch (err) {
    recordCall(tool?.name || 'Unknown tool', false, Math.round((performance.now() - t0) * 100) / 100);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// MCP JSON-RPC
// ---------------------------------------------------------------------------

const STREAMABLE_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const LEGACY_SSE_VERSION = '2024-11-05';
const MODERN_VERSION = '2026-07-28';
const MCP_META = 'io.modelcontextprotocol/';
const MCP_SERVER = { name: 'Fast MCP', version: require('./package.json').version };
const MCP_CAPABILITIES = { tools: {} };

function isRpcObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function isRpcId(id) {
  return typeof id === 'string' || Number.isFinite(id);
}
function rpcError(id, code, message, data) {
  return { jsonrpc: '2.0', id: isRpcId(id) ? id : null, error: { code, message, data } };
}
function isRpcMessage(msg) {
  return isRpcObject(msg) && msg.jsonrpc === '2.0' && typeof msg.method === 'string' &&
    (msg.id === undefined || isRpcId(msg.id)) && !Object.hasOwn(msg, 'result') && !Object.hasOwn(msg, 'error');
}
function validImplementation(info) {
  return isRpcObject(info) && typeof info.name === 'string' && typeof info.version === 'string';
}

async function handleRpc(msg, session, { legacySse = false, modern = false, signal } = {}) {
  if (!isRpcMessage(msg)) return rpcError(msg?.id, -32600, 'Invalid Request');
  const { id, method, params } = msg;
  const reply = (result) => ({
    jsonrpc: '2.0', id,
    result: modern ? { ...result, resultType: 'complete', _meta: { [MCP_META + 'serverInfo']: MCP_SERVER } } : result
  });
  const fail = (code, message) => rpcError(id, code, message);
  if (id === undefined) {
    if (!modern && method === 'notifications/initialized' && session.version &&
        (params === undefined || isRpcObject(params))) session.ready = true;
    if (!modern && method === 'notifications/cancelled' && isRpcId(params?.requestId)) {
      session.calls?.get(params.requestId)?.abort();
    }
    return null;
  }
  if (params !== undefined && !isRpcObject(params)) return fail(-32602, 'Invalid params');
  if (!modern && !session.ready && method !== 'initialize' && method !== 'ping') {
    return fail(-32002, 'Session has not been initialized');
  }
  switch (method) {
    case 'initialize': {
      if (modern) break;
      if (session.version) return fail(-32600, 'Session is already initialized');
      if (typeof params?.protocolVersion !== 'string' || !isRpcObject(params.capabilities) || !validImplementation(params.clientInfo)) {
        return fail(-32602, 'initialize requires protocolVersion, capabilities and clientInfo');
      }
      const versions = legacySse ? [LEGACY_SSE_VERSION] : STREAMABLE_VERSIONS;
      session.version = versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0];
      return reply({
        protocolVersion: session.version,
        capabilities: MCP_CAPABILITIES,
        serverInfo: MCP_SERVER
      });
    }
    case 'server/discover':
      if (modern) return reply({ supportedVersions: [MODERN_VERSION], capabilities: MCP_CAPABILITIES, ttlMs: 0, cacheScope: 'private' });
      break;
    case 'ping':
      if (!modern) return reply({});
      break;
    case 'tools/list':
      return reply(modern ? { tools: toolList(), ttlMs: 0, cacheScope: 'private' } : { tools: toolList() });
    case 'tools/call': {
      if (typeof params?.name !== 'string' || (params.arguments !== undefined && !isRpcObject(params.arguments))) {
        return fail(-32602, 'tools/call requires a name and optional arguments object');
      }
      const calls = session && (session.calls ||= new Map());
      if (calls?.has(id)) return fail(-32600, 'Request ID is already in flight');
      const controller = calls && new AbortController();
      if (controller) calls.set(id, controller);
      const callSignal = controller?.signal || signal;
      try {
        const text = await callTool(params.name, params.arguments, callSignal);
        return reply({ content: [{ type: 'text', text }], isError: false });
      } catch (err) {
        if (callSignal?.aborted) return null;
        return reply({ content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true });
      } finally {
        calls?.delete(id);
      }
    }
  }
  return fail(-32601, `Method not found: ${method}`);
}

// ---------------------------------------------------------------------------
// MCP sessions
// ---------------------------------------------------------------------------

const sseSessions = new Map();
const mcpSessions = new Map();
const SESSION_IDLE_MS = 60 * 60 * 1000;
const MAX_MCP_SESSIONS = 1024;

function closeMcpSession(id, session) {
  mcpSessions.delete(id);
  for (const call of session.calls?.values() || []) call.abort();
}
function pruneMcpSessions() {
  const now = Date.now();
  for (const [id, session] of mcpSessions) {
    if (now - session.lastUsed >= SESSION_IDLE_MS) closeMcpSession(id, session);
  }
}
setInterval(pruneMcpSessions, 60_000).unref();

// ---------------------------------------------------------------------------
// Native folder picker (server runs on the user's own machine)
// ---------------------------------------------------------------------------

let activePicker = null;

function pickFolderNative({ signal, timeoutMs = 90000 } = {}) {
  if (activePicker) return Promise.resolve({ status: 'busy', path: null });
  return new Promise((resolve) => {
    let file, sargs;
    if (process.platform === 'win32') {
      const sysRoot = process.env.SystemRoot || 'C:\\Windows';
      file = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      // The dialog needs a shown TopMost owner form: without an owner, Windows
      // foreground-lock rules open it BEHIND the browser with no taskbar entry,
      // so the user never sees it. The 1x1 transparent owner forces it on top.
      sargs = ['-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-STA', '-Command',
        "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Windows.Forms; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; [System.Windows.Forms.Application]::EnableVisualStyles(); $f = New-Object System.Windows.Forms.Form; $f.TopMost = $true; $f.StartPosition = 'CenterScreen'; $f.FormBorderStyle = 'None'; $f.Width = 1; $f.Height = 1; $f.Opacity = 0; $f.ShowInTaskbar = $true; $f.Text = 'Select project folder'; $f.Show(); $f.Activate(); $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = 'Select project folder'; $d.ShowNewFolderButton = $true; try { if ($d.ShowDialog($f) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) } else { exit 2 } } finally { $d.Dispose(); $f.Close(); $f.Dispose() }"];
    } else if (process.platform === 'darwin') {
      file = 'osascript';
      sargs = ['-e', 'POSIX path of (choose folder with prompt "Select project folder")'];
    } else {
      file = 'zenity';
      sargs = ['--file-selection', '--directory', '--title=Select project folder'];
    }
    const child = spawn(file, sargs, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    activePicker = child;
    let settled = false, timedOut = false, aborted = false, out = '', err = '';
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (activePicker === child) activePicker = null;
      resolve(result);
    };
    const killChild = () => { try { child.kill(); } catch {} };
    const onAbort = () => { aborted = true; killChild(); finish({ status: 'cancelled', path: null }); };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout.on('data', d => { out += d.toString('utf8'); });
    child.stderr.on('data', d => { if (err.length < 8192) err += d.toString('utf8'); });
    const timer = setTimeout(() => { timedOut = true; killChild(); finish({ status: 'timeout', path: null }); }, timeoutMs);
    child.on('error', e => finish({ status: 'error', path: null, error: e.message }));
    child.on('close', (code) => {
      if (timedOut || aborted) return;
      const picked = out.trim();
      if (code === 0 && picked) return finish({ status: 'ok', path: picked });
      const isCancel =
        (process.platform === 'win32' && (code === 2 || (code === 0 && !picked && !err.trim()))) ||
        (process.platform === 'darwin' && code === 1 && err.includes('-128')) ||
        (process.platform !== 'win32' && process.platform !== 'darwin' && code === 1);
      if (isCancel) return finish({ status: 'cancelled', path: null });
      const detail = err.trim() || `Picker exited with code ${code}`;
      console.error('[pick-folder] failed:', detail);
      finish({ status: 'error', path: null, error: detail });
    });
  });
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function readBody(req, maxBytes = 10_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', chunk => {
      bytes += chunk.length;
      if (bytes <= maxBytes) {
        chunks.push(chunk);
      } else if (bytes - chunk.length <= maxBytes) {
        chunks.length = 0;
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('aborted', () => reject(new Error('Request aborted')));
    req.on('error', reject);
  });
}
const PUBLIC_PATHS = new Set([
  '/.well-known/oauth-authorization-server',
  '/.well-known/openid-configuration',
  '/.well-known/oauth-protected-resource',
  '/oauth/register',
  '/oauth/authorize',
  '/oauth/token'
]);
function isPublicPath(p) {
  return PUBLIC_PATHS.has(p) || p.startsWith('/.well-known/oauth-protected-resource/');
}
function bearerOf(req, url) {
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7)
    : (req.headers['x-easy-mcp-token'] || url.searchParams.get('token') || req._pathToken || '');
}
function authorized(req, url) {
  if (!TOKEN) return false; // fail closed
  const given = bearerOf(req, url);
  if (!given) return false;
  if (safeEqual(given, TOKEN)) return true;
  const sid = url.searchParams.get('sessionId');
  const sse = sid && sseSessions.get(sid);
  if (sse && url.pathname === sse.postPath && safeEqual(given, sse.token)) return true;
  const rec = oauthTokens.get(sha256hex(given));
  return !!(rec && rec.type === 'access' && (!rec.exp || rec.exp > Date.now()));
}
// Dashboard control plane: loopback Host + no tunnel/proxy headers. (Both
// cloudflared and Tailscale Funnel proxy from 127.0.0.1, so the socket IP
// alone cannot tell local from remote — Host + proxy headers can.)
function isLoopbackHost(host) {
  const h = String(host || '').toLowerCase();
  const port = server.address()?.port ?? PORT;
  return h === `127.0.0.1:${port}` || h === `localhost:${port}` || h === `[::1]:${port}` || h === '127.0.0.1' || h === 'localhost' || h === '[::1]';
}
function hasTunnelHeaders(req) {
  const h = req.headers;
  return !!(h['cf-connecting-ip'] || h['cf-ray'] || h['x-forwarded-proto'] || h['x-forwarded-for'] || h['x-forwarded-host'] || h['forwarded'] || h['tailscale-user-login']);
}
function isLocalAdminRequest(req) {
  return isLoopbackHost(req.headers.host) && !hasTunnelHeaders(req);
}
function hostAllowed(req) {
  if (tunnelMode === 'none' && !publicUrl && hasTunnelHeaders(req)) return false;
  if (isLoopbackHost(req.headers.host)) return true;
  if (publicUrl) {
    try { return String(req.headers.host || '').toLowerCase() === new URL(publicUrl).host.toLowerCase(); } catch {}
  }
  return false;
}

function originAllowed(req) {
  const { origin, host } = req.headers;
  if (origin === undefined) return true;
  if (!origin || origin === 'null') return false;
  if (publicUrl) {
    try { if (origin === new URL(publicUrl).origin) return true; } catch {}
  }
  if (isLoopbackHost(host) && origin === 'http://' + host) return true;
  return (process.env.EASY_MCP_ALLOWED_ORIGINS || '').split(',').map(value => value.trim()).includes(origin);
}
function accepts(req, mediaType) {
  return (req.headers.accept || '*/*').split(',').some(value => {
    const [type, ...parameters] = value.toLowerCase().split(';').map(part => part.trim());
    return (type === mediaType || type === '*/*' || type === mediaType.split('/')[0] + '/*') &&
      !parameters.some(param => /^q\s*=\s*0(?:\.0*)?$/.test(param));
  });
}
function accepted(res) {
  res.writeHead(202);
  res.end();
}
function methodNotAllowed(res, allow) {
  res.writeHead(405, { Allow: allow });
  res.end();
}
function sessionOwner(req, url) {
  const credential = bearerOf(req, url);
  const hash = sha256hex(credential);
  const oauth = oauthTokens.get(hash);
  // OAuth clients can refresh their access token independently of MCP.
  return oauth?.type === 'access' ? 'oauth:' + oauth.clientId : hash;
}

function openLegacySse(req, res, url) {
  if (sseSessions.size >= MAX_MCP_SESSIONS) {
    return sendJson(res, 503, rpcError(null, -32000, 'SSE session limit reached'));
  }
  const id = crypto.randomBytes(16).toString('hex');
  const token = crypto.randomBytes(16).toString('hex');
  const postPath = url.pathname === '/mcp' ? '/mcp' : '/messages';
  const session = { res, token, postPath, owner: sessionOwner(req, url) };
  sseSessions.set(id, session);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no'
  });
  // A relative endpoint preserves the original scheme and host behind proxies.
  res.write(`: ${' '.repeat(4096)}\n\nevent: endpoint\ndata: ${postPath}?sessionId=${id}&token=${token}\n\n`);
  const ping = setInterval(() => {
    if (res.writableNeedDrain) return res.destroy();
    res.write(': ping\n\n');
  }, 20_000);
  res.once('close', () => {
    clearInterval(ping);
    sseSessions.delete(id);
    for (const call of session.calls?.values() || []) call.abort();
  });
}
async function postLegacySse(req, res, url, msg) {
  const session = sseSessions.get(url.searchParams.get('sessionId'));
  if (!session || session.postPath !== url.pathname ||
      (!safeEqual(bearerOf(req, url), session.token) && session.owner !== sessionOwner(req, url))) {
    return sendJson(res, 404, rpcError(msg?.id, -32001, 'SSE session not found'));
  }
  const out = await handleRpc(msg, session, { legacySse: true });
  if (out && !session.res.destroyed && !session.res.writableEnded) {
    session.res.write(`event: message\ndata: ${JSON.stringify(out)}\n\n`);
  }
  return accepted(res);
}

function validNameHeader(value, expected) {
  if (!value || typeof expected !== 'string') return false;
  const encoded = /^=\?base64\?([A-Za-z0-9+/]+={0,2})\?=$/.exec(value);
  if (!encoded) return /^[ -~]+$/.test(value) && value === expected;
  return Buffer.from(expected, 'utf8').toString('base64') === encoded[1];
}
async function postModernMcp(req, res, msg, versionHeader, version) {
  const id = msg?.id;
  if (!isRpcMessage(msg)) return sendJson(res, 400, rpcError(id, -32600, 'Invalid Request'));
  if (id === undefined) return accepted(res);
  const { method, params } = msg;
  const namedMethods = { 'tools/call': 'name', 'resources/read': 'uri', 'prompts/get': 'name' };
  const nameField = Object.hasOwn(namedMethods, method) && namedMethods[method];
  if (typeof version !== 'string' || versionHeader !== version || req.headers['mcp-method'] !== method ||
      (nameField && !validNameHeader(req.headers['mcp-name'], params?.[nameField]))) {
    return sendJson(res, 400, rpcError(id, -32020, 'Missing or mismatched MCP request headers'));
  }
  if (version !== MODERN_VERSION) {
    return sendJson(res, 400, rpcError(id, -32022, 'Unsupported protocol version', {
      supported: [MODERN_VERSION], requested: version
    }));
  }
  const meta = params._meta;
  if (!isRpcObject(meta[MCP_META + 'clientCapabilities']) ||
      (meta[MCP_META + 'clientInfo'] !== undefined && !validImplementation(meta[MCP_META + 'clientInfo']))) {
    return sendJson(res, 400, rpcError(id, -32602, 'Invalid MCP request metadata'));
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  res.once('close', abort);
  try {
    const out = await handleRpc(msg, null, { modern: true, signal: controller.signal });
    if (out && !res.destroyed) return sendJson(res, out.error?.code === -32601 ? 404 : 200, out);
  } finally {
    res.off('close', abort);
  }
}
function getMcpSession(req, url) {
  const id = req.headers['mcp-session-id'];
  const session = mcpSessions.get(id);
  if (!session || session.owner !== sessionOwner(req, url)) return undefined;
  if (Date.now() - session.lastUsed >= SESSION_IDLE_MS) {
    closeMcpSession(id, session);
    return undefined;
  }
  return session;
}
function sessionError(res, sessionId, id) {
  if (sessionId !== undefined) return sendJson(res, 404, rpcError(id, -32001, 'Session not found'));
  return sendJson(res, 400, rpcError(id, -32600, 'Mcp-Session-Id required'));
}
async function postMcp(req, res, url) {
  const type = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') {
    return sendJson(res, 415, rpcError(null, -32600, 'Content-Type must be application/json'));
  }
  const raw = await readBody(req);
  let msg;
  try { msg = JSON.parse(raw); } catch {
    return sendJson(res, 400, rpcError(null, -32700, 'Parse error'));
  }
  if (url.pathname === '/messages' || url.searchParams.has('sessionId')) {
    return postLegacySse(req, res, url, msg);
  }
  if (!accepts(req, 'application/json') || !accepts(req, 'text/event-stream')) {
    return sendJson(res, 406, rpcError(msg?.id, -32600, 'Accept must allow application/json and text/event-stream'));
  }
  const sessionId = req.headers['mcp-session-id'];
  const versionHeader = req.headers['mcp-protocol-version'];
  const modernVersion = msg?.params?._meta?.[MCP_META + 'protocolVersion'];
  if (modernVersion !== undefined || versionHeader === MODERN_VERSION) {
    return postModernMcp(req, res, msg, versionHeader, modernVersion);
  }
  const session = getMcpSession(req, url);
  if (sessionId !== undefined && !session) return sessionError(res, sessionId, msg?.id);
  if (versionHeader !== undefined && (!STREAMABLE_VERSIONS.includes(versionHeader) ||
      (session && session.version !== versionHeader))) {
    return sendJson(res, 400, rpcError(msg?.id, -32600, 'Invalid MCP-Protocol-Version'));
  }
  if (Array.isArray(msg)) {
    // Batching was removed after Streamable HTTP's first revision.
    if (session?.version !== '2025-03-26' || !msg.length || msg.some(item => item?.method === 'initialize')) {
      return sendJson(res, 400, rpcError(null, -32600, 'Invalid JSON-RPC batch'));
    }
    session.lastUsed = Date.now();
    const replies = [];
    for (const item of msg) {
      const reply = await handleRpc(item, session);
      if (reply) replies.push(reply);
    }
    return replies.length ? sendJson(res, 200, replies) : accepted(res);
  }
  if (!isRpcMessage(msg)) return sendJson(res, 400, rpcError(msg?.id, -32600, 'Invalid Request'));
  if (!session && (msg.method !== 'initialize' || msg.id === undefined)) {
    return sessionError(res, sessionId, msg.id);
  }
  const state = session || { owner: sessionOwner(req, url) };
  const out = await handleRpc(msg, state);
  state.lastUsed = Date.now();
  if (!session && out.result) {
    pruneMcpSessions();
    if (mcpSessions.size >= MAX_MCP_SESSIONS) {
      return sendJson(res, 503, rpcError(msg.id, -32000, 'MCP session limit reached'));
    }
    const id = crypto.randomBytes(16).toString('hex');
    mcpSessions.set(id, state);
    res.setHeader('Mcp-Session-Id', id);
  }
  return out ? sendJson(res, 200, out) : accepted(res);
}

function dashboardData(knownCatalog) {
  const tools = toolList();
  return {
    status: 'online',
    version: '2.3.1',
    project: projectRoot,
    recentProjects,
    readOnly: READ_ONLY,
    disableShell: DISABLE_SHELL,
    skipJail: SKIP_JAIL,
    toolsCount: tools.length,
    toolNames: tools.map(t => t.name),
    tools: knownCatalog === (SKIP_JAIL ? 'unrestricted' : 'jailed') ? undefined : tools,
    localMcpUrl: `http://127.0.0.1:${PORT}/mcp/${encodeURIComponent(TOKEN)}`,
    mcpSessions: mcpSessions.size,
    sseSessions: sseSessions.size,
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    startedAt: new Date(startedAt).toISOString(),
    totalCalls,
    totalErrors,
    jobs: [...jobs.values()].map(j => ({ id: j.id, command: j.command, status: j.status, startedAt: j.startedAt })),
    publicUrl: publicUrl || null,
    tunnelMode,
    tunnelError: tunnelError || null,
    mcpUrl: publicUrl ? `${publicUrl}/mcp${TOKEN ? '/' + encodeURIComponent(TOKEN) : ''}` : null,
    dashboardUrl: `http://127.0.0.1:${PORT}/`,
    recentCalls
  };
}

const DASHBOARD_HTML = fs.readFileSync(path.join(__dirname, 'dashboard.html'), 'utf8').replace('__EASY_MCP_ADMIN__', ADMIN_SECRET);

// OAuth client/token stores (persisted with hashed secrets — the master
// TOKEN is never handed out by /oauth/register or /oauth/token anymore).
const oauthClientsFile = path.join(easyMcpHome, 'oauth-clients.json');
const oauthTokensFile = path.join(easyMcpHome, 'oauth-tokens.json');
function loadOAuthStore(file) {
  try { return new Map(Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')))); }
  catch (error) {
    if (error.code === 'ENOENT') return new Map();
    throw new Error('Cannot read ' + path.basename(file) + '. Check the file before restarting.');
  }
}
const oauthClients = loadOAuthStore(oauthClientsFile); // client_id -> { secretHash, redirect_uris, authMethod, createdAt }
const oauthTokens = loadOAuthStore(oauthTokensFile);   // sha256(token) -> { type, clientId, exp, createdAt }
function pruneOAuthClients() {
  if (oauthClients.size <= 100) return;
  const paired = new Set([...oauthTokens.values()].map(record => record.clientId));
  const candidates = [...oauthClients.entries()].filter(([id]) => !paired.has(id));
  candidates.sort((a, b) => (a[1].createdAt || 0) - (b[1].createdAt || 0));
  for (const [id] of candidates.slice(0, Math.max(0, candidates.length - 100))) oauthClients.delete(id);
}
const registerHits = [];
function registerRateOk() {
  const now = Date.now();
  while (registerHits.length && registerHits[0] < now - 60000) registerHits.shift();
  if (registerHits.length >= 20) return false;
  registerHits.push(now);
  return true;
}
function validRedirectUri(u) {
  try {
    const x = new URL(String(u));
    if (x.protocol === 'https:') return true;
    return x.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(x.hostname);
  } catch { return false; }
}
let pairingCode = '';
let pairingExpires = 0;
const PAIRING_HTML = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Approve connection · Fast MCP</title>
<style>:root{color-scheme:light dark;font:16px/1.5 system-ui}body{max-width:30rem;margin:12vh auto;padding:24px}header{font-weight:650;border-bottom:1px solid gray;padding-bottom:16px}h1{font-size:28px;letter-spacing:-.04em}input,button{font:inherit;padding:10px;border-radius:4px}input{box-sizing:border-box;width:100%;margin:6px 0 18px}button{cursor:pointer}</style>
<header>Fast MCP</header><h1>Approve this connection</h1><p>The client returning to <strong>__DESTINATION__</strong> will be able to use the tools enabled for your project. To grant access, copy a pairing code from your local Fast MCP dashboard.</p>
<form method="post"><label>Pairing code<input autofocus required type="password" name="pairing" autocomplete="off"></label><button>Approve connection</button></form></html>`;
const oauthCodes = new Map(); // code -> { exp, challenge, method, clientId, redirectUri }
const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://127.0.0.1'); }
  catch { return sendJson(res, 400, { error: 'Invalid request URL' }); }
  // Token-in-path form: /mcp/<token> (one-paste link, no '?' for strict URL fields)
  const pathTokenMatch = url.pathname.match(/^\/mcp\/([^/]+)$/);
  if (pathTokenMatch) {
    try { req._pathToken = decodeURIComponent(pathTokenMatch[1]); }
    catch { return sendJson(res, 400, { error: 'Invalid token path' }); }
    url.pathname = '/mcp';
  }

  // Browser-to-localhost hardening: block Private Network Access preflights,
  // DNS-rebinding Host headers, and cross-site form/fetch posts to loopback.
  if (req.headers['access-control-request-private-network'] === 'true') { res.writeHead(403); return res.end(); }
  if (!hostAllowed(req)) { res.writeHead(403); return res.end(); }
  if (isLoopbackHost(req.headers.host) && req.method !== 'GET' && req.method !== 'HEAD' && req.headers['sec-fetch-site'] === 'cross-site') { res.writeHead(403); return res.end(); }

  // CORS only where web MCP clients need it — never on /oauth/* or /api/*,
  // and never a reflected origin (that let any website read responses).
  const isMcpRoute = ['/mcp', '/sse', '/messages'].includes(url.pathname);
  if (isMcpRoute && !originAllowed(req)) { res.writeHead(403); return res.end(); }
  const corsPath = isMcpRoute || url.pathname.startsWith('/.well-known/');
  if (corsPath) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, DELETE, HEAD');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id, x-easy-mcp-token, mcp-protocol-version, mcp-method, mcp-name, *');
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, *');
    res.setHeader('Access-Control-Max-Age', '86400');
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  try {
    const isAdminRoute = url.pathname === '/' || url.pathname === '/dashboard' || url.pathname.startsWith('/api/');
    if (isAdminRoute) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Frame-Options', 'DENY');
      // Dashboard control plane: local browser only — never through the
      // tunnel, never with an MCP/OAuth token.
      if (!isLocalAdminRequest(req)) return sendJson(res, 404, { error: 'Not found' });
      if (url.pathname.startsWith('/api/') && !safeEqual(req.headers['x-easy-mcp-admin'] || '', ADMIN_SECRET)) {
        return sendJson(res, 401, { error: 'Unauthorized' });
      }
    } else if (!isPublicPath(url.pathname) && !authorized(req, url)) {
      if (url.pathname === '/mcp') {
        const base = publicUrl || `http://${req.headers.host || '127.0.0.1:' + PORT}`;
        res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`);
      }
      return sendJson(res, 401, { error: 'Unauthorized' });
    }

    if (url.pathname === '/.well-known/oauth-authorization-server' || url.pathname === '/.well-known/openid-configuration') {
      const base = publicUrl || `http://${req.headers.host || '127.0.0.1:' + PORT}`;
      return sendJson(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth/token`,
        registration_endpoint: `${base}/oauth/register`,
        scopes_supported: ['mcp', 'mcp:read', 'mcp:write'],
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256', 'plain'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'none']
      });
    }

    if (url.pathname === '/.well-known/oauth-protected-resource') {
      const base = publicUrl || `http://${req.headers.host || '127.0.0.1:' + PORT}`;
      return sendJson(res, 200, {
        resource: `${base}/mcp`,
        authorization_servers: [base],
        bearer_methods_supported: ['header']
      });
    }

    if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
      const base = publicUrl || `http://${req.headers.host || '127.0.0.1:' + PORT}`;
      const suffix = url.pathname.slice('/.well-known/oauth-protected-resource'.length) || '/mcp';
      return sendJson(res, 200, {
        resource: `${base}${suffix}`,
        authorization_servers: [base],
        bearer_methods_supported: ['header'],
        scopes_supported: ['mcp']
      });
    }

    if (url.pathname === '/oauth/register' && req.method === 'POST') {
      if (!registerRateOk()) return sendJson(res, 429, { error: 'rate_limited', error_description: 'Too many registrations, try again in a minute' });
      let meta = {};
      try { meta = JSON.parse(await readBody(req, 65536) || '{}'); } catch {}
      const rawUris = Array.isArray(meta.redirect_uris) ? meta.redirect_uris : [];
      const redirectUris = rawUris.filter(u => validRedirectUri(u));
      if (rawUris.length && !redirectUris.length) {
        return sendJson(res, 400, { error: 'invalid_redirect_uri', error_description: 'redirect_uris must be https (or http loopback)' });
      }
      const authMethod = ['none', 'client_secret_post', 'client_secret_basic'].includes(meta.token_endpoint_auth_method) ? meta.token_endpoint_auth_method : 'client_secret_post';
      const clientId = 'mcp_' + crypto.randomBytes(16).toString('hex');
      const clientSecret = authMethod === 'none' ? '' : crypto.randomBytes(32).toString('hex');
      oauthClients.set(clientId, { secretHash: clientSecret ? sha256hex(clientSecret) : '', redirect_uris: redirectUris, authMethod, createdAt: Date.now() });
      pruneOAuthClients();
      writePrivateFile(oauthClientsFile, JSON.stringify(Object.fromEntries(oauthClients)));
      const out = {
        client_id: clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_secret_expires_at: 0,
        redirect_uris: redirectUris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: authMethod,
        scope: 'mcp'
      };
      if (clientSecret) out.client_secret = clientSecret;
      return sendJson(res, 201, out);
    }

    if (req.method === 'POST' && url.pathname === '/api/connection-code') {
      pairingCode = crypto.randomBytes(16).toString('hex');
      pairingExpires = Date.now() + 300000;
      return sendJson(res, 200, { code: pairingCode });
    }

    if (url.pathname === '/oauth/authorize') {
      const redirectUri = url.searchParams.get('redirect_uri');
      const state = url.searchParams.get('state') || '';
      const clientId = url.searchParams.get('client_id') || '';
      const client = oauthClients.get(clientId);
      if (redirectUri) {
        if (!client) return sendJson(res, 400, { error: 'invalid_client', error_description: 'Unknown client_id — register first' });
        if (url.searchParams.get('response_type') !== 'code') return sendJson(res, 400, { error: 'unsupported_response_type' });
        const challenge = url.searchParams.get('code_challenge') || '';
        if (!challenge && client.authMethod === 'none') return sendJson(res, 400, { error: 'invalid_request', error_description: 'code_challenge (PKCE) is required for public clients' });
        const uriOk = client.redirect_uris.length ? client.redirect_uris.includes(redirectUri) : validRedirectUri(redirectUri);
        if (!uriOk) return sendJson(res, 400, { error: 'invalid_redirect_uri' });
        if (req.method === 'GET') {
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
            'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'"
          });
          const destination = new URL(redirectUri).origin.replace(/[&<>"']/g, character => '&#' + character.charCodeAt(0) + ';');
          return res.end(PAIRING_HTML.replace('__DESTINATION__', () => destination));
        }
        if (req.method !== 'POST') return sendJson(res, 405, {error:'invalid_request'});
        const approval = new URLSearchParams(await readBody(req, 2048)).get('pairing');
        if (Date.now() >= pairingExpires || !safeEqual(approval, pairingCode))
          return sendJson(res, 403, {error:'access_denied', error_description:'Copy a fresh pairing code from the local dashboard, then go back and try again.'});
        pairingCode = '';
        pairingExpires = 0;
        const code = crypto.randomBytes(32).toString('hex');
        oauthCodes.set(code, {
          exp: Date.now() + 600000,
          challenge,
          method: url.searchParams.get('code_challenge_method') || 'S256',
          clientId,
          redirectUri
        });
        if (oauthCodes.size > 100) { for (const [k, v] of oauthCodes) { if (v.exp < Date.now()) oauthCodes.delete(k); } }
        const target = new URL(redirectUri);
        target.searchParams.set('code', code);
        if (state) target.searchParams.set('state', state);
        const issBase = publicUrl || `http://${req.headers.host || '127.0.0.1:' + PORT}`;
        target.searchParams.set('iss', issBase);
        res.writeHead(302, { Location: target.toString() });
        return res.end();
      }
      return sendJson(res, 200, { status: 'authorized' });
    }

    if (url.pathname === '/oauth/token' && req.method === 'POST') {
      const raw = await readBody(req, 65536);
      const form = new URLSearchParams(raw);
      let secret = form.get('client_secret') || '';
      let clientId = form.get('client_id') || '';
      const basic = req.headers.authorization || '';
      if (basic.startsWith('Basic ')) {
        try {
          const [id, ...rest] = Buffer.from(basic.slice(6), 'base64').toString().split(':');
          if (!clientId) clientId = id;
          if (!secret) secret = rest.join(':');
        } catch {}
      }
      const grantType = form.get('grant_type') || 'authorization_code';
      const mintTokens = (cid, keepRefresh) => {
        for (const [key, record] of oauthTokens) if (record.exp && record.exp <= Date.now()) oauthTokens.delete(key);
        const access = 'emcp_at_' + crypto.randomBytes(32).toString('hex');
        oauthTokens.set(sha256hex(access), { type: 'access', clientId: cid, exp: Date.now() + 86400000, createdAt: Date.now() });
        let refresh = keepRefresh;
        if (!refresh) {
          refresh = 'emcp_rt_' + crypto.randomBytes(32).toString('hex');
          oauthTokens.set(sha256hex(refresh), { type: 'refresh', clientId: cid, exp: 0, createdAt: Date.now() });
        }
        writePrivateFile(oauthTokensFile, JSON.stringify(Object.fromEntries(oauthTokens)));
        return { access_token: access, token_type: 'Bearer', expires_in: 86400, refresh_token: refresh, scope: 'mcp' };
      };
      if (grantType === 'refresh_token') {
        const rt = form.get('refresh_token') || '';
        // Legacy: connections made before this patch hold the master token as
        // their refresh token. Accept it (it already grants /mcp access) and
        // hand back an opaque access token, keeping the same refresh token.
        if (rt && safeEqual(rt, TOKEN)) return sendJson(res, 200, mintTokens(clientId || 'legacy', TOKEN));
        const rec = oauthTokens.get(sha256hex(rt));
        if (!rec || rec.type !== 'refresh') {
          return sendJson(res, 401, { error: 'invalid_grant', error_description: 'Unknown refresh token' });
        }
        const client = oauthClients.get(rec.clientId);
        if (!client || (clientId && clientId !== rec.clientId)) return sendJson(res, 401, { error: 'invalid_client' });
        if (client.authMethod !== 'none' && !safeEqual(sha256hex(secret), client.secretHash)) {
          return sendJson(res, 401, { error: 'invalid_client', error_description: 'Client secret mismatch' });
        }
        return sendJson(res, 200, mintTokens(rec.clientId, rt)); // non-rotating refresh token
      }
      const code = form.get('code') || '';
      if (grantType !== 'authorization_code') return sendJson(res, 400, {error: 'unsupported_grant_type'});
      const rec = oauthCodes.get(code);
      if (code) oauthCodes.delete(code); // single-use
      if (!rec || rec.exp < Date.now()) {
        return sendJson(res, 401, { error: 'invalid_grant', error_description: 'Unknown or expired code' });
      }
      if (clientId && rec.clientId !== clientId) {
        return sendJson(res, 401, { error: 'invalid_grant', error_description: 'Code was issued to another client' });
      }
      const redirectUri = form.get('redirect_uri') || '';
      if (redirectUri && rec.redirectUri && redirectUri !== rec.redirectUri) {
        return sendJson(res, 401, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
      }
      let pkceOk = !rec.challenge;
      if (rec.challenge) {
        const verifier = form.get('code_verifier') || '';
        pkceOk = !!verifier && safeEqual(rec.method === 'plain' ? verifier : crypto.createHash('sha256').update(verifier).digest('base64url'), rec.challenge);
      }
      const client = oauthClients.get(rec.clientId);
      let secretOk = client?.authMethod === 'none';
      if (client && client.authMethod !== 'none') secretOk = safeEqual(sha256hex(secret), client.secretHash);
      if (!pkceOk || !secretOk) {
        return sendJson(res, 401, { error: 'invalid_client', error_description: 'PKCE verifier or client secret mismatch' });
      }
      return sendJson(res, 200, mintTokens(rec.clientId, ''));
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/dashboard')) {
      // no-store: the page embeds a per-process admin secret; a cached copy
      // from a previous run would silently break every dashboard action.
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(DASHBOARD_HTML);
    }
    if (req.method === 'GET' && url.pathname === '/api/dashboard') {
      return sendJson(res, 200, dashboardData(url.searchParams.get('catalog')));
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      const d = dashboardData();
      return sendJson(res, 200, { status: d.status, project: d.project, toolsCount: d.toolsCount, sseSessions: d.sseSessions, uptimeSec: d.uptimeSec });
    }
    if (req.method === 'POST' && url.pathname === '/api/set-project') {
      const { path: p } = JSON.parse(await readBody(req) || '{}');
      try { setProject(p); return sendJson(res, 200, { success: true, project: projectRoot }); }
      catch (err) { return sendJson(res, 400, { success: false, error: err.message }); }
    }
    if (req.method === 'POST' && url.pathname === '/api/pick-folder') {
      const ac = new AbortController();
      res.on('close', () => { if (!res.writableEnded) ac.abort(); });
      const result = await pickFolderNative({ signal: ac.signal });
      if (result.status === 'ok') {
        try { setProject(result.path); return sendJson(res, 200, { success: true, status: 'ok', project: projectRoot }); }
        catch (err) { return sendJson(res, 400, { success: false, status: 'error', error: err.message }); }
      }
      return sendJson(res, 200, { success: false, status: result.status, error: result.error || null });
    }
    if (req.method === 'POST' && url.pathname === '/api/set-tunnel') {
      const { mode } = JSON.parse(await readBody(req) || '{}');
      try {
        await setTunnel(mode);
        return sendJson(res, 200, { success: !tunnelError, tunnelMode, publicUrl: publicUrl || null, error: tunnelError || null });
      } catch (err) {
        return sendJson(res, 200, { success: false, tunnelMode, error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/set-public-url') {
      const { url: u } = JSON.parse(await readBody(req) || '{}');
      const clean = String(u || '').trim().replace(/\/+$/, '');
      if (!/^https:\/\//.test(clean)) return sendJson(res, 400, { success: false, error: 'url must be https://...' });
      publicUrl = clean;
      return sendJson(res, 200, { success: true, publicUrl });
    }
    if (req.method === 'GET' && url.pathname === '/api/settings') {
      return sendJson(res, 200, { readOnly: READ_ONLY, disableShell: DISABLE_SHELL, skipJail: SKIP_JAIL });
    }
    if (req.method === 'POST' && url.pathname === '/api/settings') {
      const body = JSON.parse(await readBody(req) || '{}');
      if (typeof body.readOnly === 'boolean') READ_ONLY = body.readOnly;
      if (typeof body.disableShell === 'boolean') DISABLE_SHELL = body.disableShell;
      if (typeof body.skipJail === 'boolean') SKIP_JAIL = body.skipJail;
      return sendJson(res, 200, { success: true, readOnly: READ_ONLY, disableShell: DISABLE_SHELL, skipJail: SKIP_JAIL });
    }
    if (req.method === 'POST' && url.pathname === '/api/stop-job') {
      const { id } = JSON.parse(await readBody(req) || '{}');
      const job = jobs.get(id);
      if (!job) return sendJson(res, 404, { success: false, error: 'Unknown job' });
      if (job.status !== 'running') return sendJson(res, 409, { success: false, error: 'Job already finished' });
      killJob(job);
      job.status = 'stopped';
      return sendJson(res, 200, { success: true });
    }
    if (req.method === 'POST' && url.pathname === '/call') {
      const { name, arguments: toolArgs } = JSON.parse(await readBody(req) || '{}');
      try { return sendJson(res, 200, { success: true, result: await callTool(name, toolArgs) }); }
      catch (err) { return sendJson(res, 400, { success: false, error: err.message }); }
    }
    if (isMcpRoute) {
      if (req.method === 'POST' && url.pathname !== '/sse') return await postMcp(req, res, url);
      if (req.method === 'GET' && url.pathname === '/sse') return openLegacySse(req, res, url);
      if (url.pathname === '/mcp') {
        const sessionId = req.headers['mcp-session-id'];
        const version = req.headers['mcp-protocol-version'];
        if (version === MODERN_VERSION) return methodNotAllowed(res, 'POST');
        if (req.method === 'DELETE' || (req.method === 'GET' && sessionId !== undefined)) {
          const session = getMcpSession(req, url);
          if (!session) return sessionError(res, sessionId, null);
          if (version !== undefined && version !== session.version) {
            return sendJson(res, 400, rpcError(null, -32600, 'Invalid MCP-Protocol-Version'));
          }
          if (req.method === 'GET') return methodNotAllowed(res, 'POST, DELETE');
          closeMcpSession(sessionId, session);
          return res.writeHead(200).end();
        }
        if (req.method === 'GET' && version === undefined) {
          // The original SSE transport still accepts a versionless GET.
          if ((req.headers.accept || '').includes('text/event-stream') && accepts(req, 'text/event-stream')) {
            return openLegacySse(req, res, url);
          }
          // A plain GET remains available to URL validators.
          return sendJson(res, 200, {
            status: 'online', service: MCP_SERVER.name, protocolVersion: STREAMABLE_VERSIONS[0],
            toolsCount: TOOLS.length, tools: TOOLS.map(t => t.name)
          });
        }
        if (req.method === 'GET' && !STREAMABLE_VERSIONS.includes(version)) {
          return sendJson(res, 400, rpcError(null, -32600, 'Invalid MCP-Protocol-Version'));
        }
        return methodNotAllowed(res, 'GET, POST, DELETE');
      }
      return methodNotAllowed(res, url.pathname === '/sse' ? 'GET' : 'POST');
    }
    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    if (res.destroyed) return;
    if (res.headersSent) return res.destroy();
    return sendJson(res, err.status || 500, { error: err.message });
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use — Fast MCP may already be running. Stop the old instance or use --port <n>.`);
    process.exit(1);
  }
  throw err;
});
server.listen(PORT, '127.0.0.1', () => {
  PORT = server.address().port;
  console.log(`Fast MCP server on http://127.0.0.1:${server.address().port} — project: ${projectRoot}`);
  switchingTunnel = true;
  startTunnel(tunnelMode).catch(() => { tunnelError = 'Tunnel setup failed. Check network access and tunnel configuration.'; })
    .finally(() => { switchingTunnel = false; });
  if (SKIP_JAIL) console.log('WARNING: --dangerously-skip-jail is ON. The AI can access the whole machine.');
});

function shutdown() {
  for (const job of jobs.values()) killJob(job);
  for (const command of commands) killJob({ pid: command.pid });
  stopTunnel();
  server.close(() => process.exit(0));
  server.closeAllConnections?.();
  setTimeout(() => process.exit(0), 1000).unref();
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
module.exports = server;
