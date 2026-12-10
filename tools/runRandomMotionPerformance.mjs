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
import {SegmentedNativePerformanceObserver} from './performance/SegmentedNativePerformanceObserver.mjs';
import {NetworkProtocolObserver} from './performance/NetworkProtocolObserver.mjs';
import {startOptimizedCesiumServer} from './performance/startOptimizedCesiumServer.mjs';
import {analyzePerformanceTrace} from './performance/analyzePerformanceTrace.mjs';
import {createRandomMotionPlan} from '../tests/browser/performance/createRandomMotionPlan.mjs';
import {NativeSweepCapture} from './performance/NativeSweepCapture.mjs';
const exec=promisify(execFile);
/** Stop one owned native recording and its browser trace together, before ETL merging can age out the matching GC events.
 * @param {NativeSweepCapture} capture The unique bounded WPR collector started for this run.
 * @param {NativePerformanceObserver} observer Same-browser GC trace and Scene clock marks.
 * @param {string} output Retained run directory.
 * @param {object} report Mutable host-only result record; no measured Worker polling occurs here.
 * @returns {Promise<void>} Both completion receipts, or a recorded failure without retry.
 * @throws {Error} Native export, lost browser events or bounded trace-export failure.
 */
async function _finishNativeCapture(capture,observer,output,report){
 const timer=setTimeout(()=>{report.traceExportTimedOut=true;observer.close();},30000);
 try{
  const [native,trace]=await Promise.allSettled([capture.stop(),observer.finish(resolve(output,'native-trace.json')).finally(()=>clearTimeout(timer))]);
  if(native.status==='fulfilled')report.nativeCapture=native.value;else report.nativeCaptureError=String(native.reason);
  if(trace.status==='fulfilled')report.trace={...trace.value,categories:observer.categories};else report.traceError=String(trace.reason);
  if(native.status==='rejected'||trace.status==='rejected')throw new Error('Paired native/browser capture export failed; both outcomes retained');
  assert.equal(report.trace.dataLossOccurred,false,'Same-event attribution requires a complete browser trace');
 }finally{clearTimeout(timer);report.traceExport=observer.exportState;observer.close();}
}
/** Await actual full readiness on distinct submissions,including outstanding native/fill tails when probed.
 * @param {import('playwright-core').Page} page Owned scene;errors remain observable.
 * @param {number} timeoutMs Frozen finite initialization/recovery deadline.
 * @param {number} samples Required distinct ready frame observations.
 * @param {import('playwright-core').Worker|undefined} worker Test-only preparation observer;ordinary controls omit it.
 * @param {number} expectedLayers Configured visible layer count,default20 for the original workload.
 * @param {boolean} expectedLighting Configured real Globe-lighting state;original100layer compatibility uses false.
 * @param {string} expectedEnvironmentStatus Required adopted environment state,ready by default or disabled for the original no-sky100layer fixture.
 * @returns {Promise<object>} Actual final Scene snapshot;does not submit frames.
 * @throws {Error} Native errors or nonconvergence with last actual state/preparation attached.
 * Modification: Codex,2026-10-31 — honor the requested one-layer diagnostic without weakening readiness for the original20layers.
 * Modification: Codex,2026-10-31 — accept the explicitly configured unlit/no-environment100layer fixture and the actual test Worker entry URL.
 */
export async function waitForPerformanceReady(page,timeoutMs,samples,worker,expectedLayers=20,expectedLighting=true,expectedEnvironmentStatus='ready'){const until=Date.now()+timeoutMs;let previous=-1,stable=0,state,preparation;while(Date.now()<until){state=await page.evaluate(()=>viewer.inspect());const errors=await page.evaluate(()=>window.errors);assert.deepEqual(errors,[]);if(state.frameSerial!==previous){const hdrReady=state.hdr?.status==='ready'||state.hdr?.status==='disabled'&&state.hdr.requested.enabled===false;let ready=state.globe?.tilesLoaded&&state.globe.activeLighting===expectedLighting&&state.imagery?.tilesLoaded&&state.imagery.visibleLayers===expectedLayers&&state.imagery.pendingImages===0&&state.environment?.status===expectedEnvironmentStatus&&hdrReady&&['ready','disabled'].includes(state.antiAliasing?.status);if(ready&&worker!==undefined){preparation=await worker.evaluate(async moduleUrl=>(await import(moduleUrl)).inspectPreparation(),worker.url());ready=preparation.pending===0&&preparation.fillingTiles===0;}stable=ready?stable+1:0;previous=state.frameSerial;if(stable===samples)return state;}await delay(50);}throw Object.assign(new Error(`Real${expectedLayers}layer full scene did not converge within the finite smoke deadline`),{state,preparation});}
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
async function _window(page,worker,session,durationMs,label,monitor,output,observer,network,plan,cpuProfileUs){
 await page.evaluate(({label,durationMs})=>window.setTestPhase((label==='stationary'?'静止观察':'随机移动')+' · '+durationMs/1000+'秒'),{label,durationMs});
 const memoryBefore=await observer?.memory();if(cpuProfileUs!==undefined)await observer.startCpuProfile(cpuProfileUs);const before=await readBrowserCpu(session),startedAt=Date.now(),requestsBefore=network.started;
 if(plan===undefined)await worker.evaluate(async({durationMs,label})=>(await import('/testAssets/performance/sceneWorker.js')).measurePerformance(durationMs,label),{durationMs,label});
 else await worker.evaluate(async plan=>(await import('/testAssets/performance/sceneWorker.js')).measureRandomMotion(plan),plan);
 const stoppedAt=Date.now(),after=await readBrowserCpu(session),cpuProfile=cpuProfileUs===undefined?undefined:await observer.stopCpuProfile(resolve(output,label+'.cpuprofile')),memoryAfter=await observer?.memory(),requestsAfter=network.started,data=await _export(worker);
 await writeFile(resolve(output,label+'-samples.json'),JSON.stringify(data)+'\n');
 if(plan!==undefined){assert.equal(data.motion.overflow,false);assert.equal(data.motion.recordedFrames,data.frameCount);assert.equal(data.motion.frameLabels.length,data.frameCount);assert.equal(data.motion.motionTimes.length,data.frameCount);}
 const gpu=monitor.rows.filter(row=>row.at>=startedAt&&row.at<=stoppedAt);
 return {startedAt,stoppedAt,...summarizePerformance(data),cpu:summarizeBrowserCpu(before,after),wholeCardGpu:gpu,resources:data.resources,errors:data.errors,memoryBefore,memoryAfter,observerNumericBytes:data.observerNumericBytes,bufferAllocations:data.bufferAllocations,allocationAttribution:data.allocationAttribution,networkRequests:requestsAfter-requestsBefore,cpuProfile};
}
/** Run the frozen original seeded trajectory once on the actual new Scene Worker.
 * @param {string} configPath Frozen physical-display scene,layerCount(default20),static window and declared random duration;the full original run is600000ms,a shorter diagnostic must retain its actual duration.
 * @returns {Promise<void>} Real phase records,source identity,GPU/CPU/frame/native object statistics and recovery evidence.
 * @throws {Error} Device/load/readiness/measurement failures after preserving every available adverse observation.
 * Modification: Codex,2026-10-31 — freeze DOM camera input,verify the stationary pose and retain actual state/budget on a failed long window.
 * Modification: Codex,2026-10-31 — isolate layer count and capture residency only at initialization/recovery boundaries,never inside measured frames.
 * Modification: Codex,2026-10-31 — retain the original10source/10copy structure and explicit environment expectations for the migrated100layer fixture.
 * Modification: Codex,2026-11-01 — optionally observe loading Network events through the existing passive host observer,closed before measured stationary/moving frames.
 * Modification: Codex,2026-11-01 — match the approved old fixture with an explicit isolated local server and headless physical-size mode;the normal default and product frame scheduling remain unchanged.
 * Modification: Codex,2026-11-02 — retain actual native Worker close events at normal shutdown and host-only phase checkpoints;neither observes nor drives measured frames.
 */
export async function main(configPath){
 const c=JSON.parse(await readFile(configPath,'utf8')),project=await readProjectConfig('tools/projectConfig.json'),output=resolve(projectRoot,c.outputDirectory,new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));await mkdir(resolve(output,'sourceStore'),{recursive:true});
 // Codex,2026-11-08: admit explicit host-only trace bounds once; large presentation traces are analyzed as streams after collection.
 if(c.traceFrameTimeline!==undefined)assert.equal(typeof c.traceFrameTimeline,'boolean');
 if(c.traceBufferSizeInKb!==undefined)assert.ok(Number.isInteger(c.traceBufferSizeInKb)&&c.traceBufferSizeInKb>=65536&&c.traceBufferSizeInKb<=1048576,'Trace ring must remain within64..1024MiB');
 if(c.deferTraceAnalysis!==undefined)assert.equal(typeof c.deferTraceAnalysis,'boolean');
 if(c.traceSegmentMs!==undefined){assert.ok(Number.isInteger(c.traceSegmentMs)&&c.traceSegmentMs>=2000&&c.traceSegmentMs<=5000,'Admitted trace segment duration');assert.ok(c.captureTrace===true&&c.deferTraceAnalysis===true,'Segmented traces require their explicit offline analyzer');}
 if(c.headless!==undefined)assert.equal(typeof c.headless,'boolean');if(c.sharedLocalReference!==undefined)assert.equal(typeof c.sharedLocalReference,'boolean');const layerCount=c.layerCount??20;assert.ok(Number.isInteger(layerCount)&&layerCount>0,'Configured layerCount must be a positive integer');if(c.cpuProfilePhases!==undefined){assert.ok(c.captureTrace===true,'CPU profiling needs the owned DevTools observer');assert.ok(Array.isArray(c.cpuProfilePhases)&&c.cpuProfilePhases.every(phase=>phase==='stationary'||phase==='moving'),'cpuProfilePhases');assert.ok(Number.isInteger(c.cpuProfileIntervalUs)&&c.cpuProfileIntervalUs>0,'cpuProfileIntervalUs');}if(c.imagerySources!==undefined){assert.equal(c.imagerySources.length*c.layerCopies,layerCount,'Original source/copy structure');assert.equal(new Set(c.imagerySources).size,c.imagerySources.length,'Original services must remain distinct');}
 const report={status:'running',pid:process.pid,layerCount,scope:`One frozen${c.movingMs}ms original-seed native trajectory with${layerCount}layers;not all14module completion or proof that rare native stalls are fixed`,errors:[],requestFailures:[],workers:[],uncollected:['Worker JS heap/GC attribution','Compositor presentation intervals','Additional fixed-label observer overhead beyond the separately measured base probe']};let browser,host,monitor,watchdog,page,worker,observer,loadingNetwork,nativeCapture;const network={started:0},workerClosures=[];
 try{
  // The measurement owns an exact accepted product,not whichever mix of old dist and new sources happens to be present.
  const acceptedBytes=await readFile(c.baseline),accepted=JSON.parse(acceptedBytes.toString('utf8'));let verifiedProductFiles=0;
  for(const item of accepted.files)if(item.path.startsWith('src/')||item.path.startsWith('packages/cesiumCore/')){assert.equal(createHash('sha256').update(await readFile(item.path)).digest('hex'),item.sha256,item.path);verifiedProductFiles++;}
  const ordinary=JSON.parse(await readFile(project.build.metadataPath,'utf8'));for(const item of [...ordinary.sources,...ordinary.outputs])assert.equal(createHash('sha256').update(await readFile(item.path)).digest('hex'),item.sha256,item.path);
  report.acceptedSource={path:c.baseline,sha256:createHash('sha256').update(acceptedBytes).digest('hex'),verifiedProductFiles};
  report.display=await readPrimaryDisplayMode();const {stdout}=await exec('C:/Windows/System32/nvidia-smi.exe',['--query-gpu=utilization.gpu','--format=csv,noheader,nounits'],{windowsHide:true});report.entryGpuPercent=Number(stdout.trim());assert.ok(report.entryGpuPercent<c.entryGpuLimit,'Whole-card GPU is busy before entry');
  await writeFile(resolve(output,'buildMetadata.json'),await readFile(project.build.metadataPath));
  const built=await build({absWorkingDir:projectRoot,entryPoints:{'performance/sceneWorker':c.sceneWorkerEntry??'tests/browser/performance/randomSceneWorker.ts','performance/resourceWorker':'src/resource/resourceWorker.ts','performance/motionTask':'tests/browser/performance/motionTask.ts'},define:{__MAPZETA_RETIRE_PRESENTATION_TEXTURE__:JSON.stringify(c.retirePresentationTexture??false),__MAPZETA_REPEAT_PRESENTATION_BORROW__:'false'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true}),sources=[];
  for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),'tools/performance/SegmentedNativePerformanceObserver.mjs',configPath,...(c.nativeCaptureConfig===undefined?[]:[c.nativeCaptureConfig,'tools/performance/NativeSweepCapture.mjs','tools/performance/collectNativeSweep.ps1','tools/performance/nativeSweep.wprp','tools/performance/nativeCadence.wprp']),'tools/runRandomMotionPerformance.mjs','tests/browser/performance/createRandomMotionPlan.mjs','tools/performance/summarizePerformance.mjs','tools/performance/readPrimaryDisplayMode.mjs','tools/performance/startWholeCardTelemetry.mjs','tests/browser/performance/index.html','tools/performance/NativePerformanceObserver.mjs','tools/performance/DevtoolsConnection.mjs','tools/performance/analyzePerformanceTrace.mjs','tools/performance/performanceStatistics.mjs','tools/performance/NetworkProtocolObserver.mjs','tools/performance/startOptimizedCesiumServer.mjs','tools/projectTools.mjs','tools/projectConfig.json','package-lock.json']){const bytes=await readFile(path),sha256=createHash('sha256').update(bytes).digest('hex'),snapshot=resolve(output,'sourceStore',sha256);await writeFile(snapshot,bytes);sources.push({path,sha256,snapshot});}await writeFile(resolve(output,'testBuildMetadata.json'),JSON.stringify({sources,metafile:built.metafile},null,2)+'\n');
  host=c.sharedLocalReference?await startOptimizedCesiumServer(output):await startServer('127.0.0.1',0);browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:c.headless??false,args:['--enable-unsafe-webgpu',...(c.captureTrace?['--enable-automation','--remote-debugging-port=0','--remote-debugging-address=127.0.0.1']:[])]});const session=await browser.newBrowserCDPSession();watchdog=setTimeout(()=>{report.watchdogExpired=true;observer?.close();void browser.close();},c.initialTimeoutMs+c.stationaryMs+c.movingMs+c.recoveryTimeoutMs+30000+(c.nativeCaptureConfig===undefined?0:300000));
  page=await browser.newPage(c.headless?{viewport:{width:report.display.physicalWidth,height:report.display.physicalHeight},deviceScaleFactor:1}:{viewport:null});const imageryPrefix=new URL(c.imageryUrl.split('{')[0],host.url).href;page.on('pageerror',error=>report.errors.push(error.message));page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});page.on('request',request=>{if(request.url().startsWith(imageryPrefix))network.started++;});page.on('requestfailed',request=>report.requestFailures.push({at:Date.now(),url:request.url(),failure:request.failure()?.errorText}));
  // These two host events are lifecycle evidence,not a per-frame observer.
  page.on('worker',owned=>{const record={url:owned.url(),closed:false};report.workers.push(record);workerClosures.push(new Promise(resolveClosed=>owned.once('close',()=>{record.closed=true;record.closedAt=Date.now();resolveClosed();})));});
  // Fullscreen is a real browser-window state;the requested physical drawing extent is verified independently below.
  const target=(await (await page.context().newCDPSession(page)).send('Target.getTargetInfo')).targetInfo;if(c.headless){report.nativeWindow={scope:'Headless actual GPU/compositor at current physical display extent;not physical scanout'};}else{const window=await session.send('Browser.getWindowForTarget',{targetId:target.targetId});await session.send('Browser.setWindowBounds',{windowId:window.windowId,bounds:{windowState:'fullscreen'}});report.nativeWindow=await session.send('Browser.getWindowBounds',{windowId:window.windowId});}if(c.captureTrace)observer=await NativePerformanceObserver.start(session,c.capturePresentation===true,c.gcOnlyTrace===true,c.traceFrameTimeline===true,c.traceBufferSizeInKb??65536);if(c.captureLoadingProtocol)loadingNetwork=await NetworkProtocolObserver.start(session,target.targetId,imageryPrefix);
  monitor=startWholeCardTelemetry();await monitor.ready;const started=Date.now();await page.goto(host.url+'/tests/browser/performance/index.html');await page.waitForFunction(()=>window.initialize!==undefined);report.initial=await page.evaluate(c=>window.initialize(c),{...c,width:report.display.physicalWidth,height:report.display.physicalHeight});worker=page.workers().find(worker=>worker.url().endsWith('performance/sceneWorker.js'));if(observer!==undefined){const resource=page.workers().find(worker=>worker.url().endsWith('performance/resourceWorker.js'));await observer.attachTargets(worker.url(),resource.url(),target.targetId);report.memoryInitial=await observer.memory();}if(c.allocationDiagnostics)await worker.evaluate(async()=>(await import('/testAssets/performance/sceneWorker.js')).observeBufferAllocations(true));if(c.allocationAttributionEvery!==undefined){assert.ok(Number.isInteger(c.allocationAttributionEvery)&&c.allocationAttributionEvery>0,'allocationAttributionEvery');await worker.evaluate(async every=>(await import('/testAssets/performance/sceneWorker.js')).observeAllocationAttribution(every),c.allocationAttributionEvery);}
  assert.equal(report.initial.presentation.width,report.display.physicalWidth);assert.equal(report.initial.presentation.height,report.display.physicalHeight);assert.equal(report.initial.layerSetup.length,layerCount);report.inputPolicy=await page.evaluate(()=>viewer.cameraController.configure({enableInputs:false}));report.ready=await waitForPerformanceReady(page,c.initialTimeoutMs,c.readinessSamples,worker,layerCount,c.enableLighting??true,c.expectedEnvironmentStatus??'ready');report.initializationMs=Date.now()-started;if(loadingNetwork!==undefined){report.loadingProtocol=await loadingNetwork.finish();loadingNetwork.close();loadingNetwork=undefined;}
  report.initialPreparation=await worker.evaluate(async moduleUrl=>(await import(moduleUrl)).inspectPreparation(),worker.url());await worker.evaluate(async()=>(await import('/testAssets/performance/sceneWorker.js')).finishStartupObservation());const initialization=await _export(worker);await writeFile(resolve(output,'initialization-samples.json'),JSON.stringify(initialization)+'\n');report.initialization=summarizePerformance(initialization);report.adapter=initialization.adapter;assert.equal(/swiftshader|software|warp/i.test(Object.values(report.adapter).join(' ')),false);report.readyBudget=await worker.evaluate(async()=>(await import('/testAssets/performance/sceneWorker.js')).inspectImageryBudget());report.phase='fully-ready-stationary';await writeFile(resolve(output,'progress.json'),JSON.stringify(report,null,2)+'\n');console.log('Performance '+layerCount+' layers initialized in '+report.initializationMs+'ms;fully ready stationary window starts');await delay(2000);
  report.stationaryCameraBefore=(await page.evaluate(()=>viewer.inspect())).camera;report.stationary=await _window(page,worker,session,c.stationaryMs,'stationary',monitor,output,observer,network,undefined,c.cpuProfilePhases?.includes('stationary')?c.cpuProfileIntervalUs:undefined);report.stationaryCameraAfter=(await page.evaluate(()=>viewer.inspect())).camera;assert.deepEqual(report.stationaryCameraAfter.position,report.stationaryCameraBefore.position,'Actual stationary camera position');assert.deepEqual(report.stationaryCameraAfter.direction,report.stationaryCameraBefore.direction,'Actual stationary camera direction');assert.deepEqual(report.stationaryCameraAfter.up,report.stationaryCameraBefore.up,'Actual stationary camera up');await writeFile(resolve(output,'progress.json'),JSON.stringify(report,null,2)+'\n');
  if(c.traceSegmentMs!==undefined){
   report.preMotionTrace=await observer.finish(resolve(output,'pre-motion-gc-trace.json'));observer.close();
   observer=await SegmentedNativePerformanceObserver.startSegments(session,output,c.traceSegmentMs);
   const resource=page.workers().find(owned=>owned.url().endsWith('performance/resourceWorker.js'));
   await observer.attachTargets(worker.url(),resource.url(),target.targetId);
   await observer.markScene('mapzeta.segmented.scene.identity');
   // Two real-scene exports must succeed before the sole system capture/motion window begins.
   await delay(c.traceSegmentMs*2+1000);report.presentationExportPreflight=observer.assertHealthy();
  }
  if(c.nativeCaptureConfig!==undefined){assert.ok(observer!==undefined,'Native pairing requires the same-browser trace');nativeCapture=await NativeSweepCapture.start(c.nativeCaptureConfig);report.nativeCollectorReady=nativeCapture.ready;}
  await delay(2000);const plan=createRandomMotionPlan({durationMs:c.movingMs,seed:c.randomSeed,longitude:c.longitude,latitude:c.latitude,altitude:c.altitude});await writeFile(resolve(output,'motion-plan.json'),JSON.stringify(plan,null,2)+'\n');report.motionPlan={seed:plan.seed,durationMs:plan.durationMs,segments:plan.segments.length,sampling:'Every admitted actual render via test-only beforeFrame hook;no frame driver replacement'};report.movingStartBudget=await worker.evaluate(async()=>(await import('/testAssets/performance/sceneWorker.js')).inspectImageryBudget());report.phase='moving';await writeFile(resolve(output,'progress.json'),JSON.stringify(report,null,2)+'\n');console.log('Performance '+layerCount+' layers stationary complete;'+c.movingMs/1000+'s original-seed motion starts');report.moving=await _window(page,worker,session,c.movingMs,'moving',monitor,output,observer,network,plan,c.cpuProfilePhases?.includes('moving')?c.cpuProfileIntervalUs:undefined);report.movingEndBudget=await worker.evaluate(async()=>(await import('/testAssets/performance/sceneWorker.js')).inspectImageryBudget());if(nativeCapture!==undefined){const owned=nativeCapture,trace=observer;nativeCapture=undefined;observer=undefined;await _finishNativeCapture(owned,trace,output,report);}await page.evaluate(()=>window.setTestPhase('移动后加载恢复'));report.recovered=await waitForPerformanceReady(page,c.recoveryTimeoutMs,c.readinessSamples,worker,layerCount,c.enableLighting??true,c.expectedEnvironmentStatus??'ready');report.recoveredBudget=await worker.evaluate(async()=>(await import('/testAssets/performance/sceneWorker.js')).inspectImageryBudget());await page.locator('canvas').screenshot({path:resolve(output,'recovered.png')});
  await page.evaluate(()=>viewer.destroy());let closeTimer;try{await Promise.race([Promise.all(workerClosures),new Promise((_,reject)=>{closeTimer=setTimeout(()=>reject(new Error('Actual performance Workers did not close within 5s after Viewer.destroy')),5000);})]);}finally{clearTimeout(closeTimer);}assert.equal(report.workers.length,2);assert.ok(report.workers.every(record=>record.closed));report.normalWorkerShutdown=true;report.final=await page.evaluate(()=>retired);assert.deepEqual(report.final,{textures:0,buffers:0,registry:0,requests:0,errors:[]});assert.deepEqual(report.errors,[]);assert.deepEqual(await page.evaluate(()=>errors),[]);assert.equal(report.stationary.overflow,false);assert.equal(report.moving.overflow,false);report.status='completed';
 }catch(error){report.status='failed';report.failure=error.stack??String(error);report.lastState=error.state;if(page!==undefined){try{report.lastState??=await page.evaluate(()=>viewer.inspect());report.layerStates=await page.evaluate(()=>window.layers?.map(layer=>layer.getSnapshot()));report.applicationErrors=await page.evaluate(()=>window.errors);}catch(diagnostic){report.layerObservationError=String(diagnostic);}}if(worker!==undefined){try{await worker.evaluate(async()=>(await import('/testAssets/performance/sceneWorker.js')).finishStartupObservation());const data=await _export(worker);await writeFile(resolve(output,'failed-samples.json'),JSON.stringify(data)+'\n');report.nativeFailure={layerFailures:data.layerFailures,resources:data.resources,diagnostics:data.resourceDiagnostics,firstBudget:data.firstFailureBudget,budget:await worker.evaluate(async()=>(await import('/testAssets/performance/sceneWorker.js')).inspectImageryBudget())};}catch(diagnostic){report.nativeObservationError=String(diagnostic);}}throw error;}
 finally{
  if(nativeCapture!==undefined){const owned=nativeCapture,trace=observer;nativeCapture=undefined;observer=undefined;try{await _finishNativeCapture(owned,trace,output,report);}catch(error){report.status='failed';report.nativeCaptureError=String(error);process.exitCode=1;}}
  if(loadingNetwork!==undefined){try{report.loadingProtocol=await loadingNetwork.finish();}catch(error){report.networkObservationError=String(error);}loadingNetwork.close();}
  if(observer!==undefined){
   report.phase='trace-export';await writeFile(resolve(output,'progress.json'),JSON.stringify(report,null,2)+'\n');
   // Host-only export deadline: the previous zero-byte native stream outlived the browser watchdog.
   const exportWatchdog=setTimeout(()=>{report.traceExportTimedOut=true;observer.close();},30000);
   try{report.trace={...(await observer.finish(resolve(output,'native-trace.json'))),categories:observer.categories};if(report.trace.dataLossOccurred){report.status='failed';process.exitCode=1;}}
   catch(error){report.status='failed';report.traceError=String(error);process.exitCode=1;}
   finally{clearTimeout(exportWatchdog);report.traceExport=observer.exportState;observer.close();}
  }
  if(watchdog!==undefined)clearTimeout(watchdog);if(monitor!==undefined){monitor.child.kill();report.telemetry={rows:monitor.rows,exit:await monitor.done};}report.workersClosedBeforeBrowserClose=report.workers.length===2&&report.workers.every(record=>record.closed);if(browser!==undefined)await browser.close();if(host!==undefined){if(c.sharedLocalReference)await writeFile(resolve(output,'servedInputs.json'),JSON.stringify([...host.records],null,2)+'\n');await closeServer(host.server);}
  if(c.deferTraceAnalysis===true)report.traceAnalysisDeferred={reason:'Explicit diagnostic configuration: stream the large native trace offline;no GC/native attribution is claimed by this capture result.'};
  if(report.status==='completed'&&report.trace!==undefined&&c.deferTraceAnalysis!==true){try{const analysis=await analyzePerformanceTrace(output,report);report.analysis={path:resolve(output,'native-analysis.json'),traceSha256:analysis.traceSha256};report.uncollected=report.uncollected.filter(value=>value!=='Worker JS heap/GC attribution');}catch(error){report.status='failed';report.analysisError=String(error);process.exitCode=1;}}
  report.phase='finished';await writeFile(resolve(output,'results.json'),JSON.stringify(report,null,2)+'\n');console.log('Random motion performance: '+resolve(output,'results.json'));
 }
}
if(process.argv[1]===fileURLToPath(import.meta.url)){try{await main(process.argv[2]??'tools/randomMotionPerformanceConfig.json');}catch(error){console.error(error);process.exitCode=1;}}
