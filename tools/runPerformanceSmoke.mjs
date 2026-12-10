import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {cpus} from 'node:os';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {projectRoot,readProjectConfig,startServer,closeServer} from './projectTools.mjs';
import {readPrimaryDisplayMode} from './performance/readPrimaryDisplayMode.mjs';
import {startWholeCardTelemetry} from './performance/startWholeCardTelemetry.mjs';
import {summarizePerformance} from './performance/summarizePerformance.mjs';
import {NativePerformanceObserver} from './performance/NativePerformanceObserver.mjs';
import {analyzePerformanceTrace} from './performance/analyzePerformanceTrace.mjs';
const exec=promisify(execFile);
/** Await actual full readiness on distinct submissions,including outstanding native/fill tails when probed.
 * @param {import('playwright-core').Page} page Owned twenty-layer scene;errors remain observable.
 * @param {number} timeoutMs Frozen finite initialization/recovery deadline.
 * @param {number} samples Required distinct ready frame observations.
 * @param {import('playwright-core').Worker|undefined} worker Test-only preparation observer;ordinary controls omit it.
 * @returns {Promise<object>} Actual final Scene snapshot;does not submit frames.
 * @throws {Error} Native errors or nonconvergence with last actual state/preparation attached.
 * Modification: Codex,2026-10-31 — import the actual test Worker entry;an alternate calibration entry must not initialize another Scene runtime.
 */
export async function waitForPerformanceReady(page,timeoutMs,samples,worker){const until=Date.now()+timeoutMs;let previous=-1,stable=0,state,preparation;while(Date.now()<until){state=await page.evaluate(()=>viewer.inspect());const errors=await page.evaluate(()=>window.errors);assert.deepEqual(errors,[]);if(state.frameSerial!==previous){const hdrReady=state.hdr?.status==='ready'||state.hdr?.status==='disabled'&&state.hdr.requested.enabled===false;let ready=state.globe?.tilesLoaded&&state.globe.activeLighting&&state.imagery?.tilesLoaded&&state.imagery.visibleLayers===20&&state.imagery.pendingImages===0&&state.environment?.status==='ready'&&hdrReady&&['ready','disabled'].includes(state.antiAliasing?.status);if(ready&&worker!==undefined){preparation=await worker.evaluate(async moduleUrl=>(await import(moduleUrl)).inspectPreparation(),worker.url());ready=preparation.pending===0&&preparation.fillingTiles===0;}stable=ready?stable+1:0;previous=state.frameSerial;if(stable===samples)return state;}await delay(50);}throw Object.assign(new Error('Real20layer full scene did not converge within the finite smoke deadline'),{state,preparation});}
/** Read cumulative browser-instance process CPU at phase boundaries,not inside measured frames.
 * @param {import('playwright-core').CDPSession} session Owned browser-root session.
 * @returns {Promise<{at:number,processes:{id:number,cpuTime:number}[]}>} Host timestamp and actual native process CPU seconds.
 * @throws {Error} Actual native query failure.
 */
export async function readBrowserCpu(session){return {at:Date.now(),processes:(await session.send('SystemInfo.getProcessInfo')).processInfo};}
/** Report core-equivalent and whole-host-normalized CPU separately.
 * @param {{at:number,processes:{id:number,cpuTime:number}[]}} before Native start counters.
 * @param {{at:number,processes:{id:number,cpuTime:number}[]}} after Native end counters.
 * @returns {{cpuSeconds:number,wallSeconds:number,coreEquivalentPercent:number,hostNormalizedPercent:number,logicalProcessors:number,processes:object[]}} Matched-process CPU;not per-frame thread CPU.
 */
export function summarizeBrowserCpu(before,after){let seconds=0;const previous=new Map(before.processes.map(row=>[row.id,row.cpuTime]));for(const row of after.processes)if(previous.has(row.id))seconds+=Math.max(0,row.cpuTime-previous.get(row.id));const wall=(after.at-before.at)/1000;return {cpuSeconds:seconds,wallSeconds:wall,coreEquivalentPercent:seconds/wall*100,hostNormalizedPercent:seconds/wall/cpus().length*100,logicalProcessors:cpus().length,processes:after.processes};}
/** @private Export only after native observation stops;retain all frame rows,not just favorable percentiles. */
async function _export(worker){return worker.evaluate(async()=>(await import('/testAssets/performance/sceneWorker.js')).exportPerformance());}
/** @private Run one finite window via actual future native frames;there is no Worker polling or timer rendering. */
async function _window(worker,session,durationMs,label,monitor,output,observer,network){
 const memoryBefore=await observer?.memory(),before=await readBrowserCpu(session),startedAt=Date.now(),requestsBefore=network.started;
 await worker.evaluate(async({durationMs,label})=>(await import('/testAssets/performance/sceneWorker.js')).measurePerformance(durationMs,label),{durationMs,label});
 const stoppedAt=Date.now(),after=await readBrowserCpu(session),memoryAfter=await observer?.memory(),requestsAfter=network.started,data=await _export(worker);
 await writeFile(resolve(output,label+'-samples.json'),JSON.stringify(data)+'\n');
 const gpu=monitor.rows.filter(row=>row.at>=startedAt&&row.at<=stoppedAt);
 return {startedAt,stoppedAt,...summarizePerformance(data),cpu:summarizeBrowserCpu(before,after),wholeCardGpu:gpu,resources:data.resources,errors:data.errors,memoryBefore,memoryAfter,observerNumericBytes:data.observerNumericBytes,bufferAllocations:data.bufferAllocations,networkRequests:requestsAfter-requestsBefore};
}
/** Run one bounded main-display20layer measurement trial before freezing complete final acceptance.
 * @param {string} configPath Frozen smoke settings;screen dimensions are queried from Windows on each launch.
 * @returns {Promise<void>} Real phase records,source identity,GPU/CPU/frame/native object statistics and recovery evidence.
 * @throws {Error} Device/load/readiness/measurement failures after preserving every available adverse observation.
 */
export async function main(configPath){
 const c=JSON.parse(await readFile(configPath,'utf8')),project=await readProjectConfig('tools/projectConfig.json'),output=resolve(projectRoot,c.outputDirectory,new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));await mkdir(resolve(output,'sourceStore'),{recursive:true});
 const report={status:'running',scope:'Finite performance instrumentation smoke,not final14module/performance acceptance',errors:[],requestFailures:[],uncollected:['Worker JS heap/GC attribution','Compositor presentation intervals','Observer overhead comparison with ordinary unprobed Worker']};let browser,host,monitor,watchdog,page,worker,observer;const network={started:0};
 try{
  // The measurement owns an exact accepted product,not whichever mix of old dist and new sources happens to be present.
  const acceptedBytes=await readFile(c.baseline),accepted=JSON.parse(acceptedBytes.toString('utf8'));let verifiedProductFiles=0;
  for(const item of accepted.files)if(item.path.startsWith('src/')||item.path.startsWith('packages/cesiumCore/')){assert.equal(createHash('sha256').update(await readFile(item.path)).digest('hex'),item.sha256,item.path);verifiedProductFiles++;}
  const ordinary=JSON.parse(await readFile(project.build.metadataPath,'utf8'));for(const item of [...ordinary.sources,...ordinary.outputs])assert.equal(createHash('sha256').update(await readFile(item.path)).digest('hex'),item.sha256,item.path);
  report.acceptedSource={path:c.baseline,sha256:createHash('sha256').update(acceptedBytes).digest('hex'),verifiedProductFiles};
  report.display=await readPrimaryDisplayMode();const {stdout}=await exec('C:/Windows/System32/nvidia-smi.exe',['--query-gpu=utilization.gpu','--format=csv,noheader,nounits'],{windowsHide:true});report.entryGpuPercent=Number(stdout.trim());assert.ok(report.entryGpuPercent<c.entryGpuLimit,'Whole-card GPU is busy before entry');
  await writeFile(resolve(output,'buildMetadata.json'),await readFile(project.build.metadataPath));
  const built=await build({absWorkingDir:projectRoot,entryPoints:{'performance/sceneWorker':'tests/browser/performance/sceneWorker.ts','performance/resourceWorker':'src/resource/resourceWorker.ts','performance/motionTask':'tests/browser/performance/motionTask.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true}),sources=[];
  for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),configPath,'tools/runPerformanceSmoke.mjs','tools/performance/summarizePerformance.mjs','tools/performance/readPrimaryDisplayMode.mjs','tools/performance/startWholeCardTelemetry.mjs','tests/browser/performance/index.html','tools/performance/NativePerformanceObserver.mjs','tools/performance/DevtoolsConnection.mjs','tools/performance/analyzePerformanceTrace.mjs','tools/performance/performanceStatistics.mjs','package-lock.json']){const bytes=await readFile(path),sha256=createHash('sha256').update(bytes).digest('hex'),snapshot=resolve(output,'sourceStore',sha256);await writeFile(snapshot,bytes);sources.push({path,sha256,snapshot});}await writeFile(resolve(output,'testBuildMetadata.json'),JSON.stringify({sources,metafile:built.metafile},null,2)+'\n');
  host=await startServer('127.0.0.1',0);browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:false,args:['--enable-unsafe-webgpu',...(c.captureTrace?['--enable-automation','--remote-debugging-port=0','--remote-debugging-address=127.0.0.1']:[])]});const session=await browser.newBrowserCDPSession();watchdog=setTimeout(()=>{report.watchdogExpired=true;observer?.close();void browser.close();},c.initialTimeoutMs+c.stationaryMs+c.movingMs+c.recoveryTimeoutMs+30000);
  page=await browser.newPage({viewport:null});page.on('pageerror',error=>report.errors.push(error.message));page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});page.on('request',request=>{if(request.url().startsWith(c.imageryUrl.split('{')[0]))network.started++;});page.on('requestfailed',request=>report.requestFailures.push({at:Date.now(),url:request.url(),failure:request.failure()?.errorText}));
  // Fullscreen is a real browser-window state;the requested physical drawing extent is verified independently below.
  const target=(await (await page.context().newCDPSession(page)).send('Target.getTargetInfo')).targetInfo;const window=await session.send('Browser.getWindowForTarget',{targetId:target.targetId});await session.send('Browser.setWindowBounds',{windowId:window.windowId,bounds:{windowState:'fullscreen'}});report.nativeWindow=await session.send('Browser.getWindowBounds',{windowId:window.windowId});if(c.captureTrace)observer=await NativePerformanceObserver.start(session,c.capturePresentation===true,c.gcOnlyTrace===true);
  monitor=startWholeCardTelemetry();await monitor.ready;const started=Date.now();await page.goto(host.url+'/tests/browser/performance/index.html');await page.waitForFunction(()=>window.initialize!==undefined);report.initial=await page.evaluate(c=>window.initialize(c),{...c,width:report.display.physicalWidth,height:report.display.physicalHeight});worker=page.workers().find(worker=>worker.url().endsWith('performance/sceneWorker.js'));if(observer!==undefined){const resource=page.workers().find(worker=>worker.url().endsWith('performance/resourceWorker.js'));await observer.attachTargets(worker.url(),resource.url(),target.targetId);report.memoryInitial=await observer.memory();}if(c.allocationDiagnostics)await worker.evaluate(async()=>(await import('/testAssets/performance/sceneWorker.js')).observeBufferAllocations(true));
  assert.equal(report.initial.presentation.width,report.display.physicalWidth);assert.equal(report.initial.presentation.height,report.display.physicalHeight);report.ready=await waitForPerformanceReady(page,c.initialTimeoutMs,c.readinessSamples,worker);report.initializationMs=Date.now()-started;
  report.initialPreparation=await worker.evaluate(async moduleUrl=>(await import(moduleUrl)).inspectPreparation(),worker.url());await worker.evaluate(async()=>(await import('/testAssets/performance/sceneWorker.js')).finishStartupObservation());const initialization=await _export(worker);await writeFile(resolve(output,'initialization-samples.json'),JSON.stringify(initialization)+'\n');report.initialization=summarizePerformance(initialization);report.adapter=initialization.adapter;assert.equal(/swiftshader|software|warp/i.test(Object.values(report.adapter).join(' ')),false);await delay(2000);
  report.stationary=await _window(worker,session,c.stationaryMs,'stationary',monitor,output,observer,network);await writeFile(resolve(output,'progress.json'),JSON.stringify(report,null,2)+'\n');
  await delay(2000);const id=await page.evaluate(c=>viewer.scene.frameTasks.addWorkerTask({moduleId:'performanceMotion',version:'1',options:{durationMs:c.movingMs,longitude:c.longitude,latitude:c.latitude,altitude:c.altitude}}),c);report.moving=await _window(worker,session,c.movingMs,'moving',monitor,output,observer,network);await page.evaluate(id=>viewer.scene.frameTasks.removeWorkerTask(id),id);report.recovered=await waitForPerformanceReady(page,c.recoveryTimeoutMs,c.readinessSamples,worker);await page.locator('canvas').screenshot({path:resolve(output,'recovered.png')});
  await page.evaluate(()=>viewer.destroy());report.final=await page.evaluate(()=>retired);assert.deepEqual(report.final,{textures:0,buffers:0,registry:0,requests:0,errors:[]});assert.deepEqual(report.errors,[]);assert.deepEqual(await page.evaluate(()=>errors),[]);assert.equal(report.stationary.overflow,false);assert.equal(report.moving.overflow,false);report.status='completed';
 }catch(error){report.status='failed';report.failure=error.stack??String(error);report.lastState=error.state;if(page!==undefined){try{report.layerStates=await page.evaluate(()=>window.layers?.map(layer=>layer.getSnapshot()));report.applicationErrors=await page.evaluate(()=>window.errors);}catch(diagnostic){report.layerObservationError=String(diagnostic);}}if(worker!==undefined){try{await worker.evaluate(async()=>(await import('/testAssets/performance/sceneWorker.js')).finishStartupObservation());const data=await _export(worker);await writeFile(resolve(output,'failed-samples.json'),JSON.stringify(data)+'\n');report.nativeFailure={layerFailures:data.layerFailures,resources:data.resources,diagnostics:data.resourceDiagnostics};}catch(diagnostic){report.nativeObservationError=String(diagnostic);}}throw error;}
 finally{
  if(observer!==undefined){
   report.phase='trace-export';await writeFile(resolve(output,'progress.json'),JSON.stringify(report,null,2)+'\n');
   // Host-only export deadline: the previous zero-byte native stream outlived the browser watchdog.
   const exportWatchdog=setTimeout(()=>{report.traceExportTimedOut=true;observer.close();},30000);
   try{report.trace={...(await observer.finish(resolve(output,'native-trace.json'))),categories:observer.categories};if(report.trace.dataLossOccurred){report.status='failed';process.exitCode=1;}}
   catch(error){report.status='failed';report.traceError=String(error);process.exitCode=1;}
   finally{clearTimeout(exportWatchdog);report.traceExport=observer.exportState;observer.close();}
  }
  if(watchdog!==undefined)clearTimeout(watchdog);if(monitor!==undefined){monitor.child.kill();report.telemetry={rows:monitor.rows,exit:await monitor.done};}if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);
  if(report.status==='completed'&&report.trace!==undefined){try{const analysis=await analyzePerformanceTrace(output,report);report.analysis={path:resolve(output,'native-analysis.json'),traceSha256:analysis.traceSha256};report.uncollected=report.uncollected.filter(value=>value!=='Worker JS heap/GC attribution');}catch(error){report.status='failed';report.analysisError=String(error);process.exitCode=1;}}
  report.phase='finished';await writeFile(resolve(output,'results.json'),JSON.stringify(report,null,2)+'\n');console.log('Performance smoke: '+resolve(output,'results.json'));
 }
}
if(process.argv[1]===fileURLToPath(import.meta.url)){try{await main(process.argv[2]??'tools/performanceSmokeConfig.json');}catch(error){console.error(error);process.exitCode=1;}}
