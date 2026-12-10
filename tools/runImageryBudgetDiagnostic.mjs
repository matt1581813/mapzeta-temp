import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {projectRoot,readProjectConfig,startServer,closeServer} from './projectTools.mjs';
import {readPrimaryDisplayMode} from './performance/readPrimaryDisplayMode.mjs';
const exec=promisify(execFile);

/** Run finite real single/twenty-source scenes and inspect actual ownership only after readiness or failure.
 * @param {string} configPath Frozen scene,source identity,layer counts and finite host deadlines.
 * @returns {Promise<void>} Retained source/build/config bytes,actual Scene/array ownership and normal retirement;not a performance sample.
 * @throws {Error} Source mismatch,native error,page-capacity failure or nonconvergence after preserving the complete diagnostic.
 */
export async function main(configPath){
 const c=JSON.parse(await readFile(configPath,'utf8')),project=await readProjectConfig('tools/projectConfig.json'),output=resolve(projectRoot,c.outputDirectory,new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));
 await mkdir(resolve(output,'sourceStore'),{recursive:true});const report={status:'running',scope:'Actual array/color ownership at stopped diagnostic boundaries;not FPS or GC acceptance',cases:[],errors:[]};let browser,host,watchdog;
 try{
  const accepted=JSON.parse(await readFile(c.baseline,'utf8'));for(const file of accepted.files)if(file.path.startsWith('src/')||file.path.startsWith('packages/cesiumCore/'))assert.equal(createHash('sha256').update(await readFile(file.path)).digest('hex'),file.sha256,file.path);
  const ordinary=JSON.parse(await readFile(project.build.metadataPath,'utf8'));for(const file of [...ordinary.sources,...ordinary.outputs])assert.equal(createHash('sha256').update(await readFile(file.path)).digest('hex'),file.sha256,file.path);
  report.display=await readPrimaryDisplayMode();const {stdout}=await exec('C:/Windows/System32/nvidia-smi.exe',['--query-gpu=utilization.gpu','--format=csv,noheader,nounits'],{windowsHide:true});report.entryGpuPercent=Number(stdout.trim());assert.ok(report.entryGpuPercent<c.entryGpuLimit,'Whole-card GPU busy before diagnostic');
  const built=await build({absWorkingDir:projectRoot,entryPoints:{'performance/sceneWorker':'tests/browser/performance/sceneWorker.ts','performance/resourceWorker':'src/resource/resourceWorker.ts','performance/motionTask':'tests/browser/performance/motionTask.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true}),sources=[];
  for(const file of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),configPath,'tools/runImageryBudgetDiagnostic.mjs','tests/browser/performance/index.html','package-lock.json']){const bytes=await readFile(file),sha256=createHash('sha256').update(bytes).digest('hex'),snapshot=resolve(output,'sourceStore',sha256);await writeFile(snapshot,bytes);sources.push({path:file,sha256,snapshot});}await writeFile(resolve(output,'testBuildMetadata.json'),JSON.stringify({sources,metafile:built.metafile},null,2)+'\n');await writeFile(resolve(output,'buildMetadata.json'),await readFile(project.build.metadataPath));
  host=await startServer('127.0.0.1',0);browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:false,args:['--enable-unsafe-webgpu']});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},c.maximumMs);const session=await browser.newBrowserCDPSession();
  for(const layerCount of c.layerCounts){
   const row={layerCount,status:'running',errors:[],samples:[],http:[]},network=new Map();report.cases.push(row);const page=await browser.newPage({viewport:null});page.on('pageerror',error=>row.errors.push(error.message));page.on('console',message=>{if(message.type()==='error')row.errors.push(message.text());});
   // Retain host HTTP timing and already-required readiness observations;no extra Scene frame hooks or polling are installed.
   page.on('request',request=>{if(request.url().startsWith(c.imageryUrl.split('{')[0])){const item={url:request.url(),startedAt:Date.now()};network.set(request,item);row.http.push(item);}});
   page.on('response',response=>{const item=network.get(response.request());if(item!==undefined)item.status=response.status();});
   page.on('requestfinished',request=>{const item=network.get(request);if(item!==undefined){item.finishedAt=Date.now();item.timing=request.timing();network.delete(request);}});
   page.on('requestfailed',request=>{const item=network.get(request);if(item!==undefined){item.finishedAt=Date.now();item.failure=request.failure()?.errorText;item.timing=request.timing();network.delete(request);}});
   try{
    const target=(await(await page.context().newCDPSession(page)).send('Target.getTargetInfo')).targetInfo,window=await session.send('Browser.getWindowForTarget',{targetId:target.targetId});await session.send('Browser.setWindowBounds',{windowId:window.windowId,bounds:{windowState:'fullscreen'}});
    await page.goto(host.url+'/tests/browser/performance/index.html');await page.waitForFunction(()=>window.initialize!==undefined);row.initial=await page.evaluate(c=>window.initialize(c),{...c,layerCount,width:report.display.physicalWidth,height:report.display.physicalHeight});assert.equal(row.initial.presentation.width,report.display.physicalWidth);assert.equal(row.initial.presentation.height,report.display.physicalHeight);await page.evaluate(()=>viewer.cameraController.configure({enableInputs:false}));
    const started=Date.now(),until=started+c.readyTimeoutMs;let stable=0,previous=-1,lastSample=-1000;while(Date.now()<until){row.state=await page.evaluate(()=>viewer.inspect());row.applicationErrors=await page.evaluate(()=>window.errors);if(row.applicationErrors.length)break;const state=row.state,elapsedMs=Date.now()-started;if(elapsedMs-lastSample>=1000){row.samples.push({elapsedMs,frameSerial:state.frameSerial,globe:state.globe,imagery:state.imagery});lastSample=elapsedMs;}if(state.frameSerial!==previous){const ready=state.globe?.tilesLoaded&&state.imagery?.tilesLoaded&&state.imagery.visibleLayers===layerCount&&state.imagery.pendingImages===0&&state.environment.status==='ready'&&state.hdr.status==='ready'&&state.antiAliasing.status==='ready';stable=ready?stable+1:0;previous=state.frameSerial;if(stable===3)break;}await delay(100);}row.readyObservationMs=Date.now()-started;
    const worker=page.workers().find(worker=>worker.url().endsWith('/performance/sceneWorker.js'));row.ownership=await worker.evaluate(async()=>(await import('/testAssets/performance/sceneWorker.js')).inspectImageryBudget());row.layerStates=await page.evaluate(()=>layers.map(layer=>layer.getSnapshot()));await page.locator('canvas').screenshot({path:resolve(output,'layers'+layerCount+'.png')});
    assert.deepEqual(row.applicationErrors,[]);assert.equal(stable,3,'Actual scene must converge');assert.deepEqual(row.errors,[]);row.status='passed';
   }catch(error){row.status='failed';row.failure=error.stack??String(error);report.status='failed';}
   finally{await page.evaluate(()=>viewer.destroy());await page.waitForFunction(()=>window.retired!==undefined);row.final=await page.evaluate(()=>retired);assert.deepEqual(row.final,{textures:0,buffers:0,registry:0,requests:0,errors:[]});await page.close();await writeFile(resolve(output,'progress.json'),JSON.stringify(report,null,2)+'\n');}
   if(row.status==='failed')break;
  }
  if(report.status==='running')report.status='passed';assert.equal(report.status,'passed','Retained imagery capacity diagnostic failed');
 }catch(error){report.status='failed';report.failure=error.stack??String(error);process.exitCode=1;}
 finally{if(watchdog!==undefined)clearTimeout(watchdog);if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);await writeFile(resolve(output,'results.json'),JSON.stringify(report,null,2)+'\n');console.log('Imagery budget diagnostic: '+resolve(output,'results.json'));}
}
if(process.argv[1]===fileURLToPath(import.meta.url))await main(process.argv[2]??'tools/imageryBudgetDiagnosticConfig.json');
