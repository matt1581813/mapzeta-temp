import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {copyFile,mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve,dirname} from 'node:path';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {projectRoot,readProjectConfig,startServer,closeServer} from './projectTools.mjs';

/** @private Hash retained evidence. @param {Uint8Array} bytes Actual bytes. @returns {string} SHA256. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
/** @private Read one actual compositor pixel after a settled native phase.
 * @param {import('playwright-core').Page} page Real fixture. @param {string} path Retained PNG.
 * @returns {Promise<{rgba:number[],sha256:string}>} Center pixel and complete image identity. @throws {Error} Screenshot/readback failure.
 */
async function _pixel(page,path){const bytes=await page.locator('canvas').screenshot({path});const rgba=await page.evaluate(async value=>{const image=new Image();image.src='data:image/png;base64,'+value;await image.decode();const canvas=new OffscreenCanvas(image.width,image.height),context=canvas.getContext('2d');context.drawImage(image,0,0);return Array.from(context.getImageData(128,128,1,1).data);},bytes.toString('base64'));return {rgba,sha256:_sha(bytes)};}

/** Reproduce layout-dependent color using the actual production surface renderer and fixed identical texels.
 * @param {string} configPath One-run input/UNORM tolerance/readiness limits.
 * @returns {Promise<void>} Retained real native phases and teardown before the precision assertion is evaluated.
 * @throws {Error} Native error,source drift,budget reuse or color error exceeding the original two-level bound.
 */
export async function main(configPath){
 const config=JSON.parse(await readFile(configPath,'utf8')),project=await readProjectConfig('tools/projectConfig.json');assert.equal(config.nativeRunBudget,1);assert.equal(config.maximumColorDifference,2);
 const budgetPath=resolve(projectRoot,config.budgetPath??'artifacts/migration/imageryBatchPrecision/budget.json');let previous;
 try{previous=JSON.parse(await readFile(budgetPath,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}
 assert.equal(previous?.browserLaunchAttempts??0,0,'The frozen one-run precision diagnostic is terminal;do not automatically repeat it');
 const id=new Date().toISOString().replaceAll(':','-').replaceAll('.','-'),output=resolve(projectRoot,config.outputDirectory,id);await mkdir(output,{recursive:true});
 const report={status:'preparing',output,phases:[],errors:[]};let host,browser,watchdog,browserLaunchAttempts=0;
 try{
  const baseline=JSON.parse(await readFile(config.productBaseline,'utf8')),product=baseline.files.filter(file=>file.path.startsWith('src/')||file.path.startsWith('packages/cesiumCore/'));for(const file of product)assert.equal(_sha(await readFile(file.path)),file.sha256,file.path);report.productInputs=product.length;
  const built=await build({absWorkingDir:projectRoot,entryPoints:{'imageryBatchPrecision/worker':'tests/browser/imageryBatchPrecision/worker.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true,logLevel:'warning'}),sources=[];
  for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),configPath,'tools/runImageryBatchPrecision.mjs','tests/browser/imageryBatchPrecision/index.html',config.planPath??'artifacts/migration/imageryBatchPrecision/plan.md','package-lock.json'])sources.push({path,sha256:_sha(await readFile(path))});
  await writeFile(resolve(output,'testBuildMetadata.json'),JSON.stringify({sources,metafile:built.metafile},null,2)+'\n');
  for(const path of Object.keys(built.metafile.outputs)){const target=resolve(output,'runtimeArchive',path.split('/').at(-1));await mkdir(dirname(target),{recursive:true});await copyFile(path,target);}
  for(const path of [configPath,'tools/runImageryBatchPrecision.mjs','tests/browser/imageryBatchPrecision/index.html','tests/browser/imageryBatchPrecision/worker.ts']){const target=resolve(output,'inputSnapshot',path);await mkdir(dirname(target),{recursive:true});await copyFile(path,target);}
  host=await startServer('127.0.0.1',0);browserLaunchAttempts=1;await writeFile(budgetPath,JSON.stringify({status:'launching',browserLaunchAttempts,output,configSha256:_sha(await readFile(configPath))},null,2)+'\n');
  browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.timeoutMs*4);
  const page=await browser.newPage();page.setDefaultTimeout(config.timeoutMs);page.on('pageerror',error=>report.errors.push(error.message));page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});let closedResolve;const closed=new Promise(resolveClosed=>{closedResolve=resolveClosed;});
  page.on('worker',worker=>{report.worker={url:worker.url(),closed:false};worker.once('close',()=>{report.worker.closed=true;closedResolve();});});
  await page.goto(host.url+'/tests/browser/imageryBatchPrecision/index.html?case='+encodeURIComponent(config.case??'gray'));
  for(const name of ['dense','split','restored']){await page.waitForFunction(expected=>window.result!==undefined||window.phase?.name===expected,name);const phase=await page.evaluate(()=>({phase:window.phase,result:window.result}));assert.equal(phase.result,undefined,phase.result?.failure);report.phases.push({...phase.phase,...await _pixel(page,resolve(output,name+'.png'))});await page.evaluate(()=>worker.postMessage({type:'continue'}));}
  await page.waitForFunction(()=>window.result!==undefined);report.native=await page.evaluate(()=>window.result);assert.equal(report.native.status,'passed_native_execution',report.native.failure);
  let closeTimer;try{await Promise.race([closed,new Promise((_,reject)=>{closeTimer=setTimeout(()=>reject(new Error('Actual component Worker did not close')),5000);})]);}finally{clearTimeout(closeTimer);}
  assert.equal(report.worker.closed,true);assert.deepEqual(report.native.resources,{buffers:0,textures:0,registry:0});assert.equal(report.native.frames,report.native.submits);assert.deepEqual(report.native.errors,[]);assert.deepEqual(report.errors,[]);
  for(const file of product)assert.equal(_sha(await readFile(file.path)),file.sha256,file.path);for(const file of sources)assert.equal(_sha(await readFile(file.path)),file.sha256,file.path);
  assert.equal(report.phases[0].commands,1);assert.ok(report.phases[1].commands>1);assert.equal(report.phases[0].sha256,report.phases[2].sha256);
  report.colorDifference=report.phases[0].rgba.map((value,index)=>Math.abs(value-report.phases[1].rgba[index]));report.maximumColorDifference=Math.max(...report.colorDifference);report.nativeAndCleanupPassed=true;
  assert.ok(report.maximumColorDifference<=config.maximumColorDifference,`Identical ordered texels differ across native batching: dense=${report.phases[0].rgba},split=${report.phases[1].rgba},maximum=${report.maximumColorDifference},originalBound=${config.maximumColorDifference}`);
  report.status='passed';
 }catch(error){report.status='failed';report.failure=error.stack??String(error);throw error;}
 finally{clearTimeout(watchdog);await writeFile(resolve(output,'results.json'),JSON.stringify(report,null,2)+'\n');await writeFile(budgetPath,JSON.stringify({status:'terminal_'+report.status,browserLaunchAttempts,actualWorkerStarted:report.worker!==undefined,output,automaticRepeatAllowed:false},null,2)+'\n');if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);console.log(`Imagery batch precision ${report.status}: ${output}`);}
}
try{await main(process.argv[2]??'tools/imageryBatchPrecisionConfig.json');}catch(error){console.error(error);process.exitCode=1;}
