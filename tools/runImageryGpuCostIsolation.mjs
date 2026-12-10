import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {dirname,relative,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {projectRoot,readProjectConfig,startServer,closeServer} from './projectTools.mjs';
import {readPrimaryDisplayMode} from './performance/readPrimaryDisplayMode.mjs';
import {startWholeCardTelemetry} from './performance/startWholeCardTelemetry.mjs';
import {summarizeValues} from './performance/summarizePerformance.mjs';
import {prepareImageryReplay,captureImageryReplayPixels,compareImageryReplayPixels} from './runImageryBatchReplay.mjs';

/** @private Hash retained evidence bytes. @param {Uint8Array} bytes Contents. @returns {string} SHA256. @throws Never for captured bytes. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
/** @private Save a completed evidence boundary. @param {string} path Destination. @param {unknown} value Detached evidence. @returns {Promise<void>} Saved JSON. @throws Filesystem error. */
async function _json(path,value){await writeFile(path,JSON.stringify(value,null,2)+'\n');}
/** @private Bound an explicit host/native operation without altering Scene scheduling.
 * @param {Promise<unknown>} promise Actual operation. @param {number} ms Deadline. @returns {Promise<unknown>} Original result. @throws Actual failure or finite timeout.
 */
async function _bounded(promise,ms){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('GPU cost host boundary timed out')),ms);})]);}finally{clearTimeout(timer);}}
/** @private Derive one diagnostic dependency group from the same original WGSL.
 * @param {string} original Product Shader bytes. @param {string} variant Fixed diagnostic name.
 * @returns {string} Isolated Shader;no product file is mutated. @throws Changed template or invalid diagnostic name.
 */
function _variant(original,variant){
  if(variant==='baseline')return original;
  if(variant==='noSampling'){
    const samples=/textureSample\(imageryBank[01], imagerySampler[01], imageryCoordinates, layer\)/gu;
    assert.equal([...original.matchAll(samples)].length,2);
    return original.replaceAll(samples,'vec4f(0.5, 0.5, 0.5, 1.0)');
  }
  assert.equal(variant,'flat');
  const evaluator=/fn evaluateGlobeImagery\(input: VertexOutput\) -> vec4f \{[\s\S]*?\n\}/gu;
  assert.equal([...original.matchAll(evaluator)].length,1);
  return original.replace(evaluator,'fn evaluateGlobeImagery(input: VertexOutput) -> vec4f {\n  return vec4f(0.5, 0.5, 0.5, 1.0);\n}');
}
/** @private Capture host-only clocks,utilization,power and memory without messages to the tested Worker.
 * @returns {{child:import('node:child_process').ChildProcess,rows:{at:number,csv:string}[],done:Promise<{code?:number|null,error?:string,stderr:string}>}} Owned finite-run sampler;caller kills and awaits it.
 * @throws Process errors are retained in done;missing telemetry is not fabricated.
 */
export function startDeviceTelemetry(){
  const child=spawn('C:/Windows/System32/nvidia-smi.exe',['--query-gpu=timestamp,index,name,pstate,utilization.gpu,utilization.memory,memory.total,memory.used,clocks.current.graphics,clocks.current.memory,power.draw,power.limit,temperature.gpu','--format=csv,noheader,nounits','--loop-ms=500'],{windowsHide:true,stdio:['ignore','pipe','pipe']}),rows=[];
  let pending='',stderr='';
  /** Split only complete host CSV lines;no work enters the rendering process. */
  child.stdout.on('data',bytes=>{pending+=bytes.toString('utf8');const lines=pending.split(/\r?\n/u);pending=lines.pop();for(const csv of lines)if(csv.length!==0)rows.push({at:Date.now(),csv});});
  /** Preserve unsupported fields or driver errors for interpretation. */
  child.stderr.on('data',bytes=>{stderr+=bytes.toString('utf8');});
  const done=new Promise(complete=>{child.once('error',error=>complete({error:error.message,stderr}));child.once('exit',code=>complete({code,stderr}));});
  return {child,rows,done};
}
/** @private Validate real query/submission facts before using timing values.
 * @param {{frames:number,gpu:{state:string,frameCount:number,droppedFrameCount:number,droppedPassCount:number,mapCount:number,boundaryCopyCount:number,frames:object[]},rows:number[],queueCompletionCalls:number}} window Original capture.
 * @returns {number[]} Actual opaque-pass GPU milliseconds. @throws A changed submission,pass or query contract.
 */
function _durations(window){
  assert.equal(window.frames,64);assert.equal(window.gpu.state,'complete');assert.equal(window.gpu.frameCount,64);assert.equal(window.gpu.droppedFrameCount,0);assert.equal(window.gpu.droppedPassCount,0);assert.equal(window.gpu.mapCount,1);assert.equal(window.gpu.boundaryCopyCount,1);assert.equal(window.queueCompletionCalls,0);
  for(let index=0;index<64;index++){const offset=index*8;assert.equal(window.rows[offset+3],window.rows[offset+2]+1);assert.deepEqual(window.rows.slice(offset+4,offset+8),[2,1,1,1]);}
  return window.gpu.frames.map(frame=>{assert.equal(frame.passCount,2);assert.equal(frame.droppedPassCount,0);assert.equal(frame.passes[0].type,'render');assert.equal(typeof frame.passes[0].durationMilliseconds,'number');return frame.passes[0].durationMilliseconds;});
}
/** @private Summarize native frame intervals and CPU wall without treating the short sample as FPS acceptance.
 * @param {{rows:number[],frames:number}} window Original native observations. @returns {{cpuWall:object,frameIntervals:object,shortWindowFps:number}} Descriptive frame statistics. @throws Invalid captured statistics.
 */
function _frameStatistics(window){const cpu=[],intervals=[];for(let index=0;index<window.frames;index++){cpu.push(window.rows[index*8+1]);if(index!==0)intervals.push(window.rows[index*8]-window.rows[(index-1)*8]);}return {cpuWall:summarizeValues(cpu),frameIntervals:summarizeValues(intervals),shortWindowFps:1000*intervals.length/intervals.reduce((sum,value)=>sum+value,0)};}

/** Run one bounded diagnostic of per-layer Shader work on actual saved native imagery inputs.
 * @param {string} configPath Explicit source/fixture identities,6-Scene budget and diagnostic criteria.
 * @returns {Promise<void>} Archived GPU/CPU/native/pixel/clock evidence;never promotes a product change.
 * @throws Source drift,consumed budget,actual native error or baseline/cleanup failure;retains all partial evidence.
 */
export async function main(configPath){
  const c=JSON.parse(await readFile(configPath,'utf8')),project=await readProjectConfig('tools/projectConfig.json');
  assert.deepEqual(c.contextOrder,['baseline','noSampling','flat','flat','noSampling','baseline']);assert.deepEqual(c.partitions,['reference','captured120']);assert.equal(c.frames,64);assert.equal(c.warmupFrames,8);assert.equal(c.maximumBrowserLaunches,1);assert.equal(c.maximumSceneInitializations,6);
  let previous;try{previous=JSON.parse(await readFile(c.budgetPath,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}
  assert.equal(previous?.browserLaunchAttempts??0,0,'The isolated Shader-cost budget is terminal;do not repeat it');
  const output=resolve(projectRoot,c.outputDirectory,new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));await mkdir(output+'/sourceStore',{recursive:true});
  const report={status:'preparing',scope:'diagnostic per-layer Shader dependency costs;not a product candidate/fullsceneFPS acceptance',output,contexts:[],errors:[]},pixels=new Map();
  let browser,host,monitor,deviceMonitor,watchdog,launched=false,failure;
  try{
    const checkpoint=JSON.parse(await readFile(c.productBaseline,'utf8')),product=checkpoint.files.filter(file=>file.path.startsWith('src/')||file.path.startsWith('packages/cesiumCore/'));assert.equal(product.length,c.productCount);
    for(const file of product){const bytes=await readFile(file.path);assert.equal(_sha(bytes),file.sha256,file.path);await writeFile(output+'/sourceStore/'+file.sha256,bytes);}
    const original=await readFile(c.shader,'utf8'),variants=new Map();
    for(const name of ['baseline','noSampling','flat']){const text=_variant(original,name),path=output+'/'+name+'Shader.wgsl';await writeFile(path,text);variants.set(name,{text,path,sha256:_sha(Buffer.from(text))});}
    const prepared=await prepareImageryReplay(c,output),stage=JSON.parse(await readFile(c.sourceRun+'/initialStage.json','utf8')),sizes=[];
    let draw;for(const sample of stage.metadata.samples){if(sample.draw!==draw){sizes.push(0);draw=sample.draw;}sizes[sizes.length-1]++;}
    assert.equal(sizes.length,c.expectedCapturedBatches);assert.equal(sizes.reduce((sum,count)=>sum+count,0),300);
    prepared.fixture.partitions=[{name:'reference',sizes:[300]},{name:'captured120',sizes}];
    for(const path of [output+'/inputs/fixture.json','.tmp/.build/browserTests/imageryBatchReplay/inputs/fixture.json'])await _json(path,prepared.fixture);
    // prepareImageryReplay checked every original GPU span;only this invocation's generated partition control changed.
    for(const file of prepared.inputs)if(file.path===resolve(output,'inputs/fixture.json'))file.sha256=_sha(await readFile(file.path));
    report.fixture={sources:prepared.fixture.sources.length,associations:prepared.fixture.samples.length,sourceTile:prepared.fixture.sourceTile,capturedSizes:sizes};
    const builds=new Map();
    for(const name of ['baseline','noSampling','flat']){
      const shader=variants.get(name),prefix='imageryGpuCost'+name;
      const plugins=[{name:'isolated-diagnostic-fragment',setup(builder){
        /** Substitute one fixed WGSL input at build time;the actual product remains unchanged. */
        builder.onLoad({filter:/imagerySurfaceFragment\.wgsl$/},args=>{assert.equal(resolve(args.path),resolve(c.shader));return {contents:shader.text,loader:'text'};});
      }}];
      const compiled=await build({absWorkingDir:projectRoot,entryPoints:{[prefix+'/sceneWorker']:'tests/browser/imageryGpuCostIsolation/sceneWorker.ts',[prefix+'/resourceWorker']:'src/resource/resourceWorker.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},plugins,metafile:true,logLevel:'warning'}),sources=[];
      for(const logicalPath of Object.keys(compiled.metafile.inputs)){const path=resolve(logicalPath)===resolve(c.shader)?shader.path:logicalPath,bytes=await readFile(path),sha256=_sha(bytes);await writeFile(output+'/sourceStore/'+sha256,bytes);sources.push({logicalPath,path,sha256});}
      sources.sort((a,b)=>a.logicalPath.localeCompare(b.logicalPath));
      for(const [path,entry] of Object.entries(compiled.metafile.outputs)){const destination=resolve(output,'runtimeArchive',relative('.tmp/.build/browserTests',path));await mkdir(dirname(destination),{recursive:true});await writeFile(destination,await readFile(path));if(entry.entryPoint!==undefined){const inputs=Object.keys(entry.inputs);assert.ok(!inputs.some(input=>input.startsWith('src/main/')));if(entry.entryPoint==='src/resource/resourceWorker.ts')assert.ok(!inputs.some(input=>input.startsWith('src/render/')));else assert.ok(!inputs.some(input=>input.startsWith('src/resource/')));}}
      builds.set(name,{sources,metafile:compiled.metafile});await _json(output+'/'+name+'BuildMetadata.json',builds.get(name));
    }
    for(const name of ['noSampling','flat']){const b=builds.get('baseline').sources,v=builds.get(name).sources;assert.deepEqual(b.map(file=>file.logicalPath),v.map(file=>file.logicalPath));assert.deepEqual(b.filter((file,index)=>file.sha256!==v[index].sha256).map(file=>file.logicalPath),[c.shader]);}
    const ordinary=JSON.parse(await readFile(project.build.metadataPath,'utf8'));for(const file of ordinary.outputs)assert.equal(_sha(await readFile(file.path)),file.sha256,file.path);
    const controls=[];for(const path of [configPath,c.plan,'tools/runImageryGpuCostIsolation.mjs','tests/browser/imageryGpuCostIsolation/index.html','tools/runImageryBatchReplay.mjs','tools/projectConfig.json','package-lock.json']){const bytes=await readFile(path),sha256=_sha(bytes);await writeFile(output+'/sourceStore/'+sha256,bytes);controls.push({path,sha256});}
    await _json(output+'/inputManifest.json',{product,controls,fixtureInputs:prepared.inputs,ordinaryOutputs:ordinary.outputs});
    monitor=startWholeCardTelemetry();await monitor.ready;report.entryGpu=monitor.rows.at(-1);if(report.entryGpu.gpuPercent>=c.entryGpuLimit){report.status='waitingForGpu';return;}
    report.display=await readPrimaryDisplayMode();host=await startServer('127.0.0.1',0);deviceMonitor=startDeviceTelemetry();launched=true;await _json(c.budgetPath,{status:'launching',browserLaunchAttempts:1,output,automaticRepeatAllowed:false});
    browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:true});report.browserVersion=browser.version();watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},c.watchdogMs);
    const page=await browser.newPage({viewport:{width:report.display.physicalWidth,height:report.display.physicalHeight},deviceScaleFactor:1});page.setDefaultTimeout(c.timeoutMs);
    page.on('pageerror',error=>report.errors.push(error.message));page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});await page.goto(host.url+'/tests/browser/imageryGpuCostIsolation/index.html');await page.waitForFunction(()=>window.initialize!==undefined);
    for(const [index,variant] of c.contextOrder.entries()){
      const context={index,variant,status:'initializing',workers:[],cases:[]},closures=[];report.contexts.push(context);
      let worker,fixtureReleased=false,hooksFinished=false,normalDestroyed=false;
      /** Observe only this Scene's two actual Worker closures. */
      const onWorker=owned=>{const row={url:owned.url(),closed:false};context.workers.push(row);closures.push(new Promise(resolveClosed=>owned.once('close',()=>{row.closed=true;resolveClosed();})));};page.on('worker',onWorker);
      try{
        await _bounded(page.evaluate(configuration=>window.initialize(configuration),{width:report.display.physicalWidth,height:report.display.physicalHeight,workerBaseUrl:'/testAssets/imageryGpuCost'+variant+'/'}),c.timeoutMs);
        worker=page.workers().find(owned=>owned.url().endsWith('/imageryGpuCost'+variant+'/sceneWorker.js'));assert.ok(worker);
        context.setup=await _bounded(worker.evaluate(async url=>(await import(url)).prepareFixture({probeExtent:512,minimumSubmits:3}),worker.url()),c.timeoutMs);assert.equal(context.setup.sources,30);assert.deepEqual(context.setup.boundaries.map(row=>row.commands),[2,120]);
        context.screen=await worker.evaluate(async url=>(await import(url)).setFullScreen(),worker.url());assert.equal(context.screen.width,report.display.physicalWidth);assert.equal(context.screen.height,report.display.physicalHeight);assert.equal(context.screen.adapter.isFallback,false);
        for(const partition of c.partitions){
          const name='context'+index+'-'+partition;await page.evaluate(label=>window.setTestPhase(label),variant+' '+name);
          const state=await _bounded(worker.evaluate(async({url,partition})=>(await import(url)).selectPhase(partition),{url:worker.url(),partition}),c.timeoutMs);assert.equal(state.commands,partition==='reference'?2:120);assert.equal(state.source.format,'rgba16float');assert.equal(state.hasHdrConsumer,false);
          const before=await captureImageryReplayPixels(page,output+'/'+name+'Before.png'),startedAt=Date.now(),window=await _bounded(worker.evaluate(async url=>(await import(url)).measure(),worker.url()),c.timeoutMs),endedAt=Date.now(),durations=_durations(window),after=await captureImageryReplayPixels(page,output+'/'+name+'After.png');
          await writeFile(output+'/'+name+'.rgba',after.rgba);pixels.set(index+'/'+partition,after.rgba);
          const record={partition,startedAt,endedAt,state,window,opaqueGpu:summarizeValues(durations),frameStatistics:_frameStatistics(window),instrumentedPixelDifference:compareImageryReplayPixels(before.rgba,after.rgba),beforePng:before.png,afterPng:after.png,rgbaSha256:_sha(after.rgba),deviceSampleRange:deviceMonitor.rows.filter(row=>row.at>=startedAt&&row.at<=endedAt)};
          context.cases.push(record);await _json(output+'/'+name+'.json',record);await _json(output+'/progress.json',report);assert.equal(record.instrumentedPixelDifference.maximum,0);console.log('GPU cost '+index+' '+variant+' '+partition+': '+record.opaqueGpu.mean.toFixed(4)+' ms');
        }
        context.native=await worker.evaluate(async url=>(await import(url)).releaseFixture(),worker.url());fixtureReleased=true;context.diagnostics=await worker.evaluate(async url=>(await import(url)).finishDiagnostics(),worker.url());hooksFinished=true;context.applicationErrors=await page.evaluate(()=>window.errors);
        await _bounded(page.evaluate(()=>viewer.destroy()),c.timeoutMs);await _bounded(Promise.all(closures),5000);normalDestroyed=true;context.final=await page.evaluate(()=>window.retired);
        assert.equal(context.workers.length,2);assert.ok(context.workers.every(row=>row.closed));assert.deepEqual(context.final,{textures:0,buffers:0,registry:0,requests:0,errors:[]});assert.deepEqual(context.applicationErrors,[]);context.status='captured_and_normal_cleanup';
      }finally{
        if(!normalDestroyed&&browser?.isConnected())try{if(worker!==undefined){if(!fixtureReleased&&context.setup!==undefined)context.cleanupRelease=await _bounded(worker.evaluate(async url=>(await import(url)).releaseFixture(),worker.url()),c.timeoutMs);if(!hooksFinished)context.cleanupHooks=await _bounded(worker.evaluate(async url=>(await import(url)).finishDiagnostics(),worker.url()),c.timeoutMs);}await _bounded(page.evaluate(()=>viewer?.destroy()),c.timeoutMs);await _bounded(Promise.all(closures),5000);context.failureFinal=await page.evaluate(()=>window.retired);}catch(cleanup){context.cleanupError=String(cleanup);}
        page.removeListener('worker',onWorker);await _json(output+'/context'+index+'.json',context);
      }
    }
    report.comparisons=[];
    for(const partition of c.partitions){
      const first=report.contexts[0].cases.find(row=>row.partition===partition),last=report.contexts[5].cases.find(row=>row.partition===partition),baseline=summarizeValues([...first.window.gpu.frames,...last.window.gpu.frames].map(frame=>frame.passes[0].durationMilliseconds));
      const restored=compareImageryReplayPixels(pixels.get('0/'+partition),pixels.get('5/'+partition)),baselineDrift=Math.abs(last.opaqueGpu.mean-first.opaqueGpu.mean)/first.opaqueGpu.mean;assert.equal(restored.maximum,0);
      for(const variant of ['noSampling','flat']){const cases=report.contexts.filter(row=>row.variant===variant).map(row=>row.cases.find(record=>record.partition===partition)),candidate=summarizeValues(cases.flatMap(row=>row.window.gpu.frames.map(frame=>frame.passes[0].durationMilliseconds))),reductionMs=baseline.mean-candidate.mean;report.comparisons.push({partition,variant,baseline,candidate,independentMeans:cases.map(row=>row.opaqueGpu.mean),baselineMeans:[first.opaqueGpu.mean,last.opaqueGpu.mean],baselineDrift,baselinePixelsRestored:restored.maximum===0,reductionMs,relativeReduction:reductionMs/baseline.mean,stableBaseline:baselineDrift<=c.maximumBaselineDrift,majorDependencyCost:baselineDrift<=c.maximumBaselineDrift&&cases.every(row=>baseline.mean-row.opaqueGpu.mean>=c.minimumAbsoluteReductionMs&&(baseline.mean-row.opaqueGpu.mean)/baseline.mean>=c.minimumRelativeReduction)});}
    }
    assert.deepEqual(report.errors,[]);for(const file of [...product,...controls,...prepared.inputs,...ordinary.outputs])assert.equal(_sha(await readFile(file.path)),file.sha256,file.path);
    report.productUnchanged=true;report.ordinaryOutputsUnchanged=true;report.status='completed_diagnostic_not_product_acceptance';
  }catch(error){failure=error;report.status='failed';report.failure=error.stack??String(error);}
  finally{
    clearTimeout(watchdog);
    if(deviceMonitor!==undefined){deviceMonitor.child.kill();report.deviceTelemetryExit=await deviceMonitor.done;await _json(output+'/deviceTelemetry.json',deviceMonitor.rows);}
    if(monitor!==undefined){monitor.child.kill();report.telemetryExit=await monitor.done;await _json(output+'/wholeCard.json',monitor.rows);}
    await _json(output+'/results.json',report);if(launched)await _json(c.budgetPath,{status:'terminal_'+report.status,browserLaunchAttempts:1,sceneInitializations:report.contexts.length,output,automaticRepeatAllowed:false});
    if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);console.log('GPU cost isolation '+report.status+': '+output);
  }
  if(failure!==undefined)throw failure;
}

if(process.argv[1]!==undefined&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)try{await main(process.argv[2]??'tools/imageryGpuCostIsolationConfig.json');}catch(error){console.error(error);process.exitCode=1;}
