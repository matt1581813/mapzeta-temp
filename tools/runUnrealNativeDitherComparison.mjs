import assert from 'node:assert/strict';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {readProjectConfig,startServer,closeServer} from './projectTools.mjs';
import {readPrimaryDisplayMode} from './performance/readPrimaryDisplayMode.mjs';
const exec=promisify(execFile);
const defaultRoot='artifacts/migration/unrealNativeDither';

/** Wait for actual complete image/environment adoption, never just source initialization.
 * @param {import('playwright-core').Page} page Actual ordinary Viewer page.
 * @returns {Promise<object>} Ready Scene snapshot, preserving concrete errors and a bounded deadline.
 * @throws Native error or 180-second loading timeout.
 * @private
 */
async function _ready(page){const until=Date.now()+180000;let state;while(Date.now()<until){assert.deepEqual(await page.evaluate(()=>errors),[]);state=await page.evaluate(()=>viewer.inspect());if(state.globe.tilesLoaded&&state.imagery.tilesLoaded&&state.imagery.visibleLayers===20&&state.imagery.pendingImages===0&&state.environment.status==='ready'&&state.hdr.status==='ready'&&state.antiAliasing.status==='ready')return state;await delay(100);}throw new Error('Scene not ready: '+JSON.stringify(state));}

/** Build one isolated, source-bound diagnostic and compare factors in one real Scene.
 * Modification: Codex,2026-11-07 — reuse bounded FP32 evidence capture for the
 * physical-column sampler; its separate config/budget does not rerun dither trials.
 * @param {string|undefined} configPath Explicit bounded output/factor configuration.
 * @returns {Promise<void>} All screenshots, raw FP32 samples, errors, source identities and final GPU accounting.
 * @throws Spent budget, busy GPU, source mismatch or concrete build/native/render failure.
 */
async function main(configPath){
 const settings=configPath===undefined?{}:JSON.parse(await readFile(configPath,'utf8')),root=settings.outputDirectory??defaultRoot;
 const project=await readProjectConfig('tools/projectConfig.json'),display=await readPrimaryDisplayMode(),budget=JSON.parse(await readFile(root+'/budget.json','utf8'));assert.equal(budget.runsUsed,0,'Budget is terminal');
 const out=resolve(root,'runs',new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));await mkdir(out,{recursive:true});
 const report={status:'preparing',outputDirectory:out,display,errors:[],states:[],pid:process.pid,scope:'Single Scene quality diagnostic; uniform shader branches/probe are not production performance'};let host,browser,page,watchdog,spent=false;
 try{
  const original=await readFile('src/render/features/postProcess/hdr/unreal/shaders/lutOutput.wgsl','utf8'),code=original.replace(/\r\n/g,'\n'),start=code.indexOf(' let rank=textureLoad(blueNoise,'),end=code.indexOf('\n return vec4f',start);assert.ok(start>0&&end>start,'Exact product dither boundary');
  // UE 5.7.4 PostProcessTonemap.usf GrainFromUV + triangular quantization; f32 WGSL math is explicit.
  const replacement=` var noise=0.0;
 if(ueDisplay.exposure.w<.5){
  let rank=textureLoad(blueNoise,vec2i(pixel.xy)&vec2i(63),0).r*(255.0/256.0)+.5/256.0;
  noise=fract(rank+ueDisplay.exposure.y)-.5;
 }else if(ueDisplay.exposure.w<1.5){
  let grainUV=pixel.xy/vec2f(textureDimensions(hdrSceneColor))+ueDisplay.exposure.yz;
  let uniformGrain=fract(sin(grainUV.x+grainUV.y*543.31)*493013.0);
  let normalized=uniformGrain*2.0-1.0;
  noise=sign(normalized)*(1.0-sqrt(clamp(1.0-abs(normalized),0.0,1.0)));
 }`;
  const candidate=code.slice(0,start)+replacement+code.slice(end);await writeFile(resolve(out,'diagnosticOutput.wgsl'),candidate);
  const diagnosticSources=[resolve(out,'diagnosticOutput.wgsl')],plugins=[{name:'isolated-final-dither',setup(context){context.onLoad({filter:/[/\\]unreal[/\\]shaders[/\\]lutOutput\.wgsl$/},()=>({contents:candidate,loader:'text'}));}}];
  if(settings.columnReconstruction){
   const baselinePath=settings.columnBaseline??'src/render/features/environment/atmosphere/shaders/groundBoundarySampling.wgsl',physical=await readFile(baselinePath,'utf8'),cubic=await readFile('tests/browser/atmosphereColumnReconstruction/physicalColumnCubic.wgsl','utf8');diagnosticSources.push(baselinePath);
   const column=physical.replace('fn atm_physicalColumnSample(','fn atm_linearColumnSample(')+'\n'+cubic+'\nfn atm_physicalColumnSample(uv:vec2f)->vec4f{if(atmosphere.dispatch.w==1.0){return atm_cubicColumnSample(uv);}return atm_linearColumnSample(uv);}\n';
   const assemblerBuild=await build({
    entryPoints:['src/render/features/environment/atmosphere/AtmosphereShaderSource.ts'],
    bundle:true,format:'esm',loader:{'.wgsl':'text'},write:false,
   });
   const {withAtmosphereViewGeometry}=await import('data:text/javascript;base64,'+Buffer.from(assemblerBuild.outputFiles[0].contents).toString('base64'));
   const compositePath='src/render/features/postProcess/hdr/shaders/atmosphereHdrComposite.wgsl';
   const composite=withAtmosphereViewGeometry(await readFile(compositePath,'utf8'));
   const marker='  let coverage=select(0.0,clamp(source.a,0.0,1.0),reconstructed.valid);';assert.equal(composite.split(marker).length,2,'Exact real depth/coverage boundary');
   const marked=composite.replace(marker,marker+'\n  if(atmosphere.dispatch.w==2.0){let segment=atm_segment(ray);let reached=reconstructed.valid && segment.ground && atm_viewDistance(ray,max(0.0,-reconstructed.positionEC.z))>=segment.end;return vec4f(select(0.0,1.0,reconstructed.valid),select(0.0,1.0,segment.ground),select(0.0,1.0,reached),1.0);}\n');
   for(const [name,source] of [['diagnosticColumn.wgsl',column],['diagnosticComposite.wgsl',marked]]){const path=resolve(out,name);await writeFile(path,source);diagnosticSources.push(path);}
   diagnosticSources.push('tests/browser/atmosphereColumnReconstruction/physicalColumnCubic.wgsl');
   plugins.push({name:'isolated-column-reconstruction',setup(context){context.onLoad({filter:/[/\\]groundBoundarySampling\.wgsl$/},()=>({contents:column,loader:'text'}));context.onLoad({filter:/[/\\]atmosphereHdrComposite\.wgsl$/},()=>({contents:marked,loader:'text'}));}});
  }
  const workerEntry=settings.columnReconstruction?'tests/browser/atmosphereColumnReconstruction/sceneWorker.ts':'tests/browser/unrealNativeDither/sceneWorker.ts';
  const built=await build({entryPoints:{sceneWorker:workerEntry,resourceWorker:project.build.entryPoints['workers/resourceWorker']},outdir:'.tmp/.build/browserTests/unrealNativeDither',bundle:true,format:'esm',platform:'browser',target:'es2022',metafile:true,loader:{'.wgsl':'text'},plugins});
  const metadata=JSON.parse(await readFile(project.build.metadataPath,'utf8')),files=new Map();await mkdir(resolve(out,'sourceStore'));
  for(const row of [...metadata.sources,...metadata.outputs]){const bytes=await readFile(row.path),sha256=createHash('sha256').update(bytes).digest('hex');assert.equal(sha256,row.sha256,row.path);files.set(row.path,sha256);await writeFile(resolve(out,'sourceStore',sha256),bytes);}
  for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),...diagnosticSources,'tools/runUnrealNativeDitherComparison.mjs',root+'/plan.md',...(configPath===undefined?[]:[configPath]),'tests/browser/performance/index.html','package-lock.json','D:/ue5.7code/UnrealEngine/Engine/Shaders/Private/PostProcessTonemap.usf','D:/ue5.7code/UnrealEngine/Engine/Source/Runtime/Renderer/Private/PostProcess/PostProcessTonemap.cpp','D:/ue5.7code/UnrealEngine/Engine/Source/Runtime/Renderer/Private/PostProcess/PostProcessTonemap.h']){const bytes=await readFile(path),sha256=createHash('sha256').update(bytes).digest('hex');files.set(path,sha256);if(!path.startsWith('D:'))await writeFile(resolve(out,'sourceStore',sha256),bytes);}
  await writeFile(resolve(out,'sourceManifest.json'),JSON.stringify({files:[...files].map(([path,sha256])=>({path,sha256})),testMetafile:built.metafile},null,2)+'\n');
  const gpu=await exec('C:/Windows/System32/nvidia-smi.exe',['--query-gpu=utilization.gpu,memory.used','--format=csv,noheader,nounits'],{windowsHide:true});report.entryGpu=gpu.stdout.trim();assert.ok(Number(report.entryGpu.split(',')[0])<60,'GPU busy; browser budget remains unspent');
  spent=true;budget.runsUsed=1;budget.status='running';budget.pid=process.pid;budget.outputDirectory=out;await writeFile(root+'/budget.json',JSON.stringify(budget,null,2)+'\n');report.status='running';
  host=await startServer('127.0.0.1',0);browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:false,args:['--enable-unsafe-webgpu']});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},360000);
  page=await browser.newPage({viewport:null});page.on('pageerror',error=>report.errors.push(error.message));page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});
  await page.addInitScript(()=>{const Native=Worker;window.Worker=class extends Native{constructor(url,options){super(url,options);this.addEventListener('message',event=>{if(event.data.__ditherFinal===true){window.ditherFinal=event.data.state;event.stopImmediatePropagation();}});}};});
  const session=await browser.newBrowserCDPSession(),target=(await(await page.context().newCDPSession(page)).send('Target.getTargetInfo')).targetInfo,win=await session.send('Browser.getWindowForTarget',{targetId:target.targetId});await session.send('Browser.setWindowBounds',{windowId:win.windowId,bounds:{windowState:'fullscreen'}});
  await page.goto(host.url+'/tests/browser/performance/index.html');await page.waitForFunction(()=>window.initialize!==undefined);
  report.initial=await page.evaluate(c=>window.initialize(c),{testName:settings.testName??'UE原版量化抖动对照 · 20层 · 远景1万公里',width:display.physicalWidth,height:display.physicalHeight,targetFrameRate:240,pipeline:'unreal',antiAliasing:'taa',longitude:105,latitude:25,altitude:10000000,imageryUrl:'https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',layerCount:20,layerAlpha:.5,maximumLevel:18,workerBaseUrl:'/testAssets/unrealNativeDither/',observer:'ordinary'});
  assert.equal(report.initial.presentation.width,display.physicalWidth);assert.equal(report.initial.presentation.height,display.physicalHeight);await page.evaluate(()=>viewer.cameraController.configure({enableInputs:false}));report.ready=await _ready(page);
  const worker=page.workers().find(worker=>worker.url().endsWith('/unrealNativeDither/sceneWorker.js'));assert.ok(worker,'Actual diagnostic Scene Worker');
  for(const name of settings.factors??['blue','ue','none','blueRestore']){
   const factor=settings.columnReconstruction?(name==='cubicBlue'?'blue':'none'):(name==='blueRestore'?'blue':name);if(settings.columnReconstruction)await worker.evaluate(async({url,name})=>(await import(url)).setColumnMode(name),{url:worker.url(),name});await worker.evaluate(async({url,factor})=>(await import(url)).setDitherMode(factor),{url:worker.url(),factor});await page.evaluate(name=>window.setTestPhase('诊断方案：'+name),name);
   const start=await page.evaluate(()=>viewer.inspect());await page.waitForFunction(serial=>viewer.inspect().then(state=>state.frameSerial>=serial+16),start.frameSerial);const first=await page.evaluate(()=>viewer.inspect()),gpuSamples=[],measureMs=settings.measureMs??10000,until=Date.now()+measureMs;
   while(Date.now()<until){const sample=await exec('C:/Windows/System32/nvidia-smi.exe',['--query-gpu=utilization.gpu,memory.used','--format=csv,noheader,nounits'],{windowsHide:true});gpuSamples.push(sample.stdout.trim().split(',').map(Number));await delay(500);}const last=await page.evaluate(()=>viewer.inspect()),png=name+'.png';await page.locator('canvas').screenshot({path:resolve(out,png)});
   const samples=[];for(let index=0;index<(settings.sampleCount??4);index++){const before=await page.evaluate(()=>viewer.inspect()),file=name+'_sample'+index+'.png';await page.locator('canvas').screenshot({path:resolve(out,file)});const after=await page.evaluate(()=>viewer.inspect());samples.push({file,beforeSerial:before.frameSerial,afterSerial:after.frameSerial});}
   report.states.push({name,factor,png,samples,fps:measureMs>0?(last.frameSerial-first.frameSerial)*1000/(last.timestamp-first.timestamp):null,gpuSamples,firstSerial:first.frameSerial,lastSerial:last.frameSerial});assert.deepEqual(await page.evaluate(()=>errors),[]);await writeFile(resolve(out,'progress.json'),JSON.stringify(report,null,2)+'\n');console.log('Captured '+name);
   if(settings.columnReconstruction||name===(settings.captureFloatAt??'ue')){const raw=await worker.evaluate(async url=>(await import(url)).captureFloatRegion(),worker.url());assert.deepEqual(raw.errors,[]);for(const key of ['linear','display']){assert.equal(raw[key].length,102400);assert.ok(raw[key].every(Number.isFinite));await writeFile(resolve(out,(settings.columnReconstruction?name+'_':'')+key+'Float32.bin'),Buffer.from(new Float32Array(raw[key]).buffer));}report.floatRegion=raw.region;}
  }
  const closed=Promise.all(page.workers().map(worker=>new Promise(resolve=>worker.once('close',resolve))));await page.evaluate(()=>viewer.destroy());await closed;report.final=await page.evaluate(()=>window.ditherFinal);assert.deepEqual(report.final,{textures:0,buffers:0,registry:0,errors:[]});assert.deepEqual(report.errors,[]);assert.notEqual(report.watchdogExpired,true);report.status='completed';
 }catch(error){report.status='failed';report.failure=String(error.stack??error);process.exitCode=1;}
 finally{if(watchdog!==undefined)clearTimeout(watchdog);
  // The observed map failure used to skip normal Viewer retirement. Attempt it once at this error boundary and retain any cleanup error.
  if(page!==undefined&&!page.isClosed()&&report.final===undefined){try{await page.evaluate(()=>window.viewer?.destroy());report.failureCleanup=await page.evaluate(()=>window.ditherFinal);}catch(error){report.cleanupFailure=String(error.stack??error);}}
  if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);await writeFile(resolve(out,'results.json'),JSON.stringify(report,null,2)+'\n');if(spent){budget.status=report.status;await writeFile(root+'/budget.json',JSON.stringify(budget,null,2)+'\n');}console.log(JSON.stringify({status:report.status,failure:report.failure,out}));}
}
await main(process.argv[2]);
