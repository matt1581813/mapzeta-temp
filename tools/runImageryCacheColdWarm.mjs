import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright-core';
import {closeServer,projectRoot,readProjectConfig,startServer} from './projectTools.mjs';
import {readPrimaryDisplayMode} from './performance/readPrimaryDisplayMode.mjs';
import {NetworkProtocolObserver} from './performance/NetworkProtocolObserver.mjs';

const exec=promisify(execFile),IMAGERY='https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',PREFIX=IMAGERY.split('{')[0],LABEL={width:620,height:120};

/** @private Await the frozen full-scene convergence on consecutive new frames; host polling only, never inside a frame. */
async function _ready(page,timeoutMs){const until=Date.now()+timeoutMs;let previous=-1,stable=0,state;while(Date.now()<until){state=await page.evaluate(()=>viewer.inspect());const errors=await page.evaluate(()=>window.errors);assert.deepEqual(errors,[]);if(state.frameSerial!==previous){const ready=state.globe?.tilesLoaded&&state.imagery?.tilesLoaded&&state.imagery.visibleLayers===20&&state.imagery.pendingImages===0&&state.environment?.status==='ready'&&state.hdr?.status==='ready'&&['ready','disabled'].includes(state.antiAliasing?.status);stable=ready?stable+1:0;previous=state.frameSerial;if(stable===3)return state;}await delay(50);}throw Object.assign(new Error('20-layer cached scene did not converge within 180 s'),{state});}

/** @private Wait until accepted bytes stop being written (3 equal one-second samples, no outstanding leases), at most 60 s. */
async function _settledWrites(page){let previous,equal=0,stats;for(let turn=0;turn<60;turn++){stats=await page.evaluate(()=>cache.getStats());equal=previous!==undefined&&stats.writes===previous&&stats.outstandingLeases===0&&stats.pendingLeaseRequests===0?equal+1:0;previous=stats.writes;if(equal===3)return {stats,settled:true};await delay(1000);}return {stats,settled:false};}

/** @private One phase in a persistent profile: launch, converge, record, destroy, close. */
async function _phase(name,profile,host,display,output,project,partitionId){
  const result={name,errors:[],requestFailures:[]},network={requests:0,started:[],finished:[]};const context=await chromium.launchPersistentContext(profile,{executablePath:project.tests.browserExecutable,headless:false,viewport:null,args:['--enable-unsafe-webgpu','--start-fullscreen','--window-position=0,0','--remote-debugging-port=0']});let observer;
  try{
    const page=context.pages()[0]??await context.newPage();page.on('pageerror',error=>result.errors.push(error.message));page.on('console',message=>{if(message.type()==='error')result.errors.push(message.text());});page.on('request',request=>{if(request.url().startsWith(PREFIX)){network.requests++;network.started.push(request.url());}});page.on('requestfinished',request=>{if(request.url().startsWith(PREFIX))network.finished.push(request.url());});page.on('requestfailed',request=>{if(request.url().startsWith(PREFIX))result.requestFailures.push({url:request.url(),failure:request.failure()?.errorText});});
    const target=(await (await context.newCDPSession(page)).send('Target.getTargetInfo')).targetInfo;observer=await NetworkProtocolObserver.start({send:async()=>({arguments:['--user-data-dir='+profile]})},target.targetId,PREFIX);
    const started=Date.now();await page.goto(host.url+'/tests/browser/imageryCacheColdWarm/index.html');await page.waitForFunction(()=>window.initialize!==undefined);
    result.initial=await page.evaluate(c=>window.initialize(c),{testName:'缓存冷/热网址核对 2026-11-07 · 20层Esri · '+(name==='cold'?'冷启动（空缓存）':'热启动（读缓存）'),phase:'加载中',partitionId,layerCount:20,imageryUrl:IMAGERY,longitude:105,latitude:25,altitude:10000000,width:display.physicalWidth,height:display.physicalHeight});
    assert.equal(result.initial.width,display.physicalWidth);assert.equal(result.initial.height,display.physicalHeight);assert.equal(result.initial.policy.persisted,true);
    result.state=await _ready(page,180000);result.convergedMs=Date.now()-started;result.requestsAtConvergence=network.requests;
    await page.evaluate(()=>window.setTestPhase('已收敛，等待缓存写入'));result.writes=await _settledWrites(page);await page.evaluate(()=>window.setTestPhase('截图'));await delay(500);
    const bytes=await page.screenshot({path:resolve(output,name+'.png')});result.screenshotSha256=createHash('sha256').update(bytes).digest('hex');result.requests=network.requests;await writeFile(resolve(output,name+'-urls.json'),JSON.stringify({started:network.started,finished:network.finished,failed:result.requestFailures},null,2)+'\n');result.urls={started:network.started.length,uniqueStarted:new Set(network.started).size,finished:network.finished.length,uniqueFinished:new Set(network.finished).size};
    const native=await observer.finish();result.nativeNetwork={records:native.records.length,overflow:native.overflow,incompleteRequests:native.incompleteRequests,fromDiskCache:native.records.filter(row=>row.fromDiskCache).length,failed:native.records.filter(row=>row.errorText!==undefined).length,targets:native.targets.map(t=>({type:t.type,url:t.url})),errors:native.errors};
    result.final=await page.evaluate(async()=>{const stats=await cache.getStats(),policyStats=await cache.getStats(policy);await viewer.destroy();return {stats,policyStats};});
    return {result,bytes,network};
  }finally{observer?.close();await context.close();}
}

/** Run the frozen single 20-layer Esri cold/warm pair; failures retain every observation and are never retried.
 * @param {string} planDirectory Frozen plan/budget directory.
 * @returns {Promise<void>} Writes report.json and both screenshots.
 * @throws {Error} After writing the failure report.
 */
export async function main(planDirectory){
  const budgetPath=resolve(projectRoot,planDirectory,'budget.json'),budget=JSON.parse(await readFile(budgetPath,'utf8'));assert.ok(budget.runsUsed<budget.approvedRuns,'The approved budget is already used; do not rerun.');budget.runsUsed++;budget.startedAt=new Date().toISOString();await writeFile(budgetPath,JSON.stringify(budget,null,2)+'\n');
  const id=new Date().toISOString().replaceAll(':','-').replaceAll('.','-'),output=resolve(projectRoot,planDirectory,'runs',id),profile=resolve(output,'profile');await mkdir(profile,{recursive:true});const project=await readProjectConfig('tools/projectConfig.json'),report={status:'running',pid:process.pid,id,phases:[]};let host;
  try{
    const ordinary=JSON.parse(await readFile(project.build.metadataPath,'utf8'));for(const item of [...ordinary.sources,...ordinary.outputs])assert.equal(createHash('sha256').update(await readFile(item.path)).digest('hex'),item.sha256,item.path);await writeFile(resolve(output,'buildMetadata.json'),JSON.stringify(ordinary,null,2)+'\n');
    report.inputs=[];for(const path of ['tools/runImageryCacheColdWarm.mjs','tests/browser/imageryCacheColdWarm/index.html',planDirectory+'/plan.md'])report.inputs.push({path,sha256:createHash('sha256').update(await readFile(path)).digest('hex')});
    report.display=await readPrimaryDisplayMode();const {stdout}=await exec('C:/Windows/System32/nvidia-smi.exe',['--query-gpu=utilization.gpu','--format=csv,noheader,nounits'],{windowsHide:true});report.entryGpuPercent=Number(stdout.trim());assert.ok(report.entryGpuPercent<60,'Whole-card GPU is busy before entry');
    host=await startServer('127.0.0.1',0);const cold=await _phase('cold',profile,host,report.display,output,project,id);report.phases.push(cold.result);await writeFile(resolve(output,'report.json'),JSON.stringify(report,null,2)+'\n');console.log('COLD '+JSON.stringify({convergedMs:cold.result.convergedMs,requests:cold.result.requests,writes:cold.result.writes.stats.writes,settled:cold.result.writes.settled}));
    await delay(3000);const warm=await _phase('warm',profile,host,report.display,output,project,id);report.phases.push(warm.result);console.log('WARM '+JSON.stringify({convergedMs:warm.result.convergedMs,requests:warm.result.requests,hits:warm.result.final.stats.hits}));
    const comparer=await chromium.launch({executablePath:project.tests.browserExecutable,headless:true});try{const page=await comparer.newPage();await page.goto(host.url+'/tests/browser/imageryCacheColdWarm/index.html');await page.waitForFunction(()=>window.comparePngs!==undefined);report.pixels=await page.evaluate(([a,b,e])=>window.comparePngs(a,b,e),[cold.bytes.toString('base64'),warm.bytes.toString('base64'),LABEL]);}finally{await comparer.close();}
    const coldDone=new Set(cold.network.finished),repeated=[...new Set(warm.network.started)].filter(url=>coldDone.has(url));report.urlComparison={coldFinishedUnique:coldDone.size,coldStartedUnique:new Set(cold.network.started).size,warmStartedUnique:new Set(warm.network.started).size,warmRequestsForColdFinishedUrls:repeated.length,repeatedSample:repeated.slice(0,20)};const c=cold.result,w=warm.result,checks={converged:c.state!==undefined&&w.state!==undefined,coldWrites:c.final.stats.writes>0,coldStorageErrors:c.final.stats.storageErrors===0&&c.final.stats.quotaErrors===0,coldWritesSettled:c.writes.settled,warmNoRepeatOfColdDownloads:repeated.length===0,warmHitsCoverColdWrites:w.final.stats.hits>=c.final.stats.writes,coldAllRequestsCached:coldDone.size===c.final.stats.writes&&c.requestFailures.length===0,warmStorageErrors:w.final.stats.storageErrors===0&&w.final.stats.quotaErrors===0,noErrors:c.errors.length===0&&w.errors.length===0,pixels:report.pixels.sizeMismatch===undefined&&report.pixels.withinFourFraction>=.995&&report.pixels.meanAbsoluteDifference<=1};report.checks=checks;report.status=Object.values(checks).every(Boolean)?'passed':'failed';
  }catch(error){report.status='failed';report.error={message:error.message,stack:error.stack,state:error.state};throw error;}
  finally{await writeFile(resolve(output,'report.json'),JSON.stringify(report,null,2)+'\n');if(host!==undefined)await closeServer(host.server);console.log('REPORT '+resolve(output,'report.json')+' '+report.status);}
}
if(process.argv[1]===fileURLToPath(import.meta.url)){try{await main(process.argv[2]??'artifacts/migration/imageryCacheColdWarm');}catch(error){console.error(error);process.exitCode=1;}}
