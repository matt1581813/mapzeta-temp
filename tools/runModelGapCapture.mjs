import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir,stat} from 'node:fs/promises';
import {resolve,relative} from 'node:path';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {projectRoot,readProjectConfig,startServer,closeServer} from './projectTools.mjs';
import {readPrimaryDisplayMode} from './performance/readPrimaryDisplayMode.mjs';
import {NativePerformanceObserver} from './performance/NativePerformanceObserver.mjs';

const exec=promisify(execFile);

/** @private Read task-owned JSON at its native/file boundary. @param {string} path Absolute path. @returns {Promise<object|undefined>} Parsed record,or absent file. @throws Actual IO/JSON errors. */
async function _readOptional(path){try{return JSON.parse((await readFile(path,'utf8')).replace(/^\uFEFF/,''));}catch(error){if(error.code==='ENOENT')return undefined;throw error;}}
/** @private Persist a new evidence receipt. @param {string} path Exact new file. @param {object} value Snapshot with explicit scope/status. @returns {Promise<void>} Written receipt. @throws Existing file or IO error. */
async function _save(path,value){await writeFile(path,JSON.stringify(value,null,2)+'\n',{flag:'wx'});}
/** @private Hash frozen source/output files without changing them. @param {{path:string,sha256:string}[]} rows Existing expected identities. @returns {Promise<number>} Matched count. @throws Any mismatch or missing input. */
async function _verify(rows){for(const row of rows){const actual=createHash('sha256').update(await readFile(resolve(projectRoot,row.path))).digest('hex');assert.equal(actual,row.sha256,row.path);}return rows.length;}
/** @private Read physical GPU state only at a phase boundary. @returns {Promise<string>} Actual whole-card utilization/memory/power/clocks. @throws Native telemetry error. */
async function _gpu(){const r=await exec('C:/Windows/System32/nvidia-smi.exe',['--query-gpu=utilization.gpu,memory.used,power.draw,clocks.current.graphics,clocks.current.memory,pstate','--format=csv,noheader,nounits'],{windowsHide:true,timeout:10000});return r.stdout.trim();}
/** @private Quote path data for a single PowerShell literal. @param {string} value Exact path/argument. @returns {string} Quoted literal. */
function _quote(value){return "'"+value.replaceAll("'","''")+"'";}

/** @private Start only the independently bounded administrator collector. @param {string} configPath Exact new native configuration. @param {string} directory Owned native evidence directory. @returns {Promise<object>} Actual collector-ready receipt. @throws Launch denial/failure or30second readiness deadline. */
async function _startNative(configPath,directory){
  const helper=resolve(projectRoot,'tools/performance/collectModelGapCapture.ps1');
  const command='$p=Start-Process -FilePath "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Verb RunAs -WindowStyle Hidden -PassThru -ArgumentList @(\'-NoProfile\',\'-ExecutionPolicy\',\'Bypass\',\'-File\','+_quote('"'+helper+'"')+',\'-ConfigPath\','+_quote('"'+configPath+'"')+');$p.Id';
  const launched=await exec('powershell.exe',['-NoProfile','-NonInteractive','-Command',command],{windowsHide:true,timeout:45000,maxBuffer:65536});
  await _save(resolve(directory,'launch.json'),{collectorPid:Number(launched.stdout.trim()),configPath,hostPid:process.pid});
  const until=Date.now()+30000;
  while(Date.now()<until){const ready=await _readOptional(resolve(directory,'collector-ready.json'));if(ready!==undefined)return ready;const result=await _readOptional(resolve(directory,'collector-result.json'));if(result!==undefined)throw new Error('Native startup failed: '+JSON.stringify(result));await delay(100);}
  throw new Error('Native readiness exceeded30seconds');
}

/** @private Await the owned collector's independent stop/merge bound. @param {string} directory Actual native output directory. @param {number} maximumMergeMs Declared merge deadline,without extending capture. @returns {Promise<object>} Original completion/failure receipt. @throws Missing completion after its deadline and15second receipt allowance. */
async function _waitNative(directory,maximumMergeMs){const until=Date.now()+maximumMergeMs+15000;while(Date.now()<until){const result=await _readOptional(resolve(directory,'collector-result.json'));if(result!==undefined)return result;await delay(250);}throw new Error('Native completion receipt exceeded the declared merge deadline');}

/** @private Preserve exact effective inputs and outputs for this test-only build. @param {object} metafile esbuild input/output graph. @param {string} out Unique run directory. @param {string[]} extras Actual runner/config/observer/native helper paths. @returns {Promise<object[]>} Three-entry isolation audit. @throws Any source read,write or dependency violation. */
async function _archive(metafile,out,extras){
  const files=[];await mkdir(resolve(out,'sourceStore'));
  for(const path of new Set([...Object.keys(metafile.inputs),...Object.keys(metafile.outputs),...extras])){const bytes=await readFile(resolve(projectRoot,path)),sha256=createHash('sha256').update(bytes).digest('hex');await writeFile(resolve(out,'sourceStore',sha256),bytes);files.push({path,sha256,bytes:bytes.length});}
  const boundaries=[];
  for(const [output,graph] of Object.entries(metafile.outputs)){
    if(graph.entryPoint===undefined)continue;
    const inputs=Object.keys(graph.inputs),main=graph.entryPoint==='src/index.ts',resource=graph.entryPoint==='src/resource/resourceWorker.ts';
    const forbidden=inputs.filter(path=>main?/^src\/(render|resource)\//.test(path):resource?/^src\/(main|render)\//.test(path):/^src\/(main|resource)\//.test(path));
    boundaries.push({entry:graph.entryPoint,output,inputs:inputs.length,forbidden});assert.deepEqual(forbidden,[]);
  }
  await _save(resolve(out,'sourceManifest.json'),{files,metafile});await _save(resolve(out,'entryBoundaryAudit.json'),boundaries);return boundaries;
}

/** Preserve the stopped numeric evidence before exporting a potentially large native trace.
 * Modification:Codex,2026-11-09 — the sole real run lost numeric rows when trace export timed out;each independent result now gets its own retained receipt.
 * @param {{url:()=>string,evaluate:Function}} worker Actual Playwright Worker boundary;evaluate returns the stopped diagnostic snapshot.
 * @param {{finish:Function,close:Function,exportState?:object,categories:string[]}} observer Owned native trace exporter,including its completion/stream progress.
 * @param {string} out Existing unique run directory.
 * @param {number} deadlineMs Fixed trace export deadline in milliseconds.
 * @returns {Promise<object>} Explicit sample/trace errors or receipts,plus event/adapter/resource facts;neither failure is converted into a pass.
 * @throws File IO failure while persisting the final receipt.
 */
export async function finishModelGapCapture(worker,observer,out,deadlineMs){
  const receipt={samplePath:resolve(out,'samples.json')};
  try{
    const samples=await worker.evaluate(async url=>(await import(url)).exportGapCapture(),worker.url());
    await _save(receipt.samplePath,samples);
    Object.assign(receipt,{outcome:samples.outcome,event:samples.event,observerNumericBytes:samples.numericBytes,adapter:samples.adapter,resources:samples.resources,errors:samples.errors});
  }catch(error){receipt.sampleError=String(error.stack??error);}
  const timer=setTimeout(()=>{receipt.traceExportTimeout=true;observer.close();},deadlineMs);
  try{receipt.trace={...(await observer.finish(resolve(out,'native-trace.json'))),categories:observer.categories};receipt.trace.bytes=(await stat(resolve(out,'native-trace.json'))).size;}
  catch(error){receipt.traceError=String(error.stack??error);}
  finally{clearTimeout(timer);receipt.traceExportState=observer.exportState;observer.close();await _save(resolve(out,'captureReceipt.json'),receipt);}
  return receipt;
}

/** Execute the sole authorized model-gap diagnostic and retain failures without retry.
 * @param {string} configPath Frozen project-relative JSON with output/build paths and finite time/size limits.
 * @returns {Promise<void>} Writes one run and terminal budget;never publishes diagnostic builds.
 * @throws Actual source,build,native,observer or cleanup failure after retaining evidence.
 */
export async function main(configPath){
  const config=JSON.parse(await readFile(resolve(projectRoot,configPath),'utf8'));
  // Codex,2026-11-09:the separately authorized wait-stack question has a new one-run budget;the former failed budget stays untouched.
  const waitStacks=config.mode==='present-wait';assert.equal(config.outputDirectory,waitStacks?'artifacts/migration/performance/nativeSweep/presentWaitCapture':'artifacts/migration/performance/nativeSweep/modelGapCapture');assert.equal(config.maximumWindowMs,55000);assert.equal(config.nativeDeadlineMs,60000);assert.equal(config.nativeObjectTypesAvailable,false);
  assert.equal(config.nativeMergeDeadlineMs,waitStacks?240000:120000);
  const root=resolve(projectRoot,config.outputDirectory),runId=new Date().toISOString().replaceAll(':','-').replaceAll('.','-'),out=resolve(root,'runs',runId),nativeDirectory=resolve(out,'native');
  const source=JSON.parse(await readFile(resolve(projectRoot,config.candidateManifest),'utf8')),formal=JSON.parse(await readFile(resolve(projectRoot,'artifacts/framework/buildMetadata.json'),'utf8'));
  const verifiedSourceFiles=await _verify(source.sourceFiles),verifiedFormalOutputs=await _verify(formal.outputs);
  const project=await readProjectConfig('tools/projectConfig.json'),display=await readPrimaryDisplayMode(),entryGpu=await _gpu();assert.ok(Number(entryGpu.split(',')[0])<60,'Entry whole-card GPU must be below60percent');
  await mkdir(nativeDirectory,{recursive:true});
  const buildRoot=resolve(projectRoot,config.buildDirectory,'app');
  const built=await build({entryPoints:{mapzeta:'src/index.ts','workers/sceneWorker':'tests/browser/modelGapCapture/sceneWorker.ts','workers/resourceWorker':'src/resource/resourceWorker.ts'},outdir:buildRoot,bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true,logLevel:'warning'});
  await _archive(built.metafile,out,[configPath,'tools/runModelGapCapture.mjs','tools/projectTools.mjs','tools/performance/NativePerformanceObserver.mjs','tools/performance/DevtoolsConnection.mjs','tools/performance/readPrimaryDisplayMode.mjs','tools/performance/collectModelGapCapture.ps1','tools/performance/modelGapCapture.wprp','tools/performance/presentWaitCapture.wprp','tests/browser/temporalDisplayPerformance/index.html','tests/browser/temporalQuality/fixtures/diagonal.gltf',config.candidateManifest,'artifacts/framework/buildMetadata.json',config.outputDirectory+'/plan.md','package-lock.json']);
  const nativeConfigPath=resolve(out,'nativeConfig.json');await _save(nativeConfigPath,{outputDirectory:relative(projectRoot,nativeDirectory),instanceName:'MapZetaModelGap_'+runId.replace(/\D/g,''),profile:waitStacks?'wait-stacks':'cadence'});
  const budgetPath=resolve(root,'budget.json'),budget={status:'running',maximumRuns:1,startedRuns:1,automaticRetries:0,appendRuns:false,pid:process.pid,runDirectory:out};await _save(budgetPath,budget);
  const report={status:'starting',scope:waitStacks?'One model-only blocked/waking stack diagnostic without heavy browser presentation tracing':'One offline model-only mechanism diagnostic,not performance acceptance or object-type attribution',display,entryGpu,verifiedSourceFiles,verifiedFormalOutputs,config,errors:[],workers:[],nativeObjectTypesObserved:false,formalWorkerReplaced:false};
  let host,browser,page,worker,observer,browserTimer,closed,nativeStarted=false,traceAttempted=false,nativeStopRequested=false;
  try{
    host=await startServer('127.0.0.1',0,buildRoot);
    browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:false,args:['--enable-unsafe-webgpu','--enable-automation','--remote-debugging-port=0','--remote-debugging-address=127.0.0.1','--disable-background-networking','--disable-component-update','--disable-sync','--proxy-server=http://127.0.0.1:9','--proxy-bypass-list=127.0.0.1;localhost','--js-flags=--max-old-space-size=2048']});
    report.browserVersion=browser.version();browserTimer=setTimeout(()=>{report.browserDeadlineExpired=true;void browser.close();},config.browserDeadlineMs);
    const session=await browser.newBrowserCDPSession();page=await browser.newPage({viewport:null});
    page.on('pageerror',error=>{report.errors.push(error.message);});page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});
    await page.route('**/*',async route=>{const url=new URL(route.request().url());if(url.origin===host.url||url.protocol==='data:'||url.protocol==='blob:')await route.continue();else{report.errors.push('Blocked external request: '+url.href);await route.abort();}});
    const pageSession=await page.context().newCDPSession(page),target=(await pageSession.send('Target.getTargetInfo')).targetInfo,win=await session.send('Browser.getWindowForTarget',{targetId:target.targetId});await session.send('Browser.setWindowBounds',{windowId:win.windowId,bounds:{windowState:'fullscreen'}});
    const began=Date.now(),initializationTimer=setTimeout(()=>{report.initializationTimeout=true;void page.close();},config.initializationTimeoutMs);
    try{
      await page.goto(host.url+'/tests/browser/temporalDisplayPerformance/index.html');await page.waitForFunction(()=>window.initialize!==undefined);
      report.initial=await page.evaluate(options=>window.initialize(options),{variant:'单次长间隔诊断',width:display.physicalWidth,height:display.physicalHeight});
      assert.equal(report.initial.width,display.physicalWidth);assert.equal(report.initial.height,display.physicalHeight);assert.equal(report.initial.visibility,'visible');
      await page.waitForFunction(async()=>{const state=await viewer.inspect();return state.hdr?.status==='ready'&&state.antiAliasing?.status==='ready'&&model.getSnapshot().status==='ready';},undefined,{timeout:config.initializationTimeoutMs});
      report.ready=await page.evaluate(async()=>({scene:await viewer.inspect(),model:model.getSnapshot(),errors}));assert.deepEqual(report.ready.errors,[]);report.initializationMs=Date.now()-began;
    }finally{clearTimeout(initializationTimer);}
    const workers=page.workers();assert.equal(workers.length,2);closed=Promise.all(workers.map(owned=>{const row={url:owned.url(),closed:false};report.workers.push(row);return new Promise(resolve=>{owned.once('close',()=>{row.closed=true;resolve();});});}));
    worker=workers.find(owned=>owned.url().endsWith('/workers/sceneWorker.js'));const resource=workers.find(owned=>owned.url().endsWith('/workers/resourceWorker.js'));assert.ok(worker&&resource);
    await page.evaluate(()=>window.setPhase('预热5秒'));await delay(config.warmupMs);await page.locator('canvas').screenshot({path:resolve(out,'ready.png')});
    await page.evaluate(()=>window.setPhase('单次静止诊断 · 首个≥25ms事件后结束'));
    console.log('Starting bounded native memory capture');
    report.nativeReady=await _startNative(nativeConfigPath,nativeDirectory);nativeStarted=true;
    // The wait-stack run keeps only GC/user timing;native ETW supplies the blocking/waking call chains.
    observer=await NativePerformanceObserver.start(session,!waitStacks,true,!waitStacks,65536);await observer.attachTargets(worker.url(),resource.url(),target.targetId);report.clock=await observer.markScene('mapzeta.modelGap.identity');
    await delay(config.prehistoryMs);report.status='capturing';console.log('Arming sole55second window');
    let windowTimer;try{await Promise.race([worker.evaluate(async({url,duration})=>(await import(url)).armGapCapture(duration),{url:worker.url(),duration:config.maximumWindowMs}),new Promise((_,reject)=>{windowTimer=setTimeout(()=>reject(new Error('Native callbacks did not complete the bounded measurement')),58000);})]);}finally{clearTimeout(windowTimer);}
    // Stop both native sources promptly;do not keep tracing while waiting for ETL merge.
    await writeFile(resolve(nativeDirectory,'stop.signal'),new Date().toISOString());nativeStopRequested=true;
    traceAttempted=true;report.capture=await finishModelGapCapture(worker,observer,out,config.traceExportDeadlineMs);
    report.outcome=report.capture.outcome;report.event=report.capture.event;report.observerNumericBytes=report.capture.observerNumericBytes;
    if(report.capture.sampleError!==undefined||report.capture.traceError!==undefined)throw new Error(report.capture.sampleError??report.capture.traceError);
    report.trace=report.capture.trace;assert.equal(report.trace.dataLossOccurred,false);assert.deepEqual(report.capture.errors,[]);
    assert.equal(/swiftshader|software|warp/i.test(JSON.stringify(report.capture.adapter)),false);assert.ok(report.observerNumericBytes<1048576);
    report.recovered=await page.evaluate(()=>viewer.inspect());assert.equal(report.recovered.running,true);assert.equal(report.recovered.hdr.status,'ready');assert.equal(report.recovered.antiAliasing.status,'ready');
    await page.locator('canvas').screenshot({path:resolve(out,'recovered.png')});await page.evaluate(()=>viewer.destroy());
    let closeTimer;try{await Promise.race([closed,new Promise((_,reject)=>{closeTimer=setTimeout(()=>reject(new Error('Owned Workers did not close')),5000);})]);}finally{clearTimeout(closeTimer);}
    report.final=await page.evaluate(()=>window.retired);assert.deepEqual(report.final,{textures:0,buffers:0,registry:0,requests:0,errors:[]});assert.deepEqual(await page.evaluate(()=>errors),[]);assert.deepEqual(report.errors,[]);
    await browser.close();browser=undefined;clearTimeout(browserTimer);report.gpuAfter=await _gpu();
    report.native=await _waitNative(nativeDirectory,config.nativeMergeDeadlineMs);assert.equal(report.native.status,'completed');assert.ok(report.native.traceBytes<=config.maximumNativeBytes);
    report.status=report.outcome==='event'?'completed-event-captured':report.outcome==='deadline'?'completed-no-event':'incomplete';
  }catch(error){report.status='failed';report.failure=String(error.stack??error);}
  finally{
    if(!nativeStopRequested)await writeFile(resolve(nativeDirectory,'stop.signal'),new Date().toISOString());
    if(observer!==undefined&&!traceAttempted){const timer=setTimeout(()=>observer.close(),config.traceExportDeadlineMs);try{report.failureTrace=await observer.finish(resolve(out,'failed-trace.json'));}catch(error){report.failureTraceError=String(error);}finally{clearTimeout(timer);observer.close();}}
    // A trace-export error must not skip ordinary Viewer retirement;retain its independent outcome.
    if(browser!==undefined&&report.ready!==undefined&&report.final===undefined){
      let retireTimer;try{report.cleanupFinal=await Promise.race([page.evaluate(async()=>{await viewer.destroy();return window.retired;}),new Promise((_,reject)=>{retireTimer=setTimeout(()=>reject(new Error('Failure-path Viewer retirement exceeded5seconds')),5000);})]);}catch(error){report.cleanupError=String(error);}finally{clearTimeout(retireTimer);}
    }
    if(browser!==undefined){await browser.close();clearTimeout(browserTimer);}if(host!==undefined)await closeServer(host.server);
    if(report.native===undefined&&(nativeStarted||await _readOptional(resolve(nativeDirectory,'launch.json'))!==undefined)){try{report.native=await _waitNative(nativeDirectory,config.nativeMergeDeadlineMs);}catch(error){report.nativeCompletionError=String(error);}}
    // Final identity is an evidence boundary:preserve its failure receipt even if another editor changed a source during capture.
    try{report.finalIdentity={sourceFiles:await _verify(source.sourceFiles),formalOutputs:await _verify(formal.outputs),productUnchanged:true,formalUnchanged:true};}catch(error){report.status='failed';report.failure??=String(error);report.identityError=String(error);}
    await _save(resolve(out,'results.json'),report);budget.status='terminal-'+report.status;budget.finishedAt=new Date().toISOString();await writeFile(budgetPath,JSON.stringify(budget,null,2)+'\n');console.log(JSON.stringify({status:report.status,event:report.event,out}));
  }
  if(report.status==='failed')throw new Error(report.failure);
}

if(process.argv[1]!==undefined&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)await main(process.argv[2]??'tools/modelGapCaptureConfig.json');
