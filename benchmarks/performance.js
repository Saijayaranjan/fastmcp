#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');

const repo = path.resolve(__dirname, '..');
const baselineRef = process.env.BENCH_BASELINE || 'HEAD';
const rounds = Number(process.env.BENCH_ROUNDS || 5);
const directories = Number(process.env.BENCH_DIRS || 16);
const baselineOnly = process.argv.includes('--baseline-only');
assert(Number.isSafeInteger(rounds) && rounds > 0, 'BENCH_ROUNDS must be a positive integer');
assert(Number.isSafeInteger(directories) && directories >= 2, 'BENCH_DIRS must be an integer of at least 2');

const rpc = (method, params) => ({ jsonrpc: '2.0', id: 1, method, params });
const call = (name, args) => rpc('tools/call', { name, arguments: args });
const protocolVersion = '2025-03-26';
const initialize = rpc('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'easy-mcp-benchmark', version: '1' } });
const initialized = { jsonrpc: '2.0', method: 'notifications/initialized' };
const cases = [
  ['ping (persistent HTTP)', rpc('ping'), 160, 1],
  ['tools/list', rpc('tools/list'), 160, 1],
  ['read_file (128 KiB)', call('read_file', { path: 'large.txt' }), 64, 1],
  ['read_files (64 files)', call('read_files', {
    paths: Array.from({ length: 64 }, (_, i) => `rare/d${Math.floor(i / 32)}/f${i % 32}.txt`),
  }), 64, 1],
  ['write_file (128 KiB)', call('write_file', { path: 'output.txt', content: 'a'.repeat(128 * 1024) }), 64, 1],
  ['list_directory (32 entries)', call('list_directory', { path: 'rare/d0' }), 96, 1],
  ['search_files (first 200 hits)', call('search_files', { path: 'common', query: 'benchmark-hit' }), 48, 1],
  ['search_files (no hits)', call('search_files', { path: 'rare', query: 'benchmark-miss' }), 48, 1],
  ['search_files (8 in flight)', call('search_files', { path: 'rare', query: 'benchmark-miss' }), 48, 8],
];

function fixture(project) {
  fs.mkdirSync(project);
  const line = 'benchmark-hit ' + 'a'.repeat(113) + '\n';
  fs.writeFileSync(path.join(project, 'large.txt'), line.repeat(1024));
  for (const subtree of ['common', 'rare']) {
    for (let d = 0; d < directories; d++) {
      const folder = path.join(project, subtree, `d${d}`);
      fs.mkdirSync(folder, { recursive: true });
      for (let f = 0; f < 32; f++) fs.writeFileSync(path.join(folder, `f${f}.txt`), line.repeat(128));
    }
  }
  fs.writeFileSync(path.join(project, 'rare', 'binary'), Buffer.concat([Buffer.from([0]), Buffer.from('benchmark-miss')]));
  fs.writeFileSync(path.join(project, 'rare', 'oversized'), 'benchmark-miss' + 'a'.repeat(2 * 1024 * 1024));
  fs.writeFileSync(path.join(project, 'output.txt'), '');
}

async function availablePort() {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  return port;
}

function request(port, token, agent, message, sessionId) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(message);
    const headers = {
      Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
    };
    if (sessionId) {
      headers['Mcp-Session-Id'] = sessionId;
      headers['MCP-Protocol-Version'] = protocolVersion;
    }
    const req = http.request({
      hostname: '127.0.0.1', port, path: '/mcp', method: 'POST', agent, headers,
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const data = Buffer.concat(chunks).toString();
        try {
          assert.equal(res.statusCode, message.id === undefined ? 202 : 200, data);
          resolve({ result: data.length ? JSON.parse(data) : null, sessionId: res.headers['mcp-session-id'] });
        } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.setTimeout(30_000, () => req.destroy(new Error('Benchmark HTTP request timed out')));
    req.end(body);
  });
}

async function measure(send, message, count, concurrency) {
  const durations = [];
  const started = performance.now();
  await Promise.all(Array.from({ length: concurrency }, async (_, worker) => {
    for (let i = worker; i < count; i += concurrency) {
      const start = performance.now();
      await send(message);
      durations.push(performance.now() - start);
    }
  }));
  return { durations, elapsed: performance.now() - started };
}

function checkResponse(message, result) {
  assert.equal(result.id, message.id);
  assert.equal(result.error, undefined);
  if (message.method === 'tools/call') {
    assert.equal(result.result.isError, false, result.result.content[0].text);
    return result.result.content[0].text;
  }
  return result.result;
}

async function run(server, project, home, monitor, expected, aggregate) {
  const port = await availablePort();
  const token = randomBytes(24).toString('hex');
  fs.mkdirSync(home);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 8 });
  let nextId = 0;
  let sessionId;
  async function send(message) {
    const requestMessage = { ...message, id: ++nextId };
    const { result } = await request(port, token, agent, requestMessage, sessionId);
    return checkResponse(requestMessage, result);
  }
  async function connect() {
    const { result, sessionId: id } = await request(port, token, agent, initialize);
    assert.equal(checkResponse(initialize, result).protocolVersion, protocolVersion);
    assert(id, 'initialize must establish a session');
    await request(port, token, agent, initialized, id);
    return id;
  }
  const started = performance.now();
  const child = spawn(process.execPath, ['--require', monitor, server], {
    cwd: project,
    env: {
      ...process.env, HOME: home, USERPROFILE: home, EASY_MCP_PORT: String(port),
      EASY_MCP_PROJECT: project, EASY_MCP_TOKEN: token, EASY_MCP_TUNNEL: 'none',
      EASY_MCP_PUBLIC_URL: '', EASY_MCP_ENABLE_SHELL: '0', EASY_MCP_SKIP_JAIL: '0', EASY_MCP_READ_ONLY: '0',
    },
    stdio: ['ignore', 'pipe', 'inherit', 'ipc'],
  });
  const exited = new Promise(resolve => {
    child.once('close', resolve);
    child.once('error', resolve);
  });
  child.stdout.resume();
  try {
    for (;;) {
      try {
        sessionId = await connect();
        break;
      } catch (error) {
        if (error.code !== 'ECONNREFUSED' || performance.now() - started > 5000 || child.exitCode !== null) throw error;
        await delay(5);
      }
    }
    aggregate.startup.push(performance.now() - started);
    for (let i = 0; i < 24; i++) {
      const start = performance.now();
      await connect();
      aggregate.connections.push(performance.now() - start);
    }
    const before = await resourceSnapshot(child);

    for (const [name, message, count, concurrency] of cases) {
      const resultText = await send(message);
      if (name === 'search_files (first 200 hits)') assert.equal(resultText.split('\n').length, 200);
      if (message.params?.arguments?.query === 'benchmark-miss') assert.equal(resultText, 'No matches.');
      const digest = createHash('sha256').update(JSON.stringify(resultText)).digest('hex');
      if (expected.has(name)) assert.equal(digest, expected.get(name), `Response differs for ${name}`);
      else expected.set(name, digest);
      await measure(send, message, Math.min(8, count), concurrency);
      const { durations, elapsed } = await measure(send, message, count, concurrency);
      const result = aggregate.cases.get(name) || { durations: [], elapsed: 0 };
      result.durations.push(...durations);
      result.elapsed += elapsed;
      aggregate.cases.set(name, result);
    }
    const mixed = aggregate.mixedPing;
    const noHits = call('search_files', { path: 'rare', query: 'benchmark-miss' });
    for (let i = 0; i < 24; i++) {
      const scans = Array.from({ length: 7 }, () => send(noHits));
      const start = performance.now();
      await Promise.all([...scans, send(rpc('ping')).then(() => {
        mixed.push(performance.now() - start);
      })]);
    }
    const after = await resourceSnapshot(child);
    aggregate.cpuMs.push((after.userCPUTime + after.systemCPUTime - before.userCPUTime - before.systemCPUTime) / 1000);
    aggregate.peakRssMiB.push(after.maxRSS / 1024);

    // Every edit must survive concurrent access to the same file, and the
    // completed result must be immediately visible through a new request.
    const editPath = 'concurrent.txt';
    const markers = Array.from({ length: 32 }, (_, i) => `[old-${i}]`);
    const write = call('write_file', { path: editPath, content: markers.join('\n') });
    await send(write);
    await Promise.all(markers.map(async (old_text, i) => {
      const edit = call('edit_file', { path: editPath, old_text, new_text: `[new-${i}]` });
      await send(edit);
    }));
    const read = call('read_files', { paths: [editPath] });
    assert.equal(await send(read),
      `===== ${editPath} =====\n` + markers.map((_, i) => `[new-${i}]`).join('\n'));
  } finally {
    agent.destroy();
    child.kill();
    await exited;
  }
}

async function resourceSnapshot(child) {
  const response = Promise.race([
    once(child, 'message').then(([message]) => message),
    delay(5000, undefined, { ref: false }).then(() => { throw new Error('Benchmark resource sample timed out'); }),
  ]);
  child.send('resources');
  return response;
}

function percentile(samples, fraction) {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}

async function main() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-benchmark-')));
  try {
    const resolvedRef = execFileSync('git', ['rev-parse', '--verify', `${baselineRef}^{commit}`], { cwd: repo, encoding: 'utf8' }).trim();
    const baselineDir = path.join(root, 'baseline');
    fs.mkdirSync(baselineDir);
    const runtimeFiles = ['server.js', 'dashboard.html', 'package.json'];
    const baselineFiles = execFileSync('git', ['ls-tree', '--name-only', resolvedRef, '--', ...runtimeFiles], {
      cwd: repo, encoding: 'utf8',
    }).trim().split('\n');
    for (const file of baselineFiles) {
      fs.writeFileSync(path.join(baselineDir, file), execFileSync('git', ['show', `${resolvedRef}:${file}`], { cwd: repo }));
    }
    const project = path.join(root, 'project');
    fixture(project);
    const monitor = path.join(root, 'resources.js');
    fs.writeFileSync(monitor, "process.on('message', message => { if (message === 'resources') process.send(process.resourceUsage()); });\n");
    const build = (name, file) => ({
      name, file, startup: [], connections: [], mixedPing: [], cpuMs: [], peakRssMiB: [], cases: new Map(),
    });
    const builds = [build('baseline', path.join(baselineDir, 'server.js'))];
    if (!baselineOnly) {
      const candidateDir = path.join(root, 'working-tree');
      fs.mkdirSync(candidateDir);
      for (const file of runtimeFiles) {
        const source = path.join(repo, file);
        if (fs.existsSync(source)) fs.copyFileSync(source, path.join(candidateDir, file));
      }
      builds.push(build('working tree', path.join(candidateDir, 'server.js')));
    }

    const expected = new Map();
    for (let round = 0; round < rounds; round++) {
      const order = round % 2 === 0 ? builds : [...builds].reverse();
      for (const item of order) {
        await run(item.file, project, path.join(root, `${round}-${item.name}`), monitor, expected, item);
      }
    }
    console.log(`${resolvedRef} | Node ${process.version} | ${os.platform()} ${os.arch()} | ${rounds} rounds | ${directories * 32} text files per search subtree`);
    console.log('| Build | Workload | Requests | p50 ms | p95 ms | p99 ms | Requests/s |');
    console.log('| --- | --- | ---: | ---: | ---: | ---: | ---: |');
    const timings = durations => [0.5, 0.95, 0.99].map(fraction => percentile(durations, fraction).toFixed(2)).join(' | ');
    for (const { name, startup, connections, mixedPing, cases: results } of builds) {
      console.log(`| ${name} | Spawn to first session ready | ${startup.length} | ${timings(startup)} | — |`);
      console.log(`| ${name} | Warm MCP session handshake | ${connections.length} | ${timings(connections)} | — |`);
      for (const [workload, { durations, elapsed }] of results) {
        console.log(`| ${name} | ${workload} | ${durations.length} | ${timings(durations)} | ${(durations.length * 1000 / elapsed).toFixed(0)} |`);
      }
      console.log(`| ${name} | Ping queued with 7 scans | ${mixedPing.length} | ${timings(mixedPing)} | — |`);
    }
    console.log('\n| Build | Server CPU per sweep, p50 ms | Peak RSS, p50 MiB |');
    console.log('| --- | ---: | ---: |');
    for (const { name, cpuMs, peakRssMiB } of builds) {
      console.log(`| ${name} | ${percentile(cpuMs, 0.5).toFixed(2)} | ${percentile(peakRssMiB, 0.5).toFixed(2)} |`);
    }
    console.log('Response digests and concurrent edit checks passed.');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
