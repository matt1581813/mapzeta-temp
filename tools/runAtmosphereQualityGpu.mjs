import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {readProjectConfig,startServer,closeServer} from './projectTools.mjs';
import {readPrimaryDisplayMode} from './performance/readPrimaryDisplayMode.mjs';
import {startWholeCardTelemetry} from './performance/startWholeCardTelemetry.mjs';

/** @private Save bounded evidence. @param {string} path Destination. @param {unknown} value Serializable record. @returns {Promise<void>} Writes JSON. */
async function _save(path,value){await writeFile(path,JSON.stringify(value,null,2)+'\n');}

/** Wait at a phase boundary for actual resources, not only a requested configuration.
 * @param {import('playwright-core').Page} page Actual Viewer page.
 * @param {string} quality Requested and adopted quality.
 * @param {number} timeoutMs Fixed host deadline.
 * @returns {Promise<object>} Ready snapshot with the original20layers and all rendering owners.
 * @throws Native errors or readiness timeout with the last state attached.
 * @private
 */
async function _ready(page,quality,timeoutMs){const until=Date.now()+timeoutMs;let state;while(Date.now()<until){assert.deepEqual(await page.evaluate(()=>errors),[]);state=await page.evaluate(()=>viewer.inspect());if(state.globe.tilesLoaded&&state.imagery.tilesLoaded&&state.imagery.visibleLayers===20&&state.imagery.pendingImages===0&&state.environment.status==='ready'&&state.environment.requested.atmosphere.quality===quality&&state.hdr.status==='ready'&&state.antiAliasing.status==='ready')return state;await delay(100);}throw new Error('Quality not ready: '+JSON.stringify(state));}

/** Measure host-only telemetry with two Scene boundary snapshots, leaving all frame execution untouched.
 * @param {import('playwright-core').Page} page Actual Viewer page.
 * @param {ReturnType<typeof startWholeCardTelemetry>} monitor Owned1Hz whole-card sampler.
 * @param {number} durationMs Fixed window length.
 * @returns {Promise<object>} Actual frame boundaries, raw GPU samples and aggregate values.
 * @throws Missing telemetry or actual Scene error.
 * @private
 */
async function _measure(page,monitor,durationMs){const before=await page.evaluate(()=>viewer.inspect()),start=Date.now();await delay(durationMs);const finish=Date.now(),after=await page.evaluate(()=>viewer.inspect()),samples=monitor.rows.filter(row=>row.at>=start+1000&&row.at<=finish);assert.ok(samples.length>=3,'Whole-card telemetry is missing');assert.deepEqual(await page.evaluate(()=>errors),[]);return {durationMs,start,finish,before,after,fps:(after.frameSerial-before.frameSerial)*1000/(after.timestamp-before.timestamp),gpuMeanPercent:samples.reduce((sum,row)=>sum+row.gpuPercent,0)/samples.length,gpuMaxPercent:Math.max(...samples.map(row=>row.gpuPercent)),wholeCardMemoryMaxMiB:Math.max(...samples.map(row=>row.usedMiB)),samples};}

/** Compare the three qualities once using the current formal Worker and a bounded camera task.
 * @param {string} configPath Frozen scene/order/duration and artifact root.
 * @returns {Promise<void>} Source-bound raw utilization and screenshots; never changes product code.
 * @throws Spent budget, source mismatch, busy entry GPU or actual rendering failure; failures remain recorded.
 */
async function main(configPath){
 const c=JSON.parse(await readFile(configPath,'utf8')),project=await readProjectConfig('tools/projectConfig.json'),budgetPath=c.outputDirectory+'/budget.json',budget=JSON.parse(await readFile(budgetPath,'utf8'));assert.equal(budget.browserLaunchesUsed,0,'Budget is terminal');
 const output=resolve(c.outputDirectory,'runs',new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));await mkdir(output+'/sourceStore',{recursive:true});
 const report={status:'preparing',output,pid:process.pid,config:c,display:await readPrimaryDisplayMode(),errors:[],states:[],workers:[]};let monitor,host,browser,page,watchdog,spent=false;
 try{
  const built=await build({entryPoints:{'atmosphereQualityGpu/motionTask':'tests/browser/atmosphereQualityGpu/motionTask.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',metafile:true});
  const metadata=JSON.parse(await readFile(project.build.metadataPath,'utf8')),files=[];
  for(const item of [...metadata.sources,...metadata.outputs]){const bytes=await readFile(item.path),sha256=createHash('sha256').update(bytes).digest('hex');assert.equal(sha256,item.sha256,item.path);files.push({path:item.path,sha256});await writeFile(output+'/sourceStore/'+sha256,bytes);}
  for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),configPath,'tools/runAtmosphereQualityGpu.mjs','tests/browser/performance/index.html','tools/performance/readPrimaryDisplayMode.mjs','tools/performance/startWholeCardTelemetry.mjs',c.outputDirectory+'/plan.md']){const bytes=await readFile(path),sha256=createHash('sha256').update(bytes).digest('hex');files.push({path,sha256});await writeFile(output+'/sourceStore/'+sha256,bytes);}
  await _save(output+'/sourceManifest.json',{files,buildMetadata:metadata,testMetafile:built.metafile});
  monitor=startWholeCardTelemetry();await monitor.ready;report.entryGpu=monitor.rows.at(-1);if(report.entryGpu.gpuPercent>=60){report.status='waitingForGpu';return;}
  budget.browserLaunchesUsed=1;budget.status='running';budget.pid=process.pid;budget.output=output;await _save(budgetPath,budget);spent=true;
  host=await startServer('127.0.0.1',0);browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:false,args:['--enable-unsafe-webgpu']});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},c.watchdogMs);
  page=await browser.newPage({viewport:null});page.on('pageerror',e=>report.errors.push(e.message));page.on('console',m=>{if(m.type()==='error')report.errors.push(m.text());});page.on('worker',worker=>{const row={url:worker.url(),closed:false};report.workers.push(row);worker.once('close',()=>{row.closed=true;});});
  const session=await browser.newBrowserCDPSession(),target=(await(await page.context().newCDPSession(page)).send('Target.getTargetInfo')).targetInfo,win=await session.send('Browser.getWindowForTarget',{targetId:target.targetId});await session.send('Browser.setWindowBounds',{windowId:win.windowId,bounds:{windowState:'fullscreen'}});
  await page.goto(host.url+'/tests/browser/performance/index.html');await page.waitForFunction(()=>window.initialize!==undefined);
  const configuration={...c,width:report.display.physicalWidth,height:report.display.physicalHeight,observer:'ordinary',quality:'low',motionTaskUrl:'/testAssets/atmosphereQualityGpu/motionTask.js',environment:{atmosphere:{enabled:true,quality:'low'},sky:true,naturalLighting:{exposureEV100:14},sun:{},sunBloom:true}};
  report.initial=await page.evaluate(c=>window.initialize(c),configuration);assert.equal(report.initial.presentation.width,report.display.physicalWidth);assert.equal(report.initial.presentation.height,report.display.physicalHeight);await page.evaluate(()=>viewer.cameraController.configure({enableInputs:false}));
  for(const quality of c.qualities){
   await page.evaluate(async({c,quality})=>{await viewer.camera.setView({destination:m.Cartesian3.fromDegrees(c.longitude,c.latitude,c.altitude),orientation:{heading:0,pitch:-Math.PI/2,roll:0}});await viewer.scene.configureEnvironment({atmosphere:{enabled:true,quality},sky:true,naturalLighting:{exposureEV100:14},sun:{},sunBloom:true});window.describeTest({...window.testConfiguration,quality});window.setTestPhase('就绪等待');},{c,quality});
   const row={quality,ready:await _ready(page,quality,c.readyTimeoutMs)};report.states.push(row);console.log('Ready '+quality);
   await page.evaluate(()=>window.setTestPhase('静止真实出帧 · 10秒'));await delay(c.warmupMs);row.stationary=await _measure(page,monitor,c.measureMs);await page.locator('canvas').screenshot({path:output+'/'+quality+'.png'});await _save(output+'/progress.json',report);
   await page.evaluate(()=>window.setTestPhase('连续小角度运动 · 60Hz相机/240Hz出帧 · 10秒'));const id=await page.evaluate(c=>viewer.scene.frameTasks.addWorkerTask({moduleId:'performanceMotion',version:'1',options:{longitude:c.longitude,latitude:c.latitude,altitude:c.altitude}}),c);
   try{await delay(c.warmupMs);row.moving=await _measure(page,monitor,c.measureMs);}finally{await page.evaluate(id=>viewer.scene.frameTasks.removeWorkerTask(id),id);}
   console.log(JSON.stringify({quality,stationaryGpu:row.stationary.gpuMeanPercent,movingGpu:row.moving.gpuMeanPercent,stationaryFps:row.stationary.fps,movingFps:row.moving.fps}));await _save(output+'/progress.json',report);
  }
  await page.evaluate(async c=>{await viewer.camera.setView({destination:m.Cartesian3.fromDegrees(c.longitude,c.latitude,c.altitude),orientation:{heading:0,pitch:-Math.PI/2,roll:0}});await viewer.scene.configureEnvironment({atmosphere:{enabled:true,quality:'standard'},sky:true,naturalLighting:{exposureEV100:14},sun:{},sunBloom:true});window.describeTest({...window.testConfiguration,quality:'standard'});window.setTestPhase('恢复普通档 · 5秒');},c);report.restoreReady=await _ready(page,'standard',c.readyTimeoutMs);await delay(c.warmupMs);report.restore=await _measure(page,monitor,c.restoreMs);
  const close=Promise.all(page.workers().map(worker=>new Promise(done=>worker.once('close',done))));await page.evaluate(()=>viewer.destroy());await close;assert.ok(report.workers.length===2&&report.workers.every(row=>row.closed));assert.deepEqual(report.errors,[]);assert.notEqual(report.watchdogExpired,true);report.status='completed';
 }catch(error){report.status='failed';report.failure=String(error.stack??error);process.exitCode=1;}
 finally{
  if(watchdog!==undefined)clearTimeout(watchdog);if(page!==undefined&&!page.isClosed()&&report.status!=='completed'){try{await page.evaluate(()=>window.viewer?.destroy());}catch(error){report.cleanupFailure=String(error);}}
  if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);if(monitor!==undefined){monitor.child.kill();report.telemetryExit=await monitor.done;await _save(output+'/wholeCardTelemetry.json',monitor.rows);}
  await _save(output+'/results.json',report);if(spent){budget.status=report.status;await _save(budgetPath,budget);}console.log(JSON.stringify({status:report.status,output,failure:report.failure}));
 }
}
await main(process.argv[2]??'tools/atmosphereQualityGpuConfig.json');
