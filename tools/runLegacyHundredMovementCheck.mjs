import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {dirname,extname,relative,resolve,sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {cpus} from 'node:os';
import {chromium} from 'playwright-core';
import {projectRoot,readProjectConfig,closeServer} from './projectTools.mjs';
import {readPrimaryDisplayMode} from './performance/readPrimaryDisplayMode.mjs';
import {startWholeCardTelemetry} from './performance/startWholeCardTelemetry.mjs';
import {summarizeValues} from './performance/summarizePerformance.mjs';
import {startDeviceTelemetry} from './runImageryGpuCostIsolation.mjs';

const reference='artifacts/migration/optimizedCesiumComparison/reference',probe='/tests/browser/legacyHundredMovement/workerProbe.mjs';
/** @private Hash actual archived bytes. @param {Uint8Array} bytes Contents. @returns {string} SHA256. @throws Never for captured bytes. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
/** @private Save a complete evidence boundary. @param {string} path Destination. @param {unknown} value Detached record. @returns {Promise<void>} Saved JSON. @throws Filesystem failure. */
async function _json(path,value){await writeFile(path,JSON.stringify(value,null,2)+'\n');}
/** @private Await one finite host operation without scheduling product frames.
 * @param {Promise<unknown>} work Original operation. @param {number} ms Deadline. @returns {Promise<unknown>} Actual result. @throws Actual failure or timeout.
 */
async function _bounded(work,ms){let timer;try{return await Promise.race([work,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Old Worker host operation timed out')),ms);})]);}finally{clearTimeout(timer);}}
/** @private Serve explicit archived runtime and fixture roots,recording every actual file identity.
 * @param {import('node:http').IncomingMessage} request Local request. @param {import('node:http').ServerResponse} response Owned response.
 * @param {Map<string,{path:string,sha256:string}>} fixed Verified six-file deployment. @param {Map<string,object>} records Actual unique requests.
 * @returns {Promise<void>} Actual file bytes or HTTP error. @throws Errors become visible failed requests.
 */
async function _serve(request,response,fixed,records){
  try{
    const pathname=decodeURIComponent(new URL(request.url,'http://fixture').pathname);let file=fixed.get(pathname)?.path;
    if(file===undefined){let root,tail;
      if(pathname.startsWith('/Build/CesiumUnminified/')){root=reference+'/runtime/Build/CesiumUnminified';tail=pathname.slice('/Build/CesiumUnminified/'.length);}
      else if(pathname.startsWith('/packages/')){root=reference+'/runtime/packages';tail=pathname.slice('/packages/'.length);}
      else if(pathname.startsWith('/legacyFixture/')){root=reference+'/tools';tail=pathname.slice('/legacyFixture/'.length);}
      else if(pathname.startsWith('/tests/browser/')){root='tests/browser';tail=pathname.slice('/tests/browser/'.length);}
      else{response.writeHead(404).end();return;}
      const absoluteRoot=resolve(projectRoot,root);file=resolve(absoluteRoot,tail);const child=relative(absoluteRoot,file);
      // Request paths are an external boundary;never serve outside the explicit fixture root.
      if(child==='..'||child.startsWith('..'+sep)){response.writeHead(403).end();return;}
    }
    const bytes=await readFile(file),sha256=_sha(bytes),expected=fixed.get(pathname);if(expected!==undefined)assert.equal(sha256,expected.sha256);
    const record=records.get(pathname);if(record===undefined)records.set(pathname,{file,sha256,bytes:bytes.length,count:1});else{assert.equal(record.sha256,sha256);record.count++;}
    const suffix=extname(file);let type='application/octet-stream';if(suffix==='.js'||suffix==='.mjs')type='text/javascript';else if(suffix==='.html')type='text/html; charset=utf-8';else if(suffix==='.css')type='text/css';else if(suffix==='.json')type='application/json';else if(suffix==='.jpg')type='image/jpeg';else if(suffix==='.png')type='image/png';else if(suffix==='.svg')type='image/svg+xml';
    response.writeHead(200,{'Content-Type':type,'Cache-Control':'no-store'}).end(bytes);
  }catch(error){response.writeHead(error.code==='ENOENT'?404:400).end('Archived old Worker fixture request failed');}
}
/** Open an isolated read-only server for a pinned archived legacy deployment and existing native fixtures.
 * @param {Map<string,{path:string,sha256:string}>} fixed Explicit verified output routes.
 * @returns {Promise<{server:import('node:http').Server,url:string,records:Map<string,object>}>} Caller-owned host and requested identities.
 * @throws Native listen errors;request failures remain visible in the browser.
 */
export async function startLegacyHundredServer(fixed){const records=new Map(),server=createServer((request,response)=>{void _serve(request,response,fixed,records);});await new Promise((done,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',done);});return {server,url:'http://127.0.0.1:'+server.address().port,records};}
/** @private Wait on the same old layer/texture/tilesLoaded predicate while retaining strict publication separately.
 * @param {import('playwright-core').Worker} worker Actual Scene owner. @param {number} ms Finite loading deadline.
 * @returns {Promise<object>} Three distinct original-ready submissions with real publication data. @throws Rendering error or nonconvergence.
 */
async function _ready(worker,ms){const deadline=Date.now()+ms;let last,previous=-1,stable=0;while(Date.now()<deadline){last=await worker.evaluate(async url=>(await import(url)).inspect(),probe);assert.deepEqual(last.original.errors,[]);if(last.serial!==previous){stable=last.legacyReady?stable+1:0;previous=last.serial;}if(stable===3)return last;await delay(100);}throw Object.assign(new Error('Old100layer readiness exceeded the finite deadline'),{lastSnapshot:last});}
/** @private Capture browser-process CPU outside measured windows.
 * @param {import('playwright-core').CDPSession} session Owned browser root session. @returns {Promise<{at:number,seconds:number}>} Actual cumulative CPU seconds. @throws CDP failure.
 */
async function _cpu(session){const facts=await session.send('SystemInfo.getProcessInfo');return {at:Date.now(),seconds:facts.processInfo.reduce((sum,row)=>sum+row.cpuTime,0)};}
/** @private Summarize stopped original Scene submissions,not UI rAF or auxiliary submits.
 * @param {object} data Original submits/submitCpu/frameCpu/elapsedMs/serialDelta/overflow. @returns {object} Actual FPS,interval tails and synchronous CPU distributions. @throws Overflow or inconsistent serial accounting.
 */
function _summary(data){assert.equal(data.overflow,false);assert.equal(data.serialDelta,data.submits.length);assert.ok(data.submits.length>1);const gaps=[];for(let index=1;index<data.submits.length;index++)gaps.push(data.submits[index]-data.submits[index-1]);return {frames:data.submits.length,elapsedMs:data.elapsedMs,fps:data.submits.length*1000/data.elapsedMs,submitIntervalFps:(data.submits.length-1)*1000/(data.submits.at(-1)-data.submits[0]),interval:summarizeValues(gaps),atLeast25ms:gaps.filter(value=>value>=25).length,atLeast50ms:gaps.filter(value=>value>=50).length,frameCpu:summarizeValues(data.frameCpu),submitCpu:summarizeValues(data.submitCpu),motionFrames:data.motionFrames,auxiliaryCount:data.auxiliaryCount};}
/** @private Finish one actual phase before snapshots,serialization or CPU process queries.
 * @param {import('playwright-core').Worker} worker Actual Scene. @param {import('playwright-core').CDPSession} session Browser root.
 * @param {{rows:object[]}} monitor Whole-card sampler. @param {string} output Output root. @param {object} record Started phase name/time/CPU/camera.
 * @returns {Promise<object>} Retained stopped measurements and boundaries. @throws Native/export/source contract failure.
 */
async function _finish(worker,session,monitor,output,record){await worker.evaluate(async url=>(await import(url)).stopHdrPerformancePhase(),probe);record.stoppedAt=Date.now();const cpu=await _cpu(session),data=await worker.evaluate(async url=>(await import(url)).exportHdrPerformancePhase(),probe);record.after=await worker.evaluate(async url=>(await import(url)).inspect(),probe);record.summary=_summary(data);record.wholeCard=monitor.rows.filter(row=>row.at>=record.startedAt&&row.at<=record.stoppedAt);const seconds=(cpu.at-record.cpuBefore.at)/1000;record.cpu={coreEquivalentPercent:100*(cpu.seconds-record.cpuBefore.seconds)/seconds,hostNormalizedPercent:100*(cpu.seconds-record.cpuBefore.seconds)/seconds/cpus().length};await _json(output+'/'+record.name+'Samples.json',data);await _json(output+'/'+record.name+'.json',record);console.log(record.name+': '+record.summary.fps.toFixed(2)+' FPS; '+record.summary.atLeast25ms+' gaps>=25ms');return record;}

/** Test one precisely identified pre-TAA formal Worker using original short-drag semantics plus a separate continuous trajectory.
 * @param {string} configPath Frozen archive identity,scene inputs,three windows and one-browser budget.
 * @returns {Promise<void>} Source-bound actual timing/pixel/publication/load/restore/lifecycle evidence. No product deployment.
 * @throws Actual source/readiness/native/cleanup failure;all partial measurements remain and no failed run is retried.
 */
export async function main(configPath){
  const c=JSON.parse(await readFile(configPath,'utf8')),project=await readProjectConfig('tools/projectConfig.json'),scene=JSON.parse(await readFile(c.sceneConfig,'utf8'));assert.equal(c.maximumBrowserLaunches,1);assert.equal(c.maximumScenes,1);assert.equal(c.stationaryMs,5000);assert.equal(c.historicalPostReadyMs,5000);assert.equal(c.continuousMs,10000);
  let previous;try{previous=JSON.parse(await readFile(c.budgetPath,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}assert.equal(previous?.browserLaunchAttempts??0,0,'The explicitly authorized old Worker check has already consumed its budget');
  const output=resolve(projectRoot,c.outputDirectory,new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));await mkdir(output+'/sourceStore',{recursive:true});
  const report={status:'preparing',output,sourceVersion:'2026-10-26 UniformSnapshot installed closure candidate-ALLhHG;not missing2026-10-14 exact replay',windows:[],errors:[],requestFailures:[],workers:[]},fixed=new Map(),records=new Map(),closures=[];
  let browser,host,worker,monitor,deviceMonitor,watchdog,launched=false,failure;
  try{
    const manifest=JSON.parse(await readFile(c.legacyManifest,'utf8'));assert.equal(manifest.outputs.length,6);report.legacyManifest={path:c.legacyManifest,sha256:_sha(await readFile(c.legacyManifest)),recordedAt:manifest.recordedAt};
    for(const entry of manifest.outputs){const bytes=await readFile(entry.file);assert.equal(_sha(bytes),entry.sha256,entry.file);const path=resolve(output,'runtime',entry.target);await mkdir(dirname(path),{recursive:true});await writeFile(path,bytes);fixed.set('/'+entry.target,{path,sha256:entry.sha256});}
    const inputs=[];for(const path of [configPath,c.sceneConfig,c.plan,'tools/runLegacyHundredMovementCheck.mjs','tools/runImageryGpuCostIsolation.mjs','tests/browser/legacyHundredMovement/workerProbe.mjs','tests/browser/optimizedCesium/index.html','tests/browser/optimizedCesium/page.mjs','tests/browser/optimizedCesium/createHundredLayerViewer.mjs','tests/browser/optimizedCesium/readPublishedImageryCoverage.mjs',reference+'/tools/installedHdrPerformanceProbe.js']){const bytes=await readFile(path),sha256=_sha(bytes);await writeFile(output+'/sourceStore/'+sha256,bytes);inputs.push({path,sha256});}await _json(output+'/inputManifest.json',{inputs,outputs:[...fixed]});
    monitor=startWholeCardTelemetry();await monitor.ready;report.entryGpu=monitor.rows.at(-1);if(report.entryGpu.gpuPercent>=c.entryGpuLimit){report.status='waitingForGpu';return;}
    report.display=await readPrimaryDisplayMode();host=createServer((request,response)=>{void _serve(request,response,fixed,records);});await new Promise((done,reject)=>{host.once('error',reject);host.listen(0,'127.0.0.1',done);});const origin='http://127.0.0.1:'+host.address().port;
    deviceMonitor=startDeviceTelemetry();launched=true;await _json(c.budgetPath,{status:'launching',browserLaunchAttempts:1,output,automaticRepeatAllowed:false});
    browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:false,args:['--start-fullscreen','--window-position=0,0','--enable-unsafe-webgpu']});report.browserVersion=browser.version();watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},c.watchdogMs);const session=await browser.newBrowserCDPSession();
    const page=await browser.newPage({viewport:{width:report.display.physicalWidth,height:report.display.physicalHeight},deviceScaleFactor:1});page.setDefaultTimeout(c.readyTimeoutMs);
    page.on('pageerror',error=>report.errors.push(error.message));page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});page.on('requestfailed',request=>report.requestFailures.push({url:request.url(),error:request.failure()?.errorText}));
    page.on('worker',owned=>{const row={url:owned.url(),closed:false};report.workers.push(row);closures.push(new Promise(done=>owned.once('close',()=>{row.closed=true;done();})));});
    const fixture={...scene,testName:c.testName,scenario:'original-hundred',width:report.display.physicalWidth,height:report.display.physicalHeight,layers:100,time:'2026-10-21T00:00:00Z',workerUrl:'/Build/CesiumUnminified/Workers/sceneWorker.js',useDefaultRenderLoop:false,movingMs:c.continuousMs,movementLongitude:70,movementLatitude:10,movementDescent:7000000,diagnostic:false};
    await page.goto(origin+'/tests/browser/optimizedCesium/index.html');await page.waitForFunction(()=>globalThis.optimizedCesium!==undefined);const initializingAt=Date.now();report.initial=await page.evaluate(value=>optimizedCesium.initialize(value),fixture);worker=page.workers().find(owned=>owned.url().endsWith('/Workers/sceneWorker.js'));assert.ok(worker);
    report.device=await worker.evaluate(async({url,config})=>(await import(url)).configureHdrPerformance(config),{url:probe,config:fixture});await page.evaluate(()=>{viewer.useDefaultRenderLoop=true;});console.log('Old2026-10-26 Worker started;waiting for original100layer readiness');
    report.ready=await _ready(worker,c.readyTimeoutMs);report.initializationMs=Date.now()-initializingAt;assert.equal(report.ready.original.width,report.display.physicalWidth);assert.equal(report.ready.original.height,report.display.physicalHeight);report.presentation=await page.evaluate(()=>optimizedCesium.inspect());await page.locator('canvas').first().screenshot({path:output+'/initialReady.png'});await _json(output+'/progress.json',report);
    for(const name of ['stationary','historicalDrag','moving']){
      if(name!=='stationary'){await page.evaluate(({longitude,latitude,altitude})=>optimizedCesium.setCamera(longitude,latitude,altitude),fixture);await _ready(worker,c.readyTimeoutMs);}
      await page.evaluate(label=>optimizedCesium.phase(label),name==='historicalDrag'?'旧法：短拖拽→就绪→5秒':name==='moving'?'连续移动10秒（单独统计）':'完全就绪静止5秒');
      const record={name,before:await worker.evaluate(async url=>(await import(url)).inspect(),probe),cpuBefore:await _cpu(session),startedAt:Date.now()};
      await worker.evaluate(async({url,name})=>(await import(url)).beginHdrPerformancePhase(name),{url:probe,name});
      if(name==='historicalDrag'){const box=await page.locator('canvas').first().boundingBox();assert.ok(box);await page.mouse.move(box.x+box.width*.55,box.y+box.height*.5);await page.mouse.down();await page.mouse.move(box.x+box.width*.57,box.y+box.height*.52,{steps:24});await page.mouse.up();record.afterDragReady=await _ready(worker,c.readyTimeoutMs);await delay(c.historicalPostReadyMs);}
      else await delay(name==='stationary'?c.stationaryMs:c.continuousMs);
      report.windows.push(await _finish(worker,session,monitor,output,record));await page.locator('canvas').first().screenshot({path:output+'/'+name+'.png'});await _json(output+'/progress.json',report);
      if(name==='historicalDrag')assert.notDeepEqual(record.before.camera,record.after.camera,'Historical mouse drag did not reach the original Worker Camera');if(name==='moving')assert.ok(record.summary.motionFrames>0);
    }
    await page.evaluate(({longitude,latitude,altitude})=>optimizedCesium.setCamera(longitude,latitude,altitude),fixture);report.recovered=await _ready(worker,c.readyTimeoutMs);await page.locator('canvas').first().screenshot({path:output+'/recovered.png'});report.mainDestroyed=await page.evaluate(()=>optimizedCesium.destroy());await _bounded(Promise.all(closures),10000);report.final=await page.evaluate(()=>window.optimizedFinal);assert.equal(report.final.registry,0);assert.equal(report.final.backendReady,false);assert.equal(report.final.shaderSystemDestroyed,true);assert.ok(report.workers.every(row=>row.closed));
    for(const file of inputs)assert.equal(_sha(await readFile(file.path)),file.sha256,file.path);for(const entry of manifest.outputs)assert.equal(_sha(await readFile(entry.file)),entry.sha256,entry.file);
    report.complete100AtInitial=report.ready.publication.complete;report.complete100AfterRecovery=report.recovered.publication.complete;report.status=report.errors.length===0?'completed':'completed_with_errors';
  }catch(error){failure=error;report.status='failed';report.failure=error.stack??String(error);if(error.lastSnapshot!==undefined)report.failedReadiness=error.lastSnapshot;}
  finally{
    clearTimeout(watchdog);
    if(browser?.isConnected()&&report.mainDestroyed===undefined)try{const page=browser.contexts()[0]?.pages()[0];if(page!==undefined){report.cleanupDestroyed=await _bounded(page.evaluate(()=>globalThis.optimizedCesium?.destroy()),10000);await _bounded(Promise.all(closures),10000);report.cleanupFinal=await page.evaluate(()=>window.optimizedFinal);}}catch(cleanup){report.cleanupError=String(cleanup);}
    if(deviceMonitor!==undefined){deviceMonitor.child.kill();report.deviceTelemetryExit=await deviceMonitor.done;await _json(output+'/deviceTelemetry.json',deviceMonitor.rows);}if(monitor!==undefined){monitor.child.kill();report.telemetryExit=await monitor.done;await _json(output+'/wholeCard.json',monitor.rows);}
    await _json(output+'/servedInputs.json',[...records]);await _json(output+'/results.json',report);if(launched)await _json(c.budgetPath,{status:'terminal_'+report.status,browserLaunchAttempts:1,output,automaticRepeatAllowed:false});if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host);console.log('Old Worker movement check '+report.status+': '+output);
  }
  if(failure!==undefined)throw failure;
}
if(process.argv[1]!==undefined&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)try{await main(process.argv[2]??'tools/legacyHundredMovementCheckConfig.json');}catch(error){console.error(error);process.exitCode=1;}
