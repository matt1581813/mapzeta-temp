import {readFile,writeFile,mkdir,readdir,stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {startServer,closeServer} from '../../projectTools.mjs';
import {compare} from '../compare.mjs';

const roots=['.tmp/.build/cloudTemporal','artifacts/migration/cloudTemporal','tools/cloudTemporal','tests/browser/cloudTemporal','tests/render/volume/cloudTemporal','tests/fixtures/cloudTemporal','.ai/subagents_tasks/2026-11-13/cloud-temporal-reconstruction'];
const runtimeFiles=['tools/cloudTemporal/temporal/acceptanceNative.mjs','tools/projectTools.mjs','tools/cloudTemporal/compare.mjs','tools/cloudPass/compare.mjs','tests/fixtures/cloudPass/scenarios.mjs','tests/fixtures/cloudTemporal/scenarios.mjs','tools/cloudTemporal/hostPreflight.ps1','package-lock.json'];

/** Prepare/check frozen local inputs, or execute the one separately authorized component group.
 * @param {string} configPath Checked-in paths, frozen candidate SHA and finite resource limits.
 * @param {'prepare'|'check'|'run'} mode Preparation/check never imports a browser or queries the GPU.
 * @returns {Promise<object>} Source/HTTP verification or completed native evidence summary.
 * @throws {Error} Pending authorization, input drift, exhausted reservation or any test/cleanup failure.
 */
export async function main(configPath,mode){
 const c=JSON.parse(await readFile(configPath,'utf8'));
 if(!['prepare','check','run'].includes(mode))throw new Error('Expected prepare, check or run.');
 if(c.deadlineMs!==300000||c.maximumRetainedBytes!==536870912||c.gpuBlockPercent!==60)throw new Error('Acceptance limits differ from reviewed plan.');
 let authorization;
 // Admission precedes every native side effect, including process/GPU checks and browser imports.
 if(mode==='run'){
  authorization=JSON.parse(await readFile(c.authorization,'utf8'));
  if(authorization.state!=='approved'||authorization.maximumLaunches!==1||!authorization.decision)throw new Error('Native acceptance awaits user authorization; no browser or GPU started.');
  if(!process.execArgv.includes('--max-old-space-size=2048'))throw new Error('Use Node --max-old-space-size=2048.');
 }
 const closurePath=c.artifacts+'/executionClosure.json';
 if(mode==='prepare'){
  const bytes=await readFile(c.candidateClosure);if(_sha(bytes)!==c.candidateSHA)throw new Error('Candidate closure SHA mismatch.');
  const candidate=JSON.parse(bytes),rows=[...candidate.inputs,...candidate.outputs,...candidate.currentFiles,...candidate.reusedOutputs,...candidate.reusedAssets];
  await mkdir(c.artifacts+'/sourceStore',{recursive:true});
  for(const file of [...runtimeFiles,configPath,c.candidateClosure]){const value=await readFile(file),sha256=_sha(value),archive=c.artifacts+'/sourceStore/'+sha256;try{await writeFile(archive,value,{flag:'wx'});}catch(error){if(error.code!=='EEXIST')throw error;}rows.push({path:file,archive,sha256});}
  const closure={candidateSHA:c.candidateSHA,createdAt:new Date().toISOString(),rows};await _verify(closure);
  await writeFile(closurePath,JSON.stringify(closure,null,2)+'\n',{flag:'wx'});
 }
 const closureBytes=await readFile(closurePath),closure=JSON.parse(closureBytes);await _verify(closure);
 const retainedBytes=await _owned();if(retainedBytes+c.launchReserveBytes>c.maximumRetainedBytes)throw new Error('Insufficient retained-byte reserve for one native group.');
 if(mode!=='run'){
  const server=await startServer('127.0.0.1',0,path.resolve(c.stage));let http;
  try{http=await _http(server.url,c);}finally{await closeServer(server.server);}
  const result={mode,closureSHA:_sha(closureBytes),records:closure.rows.length,retainedBytes,http,nativeStarted:false};
  console.log(JSON.stringify(result));return result;
 }
 return await _run(c,closureBytes,authorization);
}

/** @private Verify both archived execution bytes and current active inputs; frozen namespaces have no current counterpart. */
async function _verify(closure){for(const row of closure.rows){if(_sha(await readFile(row.archive))!==row.sha256)throw new Error('Archive identity drift: '+row.archive);if(!row.namespace&&_sha(await readFile(row.path))!==row.sha256)throw new Error('Active input drift: '+row.path);}}

/** @private Exercise actual local routes before a browser is allowed; compare every served byte with its frozen disk file. */
async function _http(origin,c){
 const routes=[['/tests/browser/cloudTemporal/temporal/regression.html','tests/browser/cloudTemporal/temporal/regression.html'],['/tests/browser/cloudTemporal/temporal/index.html','tests/browser/cloudTemporal/temporal/index.html'],['/dist/stageOneWorker.js',c.stage+'/stageOneWorker.js'],['/dist/fixtureRepair/sceneWorker.js',c.stage+'/fixtureRepair/sceneWorker.js']];
 for(const name of ['local_weather.png','turbulence.png','shape.bin','shape_detail.bin','stbn.bin','physicalLuts.json'])routes.push(['/dist/assets/'+name,c.stage+'/assets/'+name]);
 const results=[];for(const [route,file] of routes){const response=await fetch(origin+route,{signal:AbortSignal.timeout(10000)});if(!response.ok)throw new Error('Local HTTP '+response.status+': '+route);const bytes=new Uint8Array(await response.arrayBuffer()),sha256=_sha(bytes);if(sha256!==_sha(await readFile(file)))throw new Error('Served identity mismatch: '+route);results.push({route,sha256,bytes:bytes.length});}return results;
}

/** @private Reserve exactly one launch, preserve both sequential Worker results, and always close native owners. */
async function _run(c,closureBytes,authorization){
 const directory=c.artifacts+'/run-'+new Date().toISOString().replaceAll(':','-').replaceAll('.','-');await mkdir(directory,{recursive:true});
 const report={status:'preflight',errors:[],workers:[],screenshots:[],authorization,closureSHA:_sha(closureBytes)},workerClosures=[];let server,context,watchdog,timedOut=false,reserved=false;
 try{
  await writeFile(directory+'/executionClosure.json',closureBytes);
  report.host=JSON.parse(execFileSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File','tools/cloudTemporal/hostPreflight.ps1','-TaskPid',String(process.pid)],{encoding:'utf8',windowsHide:true}));
  if(report.host.oldTaskProcesses.length)throw new Error('Another cloud temporal native process exists.');
  // This new runner is outside the old host helper's path matcher. Only inspect this exact task command.
  const active=execFileSync('powershell.exe',['-NoProfile','-Command',"@(Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'acceptanceNative\\.mjs.+run' } | Select-Object -ExpandProperty ProcessId) | ConvertTo-Json -Compress"],{encoding:'utf8',windowsHide:true}).trim();
  if(active){const value=JSON.parse(active);if((Array.isArray(value)?value:[value]).some(pid=>pid!==process.pid))throw new Error('Duplicate acceptance runner.');}
  server=await startServer('127.0.0.1',0,path.resolve(c.stage));report.http=await _http(server.url,c);
  const gpu=execFileSync('nvidia-smi',['--query-gpu=timestamp,index,name,utilization.gpu,memory.used,memory.total','--format=csv,noheader,nounits'],{encoding:'utf8',windowsHide:true});report.gpuPreflight=gpu;
  const utilization=gpu.trim().split('\n').map(row=>Number(row.split(',')[3]));if(utilization.some(value=>!Number.isFinite(value)))throw new Error('Unreadable GPU utilization.');
  if(utilization.some(value=>value>=c.gpuBlockPercent)){report.status='blocked';throw new Error('Whole-card GPU >=60%; no launch or polling.');}
  // Exclusive reservation persists after success, failure or interruption; it is never automatically reset.
  await mkdir(c.artifacts+'/launchReservation');reserved=true;
  await writeFile(c.artifacts+'/launchReservation/launch.json',JSON.stringify({directory,pid:process.pid,startedAt:new Date().toISOString(),deadlineMs:c.deadlineMs,authorization},null,2));
  report.status='running';await _json(directory+'/results.json',report);
  watchdog=setTimeout(()=>{timedOut=true;report.errors.push('Native deadline exceeded');if(context)void context.close().catch(error=>report.errors.push(error.message));},c.deadlineMs);
  const {chromium}=await import('playwright-core');
  context=await chromium.launchPersistentContext(path.resolve(c.stage+'/acceptanceProfile'),{executablePath:c.browserExecutable,headless:true,viewport:{width:600,height:620},timeout:30000,args:['--cloud-temporal-run=temporal-acceptance'],downloadsPath:path.resolve(c.stage+'/acceptanceDownloads')});
  if(timedOut)throw new Error('Deadline elapsed during browser startup.');
  report.browserVersion=context.browser().version();
  await context.route('**/*',route=>new URL(route.request().url()).origin===server.url?route.continue():route.abort());
  const page=context.pages()[0]??await context.newPage();page.setDefaultTimeout(c.deadlineMs);
  page.on('pageerror',error=>report.errors.push(error.message));
  page.on('worker',worker=>{const record={url:worker.url(),openedAt:Date.now()};report.workers.push(record);workerClosures.push(new Promise(resolve=>worker.on('close',()=>{record.closedAt=Date.now();resolve();})));});
  await page.goto(server.url+'/tests/browser/cloudTemporal/temporal/regression.html');await page.evaluate(()=>window.startReviewedRegression());
  const pngs=[];let regression;
  for(;;){const event=await page.evaluate(()=>window.nextEvent());if(!event.captureReady){regression=event;break;}
   await page.evaluate(event=>{document.querySelector('#label').textContent='云时域前置22案例 / '+event.mode+' / '+event.pose+' / 组件，非性能测试';},event);
   const index=report.screenshots.length;await page.screenshot({path:directory+'/regression-'+index+'.png'});const png=await page.locator('canvas').screenshot({path:directory+'/canvas-'+index+'.png'});pngs.push(png.toString('base64'));report.screenshots.push({index,mode:event.mode,sha256:_sha(png)});await page.evaluate(()=>window.captureDone());
  }
  await _json(directory+'/regressionRaw.json',regression);if(regression.error)throw new Error(regression.error);await workerClosures[0];
  report.regression=compare(regression.result,c.thresholds);
  if(!report.regression.passed||regression.result.revision4Regression?.maximumDifference!==0||regression.result.revision4Regression?.cases!==22)throw new Error('Original 22-case numerical regression failed.');
  report.png=await page.evaluate(async images=>{const planes=[];for(const base64 of images){const image=new Image();image.src='data:image/png;base64,'+base64;await image.decode();const canvas=document.createElement('canvas');canvas.width=image.width;canvas.height=image.height;const ctx=canvas.getContext('2d');ctx.drawImage(image,0,0);planes.push(ctx.getImageData(0,0,canvas.width,canvas.height).data);}let maximum=0;for(let j=1;j<planes.length;j++){if(planes[j].length!==planes[0].length)throw new Error('PNG extent mismatch');for(let i=0;i<planes[0].length;i++)maximum=Math.max(maximum,Math.abs(planes[0][i]-planes[j][i]));}return {count:planes.length,maximum};},pngs);
  if(report.png.count!==3||report.png.maximum>c.thresholds.pngByte)throw new Error('Regression compositor PNG mismatch.');
  await _json(directory+'/results.json',report);
  await page.goto(server.url+'/tests/browser/cloudTemporal/temporal/index.html');await page.evaluate(()=>window.startReviewedFixture());
  const temporal=await page.evaluate(()=>window.fixtureResult);await _json(directory+'/temporalRaw.json',temporal);if(temporal.error)throw new Error(temporal.error);await workerClosures[1];
  const result=temporal.result;report.temporal={cases:result.cases.length,fragmentControls:result.resolveFragmentControls.length,stable:result.stable,cleanup:result.cleanup,errors:result.errors};
  if(result.status!=='executed'||result.cases.length!==c.temporalCases||result.resolveFragmentControls.length!==6||result.stable.after.submits-result.stable.before.submits!==64||result.cleanup.failures.length||result.errors.length||report.errors.length||report.workers.length!==2||report.workers.some(worker=>!worker.closedAt))throw new Error('Temporal controls, real 64-frame submission, lifecycle or actual Worker closure failed.');
  await page.screenshot({path:directory+'/temporal-component.png'});if(timedOut)throw new Error('Native deadline exceeded.');report.status='passed';
 }catch(error){if(report.status!=='blocked')report.status='failed';report.failure=error.stack??String(error);}
 finally{
  if(watchdog)clearTimeout(watchdog);
  try{if(context)await context.close();}catch(error){report.errors.push('Browser cleanup: '+error.message);report.status='failed';}
  try{if(server)await closeServer(server.server);}catch(error){report.errors.push('Server cleanup: '+error.message);report.status='failed';}
  report.reserved=reserved;report.retainedBytes=await _owned();if(report.retainedBytes>c.maximumRetainedBytes){report.errors.push('Task retained bytes exceed 512MiB');report.status='failed';}
  report.finishedAt=new Date().toISOString();await _json(directory+'/results.json',report);console.log(directory+'/results.json');
 }
 if(report.status!=='passed')throw new Error(report.failure??report.errors.join('\n'));return report;
}

/** @private Preserve nonfinite diagnostics explicitly instead of silently turning them into JSON null. */
async function _json(file,value){await writeFile(file,JSON.stringify(value,(_key,item)=>typeof item==='number'&&!Number.isFinite(item)?String(item):item,2)+'\n');}
/** @private Hash exact bytes; no source normalization. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
/** @private Count named task trees recursively without copying, deleting or scanning unrelated roots. */
async function _owned(){let total=0;for(const root of roots)total+=await _bytes(root);return total;}
/** @private Each recursive call descends one owned directory; file sizes return into the parent total. */
async function _bytes(folder){let total=0;for(const entry of await readdir(folder,{withFileTypes:true})){const file=folder+'/'+entry.name;total+=entry.isDirectory()?await _bytes(file):(await stat(file)).size;}return total;}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))await main(process.argv[2]??'tools/cloudTemporal/temporal/acceptanceConfig.json',process.argv[3]??'check');
