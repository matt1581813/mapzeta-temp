import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdir,readFile,writeFile} from "node:fs/promises";
import {resolve} from "node:path";
import {createHash} from "node:crypto";
import {chromium} from "playwright-core";
import {build} from "esbuild";
import {closeServer,projectRoot,readProjectConfig,startServer} from "./projectTools.mjs";

/** @private Actual HTTP fixture uses the preserved Box and original three-index variation; no renderer is mocked. */
async function _source(){
  const original=JSON.parse(await readFile(resolve(projectRoot,"tests/browser/gltfAsset/fixtures/Box.gltf"),"utf8")),counts={};let slowStarted;
  const pending=new Promise(resolve=>{slowStarted=resolve;});
  const server=createServer((request,response)=>{
    const path=new URL(request.url,"http://fixture").pathname;counts[path]=(counts[path]??0)+1;
    response.setHeader("Access-Control-Allow-Origin","*");response.setHeader("Cache-Control","no-store");
    const model=structuredClone(original);model.materials[0].pbrMetallicRoughness.baseColorFactor=path==="/blue.gltf"?[0,0,1,1]:[1,0,0,1];
    if(path==="/triangle.gltf")model.accessors[model.meshes[0].primitives[0].indices].count=3;
    if(path==="/unsupported.gltf")model.materials[0].alphaMode="BLEND";
    const data=JSON.stringify(model);response.writeHead(200,{"Content-Type":"model/gltf+json"});
    if(path==="/slow.gltf"){response.write(data.slice(0,1));slowStarted();const timer=setTimeout(()=>response.end(data.slice(1)),1500);response.on("close",()=>clearTimeout(timer));}
    else response.end(data);
  });
  await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
  return {server,counts,pending,url:`http://127.0.0.1:${server.address().port}`};
}
/** @private Read actual compositor canvas pixels through a screenshot; no copied CPU rendering algorithm. */
async function _pixels(page,path){
  await page.evaluate(()=>window.waitFrames(3));
  const bytes=await page.locator("#stage canvas").screenshot({path});
  return await page.evaluate(async base64=>{
    const image=new Image();image.src=`data:image/png;base64,${base64}`;await image.decode();
    const canvas=document.createElement("canvas");canvas.width=image.width;canvas.height=image.height;
    const context=canvas.getContext("2d");context.drawImage(image,0,0);const rgba=context.getImageData(0,0,canvas.width,canvas.height).data;let red=0,blue=0,xsum=0;
    for(let p=0;p<rgba.length;p+=4){if(rgba[p]>150&&rgba[p+1]<60&&rgba[p+2]<60){red++;xsum+=(p/4)%canvas.width;}if(rgba[p+2]>150&&rgba[p]<60&&rgba[p+1]<60)blue++;}
    return {width:canvas.width,height:canvas.height,red,blue,redCenterX:red?xsum/red:null};
  },bytes.toString("base64"));
}
/**
 * Check ordinary built Viewer model pixels, geographic transforms, depth and owned-resource lifetimes.
 * 修改信息：Codex，2026-10-29；加入固定Web Mercator米制坐标的实际模型摆放/像素对照，并保留运行器和模型输入SHA。
 * 修改信息：Codex，2026-11-01；独立编译计算包，使用真实外部Matrix4创建/更新普通SDK模型并对照完整像素统计；不以同包构造器冒充跨包输入。
 * @param {string} configPath Browser executable/watchdog and minimalModel evidence directory.
 * @returns {Promise<void>} Real two-Worker/GPU functionality; not full-resolution performance, globe, HDR or TAA acceptance.
 * @throws {Error} Any native/API/pixel assertion failure, retained with screenshots and build identity.
 */
export async function main(configPath){
  const config=await readProjectConfig(configPath),id=new Date().toISOString().replaceAll(":","-").replaceAll(".","-"),output=resolve(projectRoot,config.tests.minimalModelOutputDirectory,id);
  await mkdir(output,{recursive:true});await writeFile(resolve(output,"buildMetadata.json"),await readFile(resolve(projectRoot,config.build.metadataPath)));
  // A consumer may import core separately from the already-bundled SDK;retain that real class-identity boundary.
  const math=await build({absWorkingDir:projectRoot,entryPoints:{"modelMatrixInterop/core":"packages/cesiumCore/lib/index.js"},outdir:".tmp/.build/browserTests",bundle:true,format:"esm",platform:"browser",target:"es2022",metafile:true});
  const sources=[];for(const path of [...Object.keys(math.metafile.inputs),...Object.keys(math.metafile.outputs),"tools/runMinimalModelAcceptance.mjs","tests/browser/minimalModel/index.html","tests/browser/gltfAsset/fixtures/Box.gltf","package-lock.json"])sources.push({path,sha256:createHash("sha256").update(await readFile(path)).digest("hex")});await writeFile(resolve(output,"testBuildMetadata.json"),JSON.stringify({sources},null,2)+"\n");
  const report={status:"running",scope:"ordinary static glTF geographic model GPU consumer; globe/HDR/TAA pending",errors:[]};let host,http,browser,watchdog;
  try{
    host=await startServer("127.0.0.1",0);http=await _source();browser=await chromium.launch({executablePath:config.tests.browserExecutable,headless:true});
    watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.tests.browserTimeoutMs*3);
    const page=await browser.newPage({viewport:{width:640,height:480},deviceScaleFactor:1});
    page.on("pageerror",error=>report.errors.push(error.message));page.on("console",message=>{if(message.type()==="error")report.errors.push(message.text());});
    await page.goto(host.url+"/tests/browser/minimalModel/index.html");await page.waitForFunction(()=>window.mapzeta!==undefined);
    report.initial=await page.evaluate(async origin=>{
      const m=window.mapzeta;window.origin=origin;window.placement=m.Transforms.eastNorthUpToFixedFrame(m.Cartesian3.fromDegrees(114,30,15));
      const eye=m.Matrix4.multiplyByPoint(window.placement,new m.Cartesian3(0,-30,0),new m.Cartesian3()),target=m.Matrix4.getTranslation(window.placement,new m.Cartesian3()),up=m.Matrix4.multiplyByPointAsVector(window.placement,new m.Cartesian3(0,0,1),new m.Cartesian3());
      const direction=m.Cartesian3.normalize(m.Cartesian3.subtract(target,eye,new m.Cartesian3()),new m.Cartesian3());
      window.viewer=await m.Viewer.create("stage",{globe:false,width:512,height:384,pixelRatio:1,clearColor:[0,0,0,1],camera:{view:{destination:eye,orientation:{direction,up}},projection:{kind:"perspective",fov:Math.PI/3,near:0.1,far:1000}}});
      window.viewer.addEventListener("error",event=>window.renderErrors.push(event.message));
      window.waitFrames=count=>new Promise(resolve=>{let remaining=count;const tasks=window.viewer.scene.frameTasks,id=tasks.addMainTask(()=>{if(--remaining===0){tasks.removeMainTask(id);resolve();}});});
      window.viewer.scene.frameTasks.mainIntervalFrames=1;
      window.externalMath=await import('/testAssets/modelMatrixInterop/core.js');
      window.externalPlacement=window.externalMath.FixedFrameTransforms.eastNorthUpToFixedFrame(window.externalMath.Cartesian3.fromDegrees(114,30,15));
      window.model=await window.viewer.scene.models.load({url:origin+"/red.gltf",modelMatrix:window.externalPlacement,scale:10});return window.model.getSnapshot();
    },http.url);
    assert.equal(report.initial.status,"ready");assert.ok(Math.abs(report.initial.boundingSphere.radius-Math.sqrt(3)*5)<1e-6);
    report.visible=await _pixels(page,resolve(output,"visible.png"));assert.ok(report.visible.red>1000,JSON.stringify(report.visible));
    report.externalMath=await page.evaluate(async()=>{const matrix=window.externalPlacement,state=await window.model.configure({modelMatrix:matrix});return {sameConstructor:window.externalMath.Matrix4===window.mapzeta.Matrix4,isSdkMatrix:matrix instanceof window.mapzeta.Matrix4,expected:Array.from({length:16},(_,index)=>matrix[index]),state};});
    assert.equal(report.externalMath.sameConstructor,false);assert.equal(report.externalMath.isSdkMatrix,false);assert.deepEqual(report.externalMath.state.modelMatrix,report.externalMath.expected);assert.deepEqual(report.initial.modelMatrix,report.externalMath.expected);
    report.externalPixels=await _pixels(page,resolve(output,"external-math-update.png"));assert.deepEqual(report.externalPixels,report.visible);
    report.mercatorPlacement=await page.evaluate(async()=>{const m=window.mapzeta,geographic=new m.WebMercatorProjection().unproject(new m.Cartesian3(12690421.950433187,3503549.8435043753,15)),position=m.Ellipsoid.WGS84.cartographicToCartesian(geographic),matrix=m.Transforms.eastNorthUpToFixedFrame(position),expected=m.Matrix4.toArray(window.placement),actual=m.Matrix4.toArray(matrix);let maximumMatrixError=0;for(let i=0;i<16;i++)maximumMatrixError=Math.max(maximumMatrixError,Math.abs(actual[i]-expected[i]));const state=await window.model.configure({modelMatrix:matrix});return {maximumMatrixError,height:geographic.height,state};});assert.ok(report.mercatorPlacement.maximumMatrixError<1e-6);assert.equal(report.mercatorPlacement.height,15);report.mercatorPixels=await _pixels(page,resolve(output,"web-mercator-placement.png"));assert.deepEqual(report.mercatorPixels,report.visible);await page.evaluate(()=>window.model.configure({modelMatrix:window.placement}));
    await page.evaluate(()=>window.model.configure({show:false}));report.hidden=await _pixels(page,resolve(output,"hidden.png"));assert.equal(report.hidden.red,0);
    await page.evaluate(()=>window.model.configure({show:true}));report.restored=await _pixels(page,resolve(output,"restored.png"));assert.ok(report.restored.red>1000);
    report.scaledState=await page.evaluate(()=>window.model.configure({scale:5}));report.scaled=await _pixels(page,resolve(output,"scaled.png"));assert.ok(report.scaled.red<report.visible.red*0.4);assert.ok(Math.abs(report.scaledState.boundingSphere.radius-Math.sqrt(3)*2.5)<1e-6);
    report.shift=await page.evaluate(async()=>{const matrix=window.mapzeta.Matrix4.toArray(window.placement);matrix[12]+=5;return window.model.configure({modelMatrix:matrix});});
    assert.equal(report.shift.modelMatrix[12],report.initial.modelMatrix[12]+5);report.shifted=await _pixels(page,resolve(output,"shifted.png"));assert.notEqual(report.shifted.redCenterX,report.scaled.redCenterX);
    await page.evaluate(()=>{const m=window.mapzeta,matrix=m.Matrix4.multiplyByTranslation(window.placement,new m.Cartesian3(1000,0,0),new m.Matrix4());return window.model.configure({modelMatrix:matrix});});report.outside=await _pixels(page,resolve(output,"outside.png"));assert.equal(report.outside.red,0);
    await page.evaluate(()=>window.model.configure({modelMatrix:window.placement,scale:10}));
    report.stableBefore=await page.evaluate(()=>window.viewer.inspect());await page.evaluate(()=>window.waitFrames(8));report.stableAfter=await page.evaluate(()=>window.viewer.inspect());
    for(const key of ["buffers","textures","bindGroupCreates"])assert.equal(report.stableAfter.gpu[key],report.stableBefore.gpu[key]);assert.ok(report.stableAfter.frameSerial>report.stableBefore.frameSerial);
    await page.evaluate(()=>window.viewer.resize(384,256,1));report.resized=await _pixels(page,resolve(output,"resized.png"));assert.deepEqual([report.resized.width,report.resized.height],[384,256]);assert.ok(report.resized.red>1000);
    await page.evaluate(()=>window.viewer.camera.setProjection({kind:"orthographic",width:30,near:0.1,far:1000}));report.orthographic=await _pixels(page,resolve(output,"orthographic.png"));assert.ok(report.orthographic.red>1000);
    report.depth=await page.evaluate(async()=>{await window.model.destroy();const m=window.mapzeta;window.near=await window.viewer.scene.models.load({url:window.origin+"/blue.gltf",modelMatrix:m.Matrix4.multiplyByTranslation(window.placement,new m.Cartesian3(0,-6,0),new m.Matrix4()),scale:8});window.far=await window.viewer.scene.models.load({url:window.origin+"/red.gltf",modelMatrix:m.Matrix4.multiplyByTranslation(window.placement,new m.Cartesian3(0,6,0),new m.Matrix4()),scale:8});return window.viewer.inspect();});
    report.depthPixels=await _pixels(page,resolve(output,"depth.png"));assert.ok(report.depthPixels.blue>1000);assert.equal(report.depthPixels.red,0);
    await page.evaluate(async()=>{await window.near.destroy();await window.far.destroy();});
    report.triangle=await page.evaluate(async()=>{const model=await window.viewer.scene.models.load({url:window.origin+"/triangle.gltf",modelMatrix:window.placement,scale:10});const result=model.getSnapshot();await model.destroy();return result;});assert.equal(report.triangle.status,"ready");
    report.mirrored=await page.evaluate(async()=>{const m=window.mapzeta,matrix=m.Matrix4.multiplyByScale(window.placement,new m.Cartesian3(-1,1,1),new m.Matrix4());window.mirror=await window.viewer.scene.models.load({url:window.origin+"/red.gltf",modelMatrix:matrix,scale:10});return window.mirror.getSnapshot();});
    report.mirroredPixels=await _pixels(page,resolve(output,"mirrored.png"));assert.ok(report.mirroredPixels.red>1000);await page.evaluate(()=>window.mirror.destroy());
    const slow=page.evaluate(async()=>{window.slow=await window.viewer.scene.models.add({url:window.origin+"/slow.gltf",modelMatrix:window.placement});try{await window.slow.readyPromise;return "unexpected";}catch(error){return error.name;}});
    await Promise.race([http.pending,slow.then(()=>{throw new Error("slow request never began");})]);await page.evaluate(()=>window.slow.destroy());report.cancelled=await slow;assert.equal(report.cancelled,"AbortError");
    report.unsupported=await page.evaluate(async()=>{const h=await window.viewer.scene.models.add({url:window.origin+"/unsupported.gltf"});try{await h.readyPromise;return "unexpected";}catch(error){await h.destroy();return error.message;}});assert.match(report.unsupported,/opaque|transparent|baseColor/);
    report.paused=await page.evaluate(async()=>{const before=await window.viewer.configureRenderLoop({enabled:false,targetFrameRate:240});window.recovered=await window.viewer.scene.models.load({url:window.origin+"/red.gltf",modelMatrix:window.placement,scale:10});return {before,after:await window.viewer.inspect(),model:window.recovered.getSnapshot()};});assert.equal(report.paused.before.frameSerial,report.paused.after.frameSerial);assert.equal(report.paused.model.status,"ready");
    await page.evaluate(()=>window.viewer.configureRenderLoop({enabled:true,targetFrameRate:240}));report.recovered=await _pixels(page,resolve(output,"recovered.png"));assert.ok(report.recovered.red>1000);
    report.released=await page.evaluate(async()=>{await window.recovered.destroy();return window.viewer.inspect();});for(const key of ["buffers","textures","models","draws"])assert.equal(report.released.gpu[key],0);
    report.errors.push(...await page.evaluate(async()=>{await window.viewer.destroy();return window.renderErrors;}));assert.deepEqual(report.errors,[]);report.status="passed";
  }catch(error){report.status="failed";report.failure=error.stack??String(error);throw error;}
  finally{if(watchdog!==undefined)clearTimeout(watchdog);if(http!==undefined)report.counts=http.counts;await writeFile(resolve(output,"results.json"),JSON.stringify(report,null,2)+"\n");if(browser!==undefined)await browser.close();if(http!==undefined)await closeServer(http.server);if(host!==undefined)await closeServer(host.server);process.stdout.write(`Minimal model acceptance: ${resolve(output,"results.json")}\n`);}
}
try{await main(process.argv[2]??"tools/projectConfig.json");}catch(error){console.error(error);process.exitCode=1;}
