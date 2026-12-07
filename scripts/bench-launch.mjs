import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, copyFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:net';

const base = process.env.BENCH_BASELINE || 'HEAD';
for (const revision of ['original', 'working']) {
  const dir = mkdtempSync(join(tmpdir(), 'easy-launch-'));
  try {
    for (const file of ['fast-mcp.js','server.js','package.json','dashboard.html']) {
      if (revision === 'original')
        writeFileSync(join(dir,file), execFileSync('git',['show',base + ':' + file]));
      if (revision === 'working' && existsSync(file)) copyFileSync(file, join(dir,file));
    }
    // Contain the original launcher's global process cleanup and external update check.
    writeFileSync(join(dir,'contain.cjs'), `
      require('node:https').get = () => new (require('node:events').EventEmitter)();
      require('node:child_process').spawnSync = () => ({status:1,stdout:''});
    `);
    const times = [];
    for (let run=0; run<12; run++) {
      const probe = createServer();
      probe.listen(0,'127.0.0.1');
      await once(probe,'listening');
      const port = probe.address().port;
      await new Promise(resolve => probe.close(resolve));
      const start = performance.now();
      const child = spawn(process.execPath,['-r',join(dir,'contain.cjs'),join(dir,'fast-mcp.js'),dir,'--no-open','--no-tunnel','--port',String(port)],{
        env:{...process.env,HOME:dir,USERPROFILE:dir,EASY_MCP_TOKEN:'benchmark-only'},stdio:['ignore','pipe','ignore']
      });
      const exit = once(child,'exit');
      try {
        await new Promise((resolve,reject) => {
          const timer=setTimeout(()=>reject(Error('startup timeout')),8000);
          let output='';
          child.stdout.on('data',chunk=>{
            output+=chunk;
            if(output.includes('Fast MCP server on')) { clearTimeout(timer); resolve(); }
          });
          child.once('exit',()=>{ clearTimeout(timer); reject(Error('early exit')); });
        });
        times.push(performance.now()-start);
      } finally { child.kill(); await exit; }
    }
    console.log(revision, times.map(n=>n.toFixed(1)).join(', '),'ms');
  } finally { rmSync(dir,{recursive:true,force:true}); }
}
