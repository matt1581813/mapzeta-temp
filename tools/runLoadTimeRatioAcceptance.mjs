import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {projectRoot,readProjectConfig,startServer,closeServer} from './projectTools.mjs';
/** @private Query real source-built budget scalars only at explicit acceptance boundaries. */
async function _native(worker){return worker.evaluate(async()=>(await import('/testAssets/loadTimeRatio/sceneWorker.js')).getLoadTimeRatioState());}
/** @private Wait for actual terrain publication and subsequent real frames,never a timer-produced substitute. */
async function _ready(page){const until=Date.now()+15000;let state;while(Date.now()<until){state=await page.evaluate(()=>viewer.inspect());if(state.globe?.tilesLoaded&&state.globe.renderedTiles>0)return state;await delay(25);}throw Object.assign(new Error('Positive-ratio actual Globe loading did not converge'),{state});}
/** Verify public loading-window configuration reaches the real native budget without altering frame admission.
 * @param {string} configPath Existing browser and bounded host timeout settings.
 * @returns {Promise<void>} Source-bound public/probed native configuration,frame/lifecycle and rejection evidence.
 * @throws {Error} Actual build/runtime/numeric assertion failure after retaining available evidence.
 */
export async function main(configPath){
 const c=await readProjectConfig(configPath),output=resolve(projectRoot,'artifacts/migration/loadTimeRatio/browser',new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));await mkdir(resolve(output,'sourceStore'),{recursive:true});await writeFile(resolve(output,'buildMetadata.json'),await readFile(c.build.metadataPath));
 const report={status:'running',scope:'Public loading-window ratio;320x240 functional acceptance,not performance or automatic hardware tuning',runs:[],errors:[]};let host,browser,watchdog;
 try{
  const built=await build({absWorkingDir:projectRoot,entryPoints:{'loadTimeRatio/sceneWorker':'tests/browser/loadTimeRatio/sceneWorker.ts','loadTimeRatio/resourceWorker':'src/resource/resourceWorker.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true}),sources=[];
  for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),'tools/runLoadTimeRatioAcceptance.mjs','tests/browser/loadTimeRatio/index.html','package-lock.json']){const bytes=await readFile(path),sha256=createHash('sha256').update(bytes).digest('hex'),snapshot=resolve(output,'sourceStore',sha256);await writeFile(snapshot,bytes);sources.push({path,sha256,snapshot});}await writeFile(resolve(output,'testBuildMetadata.json'),JSON.stringify({sources,metafile:built.metafile},null,2)+'\n');
  host=await startServer('127.0.0.1',0);browser=await chromium.launch({executablePath:c.tests.browserExecutable,headless:false,args:['--enable-unsafe-webgpu']});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},c.tests.browserTimeoutMs*3);
  for(const probe of [false,true]){
   const row={probe};report.runs.push(row);const page=await browser.newPage({viewport:{width:320,height:240},deviceScaleFactor:1});page.on('pageerror',error=>report.errors.push(error.message));page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});await page.goto(host.url+'/tests/browser/loadTimeRatio/index.html');await page.waitForFunction(()=>window.initialize!==undefined);
   row.initial=await page.evaluate(probe=>initialize(probe),probe);assert.equal(row.initial.loadTimeRatio,.25);row.loaded=await _ready(page);
   const worker=page.workers().find(worker=>worker.url().endsWith('loadTimeRatio/sceneWorker.js'));
   if(probe){row.nativeInitial=await _native(worker);assert.equal(row.nativeInitial.budget.loadTimeRatio,.25);assert.ok(Math.abs(row.nativeInitial.deadline-104.16666666666667)<1e-10);}
   row.changed=await page.evaluate(()=>viewer.configureRenderLoop({enabled:true,targetFrameRate:60,loadTimeRatio:.75}));assert.equal(row.changed.loadTimeRatio,.75);
   if(probe){row.nativeChanged=await _native(worker);assert.equal(row.nativeChanged.budget.loadTimeRatio,.75);assert.equal(row.nativeChanged.deadline,112.5);}
   row.omitted=await page.evaluate(async()=>{const paused=await viewer.configureRenderLoop({enabled:false,targetFrameRate:60});return {paused,resumed:await viewer.configureRenderLoop({enabled:true,targetFrameRate:60})};});assert.equal(row.omitted.paused.loadTimeRatio,.75);assert.equal(row.omitted.resumed.loadTimeRatio,.75);
   row.zero=await page.evaluate(()=>viewer.configureRenderLoop({enabled:true,targetFrameRate:60,loadTimeRatio:0}));await delay(180);row.zeroLater=await page.evaluate(()=>viewer.inspect());assert.equal(row.zeroLater.loadTimeRatio,0);assert.ok(row.zeroLater.frameSerial>row.zero.frameSerial);
   if(probe){row.nativeZero=await _native(worker);assert.equal(row.nativeZero.deadline,100);}
   row.full=await page.evaluate(()=>viewer.configureRenderLoop({enabled:true,targetFrameRate:60,loadTimeRatio:1}));assert.equal(row.full.loadTimeRatio,1);
   row.invalid=await page.evaluate(async()=>{const before=await viewer.inspect(),workers=workerCount,failures=[];for(const ratio of [-.1,1.1,NaN,Infinity,null,'0.5']){try{await viewer.configureRenderLoop({enabled:true,targetFrameRate:60,loadTimeRatio:ratio});}catch(error){failures.push(error.message);}}let invalidCreation=false;try{await mapzeta.Viewer.create('stage',{rendering:{loadTimeRatio:-1}});}catch{invalidCreation=true;}return {before,after:await viewer.inspect(),workers,newWorkers:workerCount-workers,failures,invalidCreation,canvases:document.querySelectorAll('canvas').length};});assert.equal(row.invalid.failures.length,6);assert.equal(row.invalid.invalidCreation,true);assert.equal(row.invalid.newWorkers,0);assert.equal(row.invalid.canvases,1);assert.equal(row.invalid.after.loadTimeRatio,1);assert.equal(row.invalid.after.targetFrameRate,60);
   await page.evaluate(()=>viewer.destroy());row.retired=await page.evaluate(()=>retired);if(probe)assert.deepEqual(row.retired,[{textures:0,buffers:0,registry:0,requests:0,errors:[]}]);
   row.default=await page.evaluate(async probe=>{viewer=await mapzeta.Viewer.create('stage',{globe:false,width:320,height:240,pixelRatio:1,...(probe?{workerBaseUrl:'/testAssets/loadTimeRatio/'}:{})});const state=await viewer.inspect();await viewer.destroy();return state;},probe);assert.equal(row.default.loadTimeRatio,.5);assert.deepEqual(await page.evaluate(()=>errors),[]);await page.close();await writeFile(resolve(output,'progress.json'),JSON.stringify(report,null,2)+'\n');
  }
  assert.deepEqual(report.errors,[]);report.status='passed';
 }catch(error){report.status='failed';report.failure=error.stack??String(error);report.lastState=error.state;throw error;}finally{if(watchdog!==undefined)clearTimeout(watchdog);await writeFile(resolve(output,'results.json'),JSON.stringify(report,null,2)+'\n');if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);process.stdout.write('Load-time ratio acceptance: '+resolve(output,'results.json')+'\n');}
}
try{await main(process.argv[2]??'tools/projectConfig.json');}catch(error){console.error(error);process.exitCode=1;}
