import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {copyFile,mkdir,readFile,writeFile} from 'node:fs/promises';
import {dirname,relative,resolve} from 'node:path';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {projectRoot,readProjectConfig,startServer,closeServer} from './projectTools.mjs';
import {readPrimaryDisplayMode} from './performance/readPrimaryDisplayMode.mjs';
import {startWholeCardTelemetry} from './performance/startWholeCardTelemetry.mjs';
import {waitForPerformanceReady} from './runRandomMotionPerformance.mjs';

/** @private Hash exact source or runtime evidence bytes. @param {Uint8Array} bytes Contents. @returns {string} SHA256. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
/** @private Write one retained data boundary. @param {string} path Absolute destination. @param {unknown} value Evidence. @returns {Promise<void>} Written JSON. */
async function _json(path,value){await writeFile(path,JSON.stringify(value,null,2)+'\n');}
/** @private Compute descriptive statistics of the observed64frames,not independent repetitions.
 * @param {number[]} values Actual finite measurements. @returns {{samples:number,mean:number,min:number,p50:number,p95:number,max:number}} Observed distribution. @throws {Error} Missing/nonfinite GPU data.
 */
function _statistics(values){assert.ok(values.length>0&&values.every(Number.isFinite));const sorted=values.toSorted((a,b)=>a-b);return {samples:values.length,mean:values.reduce((sum,value)=>sum+value,0)/values.length,min:sorted[0],p50:sorted[Math.floor((sorted.length-1)*.5)],p95:sorted[Math.floor((sorted.length-1)*.95)],max:sorted.at(-1)};}
/** @private Read actual compositor canvas pixels only outside measured windows.
 * @param {import('playwright-core').Page} page Actual transferred-canvas page. @param {string} path Retained PNG.
 * @returns {Promise<{sha256:string,bytes:number}>} PNG identity. @throws {Error} Screenshot error.
 */
async function _png(page,path){const bytes=await page.locator('canvas').screenshot({path,style:'#label{visibility:hidden!important}'});return {sha256:_sha(bytes),bytes:bytes.length};}
/** @private Verify current product/core inputs against an immutable accepted source manifest.
 * @param {string} manifest Existing492-input checkpoint. @returns {Promise<number>} Verified input count. @throws {Error} Source drift.
 */
async function _verify(manifest){const frozen=JSON.parse(await readFile(manifest,'utf8')),records=frozen.files.filter(file=>file.path.startsWith('src/')||file.path.startsWith('packages/cesiumCore/'));for(const file of records)assert.equal(_sha(await readFile(file.path)),file.sha256,file.path);return records.length;}

/** Derived from runImageryGpuWorkload.mjs: phases are camera views at 100 visible layers instead of visible-layer counts.
 * Execute one frozen diagnostic sequence using the actual normal Scene/Resource owners and same-encoder GPU timestamps.
 * @param {string} configPath Finite frame/order/resource/readiness limits from the reviewed plan.
 * @returns {Promise<void>} Exact inputs,raw actual GPU/CPU samples,geometry/material snapshots,pixels and lifecycle evidence.
 * @throws {Error} Any source,query,readiness,restoration or real native assertion failure;no failed phase is automatically repeated.
 */
export async function main(configPath){
 const c=JSON.parse(await readFile(configPath,'utf8')),project=await readProjectConfig('tools/projectConfig.json'),scene=JSON.parse(await readFile(c.sceneConfig,'utf8'));
 assert.ok(Array.isArray(c.views)&&c.views.length>0&&c.views.length<=6);assert.equal(c.frames,64);assert.equal(c.warmupFrames,32);assert.equal(c.functionalOnly,true);
 // The previous actual four-window capture consumed this frozen plan. Enforce its finite launch budget at the CLI boundary,never in a product frame.
 const budgetPath=resolve(projectRoot,c.budgetPath??'artifacts/migration/imageryViewWorkload/budget.json');let previousBudget;
 try{previousBudget=JSON.parse(await readFile(budgetPath,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}
 assert.equal(previousBudget?.browserLaunchAttempts??0,0,'The view workload budget is terminal;do not restart it automatically');
 const id=new Date().toISOString().replaceAll(':','-').replaceAll('.','-'),output=resolve(projectRoot,c.outputDirectory,id);
 await mkdir(output,{recursive:true});
 const report={status:'preparing',scope:'diagnostic-only camera views at '+(scene.layerCount??100)+' visible layers;not a product optimization or long performance acceptance',configPath,output,phases:[],errors:[]};
 let host,browser,page,worker,monitor,watchdog,browserLaunchAttempts=0;
 try{
  report.productInputs=await _verify(c.productBaseline);assert.equal(report.productInputs,c.productFileCount);
  await copyFile(resolve(projectRoot,project.build.metadataPath),resolve(output,'buildMetadata.json'));
  const built=await build({absWorkingDir:projectRoot,entryPoints:{'imageryGpuWorkload/sceneWorker':'tests/browser/imageryGpuWorkload/sceneWorker.ts','imageryGpuWorkload/resourceWorker':'src/resource/resourceWorker.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true,logLevel:'warning'});
  const sources=[],runtimeArchive=[];
  for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),configPath,c.sceneConfig,c.plan,'tools/runImageryViewWorkload.mjs','tests/browser/imageryViewWorkload/index.html','package.json','package-lock.json',project.build.metadataPath])sources.push({path,sha256:_sha(await readFile(path))});
  for(const path of Object.keys(built.metafile.outputs)){const archive=resolve(output,'runtimeArchive',relative('.tmp/.build/browserTests',path));await mkdir(dirname(archive),{recursive:true});await copyFile(path,archive);runtimeArchive.push({path,archive,sha256:_sha(await readFile(archive))});}
  for(const path of ['tests/browser/imageryGpuWorkload/sceneWorker.ts','tests/browser/imageryViewWorkload/index.html','tests/browser/shared/GpuTimestampCapture.ts',configPath,c.sceneConfig,c.plan,'tools/runImageryViewWorkload.mjs']){const target=resolve(output,'inputSnapshot',path);await mkdir(dirname(target),{recursive:true});await copyFile(path,target);}
  await _json(resolve(output,'testBuildMetadata.json'),{sources,runtimeArchive,metafile:built.metafile});
  for(const [path,entry]of Object.entries(built.metafile.outputs))if(entry.entryPoint!==undefined){const inputs=Object.keys(entry.inputs);assert.ok(!inputs.some(input=>input.startsWith('src/main/')),path);if(entry.entryPoint==='src/resource/resourceWorker.ts')assert.ok(!inputs.some(input=>input.startsWith('src/render/')),path);else assert.ok(!inputs.some(input=>input.startsWith('src/resource/')),path);}
  monitor=startWholeCardTelemetry();await monitor.ready;report.entryGpu=monitor.rows.at(-1);
  if(report.entryGpu.gpuPercent>=c.entryGpuLimit){report.status='waitingForGpu';return;}
  report.display=await readPrimaryDisplayMode();host=await startServer('127.0.0.1',0);
  browserLaunchAttempts=1;await _json(budgetPath,{status:'launching',browserLaunchAttempts,output});
  browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:false,args:['--start-fullscreen','--window-position=0,0','--enable-unsafe-webgpu']});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},c.watchdogMs);
  page=await browser.newPage({viewport:{width:report.display.physicalWidth,height:report.display.physicalHeight},deviceScaleFactor:1});page.setDefaultTimeout(c.captureTimeoutMs);
  page.on('pageerror',error=>report.errors.push(error.message));page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});
  const closed=[],workers=[];
  /** The normal Viewer must close both actual workers before browser cleanup. */
  page.on('worker',owned=>{const row={url:owned.url(),closed:false};workers.push(row);closed.push(new Promise(resolveClosed=>owned.once('close',()=>{row.closed=true;resolveClosed();})));});report.workers=workers;
  await page.goto(host.url+'/tests/browser/imageryViewWorkload/index.html');await page.waitForFunction(()=>window.initialize!==undefined);
  report.status='initializing';await _json(resolve(output,'progress.json'),report);console.log(`GPU workload initialization: ${output}`);
  const began=Date.now();await page.evaluate(config=>window.initialize(config),{...scene,width:report.display.physicalWidth,height:report.display.physicalHeight});
  worker=page.workers().find(owned=>owned.url().endsWith('/imageryGpuWorkload/sceneWorker.js'));assert.ok(worker);
  report.ready=await waitForPerformanceReady(page,c.initializationTimeoutMs,3,worker,scene.layerCount??100,false,'disabled');report.initializationMs=Date.now()-began;
  report.drawingBuffer=await page.evaluate(()=>({width:viewer.canvas.width,height:viewer.canvas.height}));assert.equal(report.drawingBuffer.width,report.display.physicalWidth);assert.equal(report.drawingBuffer.height,report.display.physicalHeight);
  // Codex,2026-11-05:optional colorPhases switch HDR/UE/lighting/TAA through the public Scene API at one fixed view.
  const phases=c.colorPhases===undefined?c.views.map(view=>({view})):c.colorPhases.map(color=>({view:c.views[0],color}));
  for(let phase=0;phase<phases.length;phase++){
   const {view,color}=phases[phase],visible=scene.layerCount??100,name=color===undefined?view.name:color.name,row={phase,visible,view,color,status:'configuring'};report.phases.push(row);await _json(resolve(output,'progress.json'),report);
   await page.evaluate(selected=>window.setView(selected),view);
   if(color!==undefined)await page.evaluate(async({color,view,layers})=>{const scene=viewer.scene;if(color.antiAliasing?.mode==='off')await scene.updateAntiAliasingConfiguration(color.antiAliasing);if(color.enableLighting!==undefined)await scene.globe.configure({enableLighting:color.enableLighting});if(color.hdr!==undefined)await scene.updateHdrConfiguration(color.hdr);if(color.antiAliasing?.mode==='taa')await scene.updateAntiAliasingConfiguration(color.antiAliasing);document.getElementById('label').textContent=layers+'层颜色路径诊断 · '+color.name+'\n'+color.label+' · 高度 '+(view.height/1000)+' km · 2560×1440@240Hz · 大气 Off';},{color,view,layers:visible});
   // With globe lighting on,the lighting environment reports ready instead of disabled (2026-11-05 run evidence).
   const lit=color?.enableLighting??false;row.ready=await waitForPerformanceReady(page,c.phaseTimeoutMs,3,worker,visible,lit,lit?'ready':'disabled');
   row.before=await worker.evaluate(async({url,allow})=>(await import(url)).inspectWorkload(allow),{url:worker.url(),allow:color!==undefined});assert.equal(row.before.visibleLayerIds.length,visible);assert.ok(row.before.geometry.length>0&&row.before.materials.length>0);
   for(const material of row.before.materials){const layers=new Set(material.images.map(image=>image.layerId));if(scene.topLayerAlpha===undefined)assert.equal(layers.size,visible);else assert.ok(layers.has(row.before.visibleLayerIds.at(-1)),'Top opaque layer must remain drawn');}
   row.png=await _png(page,resolve(output,`phase${phase}-${name}.png`));
   row.status='capturing';await _json(resolve(output,'progress.json'),report);console.log(`View workload phase ${phase}: ${name}, ${c.frames} captured frames`);
   let timer;
   try{row.capture=await Promise.race([worker.evaluate(async({url,options})=>(await import(url)).measure(options),{url:worker.url(),options:{frames:c.frames,warmupFrames:c.warmupFrames,maximumPassesPerFrame:c.maximumPassesPerFrame}}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Finite native GPU capture exceeded15s')),c.captureTimeoutMs);})]);}finally{clearTimeout(timer);}
   assert.equal(row.capture.frames,c.frames);assert.equal(row.capture.gpu.frameCount,c.frames);assert.equal(row.capture.gpu.supported,true);assert.equal(row.capture.gpu.droppedFrameCount,0);assert.equal(row.capture.gpu.droppedPassCount,0);
   const gpuTimes=[],cpu=[],timestamps=[],passTimes=new Map();
   for(let frame=0;frame<c.frames;frame++){
    const offset=frame*7,raw=row.capture.rows;assert.equal(raw[offset+2],raw[offset+6]+1);assert.equal(raw[offset+3],1);assert.equal(raw[offset+4],1);assert.equal(raw[offset+5],0);
    cpu.push(raw[offset+1]);timestamps.push(raw[offset]);let duration=0;
    for(const pass of row.capture.gpu.frames[frame].passes){assert.ok(pass.durationMilliseconds!==null);duration+=pass.durationMilliseconds;const key=pass.label??pass.type;passTimes.set(key,(passTimes.get(key)??0)+pass.durationMilliseconds);}gpuTimes.push(duration);
   }
   row.after=await worker.evaluate(async({url,allow})=>(await import(url)).inspectWorkload(allow),{url:worker.url(),allow:color!==undefined});assert.deepEqual(row.after.geometry,row.before.geometry);// Codex,2026-11-05:TAA jitters the projection every frame(~0.5px),so its material snapshot compares everything except the jittered MVP.
    if(color?.antiAliasing?.mode==='taa'){const strip=list=>list.map(({mvp,...rest})=>rest);assert.deepEqual(strip(row.after.materials),strip(row.before.materials));}else assert.deepEqual(row.after.materials,row.before.materials);
   row.summary={batches:row.before.materials.reduce((sum,material)=>sum+material.batchSizes.length,0),materials:row.before.materials.length,gpuPassTotalMilliseconds:_statistics(gpuTimes),instrumentedCpuWallMilliseconds:_statistics(cpu),observedRafIntervalMilliseconds:_statistics(timestamps.slice(1).map((value,index)=>value-timestamps[index])),draws:row.before.draws,totalIndices:row.before.totalIndices,associations:row.before.associationCount,uniqueSamplingKeys:row.before.uniqueSamples,partialRectangles:row.before.partialRectangles,sourceGroups:row.before.sourceGroups,imageryCommands:row.before.imageryCommands,colorFormats:row.before.colorFormats,composite:row.before.composite,passMeanMilliseconds:Object.fromEntries([...passTimes].map(([key,total])=>[key,total/c.frames]))};
   row.status='completed';await _json(resolve(output,`phase${phase}-${name}.json`),row);console.log(JSON.stringify({phase:name,imageryCommands:row.summary.imageryCommands,compositeFailures:row.summary.composite.failures,gpuMean:row.summary.gpuPassTotalMilliseconds.mean,gpuP95:row.summary.gpuPassTotalMilliseconds.p95,draws:row.summary.draws,batches:row.summary.batches,materials:row.summary.materials,associations:row.summary.associations}));
  }
    // Compare canonical geometry order because actual asynchronous material publication may change Map insertion order.
  report.restored=await worker.evaluate(async url=>(await import(url)).finishDiagnostics(),worker.url());
  await page.evaluate(()=>viewer.destroy());let closeTimer;
  try{await Promise.race([Promise.all(closed),new Promise((_,reject)=>{closeTimer=setTimeout(()=>reject(new Error('Actual workers did not close within5s')),5000);})]);}finally{clearTimeout(closeTimer);}
  assert.equal(workers.length,2);assert.ok(workers.every(owned=>owned.closed));report.final=await page.evaluate(()=>window.retired);assert.deepEqual(report.final,{textures:0,buffers:0,registry:0,requests:0,errors:[]});assert.deepEqual(report.errors,[]);assert.deepEqual(await page.evaluate(()=>window.errors),[]);
  for(const file of sources)assert.equal(_sha(await readFile(file.path)),file.sha256,file.path);assert.equal(await _verify(c.productBaseline),c.productFileCount);
  report.status='completed_diagnostic_not_performance_acceptance';
 }catch(error){report.status='failed';report.failure=error.stack??String(error);report.failureState=error.state;if(worker!==undefined){try{report.imageryConvergence=await worker.evaluate(async url=>(await import(url)).inspectImageryConvergence(),worker.url());}catch(observation){report.convergenceObservationError=String(observation);}}if(page!==undefined){try{report.lastScene=await page.evaluate(()=>viewer.inspect());report.applicationErrors=await page.evaluate(()=>window.errors);}catch(observation){report.observationError=String(observation);}}throw error;}
 finally{
  clearTimeout(watchdog);if(monitor!==undefined){monitor.child.kill();report.telemetryExit=await monitor.done;await _json(resolve(output,'wholeCard.json'),monitor.rows);}await _json(resolve(output,'results.json'),report);if(browserLaunchAttempts!==0)await _json(budgetPath,{status:'terminal_'+report.status,browserLaunchAttempts,output,automaticRepeatAllowed:false});if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);console.log(`GPU workload ${report.status}: ${output}`);
 }
}
try{await main(process.argv[2]??'tools/imageryViewWorkloadConfig.json');}catch(error){console.error(error);process.exitCode=1;}
