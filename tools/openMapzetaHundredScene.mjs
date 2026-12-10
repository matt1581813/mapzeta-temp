import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright-core';
import {readProjectConfig,startServer,closeServer} from './projectTools.mjs';
import {readPrimaryDisplayMode} from './performance/readPrimaryDisplayMode.mjs';

/** Open the tested new100-layer build as an automatically initialized manual preview.
 * @param {string} configPath Explicit isolated build root,its output identities,and manual startup deadline.
 * @returns {Promise<void>} Keeps one real browser open until disconnect,then closes its owned host.
 * @throws Archived-build drift,native startup failure or a failed actual frame/extent assertion;never runs a performance budget or overwrites formal dist.
 */
export async function main(configPath){
  const c=JSON.parse(await readFile(configPath,'utf8')),project=await readProjectConfig('tools/projectConfig.json'),metadata=JSON.parse(await readFile(resolve(c.workspace,c.buildMetadata),'utf8'));
  for(const entry of metadata.outputs){const bytes=await readFile(resolve(c.workspace,entry.path));assert.equal(createHash('sha256').update(bytes).digest('hex'),entry.sha256,entry.path);}
  const display=await readPrimaryDisplayMode(),output=resolve(c.outputDirectory,new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));await mkdir(output,{recursive:true});
  const report={mode:'user_requested_manual_preview_not_performance_repeat',pid:process.pid,buildRoot:c.workspace,builtAt:metadata.builtAt,outputs:metadata.outputs,display,errors:[]};
  const host=await startServer('127.0.0.1',0,resolve(c.workspace,c.distributionDirectory));let browser;
  try{
    browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:false,args:['--start-fullscreen','--window-position=0,0','--enable-unsafe-webgpu']});const closed=new Promise(done=>browser.once('disconnected',done));
    const page=await browser.newPage({viewport:{width:display.physicalWidth,height:display.physicalHeight},deviceScaleFactor:1});page.setDefaultTimeout(c.startupTimeoutMs);page.on('pageerror',error=>report.errors.push(error.message));
    await page.goto(host.url+'/tests/browser/mapzetaHundredMovement/preview.html');report.initial=await page.evaluate(()=>window.previewReady);assert.equal(report.initial.layers,100);assert.equal(report.initial.width,display.physicalWidth);assert.equal(report.initial.height,display.physicalHeight);
    report.status='open_for_user';report.url=page.url();await writeFile(output+'/state.json',JSON.stringify(report,null,2)+'\n');await writeFile(resolve(c.outputDirectory,'latest.json'),JSON.stringify({output,pid:process.pid,url:page.url(),status:report.status},null,2)+'\n');console.log('NEW_SCENE_OPEN '+page.url());
    // One explicit startup snapshot verifies the real Scene Worker;the user's manual view has no performance observer or per-frame RPC.
    await delay(10000);
    if(browser.isConnected()){
      report.firstNativeState=await page.evaluate(()=>viewer.inspect());assert.ok(report.firstNativeState.frameSerial>0);assert.equal(report.firstNativeState.imagery.layers,100);assert.equal(report.firstNativeState.width,display.physicalWidth);assert.equal(report.firstNativeState.height,display.physicalHeight);
      await page.screenshot({path:output+'/visibleStartup.png'});await writeFile(output+'/state.json',JSON.stringify(report,null,2)+'\n');console.log('NEW_SCENE_NATIVE '+JSON.stringify({serial:report.firstNativeState.frameSerial,width:report.firstNativeState.width,height:report.firstNativeState.height,imagery:report.firstNativeState.imagery}));
    }
    await closed;report.status='browser_disconnected';
  }finally{if(browser?.isConnected())await browser.close();await writeFile(output+'/state.json',JSON.stringify(report,null,2)+'\n');await closeServer(host.server);}
}
if(process.argv[1]!==undefined&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)try{await main(process.argv[2]??'tools/mapzetaHundredPreviewConfig.json');}catch(error){console.error(error);process.exitCode=1;}
