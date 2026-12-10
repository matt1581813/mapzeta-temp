import {readFile,writeFile,mkdir,readdir} from 'node:fs/promises';
import path from 'node:path';
import {execFile,execFileSync} from 'node:child_process';
import {getHeapStatistics} from 'node:v8';
import {chromium} from 'playwright-core';
import {startServer,closeServer} from '../projectTools.mjs';
import {sha256} from './variants.mjs';
import {summarize,compare} from './summarize.mjs';

/** Run one fixed B,V1,V2,V3,B session under this task's independent native budget.
 * @param {string} configPath Frozen owned JSON configuration path.
 * @returns {Promise<void>} Retains complete successes/failures and closes unused budget on first valid capture.
 * @throws {Error} Preflight or persistence failure outside the retained native error boundary.
 */
export async function main(configPath){
 const config=JSON.parse(await readFile(configPath,'utf8')),base=config.artifacts,id=new Date().toISOString().replaceAll(':','-').replaceAll('.','-'),directory=base+'/native/'+id,budgetPath=base+'/nativeBudget.json';await mkdir(directory,{recursive:true});
 const report={id,status:'preflight',errors:[],scope:config.scope,commands:{native:process.argv,execArgv:process.execArgv,node:process.version,heapLimitMiB:getHeapStatistics().heap_size_limit/1048576},segments:[],workers:[]},raw={segments:[],gpuSamples:[],screenshots:[],externalRequests:[]};
 let host,browser,context,page,budget,watchdog,sampler,pendingSample,viewerDestroyed=true;const workerClosures=[];
 /** Persist detached records only at segment/window/error boundaries. */
 async function save(){await writeFile(directory+'/raw.json',_json(raw));await writeFile(directory+'/results.json',_json(report));}
 /** Issue one explicit command to the Scene Worker and await its one-shot response. */
 async function observe(action){return await page.evaluate(action=>window.probe(action),action);}
 /** Sample whole-card utilization at low host cadence; never poll Scene frames. */
 function sampleGpu(){if(pendingSample!==undefined)return;const startEpochMs=Date.now();pendingSample=new Promise(resolve=>{execFile('nvidia-smi',['--query-gpu=timestamp,index,name,utilization.gpu,memory.used,memory.total','--format=csv,noheader,nounits'],{encoding:'utf8',windowsHide:true},(error,stdout,stderr)=>{raw.gpuSamples.push({startEpochMs,endEpochMs:Date.now(),stdout,stderr,error:error?.message??null});pendingSample=undefined;resolve();});});}
 try{
  if(!process.execArgv.includes('--max-old-space-size=2048'))throw new Error('Use explicit --max-old-space-size=2048');
  if(config.maximumNativeLaunches!==2||config.nativeDeadlineMs!==300000||config.frames!==96||config.warmupFrames!==32||config.order.join(',')!=='B,V1,V2,V3,B'||config.windows.join(',')!=='belowStatic,aboveStatic')throw new Error('Frozen independent budget/order/window contract changed');
  try{budget=JSON.parse(await readFile(budgetPath,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;budget={revision:1,maximumLaunches:2,launches:[]};}if(budget.closed||budget.launches.length>=2)throw new Error('This task native budget is closed/exhausted');
  const build=JSON.parse(await readFile(base+'/build.json','utf8')),closure=new Set([configPath,base+'/build.json',base+'/cpu.json',base+'/staticChecks.json','package-lock.json','tools/cloudGpuCost/summarize.mjs','tests/browser/cloudGpuCost/snapshotAdapter.mjs','tests/browser/cloudPassAblation/index.html',config.taskDirectory+'/task.md',config.taskDirectory+'/executionFreeze.md']);
  for(const folder of ['tools/cloudPassAblation','tests/browser/cloudPassAblation'])for(const entry of await readdir(folder,{withFileTypes:true}))if(entry.isFile())closure.add(folder+'/'+entry.name);
  for(const source of build.sources){const bytes=await readFile(source.path);if(bytes.length!==source.bytes||sha256(bytes)!==source.sha256)throw new Error('Stale source or bundle: '+source.path);closure.add(source.path);}
  const snapshot=[],store=directory+'/sourceStore';await mkdir(store,{recursive:true});for(const file of closure){const bytes=await readFile(file),hash=sha256(bytes);try{await writeFile(store+'/'+hash,bytes,{flag:'wx'});}catch(error){if(error.code!=='EEXIST')throw error;}if(sha256(await readFile(store+'/'+hash))!==hash)throw new Error('Source store mismatch: '+file);snapshot.push({path:file,bytes:bytes.length,sha256:hash});}
  await writeFile(directory+'/snapshot.json',_json({capturedAt:new Date().toISOString(),sourceStore:'sourceStore',snapshot}));await writeFile(directory+'/config.json',_json(config));
  report.retainedBytesBefore=await _ownedBytes(config);if(report.retainedBytesBefore>config.maximumRetainedBytes)throw new Error('Owned files exceed512MiB');
  const preflight=JSON.parse(execFileSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File','tools/cloudPassAblation/hostPreflight.ps1','-TaskPid',String(process.pid)],{encoding:'utf8',windowsHide:true}));raw.hostPreflight=preflight;if(preflight.oldTaskProcesses.length)throw new Error('Task native process already exists');const monitor=preflight.monitor;if(!Number.isInteger(monitor.width)||!Number.isInteger(monitor.height)||monitor.width<1||monitor.height<1)throw new Error('Physical primary-monitor extent unavailable');raw.monitor=monitor;
  host=await startServer('127.0.0.1',0,path.resolve(config.stage));report.http=[];const routes=[['/tests/browser/cloudPassAblation/index.html','tests/browser/cloudPassAblation/index.html']];
  for(const item of build.variants){for(const file of Object.keys(item.metafile.outputs))if(file.endsWith('.js'))routes.push(['/dist/'+path.relative(config.stage,file).replaceAll('\\','/'),file]);for(const asset of item.assets)routes.push(['/dist/'+path.relative(config.stage,asset.path).replaceAll('\\','/'),asset.path]);}
  for(const [route,file] of routes){const response=await fetch(host.url+route);if(!response.ok)throw new Error('HTTP preflight '+response.status+': '+route);const bytes=new Uint8Array(await response.arrayBuffer()),hash=sha256(bytes);if(hash!==sha256(await readFile(file)))throw new Error('HTTP SHA mismatch: '+route);report.http.push({route,bytes:bytes.length,sha256:hash});}
  const gpuPreflight=execFileSync('nvidia-smi',['--query-gpu=utilization.gpu,memory.used,memory.total','--format=csv,noheader,nounits'],{encoding:'utf8',windowsHide:true});raw.gpuPreflight={epochMs:Date.now(),stdout:gpuPreflight};await save();if(gpuPreflight.trim().split('\n').some(row=>Number(row.split(',')[0])>=60)){report.status='blocked';throw new Error('Whole-card GPU>=60%; no launch, no polling or retry');}
  budget.launches.push({id,start:new Date().toISOString(),deadlineMs:config.nativeDeadlineMs});await writeFile(budgetPath,_json(budget));report.status='running';await save();
  watchdog=setTimeout(()=>{report.deadline=true;if(browser)void browser.close().catch(error=>report.errors.push(error.message));},config.nativeDeadlineMs);
  // Explicit retained profile/artifact paths avoid Playwright-owned temporary directory deletion.
  const browserRoot=config.stage+'/browser/'+id;await mkdir(browserRoot+'/artifacts',{recursive:true});await mkdir(browserRoot+'/downloads',{recursive:true});
  context=await chromium.launchPersistentContext(path.resolve(browserRoot+'/profile'),{executablePath:config.browserExecutable,headless:true,timeout:30000,viewport:{width:monitor.width,height:monitor.height},deviceScaleFactor:1,artifactsDir:path.resolve(browserRoot+'/artifacts'),downloadsPath:path.resolve(browserRoot+'/downloads'),args:['--cloud-pass-ablation-run='+id]});browser=context.browser();report.browserVersion=browser.version();
  /** Reject external page/Worker requests at the browser's network boundary. */
  await context.route('**/*',route=>{if(new URL(route.request().url()).origin===host.url)return route.continue();raw.externalRequests.push(route.request().url());return route.abort();});
  page=context.pages()[0]??await context.newPage();page.setDefaultTimeout(config.nativeDeadlineMs);
  page.on('pageerror',error=>report.errors.push(error.message));
  /** Retain each actual Worker close event so segment retirement never relies on polling. */
  page.on('worker',worker=>{const record={url:worker.url(),opened:Date.now()};report.workers.push(record);workerClosures.push(new Promise(resolve=>worker.on('close',()=>{record.closed=Date.now();resolve();})));});
  sampler=setInterval(sampleGpu,1000);sampleGpu();
  for(let index=0;index<config.order.length;index++){
   const variant=config.order[index],segment={index,variant,windows:[]},summarySegment={index,variant,windows:[]},workerStart=report.workers.length;raw.segments.push(segment);report.segments.push(summarySegment);
   await page.goto(host.url+'/tests/browser/cloudPassAblation/index.html?variant='+variant);await page.evaluate(()=>window.fixtureReady);viewerDestroyed=false;segment.initial=await page.evaluate(extent=>window.create(extent),{width:monitor.width,height:monitor.height});await page.evaluate(()=>window.ready());
   segment.viewport=await page.evaluate(()=>({innerWidth,innerHeight,dpr:devicePixelRatio,canvas:[...document.querySelectorAll('canvas')].map(canvas=>({width:canvas.width,height:canvas.height,cssWidth:canvas.clientWidth,cssHeight:canvas.clientHeight})),label:document.querySelector('#label').textContent}));
   for(const name of config.windows){
    if(name==='aboveStatic')await page.evaluate(()=>window.pose('above'));
    const window=await observe(name);segment.windows.push(window);await save();const summary=summarize(window);summarySegment.windows.push(summary);if(!summary.passed)throw new Error('Invalid '+variant+'/'+name+': '+summary.failures.join('; '));
    if(window.after.extent[0]!==monitor.width||window.after.extent[1]!==monitor.height||window.after.errors.length)throw new Error('Extent/GPU-error gate: '+variant+'/'+name);
    _validateModules(window.after,build.variants.find(item=>item.variant===variant));
    const screenshot={segment:index,variant,window:name,path:index+'-'+variant+'-'+name+'.png',epochMs:Date.now(),outsideMeasurement:true};await page.screenshot({path:directory+'/'+screenshot.path});raw.screenshots.push(screenshot);await save();
   }
   segment.beforeDestroy=await observe('state');segment.environmentErrors=await page.evaluate(()=>environmentErrors);await page.evaluate(()=>viewer.destroy());viewerDestroyed=true;segment.final=await page.evaluate(()=>finalResourcesPromise);await Promise.all(workerClosures.slice(workerStart));
   if(report.workers.length-workerStart!==2||Object.values(segment.final.resources).some(value=>value!==0)||segment.final.requests!==0||segment.final.errors.length||segment.environmentErrors.length||segment.final.capture.querySetCount!==0||segment.final.capture.reason!=='destroyed')throw new Error('Segment retirement gate: '+variant);
   segment.retiredEpochMs=Date.now();await save();
  }
  report.comparison=compare(report.segments);if(report.errors.length||raw.externalRequests.length)throw new Error('Page or external-request gate failed');report.status='passed';budget.closed=true;budget.closedReason='First complete valid B,V1,V2,V3,B session; remaining launch budget closed.';
 }catch(error){if(report.status!=='blocked')report.status='failed';report.failure=error.stack??String(error);process.exitCode=1;if(page&&!page.isClosed()&&!viewerDestroyed)try{raw.failureState=await observe('state');await page.evaluate(()=>viewer.destroy());viewerDestroyed=true;raw.failureFinal=await page.evaluate(()=>finalResourcesPromise);}catch(cleanupError){report.errors.push('Failure cleanup: '+cleanupError.message);}}
 finally{
  if(sampler)clearInterval(sampler);if(pendingSample)await pendingSample;if(watchdog)clearTimeout(watchdog);if(context)await context.close();if(host)await closeServer(host.server);
  const build=JSON.parse(await readFile(base+'/build.json','utf8'));report.protectedChanges=[];for(const source of build.baseline){try{const actual=sha256(await readFile(source.path));if(actual!==source.sha256)report.protectedChanges.push({path:source.path,before:source.sha256,after:actual});}catch(error){report.protectedChanges.push({path:source.path,error:error.message});}}
  if(budget?.launches.some(launch=>launch.id===id)){const launch=budget.launches.find(launch=>launch.id===id);launch.finished=new Date().toISOString();launch.status=report.status;await writeFile(budgetPath,_json(budget));}
  report.retainedBytesAfter=await _ownedBytes(config);if(report.retainedBytesAfter>config.maximumRetainedBytes){report.status='failed';report.failure='Retained bytes exceeded512MiB';process.exitCode=1;}await save();console.log(directory+'/results.json');if(report.failure)console.error(report.failure);
 }
}
/** @private Join native creation evidence to the exact build-module manifest at a window boundary.
 * @param {{variant:string,shaderRecords:Array<{label:string,sha256:string}>,pipelineRecords:Array<{fragmentEntry:string,fragmentModule:{sha256:string}}>}} state Detached creation records.
 * @param {{variant:string,modules:Array<{label:string,sha256:string}>}} built Corresponding frozen build.
 * @returns {void} No mutation.
 * @throws {Error} Missing/incorrect native module or cloud fragment pipeline.
 */
function _validateModules(state,built){if(state.variant!==built.variant)throw new Error('Runtime variant mismatch');for(const expected of built.modules){const records=state.shaderRecords.filter(item=>item.label===expected.label);if(records.length===0||records.some(record=>record.sha256!==expected.sha256))throw new Error('Native module SHA mismatch: '+expected.label);}const fragment=built.modules.find(item=>item.label==='mapzeta/cloud/view/fragment');if(!state.pipelineRecords.some(item=>item.fragmentEntry==='cloudFragmentMain'&&item.fragmentModule.sha256===fragment.sha256))throw new Error('Cloud fragment native pipeline absent');}
/** @private Serialize detached evidence outside all measured frames. @param {unknown} value Retained data. @returns {string} JSON text. */
function _json(value){return JSON.stringify(value,null,2)+'\n';}
/** @private Count only the explicitly owned directories. @param {{stage:string,artifacts:string,taskDirectory:string}} config Owned roots. @returns {Promise<number>} Actual retained bytes. @throws {Error} Filesystem failure. */
async function _ownedBytes(config){let total=0;for(const folder of [config.artifacts,config.stage,config.taskDirectory,'tools/cloudPassAblation','tests/browser/cloudPassAblation'])total+=await _bytes(folder);return total;}
/** @private Traverse an owned root without deleting any evidence. @param {string} folder Owned directory. @returns {Promise<number>} Actual byte total. @throws {Error} Filesystem failure. */
async function _bytes(folder){let total=0;for(const entry of await readdir(folder,{withFileTypes:true})){const file=folder+'/'+entry.name;total+=entry.isDirectory()?await _bytes(file):(await readFile(file)).length;}return total;}
if(process.argv[1]&&path.resolve(process.argv[1])===path.resolve('tools/cloudPassAblation/native.mjs')){try{await main(process.argv[2]??'tools/cloudPassAblation/config.json');}catch(error){console.error(error);process.exitCode=1;}}
