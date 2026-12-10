import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {projectRoot,readProjectConfig,closeServer} from './projectTools.mjs';
import {startOptimizedCesiumServer} from './performance/startOptimizedCesiumServer.mjs';
import {NativePerformanceObserver} from './performance/NativePerformanceObserver.mjs';
import {readPrimaryDisplayMode} from './performance/readPrimaryDisplayMode.mjs';
import {startWholeCardTelemetry} from './performance/startWholeCardTelemetry.mjs';
import {convertOptimizedCesiumRecords} from './performance/convertOptimizedCesiumRecords.mjs';
import {summarizePerformance} from './performance/summarizePerformance.mjs';
import {analyzeNativeCesiumTrace} from './performance/analyzeNativeCesiumTrace.mjs';
import {analyzePerformanceTrace} from './performance/analyzePerformanceTrace.mjs';
import {waitForPerformanceReady,readBrowserCpu,summarizeBrowserCpu} from './runRandomMotionPerformance.mjs';
import {createRandomMotionPlan} from '../tests/browser/performance/createRandomMotionPlan.mjs';

const reference='artifacts/migration/optimizedCesiumComparison/reference',probe='/tests/browser/optimizedCesium/probe.mjs';

/** @private Hash actual bytes for retained runtime/source identities. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}

/** Verify the exact admitted product before and after this independent fixture.
 * @private
 * @param {string} baseline Current source manifest with files:[{path,sha256}].
 * @returns {Promise<number>} Actual verified src/core input count.
 * @throws {Error} Source or archived optimized-product mismatch.
 */
async function _verify(baseline){const frozen=JSON.parse(await readFile(baseline,'utf8')),rows=frozen.files.filter(row=>row.path.startsWith('src/')||row.path.startsWith('packages/cesiumCore/'));for(const row of rows)assert.equal(_sha(await readFile(row.path)),row.sha256,row.path);const old=JSON.parse(await readFile(reference+'/provenance.json','utf8'));for(const row of old.outputs)assert.equal(_sha(await readFile(row.snapshot)),row.sha256,row.snapshot);return rows.length;}

/** Capture actual canvas pixels with the label omitted only from this numerical PNG.
 * @private
 * @param {import('playwright-core').Page} page Actual engine page.
 * @param {string} path Unique screenshot path.
 * @returns {Promise<{sha256:string,center:number[]}>} Real canvas PNG identity and center RGBA bytes.
 * @throws {Error} Actual screenshot or decoding failure.
 */
async function _capture(page,path){const bytes=await page.locator('canvas').first().screenshot({path,style:'#testStatus { visibility:hidden!important; }'}),center=await page.evaluate(async base64=>{const image=new Image();image.src='data:image/png;base64,'+base64;await image.decode();const canvas=new OffscreenCanvas(image.width,image.height),context=canvas.getContext('2d');context.drawImage(image,0,0);return Array.from(context.getImageData(image.width/2,image.height/2,1,1).data);},bytes.toString('base64'));return {sha256:_sha(bytes),center};}

/** Wait only during a functional alpha transition,using actual applied state and distinct new submissions.
 * @private
 * @param {import('playwright-core').Page} page Actual engine page.
 * @param {import('playwright-core').Worker} worker Its real Scene Worker.
 * @param {string} engine Fixed fixture engine.
 * @param {number[]} expected Applied per-layer alpha values,including the original opaque first layer.
 * @param {number} timeoutMs Finite preparation deadline.
 * @returns {Promise<object>} Actual settled state after three distinct frames.
 * @throws {Error} Real state/error mismatch or nonconvergence.
 */
async function _alphaReady(page,worker,engine,expected,timeoutMs){const deadline=Date.now()+timeoutMs;let previous=-1,stable=0,last;while(Date.now()<deadline){if(engine==='optimized'){last=await worker.evaluate(async url=>(await import(url)).inspect(),probe);const current=last.original.serial;if(current!==previous){stable=last.alpha.every((value,index)=>value===expected[index])&&last.contractSettled?stable+1:0;previous=current;}}else{last=await page.evaluate(async()=>({scene:await viewer.inspect(),layers:layers.map(layer=>layer.getSnapshot())}));const preparation=await worker.evaluate(async url=>(await import(url)).inspectPreparation(),worker.url()),current=last.scene.frameSerial;if(current!==previous){stable=last.layers.every((layer,index)=>layer.alpha===expected[index])&&preparation.pending===0&&preparation.fillingTiles===0?stable+1:0;previous=current;}}if(stable===3)return last;await delay(50);}throw Object.assign(new Error('Actual alpha transition did not settle'),{state:last});}

/** Observe one real future window;heap/CPU reads and raw exports are outside its markers.
 * @private
 * @param {import('playwright-core').Page} page Actual page,used only to label phase boundaries.
 * @param {import('playwright-core').Worker} worker Actual original/current Scene Worker.
 * @param {import('playwright-core').CDPSession} session Browser root session.
 * @param {NativePerformanceObserver} observer Boundary-only native observer.
 * @param {{rows:object[]}} monitor Host telemetry owner.
 * @param {string} engine Fixed fixture engine.
 * @param {string} phase stationary or moving.
 * @param {object} config Frozen camera/seed/window values.
 * @param {string} output Unique case directory.
 * @param {number} observerNumericBytes Explicit old-observer numeric storage.
 * @returns {Promise<object>} Actual stopped summary,raw source references and boundary memory/CPU/GPU.
 * @throws {Error} Actual measurement/record completeness failure.
 */
async function _window(page,worker,session,observer,monitor,engine,phase,config,output,observerNumericBytes){
  console.log(JSON.stringify({engine,phase,durationMs:phase==='stationary'?config.stationaryMs:config.movingMs}));
  const label=(phase==='stationary'?'完全就绪静止':'原种子随机移动')+' · '+(phase==='stationary'?config.stationaryMs:config.movingMs)/1000+'秒';
  if(engine==='optimized')await page.evaluate(label=>optimizedCesium.phase(label),label);else await page.evaluate(label=>setTestPhase(label),label);
  const memoryBefore=await observer.memory(),cpuBefore=await readBrowserCpu(session),startedAt=Date.now(),durationMs=phase==='stationary'?config.stationaryMs:config.movingMs;
  if(engine==='optimized')await worker.evaluate(async({url,phase,durationMs})=>{const module=await import(url);if(phase==='stationary')await module.stationary(durationMs);else await module.moving(durationMs);},{url:probe,phase,durationMs});
  else if(phase==='stationary')await worker.evaluate(async({url,durationMs})=>(await import(url)).measurePerformance(durationMs,'stationary'),{url:worker.url(),durationMs});
  else{const plan=createRandomMotionPlan({durationMs:600000,seed:config.randomSeed,longitude:config.longitude,latitude:config.latitude,altitude:config.altitude});await worker.evaluate(async({url,plan,durationMs})=>(await import(url)).measureRandomMotion({...plan,durationMs}),{url:worker.url(),plan,durationMs});}
  const stoppedAt=Date.now(),cpuAfter=await readBrowserCpu(session),memoryAfter=await observer.memory();let data;
  if(engine==='optimized'){const original=await worker.evaluate(async url=>(await import(url)).exportStopped(),probe);await writeFile(output+'/'+phase+'-original.json',JSON.stringify(original)+'\n',{flag:'wx'});data=convertOptimizedCesiumRecords(original,observerNumericBytes);}else data=await worker.evaluate(async url=>(await import(url)).exportPerformance(),worker.url());
  await writeFile(output+'/'+phase+'-samples.json',JSON.stringify(data)+'\n',{flag:'wx'});return {startedAt,stoppedAt,...summarizePerformance(data),memoryBefore,memoryAfter,cpu:summarizeBrowserCpu(cpuBefore,cpuAfter),wholeCardGpu:monitor.rows.filter(row=>row.at>=startedAt&&row.at<=stoppedAt),observerNumericBytes:data.observerNumericBytes};
}

/** Execute one actual old/current engine case;no legacy source is rebuilt or installed.
 * Modification: Codex,2026-11-01;preserve original topology and add separately frozen ten-source100-layer matching,heterogeneous alpha restoration and boundary-only progress.
 * @private
 * @param {string} engine optimized or mapzeta,admitted by main.
 * @param {object} c Explicit functional/performance camera,extent and bounded windows.
 * @param {string} output Unique case directory.
 * @param {object} host Isolated server with archived files.
 * @param {object} project Actual existing browser/build configuration.
 * @returns {Promise<object>} Preserved pass/failure,actual source/clock/pixels/teardown and measurements.
 * @throws {Error} Evidence write failure after cleanup;case failures remain structured failed results.
 */
async function _case(engine,c,output,host,project){
  const hundred=c.scenario==='original-hundred',alphas=Array.from({length:c.layerCount},(_,index)=>index===0?(c.firstLayerAlpha??c.layerAlpha):c.layerAlpha);
  const imageryPrefixes=hundred?c.imagerySources.map(url=>url.slice(0,url.indexOf('{'))):[host.url+'/sharedImagery/'];
  console.log(JSON.stringify({engine,phase:'initialize',layers:c.layerCount,scenario:c.scenario??'local20'}));
  await mkdir(output,{recursive:true});const r={engine,status:'running',display:c.display??{physicalWidth:c.width,physicalHeight:c.height,scope:'Explicit small functional fixture;not performance'},scope:c.mode==='functional'?'Small actual matched-scene functional gate;not host performance':'Declared old optimized formal Worker performance window',errors:[],requestFailures:[],startedWorkers:[],closedWorkers:[]};const workerClosures=[];let browser,page,worker,observer,monitor,watchdog;
  try{
    browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:true,args:['--enable-unsafe-webgpu','--enable-automation','--remote-debugging-port=0']});r.browser=browser.version();watchdog=setTimeout(()=>{r.watchdogExpired=true;void browser.close();},c.timeoutMs*3+c.stationaryMs+c.movingMs+30000);const session=await browser.newBrowserCDPSession();page=await browser.newPage({viewport:{width:c.width,height:c.height},deviceScaleFactor:1});page.setDefaultTimeout(c.timeoutMs);page.on('pageerror',error=>r.errors.push(String(error)));page.on('console',message=>{if(message.type()==='error')r.errors.push(message.text());});page.on('requestfailed',request=>r.requestFailures.push({url:request.url(),error:request.failure()?.errorText}));page.on('worker',value=>{r.startedWorkers.push(value.url());workerClosures.push(new Promise(done=>value.once('close',()=>{r.closedWorkers.push(value.url());(r.workerCloseEvents??=[]).push({url:value.url(),at:Date.now()});done();})));});const target=(await(await page.context().newCDPSession(page)).send('Target.getTargetInfo')).targetInfo;observer=await NativePerformanceObserver.start(session,false,true);monitor=startWholeCardTelemetry();await monitor.ready;const began=Date.now();
    const fixture={...c,testName:c.testName+' · '+(engine==='optimized'?'Cesium 1.142 优化正式Worker':'MapZeta 0.1.0'),layers:c.layerCount,durationMs:600000,diagnostic:false,imageryUrl:hundred?c.imagerySources[0]:'/sharedImagery/{z}/{x}/{reverseY}.jpg',workerUrl:'/Build/CesiumUnminified/Workers/sceneWorker.js',resourceWorkerUrl:'/Build/CesiumUnminified/Workers/sceneWorkerResourceStreaming.js',useDefaultRenderLoop:false,clockMode:'frozen',time:'2026-10-21T00:00:00Z',movementLongitude:70,movementLatitude:10,movementDescent:7000000};
    if(engine==='optimized'){
      await page.goto(host.url+'/tests/browser/optimizedCesium/index.html');await page.waitForFunction(()=>globalThis.optimizedCesium!==undefined);r.initial=await page.evaluate(c=>optimizedCesium.initialize(c),fixture);worker=page.workers().find(value=>value.url().endsWith('/Workers/sceneWorker.js'));r.device=await worker.evaluate(async({url,config})=>(await import(url)).configure(config),{url:probe,config:fixture});await page.evaluate(()=>{viewer.useDefaultRenderLoop=true;});r.ready=await worker.evaluate(async({url,timeoutMs})=>(await import(url)).ready({timeoutMs,mode:'compatibility'}),{url:probe,timeoutMs:c.timeoutMs});r.settings=await worker.evaluate(async url=>(await import(url)).inspect(),probe);r.presentation=(await page.evaluate(()=>optimizedCesium.inspect())).presentation;assert.equal(r.ready.layers,c.layerCount);assert.equal(r.ready.quality,'standard');if(hundred){assert.equal(r.ready.publication.complete,true);assert.ok(r.ready.publication.tiles.every(tile=>tile.coveredLayers===c.layerCount&&tile.required===tile.published&&tile.missing===0&&tile.pending===0));}else assert.ok(r.ready.published.every(count=>count===c.layerCount));assert.equal(r.settings.shown,c.layerCount);assert.equal(r.settings.globe.enableLighting,!hundred);assert.equal(r.settings.antiAliasing.mode,'off');if(hundred){assert.equal(r.settings.atmosphere.enabled,false);assert.equal(r.settings.sunVisible,false);assert.equal(r.settings.moonVisible,false);assert.equal(r.settings.sunBloom,false);assert.deepEqual(r.settings.alpha,alphas);assert.deepEqual(r.settings.sources.map(source=>source.url),Array.from({length:c.layerCount},(_,index)=>c.imagerySources[index%c.imagerySources.length]));assert.ok(r.settings.sources.every(source=>source.maximumLevel===8&&source.levelZeroX===1&&source.levelZeroY===1&&Math.abs(source.north-1.4844222297453324)<1e-12));}
    }else{
      await page.goto(host.url+'/tests/browser/performance/index.html');await page.waitForFunction(()=>window.initialize!==undefined);r.initial=await page.evaluate(c=>window.initialize(c),{...c,testName:fixture.testName,imageryUrl:fixture.imageryUrl,imagerySources:hundred?c.imagerySources:[fixture.imageryUrl],layerCopies:hundred?c.layerCopies:c.layerCount,tilingScheme:hundred?'web-mercator':'geographic',maximumLevel:hundred?c.maximumLevel:2,clearColor:[0,0,0,1],antiAliasing:'off',pipeline:'cesium'});worker=page.workers().find(value=>value.url().endsWith('/performance/sceneWorker.js'));r.ready=await waitForPerformanceReady(page,c.timeoutMs,3,worker,c.layerCount,!hundred,hundred?'disabled':'ready');r.settings=r.ready;r.presentation=r.initial.presentation;await page.evaluate(()=>viewer.cameraController.configure({enableInputs:false}));await worker.evaluate(async url=>(await import(url)).finishStartupObservation(),worker.url());const startup=await worker.evaluate(async url=>(await import(url)).exportPerformance(),worker.url());r.device={adapter:startup.adapter};await writeFile(output+'/initialization-samples.json',JSON.stringify(startup)+'\n',{flag:'wx'});
    }
    r.initializationMs=Date.now()-began;assert.equal(r.presentation.width,c.width);assert.equal(r.presentation.height,c.height);assert.equal(/swiftshader|software|warp/i.test(JSON.stringify(r.device.adapter)),false);const resource=page.workers().find(value=>value.url().endsWith(engine==='optimized'?'/Workers/sceneWorkerResourceStreaming.js':'/performance/resourceWorker.js'));assert.ok(resource,'Actual resource Worker must be present');r.workerUrls=page.workers().map(value=>value.url());
    // The original run uses native terrain/transfer TaskProcessors in addition to Scene and Resource.
    // Keep that real baseline topology;MapZeta retains exactly its two execution owners.
    const admitted=engine==='optimized'?['sceneWorker.js','sceneWorkerResourceStreaming.js','createVerticesFromHeightmap.js','transferTypedArrayTest.js','incrementallyBuildTerrainPicker.js']:['sceneWorker.js','resourceWorker.js'];
    assert.ok(r.startedWorkers.every(url=>admitted.includes(url.split('/').at(-1))));if(engine==='mapzeta')assert.equal(r.workerUrls.length,2);
    await observer.attachTargets(worker.url(),resource.url(),target.targetId);r.initialImage=await _capture(page,output+'/initial.png');await page.screenshot({path:output+'/initial-page.png'});
    if(c.mode==='functional'){
      // Cold control calls respect the public64-pending bound;this setup is outside both measured windows.
      if(engine==='optimized')await page.evaluate(()=>optimizedCesium.setAlpha(0));else await page.evaluate(async()=>{for(const layer of layers)await layer.configure({alpha:0});});await _alphaReady(page,worker,engine,new Array(c.layerCount).fill(0),c.timeoutMs);r.zeroImage=await _capture(page,output+'/zero-alpha.png');assert.notEqual(r.zeroImage.sha256,r.initialImage.sha256,'Real imagery alpha change must change actual pixels');
      if(engine==='optimized')await page.evaluate(()=>optimizedCesium.restoreAlpha());else await page.evaluate(async values=>{for(let index=0;index<layers.length;index++)await layers[index].configure({alpha:values[index]});},alphas);await _alphaReady(page,worker,engine,alphas,c.timeoutMs);if(engine==='optimized')await worker.evaluate(async({url,timeoutMs})=>(await import(url)).ready({timeoutMs,mode:'compatibility'}),{url:probe,timeoutMs:c.timeoutMs});else await waitForPerformanceReady(page,c.timeoutMs,3,worker,c.layerCount,!hundred,hundred?'disabled':'ready');r.restoredImage=await _capture(page,output+'/restored-alpha.png');assert.equal(r.restoredImage.sha256,r.initialImage.sha256,'Fixed-time alpha restoration must reproduce actual scene pixels');
    }
    r.stationary=await _window(page,worker,session,observer,monitor,engine,'stationary',c,output,r.device.observerNumericBytes);r.moving=await _window(page,worker,session,observer,monitor,engine,'moving',c,output,r.device.observerNumericBytes);assert.ok(r.stationary.frames>0&&r.moving.frames>0);assert.equal(r.stationary.overflow,false);assert.equal(r.moving.overflow,false);
    if(engine==='optimized'){r.recovered=await worker.evaluate(async({url,timeoutMs})=>(await import(url)).ready({timeoutMs,mode:'compatibility'}),{url:probe,timeoutMs:c.timeoutMs});r.after=await worker.evaluate(async url=>(await import(url)).inspect(),probe);assert.notDeepEqual(r.after.camera.position,r.settings.camera.position);if(c.mode==='functional'){await page.evaluate(c=>optimizedCesium.setCamera(c.longitude,c.latitude,c.altitude),c);await worker.evaluate(async({url,timeoutMs})=>(await import(url)).ready({timeoutMs,mode:'compatibility'}),{url:probe,timeoutMs:c.timeoutMs});}r.recoveredImage=await _capture(page,output+'/recovered.png');await page.evaluate(()=>optimizedCesium.destroy());await page.waitForFunction(()=>optimizedFinal!==undefined);r.final=await page.evaluate(()=>optimizedFinal);assert.equal(r.final.registry,0);assert.equal(r.final.backendReady,false);assert.equal(r.final.shaderSystemDestroyed,true);assert.equal(r.final.runtimeState,'destroyed');assert.equal(await page.locator('canvas').count(),0);}
    else{r.recovered=await waitForPerformanceReady(page,c.timeoutMs,3,worker,c.layerCount,!hundred,hundred?'disabled':'ready');assert.notDeepEqual(r.recovered.camera.position,r.settings.camera.position);if(c.mode==='functional'){await page.evaluate(c=>viewer.camera.setView({destination:m.Cartesian3.fromDegrees(c.longitude,c.latitude,c.altitude),orientation:{heading:0,pitch:-Math.PI/2,roll:0}}),c);await waitForPerformanceReady(page,c.timeoutMs,3,worker,c.layerCount,!hundred,hundred?'disabled':'ready');}r.recoveredImage=await _capture(page,output+'/recovered.png');await page.evaluate(()=>viewer.destroy());r.final=await page.evaluate(()=>retired);assert.deepEqual(r.final,{textures:0,buffers:0,registry:0,requests:0,errors:[]});}
    if(c.mode==='functional')assert.equal(r.recoveredImage.sha256,r.initialImage.sha256,'Real camera restoration must reproduce the initial pixels');let closeDeadline;try{await Promise.race([Promise.all(workerClosures),new Promise((_,reject)=>{closeDeadline=setTimeout(()=>reject(new Error('Actual Worker close events did not all arrive within5000ms')),5000);})]);}finally{clearTimeout(closeDeadline);}r.workersClosedAt=Date.now();assert.deepEqual([...r.closedWorkers].sort(),[...r.startedWorkers].sort(),'Every actual primary/helper Worker must close');assert.deepEqual(r.errors,[]);assert.ok(r.requestFailures.every(value=>value.error==='net::ERR_ABORTED'&&imageryPrefixes.some(prefix=>value.url.startsWith(prefix))));r.status='completed';
  }catch(error){r.status='failed';r.failure=error.stack??String(error);r.lastState=error.state;process.exitCode=1;
    // Boundary-only failure evidence distinguishes a fixture/camera error from product nonconvergence.
    if(engine==='optimized'&&worker!==undefined){try{r.failureWorkerState=await worker.evaluate(async url=>(await import(url)).inspect(),probe);}catch(observation){r.failureWorkerInspectionError=String(observation);}}
    if(page!==undefined){try{if(engine==='optimized')r.failurePageState=await page.evaluate(()=>optimizedCesium.inspect());await page.screenshot({path:output+'/failure-page.png'});}catch(observation){r.failureScreenshotError=String(observation);}}
  }
  finally{
    if(observer!==undefined){const exportDeadline=setTimeout(()=>{r.traceExportTimedOut=true;observer.close();},30000);try{r.trace=await observer.finish(output+'/native-trace.json');assert.equal(r.trace.dataLossOccurred,false);}catch(error){r.status='failed';r.traceError=String(error);process.exitCode=1;}finally{clearTimeout(exportDeadline);observer.close();}}
    r.closedWorkersBeforeBrowserClose=[...r.closedWorkers];if(watchdog!==undefined)clearTimeout(watchdog);if(monitor!==undefined){monitor.child.kill();r.telemetry={rows:monitor.rows,exit:await monitor.done};}if(browser!==undefined)await browser.close();
    if(r.status==='completed'){try{r.analysis=engine==='optimized'?await analyzeNativeCesiumTrace(output,r.trace,['stationary','moving'],{marker:'optimizedCesium.scene.identity',kind:'Adopted optimized Cesium WebGPU Scene Worker;not main WebGL'}):await analyzePerformanceTrace(output,r,['stationary','moving']);}catch(error){r.status='failed';r.analysisError=String(error);process.exitCode=1;}}
    r.finishedAt=new Date().toISOString();await writeFile(output+'/results.json',JSON.stringify(r,null,2)+'\n',{flag:'wx'});console.log(JSON.stringify({engine,status:r.status,output,initializationMs:r.initializationMs,failure:r.failure?.slice(0,700),analysisError:r.analysisError}));
  }
  return r;
}

/** Validate the actual optimized formal Worker and matched current scene before any paired performance run.
 * @param {string} configPath Mode/engines,source baseline,small functional or physical performance extent,and bounded windows.
 * @returns {Promise<void>} Source-bound actual Worker evidence;never changes product or legacy installed bytes.
 * @throws {Error} Invalid mode,source drift,build/setup failure or a real engine gate failure after evidence retention.
 */
export async function main(configPath){
  const c=JSON.parse(await readFile(configPath,'utf8')),project=await readProjectConfig('tools/projectConfig.json'),output=resolve(projectRoot,c.outputDirectory,new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));await mkdir(output+'/sourceStore',{recursive:true});assert.ok(c.mode==='functional'||c.mode==='performance');assert.ok(c.engines.length>=1&&c.engines.length<=2&&new Set(c.engines).size===c.engines.length);assert.ok(c.engines.every(value=>value==='optimized'||value==='mapzeta'));assert.ok(c.stationaryMs>0&&c.stationaryMs<=60000);assert.ok(c.movingMs>=8000&&c.movingMs<=600000);const hundred=c.scenario==='original-hundred';assert.ok(hundred||c.scenario===undefined);assert.equal(c.layerCount,hundred?100:20);if(hundred){const original=JSON.parse(await readFile('tools/imageryScaleHundredLayerPerformanceConfig.json','utf8'));assert.deepEqual(c.imagerySources,original.imagerySources);assert.deepEqual({copies:c.layerCopies,first:c.firstLayerAlpha,alpha:c.layerAlpha,level:c.maximumLevel,lighting:c.enableLighting,environment:c.environment,hdr:c.hdrConfiguration,aa:c.antiAliasing,longitude:c.longitude,latitude:c.latitude,altitude:c.altitude,seed:c.randomSeed},{copies:10,first:1,alpha:.08,level:8,lighting:false,environment:original.environment,hdr:original.hdrConfiguration,aa:'off',longitude:105,latitude:30,altitude:18000000,seed:20261024});assert.equal(c.tilingScheme,'web-mercator');}if(c.mode==='performance'){if(hundred&&c.resumeAfter!==undefined){assert.deepEqual(c.engines,['mapzeta']);const previous=JSON.parse(await readFile(c.resumeAfter,'utf8'));assert.equal(previous.status,'failed');assert.equal(previous.configuration.mode,'performance');assert.equal(previous.cases.length,1);assert.equal(previous.cases[0].engine,'optimized');assert.equal(previous.cases[0].status,'failed');}else assert.deepEqual(c.engines,hundred?['optimized','mapzeta']:['optimized']);assert.equal(c.stationaryMs,60000);assert.equal(c.movingMs,600000);c.display=await readPrimaryDisplayMode();c.width=c.display.physicalWidth;c.height=c.display.physicalHeight;}
  const report={status:'running',pid:process.pid,sourceInputsVerified:await _verify(c.productBaseline),configuration:c,cases:[]};let host;
  try{
    if(c.mode==='performance'&&!hundred){const preflight=startWholeCardTelemetry();try{await preflight.ready;report.entryGpuPercent=preflight.rows[0].gpuPercent;assert.ok(report.entryGpuPercent<60,'Whole-card GPU busy before entry');}finally{preflight.child.kill();report.entryGpuExit=await preflight.done;}}
    const built=await build({absWorkingDir:projectRoot,entryPoints:{'performance/sceneWorker':'tests/browser/performance/randomSceneWorker.ts','performance/resourceWorker':'src/resource/resourceWorker.ts','performance/motionTask':'tests/browser/performance/motionTask.ts'},define:{__MAPZETA_RETIRE_PRESENTATION_TEXTURE__:'false',__MAPZETA_REPEAT_PRESENTATION_BORROW__:'false'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true}),sources=[];
    const helpers=JSON.parse(await readFile(reference+'/taskWorkerManifest.json','utf8'));
    for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),...helpers.rows.map(row=>row.path),...(c.resumeAfter===undefined?[]:[c.resumeAfter]),configPath,'tools/runOptimizedCesiumComparison.mjs','tools/performance/startOptimizedCesiumServer.mjs','tools/performance/convertOptimizedCesiumRecords.mjs','tools/performance/analyzeNativeCesiumTrace.mjs','tools/performance/analyzePerformanceTrace.mjs','tools/performance/NativePerformanceObserver.mjs','tools/performance/DevtoolsConnection.mjs','tools/performance/performanceStatistics.mjs','tools/runRandomMotionPerformance.mjs','tests/browser/optimizedCesium/index.html','tests/browser/optimizedCesium/page.mjs','tests/browser/optimizedCesium/createHundredLayerViewer.mjs','tests/browser/optimizedCesium/readPublishedImageryCoverage.mjs','tests/tools/readPublishedImageryCoverage.test.mjs','tests/browser/optimizedCesium/probe.mjs','tests/browser/performance/index.html',reference+'/provenance.json',reference+'/fixtureManifest.json',reference+'/staticManifest.json',reference+'/taskWorkerManifest.json']){const bytes=await readFile(path),sha256=_sha(bytes),snapshot=output+'/sourceStore/'+sha256;await writeFile(snapshot,bytes);sources.push({path,sha256,snapshot});}await writeFile(output+'/sourceManifest.json',JSON.stringify({sources},null,2)+'\n',{flag:'wx'});host=await startOptimizedCesiumServer(output);
    for(const engine of c.engines){if(hundred){const preflight=startWholeCardTelemetry();try{await preflight.ready;const entry={engine,at:Date.now(),gpuPercent:preflight.rows[0].gpuPercent};(report.entryGpuByEngine??=[]).push(entry);assert.ok(entry.gpuPercent<60,'Whole-card GPU busy before '+engine+' entry');}finally{preflight.child.kill();await preflight.done;}}report.active={engine,startedAt:new Date().toISOString()};await writeFile(output+'/progress.json',JSON.stringify(report,null,2)+'\n');const result=await _case(engine,c,output+'/'+engine,host,project);report.active=undefined;report.cases.push({engine,status:result.status,path:output+'/'+engine+'/results.json'});await writeFile(output+'/progress.json',JSON.stringify(report,null,2)+'\n');assert.equal(result.status,'completed',result.failure??result.analysisError);}
    report.sourceInputsVerifiedAfter=await _verify(c.productBaseline);for(const row of sources)assert.equal(_sha(await readFile(row.path)),row.sha256,row.path);report.status='completed';
  }catch(error){report.status='failed';report.failure=error.stack??String(error);process.exitCode=1;}
  finally{if(host!==undefined){await writeFile(output+'/servedInputs.json',JSON.stringify([...host.records],null,2)+'\n',{flag:'wx'});await closeServer(host.server);}await writeFile(output+'/results.json',JSON.stringify(report,null,2)+'\n',{flag:'wx'});console.log(JSON.stringify({output,status:report.status,cases:report.cases}));}
}

try{await main(process.argv[2]);}catch(error){console.error(error);process.exitCode=1;}
