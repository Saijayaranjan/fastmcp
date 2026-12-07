'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { before, after, test } = require('node:test');

const token = 'protocol-test-token';
const contentHeaders = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  authorization: 'Bearer ' + token
};
const legacyVersion = '2025-11-25';
const modernVersion = '2026-07-28';
let origin, child, home, project;

before(async () => {
  home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'easy-mcp-protocol-'));
  project = path.join(home, 'project');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'sample.txt'), 'protocol smoke test\n');
  fs.writeFileSync(path.join(project, 'café.txt'), 'split UTF-8 fixture\n');
  fs.writeFileSync(path.join(project, 'wait.cjs'), [
    "const fs = require('node:fs')",
    "fs.writeFileSync(process.argv[2], String(process.pid))",
    "setTimeout(() => {}, 10_000)"
  ].join('\n'));
  const preload = path.join(home, 'https-fixture.cjs');
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const https = require('node:https');
    const { EventEmitter } = require('node:events');
    const get = https.get;
    https.get = function (url, options, callback) {
      if (url !== 'https://fixture.example/slow') return get.call(this, url, options, callback);
      const request = new EventEmitter();
      fs.writeFileSync('http-state', 'started');
      const timeout = setTimeout(() => request.emit('error', new Error('Fixture timed out')), 10_000);
      options.signal?.addEventListener('abort', () => {
        clearTimeout(timeout);
        fs.writeFileSync('http-state', 'cancelled');
        request.emit('error', new Error('Fixture cancelled'));
      }, { once: true });
      return request;
    };
  `);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('EASY_MCP_')));
  child = spawn(process.execPath, ['--require', preload, path.resolve(__dirname, '../server.js')], {
    cwd: home,
    env: {
      ...env, HOME: home, USERPROFILE: home,
      EASY_MCP_TUNNEL: 'none', EASY_MCP_PORT: '0',
      EASY_MCP_PROJECT: project, EASY_MCP_TOKEN: token, EASY_MCP_ENABLE_SHELL: '1'
    }
  });
  await new Promise((resolve, reject) => {
    let output = '';
    const timeout = setTimeout(() => reject(new Error('Server startup timed out')), 5000);
    child.stdout.on('data', chunk => {
      output += chunk;
      const match = output.match(/Fast MCP server on (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) {
        clearTimeout(timeout);
        origin = match[1];
        resolve();
      }
    });
    child.stderr.on('data', chunk => { output += chunk; });
    child.once('error', error => { clearTimeout(timeout); reject(error); });
    child.once('exit', code => { clearTimeout(timeout); reject(new Error(`Server exited (${code}): ${output}`)); });
  });
});

after(async () => {
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const exit = once(child, 'exit');
    child.kill('SIGTERM');
    await exit;
  }
  if (home) fs.rmSync(home, { recursive: true, force: true });
});

function rpc(method, id, params) {
  return { jsonrpc: '2.0', method, id, params };
}

function initialize(version = legacyVersion) {
  return rpc('initialize', 0, {
    protocolVersion: version, capabilities: {}, clientInfo: { name: 'test', version: '1' }
  });
}

function post(message, headers = {}, endpoint = '/mcp', signal = AbortSignal.timeout(5000)) {
  return fetch(new URL(endpoint, origin), {
    method: 'POST', headers: { ...contentHeaders, ...headers },
    body: typeof message === 'string' ? message : JSON.stringify(message),
    signal
  });
}

test('negotiates a supported handshake version and requires the ready notification', async () => {
  const init = await post(initialize('2099-01-01'));
  assert.equal(init.status, 200);
  const session = init.headers.get('mcp-session-id');
  assert.match(session, /^[a-f0-9]{32}$/);
  assert.equal((await init.json()).result.protocolVersion, legacyVersion);
  const headers = { 'mcp-session-id': session, 'mcp-protocol-version': legacyVersion };

  assert.equal((await post(rpc('tools/list', 1))).status, 400);
  assert.equal((await post(rpc('tools/list', 2), { ...headers, 'mcp-session-id': 'unknown' })).status, 404);
  assert.equal((await (await post(rpc('tools/list', 3), headers)).json()).error.code, -32002);
  assert.equal((await post(rpc('ping', 4), { ...headers, 'mcp-protocol-version': '2025-06-18' })).status, 400);
  assert.equal((await post(rpc('ping', 5), { ...headers, 'mcp-protocol-version': '2099-01-01' })).status, 400);

  const ready = await post(rpc('notifications/initialized'), headers);
  assert.equal(ready.status, 202);
  assert.equal(await ready.text(), '');
  const ignored = await post(rpc('tools/call', undefined, { name: 'read_file', arguments: { path: 'sample.txt' } }), headers);
  assert.equal(ignored.status, 202);
  assert.equal(await ignored.text(), '');
  assert.equal((await (await post(rpc('missing/method', 'unknown'), headers)).json()).error.code, -32601);
  assert.equal((await (await post(initialize(), headers)).json()).error.code, -32600);
  assert.equal((await post([rpc('ping', 6)], headers)).status, 400);

  const get = await fetch(origin + '/mcp', { headers: { ...contentHeaders, ...headers } });
  assert.equal(get.status, 405);
  const response = await fetch(origin + '/mcp', { method: 'DELETE', headers: { ...contentHeaders, ...headers } });
  assert.equal(response.status, 200);
  assert.equal((await post(rpc('tools/list', 7), headers)).status, 404);
});

test('validates framing and retains batching for the first Streamable HTTP revision', async () => {
  const badJson = await post('{');
  assert.equal(badJson.status, 400);
  assert.equal((await badJson.json()).error.code, -32700);
  const invalid = await post(null, { 'mcp-protocol-version': modernVersion });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error.code, -32600);
  assert.equal((await post(initialize(), { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await post(initialize(), { accept: 'text/html' })).status, 406);
  assert.equal((await post(initialize(), { origin })).status, 200);
  const badInit = await post(rpc('initialize', 1));
  assert.equal((await badInit.json()).error.code, -32602);
  assert.equal(badInit.headers.get('mcp-session-id'), null);

  const init = await post(initialize('2025-03-26'));
  assert.equal((await init.json()).result.protocolVersion, '2025-03-26');
  const headers = { 'mcp-session-id': init.headers.get('mcp-session-id') };
  assert.equal((await post(rpc('notifications/initialized'), headers)).status, 202);
  const batch = await post([rpc('ping', 2), rpc('notifications/ignored'), rpc('ping', 3)], headers);
  assert.deepEqual(await batch.json(), [
    { jsonrpc: '2.0', id: 2, result: {} }, { jsonrpc: '2.0', id: 3, result: {} }
  ]);
});

test('2026 discovery and tool calls are stateless and verify mirrored headers', async () => {
  const meta = {
    'io.modelcontextprotocol/protocolVersion': modernVersion,
    'io.modelcontextprotocol/clientCapabilities': {}
  };
  const headers = { 'mcp-protocol-version': modernVersion, 'mcp-method': 'server/discover' };
  const discovery = rpc('server/discover', 1, { _meta: meta });
  const result = await post(discovery, headers);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('mcp-session-id'), null);
  assert.deepEqual((await result.json()).result.supportedVersions, [modernVersion]);

  const call = rpc('tools/call', 2, { name: 'read_file', arguments: { path: 'sample.txt' }, _meta: meta });
  const callHeaders = { ...headers, 'mcp-method': 'tools/call', 'mcp-name': 'read_file' };
  assert.match((await (await post(call, callHeaders)).json()).result.content[0].text, /protocol smoke test/);
  const unicodeCall = rpc('tools/call', 3, { ...call.params, arguments: { path: 'café.txt' } });
  const body = Buffer.from(JSON.stringify(unicodeCall));
  const boundary = body.indexOf(Buffer.from('é')) + 1;
  const unicodeResult = await new Promise((resolve, reject) => {
    const request = http.request(origin + '/mcp', { method: 'POST', headers: { ...contentHeaders, ...callHeaders } }, response => {
      response.setEncoding('utf8');
      let json = '';
      response.on('data', chunk => { json += chunk; });
      response.on('end', () => resolve(json));
      response.on('error', reject);
    });
    request.on('error', reject);
    request.setTimeout(5000, () => request.destroy(new Error('Request timed out')));
    request.write(body.subarray(0, boundary), () => request.end(body.subarray(boundary)));
  });
  assert.match(JSON.parse(unicodeResult).result.content[0].text, /split UTF-8 fixture/);
  const mismatch = await post(call, { ...callHeaders, 'mcp-name': 'read_files' });
  assert.equal(mismatch.status, 400);
  assert.equal((await mismatch.json()).error.code, -32020);
  const unsupported = '2099-01-01';
  const future = await post(rpc('server/discover', 4, {
    _meta: { ...meta, 'io.modelcontextprotocol/protocolVersion': unsupported }
  }), { ...headers, 'mcp-protocol-version': unsupported });
  assert.equal(future.status, 400);
  assert.equal((await future.json()).error.code, -32022);
});

test('legacy SSE sends replies only on the original stream', async () => {
  const response = await fetch(origin + '/sse', {
    headers: { authorization: 'Bearer ' + token, accept: 'text/event-stream' },
    signal: AbortSignal.timeout(5000)
  });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  let text = '';
  async function eventData(event) {
    const pattern = new RegExp(`event: ${event}\\ndata: (.+)\\n\\n`);
    for (;;) {
      const match = pattern.exec(text);
      if (match) {
        text = text.slice(match.index + match[0].length);
        return match[1];
      }
      const { done, value } = await reader.read();
      assert.equal(done, false, 'SSE closed before ' + event);
      text += Buffer.from(value).toString('utf8');
    }
  }
  try {
    const endpoint = await eventData('endpoint');
    assert.match(endpoint, /^\/messages\?sessionId=[a-f0-9]+&token=[a-f0-9]+$/);
    const reply = await post(initialize('2024-11-05'), { authorization: '' }, endpoint);
    assert.equal(reply.status, 202);
    assert.equal(await reply.text(), '');
    assert.equal(JSON.parse(await eventData('message')).result.protocolVersion, '2024-11-05');
    assert.equal((await post(rpc('notifications/initialized'), {}, endpoint)).status, 202);
    assert.equal((await post(rpc('tools/list', 2), {}, endpoint)).status, 202);
    assert.ok(JSON.parse(await eventData('message')).result.tools.length > 0);
  } finally {
    await reader.cancel();
  }
});

async function waitFor(predicate) {
  const deadline = Date.now() + 4000;
  do {
    const result = predicate();
    if (result) return result;
    await delay(25);
  } while (Date.now() < deadline);
  assert.fail('Cancellation fixture timed out');
}

test('handshake cancellation stops the direct command and suppresses its reply', async () => {
  const init = await post(initialize());
  const headers = { 'mcp-session-id': init.headers.get('mcp-session-id') };
  await init.json();
  await post(rpc('notifications/initialized'), headers);
  const marker = path.join(project, 'command-pid');
  const command = `${process.platform === 'win32' ? '' : 'exec '}"${process.execPath}" wait.cjs command-pid`;
  const running = post(rpc('tools/call', 17, { name: 'execute_command', arguments: { command } }), headers);
  const pid = await waitFor(() => fs.existsSync(marker) && Number(fs.readFileSync(marker, 'utf8')));
  const cancelled = await post(rpc('notifications/cancelled', undefined, { requestId: 17 }), headers);
  assert.equal(cancelled.status, 202);
  const finished = await running;
  assert.equal(finished.status, 202);
  assert.equal(await finished.text(), '');
  await waitFor(() => {
    try { process.kill(pid, 0); return false; }
    catch (error) { return error.code === 'ESRCH'; }
  });
  assert.equal((await post(rpc('ping', 18), headers)).status, 200);
});

test('2026 client disconnect signals the in-flight HTTPS request', async () => {
  const controller = new AbortController();
  const response = post(rpc('tools/call', 19, {
    name: 'fetch_url', arguments: { url: 'https://fixture.example/slow' },
    _meta: {
      'io.modelcontextprotocol/protocolVersion': modernVersion,
      'io.modelcontextprotocol/clientCapabilities': {}
    }
  }), { 'mcp-protocol-version': modernVersion, 'mcp-method': 'tools/call', 'mcp-name': 'fetch_url' }, '/mcp', controller.signal);
  const state = path.join(home, 'http-state');
  await waitFor(() => fs.existsSync(state) && fs.readFileSync(state, 'utf8') === 'started');
  controller.abort();
  await assert.rejects(response, { name: 'AbortError' });
  await waitFor(() => fs.readFileSync(state, 'utf8') === 'cancelled');
});

const sdkDir = process.env.EASY_MCP_TEST_SDK_DIR;
test('official TypeScript SDK clients interoperate over both HTTP transports', { skip: !sdkDir, timeout: 15_000 }, async () => {
  const sdkRequire = createRequire(path.resolve(sdkDir, 'package.json'));
  const { Client: LegacyClient } = sdkRequire('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = sdkRequire('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const { SSEClientTransport } = sdkRequire('@modelcontextprotocol/sdk/client/sse.js');
  const { Client, StreamableHTTPClientTransport: ModernTransport } = sdkRequire('@modelcontextprotocol/client');
  const clientInfo = { name: 'easy-mcp-interop', version: '1' };
  const requestInit = { headers: { authorization: 'Bearer ' + token } };
  const legacyHttp = new StreamableHTTPClientTransport(new URL('/mcp', origin), { requestInit });
  const sse = new SSEClientTransport(new URL('/sse?token=' + token, origin), { requestInit });
  const modernHttp = new ModernTransport(new URL('/mcp', origin), { requestInit });
  const connections = [
    [new LegacyClient(clientInfo), legacyHttp],
    [new LegacyClient(clientInfo), sse],
    [new Client(clientInfo, { versionNegotiation: { mode: 'auto' } }), modernHttp]
  ];
  for (const [client, transport] of connections) {
    try {
      await client.connect(transport);
      assert.equal(client.getServerVersion().name, 'Fast MCP');
      assert.ok((await client.listTools()).tools.some(tool => tool.name === 'read_file'));
      const result = await client.callTool({ name: 'read_file', arguments: { path: 'sample.txt' } });
      assert.match(result.content[0].text, /protocol smoke test/);
      if (transport === legacyHttp) await transport.terminateSession();
      if (transport === modernHttp) assert.equal(client.getNegotiatedProtocolVersion(), modernVersion);
    } finally {
      await client.close();
    }
  }
});
