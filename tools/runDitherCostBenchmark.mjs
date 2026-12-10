import assert from 'node:assert/strict';
import {writeFile,mkdir,readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {readProjectConfig,startServer,closeServer} from './projectTools.mjs';
import {readPrimaryDisplayMode} from './performance/readPrimaryDisplayMode.mjs';
import {verifyUnrealSdrAcceptance} from './runUnrealSdrAcceptance.mjs';
const exec=promisify(execFile);

/** Measure complete production/frozen UE shaders once, then run the retained native correctness/lifetime gate.
 * Modification: Codex,2026-11-07 — replace the simplified shader/main-GPU fixture with actual product code in Workers.
 * @param {string} outputDirectory Independent retained directory for this single approved cost run.
 * @returns {Promise<void>} Source-bound timings, native correctness results and failures; never reruns a spent budget.
 * @throws {Error} Source mismatch, spent budget, native failure or watchdog expiry.
 */
async function main(outputDirectory){
 const project=await readProjectConfig('tools/projectConfig.json'),display=await readPrimaryDisplayMode();
 const budgetPath='artifacts/migration/blueNoiseDither/budget.json',budget=JSON.parse(await readFile(budgetPath,'utf8'));
 assert.equal(budget.runRecords?.cost,undefined,'Cost budget already spent');
 const gpu=await exec('C:/Windows/System32/nvidia-smi.exe',['--query-gpu=utilization.gpu,memory.used','--format=csv,noheader,nounits'],{windowsHide:true}),[entryGpuPercent,entryMemoryMiB]=gpu.stdout.trim().split(',').map(Number);
 assert.ok(entryGpuPercent<60,'Whole-card GPU busy; cost budget not consumed: '+entryGpuPercent);
 await mkdir(outputDirectory,{recursive:true});
 const report={status:'running',startedAt:new Date().toISOString(),pid:process.pid,display,entryGpuPercent,entryMemoryMiB,progress:[],errors:[]};
 budget.runsUsed++;budget.runRecords??={};budget.runRecords.cost={status:'running',startedAt:report.startedAt,pid:process.pid,outputDirectory};
 await writeFile(budgetPath,JSON.stringify(budget,null,2)+'\n');
 let host,browser,watchdog;
 try{
  const built=await build({entryPoints:{'ditherCost/worker':'tests/browser/ditherCost/worker.ts','unrealSdr/worker':'tests/browser/unrealSdr/worker.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',metafile:true,loader:{'.wgsl':'text'}});
  await mkdir('.tmp/.build/browserTests/unrealSdr',{recursive:true});await writeFile('.tmp/.build/browserTests/unrealSdr/fixtures.json',await readFile('tests/fixtures/unrealSdr/fixtures.json'));
  const metadata=JSON.parse(await readFile(project.build.metadataPath,'utf8')),files=new Map();await mkdir(resolve(outputDirectory,'sourceStore'),{recursive:true});
  for(const row of [...metadata.sources,...metadata.outputs]){const bytes=await readFile(row.path),sha256=createHash('sha256').update(bytes).digest('hex');assert.equal(sha256,row.sha256,row.path);files.set(row.path,sha256);await writeFile(resolve(outputDirectory,'sourceStore',sha256),bytes);}
  for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),'tools/runDitherCostBenchmark.mjs','tools/runUnrealSdrAcceptance.mjs','tests/browser/ditherCost/index.html','tests/fixtures/unrealSdr/fixtures.json','artifacts/migration/blueNoiseDither/plan.md']){const bytes=await readFile(path),sha256=createHash('sha256').update(bytes).digest('hex');files.set(path,sha256);await writeFile(resolve(outputDirectory,'sourceStore',sha256),bytes);}
  await writeFile(resolve(outputDirectory,'sourceManifest.json'),JSON.stringify({files:[...files].map(([path,sha256])=>({path,sha256})),testMetafile:built.metafile},null,2)+'\n');
  host=await startServer('127.0.0.1',0);browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:false,args:['--enable-unsafe-webgpu']});
  watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},180000);
  const page=await browser.newPage({viewport:null});page.on('pageerror',error=>report.errors.push(error.message));page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});
  const session=await browser.newBrowserCDPSession(),target=(await(await page.context().newCDPSession(page)).send('Target.getTargetInfo')).targetInfo,window=await session.send('Browser.getWindowForTarget',{targetId:target.targetId});await session.send('Browser.setWindowBounds',{windowId:window.windowId,bounds:{windowState:'fullscreen'}});
  await page.goto(host.url+'/tests/browser/ditherCost/index.html');await page.waitForFunction(()=>window.startCost!==undefined);
  report.result=await page.evaluate(({physicalWidth,physicalHeight})=>window.startCost(physicalWidth,physicalHeight),display);
  assert.equal(report.result.status,'completed');assert.deepEqual(report.result.errors,[]);assert.deepEqual(report.result.final,{textures:0,buffers:0,registry:0});assert.equal(/swiftshader|software|warp/i.test(JSON.stringify(report.result.adapter)),false);
  // Retain GPU timings even if the subsequent independent correctness gate fails.
  await writeFile(resolve(outputDirectory,'timing.json'),JSON.stringify(report.result,null,2)+'\n');
  await page.goto(host.url+'/tests/browser/unrealSdr/index.html');
  await page.exposeFunction('recordUnrealProgress',item=>{report.progress.push(item);console.log('Native gate: '+item.stage);});
  report.native=await page.evaluate(()=>new Promise((resolve,reject)=>{const canvas=document.querySelector('canvas').transferControlToOffscreen(),worker=new Worker('/testAssets/unrealSdr/worker.js',{type:'module'});worker.onmessage=event=>{if(event.data.type==='progress'){void window.recordUnrealProgress(event.data);return;}worker.terminate();event.data.type==='failure'?reject(new Error(event.data.message)):resolve(event.data.result);};worker.onerror=event=>{worker.terminate();reject(new Error(event.message));};worker.postMessage({canvas},[canvas]);}));
  verifyUnrealSdrAcceptance(report.native,report.errors);assert.notEqual(report.watchdogExpired,true);report.status='completed';
 }catch(error){report.status='failed';report.failure=String(error.stack??error);process.exitCode=1;}
 finally{if(watchdog!==undefined)clearTimeout(watchdog);if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);report.finishedAt=new Date().toISOString();await writeFile(resolve(outputDirectory,'results.json'),JSON.stringify(report,null,2)+'\n');budget.runRecords.cost.status=report.status;await writeFile(budgetPath,JSON.stringify(budget,null,2)+'\n');console.log(JSON.stringify({status:report.status,timing:report.result?.medianMsPerPass,failure:report.failure,outputDirectory}));}
}
try{await main(process.argv[2]??'artifacts/migration/blueNoiseDither/cost');}catch(error){console.error(error);process.exitCode=1;}
