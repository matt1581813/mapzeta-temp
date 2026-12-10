import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir,copyFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {Matrix3,Quaternion} from '@cesium/core';
import {readProjectConfig,startServer,closeServer,projectRoot} from './projectTools.mjs';

/** Compare every actual matrix against the unchanged original STK quaternion reference at the original 1e-14 bound.
 * @param {{matrices:number[][],unavailableInitially:boolean,resultReused:boolean,loadedChunks:number,eopProvided:boolean}} actual Real main/Worker computation.
 * @param {{date:string,icrfToFixedQuaternion:{x:number,y:number,z:number,w:number}}[]} rows Frozen original independent observations.
 * @returns {number} Maximum absolute matrix-element difference.
 * @throws {Error} Missing real data/result reuse or any original precision failure.
 * @private
 */
function _compare(actual,rows){assert.equal(actual.matrices.length,rows.length);assert.equal(actual.unavailableInitially,true);assert.equal(actual.resultReused,true);assert.equal(actual.eopProvided,true);assert.equal(actual.preloadBoundaryReady,true);assert.ok(actual.loadedChunks>0);let maximum=0;for(let index=0;index<rows.length;index++){const expected=Matrix3.fromQuaternion(Quaternion.conjugate(rows[index].icrfToFixedQuaternion,new Quaternion()));for(let element=0;element<9;element++){const error=Math.abs(actual.matrices[index][element]-expected[element]);assert.ok(error<=1e-14,rows[index].date+' element '+element+': '+error);maximum=Math.max(maximum,error);}}return maximum;}

/** Verify the real public main calculation API and direct Resource Worker transport with deployed original mathematical assets.
 * @param {string} configPath Existing browser/deadline and product build configuration.
 * @returns {Promise<void>} Complete retained source,HTTP,reference and request-retirement evidence.
 * @throws {Error} Actual build,HTTP,Worker,numerical or cleanup failure.
 */
export async function main(configPath){
  const config=await readProjectConfig(configPath),output=resolve(projectRoot,'artifacts/migration/earthOrientation/browser',new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));await mkdir(output,{recursive:true});await writeFile(resolve(output,'buildMetadata.json'),await readFile(config.build.metadataPath));
  const built=await build({absWorkingDir:projectRoot,entryPoints:{'earthOrientation/worker':'tests/browser/earthOrientation/worker.ts','earthOrientation/runCalculationFixture':'tests/browser/earthOrientation/runCalculationFixture.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',metafile:true}),sources=[];
  const eop='.tmp/.build/browserTests/earthOrientation/EOP-2011-July.json';await copyFile('artifacts/migration/earthOrientation/reference/fixtures/EOP-2011-July.json',eop);
  for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),eop,'tests/browser/earthOrientation/index.html','tools/runEarthOrientationAcceptance.mjs','package-lock.json'])sources.push({path,sha256:createHash('sha256').update(await readFile(path)).digest('hex')});await writeFile(resolve(output,'testBuildMetadata.json'),JSON.stringify({sources,metafile:built.metafile},null,2)+'\n');
  const reference=JSON.parse(await readFile('artifacts/migration/earthOrientation/reference/fixtures/IcrfToFixedStkComponentsRotationData.json','utf8')),dates=reference.map(row=>row.date),report={status:'running',scope:'Calculation package and actual execution-side JSON transport; ordinary Scene precision adoption and satellite propagation remain pending',errors:[],httpRequests:[]},host=await startServer('127.0.0.1',0);let browser,watchdog;
  try{
    browser=await chromium.launch({executablePath:config.tests.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.tests.browserTimeoutMs);const page=await browser.newPage();page.on('pageerror',error=>report.errors.push(error.message));page.on('request',request=>{if(request.url().includes('IAU2006_XYS')||request.url().endsWith('EOP-2011-July.json'))report.httpRequests.push(request.url());});await page.goto(host.url+'/tests/browser/earthOrientation/index.html');await page.waitForFunction(()=>window.mapzeta!==undefined&&window.runCalculationFixture!==undefined);
    report.main=await page.evaluate(async({origin,dates})=>window.runCalculationFixture(window.mapzeta,new window.mapzeta.FetchAstronomyJsonLoader(),origin,dates),{origin:host.url,dates});report.mainMaximumError=_compare(report.main,reference);
    report.worker=await page.evaluate(({origin,dates})=>new Promise((resolveRun,rejectRun)=>{const resource=new Worker('/dist/workers/resourceWorker.js',{type:'module'}),consumer=new Worker('/testAssets/earthOrientation/worker.js',{type:'module'}),channel=new MessageChannel();/** Retire actual native Workers after the concrete result or failure. */function finish(error,value){consumer.terminate();resource.terminate();if(error)rejectRun(error);else resolveRun(value);}resource.onerror=event=>finish(new Error(event.message));consumer.onerror=event=>finish(new Error(event.message));consumer.onmessage=event=>event.data.type==='failure'?finish(new Error(event.data.message)):finish(undefined,event.data);resource.postMessage({type:'initialize',version:10,port:channel.port2,maximumInFlight:2},[channel.port2]);consumer.postMessage({port:channel.port1,origin,dates},[channel.port1]);}),{origin:host.url,dates});report.workerMaximumError=_compare(report.worker.result,reference);assert.deepEqual(report.worker.result.matrices,report.main.matrices);assert.equal(report.worker.diagnostics.ownedRequests,0);assert.equal(report.worker.diagnostics.pending,0);assert.equal(report.worker.diagnostics.remoteInFlight,0);assert.deepEqual(report.errors,[]);report.status='passed';
  }catch(error){report.status='failed';report.failure=error.stack??String(error);throw error;}
  finally{if(watchdog!==undefined)clearTimeout(watchdog);await writeFile(resolve(output,'results.json'),JSON.stringify(report,null,2)+'\n');if(browser!==undefined)await browser.close();await closeServer(host.server);console.log('Earth orientation acceptance: '+resolve(output,'results.json'));}
}
try{await main(process.argv[2]??'tools/projectConfig.json');}catch(error){console.error(error);process.exitCode=1;}
