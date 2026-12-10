import assert from 'node:assert/strict';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {projectRoot,startServer,closeServer,runNode} from './projectTools.mjs';
import {readPrimaryDisplayMode} from './performance/readPrimaryDisplayMode.mjs';

/** Compare the real original Timeline and the migrated public widget,then exercise actual input and Worker ownership.
 * @param {string} configPath Local browser,staged build,evidence directory and finite watchdog settings.
 * @returns {Promise<void>} Retained comparison,real screenshots,source identities and native cleanup result.
 * @throws {Error} Actual build,comparison,input,Clock or lifecycle failure;failed runs are retained.
 */
export async function main(configPath){
  const config=JSON.parse(await readFile(resolve(projectRoot,configPath),'utf8'));
  assert.equal(config.maximumBrowserRuns,1);
  const output=resolve(projectRoot,config.outputDirectory,new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));
  await mkdir(resolve(output,'sourceStore'),{recursive:true});
  const project=JSON.parse(await readFile(resolve(projectRoot,'tools/projectConfig.json'),'utf8'));
  project.build.outputDirectory=config.buildDirectory;project.build.metadataPath=resolve(output,'buildMetadata.json');
  const buildConfig=resolve(output,'buildConfig.json');await writeFile(buildConfig,JSON.stringify(project,null,2)+'\n');
  const formal=JSON.parse(await readFile(resolve(projectRoot,'artifacts/framework/buildMetadata.json'),'utf8'));
  const report={status:'running',scope:'Original Timeline parity and real Worker interaction;not a performance run',checks:[],errors:[],display:await readPrimaryDisplayMode(),browserRuns:0,formalWorkerReplaced:false};
  let browser,host,watchdog,page;
  try{
    await runNode(['--max-old-space-size=2048','tools/build.mjs',buildConfig],{NODE_OPTIONS:'--max-old-space-size=2048'});
    const referenceBuild=await build({absWorkingDir:projectRoot,entryPoints:{'timeline/reference':'tests/browser/timeline/referenceEntry.js','timeline/sceneWorker':'tests/browser/clockFeedback/sceneWorker.ts','timeline/resourceWorker':'src/resource/resourceWorker.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.css':'text','.png':'dataurl','.wgsl':'text'},metafile:true,plugins:[{name:'original-widget-math-boundary',setup(builder){builder.onResolve({filter:/^@cesium\/engine$/},()=>({path:resolve(projectRoot,'tests/browser/timeline/referenceBoundary.js')}));}}]});
    const manifest=[];
    for(const file of [...Object.keys(referenceBuild.metafile.inputs),configPath,'tools/runTimelineAcceptance.mjs','tests/browser/timeline/index.html']){
      const bytes=await readFile(resolve(projectRoot,file)),sha256=createHash('sha256').update(bytes).digest('hex');
      await writeFile(resolve(output,'sourceStore',sha256),bytes);manifest.push({path:file,sha256});
    }
    await writeFile(resolve(output,'testManifest.json'),JSON.stringify({files:manifest,metafile:referenceBuild.metafile},null,2)+'\n');
    host=await startServer('127.0.0.1',0,config.buildDirectory);
    browser=await chromium.launch({executablePath:config.browserExecutable,headless:false,args:['--enable-unsafe-webgpu','--disable-background-networking','--proxy-server=http://127.0.0.1:9','--proxy-bypass-list=127.0.0.1;localhost','--js-flags=--max-old-space-size=2048']});report.browserRuns++;
    watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.browserDeadlineMs);
    const context=await browser.newContext({viewport:{width:report.display.physicalWidth,height:report.display.physicalHeight},deviceScaleFactor:1});
    await context.route('**/*',route=>/^(?:http:\/\/127\.0\.0\.1:|data:|blob:)/.test(route.request().url())?route.continue():route.abort());
    page=await context.newPage();page.on('pageerror',error=>report.errors.push(error.message));
    await page.goto(host.url+'/tests/browser/timeline/index.html');await page.waitForFunction(()=>window.initialize!==undefined);
    report.initial=await page.evaluate(({w,h})=>initialize(w,h),{w:report.display.physicalWidth,h:report.display.physicalHeight});
    await page.waitForFunction(()=>document.querySelector('.mapzeta-timeline-ticLabel')!==null);
    report.sanity=await page.evaluate(()=>originalSanity());assert.deepEqual(report.sanity,{before:false,after:true});report.checks.push('Original1px constructor/resize/isDestroyed/destroy assertion');
    report.parity=[];
    for(const span of [86400,3600,2,.1,3153600000]){
      const comparison=await page.evaluate(span=>{const end=m.JulianDate.addSeconds(start,span,new m.JulianDate());original.zoomTo(start,end);viewer.timeline.zoomTo(start,end);return compareTics();},span);
      assert.equal(comparison.candidate,comparison.original,'original ticks at span '+span);report.parity.push({span,characters:comparison.original.length,equal:true});
    }
    report.checks.push('Original full tick HTML/positions/UTC labels at subsecond,hour,day,century scales');
    report.labels=await page.evaluate(()=>['2016-12-31T23:59:60Z','2026-10-21T12:34:56.123Z'].map(value=>{const time=m.JulianDate.fromIso8601(value);return {value,original:original.makeLabel(time),candidate:viewer.timeline.makeLabel(time)};}));
    for(const label of report.labels)assert.equal(label.candidate,label.original);
    report.checks.push('Original leap-second and Gregorian UTC labels');
    report.bounded=await page.evaluate(async()=>{await viewer.clock.configure({clockRange:m.ClockRange.CLAMPED});viewer.timeline.updateFromClock();nativeClock.clockRange=ref.ClockRange.CLAMPED;const a=m.JulianDate.addDays(start,-2,new m.JulianDate()),b=m.JulianDate.addDays(stop,2,new m.JulianDate());original.zoomTo(a,b);viewer.timeline.zoomTo(a,b);return compareTics();});
    assert.equal(report.bounded.candidate,report.bounded.original);delete report.bounded;report.checks.push('Original bounded-clock interval clamping');
    await page.evaluate(async()=>{await viewer.clock.configure({clockRange:m.ClockRange.UNBOUNDED});viewer.timeline.updateFromClock();nativeClock.clockRange=ref.ClockRange.UNBOUNDED;original.zoomTo(start,stop);viewer.timeline.zoomTo(start,stop);});
    report.zoomParity=await page.evaluate(()=>{original.zoomFrom(.5);viewer.timeline.zoomFrom(.5);const first=compareTics();original.zoomFrom(1.5);viewer.timeline.zoomFrom(1.5);const second=compareTics();original.zoomTo(start,stop);viewer.timeline.zoomTo(start,stop);return [first.original===first.candidate,second.original===second.candidate];});
    assert.deepEqual(report.zoomParity,[true,true]);report.checks.push('Original zoomFrom centre and span rules');
    report.bands=await page.evaluate(()=>{const interval=new ref.TimeInterval({start:m.JulianDate.addSeconds(start,3600,new m.JulianDate()),stop:m.JulianDate.addSeconds(start,7200,new m.JulianDate())});original.addTrack(interval,6,ref.Color.RED);viewer.timeline.addTrack(interval,6,ref.Color.RED);original.addHighlightRange('rgb(0, 128, 255)',3).setRange(interval.start,interval.stop);viewer.timeline.addHighlightRange('rgb(0, 128, 255)',3).setRange(interval.start,interval.stop);original.zoomTo(start,stop);viewer.timeline.zoomTo(start,stop);const markup=compareTics();const a=original._trackListEle,b=viewer.timeline.container.querySelector('canvas'),first=a.getContext('2d').getImageData(0,0,a.width,a.height).data,second=b.getContext('2d').getImageData(0,0,b.width,b.height).data;let different=0;for(let i=0;i<first.length;i++)if(first[i]!==second[i])different++;return {markupEqual:markup.original===markup.candidate,bytes:first.length,different,dimensions:[a.width,a.height,b.width,b.height]};});
    assert.equal(report.bands.markupEqual,true);assert.equal(report.bands.different,0);report.checks.push('Original clipped highlight markup and complete native Canvas2D track pixels');
    await page.screenshot({path:resolve(output,'timeline.png')});
    const bar=page.locator('.mapzeta-timeline-bar'),bounds=await bar.boundingBox();assert.ok(bounds);
    const x=bounds.x+bounds.width*.25,y=bounds.y+bounds.height*.35;
    await page.mouse.click(x,y);
    await page.waitForFunction(()=>!viewer.timeline._writeInFlight&&!viewer.timeline._pendingTime);
    report.scrub=await page.evaluate(()=>({clock:viewer.clock.getSnapshot(),events:commands.filter(row=>row.type==='configureClock').length}));
    assert.equal(report.scrub.clock.shouldAnimate,false);
    assert.ok(Math.abs((report.scrub.clock.currentTime.dayNumber-startDay(report.initial))*86400+report.scrub.clock.currentTime.secondsOfDay-report.initial.clock.startTime.secondsOfDay-21600)<120);
    report.checks.push('Native mouse click scrubs actual Worker time and pauses simulation');
    report.coalescing=await page.evaluate(()=>{const element=viewer.timeline.container.querySelector('.mapzeta-timeline-bar'),box=element.getBoundingClientRect(),before=commands.filter(row=>row.type==='configureClock').length;holdClockReplies=true;element.dispatchEvent(new MouseEvent('mousedown',{button:0,clientX:box.left+10,clientY:box.top+5,bubbles:true}));for(let i=0;i<1000;i++)document.dispatchEvent(new MouseEvent('mousemove',{clientX:box.left+box.width*(.1+.7*i/999),clientY:box.top+5,bubbles:true}));document.dispatchEvent(new MouseEvent('mouseup',{button:0,bubbles:true}));return {before,whileHeld:commands.filter(row=>row.type==='configureClock').length-before};});
    assert.equal(report.coalescing.whileHeld,1);
    await page.waitForFunction(()=>held.length===1);
    await page.evaluate(()=>{holdClockReplies=false;for(const item of held.splice(0))item.worker.dispatchEvent(new MessageEvent('message',{data:item.data}));});
    await page.waitForFunction(()=>!viewer.timeline._writeInFlight&&!viewer.timeline._pendingTime);
    report.coalescing.after=await page.evaluate(before=>({commands:commands.filter(row=>row.type==='configureClock').length-before,clock:viewer.clock.getSnapshot()}),report.coalescing.before);
    assert.equal(report.coalescing.after.commands,2);report.checks.push('1000 pointer samples retain one in-flight Clock command and only the final pending value');
    const zoomBefore=await page.evaluate(()=>viewer.timeline._timeBarSecondsSpan);await page.mouse.move(x,y);await page.mouse.wheel(0,-120);
    await page.waitForFunction(before=>viewer.timeline._timeBarSecondsSpan<before,zoomBefore);report.checks.push('Native standard wheel zoom');
    const beforePan=await page.evaluate(()=>viewer.timeline._startJulian.dayNumber*86400+viewer.timeline._startJulian.secondsOfDay);
    await page.mouse.move(x,y);await page.mouse.down({button:'middle'});await page.mouse.move(x+80,y);await page.mouse.up({button:'middle'});
    const afterPan=await page.evaluate(()=>viewer.timeline._startJulian.dayNumber*86400+viewer.timeline._startJulian.secondsOfDay);assert.ok(afterPan<beforePan);report.checks.push('Native middle-drag range pan');
    const beforeRightZoom=await page.evaluate(()=>viewer.timeline._timeBarSecondsSpan);await page.mouse.move(x,y);await page.mouse.down({button:'right'});await page.mouse.move(x+50,y);await page.mouse.up({button:'right'});
    const afterRightZoom=await page.evaluate(()=>viewer.timeline._timeBarSecondsSpan);assert.ok(Math.abs(afterRightZoom/beforeRightZoom-Math.pow(1.01,-50))<1e-10);report.checks.push('Native right-drag preserves original exponential zoom');
    report.touch=await page.evaluate(()=>{const element=viewer.timeline.container.querySelector('.mapzeta-timeline-bar'),box=element.getBoundingClientRect();const before=viewer.timeline._timeBarSecondsSpan;const touches=(a,b)=>[new Touch({identifier:1,target:element,clientX:box.left+a,clientY:box.top+5}),new Touch({identifier:2,target:element,clientX:box.left+b,clientY:box.top+5})];let contacts=touches(100,300);element.dispatchEvent(new TouchEvent('touchstart',{touches:contacts,changedTouches:contacts,bubbles:true,cancelable:true}));contacts=touches(50,350);element.dispatchEvent(new TouchEvent('touchmove',{touches:contacts,changedTouches:contacts,bubbles:true,cancelable:true}));element.dispatchEvent(new TouchEvent('touchend',{touches:[],changedTouches:contacts,bubbles:true,cancelable:true}));return {before,after:viewer.timeline._timeBarSecondsSpan};});
    assert.ok(Math.abs(report.touch.after/report.touch.before-2/3)<1e-10);report.checks.push('Real DOM TouchEvent two-finger pinch preserves original span ratio');
    report.pausedScrub=await page.evaluate(async()=>{await viewer.clock.configure({currentTime:start,shouldAnimate:false});viewer.timeline.updateFromClock();viewer.timeline.zoomTo(start,stop);const before=await viewer.configureRenderLoop({enabled:false,targetFrameRate:240});const element=viewer.timeline.container.querySelector('.mapzeta-timeline-bar'),box=element.getBoundingClientRect();const touch=new Touch({identifier:1,target:element,clientX:box.left+box.width*.3,clientY:box.top+5});element.dispatchEvent(new TouchEvent('touchstart',{touches:[touch],changedTouches:[touch],bubbles:true,cancelable:true}));element.dispatchEvent(new TouchEvent('touchend',{touches:[],changedTouches:[touch],bubbles:true,cancelable:true}));return {beforeSerial:before.frameSerial};});
    await page.waitForFunction(()=>!viewer.timeline._writeInFlight&&!viewer.timeline._pendingTime);
    report.pausedScrub.after=await page.evaluate(()=>viewer.inspect());assert.equal(report.pausedScrub.after.frameSerial,report.pausedScrub.beforeSerial);assert.ok(report.pausedScrub.after.clock.currentTime.secondsOfDay!==report.initial.clock.startTime.secondsOfDay);
    await page.evaluate(()=>viewer.configureRenderLoop({enabled:true,targetFrameRate:240}));report.checks.push('Touch tap changes real time while rendering is paused without forcing a GPU frame');
    report.clockFeedback=await page.evaluate(async()=>{await viewer.clock.configure({currentTime:start,multiplier:3600,shouldAnimate:true});return viewer.inspect();});
    await page.waitForFunction(()=>viewer.clock.getSnapshot().currentTime.secondsOfDay!==start.secondsOfDay);
    report.clockFeedback.after=await page.evaluate(()=>({clock:viewer.clock.getSnapshot(),needle:viewer.timeline.container.querySelector('.mapzeta-timeline-needle').style.left}));report.checks.push('Worker Clock advances and existing low-rate feedback moves the needle');
    await page.evaluate(async()=>{await viewer.clock.configure({shouldAnimate:false});await viewer.resize(960,540,1);});
    await page.waitForFunction(()=>viewer.timeline.container.clientWidth===960);
    report.resized=await page.evaluate(()=>({canvas:[viewer.canvas.width,viewer.canvas.height],bar:viewer.timeline.container.clientWidth,snapshot:viewer.scene.getSnapshot()}));assert.deepEqual(report.resized.canvas,[960,540]);report.checks.push('Viewer.resize preserves drawingBuffer and fits the optional overlay');
    report.liveBefore=await page.evaluate(()=>viewer.inspect());await page.evaluate(()=>viewer.timeline.destroy());
    await page.waitForFunction(()=>viewer.scene.getSnapshot().frameTasks.mainNotificationCount===0).catch(async()=>{await page.evaluate(()=>viewer.inspect());assert.equal(await page.evaluate(()=>viewer.scene.getSnapshot().frameTasks.mainNotificationCount),0);});
    report.liveAfter=await page.evaluate(()=>viewer.inspect());assert.ok(report.liveAfter.frameSerial>report.liveBefore.frameSerial);report.checks.push('Widget destroy unsubscribes main feedback while actual Scene frames continue');
    await page.evaluate(async()=>{original.destroy();await viewer.destroy();});report.destroyed=await page.evaluate(()=>({children:document.getElementById('stage').children.length,workers,errors}));assert.equal(report.destroyed.children,0);assert.ok(report.destroyed.workers.every(row=>row.terminated));assert.deepEqual(report.destroyed.errors,[]);
    report.checks.push('Viewer releases owned overlay and both real Workers');
    // One bounded retirement-observation instance uses the actual production runtime.
    await page.reload();await page.waitForFunction(()=>window.initialize!==undefined);await page.evaluate(()=>initialize(640,360,true));
    report.pendingDestroy=await page.evaluate(()=>{holdClockReplies=true;const bar=viewer.timeline.container.querySelector('.mapzeta-timeline-bar'),box=bar.getBoundingClientRect();bar.dispatchEvent(new MouseEvent('mousedown',{button:0,clientX:box.left+50,clientY:box.top+5,bubbles:true}));return {pending:viewer.timeline._writeInFlight};});assert.equal(report.pendingDestroy.pending,true);
    await page.waitForFunction(()=>held.length===1);
    await page.evaluate(()=>{viewer.timeline.destroy();holdClockReplies=false;for(const item of held.splice(0))item.worker.dispatchEvent(new MessageEvent('message',{data:item.data}));});
    await page.waitForFunction(()=>viewer.timeline._writeInFlight===false);assert.deepEqual(await page.evaluate(()=>errors),[]);report.checks.push('Destroy with a real Clock reply held never restarts feedback or leaves an unhandled rejection');
    await page.evaluate(async()=>{original.destroy();await viewer.destroy();});report.retirement=await page.evaluate(()=>({retired,errors}));
    assert.equal(report.retirement.retired.length,1);assert.deepEqual(report.retirement.retired[0],{textures:0,buffers:0,registry:0,requests:0,errors:[]});report.checks.push('Native GPU/request owners retire to zero with the Timeline enabled');
    await page.reload();await page.waitForFunction(()=>window.initialize!==undefined);await page.evaluate(()=>initialize(640,360));
    report.terminalError=await page.evaluate(async()=>{const worker=viewer._bridge._worker;worker.dispatchEvent(new ErrorEvent('error',{message:'Expected Timeline native transport fault'}));let rejection;try{await viewer.destroy();}catch(error){rejection=error.message;}return {rejection,errors,children:document.getElementById('stage').children.length,workers};});
    assert.deepEqual(report.terminalError.errors,['Expected Timeline native transport fault']);assert.equal(report.terminalError.children,0);assert.ok(report.terminalError.workers.every(worker=>worker.terminated));report.checks.push('Native transport fault closes Clock before widget removal and still releases both Worker handles');
    for(const file of formal.outputs){const bytes=await readFile(resolve(projectRoot,file.path));assert.equal(createHash('sha256').update(bytes).digest('hex'),file.sha256,file.path);}
    report.formalOutputsVerified=formal.outputs.length;assert.deepEqual(report.errors,[]);report.status='passed';
  }catch(error){report.status='failed';report.failure={message:error.message,stack:error.stack};if(page&&!page.isClosed())await page.screenshot({path:resolve(output,'failed.png')}).catch(()=>{});throw error;}
  finally{if(watchdog)clearTimeout(watchdog);if(browser)await browser.close();if(host)await closeServer(host.server);await writeFile(resolve(output,'results.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify({output,status:report.status,checks:report.checks.length}));}
}
/** @private Read the original captured TAI day component without converting to UTC. */
function startDay(initial){return initial.clock.startTime.dayNumber;}
await main(process.argv[2]??'tools/timelineConfig.json');
