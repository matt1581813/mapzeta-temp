import assert from "node:assert/strict";
import {createServer} from "node:http";
import {readFile,writeFile,mkdir} from "node:fs/promises";
import {createHash} from "node:crypto";
import {resolve} from "node:path";
import {build} from "esbuild";
import {chromium} from "playwright-core";
import {closeServer,projectRoot,readProjectConfig,startServer} from "./projectTools.mjs";

/** @private Compare every native compositor pixel against the original PNG source color.
 * @param {import('playwright-core').Page} page Real OffscreenCanvas page.
 * @param {string} path Retained native screenshot.
 * @param {number[]} color Expected RGB without a replacement renderer.
 * @returns {Promise<{matching:number,total:number}>} Real pixel counts.
 * @throws {Error} Screenshot/decode failure.
 */
async function _pixels(page,path,color){const bytes=await page.locator("canvas").screenshot({path});return page.evaluate(async({raw,color})=>{const image=new Image();image.src="data:image/png;base64,"+raw;await image.decode();const canvas=document.createElement("canvas");canvas.width=image.width;canvas.height=image.height;const context=canvas.getContext("2d");context.drawImage(image,0,0);const pixels=context.getImageData(0,0,canvas.width,canvas.height).data;let matching=0;for(let i=0;i<pixels.length;i+=4)if(Math.abs(pixels[i]-color[0])<=2&&Math.abs(pixels[i+1]-color[1])<=2&&Math.abs(pixels[i+2]-color[2])<=2)matching++;return {matching,total:canvas.width*canvas.height};},{raw:bytes.toString("base64"),color});}

/** Accept cache leases across actual GPU preparation, clear fencing, late cancellation and same-device recovery for both projections.
 * @param {string} configPath Existing build/browser/finite functional watchdog settings.
 * @returns {Promise<void>} Source/output SHA identities, real HTTP/IDB/GPU pixels and final ownership facts.
 * @throws {Error} Native, pixel, stale-consumption or lifetime failure; all evidence is retained.
 */
export async function main(configPath){
  const config=await readProjectConfig(configPath),id=new Date().toISOString().replaceAll(":","-").replaceAll(".","-"),output=resolve(projectRoot,"artifacts/migration/imageryPersistentCache/gpuBrowser",id);await mkdir(output,{recursive:true});const report={status:"running",errors:[],cases:[]},counts={};let browser,host,http,watchdog;
  try{
    const built=await build({absWorkingDir:projectRoot,entryPoints:{"imageryPersistentCache/gpuWorker":"tests/browser/imageryPersistentCache/gpuWorker.ts"},outdir:".tmp/.build/browserTests",bundle:true,format:"esm",platform:"browser",target:"es2022",metafile:true,loader:{".wgsl":"text"}}),sources=[];for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),"tests/browser/imageryPersistentCache/gpu.html","tools/runImageryCacheGpuAcceptance.mjs","tests/browser/imageryLayers/fixtures/red.png","tests/browser/imageryLayers/fixtures/green.png","package-lock.json"])sources.push({path,sha256:createHash("sha256").update(await readFile(path)).digest("hex")});await writeFile(resolve(output,"testBuildMetadata.json"),JSON.stringify({sources,metafile:built.metafile},null,2)+"\n");await writeFile(resolve(output,"buildMetadata.json"),await readFile(config.build.metadataPath));
    host=await startServer("127.0.0.1",0,config.build.outputDirectory);const red=await readFile("tests/browser/imageryLayers/fixtures/red.png"),green=await readFile("tests/browser/imageryLayers/fixtures/green.png");http=createServer(/** Only actual input bytes change; all Scene selection and GPU work remain production code. */(request,response)=>{const key=request.url.split("/").slice(1,3).join("/");counts[key]=(counts[key]??0)+1;response.setHeader("Access-Control-Allow-Origin","*");response.writeHead(200,{"Content-Type":"image/png","Cache-Control":"public, max-age=3600"}).end(key.startsWith("stale/")&&counts[key]>1?green:red);});await new Promise(done=>http.listen(0,"127.0.0.1",done));browser=await chromium.launch({executablePath:config.tests.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.tests.browserTimeoutMs*4);
    for(const scheme of ["geographic","web-mercator"]){const page=await browser.newPage(),result={scheme};report.cases.push(result);page.on("pageerror",error=>report.errors.push(error.message));await page.goto(host.url+"/tests/browser/imageryPersistentCache/gpu.html");await page.waitForFunction(()=>window.start!==undefined);await page.evaluate(options=>window.start(options),{origin:"http://127.0.0.1:"+http.address().port,partition:id+"-"+scheme,scheme});
      for(const [phase,color]of [["stale-ready",[0,255,0]],["recovered",[255,0,0]]]){await page.waitForFunction(name=>window.phase?.phase===name||window.result!==undefined,phase);const state=await page.evaluate(()=>({phase:window.phase,result:window.result}));assert.equal(state.result,undefined,state.result?.failure);result[phase]=state.phase;result[phase+"Pixels"]=await _pixels(page,resolve(output,scheme+"-"+phase+".png"),color);assert.equal(result[phase+"Pixels"].matching,result[phase+"Pixels"].total);await page.evaluate(()=>window.worker.postMessage({type:"continue"}));}
      await page.waitForFunction(()=>window.result!==undefined);result.actual=await page.evaluate(()=>window.result);assert.equal(result.actual.status,"passed",result.actual.failure);assert.ok(counts["stale/"+scheme]>=2,"A fenced original bitmap must require fresh actual bytes.");assert.ok(counts["cancel/"+scheme]>=2,"Cancelled unaccepted bytes must not become a persistent hit.");assert.equal(result.actual.evidence.end.frames,result.actual.evidence.end.submissions);await page.close();
    }assert.deepEqual(report.errors,[]);report.status="passed";
  }catch(error){report.status="failed";report.failure=error.stack??String(error);throw error;}
  finally{if(watchdog!==undefined)clearTimeout(watchdog);report.http=counts;await writeFile(resolve(output,"results.json"),JSON.stringify(report,null,2)+"\n");if(browser!==undefined)await browser.close();if(http!==undefined)await closeServer(http);if(host!==undefined)await closeServer(host.server);console.log("Imagery cache GPU acceptance: "+resolve(output,"results.json"));}
}
try{await main(process.argv[2]??"tools/projectConfig.json");}catch(error){console.error(error);process.exitCode=1;}
