const { spawn } = require('node:child_process');
const { mkdtemp, mkdir, writeFile, rm } = require('node:fs/promises');
const { once } = require('node:events');
const { createServer } = require('node:net');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { randomBytes } = require('node:crypto');

exports.fixture = async function fixture(server = resolve('server.js')) {
  const home = await mkdtemp(join(tmpdir(), 'easy-workbench-'));
  const project = join(home, 'Fieldnotes');
  await mkdir(project);
  await writeFile(join(project, 'README.md'), '# Fieldnotes\n');
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const token = randomBytes(24).toString('hex');
  const child = spawn(process.execPath, [server], {
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
      EASY_MCP_PORT: String(port), EASY_MCP_TOKEN: token, EASY_MCP_PROJECT: project, EASY_MCP_TUNNEL: 'none' },
    stdio: ['ignore', 'pipe', 'ignore']
  });
  const exit = once(child, 'exit');
  async function close() {
    child.kill();
    await exit;
    await rm(home, { recursive: true, force: true });
  }
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Server readiness timeout')), 5000);
      child.stdout.on('data', data => {
        if (String(data).includes('Fast MCP server on')) { clearTimeout(timer); resolve(); }
      });
      child.once('exit', () => { clearTimeout(timer); reject(Error('Server exited during startup')); });
    });
    return { home, project, base: 'http://127.0.0.1:' + port, token, close };
  } catch (error) { await close(); throw error; }
};
