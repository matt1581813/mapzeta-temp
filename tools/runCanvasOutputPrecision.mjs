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

/** Read Chromium's own display report, including shadow-root text, without modifying any settings.
 * @param {import('playwright-core').Browser} browser The one owned browser for this diagnostic.
 * @returns {Promise<string>} Actual chrome://gpu text; an absent bit-depth field remains unknown.
 * @throws A concrete navigation/read failure.
 * @private
 */
async function _gpuReport(browser){const page=await browser.newPage();try{await page.goto('chrome://gpu/');let text='';for(let attempt=0;attempt<20;attempt++){
 text=await page.evaluate(()=>{const values=[];
  /** Visit actual DOM and open shadow roots once; skip executable/style text. */
  function visit(node){if(node.nodeType===Node.TEXT_NODE){const value=node.textContent.trim();if(value)values.push(value);return;}if(node.nodeName==='SCRIPT'||node.nodeName==='STYLE')return;if(node.shadowRoot)visit(node.shadowRoot);for(const child of node.childNodes)visit(child);}visit(document.body);return values.join('\n');});
 if(/Bits per color|BitsPerColor|BitsPerPixel|Display\[\d+\]/i.test(text))break;await delay(250);
 }return text;}finally{await page.close();}}

/** Compare the actual SDR canvas formats once in the same fully-ready ordinary Scene.
 * @param {string} configPath Fixed experiment root, four known modes and bounded measurement duration.
 * @returns {Promise<void>} Source-bound screenshots, native presentation bytes, display report and retirement evidence.
 * @throws Spent budget, busy GPU, native errors, nonconvergence or failed restoration/cleanup.
 */
async function main(configPath){
 const config=JSON.parse(await readFile(configPath,'utf8')),root=config.outputDirectory,project=await readProjectConfig('tools/projectConfig.json'),display=await readPrimaryDisplayMode(),budget=JSON.parse(await readFile(root+'/budget.json','utf8'));assert.equal(budget.runsUsed,0,'Budget is terminal');
 const out=resolve(root,'runs',new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));await mkdir(out,{recursive:true});const report={status:'preparing',config,display,errors:[],states:[],pid:process.pid};let host,browser,page,watchdog,spent=false;
 try{
  const plugins=[];let diagnosticShader;
  if(config.ditherStrengthComparison){const original=await readFile('src/render/features/postProcess/hdr/unreal/shaders/lutOutput.wgsl','utf8'),needle='vec3f(noise/255.0)';assert.equal(original.split(needle).length,2,'One exact final noise expression');diagnosticShader=resolve(out,'diagnosticOutput.wgsl');const code=original.replace(needle,'vec3f(noise*ueDisplay.exposure.z/255.0)');await writeFile(diagnosticShader,code);plugins.push({name:'bounded-dither-strength',setup(context){context.onLoad({filter:/[/\\]unreal[/\\]shaders[/\\]lutOutput\.wgsl$/},()=>({contents:code,loader:'text'}));}});}
  const built=await build({entryPoints:{sceneWorker:'tests/browser/canvasOutputPrecision/sceneWorker.ts',resourceWorker:project.build.entryPoints['workers/resourceWorker']},outdir:'.tmp/.build/browserTests/canvasOutputPrecision',bundle:true,format:'esm',platform:'browser',target:'es2022',metafile:true,loader:{'.wgsl':'text'},plugins});
  const metadata=JSON.parse(await readFile(project.build.metadataPath,'utf8')),files=new Map();await mkdir(resolve(out,'sourceStore'));
  for(const row of [...metadata.sources,...metadata.outputs]){const bytes=await readFile(row.path),sha256=createHash('sha256').update(bytes).digest('hex');assert.equal(sha256,row.sha256,row.path);files.set(row.path,sha256);await writeFile(resolve(out,'sourceStore',sha256),bytes);}
  for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),...(diagnosticShader===undefined?[]:[diagnosticShader]),configPath,'tools/runCanvasOutputPrecision.mjs',root+'/plan.md','tests/browser/performance/index.html','tools/performance/readPrimaryDisplayMode.mjs','package-lock.json']){const bytes=await readFile(path),sha256=createHash('sha256').update(bytes).digest('hex');files.set(path,sha256);await writeFile(resolve(out,'sourceStore',sha256),bytes);}
  await writeFile(resolve(out,'sourceManifest.json'),JSON.stringify({files:[...files].map(([path,sha256])=>({path,sha256})),testMetafile:built.metafile},null,2)+'\n');
  const gpu=await exec('C:/Windows/System32/nvidia-smi.exe',['--query-gpu=utilization.gpu,memory.used','--format=csv,noheader,nounits'],{windowsHide:true});report.entryGpu=gpu.stdout.trim();assert.ok(Number(report.entryGpu.split(',')[0])<60,'GPU busy; browser budget remains unspent');
  spent=true;budget.runsUsed=1;budget.status='running';budget.pid=process.pid;budget.outputDirectory=out;await writeFile(root+'/budget.json',JSON.stringify(budget,null,2)+'\n');report.status='running';
  host=await startServer('127.0.0.1',0);browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:false,args:['--enable-unsafe-webgpu']});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},360000);
  report.browserVersion=browser.version();const session=await browser.newBrowserCDPSession();report.systemInfo=await session.send('SystemInfo.getInfo');const gpuText=await _gpuReport(browser);await writeFile(resolve(out,'chromeGpu.txt'),gpuText);console.log('Display report captured');
  page=await browser.newPage({viewport:null});page.on('pageerror',error=>report.errors.push(error.message));page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});
  await page.addInitScript(()=>{const Native=Worker;window.Worker=class extends Native{constructor(url,options){super(url,options);this.addEventListener('message',event=>{if(event.data.__precisionFinal===true){window.precisionFinal=event.data.state;event.stopImmediatePropagation();}});}};});
  const target=(await(await page.context().newCDPSession(page)).send('Target.getTargetInfo')).targetInfo,win=await session.send('Browser.getWindowForTarget',{targetId:target.targetId});await session.send('Browser.setWindowBounds',{windowId:win.windowId,bounds:{windowState:'fullscreen'}});
  await page.goto(host.url+'/tests/browser/performance/index.html');await page.waitForFunction(()=>window.initialize!==undefined);report.webDisplay=await page.evaluate(()=>({colorDepth:screen.colorDepth,pixelDepth:screen.pixelDepth,dynamicRangeHigh:matchMedia('(dynamic-range: high)').matches,colorGamutP3:matchMedia('(color-gamut: p3)').matches,devicePixelRatio}));
  report.initial=await page.evaluate(c=>window.initialize(c),{testName:config.testName,width:display.physicalWidth,height:display.physicalHeight,targetFrameRate:240,pipeline:'unreal',antiAliasing:'taa',longitude:105,latitude:25,altitude:10000000,imageryUrl:'https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',layerCount:20,layerAlpha:.5,maximumLevel:18,workerBaseUrl:'/testAssets/canvasOutputPrecision/',observer:'ordinary'});
  assert.equal(report.initial.presentation.width,display.physicalWidth);assert.equal(report.initial.presentation.height,display.physicalHeight);await page.evaluate(()=>viewer.cameraController.configure({enableInputs:false}));
  const deadline=Date.now()+180000;let ready=false;while(Date.now()<deadline){assert.deepEqual(await page.evaluate(()=>errors),[]);report.ready=await page.evaluate(()=>viewer.inspect());const state=report.ready;if(state.globe.tilesLoaded&&state.imagery.tilesLoaded&&state.imagery.visibleLayers===20&&state.imagery.pendingImages===0&&state.environment.status==='ready'&&state.hdr.status==='ready'&&state.antiAliasing.status==='ready'){ready=true;break;}await delay(100);}assert.ok(ready,'Scene failed to converge');console.log('Scene ready');
  const worker=page.workers().find(worker=>worker.url().endsWith('/canvasOutputPrecision/sceneWorker.js'));assert.ok(worker,'Actual diagnostic Scene Worker');
  for(const name of config.modes){const mode=name.endsWith('Restore')?name.slice(0,-7):name,actual=await worker.evaluate(async({url,mode})=>(await import(url)).setOutputMode(mode),{url:worker.url(),mode});if(mode==='none16')assert.equal(actual.format,'rgba16float');else assert.ok(['bgra8unorm','rgba8unorm'].includes(actual.format));await page.evaluate(({name,actual})=>window.setTestPhase('输出方案：'+name+' · '+actual.format+' · 抖动强度 '+actual.ditherStrength+' · SDR'),{name,actual});
   const start=await page.evaluate(()=>viewer.inspect());await page.waitForFunction(serial=>viewer.inspect().then(state=>state.frameSerial>=serial+16),start.frameSerial);const first=await page.evaluate(()=>viewer.inspect()),gpuSamples=[],until=Date.now()+config.measureMs;
   while(Date.now()<until){const sample=await exec('C:/Windows/System32/nvidia-smi.exe',['--query-gpu=utilization.gpu,memory.used','--format=csv,noheader,nounits'],{windowsHide:true});gpuSamples.push(sample.stdout.trim().split(',').map(Number));await delay(500);}const last=await page.evaluate(()=>viewer.inspect());assert.deepEqual(last.camera.position,report.ready.camera.position);assert.deepEqual(last.camera.direction,report.ready.camera.direction);assert.equal(last.imagery.tilesLoaded,true);
   const png=name+'.png';await page.locator('canvas').screenshot({path:resolve(out,png)});const raw=await worker.evaluate(async url=>(await import(url)).capturePresentation(),worker.url());assert.deepEqual(raw.errors,[]);assert.equal(raw.format,actual.format);const nativePixels=name+'Native.bin';await writeFile(resolve(out,nativePixels),Buffer.from(raw.bytes));
   report.states.push({name,actual,png,nativePixels,native:{format:raw.format,stride:raw.stride,byteLength:raw.bytes.length,serial:raw.serial},fps:(last.frameSerial-first.frameSerial)*1000/(last.timestamp-first.timestamp),gpuSamples,firstSerial:first.frameSerial,lastSerial:last.frameSerial});assert.deepEqual(await page.evaluate(()=>errors),[]);await writeFile(resolve(out,'progress.json'),JSON.stringify(report,null,2)+'\n');console.log('Captured '+name+' '+actual.format);
  }
  const restoreFrom=report.states.find(state=>state.name===(config.restoreFrom??'none8')),restored=report.states.at(-1);assert.equal(restoreFrom.actual.format,restored.actual.format,'Restore actual context format');assert.equal(restoreFrom.actual.ditherStrength,restored.actual.ditherStrength,'Restore actual strength');const closed=Promise.all(page.workers().map(worker=>new Promise(resolve=>worker.once('close',resolve))));await page.evaluate(()=>viewer.destroy());await closed;report.final=await page.evaluate(()=>window.precisionFinal);assert.deepEqual(report.final,{textures:0,buffers:0,registry:0,errors:[]});assert.deepEqual(report.errors,[]);assert.notEqual(report.watchdogExpired,true);report.status='completed';
 }catch(error){report.status='failed';report.failure=String(error.stack??error);process.exitCode=1;}
 finally{if(watchdog!==undefined)clearTimeout(watchdog);if(page!==undefined&&!page.isClosed()&&report.final===undefined){try{await page.evaluate(()=>window.viewer?.destroy());report.failureCleanup=await page.evaluate(()=>window.precisionFinal);}catch(error){report.cleanupFailure=String(error.stack??error);}}if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);await writeFile(resolve(out,'results.json'),JSON.stringify(report,null,2)+'\n');if(spent){budget.status=report.status;await writeFile(root+'/budget.json',JSON.stringify(budget,null,2)+'\n');}console.log(JSON.stringify({status:report.status,failure:report.failure,out}));}
}
await main(process.argv[2]??'tools/canvasOutputPrecisionConfig.json');
