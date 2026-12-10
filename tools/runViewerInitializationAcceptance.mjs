import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {projectRoot,readProjectConfig,startServer,closeServer} from './projectTools.mjs';

/** Accept cancellation before startup,during a native GPU wait,at ACK publication and after a normal Viewer becomes ready.
 * @param {string} configPath Existing real-browser executable,build metadata and finite functional deadline.
 * @returns {Promise<void>} Actual native Worker closures,abort identity,unchanged normal Scene frames/pixels and retained source/output evidence.
 * @throws {Error} Any native/protocol/ownership/assertion failure;all available adverse data remains in results.json.
 */
export async function main(configPath){
  const c=await readProjectConfig(configPath),output=resolve(projectRoot,'artifacts/migration/viewerInitialization/browser',new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));
  await mkdir(output,{recursive:true});await writeFile(resolve(output,'buildMetadata.json'),await readFile(c.build.metadataPath));
  const built=await build({absWorkingDir:projectRoot,entryPoints:{'viewerInitialization/sceneWorker':'tests/browser/viewerInitialization/sceneWorker.ts','viewerInitialization/resourceWorker':'src/resource/resourceWorker.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',metafile:true,loader:{'.wgsl':'text'}}),sources=[];
  for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),configPath,'tools/runViewerInitializationAcceptance.mjs','tests/browser/viewerInitialization/index.html','package-lock.json'])sources.push({path,sha256:createHash('sha256').update(await readFile(path)).digest('hex')});
  await writeFile(resolve(output,'testBuildMetadata.json'),JSON.stringify({sources,metafile:built.metafile},null,2)+'\n');
  const report={status:'running',scope:'Functional160x90;native completion externally held after actual GPU work,not a driver-hang or performance test',checks:[],workers:[],errors:[]};
  let browser,host,watchdog;
  try{
    host=await startServer('127.0.0.1',0);browser=await chromium.launch({executablePath:c.tests.browserExecutable,headless:false,args:['--enable-unsafe-webgpu']});
    watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},c.tests.browserTimeoutMs);
    const page=await browser.newPage({viewport:{width:400,height:300},deviceScaleFactor:1}),closures=[];
    page.on('pageerror',error=>report.errors.push(error.message));page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});
    /** Observe the browser's actual Worker targets and closure events;no product state is polled. */
    page.on('worker',worker=>{const row={url:worker.url(),closed:false};report.workers.push(row);closures.push(new Promise(complete=>worker.on('close',()=>{row.closed=true;complete();})));});
    await page.goto(host.url+'/tests/browser/viewerInitialization/index.html');await page.waitForFunction(()=>window.m!==undefined);
    report.preAborted=await page.evaluate(async()=>{const controller=new AbortController(),reason=new DOMException('cancel before native startup','AbortError');controller.abort(reason);let sameReason=false;try{await m.Viewer.create('stage',{signal:controller.signal,globe:false});}catch(error){sameReason=error===reason;}return {sameReason,workers:workerRecords.length,canvases:document.querySelectorAll('#stage canvas').length};});
    assert.deepEqual(report.preAborted,{sameReason:true,workers:0,canvases:0});report.checks.push('pre-aborted-startup-no-native-owners');

    await page.evaluate(()=>window.beginHeld());report.held=await page.evaluate(()=>window.heldReached);
    assert.equal(report.held.nativeCompletionReached,true);assert.equal(report.held.copies,1);assert.equal(report.held.completionRequests,1);assert.equal(report.held.sceneSubmitCalls,0);assert.ok(report.held.adapter.vendor.length>0);assert.equal(/swiftshader|software|warp/i.test(JSON.stringify(report.held.adapter)),false);
    await page.evaluate(()=>window.startupController.abort(window.abortReason));report.heldOutcome=await page.evaluate(()=>window.result);
    assert.deepEqual(report.heldOutcome,{published:false,sameReason:true,name:'AbortError',message:'held initialization cancelled'});await Promise.all(closures.slice(0,2));
    report.afterHeld=await page.evaluate(()=>({workers:workerRecords.map(row=>({...row})),canvases:document.querySelectorAll('#stage canvas').length}));
    assert.equal(report.afterHeld.canvases,0);assert.deepEqual(report.afterHeld.workers.map(row=>row.terminateCalls),[1,1]);assert.equal(report.workers.length,2);report.checks.push('held-native-gpu-startup-abort-closes-both-workers');

    await page.evaluate(()=>window.beginAckRace());report.ackOutcome=await page.evaluate(()=>window.result);report.ackObserved=await page.evaluate(()=>window.ackObserved);
    assert.deepEqual(report.ackOutcome,{published:false,sameReason:true,name:'AbortError',message:'cancel after ACK'});assert.equal(typeof report.ackObserved.frameSerial,'number');assert.equal(report.ackObserved.insideNativeCallback,true);await Promise.all(closures.slice(2,4));
    report.afterAck=await page.evaluate(()=>({terminates:workerRecords.slice(2,4).map(row=>row.terminateCalls),canvases:document.querySelectorAll('#stage canvas').length}));
    assert.deepEqual(report.afterAck,{terminates:[1,1],canvases:0});assert.equal(report.workers.length,4);report.checks.push('ack-resolved-before-abort-does-not-publish-closed-viewer');

    report.ready=await page.evaluate(async()=>{document.getElementById('case').textContent='MapZeta：取消后恢复与真实新帧（正式 Worker，160×90）';window.abortAfterAck=false;window.readyController=new AbortController();window.viewer=await m.Viewer.create('stage',{globe:false,width:160,height:90,pixelRatio:1,clearColor:[.125,.25,.5,1],signal:readyController.signal});viewer.addEventListener('error',event=>errors.push(event.message));return viewer.inspect();});
    await page.evaluate(()=>waitHostFrames(8));report.beforeLateAbort=await page.evaluate(()=>viewer.inspect());assert.ok(report.beforeLateAbort.frameSerial>0);
    const beforePng=await page.locator('#stage canvas').screenshot({path:resolve(output,'before-late-abort.png')});
    await page.evaluate(async()=>{readyController.abort(new Error('late signal must be detached'));await waitHostFrames(30);});
    report.afterLateAbort=await page.evaluate(()=>viewer.inspect());assert.equal(report.afterLateAbort.running,true);assert.ok(report.afterLateAbort.frameSerial>report.ready.frameSerial+5);
    const png=await page.locator('#stage canvas').screenshot({path:resolve(output,'recovered.png')});
    report.pixel=await page.evaluate(async encoded=>{const image=await createImageBitmap(await(await fetch('data:image/png;base64,'+encoded)).blob()),canvas=new OffscreenCanvas(image.width,image.height),context=canvas.getContext('2d');context.drawImage(image,0,0);image.close();return Array.from(context.getImageData(80,45,1,1).data);},png.toString('base64'));
    // Exact full-image equality tests this cancellation contract directly.The original Framework clear-color precision gate remains unchanged and runs separately.
    report.imageIdentity={before:createHash('sha256').update(beforePng).digest('hex'),after:createHash('sha256').update(png).digest('hex')};assert.equal(report.imageIdentity.before,report.imageIdentity.after);assert.ok(report.pixel[0]>0&&report.pixel[1]>report.pixel[0]&&report.pixel[2]>report.pixel[1]&&report.pixel[3]===255);
    report.beforeDestroy=await page.evaluate(()=>workerRecords.slice(4).map(row=>row.terminateCalls));assert.deepEqual(report.beforeDestroy,[0,0]);report.checks.push('normal-ready-detaches-signal-and-continues-native-frames-pixels');
    await page.evaluate(()=>viewer.destroy());await Promise.all(closures.slice(4));report.final=await page.evaluate(()=>({terminates:workerRecords.map(row=>row.terminateCalls),canvases:document.querySelectorAll('#stage canvas').length,errors}));
    assert.deepEqual(report.final,{terminates:[1,1,1,1,1,1],canvases:0,errors:[]});assert.equal(report.workers.length,6);assert.ok(report.workers.every(row=>row.closed));assert.deepEqual(report.errors,[]);assert.notEqual(report.watchdogExpired,true);report.status='passed';
  }catch(error){report.status='failed';report.failure=error.stack??String(error);throw error;}
  finally{if(watchdog!==undefined)clearTimeout(watchdog);await writeFile(resolve(output,'results.json'),JSON.stringify(report,null,2)+'\n');if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);process.stdout.write('Viewer initialization acceptance: '+resolve(output,'results.json')+'\n');}
}

try{await main(process.argv[2]??'tools/projectConfig.json');}catch(error){console.error(error);process.exitCode=1;}
