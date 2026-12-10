import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {projectRoot,readProjectConfig,startServer,closeServer} from '../projectTools.mjs';
import {readPrimaryDisplayMode} from './readPrimaryDisplayMode.mjs';
import {startWholeCardTelemetry} from './startWholeCardTelemetry.mjs';
import {summarizePerformance,summarizeValues} from './summarizePerformance.mjs';

/**
 * Diagnose the application cap and Chromium callback ceiling using real full-resolution Worker canvas submissions.
 * @param {string} configurationPath Explicit finite variant list, durations and retained output root.
 * @returns {Promise<void>} Three stopped numeric windows, build identities and actual cleanup evidence.
 * @throws {Error} Native/build/routing/resource failures; partial and unfavorable results remain saved.
 */
export async function main(configurationPath){
  const config=JSON.parse(await readFile(configurationPath,'utf8'));
  const project=await readProjectConfig(config.projectConfiguration);
  const id=new Date().toISOString().replaceAll(':','-').replaceAll('.','-');
  const output=resolve(config.outputDirectory,id),staging=resolve(projectRoot,'.tmp/.build/cadenceCeiling',id);
  await mkdir(output,{recursive:true});
  const report={status:'preparing',scope:'Blank actual MapZeta Scene/Resource Worker at native resolution;callback/submit capability only,not ChinaZun throughput or physical scanout FPS',configuration:config,display:await readPrimaryDisplayMode(),variants:[]};
  await writeFile(resolve(output,'progress.json'),JSON.stringify(report,null,2)+'\n');
  let host;
  try{
    // Reuse the accepted finite recorder; production dist and Worker files remain untouched.
    const compiled=await build({absWorkingDir:projectRoot,entryPoints:{...project.build.entryPoints,'workers/sceneWorker':'tests/browser/performance/gpuFactoryControlWorker.ts'},outdir:staging,bundle:true,splitting:true,format:'esm',platform:'browser',target:'es2022',metafile:true,loader:{'.wgsl':'text'},legalComments:'eof'});
    const identities=[];
    for(const path of [...Object.keys(compiled.metafile.inputs),...Object.keys(compiled.metafile.outputs),configurationPath,'tools/performance/runCadenceCeilingProbe.mjs','package-lock.json']){
      identities.push({path,sha256:createHash('sha256').update(await readFile(resolve(projectRoot,path))).digest('hex')});
    }
    await writeFile(resolve(output,'buildMetadata.json'),JSON.stringify({staging,identities,metafile:compiled.metafile},null,2)+'\n');
    host=await startServer('127.0.0.1',0,staging);
    for(const variant of config.variants){
      report.status='running';report.activeVariant=variant.name;
      await writeFile(resolve(output,'progress.json'),JSON.stringify(report,null,2)+'\n');
      report.variants.push(await _runVariant(config,project,variant,report.display,host.url,resolve(output,variant.name)));
    }
    report.status='completed';
  }catch(error){report.status='failed';report.failure=error.stack??String(error);throw error;}
  finally{
    await writeFile(resolve(output,'results.json'),JSON.stringify(report,null,2)+'\n');
    if(host!==undefined)await closeServer(host.server);
    console.log(JSON.stringify({status:report.status,output,variants:report.variants.map(variant=>({name:variant.name,windows:variant.windows.map(window=>({targetFrameRate:window.targetFrameRate,fps:window.summary.fps,rawCallbacks:window.rawCallbackFps,p95:window.summary.interval.p95}))}))}));
  }
}

/** @private Run one isolated browser profile; flags never affect the user's running browser.
 * @param {{warmupMs:number,windowMs:number,processWatchdogMs:number}} config Frozen observation times.
 * @param {{tests:{browserExecutable:string}}} project Actual installed browser path.
 * @param {{name:string,arguments:string[],rates:(number|null)[]}} variant Process-level flags and admitted cap sequence.
 * @param {{physicalWidth:number,physicalHeight:number,refreshHz:number}} display Queried primary mode.
 * @param {string} url Owned loopback server origin.
 * @param {string} output New variant evidence directory.
 * @returns {Promise<{name:string,windows:object[]}>} Actual windows with cleanup and native error evidence.
 * @throws {Error} Real failure or watchdog expiry; saves a partial report before cleanup.
 */
async function _runVariant(config,project,variant,display,url,output){
  await mkdir(output,{recursive:true});
  const report={name:variant.name,status:'starting',errors:[],windows:[],workersClosed:0};
  let browser,monitor,watchdog,page,closeWorkers;
  const workersClosed=new Promise(done=>{closeWorkers=done;});
  try{
    monitor=startWholeCardTelemetry();await monitor.ready;
    report.entryGpu=monitor.rows[0];assert.ok(report.entryGpu.gpuPercent<60,'GPU busy at entry;do not begin a measurement');
    // Browser.getBrowserCommandLine requires enable-automation in this installed Chromium.
    browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:false,args:['--start-fullscreen','--window-position=0,0','--enable-automation','--js-flags=--max-old-space-size=2048',...variant.arguments]});
    // Host-only watchdog closes this owned process; it never produces a frame.
    watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.processWatchdogMs);
    report.browser=browser.version();
    const rootSession=await browser.newBrowserCDPSession();
    report.commandLine=await rootSession.send('Browser.getBrowserCommandLine');
    page=await browser.newPage({viewport:null});
    // Retain actual renderer/Worker errors and closure without polling the Scene during a window.
    page.on('pageerror',error=>report.errors.push(error.message));
    page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});
    page.on('worker',worker=>worker.on('close',()=>{report.workersClosed++;if(report.workersClosed===2)closeWorkers();}));
    await page.goto(url+'/tests/browser/frameCadence/index.html');
    await page.waitForFunction(()=>window.mapzeta!==undefined);
    await page.addStyleTag({content:'html,body{margin:0;background:black;overflow:hidden}h1,p{display:none}#stage{position:fixed;inset:0;width:100vw;height:100vh}#cadenceStatus{position:fixed;left:10px;top:10px;z-index:2;background:#000c;color:white;padding:10px;font:14px monospace}'});
    report.initial=await page.evaluate(async({width,height})=>{
      const NativeWorker=Worker;window.retired=undefined;
      // The shared recorder's terminal envelope must not enter the production RPC decoder.
      window.Worker=class extends NativeWorker{constructor(url,options){super(url,options);if(options?.name==='MapZeta Scene')this.addEventListener('message',event=>{if(event.data.__performanceFinal===true){window.retired=event.data.state;event.stopImmediatePropagation();}});}};
      const label=document.createElement('div');label.id='cadenceStatus';label.textContent='MapZeta · 帧率上限诊断 · 无模型/影像';document.body.append(label);
      window.viewer=await window.mapzeta.Viewer.create('stage',{globe:false,width:width/devicePixelRatio,height:height/devicePixelRatio,pixelRatio:devicePixelRatio,rendering:{targetFrameRate:240}});
      window.viewer.addEventListener('error',event=>window.renderErrors.push(event.message));
      return {snapshot:await window.viewer.inspect(),canvasWidth:viewer.canvas.width,canvasHeight:viewer.canvas.height,visibility:document.visibilityState};
    },{width:display.physicalWidth,height:display.physicalHeight});
    assert.equal(report.initial.canvasWidth,display.physicalWidth);assert.equal(report.initial.canvasHeight,display.physicalHeight);assert.equal(report.initial.visibility,'visible');
    const worker=page.workers().find(worker=>worker.url().endsWith('/workers/sceneWorker.js'));assert.ok(worker,'Actual Scene Worker');
    await worker.evaluate(async url=>(await import(url)).finishStartupObservation(),worker.url());
    for(const rate of variant.rates){
      await page.evaluate(async({rate,name})=>{await viewer.configureRenderLoop({enabled:true,targetFrameRate:rate});document.getElementById('cadenceStatus').textContent='MapZeta · 帧率上限诊断 · '+name+' · cap '+rate+' · 无模型/影像';},{rate,name:variant.name});
      await page.waitForTimeout(config.warmupMs);
      const startedAt=Date.now();
      await worker.evaluate(async({url,duration})=>(await import(url)).measurePerformance(duration,'cadence'),{url:worker.url(),duration:config.windowMs});
      const finishedAt=Date.now();
      const data=await worker.evaluate(async url=>(await import(url)).exportPerformance(),worker.url());
      assert.equal(data.countScope,'stopped');assert.equal(data.overflow,false);assert.equal(data.gpuFactoryObservation,false);assert.deepEqual(data.errors,[]);
      assert.equal(/swiftshader|software|warp/i.test(JSON.stringify(data.adapter)),false);
      const summary=summarizePerformance(data);summary.objects=summary.objects.filter(row=>row.type==='submit');
      const telemetry=monitor.rows.filter(row=>row.at>=startedAt&&row.at<=finishedAt);
      report.windows.push({targetFrameRate:rate,startedAt,finishedAt,summary,rawCallbackFps:data.raw.length<2?null:(data.raw.length-1)*1000/(data.raw.at(-1)-data.raw[0]),adapter:data.adapter,wholeCardGpu:summarizeValues(telemetry.map(row=>row.gpuPercent)),vramMiB:summarizeValues(telemetry.map(row=>row.usedMiB)),factoryCounters:'disabled,not zero-object results'});
      await writeFile(resolve(output,'cap'+rate+'-samples.json'),JSON.stringify(data)+'\n');
      await page.locator('#stage canvas').screenshot({path:resolve(output,'cap'+rate+'.png')});
    }
    report.restored=await page.evaluate(()=>viewer.configureRenderLoop({enabled:true,targetFrameRate:240}));
    await page.waitForTimeout(150);
    report.afterRestore=await page.evaluate(()=>viewer.inspect());assert.ok(report.afterRestore.frameSerial>report.restored.frameSerial);
    await page.evaluate(()=>viewer.destroy());
    await workersClosed;
    await page.waitForFunction(()=>window.retired!==undefined);
    report.retired=await page.evaluate(()=>window.retired);report.renderErrors=await page.evaluate(()=>window.renderErrors);
    assert.deepEqual(report.retired,{textures:0,buffers:0,registry:0,requests:0,errors:[]});assert.deepEqual(report.renderErrors,[]);assert.deepEqual(report.errors,[]);
    await page.waitForFunction(()=>document.querySelectorAll('#stage canvas').length===0);
    assert.equal(report.workersClosed,2);report.status='completed';
    return report;
  }catch(error){report.status='failed';report.failure=error.stack??String(error);throw error;}
  finally{
    if(watchdog!==undefined)clearTimeout(watchdog);
    if(browser!==undefined)await browser.close();
    if(monitor!==undefined){monitor.child.kill();await monitor.done;report.telemetry=monitor.rows;}
    await writeFile(resolve(output,'results.json'),JSON.stringify(report,null,2)+'\n');
  }
}

try{await main(process.argv[2]??'tools/performance/cadenceCeilingConfig.json');}
catch(error){console.error(error);process.exitCode=1;}
