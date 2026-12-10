import assert from "node:assert/strict";
import {createServer} from "node:http";
import {readFile,writeFile,mkdir} from "node:fs/promises";
import {createHash} from "node:crypto";
import {resolve} from "node:path";
import {build} from "esbuild";
import {chromium} from "playwright-core";
import {closeServer,projectRoot,readProjectConfig,startServer} from "./projectTools.mjs";

/** @private Read actual presented pixels at a held native lifecycle boundary.
 * @param {import('playwright-core').Page} page Real OffscreenCanvas page.
 * @param {string} path Retained compositor screenshot.
 * @param {number[]} color Expected original source RGB.
 * @returns {Promise<{matching:number,total:number}>} Count of matching native output pixels.
 * @throws {Error} Screenshot or image decode failure.
 */
async function _pixels(page,path,color){const bytes=await page.locator("canvas").screenshot({path});return page.evaluate(async({imageBytes,color})=>{const image=new Image();image.src="data:image/png;base64,"+imageBytes;await image.decode();const canvas=document.createElement("canvas");canvas.width=image.width;canvas.height=image.height;const context=canvas.getContext("2d");context.drawImage(image,0,0);const data=context.getImageData(0,0,canvas.width,canvas.height).data;let matching=0;for(let i=0;i<data.length;i+=4)if(Math.abs(data[i]-color[0])<=2&&Math.abs(data[i+1]-color[1])<=2&&Math.abs(data[i+2]-color[2])<=2)matching++;return {matching,total:canvas.width*canvas.height};},{imageBytes:bytes.toString("base64"),color});}

/** Verify original native-ready fallback semantics on actual Scene/GPU/resource owners with controlled delivery seams.
 * @param {string} configPath Standard browser, watchdog and build configuration.
 * @returns {Promise<void>} Both build identities, actual prefetch/native binding boundaries, pixels and zero-ownership shutdown.
 * @throws {Error} Any native progress, pixel, cancellation or ownership failure, with results retained.
 */
export async function main(configPath){
  const config=await readProjectConfig(configPath),id=new Date().toISOString().replaceAll(":","-").replaceAll(".","-"),output=resolve(projectRoot,"artifacts/migration/imageryLod/demandBrowser",id);await mkdir(output,{recursive:true});const report={status:"running",errors:[]};let browser,host,http,watchdog;
  try{
    const built=await build({absWorkingDir:projectRoot,entryPoints:{"imageryLod/demandWorker":"tests/browser/imageryLod/demandWorker.ts"},outdir:".tmp/.build/browserTests",bundle:true,format:"esm",platform:"browser",target:"es2022",metafile:true,loader:{".wgsl":"text"}}),sources=[];for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),"tests/browser/imageryLod/demand.html","tools/runImageryLodDemandAcceptance.mjs","package-lock.json"])sources.push({path,sha256:createHash("sha256").update(await readFile(path)).digest("hex")});await writeFile(resolve(output,"testBuildMetadata.json"),JSON.stringify({sources,metafile:built.metafile},null,2)+"\n");await writeFile(resolve(output,"buildMetadata.json"),await readFile(config.build.metadataPath));
    host=await startServer("127.0.0.1",0,config.build.outputDirectory);const root=await readFile("tests/browser/imageryLod/fixtures/root.png"),green=await readFile("tests/browser/imageryLayers/fixtures/green.png");http=createServer(/** Deliver true image inputs; the Worker controls only native completion delivery. */(request,response)=>{response.setHeader("Access-Control-Allow-Origin","*");response.writeHead(200,{"Content-Type":"image/png"}).end(request.url.split("/")[2]==="0"?root:green);});await new Promise(done=>http.listen(0,"127.0.0.1",done));browser=await chromium.launch({executablePath:config.tests.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.tests.browserTimeoutMs*3);const page=await browser.newPage();page.on("pageerror",error=>report.errors.push(error.message));await page.goto(host.url+"/tests/browser/imageryLod/demand.html");await page.waitForFunction(()=>window.start!==undefined);await page.evaluate(origin=>window.start(origin),"http://127.0.0.1:"+http.address().port);
    for(const [phase,color]of [["binding-held",[255,0,0]],["ready",[0,255,0]]]){await page.waitForFunction(name=>window.phase?.phase===name||window.result!==undefined,phase);const state=await page.evaluate(()=>({phase:window.phase,result:window.result}));assert.equal(state.result,undefined,state.result?.failure);report[phase]=state.phase;report[phase+"Pixels"]=await _pixels(page,resolve(output,phase+".png"),color);assert.equal(report[phase+"Pixels"].matching,report[phase+"Pixels"].total);await page.evaluate(()=>window.worker.postMessage({type:"continue"}));}
    await page.waitForFunction(()=>window.result!==undefined);report.actual=await page.evaluate(()=>window.result);assert.equal(report.actual.status,"passed",report.actual.failure);assert.deepEqual(report.errors,[]);assert.equal(report.actual.evidence.end.frames,report.actual.evidence.end.submissions);report.status="passed";
  }catch(error){report.status="failed";report.failure=error.stack??String(error);throw error;}
  finally{if(watchdog!==undefined)clearTimeout(watchdog);await writeFile(resolve(output,"results.json"),JSON.stringify(report,null,2)+"\n");if(browser!==undefined)await browser.close();if(http!==undefined)await closeServer(http);if(host!==undefined)await closeServer(host.server);console.log("Imagery LOD demand acceptance: "+resolve(output,"results.json"));}
}
try{await main(process.argv[2]??"tools/projectConfig.json");}catch(error){console.error(error);process.exitCode=1;}
