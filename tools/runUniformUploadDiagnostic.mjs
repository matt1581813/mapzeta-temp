import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {projectRoot,readProjectConfig,closeServer} from './projectTools.mjs';
import {startOptimizedCesiumServer} from './performance/startOptimizedCesiumServer.mjs';
import {readPrimaryDisplayMode} from './performance/readPrimaryDisplayMode.mjs';
import {startWholeCardTelemetry} from './performance/startWholeCardTelemetry.mjs';
import {waitForPerformanceReady} from './runRandomMotionPerformance.mjs';

/** @private Hash exact recorded bytes outside the rendered frame. */
function _sha(bytes){return createHash('sha256').update(bytes).digest('hex');}

/** @private Check all declared product/core inputs without treating new diagnostic files as product changes. */
async function _verify(path){const m=JSON.parse(await readFile(path,'utf8')),rows=m.files.filter(row=>row.path.startsWith('src/')||row.path.startsWith('packages/cesiumCore/'));for(const row of rows)assert.equal(_sha(await readFile(row.path)),row.sha256,row.path);return rows.length;}

/** Summarize native ranges without guessing whether a wider upload is semantically safe.
 * @private
 * @param {object} data Stopped fixed-width frame/write rows plus native buffer metadata.
 * @returns {object} Exact per-frame counts/bytes and per-buffer ranges;not elapsed-time performance.
 * @throws {Error} Missing rows,overflow or a mismatch between actual native calls and frame rows.
 */
function _summarize(data){
  assert.equal(data.overflow,false);assert.equal(data.submitted,data.configuration.frames);assert.equal(data.frameCount,data.submitted);
  const byBuffer=new Map(data.buffers.map(row=>[row.id,{...row,calls:0,bytes:0}])),frameRows=[];
  for(let f=0;f<data.frameCount;f++){const at=f*data.frameColumns.length,attempt=data.frames[at],ranges=new Map();let calls=0,bytes=0;
    for(let w=0;w<data.writeCount;w++){const base=w*data.writeColumns.length;if(data.writes[base]!==attempt)continue;const id=data.writes[base+1],offset=data.writes[base+2],length=data.writes[base+3],buffer=byBuffer.get(id);buffer.calls++;buffer.bytes+=length;calls++;bytes+=length;let row=ranges.get(id);if(row===undefined){row={id,label:buffer.label,calls:0,bytes:0,first:Infinity,last:0,ranges:[]};ranges.set(id,row);}row.calls++;row.bytes+=length;row.first=Math.min(row.first,offset);row.last=Math.max(row.last,offset+length);row.ranges.push({offset,bytes:length});}
    assert.equal(calls,data.frames[at+6]);frameRows.push({attempt,serialBefore:data.frames[at+2],serialAfter:data.frames[at+3],draws:data.frames[at+4],calls,bytes,buffers:[...ranges.values()]});
  }
  return {submitted:data.submitted,totalCalls:frameRows.reduce((sum,row)=>sum+row.calls,0),totalBytes:frameRows.reduce((sum,row)=>sum+row.bytes,0),outsideFrameCalls:data.writeCount-frameRows.reduce((sum,row)=>sum+row.calls,0),buffers:[...byBuffer.values()],frames:frameRows};
}

/** Run one frozen,source-bound finite native upload attribution experiment.
 * @param {string} configPath JSON with outputDirectory,productBaseline,two ready geodetic poses,16/32 frame windows and existing20-layer scene options.
 * @returns {Promise<void>} Raw ranges,source identities,physical display,host GPU records and real recovery/retirement.
 * @throws {Error} Actual source,build,native or evidence failure;failed attempts are retained without automatic retry.
 */
export async function main(configPath){
  const c=JSON.parse(await readFile(configPath,'utf8')),project=await readProjectConfig('tools/projectConfig.json'),out=c.outputDirectory+'/'+new Date().toISOString().replaceAll(':','-').replaceAll('.','-');await mkdir(out+'/sourceStore',{recursive:true});
  const report={status:'running',scope:'Finite native uniform upload attribution;not performance acceptance',configuration:c,windows:[],errors:[],startedWorkers:[],closedWorkers:[]};let monitor,host,browser,watchdog;
  try{
    report.productInputs=await _verify(c.productBaseline);report.display=await readPrimaryDisplayMode();monitor=startWholeCardTelemetry();await monitor.ready;report.entryGpuPercent=monitor.rows[0].gpuPercent;
    if(report.entryGpuPercent>=60){report.status='waitingForGpu';return;}
    const built=await build({absWorkingDir:projectRoot,entryPoints:{'uniformUpload/sceneWorker':'tests/browser/uniformUpload/sceneWorker.ts','uniformUpload/resourceWorker':'src/resource/resourceWorker.ts','performance/motionTask':'tests/browser/performance/motionTask.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',loader:{'.wgsl':'text'},metafile:true}),sources=[];
    for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),configPath,'tools/runUniformUploadDiagnostic.mjs','tools/performance/startOptimizedCesiumServer.mjs','tools/performance/readPrimaryDisplayMode.mjs','tools/performance/startWholeCardTelemetry.mjs','tools/runRandomMotionPerformance.mjs','tests/browser/performance/index.html','package-lock.json']){const bytes=await readFile(path),sha256=_sha(bytes),snapshot=out+'/sourceStore/'+sha256;await writeFile(snapshot,bytes);sources.push({path,sha256,snapshot});}
    await writeFile(out+'/sourceManifest.json',JSON.stringify({sources,metafile:built.metafile},null,2)+'\n');await writeFile(out+'/buildMetadata.json',await readFile(project.build.metadataPath));
    host=await startOptimizedCesiumServer(out);browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:true,args:['--enable-unsafe-webgpu']});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},c.maximumMs);
    const page=await browser.newPage({viewport:{width:report.display.physicalWidth,height:report.display.physicalHeight},deviceScaleFactor:1});page.setDefaultTimeout(c.timeoutMs);page.on('pageerror',error=>report.errors.push(error.message));page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});page.on('worker',worker=>{report.startedWorkers.push(worker.url());worker.on('close',()=>report.closedWorkers.push(worker.url()));});
    await page.goto(host.url+'/tests/browser/performance/index.html');await page.waitForFunction(()=>window.initialize!==undefined);
    report.initial=await page.evaluate(config=>window.initialize(config),{...c,width:report.display.physicalWidth,height:report.display.physicalHeight,performanceWorkerBaseUrl:'/testAssets/uniformUpload/'});assert.equal(report.initial.presentation.width,report.display.physicalWidth);assert.equal(report.initial.presentation.height,report.display.physicalHeight);
    const worker=page.workers().find(value=>value.url().endsWith('/uniformUpload/sceneWorker.js'));assert.ok(worker);await worker.evaluate(async url=>(await import(url)).finishStartupObservation(),worker.url());
    for(let index=0;index<c.poses.length;index++){
      const pose=c.poses[index];await page.evaluate(async pose=>viewer.camera.setView({destination:m.Cartesian3.fromDegrees(pose.longitude,pose.latitude,pose.altitude),orientation:{heading:0,pitch:-Math.PI/2,roll:0}}),pose);
      const ready=await waitForPerformanceReady(page,c.timeoutMs,3,worker,c.layerCount);await page.screenshot({path:out+'/pose'+index+'-ready.png'});
      for(const moving of [false,true]){
        const name='pose'+index+(moving?'-moving':'-stationary'),configuration={name,frames:moving?c.movingFrames:c.stationaryFrames,pose,...(moving?{delta:c.motionDelta}:{})};await page.evaluate(name=>setTestPhase(name+' · uniform范围采样 · 非性能验收'),name);
        await worker.evaluate(async({url,configuration})=>(await import(url)).recordUniformUploads(configuration),{url:worker.url(),configuration});
        const data=await worker.evaluate(async url=>(await import(url)).exportUniformUploads(),worker.url());await writeFile(out+'/'+name+'-samples.json',JSON.stringify(data)+'\n');const summary=_summarize(data);await writeFile(out+'/'+name+'-summary.json',JSON.stringify(summary,null,2)+'\n');assert.deepEqual(data.ordinary.errors,[]);report.windows.push({name,ready,data:out+'/'+name+'-samples.json',summary:out+'/'+name+'-summary.json',submitted:summary.submitted,calls:summary.totalCalls,bytes:summary.totalBytes});
      }
    }
    await page.evaluate(async pose=>viewer.camera.setView({destination:m.Cartesian3.fromDegrees(pose.longitude,pose.latitude,pose.altitude),orientation:{heading:0,pitch:-Math.PI/2,roll:0}}),c.poses[0]);report.recovery=await waitForPerformanceReady(page,c.timeoutMs,3,worker,c.layerCount);await page.screenshot({path:out+'/recovered.png'});await page.evaluate(()=>viewer.destroy());await page.waitForFunction(()=>window.retired!==undefined);report.final=await page.evaluate(()=>retired);assert.deepEqual(report.final,{textures:0,buffers:0,registry:0,requests:0,errors:[]});assert.deepEqual(report.errors,[]);report.productInputsAfter=await _verify(c.productBaseline);report.status='passed';
  }catch(error){report.status='failed';report.failure=error.stack??String(error);report.failureState=error.state;report.failurePreparation=error.preparation;process.exitCode=1;}
  finally{if(watchdog!==undefined)clearTimeout(watchdog);if(browser!==undefined)await browser.close();if(host!==undefined){await writeFile(out+'/servedSources.json',JSON.stringify([...host.records.values()],null,2)+'\n');await closeServer(host.server);}if(monitor!==undefined){monitor.child.kill();report.telemetryExit=await monitor.done;await writeFile(out+'/wholeCardGpu.json',JSON.stringify(monitor.rows)+'\n');}await writeFile(out+'/results.json',JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify({status:report.status,output:out,windows:report.windows.map(row=>({name:row.name,submitted:row.submitted,calls:row.calls,bytes:row.bytes})),failure:report.failure}));}
}
if(process.argv[1]===fileURLToPath(import.meta.url))await main(process.argv[2]??'tools/uniformUploadDiagnosticConfig.json');
