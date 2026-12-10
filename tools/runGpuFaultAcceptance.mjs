import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {projectRoot,readProjectConfig,startServer,closeServer} from './projectTools.mjs';

/** Verify real native fault propagation through actual Scene/runtime/Viewer ownership,then fresh Viewer recovery.
 * @param {string} configPath JSON outputDirectory,workerBaseUrl,scenarios[deviceLost,uncapturedValidation] and finite settleMs.
 * @returns {Promise<void>} Actual native/public fault facts,submission stop,owner closure/recreation and complete source identities.
 * @throws {Error} Unexpected native/page/console/assertion failures after preserving available evidence;no automatic retries.
 * Modification: Codex,2026-11-01 — require explicit actual adapter identity so functional native success is not silently described as hardware evidence.
 */
export async function main(configPath){
  const config=JSON.parse(await readFile(configPath,'utf8')),project=await readProjectConfig('tools/projectConfig.json'),out=resolve(projectRoot,config.outputDirectory);await mkdir(out,{recursive:true});
  const built=await build({absWorkingDir:projectRoot,entryPoints:{sceneWorker:'tests/browser/gpuFault/sceneWorker.ts',resourceWorker:'src/resource/resourceWorker.ts'},outdir:'.tmp/.build/browserTests/gpuFault/workers',bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true});
  const sources=[],saved=new Set();await mkdir(resolve(out,'sourceStore'),{recursive:true});
  const ordinary=JSON.parse(await readFile('artifacts/framework/buildMetadata.json','utf8'));
  for(const file of new Set([...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),...ordinary.sources.map(row=>row.path),...ordinary.outputs.map(row=>row.path),configPath,'tools/runGpuFaultAcceptance.mjs','tools/projectTools.mjs','tools/projectConfig.json','tests/browser/framework.html'])){
    const bytes=await readFile(resolve(projectRoot,file)),sha256=createHash('sha256').update(bytes).digest('hex');
    if(!saved.has(sha256)){await writeFile(resolve(out,'sourceStore',sha256),bytes,{flag:'wx'});saved.add(sha256);}sources.push({path:file,sha256,snapshot:`sourceStore/${sha256}`});
  }
  await writeFile(resolve(out,'testBuildMetadata.json'),JSON.stringify({sources,metafile:built.metafile,ordinary},null,2)+'\n',{flag:'wx'});
  const report={status:'running',scope:'Finite real native fault/default Viewer lifecycle;device.destroy is not driver-reset/TDR coverage,no FPS/performance acceptance.',cases:[],pageErrors:[],consoleErrors:[],workers:[],closedWorkers:0};
  let host,browser,timer;
  try{
    host=await startServer('127.0.0.1',0);browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:true});
    /** Bound the host/native experiment,not renderer cadence. */
    timer=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},project.tests.browserTimeoutMs);
    const page=await browser.newPage({viewport:{width:640,height:480},deviceScaleFactor:1});
    /** Never hide page exceptions behind an expected GPU fault. */
    page.on('pageerror',error=>report.pageErrors.push(error.message));
    /** Retain all console errors for exact target classification after the scenarios. */
    page.on('console',message=>{if(message.type()==='error')report.consoleErrors.push(message.text());});
    /** Observe real native Worker creation and closure. */
    page.on('worker',worker=>{report.workers.push(worker.url());worker.on('close',()=>{report.closedWorkers++;});});
    await page.goto(host.url+'/tests/browser/framework.html');await page.waitForFunction(()=>window.mapzeta!==undefined);
    for(const kind of config.scenarios){
      const entry={kind};report.cases.push(entry);
      /** Build the actual public Viewer and subscribe to its real asynchronous errors before fault injection. */
      entry.initial=await page.evaluate(async workerBaseUrl=>{window.viewer=await window.mapzeta.Viewer.create('stage',{globe:false,width:320,height:180,pixelRatio:1,clearColor:[0.125,0.25,0.5,1],rendering:{targetFrameRate:60},workerBaseUrl});window.faults=[];window.faultReceived=new Promise(done=>{window.viewer.addEventListener('error',event=>{window.faults.push(event.message);done(event.message);});});return window.viewer.inspect();},config.workerBaseUrl);
      const worker=page.workers().find(value=>value.url().endsWith(config.workerBaseUrl+'sceneWorker.js'));assert.ok(worker,'Actual Scene Worker target missing.');
      await page.waitForTimeout(config.settleMs);
      /** Seed/capture only once;no per-frame polling or production RPC is added. */
      entry.before=await worker.evaluate(()=>{globalThis.gpuFaultProbe.seedResources();return globalThis.gpuFaultProbe.capture();});
      assert.ok([entry.before.adapter.vendor,entry.before.adapter.architecture,entry.before.adapter.description].some(value=>value.length>0));assert.equal(/software|warp|swiftshader/i.test(JSON.stringify(entry.before.adapter)),false);
      assert.equal(entry.before.creates,1);assert.equal(entry.before.running,true);assert.ok(entry.before.serial>entry.initial.frameSerial);assert.equal(entry.before.registry,3);assert.deepEqual(entry.before.referencesLive,[true,true,true]);
      /** Invoke the actual native device operation inside its owning Worker. */
      await worker.evaluate(kind=>globalThis.gpuFaultProbe.trigger(kind),kind);
      entry.publicError=await page.evaluate(()=>window.faultReceived);
      entry.after=await worker.evaluate(()=>globalThis.gpuFaultProbe.capture());
      await page.waitForTimeout(config.settleMs);
      entry.stopped=await worker.evaluate(()=>globalThis.gpuFaultProbe.capture());
      assert.equal(entry.after.running,false);assert.equal(entry.after.resourceActive,false);assert.equal(entry.after.deviceGeneration,2);assert.equal(entry.after.frameActive,false);assert.equal(entry.after.registry,0);assert.deepEqual(entry.after.referencesLive,[false,false,false]);assert.equal(entry.stopped.serial,entry.after.serial);
      if(kind==='deviceLost'){assert.equal(entry.after.nativeLost,1);assert.equal(entry.after.lostReason,'destroyed');assert.equal(entry.after.nativeErrors,0);assert.match(entry.publicError,/WebGPU device lost: destroyed:/);}
      else{assert.equal(entry.after.nativeLost,0);assert.equal(entry.after.nativeErrors,1);assert.equal(entry.after.nativeErrorMessages.length,1);assert.match(entry.publicError,/Read-write storage buffer.*ShaderStage::Vertex/);assert.equal(entry.publicError,entry.after.nativeErrorMessages[0]);}
      /** Existing public fault semantics reject further requests;disposal must still remove local/Worker ownership. */
      entry.disposed=await page.evaluate(async()=>{let rejected='',disposeError='';try{await window.viewer.inspect();}catch(error){rejected=error.message;}try{await window.viewer.destroy();}catch(error){disposeError=error.message;}return {rejected,disposeError,faults:window.faults,canvases:document.querySelectorAll('#stage canvas').length};});
      assert.equal(entry.disposed.rejected,entry.publicError);assert.equal(entry.disposed.disposeError,entry.publicError);assert.deepEqual(entry.disposed.faults,[entry.publicError]);assert.equal(entry.disposed.canvases,0);
      await page.waitForTimeout(config.settleMs);assert.equal(page.workers().length,0);
      /** Recreate through the public entry and prove new submissions plus the actual presented clear pixel. */
      entry.recreated=await page.evaluate(async workerBaseUrl=>{window.viewer=await window.mapzeta.Viewer.create('stage',{globe:false,width:160,height:90,pixelRatio:1,clearColor:[0.125,0.25,0.5,1],rendering:{targetFrameRate:60},workerBaseUrl});window.faults=[];window.viewer.addEventListener('error',event=>window.faults.push(event.message));return window.viewer.inspect();},config.workerBaseUrl);
      await page.waitForTimeout(config.settleMs);
      entry.recovered=await page.evaluate(async()=>{const snapshot=await window.viewer.inspect(),probe=document.createElement('canvas');probe.width=1;probe.height=1;const context=probe.getContext('2d');context.drawImage(window.viewer.canvas,0,0,1,1);const pixel=Array.from(context.getImageData(0,0,1,1).data);await window.viewer.destroy();return {snapshot,pixel,faults:window.faults,canvases:document.querySelectorAll('#stage canvas').length};});
      assert.equal(entry.recovered.snapshot.running,true);assert.ok(entry.recovered.snapshot.frameSerial>entry.recreated.frameSerial);assert.deepEqual(entry.recovered.faults,[]);assert.equal(entry.recovered.canvases,0);
      const pixel=entry.recovered.pixel;assert.ok(Math.abs(pixel[0]-32)<=2&&Math.abs(pixel[1]-64)<=2&&Math.abs(pixel[2]-128)<=2&&pixel[3]===255,JSON.stringify(pixel));
      await page.waitForTimeout(config.settleMs);assert.equal(page.workers().length,0);
    }
    assert.equal(report.cases.length,2);assert.equal(report.closedWorkers,8);assert.deepEqual(report.pageErrors,[]);
    for(const message of report.consoleErrors)assert.match(message,/Read-write storage buffer.*ShaderStage::Vertex/);
    report.status='passed';
  }catch(error){report.status='failed';report.failure=error.stack??String(error);throw error;}
  finally{if(timer!==undefined)clearTimeout(timer);await writeFile(resolve(out,'results.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx'});if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);console.log('GPU fault '+report.status+': '+resolve(out,'results.json'));}
}

try{await main(process.argv[2]);}catch(error){console.error(error);process.exitCode=1;}
