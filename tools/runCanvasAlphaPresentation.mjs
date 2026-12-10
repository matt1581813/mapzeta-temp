import assert from 'node:assert/strict';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {getHeapStatistics} from 'node:v8';
import {setTimeout as delay} from 'node:timers/promises';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {readProjectConfig,startServer,closeServer} from './projectTools.mjs';
import {readPrimaryDisplayMode} from './performance/readPrimaryDisplayMode.mjs';

const exec=promisify(execFile);
const backendPath='src/render/gpu/WebGPUBackend.ts';

/** Capture one genuine compositor screenshot and decode its center pixel.
 * @private
 * @param {import('playwright-core').Page} page Actual Viewer page;2D is used only to decode screenshot PNG bytes.
 * @param {string} file Retained full-resolution screenshot destination.
 * @returns {Promise<number[]>} Four actual screenshot bytes, not a shader/reference substitute.
 * @throws An actual screenshot or PNG-decoding error.
 */
async function _capture(page,file){
  const png=await page.screenshot({path:file});
  return await page.evaluate(async encoded=>{
    const bytes=Uint8Array.from(atob(encoded),character=>character.charCodeAt(0));
    const bitmap=await createImageBitmap(new Blob([bytes],{type:'image/png'}));
    try{const canvas=new OffscreenCanvas(1,1),context=canvas.getContext('2d');context.drawImage(bitmap,-Math.floor(bitmap.width/2),-Math.floor(bitmap.height/2));return Array.from(context.getImageData(0,0,1,1).data);}
    finally{bitmap.close();}
  },png.toString('base64'));
}

/** Read the diagnostic module's retained ordinary runtime without adding a product RPC.
 * @private
 * @param {import('playwright-core').Worker} worker Actual Scene Worker.
 * @returns {Promise<object>} Real native state from inspectAlphaPresentation.
 * @throws An actual module/Worker evaluation error.
 */
async function _inspect(worker){return await worker.evaluate(async url=>(await import(url)).inspectAlphaPresentation(),worker.url());}

/** Freeze one-source-factor builds and test actual fatal-frame presentation on colored DOM background.
 * @param {string} configPath Local paths,one-run budget,two modes and finite deadline;no remote resources.
 * @returns {Promise<void>} Source-bound screenshots,real scheduler/submit/failure/retirement results and an explicit equivalence decision.
 * @throws Build,offline-policy,hardware,deadline or test-tool errors;all completed and adverse phases remain recorded.
 */
async function main(configPath){
  // V8 reports young-generation space as well: this Node24 runtime reports2240MiB with a2048MiB old-space cap.
  assert.ok(getHeapStatistics().heap_size_limit<=2304*1024*1024,'Run Node with --max-old-space-size=2048');
  process.env.NODE_OPTIONS='--max-old-space-size=2048';
  const config=JSON.parse(await readFile(configPath,'utf8')),project=await readProjectConfig('tools/projectConfig.json');
  const budgetPath=resolve(config.outputDirectory,'budget.json'),budget=JSON.parse(await readFile(budgetPath,'utf8'));
  assert.equal(config.budgetRuns,1);assert.equal(budget.runsUsed,0,'This finite budget is already spent');
  const out=resolve(config.outputDirectory,'runs',new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));
  await mkdir(out,{recursive:true});await mkdir(resolve(out,'sourceStore'));
  const report={status:'preparing',pid:process.pid,config,states:[],errors:[],blockedRequests:[],productPatch:false};
  let host,browser,watchdog,spent=false;
  const sourceRows=new Map();
  try{
    const original=await readFile(backendPath,'utf8'),needle='alphaMode: "opaque"',candidate=original.replace(needle,'alphaMode: "premultiplied"');
    assert.equal(original.split(needle).length,2,'One exact canvas configuration factor');
    if(config.reuseBaselineResults!==undefined){
      const prior=JSON.parse(await readFile(config.reuseBaselineResults,'utf8')),baseline=prior.states.find(state=>state.mode==='baseline');
      assert.ok(baseline?.final,'Retained baseline must have reached native retirement');
      assert.deepEqual(baseline.final.resources,{textures:0,buffers:0,registry:0});
      assert.equal(createHash('sha256').update(original).digest('hex'),prior.variants.find(variant=>variant.mode==='baseline').effectiveBackendSha256);
      for(const row of prior.variants.find(variant=>variant.mode==='baseline').files){
        if(!/^(src\/|packages\/|tests\/)/.test(row.path))continue;
        assert.equal(createHash('sha256').update(await readFile(row.path)).digest('hex'),row.sha256,'Retained baseline input: '+row.path);
      }
      report.states.push({...baseline,reusedFrom:config.reuseBaselineResults,baselineClosureObservation:'Original late listener saw only the remaining Scene Worker;not a two-worker closure pass'});
    }
    await writeFile(resolve(out,'candidateWebGPUBackend.ts'),candidate);
    report.variants=[];
    for(const mode of config.modes){
      const plugin={name:'isolated-canvas-alpha-mode',setup(context){context.onLoad({filter:/[/\\]gpu[/\\]WebGPUBackend\.ts$/},()=>({contents:mode==='candidate'?candidate:original,loader:'ts'}));}};
      const built=await build({entryPoints:{mapzeta:'src/index.ts',[mode+'/sceneWorker']:'tests/browser/canvasAlphaPresentation/sceneWorker.ts',[mode+'/resourceWorker']:'src/resource/resourceWorker.ts'},outdir:config.stagingDirectory,bundle:true,splitting:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true,plugins:[plugin],logLevel:'warning'});
      const files=[];
      for(const file of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs)]){
        const bytes=await readFile(file),sha256=createHash('sha256').update(bytes).digest('hex');
        files.push({path:file,sha256});sourceRows.set(file,sha256);await writeFile(resolve(out,'sourceStore',sha256),bytes);
      }
      const effectiveBackendSha256=createHash('sha256').update(mode==='candidate'?candidate:original).digest('hex');
      report.variants.push({mode,effectiveBackendSha256,files,metafile:built.metafile});
    }
    for(const file of [configPath,'tools/runCanvasAlphaPresentation.mjs','tests/browser/canvasAlphaPresentation/index.html','package-lock.json',config.outputDirectory+'/plan.md']){
      const bytes=await readFile(file),sha256=createHash('sha256').update(bytes).digest('hex');sourceRows.set(file,sha256);await writeFile(resolve(out,'sourceStore',sha256),bytes);
    }
    await writeFile(resolve(out,'sourceManifest.json'),JSON.stringify({files:[...sourceRows].map(([path,sha256])=>({path,sha256})),variants:report.variants},null,2)+'\n');
    report.display=await readPrimaryDisplayMode();
    const gpu=await exec('C:/Windows/System32/nvidia-smi.exe',['--query-gpu=utilization.gpu,memory.used','--format=csv,noheader,nounits'],{windowsHide:true});report.entryGpu=gpu.stdout.trim();assert.ok(Number(report.entryGpu.split(',')[0])<60,'GPU busy;native budget remains unspent');
    spent=true;Object.assign(budget,{runsUsed:1,status:'running',pid:process.pid,outputDirectory:out});await writeFile(budgetPath,JSON.stringify(budget,null,2)+'\n');
    host=await startServer('127.0.0.1',0,config.stagingDirectory);
    browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:false,args:['--enable-unsafe-webgpu','--disable-background-networking','--disable-component-update','--disable-sync','--disable-default-apps','--disable-domain-reliability','--metrics-recording-only','--no-first-run','--proxy-server=http://127.0.0.1:9','--proxy-bypass-list=127.0.0.1;localhost','--js-flags=--max-old-space-size=2048']});
    watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.deadlineMs);
    report.browserVersion=browser.version();report.status='running';
    const context=await browser.newContext({viewport:null,serviceWorkers:'block'});
    await context.route('**/*',async route=>{const url=new URL(route.request().url());if(url.origin===host.url)await route.continue();else{report.blockedRequests.push(url.href);await route.abort();}});
    const session=await browser.newBrowserCDPSession();
    for(const mode of config.modes){
      const page=await context.newPage();page.on('pageerror',error=>report.errors.push(error.message));
      const target=(await(await context.newCDPSession(page)).send('Target.getTargetInfo')).targetInfo;
      const win=await session.send('Browser.getWindowForTarget',{targetId:target.targetId});await session.send('Browser.setWindowBounds',{windowId:win.windowId,bounds:{windowState:'fullscreen'}});
      await page.goto(host.url+'/tests/browser/canvasAlphaPresentation/index.html');await page.waitForFunction(()=>window.initialize!==undefined);
      await page.evaluate(configuration=>window.initialize(configuration),{mode,width:report.display.physicalWidth,height:report.display.physicalHeight});
      // Resource Worker can close during runtime retirement, before page.close;subscribe while both are still live.
      const workers=page.workers(),closed=Promise.all(workers.map(worker=>new Promise(resolve=>worker.once('close',resolve))));assert.equal(workers.length,2);
      const worker=page.workers().find(worker=>worker.url().endsWith('/'+mode+'/sceneWorker.js'));assert.ok(worker,'Ordinary Scene Worker');
      const state={mode};report.states.push(state);
      await delay(config.compositorSettleMs);state.normal=await _inspect(worker);assert.equal(state.normal.alphaMode,mode==='baseline'?'opaque':'premultiplied');assert.equal(state.normal.width,report.display.physicalWidth);assert.equal(state.normal.height,report.display.physicalHeight);assert.equal(/swiftshader|software|warp/i.test(JSON.stringify(state.normal.adapter)),false);assert.ok(state.normal.serial>0);
      state.normalPixel=await _capture(page,resolve(out,mode+'Normal.png'));assert.deepEqual(state.normalPixel,[...config.normalRgb,255]);
      await page.evaluate(()=>window.setPhase('原生帧编码故障：clear 已编码，submit 未执行'));
      await worker.evaluate(async url=>(await import(url)).armAlphaPresentationFailure(),worker.url());await page.waitForFunction(()=>window.errors.length>0);await delay(config.compositorSettleMs);
      state.failed=await _inspect(worker);state.failedPixel=await _capture(page,resolve(out,mode+'Failed.png'));state.viewerErrors=await page.evaluate(()=>window.errors);
      assert.equal(state.failed.running,false);assert.equal(state.failed.frameActive,false);assert.equal(state.failed.serial,state.failed.armedSerial);assert.deepEqual(state.viewerErrors,['Intentional canvas alpha presentation encoding failure']);
      await worker.evaluate(async url=>(await import(url)).recoverAlphaPresentation(),worker.url());await delay(config.compositorSettleMs);
      state.recovered=await _inspect(worker);state.recoveredPixel=await _capture(page,resolve(out,mode+'Recovered.png'));assert.ok(state.recovered.serial>state.failed.serial);assert.deepEqual(state.recoveredPixel,[...config.normalRgb,255]);
      state.final=await worker.evaluate(async url=>(await import(url)).retireAlphaPresentation(),worker.url());assert.deepEqual(state.final.resources,{textures:0,buffers:0,registry:0});assert.equal(state.final.frameActive,false);
      await page.close();await closed;state.closedWorkers=workers.length;assert.equal(state.closedWorkers,2);
      await writeFile(resolve(out,'progress.json'),JSON.stringify(report,null,2)+'\n');console.log(mode+': '+JSON.stringify({normal:state.normalPixel,failed:state.failedPixel,recovered:state.recoveredPixel}));
    }
    const [baseline,candidateState]=report.states;
    report.equivalenceAccepted=JSON.stringify(baseline.failedPixel)===JSON.stringify(candidateState.failedPixel);
    report.candidateDecision=report.equivalenceAccepted?'lifecycle-preflight-only-no-product-acceptance':'rejected-failed-frame-presentation-mismatch';
    assert.deepEqual(report.errors,[]);assert.deepEqual(report.blockedRequests,[]);assert.notEqual(report.watchdogExpired,true);
    report.status='completed';
  }catch(error){report.status='failed';report.failure=String(error.stack??error);process.exitCode=1;}
  finally{
    if(watchdog!==undefined)clearTimeout(watchdog);if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);
    const changed=[];for(const [file,sha256] of sourceRows){if(file.startsWith(config.stagingDirectory))continue;const actual=createHash('sha256').update(await readFile(file)).digest('hex');if(actual!==sha256)changed.push(file);}report.sourceChangesDuringRun=changed;
    await writeFile(resolve(out,'results.json'),JSON.stringify(report,null,2)+'\n');
    if(spent){budget.status=report.status;budget.candidateDecision=report.candidateDecision;await writeFile(budgetPath,JSON.stringify(budget,null,2)+'\n');}
    console.log(JSON.stringify({status:report.status,candidateDecision:report.candidateDecision,failure:report.failure,out}));
  }
}

await main(process.argv[2]??'tools/canvasAlphaPresentationConfig.json');
