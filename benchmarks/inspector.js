'use strict';

const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { promisify } = require('node:util');
const run = promisify(execFile);

const repo = path.resolve(__dirname, '..');
const inspector = path.resolve(process.argv[2] || 'node_modules/.bin/mcp-inspector');
const baselineRef = process.argv[3] || 'HEAD';
const repeats = Number(process.argv[4] || '6');
const token = 'local-inspector-benchmark-token';
const fixture = 'Inspector read-only fixture.';

async function freePort() {
  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  return port;
}

async function waitForServer(child, port) {
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => finish(new Error('Server startup timed out')), 5000);
    let output = '';
    function finish(error) {
      clearTimeout(timeout);
      child.stdout.off('data', onData);
      child.off('exit', onExit);
      child.off('error', onError);
      child.stdout.resume();
      if (error) reject(error);
      else resolve();
    }
    const onError = error => finish(error);
    const onExit = code => finish(new Error('Server exited with code ' + code));
    function onData(chunk) {
      output += chunk;
      if (output.includes(`Fast MCP server on http://127.0.0.1:${port} `)) finish();
    }
    child.stdout.on('data', onData);
    child.once('exit', onExit);
    child.once('error', onError);
  });
}

async function trial(tmp, serverFile, era, operation) {
  const home = await fs.mkdtemp(path.join(tmp, 'home-'));
  const project = path.join(home, 'project');
  await fs.mkdir(project);
  await fs.writeFile(path.join(project, 'fixture.txt'), fixture + '\n');
  const port = await freePort();
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('EASY_MCP_') && !key.startsWith('MCP_'))),
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
    EASY_MCP_PORT: String(port), EASY_MCP_TOKEN: token, EASY_MCP_TUNNEL: 'none',
    EASY_MCP_PROJECT: project, EASY_MCP_READ_ONLY: '1'
  };
  const start = performance.now();
  const child = spawn(process.execPath, [serverFile], { cwd: home, env, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await waitForServer(child, port);
    const startup = performance.now() - start;
    const args = [
      inspector, '--cli', '--transport', 'http', '--protocol-era', era,
      '--server-url', `http://127.0.0.1:${port}/mcp`,
      '--header', 'Authorization: Bearer ' + token, '--quiet', '--format', 'json', '--method'
    ];
    const command = operation === 'list'
      ? [...args, 'tools/list']
      : [...args, 'tools/call', '--tool-name', 'read_file', '--tool-args-json', '{"path":"fixture.txt"}'];
    const startCli = performance.now();
    const invocation = await run(process.execPath, command, { cwd: home, env, timeout: 15000 });
    const total = performance.now() - start;
    const client = performance.now() - startCli;
    const result = JSON.parse(invocation.stdout).result;
    if (operation === 'list') {
      assert.ok(result.tools.some(tool => tool.name === 'read_file'));
    } else {
      assert.equal(Boolean(result.isError), false);
      assert.ok(result.content.some(block => block.type === 'text' && block.text.includes(fixture)));
    }
    return { startup, client, total };
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit');
      child.kill('SIGTERM');
      await exit;
    }
  }
}

function summary(samples) {
  return Object.fromEntries(Object.keys(samples[0]).map(key => {
    const values = samples.map(sample => sample[key]).sort((a, b) => a - b);
    const midpoint = Math.floor(values.length / 2);
    const median = values.length % 2 ? values[midpoint] : (values[midpoint - 1] + values[midpoint]) / 2;
    return [key, { median: Number(median.toFixed(1)), min: Number(values[0].toFixed(1)), max: Number(values.at(-1).toFixed(1)) }];
  }));
}

async function main() {
  assert.ok(Number.isInteger(repeats) && repeats > 0, 'Repeats must be a positive integer');
  const tmp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'easy-mcp-inspector-'));
  try {
    const { stdout } = await run('git', ['show', baselineRef + ':server.js'], { cwd: repo, maxBuffer: 5 * 1024 * 1024 });
    const baseline = path.join(tmp, 'server.js');
    await fs.writeFile(baseline, stdout);
    for (const file of ['dashboard.html','package.json']) {
      const { stdout: contents } = await run('git', ['show', baselineRef + ':' + file], { cwd: repo });
      await fs.writeFile(path.join(tmp,file),contents);
    }
    const snapshot = path.join(tmp, 'current');
    await fs.mkdir(snapshot);
    await Promise.all(['server.js', 'dashboard.html', 'package.json'].map(name =>
      fs.copyFile(path.join(repo, name), path.join(snapshot, name))
    ));
    const current = path.join(snapshot, 'server.js');
    const routes = [
      { name: 'baselineLegacy', server: baseline, era: 'legacy' },
      { name: 'currentLegacy', server: current, era: 'legacy' },
      { name: 'currentModern', server: current, era: 'modern' }
    ];
    const measurements = Object.fromEntries(routes.map(({ name }) => [name, { list: [], read: [] }]));
    for (let i = 0; i < repeats; i++) {
      for (const route of [...routes.slice(i % routes.length), ...routes.slice(0, i % routes.length)]) {
        for (const operation of i % 2 ? ['read', 'list'] : ['list', 'read']) {
          measurements[route.name][operation].push(await trial(tmp, route.server, route.era, operation));
        }
      }
    }
    const { stdout: version } = await run(process.execPath, [inspector, '--cli', '--version'], { cwd: tmp });
    console.log(JSON.stringify({
      inspector: version.trim(), baselineRef, repeats, node: process.version, platform: process.platform, arch: process.arch,
      milliseconds: Object.fromEntries(Object.entries(measurements).map(([key, samples]) => [
        key, { list: summary(samples.list), read: summary(samples.read) }
      ]))
    }, null, 2));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
