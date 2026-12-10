import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {startServer,closeServer} from '../projectTools.mjs';

/** Execute the one approved exact sampler-failure supplement inside the original six-launch budget.
 * @param {string} configPath Revision3 supplemental entry/kind and existing foundation budget configuration.
 * @returns {Promise<void>} Preserved descriptor/release/native ownership evidence;never runs the oracle or320-query matrix.
 * @throws {Error} Busy GPU,budget/source mismatch,native failure or lifecycle assertion failure.
 */
export async function main(configPath){
 const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..'),config=JSON.parse(await readFile(configPath,'utf8')),foundation=JSON.parse(await readFile(path.resolve(root,config.foundationConfig),'utf8')),artifact=path.join(root,'artifacts/migration/cloudWgslFoundation'),runId=new Date().toISOString().replaceAll(':','-').replaceAll('.','-'),directory=path.join(artifact,'native',runId),stage=path.resolve(root,foundation.stage);await mkdir(directory,{recursive:true});
 const telemetry=execFileSync('nvidia-smi',['--query-gpu=utilization.gpu,memory.used,memory.total','--format=csv,noheader,nounits'],{encoding:'utf8',windowsHide:true});await writeFile(path.join(directory,'gpuPreflight.txt'),telemetry);for(const row of telemetry.trim().split('\n'))if(Number(row.split(',')[0])>=60)throw new Error('GPU utilisation is at least60%;supplement not started.');
 const budgetPath=path.join(artifact,'nativeBudget.json'),budget=JSON.parse(await readFile(budgetPath,'utf8'));if(budget.launches.length>=6||budget.launches.some(row=>row.kind===config.kind)||config.maximumSupplementalLaunches!==1)throw new Error('Approved supplemental/global native budget exhausted.');
 const built=await build({absWorkingDir:root,entryPoints:{samplerFailureWorker:config.entry},outdir:stage,bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true,legalComments:'eof'}),folder=path.join(directory,'inputSnapshots'),store=path.join(artifact,'sourceStore');await mkdir(folder,{recursive:true});await mkdir(store,{recursive:true});
 const paths=[...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),configPath,path.resolve(root,config.foundationConfig),'tools/cloudWgslFoundation/runSamplerFailure.mjs','artifacts/migration/cloudForkReference/assetManifest.json'],sources=[];
 const stbnPath=path.join(stage,'assets/stbn.bin'),stbn=await readFile(stbnPath),expected=JSON.parse(await readFile(path.join(root,'artifacts/migration/cloudForkReference/assetManifest.json'),'utf8')).assets.find(row=>row.path==='core/stbn.bin');assert.equal(_sha(stbn),expected.sha256);assert.equal(stbn.length,expected.bytes);paths.push(stbnPath);
 for(const source of paths){const bytes=await readFile(path.resolve(root,source)),sha256=_sha(bytes);await writeFile(path.join(store,sha256),bytes);sources.push({path:path.relative(root,path.resolve(root,source)),bytes:bytes.length,sha256,store:'artifacts/migration/cloudWgslFoundation/sourceStore/'+sha256});}
 for(const source of [path.join(stage,'samplerFailureWorker.js'),configPath,'tools/cloudWgslFoundation/runSamplerFailure.mjs',config.entry])await writeFile(path.join(folder,path.basename(source)),await readFile(path.resolve(root,source)));await writeFile(path.join(folder,'sourceManifest.json'),JSON.stringify({sealedBeforeNative:true,sources,metafile:built.metafile},null,2)+'\n');
 const report={status:'running',revision:3,kind:config.kind,sources,errors:[]};budget.launches.push({runId,started:new Date().toISOString(),limitMs:120000,kind:config.kind});await writeFile(budgetPath,JSON.stringify(budget,null,2)+'\n');let host,browser,watchdog;
 try{
  host=await startServer('127.0.0.1',0,stage);browser=await chromium.launch({executablePath:foundation.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},120000);const page=await browser.newPage();page.on('pageerror',error=>report.errors.push(error.message));await page.goto(host.url+'/tests/browser/cloudWgslFoundation/index.html');
  const response=await page.evaluate(()=>new Promise((resolve,reject)=>{const canvas=document.createElement('canvas');canvas.width=canvas.height=8;document.body.append(canvas);const offscreen=canvas.transferControlToOffscreen(),worker=new Worker('/dist/samplerFailureWorker.js',{type:'module'});worker.onmessage=event=>{worker.terminate();canvas.remove();resolve(event.data);};worker.onerror=event=>{worker.terminate();canvas.remove();reject(new Error(event.message));};worker.postMessage({canvas:offscreen},[offscreen]);}));report.response=response;if(response.error)throw new Error(response.error);const actual=response.result;
  assert.equal(actual.rejected,true);assert.equal(actual.samplers.length,3);assert.equal(actual.samplers[0].descriptor.addressModeU,'clamp-to-edge');assert.equal(actual.samplers[0].descriptor.minFilter,'linear');assert.equal(actual.samplers[1].descriptor.addressModeU,'repeat');assert.equal(actual.samplers[1].descriptor.minFilter,'linear');assert.equal(actual.samplers[1].liveAtCreation,true);assert.equal(actual.samplers[2].descriptor.addressModeU,'repeat');assert.equal(actual.samplers[2].descriptor.minFilter,'nearest');assert.equal(actual.samplers[2].injected,true);assert.equal(actual.linearSampler.id,actual.samplers[1].resourceId);assert.equal(actual.linearSampler.liveAfterFailure,false);assert.equal(actual.linearSampler.nativeReferenceCleared,true);assert.ok(actual.releases.some(row=>row.id===actual.linearSampler.id&&row.liveBefore));assert.deepEqual(actual.after,actual.before);assert.deepEqual(actual.final,{textures:0,buffers:0,registry:0});assert.deepEqual(actual.errors,[]);assert.deepEqual(report.errors,[]);report.status='passed';
 }catch(error){report.status='failed';report.failure=error.stack??String(error);throw error;}
 finally{if(watchdog)clearTimeout(watchdog);await writeFile(path.join(directory,'results.json'),JSON.stringify(report,null,2)+'\n');if(browser)await browser.close();if(host)await closeServer(host.server);console.log(path.join(directory,'results.json'));}
}
/** @private @param {Uint8Array} bytes Exact source/input bytes. @returns {string} SHA256 identity. @throws On hash failure. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href)await main(path.resolve(process.argv[2]));
