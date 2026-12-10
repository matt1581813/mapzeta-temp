import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {readProjectConfig,startServer,closeServer,projectRoot} from './projectTools.mjs';

/** Capture full native presentation bytes for exact restoration without a separate readback submit.
 * @param {import('playwright-core').Page} page Actual ordinary Viewer page.
 * @param {string} path Unique retained PNG.
 * @returns {Promise<string>} Full screenshot SHA256.
 * @throws Actual screenshot failure.
 * @private
 */
async function _capture(page,path){await page.evaluate(()=>window.waitFrames(3));return createHash('sha256').update(await page.locator('canvas').screenshot({path})).digest('hex');}
/** Preserve the original twenty transparent layers and prove inspection detaches/restores both native HDR branches.
 * @param {import('playwright-core').Browser} browser Actual hardware browser.
 * @param {string} baseUrl Existing project host.
 * @param {string} output Retained gate directory.
 * @param {object} report Mutable evidence including unfavorable samples.
 * @returns {Promise<void>} Exact full PNG restoration,real Worker rAF progression and final zero resources.
 * @throws Any native,publication,image,frame or lifecycle failure.
 * @private
 */
async function _ordinary(browser,baseUrl,output,report){
 const page=await browser.newPage();page.on('pageerror',error=>report.errors.push(error.message));await page.goto(baseUrl+'/tests/browser/mrtInspection/viewer.html');await page.waitForFunction(()=>window.initialize!==undefined);await page.evaluate(()=>window.initialize());
 const encoded=await page.evaluate(async()=>{const canvas=new OffscreenCanvas(16,16),paint=canvas.getContext('2d');paint.fillStyle='rgba(60,120,180,0.5)';paint.fillRect(0,0,16,16);return btoa(String.fromCharCode(...new Uint8Array(await(await canvas.convertToBlob()).arrayBuffer())));}),bytes=Buffer.from(encoded,'base64');await writeFile(resolve(output,'twenty-layer-source.png'),bytes);const server=createServer((request,response)=>response.writeHead(200,{'Access-Control-Allow-Origin':'*','Content-Type':'image/png'}).end(bytes));await new Promise((resolveListen,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolveListen);});
 try{
  await page.evaluate(async origin=>{for(let i=0;i<20;i++){const layer=await viewer.scene.imageryLayers.add({alpha:.5,source:{type:'url-template',url:origin+'/{z}/{x}/{y}.png',tilingScheme:'geographic',maximumLevel:0,hasAlphaChannel:true}});await layer.readyPromise;}await window.settled();},'http://127.0.0.1:'+server.address().port);
  report.ordinary={states:[]};const initial=await page.evaluate(()=>window.observe('state'));report.ordinary.initial=initial;assert.equal(initial.imagery.layers,20);assert.ok(initial.published.length>0&&initial.published.every(tile=>tile.layers===20&&tile.coverage));await page.evaluate(()=>window.waitFrames(12));const idle=await page.evaluate(()=>window.observe('state'));assert.ok(idle.serial-initial.serial>=12);await page.evaluate(async()=>{await viewer.camera.moveRight(1000);await window.waitFrames(3);});const moving=await page.evaluate(()=>window.observe('state'));assert.ok(moving.serial>idle.serial);report.ordinary.forwardTwenty={initial,idle,moving};
  for(const pipeline of ['off','cesium','unreal']){
   // Unit-range unlit fixture uses EV100=0 for UE; the physical-camera default legitimately renders it black.
   await page.evaluate(async pipeline=>{await viewer.scene.updateHdrConfiguration(pipeline==='off'?{enabled:false}:pipeline==='unreal'?{enabled:true,pipeline,unreal:{exposure:{physicalCamera:false,compensation:0}}}:{enabled:true,pipeline});await window.settled();},pipeline);const before=await page.evaluate(()=>window.observe('state')),original=await _capture(page,resolve(output,pipeline+'-before.png'));await page.evaluate(()=>window.observe('install',{model:window.modelMatrix}));await page.evaluate(()=>window.waitFrames(3));const prepared=await page.evaluate(()=>window.observe('state'));assert.equal(prepared.effect,before.effect);assert.equal(prepared.stage.width,160);assert.equal(prepared.stage.height,120);
   const row={pipeline,before,original,prepared,channels:[]};report.ordinary.states.push(row);for(let channel=0;channel<6;channel++){await page.evaluate(channel=>window.observe('mode',{mode:'mrt',attachment:channel}),channel);const image=await _capture(page,resolve(output,pipeline+'-mrt-'+channel+'.png')),state=await page.evaluate(()=>window.observe('state'));row.channels.push({channel,image,state});for(const name of ['textures','views','groups','pipelines'])assert.equal(state.counts[name],prepared.counts[name]);assert.equal(state.effect,before.effect);assert.notEqual(image,original);}
   await page.evaluate(()=>window.observe('uninstall'));row.restored=await _capture(page,resolve(output,pipeline+'-restored.png'));row.after=await page.evaluate(()=>window.observe('state'));assert.equal(row.restored,original);assert.deepEqual(row.after.resources,before.resources);assert.equal(row.after.stage,undefined);assert.equal(row.after.effect,before.effect);assert.ok(row.after.serial>prepared.serial);assert.deepEqual(row.after.errors,[]);
  }
  await page.evaluate(()=>viewer.destroy());await page.waitForFunction(()=>window.finalStates.length===1);report.ordinary.final=await page.evaluate(()=>({state:window.finalStates[0],errors:window.errors}));assert.deepEqual(report.ordinary.final.state.resources,{textures:0,buffers:0,registry:0});assert.equal(report.ordinary.final.state.requests.ownedRequests,0);assert.deepEqual(report.ordinary.final.errors,[]);assert.deepEqual(report.ordinary.final.state.errors,[]);
 }finally{await closeServer(server);await page.close();}
}

/** Run the original material inspection gate with a transferred canvas and retain actual source/pixel/lifecycle evidence.
 * @param {string} configPath Existing native browser/toolchain/deadline configuration.
 * Modification:Codex,2026-11-01;retain original20gates and add real ordered-attachment/viewport isolation with the same Scene submit.
 * @returns {Promise<void>} Results saved under the module evidence directory,including failed builds.
 * @throws {Error} Any actual compilation,hardware,assertion or native lifecycle failure.
 */
export async function main(configPath){
 const c=await readProjectConfig(configPath),output=resolve(projectRoot,'artifacts/migration/mrtInspection/browser',new Date().toISOString().replaceAll(':','-').replaceAll('.','-'));await mkdir(output,{recursive:true});await writeFile(resolve(output,'buildMetadata.json'),await readFile(c.build.metadataPath));const report={status:'running',scope:'Original forward/MRT material plane,not full-scene deferred shading or performance',errors:[]};let host,browser,watchdog;
 try{
  const built=await build({absWorkingDir:projectRoot,entryPoints:{'mrtInspection/worker':'tests/browser/mrtInspection/worker.ts','mrtInspection/sceneWorker':'tests/browser/mrtInspection/sceneWorker.ts','mrtInspection/resourceWorker':'src/resource/resourceWorker.ts'},outdir:'.tmp/.build/browserTests',bundle:true,format:'esm',platform:'browser',target:'es2022',metafile:true,loader:{'.wgsl':'text'}}),sources=[];for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),'tools/runMrtInspectionAcceptance.mjs','tests/browser/mrtInspection/index.html','tests/browser/mrtInspection/viewer.html','package-lock.json'])sources.push({path,sha256:createHash('sha256').update(await readFile(path)).digest('hex')});await writeFile(resolve(output,'testBuildMetadata.json'),JSON.stringify({sources,metafile:built.metafile},null,2)+'\n');
  host=await startServer('127.0.0.1',0);browser=await chromium.launch({executablePath:c.tests.browserExecutable,headless:false,args:['--enable-unsafe-webgpu']});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},c.tests.browserTimeoutMs);const page=await browser.newPage();page.on('pageerror',error=>report.errors.push(error.message));await page.goto(host.url+'/tests/browser/mrtInspection/index.html');await page.waitForFunction(()=>window.run!==undefined);report.actual=await page.evaluate(()=>window.run());assert.equal(report.actual.gates.length,22);assert.ok(report.actual.gates.includes('production-indexed-cache-five-mrt-readonly-byte-equivalence'));assert.ok(report.actual.gates.includes('production-cached-two-draw-range-byte-equivalence'));assert.ok(report.actual.gates.includes('cached-bundles-inherit-local-viewport-and-next-pass-defaults-to-full-extent'));assert.ok(report.actual.gates.includes('five-mrt-operations-depth-order-isolated-from-single-target'));assert.equal(report.actual.limits.maxColorAttachments>=5,true);assert.equal(report.actual.limits.maxColorAttachmentBytesPerSample>=32,true);assert.deepEqual(report.actual.errors,[]);await page.close();await _ordinary(browser,host.url,output,report);assert.deepEqual(report.errors,[]);report.status='passed';
 }catch(error){report.status='failed';report.failure=error.stack??String(error);throw error;}
 finally{if(watchdog!==undefined)clearTimeout(watchdog);await writeFile(resolve(output,'results.json'),JSON.stringify(report,null,2)+'\n');if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);process.stdout.write('MRT inspection acceptance: '+resolve(output,'results.json')+'\n');}
}
try{await main(process.argv[2]??'tools/projectConfig.json');}catch(error){console.error(error);process.exitCode=1;}
