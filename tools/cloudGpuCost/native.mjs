import {readFile,writeFile,mkdir,readdir} from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFile,execFileSync} from 'node:child_process';
import {getHeapStatistics} from 'node:v8';
import {chromium} from 'playwright-core';
import {startServer,closeServer} from '../projectTools.mjs';
import {summarize} from './summarize.mjs';

/** Run at most one Viewer and three frozen real GPU windows within the independent native budget.
 * @param {string} configPath Frozen JSON configuration path.
 * @returns {Promise<void>} Preserves raw records, hashes, host samples, screenshots and success/failure evidence.
 * @throws {Error} Preflight, native, deadline or validation failure; retained evidence is never removed.
 */
export async function main(configPath){
 const config=JSON.parse(await readFile(configPath,'utf8')),base=config.artifacts,id=new Date().toISOString().replaceAll(':','-').replaceAll('.','-'),directory=base+'/native/'+id,budgetPath=base+'/nativeBudget.json';await mkdir(directory,{recursive:true});
 const report={id,status:'preflight',errors:[],scope:config.scope,commands:{native:process.argv,execArgv:process.execArgv,node:process.version,heapLimitMiB:getHeapStatistics().heap_size_limit/1024/1024}},raw={windows:[],gpuSamples:[],screenshots:[],environmentErrors:[]};
 let host,browser,page,budget,watchdog,sampler,pendingSample,viewerDestroyed=false;
 /** Persist all available raw evidence at each completed window and every failure. */
 async function save(){await writeFile(directory+'/raw.json',_json(raw));await writeFile(directory+'/results.json',_json(report));}
 /** Issue one once-per-window RPC; measured frames never need main-thread polling. */
 async function observe(action){return await page.evaluate(action=>window.probe(action),action);}
 /** Preserve one needed visual outside every measured window. */
 async function screenshot(name){await page.screenshot({path:directory+'/'+name+'.png'});raw.screenshots.push({path:name+'.png',epochMs:Date.now(),outsideMeasurement:true});}
 /** Sample whole-card utilization asynchronously at one-second host cadence. */
 function sampleGpu(){if(pendingSample!==undefined)return;const startEpochMs=Date.now();pendingSample=new Promise(resolve=>{execFile('nvidia-smi',['--query-gpu=timestamp,index,name,utilization.gpu,memory.used,memory.total','--format=csv,noheader,nounits'],{encoding:'utf8',windowsHide:true},(error,stdout,stderr)=>{raw.gpuSamples.push({startEpochMs,endEpochMs:Date.now(),stdout,stderr,error:error?.message??null});pendingSample=undefined;resolve();});});}
 try{
  if(!process.execArgv.includes('--max-old-space-size=2048'))throw new Error('Native tool must explicitly use --max-old-space-size=2048');
  if(config.maximumNativeLaunches!==2||config.nativeDeadlineMs!==150000||config.frames!==96||config.warmupFrames!==32)throw new Error('Frozen 2x150s/32+96 budget changed');
  try{budget=JSON.parse(await readFile(budgetPath,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;budget={revision:1,maximumLaunches:2,launches:[]};}if(budget.closed||budget.launches.length>=2)throw new Error('Independent cloud GPU native budget closed/exhausted');
  const build=JSON.parse(await readFile(base+'/build.json','utf8')),closure=new Set([configPath,base+'/build.json',base+'/cpu.json',base+'/staticChecks.json','package-lock.json','tools/cloudGpuCost/build.mjs','tools/cloudGpuCost/cpu.mjs','tools/cloudGpuCost/native.mjs','tools/cloudGpuCost/summarize.mjs','tools/cloudGpuCost/hostPreflight.ps1','tests/browser/cloudGpuCost/index.html','tests/browser/cloudGpuCost/probe.mjs','tests/diagnostics/GpuTimestampCapture.test.ts','.tmp/.build/cloudGpuCost/GpuTimestampCapture.test.mjs','.ai/subagents_tasks/2026-11-13/cloud-gpu-cost/task.md','.ai/subagents_tasks/2026-11-13/cloud-gpu-cost/executionFreeze.md']);
  for(const source of build.sources){const bytes=await readFile(source.path);if(bytes.length!==source.bytes||_sha(bytes)!==source.sha256)throw new Error('Stale source or bundle before launch: '+source.path);closure.add(source.path);}
  const snapshot=[],store=directory+'/sourceStore';await mkdir(store,{recursive:true});
  for(const file of closure){const bytes=await readFile(file),sha256=_sha(bytes);try{await writeFile(store+'/'+sha256,bytes,{flag:'wx'});}catch(error){if(error.code!=='EEXIST')throw error;}if(_sha(await readFile(store+'/'+sha256))!==sha256)throw new Error('Source store identity mismatch: '+file);snapshot.push({path:file,bytes:bytes.length,sha256});}
  await writeFile(directory+'/snapshot.json',_json({capturedAt:new Date().toISOString(),sourceStore:'sourceStore',snapshot}));await writeFile(directory+'/config.json',_json(config));
  report.retainedBytesBefore=await _bytes(base)+await _bytes(config.stage)+await _bytes('tools/cloudGpuCost')+await _bytes('tests/browser/cloudGpuCost');if(report.retainedBytesBefore>config.maximumRetainedBytes)throw new Error('Independent evidence/build exceeds512MiB');
  const preflight=JSON.parse(execFileSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File','tools/cloudGpuCost/hostPreflight.ps1','-TaskPid',String(process.pid)],{encoding:'utf8',windowsHide:true}));raw.hostPreflight=preflight;if(preflight.oldTaskProcesses.length)throw new Error('Existing cloud GPU native process found');const monitor=preflight.monitor;if(!Number.isInteger(monitor.width)||!Number.isInteger(monitor.height)||monitor.width<1||monitor.height<1)throw new Error('Physical monitor extent unavailable');raw.monitor=monitor;
  host=await startServer('127.0.0.1',0,path.resolve(config.stage));report.http=[];
  const routes=[['/tests/browser/cloudGpuCost/index.html','tests/browser/cloudGpuCost/index.html'],...Object.keys(build.metafile.outputs).filter(file=>file.endsWith('.js')).map(file=>['/dist/'+path.relative(config.stage,file).replaceAll('\\','/'),file]),...build.assets.map(asset=>['/dist/'+path.relative(config.stage,asset.path).replaceAll('\\','/'),asset.path])];
  for(const [route,file] of routes){const response=await fetch(host.url+route);if(!response.ok)throw new Error('HTTP preflight '+response.status+': '+route);const bytes=new Uint8Array(await response.arrayBuffer()),sha256=_sha(bytes);if(sha256!==_sha(await readFile(file)))throw new Error('HTTP identity mismatch: '+route);report.http.push({route,bytes:bytes.length,sha256});}
  const gpuPreflight=execFileSync('nvidia-smi',['--query-gpu=utilization.gpu,memory.used,memory.total','--format=csv,noheader,nounits'],{encoding:'utf8',windowsHide:true});raw.gpuPreflight={epochMs:Date.now(),stdout:gpuPreflight};await save();if(gpuPreflight.trim().split('\n').some(row=>Number(row.split(',')[0])>=60)){report.status='blocked';throw new Error('Whole-card GPU>=60%; no native launch and no polling/retry');}
  budget.launches.push({id,start:new Date().toISOString(),deadlineMs:config.nativeDeadlineMs});await writeFile(budgetPath,_json(budget));report.status='running';await save();
  watchdog=setTimeout(()=>{report.deadline=true;if(browser)void browser.close().catch(error=>report.errors.push(error.message));},config.nativeDeadlineMs);
  browser=await chromium.launch({executablePath:config.browserExecutable,headless:true,timeout:30000,args:['--cloud-gpu-cost-run='+id]});report.browserVersion=browser.version();
  page=await browser.newPage({viewport:{width:monitor.width,height:monitor.height},deviceScaleFactor:1});page.setDefaultTimeout(config.nativeDeadlineMs);
  page.on('pageerror',error=>report.errors.push(error.message));page.on('worker',worker=>{report.workers??=[];report.workers.push({url:worker.url(),opened:Date.now()});worker.on('close',()=>{const record=report.workers.find(row=>row.url===worker.url()&&row.closed===undefined);if(record)record.closed=Date.now();});});
  sampler=setInterval(sampleGpu,1000);sampleGpu();await page.goto(host.url+'/tests/browser/cloudGpuCost/index.html');raw.initial=await page.evaluate(extent=>window.create(extent),{width:monitor.width,height:monitor.height});await page.evaluate(()=>window.ready());
  raw.viewport=await page.evaluate(()=>({innerWidth,innerHeight,dpr:devicePixelRatio,screen:{width:screen.width,height:screen.height},canvas:[...document.querySelectorAll('canvas')].map(canvas=>({width:canvas.width,height:canvas.height,cssWidth:canvas.clientWidth,cssHeight:canvas.clientHeight}))}));
  for(const name of config.windows){
   if(name==='aboveStatic')await page.evaluate(()=>window.pose('above'));
   if(name==='belowMoving')await screenshot('belowMoving-before');
   const window=await observe(name);raw.windows.push(window);await save();const summary=summarize(window);report.windows??=[];report.windows.push(summary);if(!summary.passed)throw new Error('Invalid measured window '+name+': '+summary.failures.join('; '));await screenshot(name+'-after');await save();
  }
  for(const window of raw.windows){if(window.after.extent[0]!==monitor.width||window.after.extent[1]!==monitor.height)throw new Error('Actual drawingBuffer differs from physical monitor');if(window.after.errors.length)throw new Error('GPU errors in '+window.name);}
  if(report.windows[0].bsm.executedFrames!==0||report.windows[2].bsm.executedFrames!==0||report.windows[1].bsm.executedFrames===0)throw new Error('Static-cache/moving-BSM evidence absent');
  raw.beforeDestroy=await observe('state');raw.environmentErrors=await page.evaluate(()=>environmentErrors);await page.evaluate(()=>viewer.destroy());viewerDestroyed=true;raw.final=await page.evaluate(()=>finalResourcesPromise);if(Object.values(raw.final.resources).some(value=>value!==0)||raw.final.requests!==0||raw.final.errors.length||raw.environmentErrors.length||report.errors.length)throw new Error('Cleanup or native/environment error gate failed');
  report.status='passed';budget.closed=true;budget.closedReason='First complete valid three-window timestamp capture; unused second launch closed.';
 }catch(error){if(report.status!=='blocked')report.status='failed';report.failure=error.stack??String(error);process.exitCode=1;if(page&&!page.isClosed()&&!viewerDestroyed)try{raw.failureState=await observe('state');await page.evaluate(()=>viewer.destroy());viewerDestroyed=true;raw.final=await page.evaluate(()=>finalResourcesPromise);}catch(cleanupError){report.errors.push('Failure cleanup: '+cleanupError.message);}}
 finally{
  if(sampler)clearInterval(sampler);if(pendingSample)await pendingSample;if(watchdog)clearTimeout(watchdog);if(browser)await browser.close();if(host)await closeServer(host.server);
  const build=JSON.parse(await readFile(base+'/build.json','utf8'));report.protectedChanges=[];for(const source of build.baseline){try{const bytes=await readFile(source.path),actual=_sha(bytes);if(actual!==source.sha256)report.protectedChanges.push({path:source.path,before:source.sha256,after:actual});}catch(error){report.protectedChanges.push({path:source.path,error:error.message});}}
  if(budget?.launches.some(launch=>launch.id===id)){const launch=budget.launches.find(launch=>launch.id===id);launch.finished=new Date().toISOString();launch.status=report.status;await writeFile(budgetPath,_json(budget));}
  report.retainedBytesAfter=await _bytes(base)+await _bytes(config.stage)+await _bytes('tools/cloudGpuCost')+await _bytes('tests/browser/cloudGpuCost');await save();console.log(directory+'/results.json');if(report.failure)console.error(report.failure);
 }
}
/** @private Serialize detached numerical evidence only at explicit run/window boundaries. @param {unknown} value Evidence record. @returns {string} JSON text. */
function _json(value){return JSON.stringify(value,null,2)+'\n';}
/** @private Hash exact local/HTTP bytes. @param {Uint8Array} bytes Input bytes. @returns {string} SHA256. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
/** @private Count only owned evidence/staging roots against the fixed512MiB budget. @param {string} folder Owned root/descendant. @returns {Promise<number>} Actual byte total. @throws {Error} Filesystem failure. */
async function _bytes(folder){let total=0;for(const entry of await readdir(folder,{withFileTypes:true})){const file=folder+'/'+entry.name;total+=entry.isDirectory()?await _bytes(file):(await readFile(file)).length;}return total;}
try{await main(process.argv[2]??'tools/cloudGpuCost/config.json');}catch(error){console.error(error);process.exitCode=1;}
