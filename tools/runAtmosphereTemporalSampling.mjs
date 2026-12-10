import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {dirname,relative,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {readProjectConfig,projectRoot,startServer,closeServer} from './projectTools.mjs';
import {startWholeCardTelemetry} from './performance/startWholeCardTelemetry.mjs';
import {compareImageryReplayPixels} from './runImageryBatchReplay.mjs';

/** @private Hash exact source/runtime/native-pixel bytes. @param {Uint8Array} bytes Actual contents. @returns {string} SHA256. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
/** @private Save an explicit evidence boundary. @param {string} path Destination. @param {unknown} value Detached evidence record. @returns {Promise<void>} Written JSON. @throws Filesystem failure. */
async function _json(path,value){await writeFile(path,JSON.stringify(value,null,2)+'\n');}
/** @private Bound a host operation without changing the native frame driver. @param {Promise<unknown>} operation Existing work. @param {number} timeoutMs Deadline. @returns {Promise<unknown>} Original result. @throws Timeout/original failure. */
async function _bounded(operation,timeoutMs){let handle;try{return await Promise.race([operation,new Promise((_,reject)=>{handle=setTimeout(()=>reject(new Error('Atmosphere sampling host deadline')),timeoutMs);})]);}finally{clearTimeout(handle);}}

/** Build the same real fixture twice,with only declared producer/consumer files redirected for B.
 * @param {object} c Frozen factorFiles/beforeDirectory and output controls.
 * @param {'baseline'|'candidate'} variant Which actual source bytes enter this graph.
 * @param {string} output Independent retained archive root.
 * @returns {Promise<{sources:Array<{logicalPath:string,path:string,sha256:string,snapshot:string}>,metafile:object}>} Actual compiler inputs and output graph.
 * @throws Source/build/isolation/archive failure.
 * Modification: Codex,2026-11-02 — reuse the exact source/isolation archive for the separately budgeted phase-cache and GPU components.
 */
export async function buildAtmosphereSamplingVariant(c,variant,output){
  const originals=new Map(c.factorFiles.map(path=>[resolve(path),resolve(c.beforeDirectory,path)]));
  const plugins=variant==='baseline'?[{name:'frozen-atmosphere-sampling-only',setup(builder){builder.onLoad({filter:/\.(ts|wgsl)$/},async args=>{const original=originals.get(args.path);if(original===undefined)return;return {contents:await readFile(original,'utf8'),loader:args.path.endsWith('.wgsl')?'text':'ts'};});}}]:[];
  const compiled=await build({absWorkingDir:projectRoot,entryPoints:{[`${c.fixtureName}${variant}/sceneWorker`]:c.sceneEntry,[`${c.fixtureName}${variant}/resourceWorker`]:'src/resource/resourceWorker.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},plugins,metafile:true,logLevel:'warning'}),sources=[];
  for(const logicalPath of Object.keys(compiled.metafile.inputs)){const path=variant==='baseline'&&originals.has(resolve(logicalPath))?originals.get(resolve(logicalPath)):logicalPath,bytes=await readFile(path),sha256=_sha(bytes),snapshot=output+'/sourceStore/'+sha256;await writeFile(snapshot,bytes);sources.push({logicalPath,path,sha256,snapshot});}
  sources.sort((a,b)=>a.logicalPath.localeCompare(b.logicalPath));
  for(const [path,description] of Object.entries(compiled.metafile.outputs)){const destination=resolve(output,'runtimeArchive',relative('.tmp/.build/browserTests',path));await mkdir(dirname(destination),{recursive:true});await writeFile(destination,await readFile(path));if(description.entryPoint!==undefined){const inputs=Object.keys(description.inputs);assert.ok(!inputs.some(input=>input.startsWith('src/main/')));assert.ok(!inputs.some(input=>input.startsWith(description.entryPoint==='src/resource/resourceWorker.ts'?'src/render/':'src/resource/')));}}
  const result={sources,metafile:compiled.metafile};await _json(resolve(output,variant+'BuildMetadata.json'),result);return result;
}

/** Wait for the original full local20layer+litGlobe+HDR+TAA readiness contract.
 * @param {import('playwright-core').Page} page Ordinary Viewer page.
 * @param {import('playwright-core').Worker} worker Existing real Scene.
 * @param {number} timeoutMs Frozen host deadline.
 * @returns {Promise<object>} Actual ready state/native coverage,not an inferred ready Promise.
 * @throws Original runtime error or lack of convergence.
 * @private
 */
async function _settle(page,worker,timeoutMs){
  const deadline=Date.now()+timeoutMs;let last=-1,stable=0,state,native;
  while(Date.now()<deadline){
    state=await page.evaluate(()=>viewer.inspect());assert.deepEqual(await page.evaluate(()=>window.errors),[]);
    native=await worker.evaluate(async url=>(await import(url)).getTemporalEnvironmentState(),worker.url());
    if(state.frameSerial!==last){const ready=state.globe?.tilesLoaded&&state.globe.activeLighting&&state.imagery?.tilesLoaded&&state.imagery.layers===20&&state.environment?.status==='ready'&&state.hdr?.status==='ready'&&state.antiAliasing?.status==='ready'&&state.antiAliasing.active?.mode==='taa'&&native.coverage?.complete&&native.atmosphere.front&&native.history?.valid;stable=ready?stable+1:0;last=state.frameSerial;if(stable===3)return {state,native};}
    await delay(20);
  }
  throw Object.assign(new Error('Original atmosphere/TAA readiness did not converge'),{state,native});
}

/** Run a finite same-phase native-output and dispatch-lifetime comparison for the declared sampling dependency group.
 * Modification: Codex,2026-11-02 — phase-cache mode preserves the same quality gate while allowing its declared new module and explicit warm/move/recovery observations.
 * @param {string} configPath Frozen baseline/factor files,optional new module/fixture paths,onebrowser/fourScene limits and original2level quality gate.
 * @returns {Promise<void>} Exact native pixels,per-case counters,source identities,normal cleanup and explicit acceptance/failure.
 * @throws Original build/source/quality/lifetime failure;all completed/partial evidence is retained,never auto-retried.
 */
export async function main(configPath){
  const c=JSON.parse(await readFile(configPath,'utf8')),project=await readProjectConfig('tools/projectConfig.json');
  c.fixtureName??='atmosphereTemporalSampling';c.sceneEntry??='tests/browser/atmosphereTemporalSampling/sceneWorker.ts';c.page??='tests/browser/atmosphereTemporalSampling/index.html';c.newProductInputs??=[];
  assert.deepEqual(c.contextOrder,['baseline','candidate','candidate','baseline']);assert.equal(c.maximumBrowserLaunches,1);assert.equal(c.maximumSceneInitializations,4);assert.equal(c.maximumColorDifference,2);assert.equal(c.width,320);assert.equal(c.height,240);
  let budget;try{budget=JSON.parse(await readFile(c.budgetPath,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}assert.equal(budget?.browserLaunchAttempts??0,0,'This native sampling budget is terminal');
  const output=resolve(c.outputDirectory,new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));await mkdir(output+'/sourceStore',{recursive:true});
  const report={status:'preparing',scope:'Actual20local-source-litGlobe/dualHDR/TAA;320x240functional component,not primary-resolution performance',output,contexts:[],errors:[],comparisons:[]},pixels=new Map();let host,browser,monitor,watchdog,launched=false,failure;
  try{
    const baseline=JSON.parse(await readFile(c.productBaseline,'utf8')),product=baseline.files.filter(file=>file.path.startsWith('src/')||file.path.startsWith('packages/cesiumCore/')),testedProduct=[],changed=[];assert.equal(product.length,492);
    for(const file of product){const sha256=_sha(await readFile(file.path));testedProduct.push({path:file.path,sha256});if(sha256!==file.sha256){changed.push(file.path);assert.equal(_sha(await readFile(resolve(c.beforeDirectory,file.path))),file.sha256,file.path);}}
    assert.deepEqual(changed.toSorted(),c.factorFiles.toSorted());report.productChanges=changed;
    for(const path of c.newProductInputs){assert.ok(!product.some(file=>file.path===path));testedProduct.push({path,sha256:_sha(await readFile(path))});}report.newProductInputs=c.newProductInputs;
    const builds={baseline:await buildAtmosphereSamplingVariant(c,'baseline',output),candidate:await buildAtmosphereSamplingVariant(c,'candidate',output)},candidateCommon=builds.candidate.sources.filter(file=>!c.newProductInputs.includes(file.logicalPath));assert.deepEqual(builds.baseline.sources.map(file=>file.logicalPath),candidateCommon.map(file=>file.logicalPath));assert.deepEqual(builds.baseline.sources.filter((file,index)=>file.sha256!==candidateCommon[index].sha256).map(file=>file.logicalPath).toSorted(),c.factorFiles.toSorted());assert.deepEqual(builds.candidate.sources.filter(file=>c.newProductInputs.includes(file.logicalPath)).map(file=>file.logicalPath).toSorted(),c.newProductInputs.toSorted());
    const controls=[];for(const path of [configPath,c.plan,'tools/runAtmosphereTemporalSampling.mjs',c.page,'tests/browser/urlTemplateImagery/fixtures/source.png','package-lock.json','tools/projectConfig.json']){const bytes=await readFile(path),sha256=_sha(bytes),snapshot=output+'/sourceStore/'+sha256;await writeFile(snapshot,bytes);controls.push({path,sha256,snapshot});}await _json(output+'/inputManifest.json',{testedProduct,controls});
    const ordinary=JSON.parse(await readFile(project.build.metadataPath,'utf8'));for(const file of [...ordinary.sources,...ordinary.outputs])assert.equal(_sha(await readFile(file.path)),file.sha256,file.path);await _json(output+'/ordinaryBuildMetadata.json',ordinary);
    monitor=startWholeCardTelemetry();await monitor.ready;report.entryGpu=monitor.rows.at(-1);if(report.entryGpu.gpuPercent>=c.entryGpuLimit){report.status='waitingForGpu';return;}
    host=await startServer('127.0.0.1',0);launched=true;await _json(c.budgetPath,{status:'launching',browserLaunchAttempts:1,output,automaticRepeatAllowed:false});browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},c.watchdogMs);
    for(const [index,variant] of c.contextOrder.entries()){
      const context={index,variant,status:'initializing',cases:[],workers:[]};report.contexts.push(context);const page=await browser.newPage({viewport:{width:340,height:260},deviceScaleFactor:1}),closures=[];page.setDefaultTimeout(c.timeoutMs);page.on('pageerror',error=>report.errors.push(error.message));page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});page.on('worker',worker=>{const record={url:worker.url(),closed:false};context.workers.push(record);closures.push(new Promise(resolveClosed=>worker.once('close',()=>{record.closed=true;resolveClosed();})));});
      let normalDestroyed=false;
      try{
        await page.goto(host.url+'/'+c.page);await page.waitForFunction(()=>window.initialize!==undefined);context.initial=await _bounded(page.evaluate(base=>window.initialize(base),'/testAssets/'+c.fixtureName+variant+'/'),c.timeoutMs);const worker=page.workers().find(worker=>worker.url().endsWith('/sceneWorker.js'));assert.ok(worker);
        context.drawingBuffer=await page.evaluate(()=>({width:viewer.canvas.width,height:viewer.canvas.height}));assert.deepEqual(context.drawingBuffer,{width:320,height:240});
        for(const pipeline of ['cesium','unreal'])for(const orthographic of [false,true]){
          const key=pipeline+'/'+(orthographic?'orthographic':'perspective'),record={key};context.cases.push(record);await page.evaluate(options=>window.selectCase(options),{pipeline,orthographic});record.ready=await _settle(page,worker,c.timeoutMs);
          if(c.cacheObservation)record.warmup=await _bounded(worker.evaluate(async url=>(await import(url)).observeSampling(16,false),worker.url()),c.timeoutMs);
          const frames=await _bounded(worker.evaluate(async url=>(await import(url)).captureRasterPhases(),worker.url()),c.timeoutMs);assert.equal(frames.length,8);assert.deepEqual(frames.map(frame=>frame.phase),[0,1,2,3,4,5,6,7]);record.frames=[];
          for(const frame of frames){const bytes=Buffer.from(frame.bytes),path=output+'/context'+index+'-'+key.replace('/','-')+'-phase'+frame.phase+'.rgba';assert.equal(bytes.length,320*240*4);await writeFile(path,bytes);pixels.set(index+'/'+key+'/'+frame.phase,bytes);record.frames.push({phase:frame.phase,serial:frame.serial,path,sha256:_sha(bytes)});}
          record.static=await _bounded(worker.evaluate(async url=>(await import(url)).observeSampling(32,false),worker.url()),c.timeoutMs);record.moving=await _bounded(worker.evaluate(async url=>(await import(url)).observeSampling(8,true),worker.url()),c.timeoutMs);
          if(c.cacheObservation){record.recoveryWarmup=await _bounded(worker.evaluate(async url=>(await import(url)).observeSampling(16,false),worker.url()),c.timeoutMs);record.recovered=await _bounded(worker.evaluate(async url=>(await import(url)).observeSampling(8,false),worker.url()),c.timeoutMs);}
          for(const [name,count] of c.cacheObservation?[['static',32],['moving',8],['recovered',8]]:[['static',32],['moving',8]]){const observation=record[name];assert.equal(observation.samples.length,count);assert.equal(observation.after.serial-observation.before.serial,count);assert.ok(Math.max(...observation.samples.map(sample=>sample.ecefError))<.001);observation.dispatchDelta={};for(const field of ['skyViewDispatches','aerialPerspectiveDispatches','horizonPerspectiveDispatches'])observation.dispatchDelta[field]=observation.after.statistics[field]-observation.before.statistics[field];}
          await page.screenshot({path:output+'/context'+index+'-'+key.replace('/','-')+'.png'});await _json(output+'/progress.json',report);console.log('Atmosphere '+variant+' '+key+': static AP '+record.static.dispatchDelta.aerialPerspectiveDispatches+'/32,moving '+record.moving.dispatchDelta.aerialPerspectiveDispatches+'/8');
        }
        await _bounded(page.evaluate(()=>viewer.destroy()),c.timeoutMs);await _bounded(Promise.all(closures),5000);normalDestroyed=true;context.final=await page.evaluate(()=>window.retired);assert.deepEqual(context.final,{textures:0,buffers:0,registry:0,requests:0,errors:[]});assert.equal(context.workers.length,2);assert.ok(context.workers.every(worker=>worker.closed));assert.deepEqual(await page.evaluate(()=>window.errors),[]);context.status='captured_and_normal_cleanup';
      }finally{if(!normalDestroyed&&browser.isConnected())try{await _bounded(page.evaluate(()=>viewer?.destroy()),c.timeoutMs);await _bounded(Promise.all(closures),5000);context.failureFinal=await page.evaluate(()=>window.retired);}catch(error){context.cleanupFailure=String(error);}await _json(output+'/context'+index+'.json',context);await page.close();}
    }
    for(const context of report.contexts)for(const record of context.cases)for(let phase=0;phase<8;phase++){const diff=compareImageryReplayPixels(pixels.get('0/'+record.key+'/'+phase),pixels.get(context.index+'/'+record.key+'/'+phase));report.comparisons.push({index:context.index,variant:context.variant,key:record.key,phase,...diff});}
    report.qualityPassed=report.comparisons.every(row=>row.maximum<=(row.index===3?0:c.maximumColorDifference));
    report.dispatchContractPassed=report.contexts.every(context=>context.cases.every(record=>record.moving.dispatchDelta.aerialPerspectiveDispatches===8&&(context.variant==='baseline'?record.static.dispatchDelta.aerialPerspectiveDispatches===32:c.cacheObservation?record.static.dispatchDelta.aerialPerspectiveDispatches===0&&record.static.dispatchDelta.horizonPerspectiveDispatches===0&&record.recovered.dispatchDelta.aerialPerspectiveDispatches===0:Object.values(record.static.dispatchDelta).every(value=>value===0))));
    if(c.cacheObservation){report.cacheContractPassed=report.contexts.every(context=>context.cases.every(record=>{
      const noCopies=record.moving.cacheDelta.storeCopies===0&&record.moving.cacheDelta.restoreCopies===0;
      // The frozen no-new-resource contract covers stationary reuse. Movement
      // may prepare ordinary scene geometry/materials in the baseline too;
      // its cache-specific contract is zero additional store/restore copies.
      const stableResources=['static','recovered'].every(name=>Object.values(record[name].factoryDelta).every(value=>value===0));
      return noCopies&&stableResources&&record.static.afterCache.poolBytes<=160*1048576&&(context.variant==='baseline'||record.static.cacheDelta.hits===32&&record.static.cacheDelta.acceptedStores===0&&record.recovered.cacheDelta.hits===8);
    }));report.dispatchContractPassed&&=report.cacheContractPassed;}
    assert.deepEqual(report.errors,[]);for(const file of [...testedProduct,...controls,...builds.baseline.sources,...builds.candidate.sources])assert.equal(_sha(await readFile(file.path)),file.sha256,file.path);
    report.status=report.qualityPassed&&report.dispatchContractPassed?'passed_functional_sampling_and_dispatch':'failed_quality_or_dispatch';
  }catch(error){failure=error;report.status='failed';report.failure=error.stack??String(error);}
  finally{clearTimeout(watchdog);if(monitor!==undefined){monitor.child.kill();report.telemetryExit=await monitor.done;await _json(output+'/wholeCard.json',monitor.rows);}await _json(output+'/results.json',report);if(launched)await _json(c.budgetPath,{status:'terminal_'+report.status,browserLaunchAttempts:1,sceneInitializations:report.contexts.length,output,automaticRepeatAllowed:false});if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);console.log('Atmosphere sampling '+report.status+': '+output);}
  if(failure!==undefined)throw failure;
}
// The GPU component imports the archive builder;only a direct CLI invocation
// may consume a native budget or launch a browser.
if(process.argv[1]!==undefined&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)try{await main(process.argv[2]??'tools/atmosphereTemporalSamplingConfig.json');}catch(error){console.error(error);process.exitCode=1;}
