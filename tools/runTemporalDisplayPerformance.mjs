import assert from 'node:assert/strict';
import {mkdir,readFile,writeFile,stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {getHeapStatistics} from 'node:v8';
import {setTimeout as delay} from 'node:timers/promises';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {readProjectConfig,startServer,closeServer,projectRoot} from './projectTools.mjs';
import {createSourceBaselinePlugins,readEffectiveBuildSource} from './createSourceBaselinePlugin.mjs';
import {readPrimaryDisplayMode} from './performance/readPrimaryDisplayMode.mjs';
import {startWholeCardTelemetry} from './performance/startWholeCardTelemetry.mjs';
import {NativePerformanceObserver} from './performance/NativePerformanceObserver.mjs';
import {summarizePerformance,summarizeValues} from './performance/summarizePerformance.mjs';
import {analyzePerformanceTrace} from './performance/analyzePerformanceTrace.mjs';
import {readBrowserCpu,summarizeBrowserCpu} from './runRandomMotionPerformance.mjs';
const exec=promisify(execFile);

/** Verify exactly frozen source bytes before using either independently built variant.
 * @private
 * @param {string} manifestPath Frozen original or current candidate manifest.
 * @param {string|undefined} directory Frozen source-parent;undefined selects the actual workspace.
 * @returns {Promise<number>} Count of checked product files.
 * @throws A concrete SHA mismatch;no mixed-source run is admitted.
 */
async function _verify(manifestPath,directory){
  const manifest=JSON.parse(await readFile(manifestPath,'utf8')),rows=manifest.files??manifest.sourceFiles;
  for(const row of rows){const bytes=await readFile(resolve(directory??projectRoot,row.path));assert.equal(createHash('sha256').update(bytes).digest('hex'),row.sha256,row.path);}
  return rows.length;
}

/** Capture only owned browser-process memory at a phase boundary;processes which already exited remain explicitly missing.
 * @private
 * @param {{processes:{id:number}[]}} cpu The owned SystemInfo process inventory.
 * @returns {Promise<object>} Actual private/working-set bytes by PID and summed values;not deduplicated physical RAM or GPU VRAM.
 * @throws Native query/JSON errors.
 */
async function _processMemory(cpu){
  const ids=cpu.processes.map(row=>row.id),command='$taskProcessIds=@('+ids.join(',')+'); @(Get-Process -Id $taskProcessIds -ErrorAction SilentlyContinue | Select-Object Id,PrivateMemorySize64,WorkingSet64) | ConvertTo-Json -Compress';
  const result=await exec('powershell.exe',['-NoProfile','-NonInteractive','-Command',command],{windowsHide:true,timeout:10000,maxBuffer:1048576});
  const value=JSON.parse(result.stdout),rows=Array.isArray(value)?value:[value];
  return {rows,missingPids:ids.filter(id=>!rows.some(row=>row.Id===id)),privateBytes:rows.reduce((sum,row)=>sum+row.PrivateMemorySize64,0),workingSetBytes:rows.reduce((sum,row)=>sum+row.WorkingSet64,0)};
}

/** Preserve native GPU clocks/power at boundaries without another periodic sampler or device setting change.
 * @private
 * @returns {Promise<string>} Actual CSV values,including explicit unsupported fields.
 * @throws Native telemetry failure.
 */
async function _gpuState(){const r=await exec('C:/Windows/System32/nvidia-smi.exe',['--query-gpu=utilization.gpu,memory.used,power.draw,power.limit,clocks.current.graphics,clocks.current.memory,temperature.gpu,pstate','--format=csv,noheader,nounits'],{windowsHide:true,timeout:10000});return r.stdout.trim();}

/** Execute one future-frame window without polling the measured Worker.
 * @private
 * @param {object} context Actual page/Worker/browser observer and fixed host telemetry.
 * @param {number} durationMs Frozen duration.
 * @param {'stationary'|'moving'} phase Phase identity used by existing trace marks.
 * @param {string} out This variant's unique retained directory.
 * @returns {Promise<object>} Complete native submit/cpu/gpu/heap and stopped numeric record summary.
 * @throws Real observation,frame,native or output failure.
 */
async function _window(context,durationMs,phase,out){
  const {page,worker,session,observer,monitor}=context;
  await page.evaluate(({phase,durationMs})=>window.setPhase((phase==='stationary'?'静止':'移动')+' · '+durationMs/1000+'秒'),{phase,durationMs});await delay(200);
  const heapBefore=await observer.memory(),cpuBefore=await readBrowserCpu(session),processMemoryBefore=await _processMemory(cpuBefore),gpuBefore=await _gpuState(),startedAt=Date.now();
  await worker.evaluate(async({url,durationMs,phase})=>(await import(url)).measureDisplayWindow({durationMs,phase}),{url:worker.url(),durationMs,phase});
  const stoppedAt=Date.now(),cpuAfter=await readBrowserCpu(session),heapAfter=await observer.memory(),processMemoryAfter=await _processMemory(cpuAfter),gpuAfter=await _gpuState();
  const data=await worker.evaluate(async url=>(await import(url)).exportPerformance(),worker.url());
  assert.equal(data.gpuFactoryObservation,false);assert.equal(data.countScope,'stopped');assert.equal(data.overflow,false);assert.deepEqual(data.errors,[]);
  for(const name of ['texture','view','bindGroup','buffer','encoder','render','compute','finish','textureDestroy','writeBuffer','current','bufferDestroy'])assert.equal(data.nativeFactoryIdentity[name],true,'Native factory must remain unwrapped: '+name);
  await writeFile(resolve(out,phase+'-samples.json'),JSON.stringify(data)+'\n');
  const summary=summarizePerformance(data),gpu=monitor.rows.filter(row=>row.at>=startedAt&&row.at<=stoppedAt);
  // The native submit observer stays enabled;disabled factory fields must not appear as measured zero-object results.
  summary.objects=summary.objects.filter(row=>row.type==='submit');
  return {durationMs,startedAt,stoppedAt,...summary,objectCountScope:'Factory counters disabled;zero values are unobserved,not measured zero.Only native submit is counted.',cpu:summarizeBrowserCpu(cpuBefore,cpuAfter),wholeCardGpu:gpu,gpu:summarizeValues(gpu.map(row=>row.gpuPercent)),vramMiB:summarizeValues(gpu.map(row=>row.usedMiB)),heapBefore,heapAfter,processMemoryBefore,processMemoryAfter,gpuBefore,gpuAfter,observerNumericBytes:data.observerNumericBytes,resources:data.resources};
}

/** Run one fresh browser on an exact source variant and preserve all unfavorable samples.
 * @private
 * @param {object} config Fixed local scene,clock,window durations and bounded observation settings.
 * @param {'baseline'|'candidate'} variant Single equivalent mechanism choice.
 * @param {string} out Unique variant output directory.
 * @returns {Promise<object>} Actual functional recovery and measured windows,plus same-thread GC analysis.
 * @throws No silent success;failure is retained and rethrown to stop the finite pair.
 */
async function _run(config,variant,out){
  await mkdir(resolve(out,'sourceStore'),{recursive:true});
  const project=await readProjectConfig('tools/projectConfig.json'),directory=variant==='baseline'?config.baselineDirectory:undefined;
  const report={variant,status:'preparing',errors:[],workers:[],scope:'One offline GLTF/UE HDR/TAA short trial;not20/100layer loading acceptance'};
  let host,browser,page,worker,observer,monitor,watchdog;
  try{
    report.verifiedSourceFiles=await _verify(variant==='baseline'?config.baselineManifest:config.candidateManifest,directory);
    report.display=await readPrimaryDisplayMode();report.entryGpu=await _gpuState();assert.ok(Number(report.entryGpu.split(',')[0])<config.entryGpuLimit,'GPU busy before entry');
    const buildRoot=resolve(config.buildDirectory,variant),built=await build({entryPoints:{mapzeta:'src/index.ts','workers/sceneWorker':'tests/browser/temporalDisplayPerformance/sceneWorker.ts','workers/resourceWorker':'src/resource/resourceWorker.ts'},outdir:buildRoot,bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true,plugins:createSourceBaselinePlugins(directory),logLevel:'warning'}),files=[];
    for(const file of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),'tools/runTemporalDisplayPerformance.mjs','tools/temporalDisplayPerformanceConfig.json','tools/createSourceBaselinePlugin.mjs','tools/projectTools.mjs','tests/browser/temporalDisplayPerformance/index.html','tests/browser/temporalQuality/fixtures/diagonal.gltf','tools/performance/NativePerformanceObserver.mjs','tools/performance/DevtoolsConnection.mjs','tools/performance/summarizePerformance.mjs','tools/performance/analyzePerformanceTrace.mjs','tools/performance/performanceStatistics.mjs','tools/performance/readPrimaryDisplayMode.mjs','tools/runRandomMotionPerformance.mjs','tools/performance/startWholeCardTelemetry.mjs',config.baselineManifest,config.candidateManifest,config.outputDirectory+'/plan.md','package-lock.json']){
      const bytes=await readEffectiveBuildSource(file,directory),sha256=createHash('sha256').update(bytes).digest('hex');await writeFile(resolve(out,'sourceStore',sha256),bytes);files.push({path:file,sha256});
    }
    await writeFile(resolve(out,'sourceManifest.json'),JSON.stringify({files,metafile:built.metafile},null,2)+'\n');
    host=await startServer('127.0.0.1',0,buildRoot);
    browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:false,args:['--enable-unsafe-webgpu','--enable-automation','--remote-debugging-port=0','--remote-debugging-address=127.0.0.1','--disable-background-networking','--disable-component-update','--disable-sync','--proxy-server=http://127.0.0.1:9','--proxy-bypass-list=127.0.0.1;localhost','--js-flags=--max-old-space-size=2048']});
    report.browserVersion=browser.version();watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.browserDeadlineMs);
    const session=await browser.newBrowserCDPSession();observer=await NativePerformanceObserver.start(session,false,true,false,65536);monitor=startWholeCardTelemetry();await monitor.ready;
    page=await browser.newPage({viewport:null});page.on('pageerror',error=>report.errors.push(error.message));page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});
    await page.route('**/*',async route=>{const url=new URL(route.request().url());if(url.origin===host.url||url.protocol==='data:'||url.protocol==='blob:')await route.continue();else{report.errors.push('Blocked external request: '+url.href);await route.abort();}});
    const pageSession=await page.context().newCDPSession(page),target=(await pageSession.send('Target.getTargetInfo')).targetInfo,win=await session.send('Browser.getWindowForTarget',{targetId:target.targetId});await session.send('Browser.setWindowBounds',{windowId:win.windowId,bounds:{windowState:'fullscreen'}});
    const initializedAt=Date.now();let initTimer=setTimeout(()=>{report.initializationTimedOut=true;void page.close();},config.initializationTimeoutMs);
    try{
      await page.goto(host.url+'/tests/browser/temporalDisplayPerformance/index.html');await page.waitForFunction(()=>window.initialize!==undefined);
      report.initial=await page.evaluate(options=>window.initialize(options),{variant,width:report.display.physicalWidth,height:report.display.physicalHeight});
      assert.equal(report.initial.width,report.display.physicalWidth);assert.equal(report.initial.height,report.display.physicalHeight);assert.equal(report.initial.visibility,'visible');
      const until=Date.now()+config.initializationTimeoutMs;
      while(Date.now()<until){const current=await page.evaluate(async()=>({scene:await viewer.inspect(),model:model.getSnapshot(),errors}));assert.deepEqual(current.errors,[]);if(current.scene.hdr?.status==='failed'||current.scene.antiAliasing?.status==='failed')throw new Error(JSON.stringify(current));if(current.scene.hdr?.status==='ready'&&current.scene.antiAliasing?.status==='ready'&&current.model.status==='ready'){report.ready=current;break;}await delay(50);}
      assert.ok(report.ready,'Local actual model/HDR/TAA failed readiness');report.initializationMs=Date.now()-initializedAt;
    }finally{clearTimeout(initTimer);}
    const workers=page.workers();assert.equal(workers.length,2);
    const closed=Promise.all(workers.map(owned=>{const row={url:owned.url(),closed:false};report.workers.push(row);return new Promise(resolve=>owned.once('close',()=>{row.closed=true;resolve();}));}));
    worker=workers.find(owned=>owned.url().endsWith('/workers/sceneWorker.js'));const resource=workers.find(owned=>owned.url().endsWith('/workers/resourceWorker.js'));assert.ok(worker&&resource);
    await observer.attachTargets(worker.url(),resource.url(),target.targetId);report.clock=await observer.markScene('mapzeta.displayComparison.identity');
    await worker.evaluate(async url=>(await import(url)).finishStartupObservation(),worker.url());
    report.motion=await worker.evaluate(async({url,motion})=>(await import(url)).preparePerformanceMotion(motion),{url:worker.url(),motion:config.motion});
    const initialData=await worker.evaluate(async url=>(await import(url)).exportPerformance(),worker.url());report.adapter=initialData.adapter;assert.equal(/swiftshader|software|warp/i.test(JSON.stringify(report.adapter)),false);assert.equal(initialData.gpuFactoryObservation,false);
    await page.evaluate(()=>window.setPhase('就绪预热'));await delay(config.warmupMs);await page.locator('canvas').screenshot({path:resolve(out,'ready.png')});
    report.status='running';report.phase='stationary';report.stationaryCameraBefore=(await page.evaluate(()=>viewer.inspect())).camera;await writeFile(resolve(out,'progress.json'),JSON.stringify(report,null,2)+'\n');console.log(variant+':30s stationary');
    const context={page,worker,session,observer,monitor};report.stationary=await _window(context,config.stationaryMs,'stationary',out);report.stationaryCameraAfter=(await page.evaluate(()=>viewer.inspect())).camera;
    assert.deepEqual(report.stationaryCameraAfter.position,report.stationaryCameraBefore.position);assert.deepEqual(report.stationaryCameraAfter.direction,report.stationaryCameraBefore.direction);
    await delay(config.betweenWindowsMs);report.phase='moving';await writeFile(resolve(out,'progress.json'),JSON.stringify(report,null,2)+'\n');console.log(variant+':60s moving');
    report.moving=await _window(context,config.movingMs,'moving',out);
    await worker.evaluate(async url=>(await import(url)).restorePerformancePose(),worker.url());await delay(500);report.recovered=await page.evaluate(()=>viewer.inspect());assert.equal(report.recovered.hdr.status,'ready');assert.equal(report.recovered.antiAliasing.status,'ready');assert.equal(report.recovered.running,true);await page.locator('canvas').screenshot({path:resolve(out,'recovered.png')});
    report.phase='trace-export';await writeFile(resolve(out,'progress.json'),JSON.stringify(report,null,2)+'\n');
    const exportTimer=setTimeout(()=>{report.traceExportTimedOut=true;observer.close();},config.traceExportDeadlineMs);
    try{report.trace={...(await observer.finish(resolve(out,'native-trace.json'))),categories:observer.categories};}finally{clearTimeout(exportTimer);observer.close();observer=undefined;}
    assert.equal(report.trace.dataLossOccurred,false);assert.notEqual(report.traceExportTimedOut,true);
    await page.evaluate(()=>viewer.destroy());let closeTimer;try{await Promise.race([closed,new Promise((_,reject)=>{closeTimer=setTimeout(()=>reject(new Error('Owned Workers did not close')),5000);})]);}finally{clearTimeout(closeTimer);}
    report.final=await page.evaluate(()=>window.retired);assert.deepEqual(report.final,{textures:0,buffers:0,registry:0,requests:0,errors:[]});assert.deepEqual(await page.evaluate(()=>errors),[]);assert.deepEqual(report.errors,[]);
    const bytes=(await stat(resolve(out,'native-trace.json'))).size;assert.ok(bytes<=config.maximumAnalysisTraceBytes,'Trace retained;bounded JSON analysis refused above configured limit');
    report.phase='offline-analysis';await analyzePerformanceTrace(out,report,['stationary','moving']);report.analysisPath=resolve(out,'native-analysis.json');
    assert.notEqual(report.watchdogExpired,true);report.status='completed';
  }catch(error){report.status='failed';report.failure=String(error.stack??error);throw error;}
  finally{
    if(watchdog!==undefined)clearTimeout(watchdog);
    if(observer!==undefined){try{const timer=setTimeout(()=>observer.close(),config.traceExportDeadlineMs);try{report.failureTrace=await observer.finish(resolve(out,'failed-trace.json'));}finally{clearTimeout(timer);}}catch(error){report.failureTraceError=String(error);}observer.close();}
    if(monitor!==undefined){monitor.child.kill();report.telemetry={rows:monitor.rows,exit:await monitor.done};}
    if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);
    report.phase='finished';await writeFile(resolve(out,'results.json'),JSON.stringify(report,null,2)+'\n');console.log(variant+':'+report.status);
  }
  return report;
}

/** Compare one predeclared pair;one trial is not a statistical proof or original imagery-load acceptance.
 * @private
 * @param {object} baseline Completed frozen-source run.
 * @param {object} candidate Completed current-source run.
 * @param {object} config Predeclared absolute and obvious-regression lines.
 * @returns {object[]} Absolute phase metrics and explicit gate decisions.
 * @throws A dimension/source-observation mismatch.
 */
function _compare(baseline,candidate,config){
  assert.deepEqual(candidate.display,baseline.display);const line=config.acceptance;
  return ['stationary','moving'].map(phase=>{const a=baseline[phase],b=candidate[phase],cpuAllowance=Math.max(a.cpuWall.mean*line.maximumCpuWallRegressionRatio,line.minimumCpuWallRegressionAllowanceMs);return {phase,baseline:a,candidate:b,cpuWallMeanDeltaMs:b.cpuWall.mean-a.cpuWall.mean,gpuMeanDeltaPercentagePoints:b.gpu.mean-a.gpu.mean,gates:{minimumFps:b.fps>=line.minimumFps,interval:phase==='moving'?b.interval.maximum<line.maximumMovingGapMsExclusive:b.longTails.atLeast50ms===line.stationaryGapsAtLeast50ms,meanGpu:b.gpu.mean<line.maximumMeanGpuPercentExclusive,cpuWallRegression:b.cpuWall.mean<=a.cpuWall.mean+cpuAllowance,gpuRegression:b.gpu.mean<=a.gpu.mean+line.maximumGpuRegressionPercentagePoints}};});
}

/** Execute the sole authorized offline baseline/candidate short pair and stop at its fixed boundary.
 * @param {string} configPath Frozen local paths,window durations,clock and acceptance lines.
 * @returns {Promise<void>} All raw samples,traces,memory,telemetry,source identities and comparisons;never auto-promotes formal Worker.
 * @throws A source/config/preflight failure;native failures are preserved and stop the pair without retry.
 */
async function main(configPath){
  assert.ok(getHeapStatistics().heap_size_limit<=2304*1024*1024,'Use --max-old-space-size=2048');process.env.NODE_OPTIONS='--max-old-space-size=2048';
  const config=JSON.parse(await readFile(configPath,'utf8')),budgetPath=resolve(config.outputDirectory,'budget.json'),budget=JSON.parse(await readFile(budgetPath,'utf8'));assert.equal(budget.status,'prepared');assert.equal(budget.startedRuns,0);assert.deepEqual(config.order,['baseline','candidate']);
  const out=resolve(config.outputDirectory,'runs',new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));await mkdir(out,{recursive:true});
  const report={status:'running',pid:process.pid,configPath,config,runs:[],formalWorkerReplaced:false};budget.status='running';budget.pid=process.pid;budget.outputDirectory=out;await writeFile(budgetPath,JSON.stringify(budget,null,2)+'\n');
  try{
    for(const variant of config.order){budget.startedRuns++;const variantOut=resolve(out,variant),entry={variant,status:'running',outputDirectory:variantOut};budget.runs.push(entry);await writeFile(budgetPath,JSON.stringify(budget,null,2)+'\n');
      const actual=await _run(config,variant,variantOut);entry.status=actual.status;report.runs.push({variant,resultsPath:resolve(variantOut,'results.json')});await writeFile(resolve(out,'progress.json'),JSON.stringify(report,null,2)+'\n');await writeFile(budgetPath,JSON.stringify(budget,null,2)+'\n');
    }
    const a=JSON.parse(await readFile(report.runs[0].resultsPath,'utf8')),b=JSON.parse(await readFile(report.runs[1].resultsPath,'utf8'));report.comparison=_compare(a,b,config);report.performanceGatesPassed=report.comparison.every(row=>Object.values(row.gates).every(Boolean));await _verify(config.candidateManifest);report.status='completed';
  }catch(error){report.status='failed';report.failure=String(error.stack??error);if(budget.runs.length)budget.runs.at(-1).status='failed';process.exitCode=1;}
  finally{budget.status=report.status;await writeFile(budgetPath,JSON.stringify(budget,null,2)+'\n');await writeFile(resolve(out,'results.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify({status:report.status,performanceGatesPassed:report.performanceGatesPassed,failure:report.failure,out}));}
}

await main(process.argv[2]??'tools/temporalDisplayPerformanceConfig.json');
