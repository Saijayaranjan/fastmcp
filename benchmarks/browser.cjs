const { chromium } = require('playwright-core');
const { fixture } = require('../scripts/lib/fixture.cjs');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

async function main() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'easy-ui-bench-'));
  const browser = await chromium.launch({channel:process.env.CHROME_CHANNEL || 'chrome'});
  try {
    for (const file of ['server.js','package.json','dashboard.html'])
      await fs.writeFile(path.join(dir,file),execFileSync('git',['show',(process.env.BENCH_BASELINE || 'HEAD') + ':' + file]));
    for (const revision of ['original','working']) {
      const app = await fixture(revision==='original'?path.join(dir,'server.js'):undefined);
      const context = await browser.newContext({viewport:{width:1280,height:900}});
      try {
        const page = await context.newPage();
        await page.route('**/*',route => route.request().url().startsWith(app.base+'/') ? route.continue() : route.abort());
        const ready=[], poll=[];
        await page.addInitScript(()=>{
          localStorage.setItem('emcp-intro-seen','1');
          window.initialDataPaint = new Promise(resolve=>{
            const observer=new MutationObserver(()=>{
              if(document.querySelector('#stTools')?.textContent.match(/^\d+$/)){
                observer.disconnect();
                requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(performance.now())));
              }
            });
            observer.observe(document,{subtree:true,childList:true,characterData:true});
          });
        });
        for (let i=0;i<20;i++){
          await page.goto(app.base);
          ready.push(await page.evaluate(()=>initialDataPaint));
          poll.push(await page.evaluate(async()=>{
            const begin=performance.now();
            if (typeof tick==='function') await tick();
            else await refresh();
            return performance.now()-begin;
          }));
        }
        const summary = data => {
          data.sort((a,b)=>a-b);
          return [data[9],data[18]].map(n=>n.toFixed(2)).join(' / ');
        };
        console.log(revision,'data + two animation frames p50 / p95',summary(ready),'ms; unchanged refresh p50 / p95',summary(poll),'ms');
      } finally { await context.close(); await app.close(); }
    }
  } finally { await browser.close(); await fs.rm(dir,{recursive:true,force:true}); }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
