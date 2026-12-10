import assert from "node:assert/strict";
import {mkdir,readFile,writeFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import {resolve} from "node:path";
import {build} from "esbuild";
import {chromium} from "playwright-core";
import {closeServer,projectRoot,readProjectConfig,startServer} from "./projectTools.mjs";

/** @private Check only real compositor pixels, not a substitute renderer. */
async function _pixels(page,path){const bytes=await page.locator("canvas").screenshot({path});return page.evaluate(async base64=>{const image=new Image();image.src=`data:image/png;base64,${base64}`;await image.decode();const canvas=document.createElement("canvas");canvas.width=image.width;canvas.height=image.height;const context=canvas.getContext("2d");context.drawImage(image,0,0);const rgba=context.getImageData(0,0,canvas.width,canvas.height).data;let blue=0,center=0,total=0;for(let y=0;y<canvas.height;y++)for(let x=0;x<canvas.width;x++){const offset=(y*canvas.width+x)*4,filled=rgba[offset]<70&&rgba[offset+1]<70&&rgba[offset+2]>150;if(filled)blue++;if(x>canvas.width*3/8&&x<canvas.width*5/8&&y>canvas.height*3/8&&y<canvas.height*5/8){total++;if(filled)center++;}}return {blue,center,total,width:canvas.width,height:canvas.height};},bytes.toString("base64"));}
/** @private Observe one screenshot phase, surfacing an actual early Worker failure immediately. */
async function _phase(page,name){await page.waitForFunction(expected=>window.result!==undefined||window.phase?.name===expected,name);const state=await page.evaluate(()=>({result:window.result,phase:window.phase}));assert.equal(state.result,undefined,state.result?.failure);return state.phase;}

/**
 * Verify ordinary GlobeSurface fill drawing, native replacement, cancellation and partial native GPU preparation retirement.
 * @param {string} configPath Browser/deadline and fill globe evidence paths.
 * @returns {Promise<void>} Actual Scene GPU/pixel acceptance, separate from whole-engine performance.
 * @throws {Error} Retained native or coverage/lifetime failures.
 */
export async function main(configPath){
  const config=await readProjectConfig(configPath),id=new Date().toISOString().replaceAll(":","-").replaceAll(".","-"),output=resolve(projectRoot,config.tests.terrainFillGlobeOutputDirectory,id);await mkdir(output,{recursive:true});const report={status:"running",errors:[]};let browser,host,watchdog;
  try{
    const built=await build({absWorkingDir:projectRoot,entryPoints:{"terrainFill/globeWorker":"tests/browser/terrainFill/globeWorker.ts"},outdir:".tmp/.build/browserTests",bundle:true,format:"esm",platform:"browser",target:"es2022",metafile:true,loader:{".wgsl":"text"}}),sources=[];
    for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),"dist/workers/resourceWorker.js","artifacts/framework/buildMetadata.json","tools/runTerrainFillGlobeAcceptance.mjs","tests/fixtures/cameraNavigation/nativeCurvaturePicks.json"])sources.push({path,sha256:createHash("sha256").update(await readFile(resolve(projectRoot,path))).digest("hex")});await writeFile(resolve(output,"testBuildMetadata.json"),JSON.stringify({sources,metafile:built.metafile},null,2)+'\n');
    host=await startServer("127.0.0.1",0,config.build.outputDirectory);browser=await chromium.launch({executablePath:config.tests.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.tests.browserTimeoutMs*2);const page=await browser.newPage();page.on("pageerror",error=>report.errors.push(error.message));await page.goto(host.url+"/tests/browser/terrainFill/globe.html");
    const nativeFill=JSON.parse(await readFile(resolve(projectRoot,"tests/fixtures/cameraNavigation/nativeCurvaturePicks.json"),"utf8")).samples;
    await page.evaluate(nativeFill=>{window.worker=new Worker("/testAssets/terrainFill/globeWorker.js",{type:"module"});window.worker.onmessage=event=>{if(event.data.type==="phase")window.phase=event.data;else window.result=event.data.report;};window.worker.onerror=event=>{window.result={status:"failed",failure:event.message};};const canvas=document.querySelector("canvas").transferControlToOffscreen();window.worker.postMessage({canvas,nativeFill},[canvas]);},nativeFill);
    report.filled=await _phase(page,"filled");assert.ok(report.filled.evidence.renderedFills>0);report.fillPixels=await _pixels(page,resolve(output,"filled.png"));assert.ok(report.fillPixels.blue>10000);assert.equal(report.fillPixels.center,report.fillPixels.total);
    await page.evaluate(()=>window.worker.postMessage({type:"continue"}));report.native=await _phase(page,"native");assert.equal(report.native.evidence.fills,0);report.nativePixels=await _pixels(page,resolve(output,"native.png"));assert.ok(report.nativePixels.blue>10000);assert.equal(report.nativePixels.center,report.nativePixels.total);
    await page.evaluate(()=>window.worker.postMessage({type:"continue"}));await page.waitForFunction(()=>window.result!==undefined,{},{timeout:config.tests.browserTimeoutMs*2});report.actual=await page.evaluate(()=>window.result);assert.equal(report.actual.status,"passed",report.actual.failure);assert.deepEqual(report.errors,[]);
    const end=report.actual.evidence.end;for(const field of ["pending","remoteInFlight","localInFlight","ownedRequests","admissionOutstanding"])assert.equal(end.resources[field],0);assert.equal(end.buffers,0);assert.equal(end.textures,0);assert.equal(end.cpuArrayBytes,0);assert.equal(end.frames,end.submissions);report.status="passed";
  }catch(error){report.status="failed";report.failure=error.stack??String(error);throw error;}
  finally{if(watchdog!==undefined)clearTimeout(watchdog);await writeFile(resolve(output,"results.json"),JSON.stringify(report,null,2)+'\n');if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);process.stdout.write(`Terrain fill globe acceptance: ${resolve(output,"results.json")}\n`);}
}
try{await main(process.argv[2]??"tools/projectConfig.json");}catch(error){console.error(error);process.exitCode=1;}
