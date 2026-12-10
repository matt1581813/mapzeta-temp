import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {copyFile,mkdir,readFile,writeFile} from 'node:fs/promises';
import {dirname,relative,resolve} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {projectRoot,readProjectConfig,startServer,closeServer} from './projectTools.mjs';
import {readPrimaryDisplayMode} from './performance/readPrimaryDisplayMode.mjs';
import {startWholeCardTelemetry} from './performance/startWholeCardTelemetry.mjs';
import {waitForPerformanceReady} from './runRandomMotionPerformance.mjs';
import {analyzeImagerySources} from './runImagerySourceIdentity.mjs';
import {captureImageryReplayPixels,compareImageryReplayPixels} from './runImageryBatchReplay.mjs';

/** @private Hash actual product/runtime/GPU bytes. @param {Uint8Array} bytes Actual contents. @returns {string} SHA256. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
/** @private Save each recoverable observation. @param {string} path Destination. @param {unknown} value Actual evidence. @returns {Promise<void>} Persisted JSON. @throws Filesystem failure. */
async function _json(path,value){await writeFile(path,JSON.stringify(value,null,2)+'\n');}
/** @private Bound an explicit host operation without introducing a Scene timer or frame driver.
 * @param {Promise<unknown>} promise Real operation. @param {number} timeoutMs Frozen host deadline.
 * @returns {Promise<unknown>} Original result. @throws Timeout or original failure.
 */
async function _bounded(promise,timeoutMs){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Imagery restoration host boundary exceeded its frozen deadline')),timeoutMs);})]);}finally{clearTimeout(timer);}}

/** @private Compare complete selected-scene desired inputs independently of valid page/batch relocation.
 * @param {object} first Initial whole-scene observation. @param {object} last Later observation.
 * @param {object[]} firstLayers Initial public ID/index mapping. @param {object[]} lastLayers Later mapping.
 * @param {boolean} remapIds Only true for the predeclared public destroy/recreate case.
 * @returns {object} Logical/geometry/batch comparisons and native source changes;not full-scene GPU texel proof.
 */
function _compareScene(first,last,firstLayers,lastLayers,remapIds){
 const firstIds=new Map(firstLayers.map(layer=>[layer.id,layer.index])),lastIds=new Map(lastLayers.map(layer=>[layer.id,layer.index]));
 const logical=(row,ids)=>row.tiles.map(tile=>({tileKey:tile.tileKey,images:tile.images.map(image=>({layerId:remapIds?ids.get(image.layerId):image.layerId,sourceKey:image.sourceKey,alpha:image.alpha,rectangle:image.rectangle,transform:image.transform,useMercatorT:image.useMercatorT}))}));
 const geometry=row=>row.tiles.map(tile=>({tileKey:tile.tileKey,positions:tile.positions,indices:tile.indices,indexCount:tile.indexCount,mvp:tile.mvp}));
 const batches=row=>row.tiles.map(tile=>({tileKey:tile.tileKey,batches:tile.batches})),nativeChanges=[];
 for(const tile of first.tiles){const other=last.tiles.find(value=>value.tileKey===tile.tileKey);if(other===undefined)continue;for(let index=0;index<Math.min(tile.images.length,other.images.length);index++){const a=tile.images[index],b=other.images[index];if(a.sourceKey===b.sourceKey&&a.sourceTexture!==b.sourceTexture)nativeChanges.push({tileKey:tile.tileKey,index,sourceKey:a.sourceKey,before:a.sourceTexture,after:b.sourceTexture});}}
 return {sameLogicalInputs:isDeepStrictEqual(logical(first,firstIds),logical(last,lastIds)),sameGeometryParentsAndCpuMvp:isDeepStrictEqual(geometry(first),geometry(last)),sameBatchSizes:isDeepStrictEqual(batches(first),batches(last)),nativeSourceChanges:nativeChanges,draws:[first.draws,last.draws],associations:[first.associations,last.associations],layerIdRemapping:remapIds,geometryGpuBytesRead:false,wholeSceneGpuTexelsRead:false};
}

/** @private Preserve original actual-byte analysis while permitting new public IDs only in the explicit recreation case.
 * @param {object} row Actual stage with unmodified archived metadata. @returns {object} Analysis-only semantic ID mapping.
 */
function _semanticStage(row){const ids=new Map(row.layers.map(layer=>[layer.id,layer.index]));return {...row,metadata:{...row.metadata,samples:row.metadata.samples.map(sample=>({...sample,layerId:ids.get(sample.layerId)}))}};}

/** @private Capture the entire real compositor image;the decoder never provides rendering.
 * @param {import('playwright-core').Page} page Actual Viewer page. @param {string} path PNG destination.
 * @returns {Promise<object>} PNG/decoded RGBA facts. @throws Actual screenshot/decode failure.
 */
async function _pixels(page,path){const style=await page.addStyleTag({content:'#testStatus{visibility:hidden!important}'});try{return await captureImageryReplayPixels(page,path);}finally{await style.evaluate(element=>element.remove());}}

/** @private Capture one native selected tile with bounded actual UBO/source/array/fullmip bytes.
 * @param {object} context Established host/Worker/output/budget/pixel/report owners. @param {string} name Frozen phase name.
 * @param {string|undefined} tileKey Original deterministic selected tile,locked after the first stage.
 * @returns {Promise<object>} Complete archived stage,including its cold whole-scene desired-input snapshot.
 * @throws Readback/native/publication/capacity failure;completed chunks and the partial stage remain retained.
 */
async function _captureStage(context,name,tileKey){
 const {page,worker,output,c,report,pixels}=context,row={name,status:'arming',chunks:[]};report.stages.push(row);assert.ok(report.stages.length<=c.maximumStages);
 await page.evaluate(phase=>window.setTestPhase('真实GPU输入：'+phase),name);row.layers=await page.evaluate(()=>window.layerSetup);row.wholeScene=await worker.evaluate(async url=>(await import(url)).inspectWholeScene(),worker.url());
 const before=await _bounded(_pixels(page,resolve(output,name+'Before.png')),c.captureTimeoutMs);row.beforePng=before.png;pixels.set(name+'Before',before.rgba);await writeFile(resolve(output,name+'Before.rgba'),before.rgba);
 row.metadata=await _bounded(worker.evaluate(async({url,key})=>(await import(url)).beginStage(key),{url:worker.url(),key:tileKey}),c.captureTimeoutMs);await _json(resolve(output,name+'Metadata.json'),row.metadata);
 for(let index=0;index<c.maximumChunksPerStage;index++){
  const chunk=await _bounded(worker.evaluate(async url=>(await import(url)).nextChunk(),worker.url()),c.captureTimeoutMs);if(chunk.done){row.metadata=chunk.metadata;row.statistics=chunk.statistics;row.readBytes=chunk.readBytes;row.chunkCount=chunk.chunks;row.status='captured';break;}
  const bytes=Buffer.from(chunk.base64,'base64');assert.equal(bytes.length,chunk.bytes);const file=name+'Chunk'+String(index).padStart(3,'0')+'.bin';await writeFile(resolve(output,file),bytes);
  const records=chunk.records.map(record=>({...record,sha256:_sha(bytes.subarray(record.offset,record.offset+record.bytes))})),saved={file,phase:chunk.phase,chunk:chunk.chunk,bytes:bytes.length,sha256:_sha(bytes),records};row.chunks.push(saved);await _json(resolve(output,file+'.json'),saved);await _json(resolve(output,'progress.json'),report);
 }
 assert.equal(row.status,'captured','Frozen per-stage chunk limit exhausted');assert.ok(row.readBytes<=c.maximumStageBytes);row.scope=await worker.evaluate(async url=>(await import(url)).endStage(),worker.url());assert.equal(row.scope.stable,true);
 const after=await _bounded(_pixels(page,resolve(output,name+'After.png')),c.captureTimeoutMs);row.afterPng=after.png;pixels.set(name+'After',after.rgba);await writeFile(resolve(output,name+'After.rgba'),after.rgba);row.probePixelDifference=compareImageryReplayPixels(before.rgba,after.rgba);
 row.wholeSceneAfter=await worker.evaluate(async url=>(await import(url)).inspectWholeScene(),worker.url());row.sceneStableDuringCapture=_compareScene(row.wholeScene,row.wholeSceneAfter,row.layers,row.layers,false);await _json(resolve(output,name+'Metadata.json'),row.metadata);await _json(resolve(output,name+'Stage.json'),row);
 console.log('Postpatch imagery '+name+': '+row.metadata.tileKey+', '+row.metadata.actualImageryDraws+' draws, '+row.chunkCount+' chunks/'+row.readBytes+' bytes');return row;
}

/** Run the fixed original100→20→1→100 functional acceptance,with at most one predeclared public recreation.
 * @param {string} configPath Frozen source,one-browser,stage/readback/native-cleanup and original2level quality bounds.
 * @returns {Promise<void>} Actual GPU bytes/fullscreen images/three-entry ownership evidence and normal two-Worker retirement.
 * @throws Source/readiness/native/quality/lifecycle failure;preserves failures and never repeats a consumed launch.
 */
export async function main(configPath){
 const c=JSON.parse(await readFile(configPath,'utf8')),scene=JSON.parse(await readFile(c.sceneConfig,'utf8')),project=await readProjectConfig('tools/projectConfig.json');assert.deepEqual(c.visibleOrder,[100,20,1,100]);assert.equal(c.maximumBrowserLaunches,1);assert.equal(c.maximumStages,3);assert.equal(c.maximumStageBytes,64*1024*1024);assert.equal(c.maximumColorDifference,2);let budget;
 try{budget=JSON.parse(await readFile(c.budgetPath,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}assert.equal(budget?.browserLaunchAttempts??0,0,'Postpatch functional launch is terminal;no automatic retry');
 const selfcheck=JSON.parse(await readFile('artifacts/migration/imagerySourceIdentity/selfcheck/budget.json','utf8'));assert.equal(selfcheck.status,'passed');
 const output=resolve(projectRoot,c.outputDirectory,new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));await mkdir(output,{recursive:true});const report={status:'preparing',scope:'postpatch original100layer functional restore,not performance/GC acceptance',output,configPath,phases:[],stages:[],errors:[],workers:[]},pixels=new Map(),closures=[];
 let host,browser,page,worker,monitor,watchdog,failure,launched=false,hooksRestored=false;
 try{
  const baseline=JSON.parse(await readFile(c.productBaseline,'utf8')),product=baseline.files.filter(file=>file.path.startsWith('src/')||file.path.startsWith('packages/cesiumCore/')),testedProduct=[],changes=[];assert.equal(product.length,492);
  for(const source of product){const sha256=_sha(await readFile(source.path));if(sha256!==source.sha256){assert.ok(c.allowedProductChanges.includes(source.path),source.path);changes.push({path:source.path,before:source.sha256,after:sha256});}testedProduct.push({path:source.path,sha256});}assert.deepEqual(changes.map(row=>row.path).sort(),c.allowedProductChanges.toSorted());report.productChanges=changes;report.productInputs=testedProduct.length;
  const ordinary=JSON.parse(await readFile(project.build.metadataPath,'utf8'));assert.equal(ordinary.graphs.length,3);for(const source of [...ordinary.sources,...ordinary.outputs])assert.equal(_sha(await readFile(source.path)),source.sha256,source.path);await copyFile(project.build.metadataPath,resolve(output,'buildMetadata.json'));report.ordinaryOwnership=ordinary.graphs.map(graph=>({entry:graph.entryPoint??graph.entry,main:graph.inputs.filter(path=>path.startsWith('src/main/')).length,render:graph.inputs.filter(path=>path.startsWith('src/render/')).length,resource:graph.inputs.filter(path=>path.startsWith('src/resource/')).length}));
  for(const graph of report.ordinaryOwnership){if(graph.entry==='src/index.ts')assert.deepEqual([graph.render,graph.resource],[0,0]);else if(graph.entry==='src/render/sceneWorker.ts')assert.deepEqual([graph.main,graph.resource],[0,0]);else{assert.equal(graph.entry,'src/resource/resourceWorker.ts');assert.deepEqual([graph.main,graph.render],[0,0]);}}
  const built=await build({absWorkingDir:projectRoot,entryPoints:{'imageryCompositionRestore/sceneWorker':'tests/browser/imagerySourceIdentity/sceneWorker.ts','imageryCompositionRestore/resourceWorker':'src/resource/resourceWorker.ts','performance/motionTask':'tests/browser/performance/motionTask.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true,logLevel:'warning'}),sources=[];
  const paths=new Set([...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),configPath,c.sceneConfig,c.plan,'tools/runImageryCompositionRestore.mjs','tools/runImagerySourceIdentity.mjs','tools/runImageryBatchReplay.mjs','tools/runRandomMotionPerformance.mjs','tools/performance/readPrimaryDisplayMode.mjs','tools/performance/startWholeCardTelemetry.mjs','tests/browser/performance/index.html','package-lock.json']);
  for(const path of paths)sources.push({path,sha256:_sha(await readFile(path))});for(const [path,entry]of Object.entries(built.metafile.outputs)){const destination=resolve(output,'runtimeArchive',relative('.tmp/.build/browserTests',path));await mkdir(dirname(destination),{recursive:true});await copyFile(path,destination);if(entry.entryPoint!==undefined){const inputs=Object.keys(entry.inputs);assert.ok(!inputs.some(input=>input.startsWith('src/main/')),path);if(entry.entryPoint==='src/resource/resourceWorker.ts')assert.ok(!inputs.some(input=>input.startsWith('src/render/')),path);else assert.ok(!inputs.some(input=>input.startsWith('src/resource/')),path);}}
  for(const path of [...paths].filter(path=>!path.startsWith('src/')&&!path.startsWith('packages/')&&!path.startsWith('node_modules/')&&!path.startsWith('.tmp/'))){const destination=resolve(output,'inputSnapshot',path);await mkdir(dirname(destination),{recursive:true});await copyFile(path,destination);}await _json(resolve(output,'testBuildMetadata.json'),{sources,testedProduct,metafile:built.metafile});
  monitor=startWholeCardTelemetry();await monitor.ready;report.entryGpu=monitor.rows.at(-1);if(report.entryGpu.gpuPercent>=c.entryGpuLimit){report.status='waitingForGpu';return;}report.display=await readPrimaryDisplayMode();host=await startServer('127.0.0.1',0);launched=true;await mkdir(dirname(c.budgetPath),{recursive:true});await _json(c.budgetPath,{status:'launching',browserLaunchAttempts:1,output,automaticRepeatAllowed:false});
  browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},c.watchdogMs);page=await browser.newPage({viewport:{width:report.display.physicalWidth,height:report.display.physicalHeight},deviceScaleFactor:1});page.setDefaultTimeout(c.captureTimeoutMs);page.on('pageerror',error=>report.errors.push(error.message));page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});
  page.on('worker',owned=>{const row={url:owned.url(),closed:false};report.workers.push(row);closures.push(new Promise(resolveClosed=>owned.once('close',()=>{row.closed=true;resolveClosed();})));});
  await page.goto(host.url+'/tests/browser/performance/index.html');await page.waitForFunction(()=>window.initialize!==undefined);const began=Date.now();report.status='initializing';await _json(resolve(output,'progress.json'),report);console.log('Postpatch original100 restoration initialization: '+output);
  report.initial=await _bounded(page.evaluate(config=>window.initialize(config),{...scene,testName:c.testName,width:report.display.physicalWidth,height:report.display.physicalHeight,observer:'compositionRestore',performanceWorkerBaseUrl:'/testAssets/imageryCompositionRestore/'}),c.initializationTimeoutMs);worker=page.workers().find(owned=>owned.url().endsWith('/imageryCompositionRestore/sceneWorker.js'));assert.ok(worker);await page.evaluate(()=>viewer.cameraController.configure({enableInputs:false}));
  report.phases.push({visible:100,state:await waitForPerformanceReady(page,c.initializationTimeoutMs,c.readinessSamples,worker,100,false,'disabled')});report.initializationMs=Date.now()-began;report.canvas=await page.evaluate(()=>({width:viewer.canvas.width,height:viewer.canvas.height}));assert.deepEqual(report.canvas,{width:report.display.physicalWidth,height:report.display.physicalHeight});
  const context={page,worker,output,c,report,pixels},initial=await _captureStage(context,'initial',undefined);
  for(const visible of c.visibleOrder.slice(1)){await _bounded(page.evaluate(async count=>{window.setTestPhase('可见'+count+'层：等待正常就绪');for(let index=0;index<window.layers.length;index++)await window.layers[index].configure({show:index<count});},visible),c.phaseTimeoutMs);const state=await waitForPerformanceReady(page,c.phaseTimeoutMs,c.readinessSamples,worker,visible,false,'disabled');report.phases.push({visible,state});await _json(resolve(output,'progress.json'),report);console.log('Original restoration ready: '+visible+' layers, serial '+state.frameSerial);}
  const restored=await _captureStage(context,'restored',initial.metadata.tileKey);report.originalSceneComparison=_compareScene(initial.wholeScene,restored.wholeScene,initial.layers,restored.layers,false);report.analyses=[{name:'originalRestoration',inputs:analyzeImagerySources([initial,restored]),scene:report.originalSceneComparison}];
  report.recreationRequired=report.originalSceneComparison.nativeSourceChanges.length===0&&report.originalSceneComparison.sameBatchSizes;
  if(report.recreationRequired){
   await _bounded(page.evaluate(async()=>{window.setTestPhase('生命周期验收：保留base');for(let index=1;index<layers.length;index++)await layers[index].configure({show:false});}),c.phaseTimeoutMs);report.beforeRecreation=await waitForPerformanceReady(page,c.phaseTimeoutMs,c.readinessSamples,worker,1,false,'disabled');
   report.recreatedLayers=await _bounded(page.evaluate(async config=>{window.setTestPhase('生命周期验收：销毁并重建99层');for(let index=1;index<layers.length;index++)await layers[index].destroy();window.layers=[layers[0]];window.layerSetup=[layerSetup[0]];for(let index=1;index<config.layerCount;index++){const url=config.imagerySources[index%config.imagerySources.length],alpha=config.layerAlpha,layer=await viewer.scene.imageryLayers.add({alpha,source:{type:'url-template',url,tilingScheme:config.tilingScheme,maximumLevel:config.maximumLevel,hasAlphaChannel:true,tileWidth:256,tileHeight:256}});layer.addEventListener('error',event=>errors.push('layer '+layer.id+': '+event.message));layers.push(layer);layerSetup.push({id:layer.id,index,url,alpha});await layer.readyPromise;}return layerSetup;},scene),c.phaseTimeoutMs);
   report.recreatedReady=await waitForPerformanceReady(page,c.phaseTimeoutMs,c.readinessSamples,worker,100,false,'disabled');const recreated=await _captureStage(context,'recreated',initial.metadata.tileKey);report.analyses.push({name:'publicRecreation',inputs:analyzeImagerySources([_semanticStage(initial),_semanticStage(recreated)]),scene:_compareScene(initial.wholeScene,recreated.wholeScene,initial.layers,recreated.layers,true)});
  }
  report.pixelComparisons=[];for(const stage of report.stages.slice(1))report.pixelComparisons.push({name:stage.name,before:compareImageryReplayPixels(pixels.get('initialBefore'),pixels.get(stage.name+'Before')),after:compareImageryReplayPixels(pixels.get('initialAfter'),pixels.get(stage.name+'After'))});
  report.applicationErrors=await page.evaluate(()=>window.errors);for(const source of [...testedProduct,...sources])assert.equal(_sha(await readFile(source.path)),source.sha256,source.path);report.status='captured';
 }catch(error){failure=error;report.status='failed';report.failure=error.stack??String(error);report.failureState=error.state;if(worker!==undefined)try{report.partial=await _bounded(worker.evaluate(async url=>(await import(url)).inspectStage(),worker.url()),c.captureTimeoutMs);}catch(observation){report.observationError=String(observation);}}
 finally{
  if(page!==undefined&&browser?.isConnected())try{if(worker!==undefined&&!hooksRestored){report.diagnostics=await _bounded(worker.evaluate(async url=>(await import(url)).finishDiagnostics(),worker.url()),c.captureTimeoutMs);hooksRestored=true;}await _bounded(page.evaluate(()=>viewer?.destroy()),c.captureTimeoutMs);await _bounded(Promise.all(closures),5000);report.final=await page.evaluate(()=>window.retired);assert.equal(report.workers.length,2);assert.ok(report.workers.every(row=>row.closed));assert.deepEqual(report.final,{textures:0,buffers:0,registry:0,requests:0,errors:[]});report.cleanupPassed=true;}catch(error){report.cleanupPassed=false;report.cleanupError=error.stack??String(error);failure??=error;report.status='failed_cleanup';}
  clearTimeout(watchdog);if(monitor!==undefined){monitor.child.kill();report.telemetryExit=await monitor.done;await _json(resolve(output,'wholeCard.json'),monitor.rows);}await _json(resolve(output,'results.json'),report);if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);
 }
 // Pixel/input assertions deliberately follow observed normal resource/Worker
 // retirement,so a quality failure never replaces the cleanup evidence.
 if(failure===undefined&&launched)try{
  assert.equal(report.cleanupPassed,true);assert.equal(report.diagnostics.queueSubmitUnchanged,true);assert.equal(report.diagnostics.queueCompletionUnchanged,true);assert.deepEqual(report.diagnostics.errors,[]);assert.deepEqual(report.errors,[]);assert.deepEqual(report.applicationErrors,[]);
  for(const stage of report.stages){assert.ok(stage.probePixelDifference.maximum<=c.maximumColorDifference);assert.equal(stage.sceneStableDuringCapture.sameLogicalInputs,true);assert.equal(stage.sceneStableDuringCapture.sameGeometryParentsAndCpuMvp,true);assert.equal(stage.wholeScene.celestialRevision,report.stages[0].wholeScene.celestialRevision);assert.equal(stage.layers.length,100);const ids=new Set(stage.layers.map(layer=>layer.id));assert.ok(stage.metadata.samples.every(sample=>ids.has(sample.layerId)));}
  for(const row of report.analyses){const input=row.inputs;assert.equal(input.sameTile,true);assert.deepEqual(input.sourceChanges,[]);assert.deepEqual(input.arrayChanges,[]);assert.deepEqual(input.sourceArrayDifferences,[]);assert.equal(input.sameActualSemanticSampling,true);assert.equal(input.sameActualSpatialUboBytes,true);assert.ok(input.desiredBindingsMatch.every(Boolean));assert.equal(input.sameGeometryParents,true);assert.equal(input.sameCpuMvp,true);assert.equal(row.scene.sameLogicalInputs,true);assert.equal(row.scene.sameGeometryParentsAndCpuMvp,true);if(row.name==='publicRecreation')assert.ok(row.scene.nativeSourceChanges.length>0,'Public recreation did not exercise changed native source ownership');}
  for(const row of report.pixelComparisons){assert.ok(row.before.maximum<=c.maximumColorDifference,row.name+' preprobe output differs');assert.ok(row.after.maximum<=c.maximumColorDifference,row.name+' postprobe output differs');}report.status='passed_original_restore_functional';
 }catch(error){failure=error;report.status='failed_quality';report.failure=error.stack??String(error);}
 await _json(resolve(output,'results.json'),report);if(launched)await _json(c.budgetPath,{status:'terminal_'+report.status,browserLaunchAttempts:1,output,automaticRepeatAllowed:false});console.log('Postpatch imagery restoration '+report.status+': '+output);if(failure!==undefined)throw failure;
}
try{await main(process.argv[2]??'tools/imageryCompositionRestoreConfig.json');}catch(error){console.error(error);process.exitCode=1;}
