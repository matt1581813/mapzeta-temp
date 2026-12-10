import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawn,execFile} from 'node:child_process';
import {createWriteStream} from 'node:fs';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {finished} from 'node:stream/promises';
import {dirname} from 'node:path';
import {promisify} from 'node:util';
import {projectRoot} from './projectTools.mjs';
const exec=promisify(execFile);

/** @private Hash exact retained input bytes. @param {Uint8Array} bytes Original bytes. @returns {string} SHA256. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
/** @private Persist the current finite-run boundary. @param {string} path Destination. @param {unknown} record Actual facts. @returns {Promise<void>} Saved JSON. @throws Filesystem failure. */
async function _json(path,record){await writeFile(path,JSON.stringify(record,null,2)+'\n');}
/** @private Verify the one frozen source/tool cohort before and after each independent child.
 * @param {object[]} files Original path/SHA records. @returns {Promise<void>} All inputs unchanged. @throws Source drift.
 */
async function _verify(files){for(const file of files)assert.equal(_sha(await readFile(file.path)),file.sha256,file.path);}

/** Run exactly two current-source performance workloads,retaining failed runs and waiting only before unstarted work.
 * @param {string} configPath Current source checkpoint,immutable plan,two scene configurations and single-attempt limits.
 * @returns {Promise<void>} Host PID/log/progress and actual per-run results;does not assert performance acceptance.
 * @throws Frozen-input/process/protocol failure;never retries a consumed run or silently restarts lost running work.
 */
export async function main(configPath){
 const c=JSON.parse(await readFile(configPath,'utf8'));assert.equal(c.maximumRuns,2);assert.deepEqual(c.runs.map(run=>run.id),['twenty','hundred']);await mkdir(dirname(c.progress),{recursive:true});let progress,frozen;
 try{progress=JSON.parse(await readFile(c.progress,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}
 if(progress!==undefined){assert.ok(!progress.active,'A recorded active child must be audited by its actual PID before continuing');frozen=JSON.parse(await readFile(c.frozenInputs,'utf8'));await _verify(frozen.files);if(progress.runs.every(run=>run.status==='completed'||run.status==='failed')){console.log('Current performance budget already terminal;no new runs');return;}}
 else{
  const baseline=JSON.parse(await readFile(c.productBaseline,'utf8')),product=baseline.files.filter(file=>file.path.startsWith('src/')||file.path.startsWith('packages/cesiumCore/'));assert.equal(product.length,c.productFileCount);await _verify(product);
  const paths=[configPath,c.plan,c.runner,'tools/runRendererPerformanceRound2.mjs','tools/projectTools.mjs','tools/projectConfig.json','tools/performance/summarizePerformance.mjs','tools/performance/NativePerformanceObserver.mjs','tools/performance/NetworkProtocolObserver.mjs','tools/performance/analyzePerformanceTrace.mjs','tools/performance/performanceStatistics.mjs','tests/browser/performance/index.html','tests/browser/performance/createRandomMotionPlan.mjs','tests/browser/performance/sceneWorker.ts','tests/browser/performance/randomSceneWorker.ts',...c.runs.map(run=>run.configuration)],files=product.map(file=>({path:file.path,sha256:file.sha256}));
  for(const path of paths)files.push({path,sha256:_sha(await readFile(path))});frozen={at:new Date().toISOString(),baseline:c.productBaseline,baselineSha256:_sha(await readFile(c.productBaseline)),files};await _json(c.frozenInputs,frozen);progress={status:'prepared',pid:process.pid,configuration:configPath,runs:c.runs.map(run=>({id:run.id,status:'unstarted',attempts:0})),active:null};await _json(c.progress,progress);
 }
 for(const run of c.runs){const row=progress.runs.find(item=>item.id===run.id);if(row.status==='completed'||row.status==='failed')continue;assert.equal(row.attempts,0);await _verify(frozen.files);
  const {stdout}=await exec('C:/Windows/System32/nvidia-smi.exe',['--query-gpu=utilization.gpu,memory.used','--format=csv,noheader,nounits'],{windowsHide:true}),values=stdout.trim().split(',').map(Number);row.entryGpu={at:new Date().toISOString(),gpuPercent:values[0],usedMiB:values[1]};if(values[0]>=c.entryGpuLimit){row.status='waitingForGpu';progress.status='waitingForGpu';progress.pid=process.pid;await _json(c.progress,progress);console.log('Current performance waits for GPU before '+run.id+';no attempt consumed');return;}
  row.attempts=1;row.status='running';row.startedAt=new Date().toISOString();progress.status='running';progress.pid=process.pid;
  const stdoutStream=createWriteStream(run.logPrefix+'.stdout.log',{flags:'wx'}),stderrStream=createWriteStream(run.logPrefix+'.stderr.log',{flags:'wx'}),child=spawn(process.execPath,[c.runner,run.configuration],{cwd:projectRoot,windowsHide:true,stdio:['ignore','pipe','pipe']});row.pid=child.pid;progress.active={id:run.id,pid:child.pid,configuration:run.configuration,stdout:run.logPrefix+'.stdout.log',stderr:run.logPrefix+'.stderr.log',startedAt:row.startedAt};child.stdout.pipe(stdoutStream);child.stderr.pipe(stderrStream);const completion=new Promise((resolveExit,rejectExit)=>{child.once('error',rejectExit);child.once('close',(code,signal)=>resolveExit({code,signal}));});const watchdog=setTimeout(()=>{row.hostWatchdogExpired=true;child.kill();},run.maximumRunnerMs);
  await _json(c.progress,progress);console.log('Started current performance '+run.id+' PID '+child.pid);
  try{
   row.exit=await completion;await Promise.all([finished(stdoutStream),finished(stderrStream)]);const log=await readFile(run.logPrefix+'.stdout.log','utf8'),path=log.match(/Random motion performance: ([^\r\n]+)/)?.[1];assert.ok(path,'Actual runner did not publish its result path');row.result=path.replaceAll('\\','/').replace(projectRoot.replaceAll('\\','/')+'/','');const result=JSON.parse(await readFile(row.result,'utf8'));row.resultStatus=result.status;row.status=row.exit.code===0&&result.status==='completed'?'completed':'failed';row.failure=result.failure??result.traceError??result.analysisError;if(row.hostWatchdogExpired)row.status='failed';
  }catch(error){row.status='failed';row.failure=error.stack??String(error);}
  finally{clearTimeout(watchdog);row.finishedAt=new Date().toISOString();progress.active=null;await _json(c.progress,progress);}
  await _verify(frozen.files);console.log('Current performance '+run.id+' '+row.status+';next original workload remains independent');
 }
 progress.status=progress.runs.every(run=>run.status==='completed')?'completed':'completed_with_failures';progress.finishedAt=new Date().toISOString();await _json(c.progress,progress);console.log('Current performance finite budget '+progress.status);if(progress.status!=='completed')process.exitCode=1;
}
try{await main(process.argv[2]??'tools/currentRendererPerformanceAcceptanceConfig.json');}catch(error){console.error(error);process.exitCode=1;}
