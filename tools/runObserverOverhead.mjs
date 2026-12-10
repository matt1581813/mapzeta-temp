import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {projectRoot,readProjectConfig,startServer,closeServer} from './projectTools.mjs';
import {waitForPerformanceReady,readBrowserCpu,summarizeBrowserCpu} from './runRandomMotionPerformance.mjs';
import {readPrimaryDisplayMode} from './performance/readPrimaryDisplayMode.mjs';
import {startWholeCardTelemetry} from './performance/startWholeCardTelemetry.mjs';
import {DevtoolsConnection} from './performance/DevtoolsConnection.mjs';
import {NativePerformanceObserver} from './performance/NativePerformanceObserver.mjs';
import {NativeSweepCapture} from './performance/NativeSweepCapture.mjs';
const exec=promisify(execFile);

/** @private Start one native trace on the same owned ordinary Worker;all calls occur between windows. */
async function _openTrace(session,worker,resource,target,c){
 const observer=await NativePerformanceObserver.start(session,c.capturePresentation??false,true,c.nativeFrameEvents??false,c.traceBufferSizeInKb??65536);
 await observer.attachTargets(worker.url(),resource.url(),target.targetId);await observer.markScene('mapzeta.observer.scene.identity');return observer;
}
/** @private Bound and log one host-side export;the current operation survives failures in the run report. */
async function _exportTrace(observer,output,name,report,timeoutMs){
 console.log('Exporting '+name);const timer=setTimeout(()=>{report.traceExportTimedOut=true;observer.close();},timeoutMs);
 try{const trace=await observer.finish(resolve(output,name));assert.equal(trace.dataLossOccurred,false);console.log('Exported '+name+' · '+trace.bytesWritten+' bytes');return trace;}
 finally{clearTimeout(timer);(report.traceExports??=[]).push({name,state:observer.exportState});}
}

/** @private Measure all controls with the same boundary-only real Scene frame counter,not a main-page FPS surrogate.
 * Modification: Codex,2026-10-31 — place native Scene phase marks outside the unmodified measured frame loop.
 */
async function _window(page,worker,session,observer,monitor,durationMs,label,probed,output,network){
 await page.evaluate(({label,durationMs})=>window.setTestPhase((label==='stationary'?'自然GC · 静止':'自然GC · 移动')+' · '+durationMs/1000+'秒'),{label,durationMs});
 if(probed)await worker.evaluate(async({durationMs,label,moduleUrl})=>{void(await import(moduleUrl)).measurePerformance(durationMs,label);},{durationMs,label,moduleUrl:worker.url()});
 const memoryBefore=await observer.memory(),cpuBefore=await readBrowserCpu(session),before=await page.evaluate(()=>viewer.inspect()),startedAt=Date.now(),requestsBefore=network.started;
 const nativeStart=observer.categories===undefined?undefined:await observer.markScene('mapzeta.observer.'+label+'.start');
 await delay(durationMs+100);
 const nativeEnd=observer.categories===undefined?undefined:await observer.markScene('mapzeta.observer.'+label+'.end');
 const stoppedAt=Date.now(),after=await page.evaluate(()=>viewer.inspect()),cpuAfter=await readBrowserCpu(session),memoryAfter=await observer.memory(),frames=after.frameSerial-before.frameSerial,elapsedSceneMs=after.timestamp-before.timestamp;
 assert.ok(frames>0&&elapsedSceneMs>0,'Actual Scene must continue submitting fresh frames');
 let probe;if(probed){probe=await worker.evaluate(async moduleUrl=>(await import(moduleUrl)).exportPerformance(),worker.url());assert.equal(probe.overflow,false);assert.notEqual(probe.recordedEnd,undefined,'The finite recorder must complete before export');await writeFile(resolve(output,label+'-samples.json'),JSON.stringify(probe)+'\n');}
 return {startedAt,stoppedAt,nativeStart,nativeEnd,frameCounterFps:frames/elapsedSceneMs*1000,frames,elapsedSceneMs,before,after,cpu:summarizeBrowserCpu(cpuBefore,cpuAfter),memoryBefore,memoryAfter,wholeCardGpu:monitor.rows.filter(row=>row.at>=startedAt&&row.at<=stoppedAt),observerNumericBytes:probe?.observerNumericBytes??0,gpuFactoryObservation:probe?.gpuFactoryObservation,nativeFactoryIdentity:probe?.nativeFactoryIdentity,networkRequests:network.started-requestsBefore};
}

/** @private Run one independently owned browser control;no Scene/Resource prototype is changed in ordinary controls.
 * Modification: Codex,2026-10-31 — an explicitly flagged separate allocation diagnostic samples only around moving;normal controls never enable the heap sampler.
 * Modification: Codex,2026-11-07 — optional bounded presentation capture starts after readiness;an unstarted trace is not exported on a load timeout.
 */
async function _run(c,profile,output,project,display){
 const report={status:'running',profile,errors:[],display,windows:{stationaryMs:c.stationaryMs,movingMs:c.movingMs},unobserved:profile.probed?[]:['Per-frame native creation/CPU intervals and final GPU owner counters are intentionally absent in the ordinary control.']};
 let host,browser,observer,monitor,watchdog,page,nativeCapture,traceExportAttempted=false;const network={started:0};
 try{
  const gpu=await exec('C:/Windows/System32/nvidia-smi.exe',['--query-gpu=utilization.gpu','--format=csv,noheader,nounits'],{windowsHide:true});report.entryGpuPercent=Number(gpu.stdout.trim());assert.ok(report.entryGpuPercent<c.entryGpuLimit,'Whole-card GPU is busy before comparison entry');
  host=await startServer('127.0.0.1',0);browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:false,args:['--enable-unsafe-webgpu','--enable-automation','--remote-debugging-port=0','--remote-debugging-address=127.0.0.1']});
  const session=await browser.newBrowserCDPSession();watchdog=setTimeout(()=>{report.watchdogExpired=true;observer?.close();void browser.close();},c.initialTimeoutMs+c.stationaryMs+c.movingMs+c.recoveryTimeoutMs+(!profile.trace?30000:c.nativeCaptureConfig!==undefined?330000:c.tracePerWindow?3*(c.traceExportTimeoutMs??180000)+(c.tracePreflightMs??0):30000));
  page=await browser.newPage({viewport:null});page.on('pageerror',error=>report.errors.push(error.message));page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});page.on('request',request=>{if(request.url().startsWith(c.imageryUrl.split('{')[0]))network.started++;});
  const target=(await(await page.context().newCDPSession(page)).send('Target.getTargetInfo')).targetInfo,window=await session.send('Browser.getWindowForTarget',{targetId:target.targetId});await session.send('Browser.setWindowBounds',{windowId:window.windowId,bounds:{windowState:'fullscreen'}});
  observer=profile.trace&&!c.traceAfterReady?await NativePerformanceObserver.start(session,c.capturePresentation??false,true,c.nativeFrameEvents??false,c.traceBufferSizeInKb??65536):new NativePerformanceObserver(await DevtoolsConnection.connect(session));
  monitor=startWholeCardTelemetry();await monitor.ready;const started=Date.now();await page.goto(host.url+'/tests/browser/performance/index.html');await page.waitForFunction(()=>window.initialize!==undefined);report.initial=await page.evaluate(c=>window.initialize(c),{...c,width:display.physicalWidth,height:display.physicalHeight,observer:profile.probed?'probed':'ordinary',performanceWorkerBaseUrl:profile.gpuFactoryCounters===false?'/testAssets/performanceTiming/':undefined});assert.equal(report.initial.presentation.width,display.physicalWidth);assert.equal(report.initial.presentation.height,display.physicalHeight);
  const worker=page.workers().find(item=>item.url().endsWith('/sceneWorker.js')),resource=page.workers().find(item=>item.url().endsWith('/resourceWorker.js'));assert.ok(worker!==undefined&&resource!==undefined);report.workerUrls={scene:worker.url(),resource:resource.url()};await observer.attachTargets(worker.url(),resource.url(),target.targetId);
  if(profile.trace&&!c.traceAfterReady)report.sceneIdentity=await observer.markScene('mapzeta.observer.scene.identity');
  report.ready=await waitForPerformanceReady(page,c.initialTimeoutMs,c.readinessSamples,profile.probed?worker:undefined,c.layerCount??20,c.enableLighting??true,c.expectedEnvironmentStatus??'ready');report.initializationMs=Date.now()-started;if(profile.probed){report.initialPreparation=await worker.evaluate(async moduleUrl=>(await import(moduleUrl)).inspectPreparation(),worker.url());assert.deepEqual(report.initialPreparation,{pending:0,fillingTiles:0});await worker.evaluate(async moduleUrl=>(await import(moduleUrl)).finishStartupObservation(),worker.url());}await delay(2000);
  // Deferred native capture excludes loading;ordinary product methods remain untouched.
  if(profile.probed&&profile.passLabels)await worker.evaluate(async moduleUrl=>(await import(moduleUrl)).observePassLabels(true),worker.url());
  if(profile.trace&&c.tracePreflightMs!==undefined){
   observer.close();observer=await _openTrace(session,worker,resource,target,c);traceExportAttempted=false;
   report.preflight={start:await observer.markScene('mapzeta.preflight.start')};await delay(c.tracePreflightMs);report.preflight.end=await observer.markScene('mapzeta.preflight.end');
   traceExportAttempted=true;report.preflight.trace=await _exportTrace(observer,output,'preflight-trace.json',report,c.traceExportTimeoutMs??180000);observer.close();
   await writeFile(resolve(output,'progress.json'),JSON.stringify(report,null,2)+'\n');
  }
  if(c.nativeCaptureConfig!==undefined){console.log('Scene ready;starting bounded native collector');nativeCapture=await NativeSweepCapture.start(c.nativeCaptureConfig);report.nativeCollectorReady=nativeCapture.ready;}
  if(profile.trace&&c.traceAfterReady){observer.close();observer=await _openTrace(session,worker,resource,target,c);traceExportAttempted=false;}report.traceCategories=observer.categories;
  report.stationary=await _window(page,worker,session,observer,monitor,c.stationaryMs,'stationary',profile.probed,output,network);await writeFile(resolve(output,'progress.json'),JSON.stringify(report,null,2)+'\n');await delay(2000);
  if(profile.probed&&profile.passLabels)report.stationary.passAudit=await worker.evaluate(async moduleUrl=>(await import(moduleUrl)).exportPassAudit(),worker.url());
  if(profile.trace&&c.tracePerWindow){traceExportAttempted=true;report.stationary.trace=await _exportTrace(observer,output,'stationary-trace.json',report,c.traceExportTimeoutMs??180000);observer.close();await writeFile(resolve(output,'progress.json'),JSON.stringify(report,null,2)+'\n');observer=await _openTrace(session,worker,resource,target,c);traceExportAttempted=false;}
  if(profile.probed){assert.equal(report.stationary.gpuFactoryObservation,profile.gpuFactoryCounters!==false);for(const [name,retained]of Object.entries(report.stationary.nativeFactoryIdentity))assert.equal(retained,name==='submit'?false:profile.gpuFactoryCounters===false,'Actual native method identity: '+name);}
  if(c.captureStationaryImage)await page.locator('canvas').screenshot({path:resolve(output,'stationary.png')});
  // Allocation tracing is a separate intrusive diagnostic. Its stop/export is
  // outside the measured end mark;never call getSamplingProfile mid-window.
  if(profile.allocationSampling!==undefined){report.allocationStart=await observer.markScene('mapzeta.allocations.start');await observer.startAllocationSampling(profile.allocationSampling.samplingInterval);report.measurementQualification='Allocation sampling enabled:diagnostic only,not a normal performance result or reclaimed-object-type census.';}
  const motion=await page.evaluate(c=>viewer.scene.frameTasks.addWorkerTask({moduleId:'performanceMotion',version:'1',options:{durationMs:c.movingMs,longitude:c.longitude,latitude:c.latitude,altitude:c.altitude}}),c);report.moving=await _window(page,worker,session,observer,monitor,c.movingMs,'moving',profile.probed,output,network);
  if(profile.probed&&profile.passLabels)report.moving.passAudit=await worker.evaluate(async moduleUrl=>(await import(moduleUrl)).exportPassAudit(),worker.url());
  if(profile.trace&&c.tracePerWindow){traceExportAttempted=true;report.moving.trace=await _exportTrace(observer,output,'moving-trace.json',report,c.traceExportTimeoutMs??180000);observer.close();report.trace={segmented:true,dataLossOccurred:false,files:['stationary-trace.json','moving-trace.json']};}
  // End the native evidence window before potentially slow network recovery.
  // The collector's deadline also covers host/browser failure;never poll a frame.
  if(nativeCapture!==undefined){
   const capture=nativeCapture;nativeCapture=undefined;traceExportAttempted=true;
   // Freeze both streams together;WPR merge can take tens of seconds and must
   // not push the measured frames out of the Chromium circular buffer.
   const timer=setTimeout(()=>{report.traceExportTimedOut=true;observer.close();},300000);
   const [nativeResult,traceResult]=await Promise.allSettled([capture.stop(),observer.finish(resolve(output,'native-trace.json'))]);clearTimeout(timer);
   if(nativeResult.status==='fulfilled')report.nativeCapture=nativeResult.value;else report.nativeCaptureError=String(nativeResult.reason);
   if(traceResult.status==='fulfilled')report.trace=traceResult.value;else report.traceError=String(traceResult.reason);
   assert.equal(nativeResult.status,'fulfilled',report.nativeCaptureError);assert.equal(traceResult.status,'fulfilled',report.traceError);assert.equal(report.trace.dataLossOccurred,false);
  }
  if(observer.allocationSamplingActive){report.allocationStop=await observer.markScene('mapzeta.allocations.stopRequested');report.allocations=await observer.stopAllocationSampling(resolve(output,'allocation-profile.json'));}
  await page.evaluate(id=>viewer.scene.frameTasks.removeWorkerTask(id),motion);report.recovered=await waitForPerformanceReady(page,c.recoveryTimeoutMs,c.readinessSamples,profile.probed?worker:undefined,c.layerCount??20,c.enableLighting??true,c.expectedEnvironmentStatus??'ready');
  // Subscribe before actual termination;ordinary controls retain the unmodified production Worker.
  const closed=Promise.all([worker,resource].map(item=>new Promise(done=>item.once('close',done))));await page.evaluate(()=>viewer.destroy());await closed;
  if(profile.probed){report.final=await page.evaluate(()=>retired);assert.deepEqual(report.final,{textures:0,buffers:0,registry:0,requests:0,errors:[]});}else report.final={sceneWorkerClosed:true,resourceWorkerClosed:true,gpuCounters:'not instrumented'};
  assert.deepEqual(report.errors,[]);assert.deepEqual(await page.evaluate(()=>errors),[]);assert.notEqual(report.watchdogExpired,true);report.status='completed';
 }catch(error){report.status='failed';report.failure=error.stack??String(error);report.lastState=error.state;process.exitCode=1;}
 finally{
  if(nativeCapture!==undefined){try{report.nativeCapture=await nativeCapture.stop();}catch(error){report.nativeCaptureError=String(error);report.status='failed';process.exitCode=1;}}
  if(observer?.allocationSamplingActive){try{report.partialAllocations=await observer.stopAllocationSampling(resolve(output,'allocation-profile-partial.json'));}catch(error){report.allocationStopError=String(error);}}
  // A deferred trace never starts when real readiness times out. Do not send
  // Tracing.end to that unstarted session and obscure the original load failure.
  if(observer!==undefined){if(profile.trace&&observer.categories!==undefined&&!traceExportAttempted){traceExportAttempted=true;const timer=setTimeout(()=>{report.traceExportTimedOut=true;observer.close();},30000);try{report.trace=await observer.finish(resolve(output,'native-trace.json'));assert.equal(report.trace.dataLossOccurred,false);}catch(error){report.status='failed';report.traceError=String(error);process.exitCode=1;}finally{clearTimeout(timer);}}observer.close();}
  if(watchdog!==undefined)clearTimeout(watchdog);if(monitor!==undefined){monitor.child.kill();report.telemetry={rows:monitor.rows,exit:await monitor.done};}if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);await writeFile(resolve(output,'results.json'),JSON.stringify(report,null,2)+'\n');
 }
 return report;
}

/** Execute the declared finite comparison of ordinary or probed Workers,including the GPU-factory diagnostic ablation.
 * Modification: Codex,2026-10-31 — use explicit layer/lighting/environment readiness for original100layer controls; unchanged20layer controls retain their previous expectations.
 * @param {string} configPath Frozen common scene/windows,ordered controls and retained output root.
 * @returns {Promise<void>} The configured complete or failed independent controls and source-bound progress;no automatic retries.
 * @throws {Error} Changed build inputs,failed controls or actual native/file failures after saving available evidence.
 * Modification: Codex,2026-10-31 — add a one-shot initialization stub;both variants still import the exact same actual Scene test entry.
 */
export async function main(configPath){
 const c=JSON.parse(await readFile(configPath,'utf8')),project=await readProjectConfig('tools/projectConfig.json'),display=await readPrimaryDisplayMode(),out=resolve(c.outputDirectory);await mkdir(resolve(out,'sourceStore'),{recursive:true});
 // A declared isolated control must match its actual native bundle bytes before
 // launching;this preparation-only check never enters the measured Worker.
 if(c.variantManifest!==undefined){const variant=JSON.parse(await readFile(c.variantManifest,'utf8'));for(const file of [...variant.sources,...variant.outputs])assert.equal(createHash('sha256').update(await readFile(file.path)).digest('hex'),file.sha256,file.path);}
 const ordinary=JSON.parse(await readFile(project.build.metadataPath,'utf8'));for(const item of [...ordinary.sources,...ordinary.outputs])assert.equal(createHash('sha256').update(await readFile(item.path)).digest('hex'),item.sha256,item.path);
 const built=await build({absWorkingDir:projectRoot,entryPoints:{'performance/sceneWorker':'tests/browser/performance/sceneWorker.ts','performance/resourceWorker':'src/resource/resourceWorker.ts','performance/motionTask':'tests/browser/performance/motionTask.ts','performanceTiming/sceneWorker':'tests/browser/performance/gpuFactoryControlWorker.ts','performanceTiming/resourceWorker':'src/resource/resourceWorker.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true}),sources=[];
 for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),configPath,...(c.variantManifest===undefined?[]:[c.variantManifest]),...(c.nativeCaptureConfig===undefined?[]:[c.nativeCaptureConfig,'tools/performance/NativeSweepCapture.mjs','tools/performance/collectNativeSweep.ps1','tools/performance/nativeSweep.wprp']),'tests/browser/performance/index.html','tools/runObserverOverhead.mjs','tools/runRandomMotionPerformance.mjs','tools/performance/NativePerformanceObserver.mjs','tools/performance/DevtoolsConnection.mjs','tools/performance/readPrimaryDisplayMode.mjs','tools/performance/startWholeCardTelemetry.mjs']){const bytes=await readFile(path),sha256=createHash('sha256').update(bytes).digest('hex'),snapshot=resolve(out,'sourceStore',sha256);await writeFile(snapshot,bytes);sources.push({path,sha256,snapshot});}
 await writeFile(resolve(out,'testBuildMetadata.json'),JSON.stringify({sources,metafile:built.metafile},null,2)+'\n',{flag:'wx'});await writeFile(resolve(out,'buildMetadata.json'),await readFile(project.build.metadataPath),{flag:'wx'});
 const progress={status:'running',scope:'Finite observer-cost controls,not final scene/long-tail acceptance',configPath,startedAt:new Date().toISOString(),completed:[]};
 for(const profile of c.profiles){progress.active=profile.name;await writeFile(resolve(out,'progress.json'),JSON.stringify(progress,null,2)+'\n');const directory=resolve(out,profile.name);await mkdir(directory,{recursive:true});console.log('Starting observer control '+profile.name);const runConfig={...c,stationaryMs:profile.stationaryMs??c.stationaryMs,movingMs:profile.movingMs??c.movingMs};const result=await _run(runConfig,profile,directory,project,display);progress.completed.push({name:profile.name,status:result.status,result:resolve(directory,'results.json')});if(result.status!=='completed'){progress.status='failed';await writeFile(resolve(out,'progress.json'),JSON.stringify(progress,null,2)+'\n');throw new Error('Observer control failed;retained without retry: '+profile.name);}}
 progress.status='completed';delete progress.active;progress.finishedAt=new Date().toISOString();await writeFile(resolve(out,'progress.json'),JSON.stringify(progress,null,2)+'\n');console.log('Observer comparison: '+resolve(out,'progress.json'));
}
try{await main(process.argv[2]??'tools/observerOverheadConfig.json');}catch(error){console.error(error);process.exitCode=1;}
