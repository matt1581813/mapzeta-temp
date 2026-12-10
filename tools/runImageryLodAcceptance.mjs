import assert from "node:assert/strict";
import {createServer} from "node:http";
import {createHash} from "node:crypto";
import {mkdir,readFile,writeFile} from "node:fs/promises";
import {resolve} from "node:path";
import {chromium} from "playwright-core";
import {closeServer,projectRoot,readProjectConfig,startServer} from "./projectTools.mjs";

/** @private Serve real source images while explicitly withholding selected levels; no selection algorithm is reproduced.
 * @returns {Promise<{server:import('node:http').Server,url:string,held:Set<import('node:http').ServerResponse>,requests:object[],release:()=>void,hold:(level:number)=>void}>} Actual HTTP server and bounded demand evidence.
 * @throws {Error} Image input or listen failure.
 */
async function _source(){
  const root=await readFile("tests/browser/imageryLod/fixtures/root.png"),green=await readFile("tests/browser/imageryLayers/fixtures/green.png"),held=new Set(),requests=[];let threshold=1;
  const server=createServer(/** Real network ownership ends on close, including client cancellation. */(request,response)=>{
    response.setHeader("Access-Control-Allow-Origin","*");const [scheme,levelText,x,y]=new URL(request.url,"http://fixture").pathname.split("/").slice(1),level=Number(levelText),record={scheme,level,x,y,startedAt:Date.now(),completed:false,cancelled:false};requests.push(record);
    /** Original mapping selects Mercator level 1 for the geographic root terrain, Geographic level 0. */const send=()=>{response.writeHead(200,{"Content-Type":"image/png"}).end(level<=(scheme==="web-mercator"?1:0)?root:green);record.completed=true;};
    response.once("close",/** Preserve cancellation separately from a completed transfer. */()=>{held.delete(response);if(!record.completed)record.cancelled=true;});
    if(level>=threshold){held.add(response);response.sendImage=send;}else send();
  });
  await new Promise((done,fail)=>{server.once("error",fail);server.listen(0,"127.0.0.1",done);});
  return {server,url:"http://127.0.0.1:"+server.address().port,held,requests,/** Resume only real outstanding HTTP replies. */release(){threshold=Infinity;for(const response of held)response.sendImage();held.clear();},/** Configure the next network hold before changing the actual camera. */hold(level){threshold=level;}};
}

/** @private Wait on actual submitted-frame signals and explicit Worker state, never a Promise-valued browser predicate.
 * @param {import('playwright-core').Page} page Ordinary Viewer page.
 * @param {string} kind Bounded milestone: loaded, refined or cancelled.
 * @param {number} prior Previous cancelled counter for the departure check.
 * @returns {Promise<object>} Real Scene snapshot at the milestone.
 * @throws {Error} No actual progress within the finite functional frame count.
 */
async function _wait(page,kind,prior=0){return page.evaluate(async({kind,prior})=>{await window.waitFrames(1);for(let turn=0;turn<1200;turn++){const state=await window.viewer.inspect();if(kind==="loaded"&&state.globe.tilesLoaded&&state.imagery.tilesLoaded)return state;if(kind==="refined"&&state.globe.maximumRenderedLevel>=1&&state.imagery.pendingImages>0)return state;if(kind==="cancelled"&&state.imagery.cancelledImages>prior)return state;await window.waitFrames(1);}throw new Error(kind+" did not progress: "+JSON.stringify(await window.viewer.inspect()));},{kind,prior});}

/** @private Read the actual compositor screenshot; red ancestors must retain their own UV rather than child-local UV.
 * @param {import('playwright-core').Page} page Actual surface page.
 * @param {string} path Retained screenshot path.
 * @returns {Promise<{red:number,green:number,other:number,total:number,center:number[]}>} Presented-pixel classification.
 * @throws {Error} Native screenshot/decode failure.
 */
async function _pixels(page,path){const bytes=await page.locator("canvas").screenshot({path});return page.evaluate(async base64=>{const image=new Image();image.src="data:image/png;base64,"+base64;await image.decode();const canvas=document.createElement("canvas");canvas.width=image.width;canvas.height=image.height;const context=canvas.getContext("2d");context.drawImage(image,0,0);const data=context.getImageData(0,0,canvas.width,canvas.height).data;let red=0,green=0,other=0;for(let i=0;i<data.length;i+=4){if(data[i]>250&&data[i+1]<3&&data[i+2]<3)red++;else if(data[i+1]>250&&data[i]<3&&data[i+2]<3)green++;else other++;}const middle=(Math.floor(canvas.height/2)*canvas.width+Math.floor(canvas.width/2))*4;return {red,green,other,total:canvas.width*canvas.height,center:Array.from(data.slice(middle,middle+4))};},bytes.toString("base64"));}

/** Validate real imagery ancestor UV, late target publication and obsolete demand through ordinary Viewer/Workers.
 * @param {string} configPath Standard browser, deadline and evidence settings.
 * @returns {Promise<void>} Exact build identity, all adverse snapshots, pixels, HTTP counts and lifecycle result.
 * @throws {Error} Any true image/coverage/native/progress failure, retaining its original evidence.
 */
export async function main(configPath){
  const config=await readProjectConfig(configPath),id=new Date().toISOString().replaceAll(":","-").replaceAll(".","-"),output=resolve(projectRoot,"artifacts/migration/imageryLod/browser",id);await mkdir(output,{recursive:true});await writeFile(resolve(output,"buildMetadata.json"),await readFile(config.build.metadataPath));const report={status:"running",scope:"Ordinary 512x384 functional LOD coverage, not performance",errors:[],cases:[]};let host,http,browser,watchdog;
  const sources=[];for(const path of ["tools/runImageryLodAcceptance.mjs","tests/browser/imageryLod/index.html","tests/browser/imageryLod/fixtures/root.png","tests/browser/imageryLayers/fixtures/green.png","package-lock.json"])sources.push({path,sha256:createHash("sha256").update(await readFile(path)).digest("hex")});await writeFile(resolve(output,"testBuildMetadata.json"),JSON.stringify({scope:"Actual ordinary browser harness and external image inputs; formal Worker identity is separate",sources},null,2)+"\n");
  try{
    host=await startServer("127.0.0.1",0,config.build.outputDirectory);http=await _source();browser=await chromium.launch({executablePath:config.tests.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.tests.browserTimeoutMs*6);const page=await browser.newPage({viewport:{width:640,height:480},deviceScaleFactor:1});page.on("pageerror",error=>report.errors.push(error.message));await page.goto(host.url+"/tests/browser/imageryLod/index.html");await page.waitForFunction(()=>window.mapzeta!==undefined);
    for(const scheme of ["geographic","web-mercator"]){
      http.hold(scheme==="web-mercator"?2:1);const result={scheme,samples:[]};report.cases.push(result);
      await page.evaluate(async({origin,scheme})=>{const m=window.mapzeta;window.viewer=await m.Viewer.create("stage",{width:512,height:384,pixelRatio:1,globe:{maximumScreenSpaceError:100000},camera:{view:{destination:m.Cartesian3.fromDegrees(60,20,2*6378137),orientation:{heading:0,pitch:-Math.PI/2,roll:0}}}});window.viewer.addEventListener("error",event=>window.renderErrors.push(event.message));window.viewer.scene.frameTasks.mainIntervalFrames=1;window.waitFrames=count=>new Promise(resolve=>{let remaining=count;const tasks=window.viewer.scene.frameTasks,id=tasks.addMainTask(()=>{if(--remaining===0){tasks.removeMainTask(id);resolve();}});});window.layer=await window.viewer.scene.imageryLayers.add({source:{type:"url-template",url:origin+"/"+scheme+"/{z}/{x}/{y}.png",tilingScheme:scheme,maximumLevel:10,hasAlphaChannel:false}});await window.layer.readyPromise;},{origin:http.url,scheme});
      result.initial=await _wait(page,"loaded");result.initialPixels=await _pixels(page,resolve(output,scheme+"-far.png"));assert.deepEqual(result.initialPixels.center,[255,0,0,255]);
      await page.evaluate(async()=>{await window.viewer.scene.globe.configure({maximumScreenSpaceError:8});await window.viewer.camera.setView({destination:window.mapzeta.Cartesian3.fromDegrees(60,20,200000),orientation:{heading:0,pitch:-Math.PI/2,roll:0}});});
      result.refined=await _wait(page,"refined");assert.ok(http.held.size>0,"The delayed image must be an actual network request.");
      for(let sample=0;sample<3;sample++){await page.evaluate(()=>window.waitFrames(3));const pixels=await _pixels(page,resolve(output,scheme+"-fallback-"+sample+".png")),state=await page.evaluate(()=>window.viewer.inspect());result.samples.push({pixels,state});assert.equal(pixels.red,pixels.total,"New terrain must retain correctly transformed ancestor imagery while targets are withheld.");assert.equal(state.imagery.tilesLoaded,false);}
      http.release();result.loaded=await _wait(page,"loaded");result.loadedPixels=await _pixels(page,resolve(output,scheme+"-loaded.png"));assert.equal(result.loadedPixels.green,result.loadedPixels.total,"Actual target images must replace the fallback completely.");
      result.stableBefore=await page.evaluate(()=>window.viewer.inspect());await page.evaluate(()=>window.waitFrames(20));result.stableAfter=await page.evaluate(()=>window.viewer.inspect());for(const field of ["buffers","textures","bindGroupCreates"])assert.equal(result.stableAfter.gpu[field],result.stableBefore.gpu[field],field);
      await page.evaluate(async()=>{await window.viewer.scene.globe.configure({maximumScreenSpaceError:100000});await window.viewer.camera.setView({destination:window.mapzeta.Cartesian3.fromDegrees(60,20,2*6378137),orientation:{heading:0,pitch:-Math.PI/2,roll:0}});});result.zoomedOut=await _wait(page,"loaded");result.zoomedOutPixels=await _pixels(page,resolve(output,scheme+"-zoomed-out.png"));assert.equal(result.zoomedOut.globe.maximumRenderedLevel,0);assert.deepEqual(result.zoomedOutPixels.center,[255,0,0,255]);
      await page.evaluate(async()=>{await window.viewer.scene.globe.configure({maximumScreenSpaceError:8});await window.viewer.camera.setView({destination:window.mapzeta.Cartesian3.fromDegrees(60,20,200000),orientation:{heading:0,pitch:-Math.PI/2,roll:0}});});result.returnedNear=await _wait(page,"loaded");result.returnedNearPixels=await _pixels(page,resolve(output,scheme+"-near-again.png"));assert.equal(result.returnedNearPixels.green,result.returnedNearPixels.total);
      // An opposite near view must cancel the now-obsolete requests, even while their native HTTP replies are withheld.
      const before=http.requests.length;http.hold(scheme==="web-mercator"?2:1);await page.evaluate(()=>window.viewer.camera.setView({destination:window.mapzeta.Cartesian3.fromDegrees(-60,-20,200000),orientation:{heading:0,pitch:-Math.PI/2,roll:0}}));await _wait(page,"refined");result.departing=await page.evaluate(()=>window.viewer.inspect());assert.ok(http.requests.length>before);
      await page.evaluate(()=>window.viewer.camera.setView({destination:window.mapzeta.Cartesian3.fromDegrees(60,20,200000),orientation:{heading:0,pitch:-Math.PI/2,roll:0}}));result.cancelled=await _wait(page,"cancelled",result.departing.imagery.cancelledImages);http.release();result.restored=await _wait(page,"loaded");
      result.final=await page.evaluate(async()=>{await window.viewer.scene.globe.remove();await window.waitFrames(3);const state=await window.viewer.inspect();await window.viewer.destroy();return state;});assert.equal(result.final.gpu.buffers,0);assert.equal(result.final.gpu.textures,0);
    }
    report.errors.push(...await page.evaluate(()=>window.renderErrors));assert.deepEqual(report.errors,[]);report.status="passed";
  }catch(error){report.status="failed";report.failure=error.stack??String(error);throw error;}
  finally{if(watchdog!==undefined)clearTimeout(watchdog);if(http!==undefined){report.http=http.requests;http.release();}await writeFile(resolve(output,"results.json"),JSON.stringify(report,null,2)+"\n");if(browser!==undefined)await browser.close();if(http!==undefined)await closeServer(http.server);if(host!==undefined)await closeServer(host.server);process.stdout.write(`Imagery LOD acceptance: ${resolve(output,"results.json")}\n`);}
}
try{await main(process.argv[2]??"tools/projectConfig.json");}catch(error){console.error(error);process.exitCode=1;}
