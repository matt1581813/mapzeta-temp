import assert from "node:assert/strict";
import {mkdir,readFile,writeFile} from "node:fs/promises";
import {resolve} from "node:path";
import {chromium} from "playwright-core";
import {closeServer,projectRoot,readProjectConfig,startServer} from "./projectTools.mjs";

/** @private Sample actual ordinary Viewer state to a finite functional deadline; no performance claim is based on these control RPCs. */
async function _settled(page,report,name,timeout){
  const first=await page.evaluate(()=>window.viewer.inspect()),minimumFrame=first.frameSerial+2,deadline=Date.now()+timeout,samples=[];
  report[name]={samples};
  while(Date.now()<deadline){
    const state=await page.evaluate(()=>window.viewer.inspect());samples.push({at:Date.now(),frame:state.frameSerial,globe:state.globe,gpu:state.gpu});
    if(state.frameSerial>=minimumFrame&&state.globe.tilesLoaded&&state.globe.renderedTiles>0){report[name].state=state;return state;}
    assert.equal(state.running,true,"Scene stopped during LOD convergence");
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  throw new Error(`Quadtree did not converge: ${name}`);
}
/** @private Capture the real compositor output and count surface/clear pixels, including the central coverage window. */
async function _pixels(page,path){
  await page.evaluate(()=>window.waitFrames(3));const bytes=await page.locator("canvas").screenshot({path});
  return page.evaluate(async base64=>{
    const image=new Image();image.src=`data:image/png;base64,${base64}`;await image.decode();const canvas=document.createElement("canvas");canvas.width=image.width;canvas.height=image.height;const context=canvas.getContext("2d");context.drawImage(image,0,0);const rgba=context.getImageData(0,0,canvas.width,canvas.height).data;
    let blue=0,red=0,centerBlue=0,centerTotal=0;for(let y=0;y<canvas.height;y++)for(let x=0;x<canvas.width;x++){const i=(y*canvas.width+x)*4,isBlue=rgba[i+2]>150&&rgba[i]<70&&rgba[i+1]<70;if(isBlue)blue++;if(rgba[i]>150&&rgba[i+1]<70&&rgba[i+2]<70)red++;if(x>canvas.width/4&&x<canvas.width*3/4&&y>canvas.height/4&&y<canvas.height*3/4){centerTotal++;if(isBlue)centerBlue++;}}
    return {width:canvas.width,height:canvas.height,blue,red,centerBlue,centerTotal};
  },bytes.toString("base64"));
}
/**
 * Verify actual ordinary Viewer LOD and resource lifetimes on the formal dual-Worker path.
 * @param {string} configPath Existing browser executable/deadline and quadtree evidence directory.
 * @returns {Promise<void>} Completion of bounded functional checks; no whole-engine performance acceptance.
 * @throws {Error} Any native, coverage, convergence, scale or retirement assertion, retaining all samples and failures.
 */
export async function main(configPath){
  const config=await readProjectConfig(configPath),id=new Date().toISOString().replaceAll(":","-").replaceAll(".","-"),output=resolve(projectRoot,config.tests.quadtreeOutputDirectory,id);await mkdir(output,{recursive:true});await writeFile(resolve(output,"buildMetadata.json"),await readFile(resolve(projectRoot,config.build.metadataPath)));
  const report={status:"running",scope:"ordinary Viewer ellipsoid LOD, cancellation, cache, DPR and shared depth; imagery/fill/whole-engine performance separate",errors:[]};let host,browser,watchdog;
  try{
    host=await startServer("127.0.0.1",0);browser=await chromium.launch({executablePath:config.tests.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.tests.browserTimeoutMs*3);
    const page=await browser.newPage({viewport:{width:1100,height:900},deviceScaleFactor:1});page.on("pageerror",error=>report.errors.push(error.message));page.on("console",message=>{if(message.type()==="error")report.errors.push(message.text());});await page.goto(host.url+"/tests/browser/quadtree/index.html");await page.waitForFunction(()=>window.mapzeta!==undefined);
    report.initial=await page.evaluate(async()=>{
      const m=window.mapzeta;window.viewer=await m.Viewer.create("stage",{width:512,height:384,pixelRatio:1,clearColor:[0,0,0,1],globe:{baseColor:[0,0,0.8,1]},camera:{view:{destination:{x:3*6378137,y:0,z:0},orientation:{direction:{x:-1,y:0,z:0},up:{x:0,y:0,z:1}}},projection:{kind:"perspective",fov:Math.PI/3,near:1,far:1e9}}});
      window.viewer.addEventListener("error",event=>window.renderErrors.push(event.message));window.viewer.scene.frameTasks.mainIntervalFrames=1;
      window.waitFrames=count=>new Promise(resolve=>{let remaining=count;const tasks=window.viewer.scene.frameTasks,id=tasks.addMainTask(()=>{if(--remaining===0){tasks.removeMainTask(id);resolve();}});});
      return window.viewer.inspect();
    });
    assert.equal(typeof report.initial.globe.tilesLoaded,"boolean","ordinary globe must expose actual LOD convergence");
    const far=await _settled(page,report,"far",config.tests.browserTimeoutMs);assert.ok(far.globe.maximumRenderedLevel>0,"far view must refine beyond the two roots");report.farPixels=await _pixels(page,resolve(output,"far.png"));assert.ok(report.farPixels.blue>10000);
    await page.evaluate(()=>window.viewer.camera.setView({destination:{x:6378137+200000,y:0,z:0},orientation:{direction:{x:-1,y:0,z:0},up:{x:0,y:0,z:1}}}));
    report.loadingCoverage=await _pixels(page,resolve(output,"loading.png"));assert.equal(report.loadingCoverage.centerBlue,report.loadingCoverage.centerTotal,"ancestor coverage must remain complete while children load");
    const close=await _settled(page,report,"close",config.tests.browserTimeoutMs);assert.ok(close.globe.maximumRenderedLevel>far.globe.maximumRenderedLevel);assert.ok(close.globe.renderedTiles>2);report.closePixels=await _pixels(page,resolve(output,"close.png"));assert.equal(report.closePixels.blue,512*384,"no tile seam may expose clear pixels in the downward close view");
    report.stableBefore=await page.evaluate(()=>window.viewer.inspect());await page.evaluate(()=>window.waitFrames(30));report.stableAfter=await page.evaluate(()=>window.viewer.inspect());for(const field of ["buffers","textures","bindGroupCreates"])assert.equal(report.stableAfter.gpu[field],report.stableBefore.gpu[field],field);assert.ok(report.stableAfter.frameSerial>report.stableBefore.frameSerial);
    await page.evaluate(()=>window.viewer.resize(512,384,2));const scaled=await _settled(page,report,"dpr2",config.tests.browserTimeoutMs);assert.equal(scaled.globe.maximumRenderedLevel,close.globe.maximumRenderedLevel,"DPR compensation must preserve CSS-pixel SSE");assert.equal(scaled.globe.renderedTiles,close.globe.renderedTiles);assert.deepEqual([scaled.width,scaled.height],[1024,768]);await page.evaluate(()=>window.viewer.resize(512,384,1));
    await page.evaluate(()=>window.viewer.camera.setView({destination:{x:-6378137-200000,y:0,z:0},orientation:{direction:{x:1,y:0,z:0},up:{x:0,y:0,z:1}}}));
    const opposite=await _settled(page,report,"opposite",config.tests.browserTimeoutMs);assert.ok(opposite.globe.releasedTiles>0,"moving across the globe must retire old cache content");report.oppositePixels=await _pixels(page,resolve(output,"opposite.png"));assert.equal(report.oppositePixels.blue,512*384);
    await page.evaluate(()=>window.viewer.camera.setProjection({kind:"orthographic",width:500000,near:1,far:1e9}));await _settled(page,report,"orthographic",config.tests.browserTimeoutMs);report.orthoPixels=await _pixels(page,resolve(output,"orthographic.png"));assert.equal(report.orthoPixels.blue,512*384);
    await page.evaluate(()=>window.viewer.scene.globe.configure({show:false}));report.hidden=await _pixels(page,resolve(output,"hidden.png"));assert.equal(report.hidden.blue,0);await page.evaluate(()=>window.viewer.scene.globe.configure({show:true}));await _settled(page,report,"reshown",config.tests.browserTimeoutMs);
    await page.evaluate(async()=>{const m=window.mapzeta;window.model=await window.viewer.scene.models.load({url:"../gltfAsset/fixtures/Box.gltf",modelMatrix:m.Transforms.eastNorthUpToFixedFrame(m.Cartesian3.fromDegrees(180,0,100000)),scale:20000});});report.model=await _pixels(page,resolve(output,"model.png"));assert.ok(report.model.red>100);assert.ok(report.model.blue>10000);
    await page.evaluate(()=>window.viewer.scene.globe.remove());report.survivingModel=await _pixels(page,resolve(output,"model-only.png"));assert.ok(report.survivingModel.red>100);assert.equal(report.survivingModel.blue,0);
    report.released=await page.evaluate(async()=>{await window.model.destroy();await window.waitFrames(4);return window.viewer.inspect();});assert.equal(report.released.globe,undefined);for(const field of ["buffers","textures","models","draws"])assert.equal(report.released.gpu[field],0);
    await page.evaluate(()=>window.viewer.destroy());
    await page.evaluate(async()=>{const m=window.mapzeta;window.viewer=await m.Viewer.create("stage",{width:512,height:384,pixelRatio:1,clearColor:[0,0,0,1],globe:{radii:[3,2,1],baseColor:[0,0,0.8,1]},camera:{view:{destination:{x:9,y:0,z:0},orientation:{direction:{x:-1,y:0,z:0},up:{x:0,y:0,z:1}}},projection:{kind:"perspective",fov:Math.PI/3,near:0.001,far:100}}});window.viewer.addEventListener("error",event=>window.renderErrors.push(event.message));window.viewer.scene.frameTasks.mainIntervalFrames=1;});
    await _settled(page,report,"triaxial",config.tests.browserTimeoutMs);report.triaxialPixels=await _pixels(page,resolve(output,"triaxial.png"));assert.ok(report.triaxialPixels.blue>1000);
    await page.evaluate(()=>window.viewer.camera.setView({destination:{x:0,y:0,z:0},orientation:{direction:{x:1,y:0,z:0},up:{x:0,y:0,z:1}}}));await page.evaluate(()=>window.waitFrames(3));report.center=await page.evaluate(()=>window.viewer.inspect());assert.equal(report.center.running,true);assert.deepEqual(report.center.camera.position,[0,0,0]);
    await page.evaluate(()=>window.viewer.camera.setView({destination:{x:9,y:0,z:0},orientation:{direction:{x:-1,y:0,z:0},up:{x:0,y:0,z:1}}}));await _settled(page,report,"fromCenter",config.tests.browserTimeoutMs);report.fromCenterPixels=await _pixels(page,resolve(output,"from-center.png"));assert.ok(report.fromCenterPixels.blue>1000);
    report.errors.push(...await page.evaluate(async()=>{await window.viewer.destroy();return window.renderErrors;}));assert.deepEqual(report.errors,[]);report.status="passed";
  }catch(error){report.status="failed";report.failure=error.stack??String(error);throw error;}
  finally{if(watchdog!==undefined)clearTimeout(watchdog);await writeFile(resolve(output,"results.json"),JSON.stringify(report,null,2)+'\n');if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);process.stdout.write(`Quadtree acceptance: ${resolve(output,"results.json")}\n`);}
}
try{await main(process.argv[2]??"tools/projectConfig.json");}catch(error){console.error(error);process.exitCode=1;}
