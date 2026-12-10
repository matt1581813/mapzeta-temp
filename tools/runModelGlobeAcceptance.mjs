import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';
import {projectRoot,readProjectConfig,startServer,closeServer} from './projectTools.mjs';

/** Capture real presented pixels using the original red-fixture predicate.
 * @param {import('playwright-core').Page} page Ordinary Viewer API and actual transferred canvas.
 * @param {string} path Retained PNG,including unfavorable results.
 * @returns {Promise<{redPixels:number,width:number,height:number,sha256:string}>} Compositor image statistics;no renderer substitute.
 * @throws {Error} Native capture or image decoding failure.
 * @private
 */
async function _capture(page,path){
  await page.evaluate(()=>window.waitFrames(12));
  const png=await page.locator('#stage canvas').screenshot({path});
  const pixels=await page.evaluate(async base64=>{
    const bitmap=await createImageBitmap(new Blob([Uint8Array.from(atob(base64),character=>character.charCodeAt(0))],{type:'image/png'}));
    const canvas=new OffscreenCanvas(bitmap.width,bitmap.height),paint=canvas.getContext('2d');paint.drawImage(bitmap,0,0);bitmap.close();
    const data=paint.getImageData(0,0,canvas.width,canvas.height).data;let redPixels=0;
    // Keep the frozen original predicate,including its strict channel thresholds.
    for(let i=0;i<data.length;i+=4)redPixels+=Number(data[i]>120&&data[i+1]<50&&data[i+2]<50);
    return {redPixels,width:canvas.width,height:canvas.height};
  },png.toString('base64'));
  return {...pixels,sha256:createHash('sha256').update(png).digest('hex')};
}

/** Wait for received native adoption and terrain convergence through existing subscribed state.
 * @param {import('playwright-core').Page} page Live ordinary Viewer.
 * @param {boolean} hdr Whether the requested display requires an accepted HDR owner.
 * @param {boolean} taa Whether actual temporal history must be adopted.
 * @returns {Promise<import('../src/shared/protocol/SceneProtocol.js').SceneSnapshot>} Last received ordinary Scene facts.
 * @throws {Error} Actionable renderer failure or bounded convergence failure.
 * @private
 */
async function _ready(page,hdr,taa){return page.evaluate(async({hdr,taa})=>{
  for(let turn=0;turn<1200;turn++){
    const state=window.viewer.scene.getSnapshot(),aa=window.viewer.scene.getAntiAliasingState();
    if(state.hdr?.status==='failed'||aa.status==='failed')throw new Error(state.hdr?.error??aa.error);
    if(state.globe?.tilesLoaded&&(!hdr||state.hdr?.status==='ready'&&state.hdr.activeRevision===state.hdr.revision)&&(!taa||aa.status==='ready'&&aa.activeRevision===aa.revision))return state;
    await window.waitFrames(2);
  }
  throw new Error('Ordinary model/globe/HDR/TAA did not converge');
},{hdr,taa});}

/** Verify the frozen submerged-model assertion on real shared ellipsoid depth,then both HDR/TAA paths.
 * @param {string} configPath Fixed original placement,760x600 resize,finite watchdog and retained output directory.
 * @returns {Promise<void>} Actual pixels,hardware/source identities,accepted-frame progress and resource retirement.
 * @throws {Error} Original red-pixel/dimension assertion,real WebGPU/lifecycle failure or changed source identity;failures are retained without automatic retries.
 */
export async function main(configPath){
  const config=JSON.parse(await readFile(configPath,'utf8')),project=await readProjectConfig('tools/projectConfig.json');
  const id=new Date().toISOString().replaceAll(':','-').replaceAll('.','-'),output=resolve(projectRoot,config.outputDirectory,id);await mkdir(output,{recursive:true});
  const built=await build({absWorkingDir:projectRoot,entryPoints:{sceneWorker:'tests/browser/modelGlobe/sceneWorker.ts',resourceWorker:'src/resource/resourceWorker.ts'},outdir:'.tmp/.build/browserTests/modelGlobe',bundle:true,platform:'browser',format:'esm',target:'es2022',metafile:true,loader:{'.wgsl':'text'}});
  const ordinary=JSON.parse(await readFile(project.build.metadataPath,'utf8')),sources=[];
  for(const file of new Set([...ordinary.sources.map(row=>row.path),...ordinary.outputs.map(row=>row.path),...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),configPath,'tools/runModelGlobeAcceptance.mjs','tools/projectTools.mjs','tests/browser/modelGlobe/index.html','tests/browser/gltfAsset/fixtures/Box.gltf','artifacts/migration/modelGlobe/reference/manifest.json','package-lock.json']))sources.push({path:file,sha256:createHash('sha256').update(await readFile(file)).digest('hex')});
  await writeFile(resolve(output,'buildMetadata.json'),JSON.stringify(ordinary,null,2)+'\n');await writeFile(resolve(output,'testBuildMetadata.json'),JSON.stringify({sources,metafile:built.metafile},null,2)+'\n');
  const report={status:'running',scope:'Original ordinary glTF/ellipsoid-depth assertion plus dualHDR/TAA;functional pixels,not primary-display performance.',cases:[],errors:[],workers:[],closedWorkers:0};let host,browser,timer;
  try{
    host=await startServer('127.0.0.1',0);browser=await chromium.launch({executablePath:project.tests.browserExecutable,headless:true});
    // Bound the host experiment;this timer does not drive or repair Scene frames.
    timer=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.maximumDurationMs);
    const page=await browser.newPage({viewport:{width:800,height:660},deviceScaleFactor:1});
    page.on('pageerror',error=>report.errors.push(error.message));page.on('console',message=>{if(message.type()==='error')report.errors.push(message.text());});page.on('worker',worker=>{report.workers.push(worker.url());worker.on('close',()=>{report.closedWorkers++;});});
    await page.goto(host.url+'/tests/browser/modelGlobe/index.html');await page.waitForFunction(()=>window.mapzeta!==undefined);
    report.initial=await page.evaluate(async placement=>{
      const m=window.mapzeta;window.placement=placement;
      window.matrixAtHeight=height=>m.Transforms.eastNorthUpToFixedFrame(m.Cartesian3.fromDegrees(placement.longitudeDegrees,placement.latitudeDegrees,height));
      const matrix=window.matrixAtHeight(placement.heightMeters),eye=m.Matrix4.multiplyByPoint(matrix,new m.Cartesian3(30,-45,35),new m.Cartesian3()),target=m.Matrix4.getTranslation(matrix,new m.Cartesian3()),up=m.Matrix4.multiplyByPointAsVector(matrix,new m.Cartesian3(0,0,1),new m.Cartesian3()),direction=m.Cartesian3.normalize(m.Cartesian3.subtract(target,eye,new m.Cartesian3()),new m.Cartesian3());
      /** Aim from the same fixed eye so the supplemental depth control cannot pass merely because the below-ground box left the frustum. */
      window.aimAtHeight=height=>{const target=m.Matrix4.getTranslation(window.matrixAtHeight(height),new m.Cartesian3()),direction=m.Cartesian3.normalize(m.Cartesian3.subtract(target,eye,new m.Cartesian3()),new m.Cartesian3());return window.viewer.camera.setView({destination:eye,orientation:{direction,up}});};
      window.viewer=await m.Viewer.create('stage',{width:1024,height:680,pixelRatio:1,workerBaseUrl:'/testAssets/modelGlobe/',rendering:{targetFrameRate:60},globe:{baseColor:[0,0,.25,1]},clearColor:[0,0,0,1],camera:{view:{destination:eye,orientation:{direction,up}},projection:{kind:'perspective',fov:Math.PI/3,near:.1,far:5e8}}});
      for(const name of ['error','hdrerror','antiAliasingerror','environmenterror'])window.viewer.addEventListener(name,event=>window.renderErrors.push(name+': '+event.message));
      window.viewer.scene.frameTasks.mainIntervalFrames=1;window.model=await window.viewer.scene.models.load({url:new URL('/tests/browser/gltfAsset/fixtures/Box.gltf',location.href).href,modelMatrix:matrix,scale:placement.scale});return window.model.getSnapshot();
    },config.placement);
    const worker=page.workers().find(item=>item.url().endsWith('/modelGlobe/sceneWorker.js'));
    report.native=await worker.evaluate(async()=>{const module=await import(location.href);return module.readModelGlobeOwner();});
    assert.equal(report.native.adapter.isFallbackAdapter,false);assert.ok(report.native.adapter.vendor);assert.doesNotMatch(report.native.adapter.vendor+' '+report.native.adapter.description,/swiftshader|software|llvmpipe/iu);
    report.initialScene=await _ready(page,false,false);
    report.visible=await _capture(page,resolve(output,'visible.png'));assert.ok(report.visible.redPixels>1000,'Box must be visible in actual pixels');
    await page.evaluate(()=>window.model.configure({modelMatrix:window.matrixAtHeight(-50)}));
    report.below=await _capture(page,resolve(output,'belowEllipsoid.png'));assert.equal(report.below.redPixels,0,'Ellipsoid must occlude the submerged model');
    await page.evaluate(()=>window.aimAtHeight(-50));report.belowAimed=await _capture(page,resolve(output,'belowAimed.png'));assert.equal(report.belowAimed.redPixels,0,'The real ellipsoid must occlude a centered submerged model');
    await page.evaluate(()=>window.viewer.scene.globe.configure({show:false}));
    report.belowWithoutGlobe=await _capture(page,resolve(output,'belowWithoutGlobe.png'));assert.ok(report.belowWithoutGlobe.redPixels>0,'The submerged model remains in view when the real globe is hidden');
    await page.evaluate(async()=>{await window.viewer.scene.globe.configure({show:true});await window.model.configure({modelMatrix:window.matrixAtHeight(window.placement.heightMeters)});await window.aimAtHeight(window.placement.heightMeters);});
    await page.evaluate(({width,height})=>window.viewer.resize(width,height,1),config);
    report.resized=await _capture(page,resolve(output,'resized.png'));assert.equal(report.resized.width,760);assert.equal(report.resized.height,600);assert.ok(report.resized.redPixels>1000);
    for(const pipeline of ['cesium','unreal']){
      await page.evaluate(pipeline=>{document.querySelector('#label').textContent='glTF · 椭球遮挡 · '+pipeline+' HDR';return window.viewer.scene.updateHdrConfiguration({enabled:true,pipeline,...(pipeline==='unreal'?{unreal:{exposure:{physicalCamera:false,compensation:0}}}:{})});},pipeline);await _ready(page,true,false);
      for(const taa of [false,true]){
        if(taa){await page.evaluate(()=>window.viewer.scene.updateAntiAliasingConfiguration({mode:'taa'}));await _ready(page,true,true);}
        const name=pipeline+(taa?'-taa':'-off'),row={name};report.cases.push(row);
        row.visible=await _capture(page,resolve(output,name+'-visible.png'));assert.ok(row.visible.redPixels>1000,'Model must survive the original HDR draw-contract transition');
        await page.evaluate(async()=>{await window.model.configure({modelMatrix:window.matrixAtHeight(-50)});await window.aimAtHeight(-50);});row.below=await _capture(page,resolve(output,name+'-below.png'));assert.equal(row.below.redPixels,0,'Ellipsoid must occlude the submerged model');
        await page.evaluate(async()=>{await window.model.configure({modelMatrix:window.matrixAtHeight(window.placement.heightMeters)});await window.aimAtHeight(window.placement.heightMeters);});row.restored=await _capture(page,resolve(output,name+'-restored.png'));assert.ok(row.restored.redPixels>1000);
        row.state=await page.evaluate(()=>window.viewer.inspect());assert.ok(row.state.frameSerial>report.initialScene.frameSerial);
      }
      await page.evaluate(()=>window.viewer.scene.updateAntiAliasingConfiguration({mode:'off'}));await _ready(page,true,false);
    }
    await page.evaluate(()=>window.viewer.scene.updateHdrConfiguration({enabled:false}));await page.evaluate(()=>window.waitFrames(12));
    report.restoredOff=await _capture(page,resolve(output,'restoredOff.png'));assert.equal(report.restoredOff.sha256,report.resized.sha256);
    await page.evaluate(async()=>{await window.model.destroy();await window.viewer.scene.globe.remove();await window.viewer.scene.configureEnvironment({});await window.waitFrames(6);});
    report.final=await worker.evaluate(async()=>{const module=await import(location.href);return module.readModelGlobeOwner();});assert.deepEqual(report.final.resources,{buffers:0,textures:0,registry:0});assert.ok(report.final.serial>report.native.serial);assert.equal(report.final.frameActive,false);
    report.errors.push(...await page.evaluate(()=>window.renderErrors));assert.deepEqual(report.errors,[]);await page.evaluate(()=>window.viewer.destroy());await page.waitForFunction(()=>document.querySelectorAll('#stage canvas').length===0);await page.close();assert.equal(report.closedWorkers,2);assert.notEqual(report.watchdogExpired,true);report.status='passed';
  }catch(error){report.status='failed';report.failure=error.stack??String(error);throw error;}
  finally{if(timer!==undefined)clearTimeout(timer);await writeFile(resolve(output,'results.json'),JSON.stringify(report,null,2)+'\n');if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);console.log('Model/globe acceptance: '+resolve(output,'results.json'));}
}
try{await main(process.argv[2]??'tools/modelGlobeConfig.json');}catch(error){console.error(error);process.exitCode=1;}
