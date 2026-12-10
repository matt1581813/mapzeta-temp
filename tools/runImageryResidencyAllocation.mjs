import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {copyFile,mkdir,readFile,writeFile} from 'node:fs/promises';
import {dirname,relative,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {projectRoot,readProjectConfig,startServer,closeServer} from './projectTools.mjs';
import {readPrimaryDisplayMode} from './performance/readPrimaryDisplayMode.mjs';
import {startWholeCardTelemetry} from './performance/startWholeCardTelemetry.mjs';
import {summarizeValues} from './performance/summarizePerformance.mjs';
import {waitForPerformanceReady} from './runRandomMotionPerformance.mjs';

/** @private Hash real retained bytes. @param {Uint8Array} bytes Source/runtime evidence. @returns {string} SHA256. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
/** @private Save an explicit evidence boundary. @param {string} path Destination. @param {unknown} value Actual detached record. @returns {Promise<void>} Saved JSON. @throws Filesystem error. */
async function _json(path,value){await writeFile(path,JSON.stringify(value,null,2)+'\n');}
/** @private Bound host observation without altering rendering. @param {Promise<unknown>} promise Actual operation. @param {number} ms Frozen deadline. @returns {Promise<unknown>} Original result. @throws Original failure or timeout. */
async function _bounded(promise,ms){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Residency diagnostic host boundary timed out')),ms);})]);}finally{clearTimeout(timer);}}

/** @private Validate same-frame native query/submit evidence,not an assumed frame counter.
 * @param {{frames:number,rows:number[],gpu:{state:string,frameCount:number,droppedFrameCount:number,droppedPassCount:number,mapCount:number,boundaryCopyCount:number,frames:object[]}}} window Original workload probe export.
 * @returns {{gpu:object,cpuWall:object,rafInterval:object}} Descriptive statistics of actual frames;not independent repeats.
 * @throws Assertion for missing GPU work,extra submit/borrow/wait or dropped measurements.
 */
function _summarize(window){
  assert.equal(window.frames,64);assert.equal(window.gpu.state,'complete');assert.equal(window.gpu.frameCount,64);assert.equal(window.gpu.droppedFrameCount,0);assert.equal(window.gpu.droppedPassCount,0);assert.equal(window.gpu.mapCount,1);assert.equal(window.gpu.boundaryCopyCount,1);
  const gpu=[],cpu=[],intervals=[];
  for(let index=0;index<64;index++){
    const offset=index*7;assert.equal(window.rows[offset+2],window.rows[offset+6]+1);assert.deepEqual(window.rows.slice(offset+3,offset+6),[1,1,0]);cpu.push(window.rows[offset+1]);
    if(index!==0)intervals.push(window.rows[offset]-window.rows[offset-7]);
    const frame=window.gpu.frames[index];assert.ok(frame.passes.length>0);let duration=0;
    for(const pass of frame.passes){assert.equal(typeof pass.durationMilliseconds,'number');duration+=pass.durationMilliseconds;}gpu.push(duration);
  }
  return {gpu:summarizeValues(gpu),cpuWall:summarizeValues(cpu),rafInterval:summarizeValues(intervals)};
}

/** Trace one actual100-layer Scene's initial residency and ordered two-page partitions at three settled camera boundaries.
 * @param {string} configPath Frozen source/scene/plan,one-browser budget,physical-display and bounded observation limits.
 * @returns {Promise<void>} Retained allocation events,material/page snapshots,native GPU windows and normal shutdown evidence;not M14.5 performance acceptance.
 * @throws Source drift,consumed budget,unsupported hardware,native/metadata/limit/cleanup failure;all partial evidence remains.
 * Modification: Codex,2026-11-02 — persist the event stream before assertions/snapshots and retain actual failure cleanup evidence.
 */
export async function main(configPath){
  const c=JSON.parse(await readFile(configPath,'utf8')),project=await readProjectConfig('tools/projectConfig.json'),scene=JSON.parse(await readFile(c.sceneConfig,'utf8'));
  assert.equal(c.maximumBrowserLaunches,1);assert.equal(c.maximumSceneInitializations,1);assert.equal(c.frames,64);assert.equal(c.warmupFrames,8);assert.equal(scene.layerCount,100);assert.equal(scene.imagerySources.length*scene.layerCopies,100);assert.equal(scene.maximumLevel,8);
  let prior;try{prior=JSON.parse(await readFile(c.budgetPath,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}assert.equal(prior?.browserLaunchAttempts??0,0,'Residency diagnostic budget already consumed');
  const output=resolve(projectRoot,c.outputDirectory,new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));await mkdir(output+'/sourceStore',{recursive:true});
  const report={status:'preparing',output,scope:'One bounded real100-layer residency diagnostic;not fulltrajectory FPS/GC acceptance',phases:[],workers:[],errors:[]};
  let monitor,browser,host,page,worker,watchdog,launched=false,restored=false,normalShutdown=false,failure;const closures=[];
  try{
    const baseline=JSON.parse(await readFile(c.productBaseline,'utf8')),product=baseline.files.filter(file=>file.path.startsWith('src/')||file.path.startsWith('packages/cesiumCore/'));
    assert.equal(product.length,492);for(const file of product)assert.equal(_sha(await readFile(file.path)),file.sha256,file.path);report.productInputs=product.length;
    const ordinary=JSON.parse(await readFile(project.build.metadataPath,'utf8'));for(const file of [...ordinary.sources,...ordinary.outputs])assert.equal(_sha(await readFile(file.path)),file.sha256,file.path);await copyFile(project.build.metadataPath,output+'/ordinaryBuildMetadata.json');
    const built=await build({absWorkingDir:projectRoot,entryPoints:{'imageryResidencyAllocation/sceneWorker':'tests/browser/imageryResidencyAllocation/sceneWorker.ts','imageryResidencyAllocation/resourceWorker':'src/resource/resourceWorker.ts','performance/motionTask':'tests/browser/performance/motionTask.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true,logLevel:'warning'});
    const sources=[],runtimeArchive=[];
    for(const path of [...Object.keys(built.metafile.inputs),configPath,c.sceneConfig,c.plan,'tools/runImageryResidencyAllocation.mjs','tools/runRandomMotionPerformance.mjs','tools/projectTools.mjs','tools/performance/summarizePerformance.mjs','tools/performance/readPrimaryDisplayMode.mjs','tools/performance/startWholeCardTelemetry.mjs',c.page,'tools/projectConfig.json','package-lock.json']){const bytes=await readFile(path),sha256=_sha(bytes),snapshot=output+'/sourceStore/'+sha256;await writeFile(snapshot,bytes);sources.push({path,sha256,snapshot});}
    for(const [path,description]of Object.entries(built.metafile.outputs)){
      const archive=resolve(output,'runtimeArchive',relative('.tmp/.build/browserTests',path));await mkdir(dirname(archive),{recursive:true});await copyFile(path,archive);runtimeArchive.push({path,archive,sha256:_sha(await readFile(archive))});
      if(description.entryPoint!==undefined){const inputs=Object.keys(description.inputs);assert.ok(!inputs.some(input=>input.startsWith('src/main/')));if(description.entryPoint==='src/resource/resourceWorker.ts')assert.ok(!inputs.some(input=>input.startsWith('src/render/')));else assert.ok(!inputs.some(input=>input.startsWith('src/resource/')));}
    }
    await _json(output+'/testBuildMetadata.json',{sources,runtimeArchive,metafile:built.metafile});await _json(output+'/inputManifest.json',{product,sources});
    monitor=startWholeCardTelemetry();await monitor.ready;report.entryGpu=monitor.rows.at(-1);if(report.entryGpu.gpuPercent>=c.entryGpuLimit){report.status='waitingForGpu';return;}
    report.display=await readPrimaryDisplayMode();host=await startServer('127.0.0.1',0);launched=true;await _json(c.budgetPath,{status:'launching',browserLaunchAttempts:1,sceneInitializations:0,output,automaticRepeatAllowed:false});
    browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:false,args:['--enable-unsafe-webgpu']});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},c.watchdogMs);
    page=await browser.newPage({viewport:null});page.setDefaultTimeout(c.initializationTimeoutMs);page.on('pageerror',error=>report.errors.push(error.message));page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});
    page.on('worker',owned=>{const row={url:owned.url(),closed:false};report.workers.push(row);closures.push(new Promise(resolveClosed=>owned.once('close',()=>{row.closed=true;resolveClosed();})));});
    await page.goto(host.url+'/'+c.page);const session=await browser.newBrowserCDPSession(),target=(await(await page.context().newCDPSession(page)).send('Target.getTargetInfo')).targetInfo,nativeWindow=await session.send('Browser.getWindowForTarget',{targetId:target.targetId});await session.send('Browser.setWindowBounds',{windowId:nativeWindow.windowId,bounds:{windowState:'fullscreen'}});report.nativeWindow=await session.send('Browser.getWindowBounds',{windowId:nativeWindow.windowId});await page.bringToFront();await page.waitForFunction(()=>window.initialize!==undefined);
    report.initial=await _bounded(page.evaluate(configuration=>window.initialize(configuration),{...scene,testName:c.testName,observer:'residency',performanceWorkerBaseUrl:'/testAssets/imageryResidencyAllocation/',width:report.display.physicalWidth,height:report.display.physicalHeight}),c.initializationTimeoutMs);
    assert.equal(report.initial.layerSetup.length,100);assert.equal(report.initial.presentation.width,report.display.physicalWidth);assert.equal(report.initial.presentation.height,report.display.physicalHeight);
    worker=page.workers().find(owned=>owned.url().endsWith('/imageryResidencyAllocation/sceneWorker.js'));assert.ok(worker);await page.evaluate(()=>viewer.cameraController.configure({enableInputs:false}));
    for(const [index,name]of ['initial','moved','restored'].entries()){
      const phase={name,status:'waiting'};report.phases.push(phase);await page.evaluate(label=>window.setTestPhase(label),name+'：100层全部参与，准备/记录资源边界');
      if(index!==0){await worker.evaluate(async({url,label})=>(await import(url)).resumeAllocationRecording(label),{url:worker.url(),label:name});await page.evaluate(position=>viewer.camera.setView({destination:m.Cartesian3.fromDegrees(position.longitude,position.latitude,position.altitude),orientation:{heading:0,pitch:-Math.PI/2,roll:0}}),{longitude:scene.longitude+(index===1?c.longitudeOffsetDegrees:0),latitude:scene.latitude,altitude:scene.altitude});}
      phase.ready=await waitForPerformanceReady(page,c.initializationTimeoutMs,c.readinessSamples,worker,100,false,'disabled');phase.observation=await worker.evaluate(async url=>(await import(url)).pauseAllocationRecording(),worker.url());
      phase.allocationPath=output+'/'+name+'AllocationEvents.json';await _json(phase.allocationPath,await worker.evaluate(async url=>(await import(url)).exportAllocationEvents(),worker.url()));await _json(output+'/progress.json',report);assert.equal(phase.observation.overflow,false);assert.equal(phase.observation.missingMetadata,0);
      phase.before=await worker.evaluate(async url=>(await import(url)).inspectResidencyState(),worker.url());assert.equal(phase.before.invalidActiveSources,0);assert.equal(phase.before.overflow,false);assert.equal(phase.before.missingMetadata,0);await _json(output+'/'+name+'Before.json',phase.before);
      await page.evaluate(label=>window.setTestPhase(label),name+'：原生GPU窗口64帧，分配记录已暂停');phase.capture=await _bounded(worker.evaluate(async({url,options})=>(await import(url)).measure(options),{url:worker.url(),options:{frames:c.frames,warmupFrames:c.warmupFrames,maximumPassesPerFrame:c.maximumPassesPerFrame}}),c.captureTimeoutMs);phase.summary=_summarize(phase.capture);assert.equal(/swiftshader|software|warp/i.test(Object.values(phase.capture.adapter).join(' ')),false);
      phase.after=await worker.evaluate(async url=>(await import(url)).inspectResidencyState(),worker.url());assert.deepEqual(phase.after.materials,phase.before.materials);assert.deepEqual(phase.after.banks,phase.before.banks);phase.png={path:output+'/'+name+'.png',sha256:_sha(await page.locator('canvas').screenshot({path:output+'/'+name+'.png'}))};phase.status='captured';await _json(output+'/'+name+'.json',phase);await _json(output+'/progress.json',report);console.log('Residency '+name+': '+phase.before.activeMaterials+' active materials / '+phase.before.activeBatches+' batches / '+phase.before.banks.length+' banks;GPU '+phase.summary.gpu.mean.toFixed(4)+'ms');
    }
    report.allocation=await worker.evaluate(async url=>(await import(url)).exportAllocationEvents(),worker.url());assert.equal(report.allocation.overflow,false);assert.equal(report.allocation.missingMetadata,0);await _json(output+'/allocationEvents.json',report.allocation);
    report.diagnostics=await worker.evaluate(async url=>(await import(url)).finishAllocationDiagnostics(),worker.url());restored=true;report.applicationErrors=await page.evaluate(()=>window.errors);assert.deepEqual(report.applicationErrors,[]);await _bounded(page.evaluate(()=>viewer.destroy()),c.initializationTimeoutMs);await _bounded(Promise.all(closures),5000);normalShutdown=true;report.final=await page.evaluate(()=>window.retired);assert.deepEqual(report.final,{textures:0,buffers:0,registry:0,requests:0,errors:[]});assert.equal(report.workers.length,2);assert.ok(report.workers.every(row=>row.closed));assert.deepEqual(report.errors,[]);
    for(const file of [...product,...sources])assert.equal(_sha(await readFile(file.path)),file.sha256,file.path);report.status='captured_normal_cleanup_no_product_change';
  }catch(error){failure=error;report.status='failed';report.failure=error.stack??String(error);}
  finally{
    if(!normalShutdown&&browser?.isConnected()&&worker!==undefined){
      // Failure may happen before the first material snapshot;save cold events before closing their only owner.
      try{const allocation=await _bounded(worker.evaluate(async url=>{const probe=await import(url);probe.pauseAllocationRecording();return probe.exportAllocationEvents();},worker.url()),5000);await _json(output+'/failureAllocationEvents.json',allocation);}catch(error){report.eventExportFailure=error.stack??String(error);}
      try{if(!restored)report.failureDiagnostics=await _bounded(worker.evaluate(async url=>(await import(url)).finishAllocationDiagnostics(),worker.url()),5000);await _bounded(page.evaluate(()=>viewer.destroy()),5000);await _bounded(Promise.all(closures),5000);report.failureCleanupFinal=await page.evaluate(()=>window.retired);normalShutdown=true;}catch(error){report.cleanupFailure=error.stack??String(error);}
    }
    clearTimeout(watchdog);if(monitor!==undefined){monitor.child.kill();report.telemetryExit=await monitor.done;await _json(output+'/wholeCard.json',monitor.rows);}await _json(output+'/results.json',report);if(launched)await _json(c.budgetPath,{status:'terminal_'+report.status,browserLaunchAttempts:1,sceneInitializations:worker===undefined?0:1,output,automaticRepeatAllowed:false});if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);console.log('Residency diagnostic '+report.status+': '+output);
  }
  if(failure!==undefined)throw failure;
}

if(process.argv[1]!==undefined&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){try{await main(process.argv[2]??'tools/imageryResidencyAllocationConfig.json');}catch(error){console.error(error);process.exitCode=1;}}
