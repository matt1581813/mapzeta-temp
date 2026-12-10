import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile,copyFile,mkdir} from 'node:fs/promises';
import {dirname,resolve,basename} from 'node:path';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {projectRoot,readProjectConfig,startServer,closeServer} from './projectTools.mjs';
import {startWholeCardTelemetry} from './performance/startWholeCardTelemetry.mjs';

/** @private Retain exact input identity. @param {Uint8Array} bytes Actual contents. @returns {string} SHA256. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
/** @private Save one complete evidence boundary. @param {string} path Destination. @param {unknown} value Actual record. @returns {Promise<void>} Written JSON. */
async function _json(path,value){await writeFile(path,JSON.stringify(value,null,2)+'\n');}

/** Verify the diagnostic against actual texture/array/mip/UBO bytes and the original Scene submission contract.
 * @param {string} configPath New selfcheck's bounded startup/GPU/readiness limits and accepted product source manifest.
 * @returns {Promise<void>} Native exact-byte,submit/failure/retry,actual canvas and cleanup evidence;no production/performance acceptance.
 * @throws {Error} Source drift,exhausted startup budget,real native failure or false byte/lifetime result;failures remain archived.
 */
export async function main(configPath){
 const c=JSON.parse(await readFile(configPath,'utf8')),project=await readProjectConfig('tools/projectConfig.json'),budgetPath=resolve(projectRoot,c.budgetPath);let budget;
 try{budget=JSON.parse(await readFile(budgetPath,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}
 assert.ok(budget?.status!=='passed','This selfcheck already passed;do not add samples');assert.ok((budget?.browserLaunchAttempts??0)<c.maximumStartupAttempts,'Selfcheck startup budget exhausted');
 if((budget?.browserLaunchAttempts??0)!==0)assert.equal(budget.status,'failed_before_valid_data','Only an explicitly recorded probe startup failure may consume the single correction opportunity');
 const id=new Date().toISOString().replaceAll(':','-').replaceAll('.','-'),output=resolve(projectRoot,c.outputDirectory,id);await mkdir(output,{recursive:true});
 const report={status:'preparing',output,scope:'Actual native fingerprint tool selfcheck only;not whole Scene or performance acceptance',errors:[],phases:[]};let host,browser,watchdog,monitor,launches=budget?.browserLaunchAttempts??0;
 try{
  const baseline=JSON.parse(await readFile(c.productBaseline,'utf8')),product=baseline.files.filter(file=>file.path.startsWith('src/')||file.path.startsWith('packages/cesiumCore/'));for(const file of product)assert.equal(_sha(await readFile(file.path)),file.sha256,file.path);report.productInputs=product.length;assert.equal(product.length,492);
  await copyFile(project.build.metadataPath,resolve(output,'buildMetadata.json'));
  const built=await build({absWorkingDir:projectRoot,entryPoints:{'imagerySourceIdentity/selfcheckWorker':'tests/browser/imagerySourceIdentity/selfcheckWorker.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true,logLevel:'warning'}),sources=[];
  for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),configPath,'tools/runImagerySourceIdentitySelfcheck.mjs','tests/browser/imagerySourceIdentity/index.html','artifacts/migration/imagerySourceIdentity/plan.md','package-lock.json'])sources.push({path,sha256:_sha(await readFile(path))});await _json(resolve(output,'testBuildMetadata.json'),{sources,metafile:built.metafile});
  for(const path of Object.keys(built.metafile.outputs)){const target=resolve(output,'runtimeArchive',basename(path));await mkdir(dirname(target),{recursive:true});await copyFile(path,target);}
  for(const path of ['tests/browser/imagerySourceIdentity/selfcheckWorker.ts','tests/browser/imagerySourceIdentity/GpuTextureFingerprint.ts','tests/browser/imagerySourceIdentity/shaders/fingerprintTexture2d.wgsl','tests/browser/imagerySourceIdentity/shaders/fingerprintTextureArray.wgsl','tests/browser/imagerySourceIdentity/shaders/fingerprintUniform.wgsl',configPath,'tools/runImagerySourceIdentitySelfcheck.mjs','tests/browser/imagerySourceIdentity/index.html']){const target=resolve(output,'inputSnapshot',path);await mkdir(dirname(target),{recursive:true});await copyFile(path,target);}
  monitor=startWholeCardTelemetry();await monitor.ready;report.entryGpu=monitor.rows.at(-1);monitor.child.kill();report.telemetryExit=await monitor.done;monitor=undefined;
  if(report.entryGpu.gpuPercent>=c.entryGpuLimit){report.status='waitingForGpu';return;}
  host=await startServer('127.0.0.1',0);launches++;await _json(budgetPath,{status:'launching',browserLaunchAttempts:launches,output});
  browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},c.timeoutMs*3);
  const page=await browser.newPage({viewport:{width:640,height:480},deviceScaleFactor:1});page.setDefaultTimeout(c.timeoutMs);page.on('pageerror',error=>report.errors.push(error.message));page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});let resolveClosed;const closed=new Promise(resolve=>{resolveClosed=resolve;});
  page.on('worker',worker=>{report.worker={url:worker.url(),closed:false};worker.once('close',()=>{report.worker.closed=true;resolveClosed();});});
  await page.goto(host.url+'/tests/browser/imagerySourceIdentity/index.html');
  for(const name of ['first','recovered','restored']){await page.waitForFunction(expected=>window.result!==undefined||window.phase===expected,name);const state=await page.evaluate(()=>({result:window.result,phase:window.phase,stage:window.nativeStage}));report.nativeStage=state.stage;if(state.result!==undefined){report.actual=state.result;throw new Error(state.result.failure??'Native selfcheck ended before all milestones');}const bytes=await page.locator('canvas').screenshot({path:resolve(output,name+'.png')});report.phases.push({name,sha256:_sha(bytes)});await page.evaluate(()=>worker.postMessage({type:'continue'}));}
  await page.waitForFunction(()=>window.result!==undefined);report.actual=await page.evaluate(()=>window.result);assert.equal(report.actual.status,'passed',report.actual.failure);
  let closeTimer;try{await Promise.race([closed,new Promise((_,reject)=>{closeTimer=setTimeout(()=>reject(new Error('Actual selfcheck Worker did not close')),5000);})]);}finally{clearTimeout(closeTimer);}
  const actual=report.actual;assert.equal(actual.completionCalls,0);assert.ok(actual.arrayLayer>0);assert.equal(actual.arrayUsage&1,0);assert.equal(actual.byteRecords.length,10);assert.deepEqual(actual.resources,{buffers:0,textures:0,registry:0});assert.deepEqual(actual.errors,[]);assert.equal(actual.expectedErrors.length,1);assert.equal(actual.frames,actual.submits);
  assert.equal(actual.statistics.acceptedChunks,2);assert.equal(actual.statistics.failedChunks,1);assert.equal(actual.statistics.encodedChunks,3);assert.equal(actual.statistics.mapCount,2);assert.equal(actual.statistics.readBytes,26288);
  for(const observation of [actual.firstObservation,actual.recoveryObservation]){assert.equal(observation.compute.length,1);assert.ok(observation.compute[0].ended);assert.equal(observation.compute[0].workgroups.length,10);assert.equal(observation.encoders,observation.finishes);assert.equal(observation.submits.length,observation.renderPasses);assert.ok(observation.submits.every(submit=>submit.accepted&&submit.encoders.length===1));assert.ok(observation.submits.some(submit=>submit.encoders[0]===observation.compute[0].encoder));}
  assert.equal(actual.rejectionObservation.compute.length,1);assert.equal(actual.rejectionObservation.submits.length,1);assert.equal(actual.rejectionObservation.submits[0].accepted,false);assert.equal(report.worker.closed,true);assert.deepEqual(report.errors,[]);assert.equal(new Set(report.phases.map(phase=>phase.sha256)).size,1);
  for(const file of product)assert.equal(_sha(await readFile(file.path)),file.sha256,file.path);for(const file of sources)assert.equal(_sha(await readFile(file.path)),file.sha256,file.path);report.status='passed';
 }catch(error){report.status='failed';report.failure=error.stack??String(error);throw error;}
 finally{clearTimeout(watchdog);if(monitor!==undefined){monitor.child.kill();await monitor.done;}await _json(resolve(output,'results.json'),report);await _json(budgetPath,{status:report.status==='passed'?'passed':report.status==='waitingForGpu'?'waitingForGpu':report.nativeStage===undefined&&report.phases.length===0?'failed_before_valid_data':'terminal_failed',browserLaunchAttempts:launches,output,validNativeMilestones:report.phases.length,automaticReplayOfCompletedData:false});if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);console.log(`GPU input fingerprint selfcheck ${report.status}: ${output}`);}
}
try{await main(process.argv[2]??'tools/imagerySourceIdentitySelfcheckConfig.json');}catch(error){console.error(error);process.exitCode=1;}
