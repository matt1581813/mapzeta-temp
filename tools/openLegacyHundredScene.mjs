import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {chromium} from 'playwright-core';
import {readProjectConfig,closeServer} from './projectTools.mjs';
import {readPrimaryDisplayMode} from './performance/readPrimaryDisplayMode.mjs';
import {startLegacyHundredServer} from './runLegacyHundredMovementCheck.mjs';
import {setTimeout as delay} from 'node:timers/promises';

/** Keep one explicitly requested old100-layer window open for the user's normal manual camera controls.
 * @param {string} configPath Archived deployment,scene config,retained provenance and startup deadline.
 * Modification:Codex,2026-11-02;use an automatically initialized manual URL so direct navigation and refresh create the real Scene.
 * @returns {Promise<void>} Runs until the browser disconnects,then retires the owned local server.
 * @throws Missing or changed archived bytes,native startup or browser failure;does not rerun any performance budget.
 */
export async function main(configPath){
  const c=JSON.parse(await readFile(configPath,'utf8')),project=await readProjectConfig('tools/projectConfig.json'),manifest=JSON.parse(await readFile(c.legacyManifest,'utf8')),fixed=new Map();
  assert.equal(manifest.outputs.length,6);
  for(const entry of manifest.outputs){const bytes=await readFile(entry.file);assert.equal(createHash('sha256').update(bytes).digest('hex'),entry.sha256,entry.file);fixed.set('/'+entry.target,{path:entry.file,sha256:entry.sha256});}
  const display=await readPrimaryDisplayMode(),output=resolve(c.outputDirectory,new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));await mkdir(output,{recursive:true});
  const report={mode:'user_requested_manual_preview_not_performance_repeat',pid:process.pid,legacyManifest:c.legacyManifest,outputs:manifest.outputs,display,errors:[],userConfirmedPriorBrowserClose:true};
  const host=await startLegacyHundredServer(fixed);let browser;
  try{
    browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:false,args:['--start-fullscreen','--window-position=0,0','--enable-unsafe-webgpu']});
    const closed=new Promise(done=>browser.once('disconnected',done));
    const page=await browser.newPage({viewport:{width:display.physicalWidth,height:display.physicalHeight},deviceScaleFactor:1});page.setDefaultTimeout(c.startupTimeoutMs);page.on('pageerror',error=>report.errors.push(error.message));
    await page.goto(host.url+'/tests/browser/legacyHundredMovement/preview.html');report.initial=await page.evaluate(()=>window.previewReady);
    report.status='open_for_user';report.url=page.url();await writeFile(output+'/state.json',JSON.stringify(report,null,2)+'\n');await writeFile(resolve(c.outputDirectory,'latest.json'),JSON.stringify({output,pid:process.pid,url:page.url(),status:report.status},null,2)+'\n');
    console.log('OLD_SCENE_OPEN '+page.url());
    // A single explicit startup inspection proves actual Worker submissions;there is no steady-frame polling or profiling.
    await delay(10000);
    if(browser.isConnected()){
      const worker=page.workers().find(owned=>owned.url().endsWith('/Workers/sceneWorker.js'));assert.ok(worker);
      report.firstNativeState=await worker.evaluate(async()=>{const runtime=(await import('/Build/CesiumUnminified/Workers/sceneWorker.js')).default,scene=runtime._scene,context=scene._renderContext;return {serial:context.renderBackend.frameSubmissionSerial,width:context.drawingBufferWidth,height:context.drawingBufferHeight,layers:scene.globe.imageryLayers.length,tiles:scene.globe._surface._tilesToRender.length,tilesLoaded:scene.globe.tilesLoaded};});
      assert.ok(report.firstNativeState.serial>0);assert.equal(report.firstNativeState.layers,100);assert.equal(report.firstNativeState.width,display.physicalWidth);assert.equal(report.firstNativeState.height,display.physicalHeight);
      await page.screenshot({path:output+'/visibleStartup.png'});await writeFile(output+'/state.json',JSON.stringify(report,null,2)+'\n');console.log('OLD_SCENE_NATIVE '+JSON.stringify(report.firstNativeState));
    }
    await closed;report.status='browser_disconnected';
  }finally{if(browser?.isConnected())await browser.close();await writeFile(output+'/state.json',JSON.stringify(report,null,2)+'\n');await writeFile(output+'/servedInputs.json',JSON.stringify([...host.records],null,2)+'\n');await closeServer(host.server);}
}
if(process.argv[1]!==undefined&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)try{await main(process.argv[2]??'tools/legacyHundredPreviewConfig.json');}catch(error){console.error(error);process.exitCode=1;}
