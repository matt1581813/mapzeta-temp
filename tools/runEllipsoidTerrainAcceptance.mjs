import assert from "node:assert/strict";
import {mkdir,readFile,writeFile} from "node:fs/promises";
import {resolve} from "node:path";
import {chromium} from "playwright-core";
import {closeServer,projectRoot,readProjectConfig,startServer} from "./projectTools.mjs";

/** @private Count the actual compositor image; no CPU globe or substitute engine renders this fixture. */
async function _pixels(page,path){await page.evaluate(()=>window.waitFrames(3));const bytes=await page.locator("canvas").screenshot({path});return page.evaluate(async base64=>{const image=new Image();image.src=`data:image/png;base64,${base64}`;await image.decode();const canvas=document.createElement("canvas");canvas.width=image.width;canvas.height=image.height;const context=canvas.getContext("2d");context.drawImage(image,0,0);const rgba=context.getImageData(0,0,canvas.width,canvas.height).data;let red=0,blue=0;for(let i=0;i<rgba.length;i+=4){if(rgba[i]>150&&rgba[i+1]<70&&rgba[i+2]<70)red++;if(rgba[i+2]>150&&rgba[i]<70&&rgba[i+1]<70)blue++;}return {red,blue,width:canvas.width,height:canvas.height};},bytes.toString("base64"));}
/**
 * Exercise formal Viewer/Resource/Scene Worker ellipsoid meshes and real shared model/globe depth.
 * @param {string} configPath Normal browser path, deadline and evidence directory.
 * @returns {Promise<void>} Root-surface functionality; full LOD/imagery/atmosphere/performance remain separate gates.
 * @throws {Error} Native or image assertions, retained with original failures and screenshots.
 */
export async function main(configPath){
  const config=await readProjectConfig(configPath),id=new Date().toISOString().replaceAll(":","-").replaceAll(".","-"),output=resolve(projectRoot,config.tests.ellipsoidTerrainOutputDirectory,id);await mkdir(output,{recursive:true});await writeFile(resolve(output,"buildMetadata.json"),await readFile(resolve(projectRoot,config.build.metadataPath)));
  const report={status:"running",scope:"original 16x16 root ellipsoid meshes and ordinary shared depth; full quadtree/imagery pending",errors:[]};let host,browser,watchdog;
  try{
    host=await startServer("127.0.0.1",0,config.build.outputDirectory);browser=await chromium.launch({executablePath:config.tests.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.tests.browserTimeoutMs*2);
    const page=await browser.newPage({viewport:{width:640,height:480},deviceScaleFactor:1});page.on("pageerror",error=>report.errors.push(error.message));page.on("console",message=>{if(message.type()==="error")report.errors.push(message.text());});await page.goto(host.url+"/tests/browser/ellipsoidTerrain/index.html");await page.waitForFunction(()=>window.mapzeta!==undefined);
    report.initial=await page.evaluate(async()=>{
      const m=window.mapzeta;window.viewer=await m.Viewer.create("stage",{width:512,height:384,pixelRatio:1,clearColor:[0,0,0,1],globe:{baseColor:[0,0,0.8,1],maximumScreenSpaceError:4},camera:{view:{destination:{x:3*6378137,y:0,z:0},orientation:{direction:{x:-1,y:0,z:0},up:{x:0,y:0,z:1}}},projection:{kind:"perspective",fov:Math.PI/3,near:1,far:1e9}}});
      window.viewer.addEventListener("error",event=>window.renderErrors.push(event.message));window.viewer.scene.frameTasks.mainIntervalFrames=1;
      window.waitFrames=count=>new Promise(resolve=>{let remaining=count;const tasks=window.viewer.scene.frameTasks,id=tasks.addMainTask(()=>{if(--remaining===0){tasks.removeMainTask(id);resolve();}});});
      return window.viewer.inspect();
    });
    // This original root-geometry fixture explicitly uses SSE=4. Viewer readiness now precedes terrain; wait for real completion before preserving the two-root assertion.
    report.startup=report.initial;const readinessDeadline=Date.now()+config.tests.browserTimeoutMs;
    while(!report.initial.globe.tilesLoaded&&Date.now()<readinessDeadline){await page.evaluate(()=>window.waitFrames(2));report.initial=await page.evaluate(()=>window.viewer.inspect());}
    assert.equal(report.initial.globe.tilesLoaded,true);assert.equal(report.initial.globe.tiles,2);assert.equal(report.initial.globe.show,true);report.globe=await _pixels(page,resolve(output,"globe.png"));assert.ok(report.globe.blue>10000);assert.equal(report.globe.red,0);
    report.stableBefore=await page.evaluate(()=>window.viewer.inspect());await page.evaluate(()=>window.waitFrames(12));report.stableAfter=await page.evaluate(()=>window.viewer.inspect());for(const field of ["buffers","textures","bindGroupCreates"])assert.equal(report.stableBefore.gpu[field],report.stableAfter.gpu[field]);assert.ok(report.stableAfter.frameSerial>report.stableBefore.frameSerial);
    await page.evaluate(async()=>{const m=window.mapzeta;window.model=await window.viewer.scene.models.load({url:"../gltfAsset/fixtures/Box.gltf",modelMatrix:m.Transforms.eastNorthUpToFixedFrame(m.Cartesian3.fromDegrees(0,0,1000000)),scale:1000000});});report.front=await _pixels(page,resolve(output,"front.png"));assert.ok(report.front.red>100);
    await page.evaluate(()=>{const m=window.mapzeta;return window.model.configure({modelMatrix:m.Transforms.eastNorthUpToFixedFrame(m.Cartesian3.fromDegrees(180,0,1000000))});});report.back=await _pixels(page,resolve(output,"back.png"));assert.equal(report.back.red,0);assert.ok(report.back.blue>10000);
    await page.evaluate(()=>window.viewer.scene.globe.configure({show:false}));report.uncovered=await _pixels(page,resolve(output,"uncovered.png"));assert.ok(report.uncovered.red>100);assert.equal(report.uncovered.blue,0);
    await page.evaluate(()=>window.viewer.scene.globe.configure({show:true}));await page.evaluate(()=>window.model.destroy());report.modelRemoved=await _pixels(page,resolve(output,"model-removed.png"));assert.ok(report.modelRemoved.blue>10000);assert.equal(report.modelRemoved.red,0);
    await page.evaluate(()=>window.viewer.camera.setProjection({kind:"orthographic",width:20000000,near:1,far:1e9}));report.orthographic=await _pixels(page,resolve(output,"orthographic.png"));assert.ok(report.orthographic.blue>10000);
    await page.evaluate(()=>window.viewer.resize(384,256,1));report.resized=await _pixels(page,resolve(output,"resized.png"));assert.deepEqual([report.resized.width,report.resized.height],[384,256]);assert.ok(report.resized.blue>5000);
    await page.evaluate(async()=>{const m=window.mapzeta;window.survivor=await window.viewer.scene.models.load({url:"../gltfAsset/fixtures/Box.gltf",modelMatrix:m.Transforms.eastNorthUpToFixedFrame(m.Cartesian3.fromDegrees(0,0,1000000)),scale:1000000});await window.viewer.scene.globe.remove();});report.globeRemoved=await _pixels(page,resolve(output,"globe-removed.png"));assert.ok(report.globeRemoved.red>100);assert.equal(report.globeRemoved.blue,0);
    report.released=await page.evaluate(async()=>{await window.survivor.destroy();return window.viewer.inspect();});assert.equal(report.released.globe,undefined);for(const field of ["buffers","textures","models","draws"])assert.equal(report.released.gpu[field],0);
    report.errors.push(...await page.evaluate(async()=>{await window.viewer.destroy();return window.renderErrors;}));assert.deepEqual(report.errors,[]);report.status="passed";
  }catch(error){report.status="failed";report.failure=error.stack??String(error);throw error;}
  finally{if(watchdog!==undefined)clearTimeout(watchdog);await writeFile(resolve(output,"results.json"),JSON.stringify(report,null,2)+'\n');if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);process.stdout.write(`Ellipsoid terrain acceptance: ${resolve(output,"results.json")}\n`);}
}
try{await main(process.argv[2]??"tools/projectConfig.json");}catch(error){console.error(error);process.exitCode=1;}
