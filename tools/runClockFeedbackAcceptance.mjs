import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {projectRoot,readProjectConfig,startServer,closeServer} from './projectTools.mjs';

/** @private Await actual ordinary imagery convergence;this observes functional readiness and never drives a frame. */
async function _ready(page){const deadline=Date.now()+15000;let state;while(Date.now()<deadline){state=await page.evaluate(()=>viewer.inspect());if(state.globe?.tilesLoaded&&state.imagery?.tilesLoaded&&state.imagery.visibleLayers===1)return state;assert.deepEqual(await page.evaluate(()=>errors),[]);await delay(25);}throw Object.assign(new Error('Clock fixture imagery did not converge.'),{state});}
/** @private Capture only explicit test boundaries and current native protocol observations. */
async function _facts(page){return page.evaluate(()=>({snapshot:viewer.scene.getSnapshot(),layer:layer.getSnapshot(),sent:[...sent],notifications:received.filter(message=>message.type==='frameTasks').length,errors:[...errors]}));}

/** Accept main Clock feedback/reentry through ordinary Viewer,actual Workers and native WebGPU frames.
 * @param {string} configPath Existing browser executable and bounded host watchdog configuration.
 * @returns {Promise<void>} Retained source identity,control/channel observations,real PNGs and optional native retirement counters.
 * @throws {Error} Real assertion,build,Worker or GPU failure after all available evidence is retained.
 */
export async function main(configPath){
  const config=await readProjectConfig(configPath),output=resolve(projectRoot,'artifacts/migration/clockFeedback/browser',new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));
  await mkdir(resolve(output,'sourceStore'),{recursive:true});
  await writeFile(resolve(output,'buildMetadata.json'),await readFile(config.build.metadataPath));
  const report={status:'running',scope:'Ordinary main Clock subscription/coalescing/reentry;320x240 functional fixture,not final performance',runs:[],errors:[]};
  let host,browser,watchdog;
  try{
    const built=await build({absWorkingDir:projectRoot,entryPoints:{'clockFeedback/sceneWorker':'tests/browser/clockFeedback/sceneWorker.ts','clockFeedback/resourceWorker':'src/resource/resourceWorker.ts','clockFeedback/cameraTask':'tests/browser/clockFeedback/cameraTask.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true});
    const sources=[];
    for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),'tools/runClockFeedbackAcceptance.mjs','tests/browser/clockFeedback/index.html','tests/browser/urlTemplateImagery/fixtures/source.png','package-lock.json']){const bytes=await readFile(path),sha256=createHash('sha256').update(bytes).digest('hex'),snapshot=resolve(output,'sourceStore',sha256);await writeFile(snapshot,bytes);sources.push({path,sha256,snapshot});}
    await writeFile(resolve(output,'testBuildMetadata.json'),JSON.stringify({sources,metafile:built.metafile},null,2)+'\n');
    host=await startServer('127.0.0.1',0);
    browser=await chromium.launch({executablePath:config.tests.browserExecutable,headless:false,args:['--enable-unsafe-webgpu']});
    watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.tests.browserTimeoutMs*3);
    for(const probe of [false,true]){
      const row={probe,checks:[]};report.runs.push(row);
      const page=await browser.newPage({viewport:{width:320,height:240},deviceScaleFactor:1});
      page.on('pageerror',error=>report.errors.push(error.message));
      page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});
      await page.goto(host.url+'/tests/browser/clockFeedback/index.html');
      await page.waitForFunction(()=>window.initialize!==undefined);
      row.initial=await page.evaluate(probe=>initialize(probe),probe);await _ready(page);
      await delay(1100);
      row.unobserved=await page.evaluate(()=>viewer.inspect());
      assert.equal((await _facts(page)).notifications,0);assert.equal(row.unobserved.frameTasks.mainNotificationCount,0);
      assert.ok(row.unobserved.frameSerial>row.initial.frameSerial);assert.ok(row.unobserved.clock.tickCount>row.initial.clock.tickCount);
      row.checks.push('No Clock observers:zero periodic feedback while real frames/native ticks continue');
      const base=await page.locator('canvas').screenshot({path:resolve(output,(probe?'probe':'ordinary')+'-visible.png')});

      row.subscribe=await page.evaluate(()=>{
        window.ticks=[];window.stops=0;
        window.removeTick=viewer.clock.onTick.addEventListener(value=>{ticks.push({time:performance.now(),tick:value.getSnapshot().tickCount,same:value===viewer.clock});});
        window.removeStop=viewer.clock.onStop.addEventListener(()=>{stops++;});
        return {started:performance.now(),interval:viewer.scene.frameTasks.mainIntervalFrames};
      });
      await delay(1150);
      row.cadence=await page.evaluate(async()=>({state:await viewer.configureRenderLoop({enabled:false,targetFrameRate:60}),calls:[...ticks],stops,sent:[...sent],immutable:Object.isFrozen(viewer.clock.getSnapshot())&&Object.isFrozen(viewer.clock.getSnapshot().currentTime)}));
      assert.equal(row.subscribe.interval,5);assert.ok(row.cadence.calls.length>=2&&row.cadence.calls.length<=18);
      assert.ok(row.cadence.calls.every(call=>call.same));assert.equal(row.cadence.state.frameTasks.mainNotificationCount,1);assert.equal(row.cadence.immutable,true);
      assert.equal(row.cadence.sent.filter(message=>message.type==='setMainFrameTasks'&&message.enabled).length,1);
      assert.equal(row.cadence.sent.filter(message=>message.type==='setMainFrameTasks')[0].intervalFrames,5);
      assert.equal(row.cadence.sent.filter(message=>message.type==='tickClock').length,0);
      row.checks.push('Tick/stop listeners share the existing default five-reference-frame task;no automatic tick RPC');
      await page.evaluate(async()=>{removeTick();removeStop();await viewer.inspect();});
      row.removed=await _facts(page);assert.equal(row.removed.snapshot.frameTasks.mainNotificationCount,0);

      await page.evaluate(async()=>{
        window.echoResults=[];window.hideCalls=0;window.hideDone=false;
        window.removeHide=viewer.clock.onTick.addEventListener(clock=>{
          hideCalls++;removeHide();
          window.hiddenWrites=Promise.all([viewer.scene.globe.configure({show:false}),layer.configure({show:false}),clock.configure({currentTime:clock.getSnapshot().currentTime})]);
          hideDone=true;
        });
        await viewer.configureRenderLoop({enabled:true,targetFrameRate:60});
      });
      await page.waitForFunction(()=>window.hideDone);
      row.hidden=await page.evaluate(async()=>{await hiddenWrites;return {snapshot:await viewer.inspect(),layer:layer.getSnapshot(),hideCalls};});
      assert.equal(row.hidden.hideCalls,1);assert.equal(row.hidden.snapshot.globe.show,false);assert.equal(row.hidden.layer.show,false);
      const hidden=await page.locator('canvas').screenshot({path:resolve(output,(probe?'probe':'ordinary')+'-hidden.png')});assert.equal(base.equals(hidden),false);
      row.hiddenFacts=await _facts(page);assert.equal(row.hiddenFacts.snapshot.globe.show,false);assert.equal(row.hiddenFacts.layer.show,false);
      assert.equal(row.hiddenFacts.sent.filter(message=>message.type==='configureClock').length,0);
      assert.equal(row.hiddenFacts.sent.filter(message=>message.type==='configureGlobe'&&message.patch.show===false).length,1);
      assert.equal(row.hiddenFacts.sent.filter(message=>message.type==='configureImageryLayer'&&message.patch.show===false).length,1);
      row.checks.push('Clock callback hides real Globe/layer once;actual ACKs survive callback completion;inert time echo sends no command');
      await page.evaluate(async()=>{await viewer.scene.globe.configure({show:true});await layer.configure({show:true});});
      await _ready(page);
      const restored=await page.locator('canvas').screenshot({path:resolve(output,(probe?'probe':'ordinary')+'-restored.png')});
      row.pngRestored=base.equals(restored);assert.equal(row.pngRestored,true);

      row.independentStart=await page.evaluate(async()=>{
        window.factReady=false;window.factCalls=0;window.factCamera=undefined;
        window.beforeCamera=viewer.camera.getSnapshot();
        window.otherTask=viewer.scene.frameTasks.addMainTask(()=>{});
        window.removeFacts=viewer.clock.onTick.addEventListener(()=>{factCalls++;const camera=viewer.camera.getSnapshot();if(Math.hypot(camera.position[0]-beforeCamera.position[0],camera.position[1]-beforeCamera.position[1],camera.position[2]-beforeCamera.position[2])>1){factCamera=camera;removeFacts();factReady=true;}});
        viewer.scene.frameTasks.removeMainTask(otherTask);
        await viewer.scene.frameTasks.enqueueWorkerCommand({moduleId:'clockCamera',version:'1',options:{}});
        return viewer.inspect();
      });
      await page.waitForFunction(()=>window.factReady);
      row.independent=await page.evaluate(()=>({camera:factCamera,calls:factCalls,snapshot:viewer.scene.getSnapshot()}));
      const expected=row.independentStart.camera;
      row.cameraDistance=Math.hypot(...row.independent.camera.position.map((value,index)=>value-expected.position[index]));
      // The registration ACK can precede or follow the one-shot;compare the captured pre-command pose instead.
      row.cameraDelta=await page.evaluate(()=>Math.hypot(...factCamera.position.map((value,index)=>value-beforeCamera.position[index])));
      assert.ok(Math.abs(row.cameraDelta-12)<1e-6);assert.ok(row.independent.calls>=1);
      row.checks.push('Removing an unrelated main task does not suppress confirmed Clock/Camera facts from a real Worker task');

      row.manual=await page.evaluate(async()=>{
        const paused=await viewer.configureRenderLoop({enabled:false,targetFrameRate:60});
        await viewer.clock.configure({startTime:start,stopTime:mapzeta.JulianDate.addSeconds(start,10,new mapzeta.JulianDate()),currentTime:start,clockRange:mapzeta.ClockRange.LOOP_STOP,clockStep:mapzeta.ClockStep.TICK_DEPENDENT,multiplier:25,shouldAnimate:true});
        window.order=[];
        const offStop=viewer.clock.onStop.addEventListener(()=>order.push('stop')),offTick=viewer.clock.onTick.addEventListener(()=>order.push('tick'));
        const before=viewer.clock.getSnapshot(),result=await viewer.clock.tick(),after=viewer.clock.getSnapshot();
        offStop();offTick();
        return {paused,before,after,order:[...order],offset:mapzeta.JulianDate.secondsDifference(result,start),snapshot:await viewer.inspect()};
      });
      assert.deepEqual(row.manual.order,['stop','tick']);assert.equal(row.manual.offset,5);
      assert.equal(row.manual.after.stopCount-row.manual.before.stopCount,2);assert.equal(row.manual.after.tickCount-row.manual.before.tickCount,1);
      assert.equal(row.manual.snapshot.frameSerial,row.manual.paused.frameSerial);
      row.checks.push('Paused manual native tick:one tick,two LOOP_STOP wraps,one stop-before-tick notification,no GPU frame');

      await page.evaluate(async()=>{
        await viewer.clock.configure({shouldAnimate:false});window.goodCalls=0;
        window.removeBad=viewer.clock.onTick.addEventListener(()=>{removeBad();throw new Error('Expected Clock listener failure');});
        window.removeGood=viewer.clock.onTick.addEventListener(()=>{goodCalls++;});
        await viewer.configureRenderLoop({enabled:true,targetFrameRate:60});
      });
      await page.waitForFunction(()=>window.goodCalls>=2);
      row.recovered=await page.evaluate(async()=>{removeGood();return {calls:goodCalls,errors:[...errors],snapshot:await viewer.configureRenderLoop({enabled:false,targetFrameRate:60})};});
      assert.deepEqual(row.recovered.errors,['Expected Clock listener failure']);assert.ok(row.recovered.calls>=2);
      row.checks.push('Throwing listener reports exactly one existing Viewer error;removal and later Clock dispatch recover');

      row.destroyed=await page.evaluate(async()=>{
        window.staleCalls=0;const old=viewer.clock,previous=old.getSnapshot();
        const remove=old.onTick.addEventListener(()=>{window.shutdown=viewer.destroy();});
        old.onTick.addEventListener(()=>{staleCalls++;old.getSnapshot();});
        const result=await old.tick();await shutdown;remove();
        let closed=false;try{old.getSnapshot();}catch{closed=true;}
        return {closed,staleCalls,listeners:old.onTick.numberOfListeners,offset:mapzeta.JulianDate.secondsDifference(result,previous.currentTime),canvasCount:document.querySelectorAll('canvas').length,terminal:received.filter(message=>message.type==='result').at(-1).snapshot,retired:[...retired],sent:[...sent],errors:[...errors]};
      });
      assert.equal(row.destroyed.closed,true);assert.equal(row.destroyed.staleCalls,0);assert.equal(row.destroyed.listeners,0);assert.equal(row.destroyed.offset,0);assert.equal(row.destroyed.canvasCount,0);
      assert.equal(row.destroyed.terminal.running,false);assert.equal(row.destroyed.terminal.resourceConnected,false);
      assert.deepEqual(row.destroyed.terminal.frameTasks,{workerCount:0,systemCount:0,mainNotificationCount:0});
      assert.equal(row.destroyed.sent.filter(message=>message.type==='destroy').length,1);assert.deepEqual(row.destroyed.errors,['Expected Clock listener failure']);
      if(probe)assert.deepEqual(row.destroyed.retired,[{textures:0,buffers:0,registry:0,requests:0,errors:[]}]);
      row.checks.push('Clock callback destroys Viewer without stale listener access;actual manual return survives and native owners close');
      await page.close();await writeFile(resolve(output,'progress.json'),JSON.stringify(report,null,2)+'\n');
    }
    assert.deepEqual(report.errors,[]);report.status='passed';
  }catch(error){report.status='failed';report.failure=error.stack??String(error);report.lastState=error.state;throw error;}
  finally{if(watchdog!==undefined)clearTimeout(watchdog);await writeFile(resolve(output,'results.json'),JSON.stringify(report,null,2)+'\n');if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);process.stdout.write('Clock feedback acceptance: '+resolve(output,'results.json')+'\n');}
}
try{await main(process.argv[2]??'tools/projectConfig.json');}catch(error){console.error(error);process.exitCode=1;}
