const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { fixture } = require('./lib/fixture.cjs');

async function main() {
  const app = await fixture();
  let browser;
  try {
    browser = await chromium.launch({channel: process.env.CHROME_CHANNEL || 'chrome', headless:true});
    const ctx = await browser.newContext({viewport:{width:1280,height:900},permissions:['clipboard-read','clipboard-write'],colorScheme:'light'});
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.goto(app.base);
    await page.waitForFunction(() => document.querySelector('#statusText').textContent === 'Server online');
    const click = id => page.locator('#'+id).click();
    const message = text => page.getByText(text,{exact:true}).first().waitFor();
    const timings = [];
    for(let i=0;i<15;i++) {
      await page.reload();
      await page.waitForFunction(() => document.querySelector('#statusText').textContent === 'Server online');
      timings.push(await page.evaluate(() => performance.getEntriesByType('resource').find(e=>e.name.includes('/api/dashboard')).responseEnd));
    }
    console.log('Navigation to initial dashboard data, ms:',timings.map(Math.round).join(', '));
    await click('helpButton');
    await message('Connect your client');
    await page.keyboard.press('Escape');
    await click('copyEndpoint');
    assert.equal(await page.evaluate(()=>navigator.clipboard.readText()), app.base+'/mcp/'+app.token);
    await click('revealEndpoint');
    assert.equal(await page.locator('#mcpUrl').innerText(), app.base+'/mcp/'+app.token);
    await click('revealEndpoint');
    assert.ok(!(await page.locator('body').innerText()).includes(app.token));
    await click('publicEndpoint');
    await click('localEndpoint');
    await click('copyPairing');
    await message('Pairing code copied. Expires in 5 minutes.');
    await page.evaluate(()=>navigator.clipboard.writeText(''));
    await click('togReadOnly');
    await message('Permissions updated.');
    await click('togReadOnly');
    await click('togSkipJail');
    await page.getByRole('button',{name:'Cancel',exact:true}).click();
    const other = path.join(app.home,'Archive');
    await fs.mkdir(other);
    await page.locator('#projectPath').fill(other);
    await click('applyProject');
    await message('Workspace updated.');
    await page.locator('#recent button').filter({hasText:'Fieldnotes'}).click();
    await click('togDisableShell');
    await page.waitForFunction(()=>!document.querySelector('#togDisableShell').disabled);
    const call = async (name,args={}) => {
      const resp = await fetch(app.base+'/call',{method:'POST',headers:{Authorization:'Bearer '+app.token},body:JSON.stringify({name,arguments:args})});
      assert.equal(resp.status,200,'call '+name);
    };
    await call('start_job',{command:'node -e "setTimeout(()=>{},30000)"'});
    await page.getByRole('button',{name:'Stop job job-1'}).click();
    await message('Job stopped.');
    await click('togDisableShell');
    for(const tool of ['get_current_project','list_directory','get_file_info','read_file']) await call(tool,{path:tool==='read_file'?'README.md':'.'});
    await page.reload();
    await page.getByText('Recent tool calls',{exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('#callsBody')?.textContent.includes('read_file'));
    const shots = path.resolve('docs/screenshots');
    await fs.mkdir(shots,{recursive:true});
    for(const [name,width,scheme] of [['desktop',1280,'light'],['desktop-dark',1280,'dark'],['phone',390,'light']]){
      await page.setViewportSize({width,height:900});
      await page.emulateMedia({colorScheme:scheme,reducedMotion:'reduce'});
      await page.evaluate(()=>scrollTo(0,0));
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      await page.addScriptTag({path:require.resolve('axe-core/axe.min.js')});
      const issues = await page.evaluate(async()=> (await axe.run(document,{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21aa']}})).violations.map(v=>[v.id,v.nodes.map(n=>n.target)]));
      assert.deepEqual(issues,[],name+' accessibility');
      await page.screenshot({path:path.join(shots,name+'.png'),fullPage:true});
    }
    await page.getByText('Available tools',{exact:true}).click();
    assert.ok((await page.locator('#toolsList').innerText()).includes('read_file'));
    assert.deepEqual(errors,[]);
  } finally { if(browser) await browser.close(); await app.close(); }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
