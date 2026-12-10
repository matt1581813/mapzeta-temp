import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {projectRoot,readProjectConfig,startServer,closeServer} from './projectTools.mjs';

/** Verify that two stopped exports retain the same complete numeric observation while real Scene submissions continue.
 * @private
 * @param {import('playwright-core').Page} page Actual ordinary Viewer;queries occur only after observation stops.
 * @param {import('playwright-core').Worker} worker Its sole actual Scene Worker.
 * @param {string} output Unique evidence directory.
 * @param {string} name Startup,failed or normal stopped window label.
 * @returns {Promise<{serialBefore:number,serialAfter:number,frames:number,countScope:string|undefined}>} Actual ongoing rendering and immutable recording facts.
 * @throws {Error} Missing frame progress,changed records or counts;both raw exports are saved first.
 */
async function _verifyStopped(page,worker,output,name){
 const before=await worker.evaluate(async()=>(await import('/testAssets/performance/sceneWorker.js')).exportPerformance()),serialBefore=(await page.evaluate(()=>viewer.inspect())).frameSerial;
 await delay(200);const serialAfter=(await page.evaluate(()=>viewer.inspect())).frameSerial,after=await worker.evaluate(async()=>(await import('/testAssets/performance/sceneWorker.js')).exportPerformance());
 await writeFile(resolve(output,name+'-before.json'),JSON.stringify(before)+'\n');await writeFile(resolve(output,name+'-after.json'),JSON.stringify(after)+'\n');assert.ok(serialAfter>serialBefore,'Stopped observation must preserve actual new Scene frames');
 assert.equal(before.countScope,'stopped');assert.equal(after.countScope,'stopped');
 assert.deepEqual({phase:after.phase,start:after.start,end:after.recordedEnd,frameCount:after.frameCount,rawCount:after.rawCount,frames:after.frames,raw:after.raw,counts:after.counts},{phase:before.phase,start:before.start,end:before.recordedEnd,frameCount:before.frameCount,rawCount:before.rawCount,frames:before.frames,raw:before.raw,counts:before.counts},name+' stopped numeric data changed while Scene kept rendering');
 return {serialBefore,serialAfter,frames:after.frameCount,countScope:after.countScope};
}

/** Verify native measurement rejection on a real HTTP404,and resume observation without replacing Scene rendering.
 * Modification:Codex,2026-11-01;verify immutable stopped counters on manual startup stop,real404abort,and normal native-frame completion.
 * @param {string} configPath Small functional canvas,real missing-image path and finite host deadline;not a performance scene.
 * @returns {Promise<void>} Native failed/normal measurement facts,one end marker per window and final GPU/request ownership.
 * @throws {Error} Actual error/Promise/marker/lifecycle mismatch after retaining source-bound failure evidence.
 */
export async function main(configPath){
 const c=JSON.parse(await readFile(configPath,'utf8')),project=await readProjectConfig('tools/projectConfig.json'),output=resolve(projectRoot,c.outputDirectory,new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));await mkdir(resolve(output,'sourceStore'),{recursive:true});
 const report={status:'running',scope:'Actual measurement failure/reentry calibration,not FPS or image-quality acceptance',errors:[],consoleErrors:[]};let browser,host,watchdog;
 try{
  const built=await build({absWorkingDir:projectRoot,entryPoints:{'performance/sceneWorker':'tests/browser/performance/sceneWorker.ts','performance/resourceWorker':'src/resource/resourceWorker.ts','performance/motionTask':'tests/browser/performance/motionTask.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true}),sources=[];
  for(const file of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),configPath,'tools/runPerformanceObserverAcceptance.mjs','tests/browser/performance/index.html','package-lock.json']){const bytes=await readFile(file),sha256=createHash('sha256').update(bytes).digest('hex'),snapshot=resolve(output,'sourceStore',sha256);await writeFile(snapshot,bytes);sources.push({path:file,sha256,snapshot});}await writeFile(resolve(output,'testBuildMetadata.json'),JSON.stringify({sources,metafile:built.metafile},null,2)+'\n');await writeFile(resolve(output,'buildMetadata.json'),await readFile(project.build.metadataPath));
  host=await startServer('127.0.0.1',0);browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:false,args:['--enable-unsafe-webgpu']});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},c.maximumMs);const page=await browser.newPage({viewport:{width:320,height:240},deviceScaleFactor:1});page.on('pageerror',error=>report.errors.push(error.message));page.on('console',message=>{if(message.type()==='error')report.consoleErrors.push(message.text());});
  await page.goto(host.url+'/tests/browser/performance/index.html');await page.waitForFunction(()=>window.initialize!==undefined);report.initial=await page.evaluate(c=>window.initialize(c),c);const worker=page.workers().find(worker=>worker.url().endsWith('/performance/sceneWorker.js'));await worker.evaluate(async()=>(await import('/testAssets/performance/sceneWorker.js')).finishStartupObservation());report.startupBoundary=await _verifyStopped(page,worker,output,'startup');
  // Attach rejection immediately,then verify the actual armed phase before starting the real failed request.
  const measurement=worker.evaluate(async()=>(await import('/testAssets/performance/sceneWorker.js')).measurePerformance(60000,'invalidLayer')).then(()=>({resolved:true}),error=>({resolved:false,error:error.message,stack:error.stack}));
  report.armed=await worker.evaluate(async()=>{const data=(await import('/testAssets/performance/sceneWorker.js')).exportPerformance();return {phase:data.phase,recordedEnd:data.recordedEnd,countScope:data.countScope};});assert.equal(report.armed.phase,'invalidLayer');assert.equal(report.armed.recordedEnd,undefined);assert.equal(report.armed.countScope,'live');
  await page.evaluate(async url=>{const layer=await viewer.scene.imageryLayers.add({source:{type:'url-template',url,tilingScheme:'web-mercator',maximumLevel:0}});window.failedLayer=layer;layer.addEventListener('error',event=>window.errors.push(event.message));await layer.readyPromise;},host.url+c.missingPath);
  report.measurement=await measurement;assert.equal(report.measurement.resolved,false);assert.match(report.measurement.error,/404/);
  const failed=await worker.evaluate(async()=>{const entry=await import('/testAssets/performance/sceneWorker.js');entry.finishStartupObservation();return {data:entry.exportPerformance(),endMarkers:performance.getEntriesByName('mapzeta.invalidLayer.end').length};});await writeFile(resolve(output,'failed-samples.json'),JSON.stringify(failed.data)+'\n');assert.equal(failed.endMarkers,1);assert.notEqual(failed.data.recordedEnd,undefined);assert.ok(failed.data.layerFailures.some(f=>/404/.test(f.message)));report.failedEndMarkers=failed.endMarkers;report.failedLayer=await page.evaluate(()=>failedLayer.getSnapshot());assert.equal(report.failedLayer.status,'failed');report.failedBoundary=await _verifyStopped(page,worker,output,'failed');
  await worker.evaluate(async()=>(await import('/testAssets/performance/sceneWorker.js')).measurePerformance(80,'observerReentry'));report.reentry=await worker.evaluate(async()=>{const data=(await import('/testAssets/performance/sceneWorker.js')).exportPerformance();return {frameCount:data.frameCount,totalSubmits:data.counts[data.names.indexOf('submit')],recordedEnd:data.recordedEnd,endMarkers:performance.getEntriesByName('mapzeta.observerReentry.end').length,errors:data.errors};});assert.ok(report.reentry.frameCount>0,'Actual native Scene must still submit new frames');assert.ok(report.reentry.totalSubmits>=report.reentry.frameCount,'Stopped totals must include the real recorded submits');assert.equal(report.reentry.endMarkers,1);assert.deepEqual(report.reentry.errors,[]);report.normalBoundary=await _verifyStopped(page,worker,output,'normal');
  await page.evaluate(()=>viewer.destroy());await page.waitForFunction(()=>window.retired!==undefined);report.final=await page.evaluate(()=>retired);assert.deepEqual(report.final,{textures:0,buffers:0,registry:0,requests:0,errors:[]});assert.deepEqual(report.errors,[]);report.status='passed';
 }catch(error){report.status='failed';report.failure=error.stack??String(error);process.exitCode=1;}
 finally{if(watchdog!==undefined)clearTimeout(watchdog);if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);await writeFile(resolve(output,'results.json'),JSON.stringify(report,null,2)+'\n');console.log('Native performance observer acceptance: '+resolve(output,'results.json'));}
}
if(process.argv[1]===fileURLToPath(import.meta.url))await main(process.argv[2]??'tools/performanceObserverAcceptanceConfig.json');
