import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright-core';
import {closeServer,projectRoot,readProjectConfig,startServer} from './projectTools.mjs';
import {readPrimaryDisplayMode} from './performance/readPrimaryDisplayMode.mjs';

const exec=promisify(execFile),UPSTREAM='https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/',LAYERS=20,PARTIAL_LAYER=7,DEAD_LAYER=13,VIEWS=[{name:'far',altitude:10000000},{name:'near',altitude:2000000}];

/** @private Frozen failure rule: dead layer always, partial layer at level >= 3, otherwise a stable ~5% hash subset. */
function _drop(layer,z,x,y){if(layer===DEAD_LAYER)return true;if(layer===PARTIAL_LAYER)return z>=3;return createHash('sha256').update(layer+'/'+z+'/'+x+'/'+y).digest()[0]<13;}

/** @private Local Esri forwarder: fetch each upstream tile once, reuse its bytes for every layer, drop the frozen subset by destroying the socket. */
async function _forwarder(){const upstream=new Map(),log=[];const server=createServer((request,response)=>{const url=new URL(request.url,'http://local'),[,,z,y,x]=url.pathname.split('/').map(Number),layer=Number(url.searchParams.get('mapzetaLayer')),entry={layer,z,x,y,t:Date.now()};log.push(entry);if(_drop(layer,z,x,y)){entry.outcome='dropped';request.socket.destroy();return;}const key=z+'/'+y+'/'+x;if(!upstream.has(key))upstream.set(key,fetch(UPSTREAM+key).then(async reply=>{if(!reply.ok)throw new Error('upstream '+reply.status);return {type:reply.headers.get('content-type')??'image/jpeg',body:Buffer.from(await reply.arrayBuffer())};}));upstream.get(key).then(({type,body})=>{entry.outcome='ok';response.writeHead(200,{'Content-Type':type,'Cache-Control':'no-store','Access-Control-Allow-Origin':'*'}).end(body);},error=>{entry.outcome='upstreamError';entry.error=error.message;upstream.delete(key);response.writeHead(502,{'Access-Control-Allow-Origin':'*'}).end();});});await new Promise(done=>server.listen(0,'127.0.0.1',done));return {server,log,url:'http://127.0.0.1:'+server.address().port};}

/** @private Await the frozen full-scene convergence on consecutive new frames; host polling only. */
async function _ready(page,timeoutMs){const until=Date.now()+timeoutMs;let previous=-1,stable=0,state;while(Date.now()<until){state=await page.evaluate(()=>viewer.inspect());if(state.frameSerial!==previous){const ready=state.globe?.tilesLoaded&&state.imagery?.tilesLoaded&&state.imagery.visibleLayers===LAYERS&&state.imagery.pendingImages===0&&state.environment?.status==='ready'&&state.hdr?.status==='ready'&&['ready','disabled'].includes(state.antiAliasing?.status);stable=ready?stable+1:0;previous=state.frameSerial;if(stable===3)return state;}await delay(50);}throw Object.assign(new Error('20-layer failure scene did not converge within 180 s'),{state});}

/** Run the frozen single 20-layer tile-failure acceptance; failures retain every observation and are never retried.
 * @param {string} planDirectory Frozen plan/budget directory.
 * @returns {Promise<void>} Writes report.json, request log and screenshots.
 * @throws {Error} After writing the failure report.
 */
export async function main(planDirectory){
  const budgetPath=resolve(projectRoot,planDirectory,'budget.json'),budget=JSON.parse(await readFile(budgetPath,'utf8'));assert.ok(budget.runsUsed<budget.approvedRuns,'The approved budget is already used; do not rerun.');budget.runsUsed++;budget.startedAt=new Date().toISOString();await writeFile(budgetPath,JSON.stringify(budget,null,2)+'\n');
  const id=new Date().toISOString().replaceAll(':','-').replaceAll('.','-'),output=resolve(projectRoot,planDirectory,'runs',id),profile=resolve(output,'profile');await mkdir(profile,{recursive:true});const project=await readProjectConfig('tools/projectConfig.json'),report={status:'running',pid:process.pid,id,phases:[],errors:[],requestFailures:[]};let host,forwarder,context;
  try{
    const ordinary=JSON.parse(await readFile(project.build.metadataPath,'utf8'));for(const item of [...ordinary.sources,...ordinary.outputs])assert.equal(createHash('sha256').update(await readFile(item.path)).digest('hex'),item.sha256,item.path);await writeFile(resolve(output,'buildMetadata.json'),JSON.stringify(ordinary,null,2)+'\n');
    report.inputs=[];for(const path of ['tools/runImageryTileFailure.mjs','tests/browser/imageryTileFailure/index.html',planDirectory+'/plan.md'])report.inputs.push({path,sha256:createHash('sha256').update(await readFile(path)).digest('hex')});
    report.display=await readPrimaryDisplayMode();const {stdout}=await exec('C:/Windows/System32/nvidia-smi.exe',['--query-gpu=utilization.gpu','--format=csv,noheader,nounits'],{windowsHide:true});report.entryGpuPercent=Number(stdout.trim());assert.ok(report.entryGpuPercent<60,'Whole-card GPU is busy before entry');
    host=await startServer('127.0.0.1',0);forwarder=await _forwarder();
    context=await chromium.launchPersistentContext(profile,{executablePath:project.tests.browserExecutable,headless:false,viewport:null,args:['--enable-unsafe-webgpu','--start-fullscreen','--window-position=0,0']});
    const page=context.pages()[0]??await context.newPage();page.on('pageerror',error=>report.errors.push(error.message));page.on('requestfailed',request=>{if(request.url().startsWith(forwarder.url))report.requestFailures.push({url:request.url(),failure:request.failure()?.errorText});});
    await page.goto(host.url+'/tests/browser/imageryTileFailure/index.html');await page.waitForFunction(()=>window.initialize!==undefined);
    const started=Date.now();report.initial=await page.evaluate(c=>window.initialize(c),{testName:'单瓦片失败验收 2026-11-07 · 20层Esri · 第8层≥3级断开、第14层全断、其余约5%断开',phase:'远景加载中',layerCount:LAYERS,imageryUrl:forwarder.url+'/esri/{z}/{y}/{x}',longitude:105,latitude:25,altitude:VIEWS[0].altitude,width:report.display.physicalWidth,height:report.display.physicalHeight});
    assert.equal(report.initial.width,report.display.physicalWidth);assert.equal(report.initial.height,report.display.physicalHeight);
    for(const view of VIEWS){const phase={name:view.name,altitude:view.altitude};report.phases.push(phase);const phaseStart=Date.now();if(view!==VIEWS[0]){await page.evaluate(name=>window.setTestPhase(name),'近景加载中');await page.evaluate(v=>window.moveTo(v),{longitude:105,latitude:25,altitude:view.altitude});}
      phase.state=await _ready(page,180000);phase.convergedMs=Date.now()-(view===VIEWS[0]?started:phaseStart);await page.evaluate(name=>window.setTestPhase(name),(view===VIEWS[0]?'远景':'近景')+'已收敛，静止观察10秒');phase.requestsAtConvergence=forwarder.log.length;await delay(10000);phase.requestsAfterStill=forwarder.log.length;phase.stillRequests=forwarder.log.slice(phase.requestsAtConvergence).map(({layer,z,x,y,outcome})=>({layer,z,x,y,outcome}));phase.stateAfterStill=await page.evaluate(()=>viewer.inspect());phase.layers=await page.evaluate(()=>window.layerStates());await page.evaluate(name=>window.setTestPhase(name),(view===VIEWS[0]?'远景':'近景')+'截图');await delay(300);await page.screenshot({path:resolve(output,view.name+'.png')});console.log('PHASE '+JSON.stringify({name:view.name,convergedMs:phase.convergedMs,requests:phase.requestsAtConvergence,still:phase.stillRequests.length,failedImages:phase.stateAfterStill.imagery.failedImages}));}
    report.errors.push(...await page.evaluate(()=>window.errors));await page.evaluate(()=>viewer.destroy());
    const byLayer=index=>forwarder.log.filter(row=>row.layer===index),partial=byLayer(PARTIAL_LAYER),dead=byLayer(DEAD_LAYER),last=report.phases.at(-1);
    report.requestSummary={total:forwarder.log.length,ok:forwarder.log.filter(r=>r.outcome==='ok').length,dropped:forwarder.log.filter(r=>r.outcome==='dropped').length,upstreamError:forwarder.log.filter(r=>r.outcome==='upstreamError').length,partialLayer:{ok:partial.filter(r=>r.outcome==='ok').length,okMaxLevel:Math.max(-1,...partial.filter(r=>r.outcome==='ok').map(r=>r.z)),droppedLevel3Plus:partial.filter(r=>r.outcome==='dropped'&&r.z>=3).length},deadLayer:{ok:dead.filter(r=>r.outcome==='ok').length,dropped:dead.filter(r=>r.outcome==='dropped').length}};
    const checks={converged:report.phases.length===VIEWS.length&&report.phases.every(p=>p.state!==undefined),allLayersReady:last.layers.length===LAYERS&&last.layers.every(l=>l.status==='ready'),noErrors:report.errors.length===0,failedImagesCounted:last.stateAfterStill.imagery.failedImages>0,partialLayerFallsBack:report.requestSummary.partialLayer.ok>0&&report.requestSummary.partialLayer.okMaxLevel<=2&&report.requestSummary.partialLayer.droppedLevel3Plus>0,deadLayerStaysReady:report.requestSummary.deadLayer.ok===0&&report.requestSummary.deadLayer.dropped>0&&last.layers[DEAD_LAYER].status==='ready',noRetryWhileStill:report.phases.every(p=>p.stillRequests.length===0)};report.checks=checks;report.status=Object.values(checks).every(Boolean)?'passed':'failed';
  }catch(error){report.status='failed';report.error={message:error.message,stack:error.stack,state:error.state};throw error;}
  finally{if(forwarder!==undefined){await writeFile(resolve(output,'requests.json'),JSON.stringify(forwarder.log)+'\n');}await writeFile(resolve(output,'report.json'),JSON.stringify(report,null,2)+'\n');if(context!==undefined)await context.close();if(forwarder!==undefined){forwarder.server.closeAllConnections();await closeServer(forwarder.server);}if(host!==undefined)await closeServer(host.server);console.log('REPORT '+resolve(output,'report.json')+' '+report.status);}
}
if(process.argv[1]===fileURLToPath(import.meta.url)){try{await main(process.argv[2]??'artifacts/migration/imageryTileFailure');}catch(error){console.error(error);process.exitCode=1;}}
