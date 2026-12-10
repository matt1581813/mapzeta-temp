import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdir,readFile,writeFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import {resolve} from "node:path";
import {build} from "esbuild";
import {chromium} from "playwright-core";
import {closeServer,projectRoot,readProjectConfig,startServer} from "./projectTools.mjs";

/** @returns Real HTTP source of PNG bytes; each native network request is counted. */
async function _fixtureServer(){const state={image:Buffer.alloc(0),counts:{}},server=createServer((request,response)=>{const path=new URL(request.url,"http://fixture").pathname;state.counts[path]=(state.counts[path]??0)+1;response.setHeader("Access-Control-Allow-Origin","*");if(path==="/image"||path==="/cancelImage")response.writeHead(200,{"Content-Type":"image/png"}).end(state.image);else response.writeHead(404).end();});await new Promise((done,fail)=>{server.once("error",fail);server.listen(0,"127.0.0.1",done);});return {server,state,url:`http://127.0.0.1:${server.address().port}`};}

/**
 * Verify image sharing/independent native clones using actual Resource Worker, native PNG decode and Scene GPU submission.
 * @param {string} configPath Native browser, bounded deadline and imageSharingOutputDirectory.
 * @returns {Promise<void>} Source-bound HTTP, actual RGBA/bitmap lifetime and submit evidence.
 * @throws {Error} Real build, Worker, network, GPU or assertion failure.
 */
export async function main(configPath){
  const config=await readProjectConfig(configPath),runId=new Date().toISOString().replaceAll(":","-").replaceAll(".","-"),output=resolve(projectRoot,config.tests.imageSharingOutputDirectory,runId);await mkdir(output,{recursive:true});
  const built=await build({absWorkingDir:projectRoot,entryPoints:{"imageSharing/worker":"tests/browser/imageSharing/worker.ts"},outdir:".tmp/.build/browserTests",bundle:true,format:"esm",platform:"browser",target:"es2022",metafile:true}),sources=[];
  for(const path of ["src/render/resources/ResourceClient.ts","src/shared/data/ResourceRequest.ts","src/resource/ResourceWorkerRuntime.ts","tests/browser/imageSharing/worker.ts","tests/browser/imageSharing/index.html",".tmp/.build/browserTests/imageSharing/worker.js","dist/workers/resourceWorker.js","artifacts/framework/buildMetadata.json","package-lock.json"])sources.push({path,sha256:createHash("sha256").update(await readFile(resolve(projectRoot,path))).digest("hex")});
  await writeFile(resolve(output,"testBuildMetadata.json"),JSON.stringify({sources,metafile:built.metafile},null,2)+"\n");
  const report={status:"running",scope:"Actual image canonical/independent native clones, bounded publication and source lifetime; persistent cache/content/performance pending",errors:[]},host=await startServer("127.0.0.1",0),http=await _fixtureServer();let browser,watchdog;
  try{
    browser=await chromium.launch({executablePath:config.tests.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.tests.browserTimeoutMs);const page=await browser.newPage();page.on("pageerror",error=>report.errors.push(error.message));await page.goto(`${host.url}/tests/browser/imageSharing/index.html`);
    const original=[255,0,0,255,0,255,0,255,0,0,255,255,255,255,255,255],flipped=[0,0,255,255,255,255,255,255,255,0,0,255,0,255,0,255];
    http.state.image=Buffer.from(await page.evaluate(async(pixels)=>{const canvas=new OffscreenCanvas(2,2),context=canvas.getContext("2d");context.putImageData(new ImageData(new Uint8ClampedArray(pixels),2,2),0,0);return [...new Uint8Array(await(await canvas.convertToBlob({type:"image/png"})).arrayBuffer())];},original));
    report.actual=await page.evaluate(origin=>new Promise((done,fail)=>{
      const child=new Worker("/dist/workers/resourceWorker.js",{type:"module",name:"Actual Resource Worker"}),scene=new Worker("/testAssets/imageSharing/worker.js",{type:"module",name:"Native shared image consumer"}),channel=new MessageChannel(),canvas=document.querySelector("canvas").transferControlToOffscreen();
      /** Release native owners after their actual final result/error. */
      function finish(error,result){scene.terminate();child.terminate();if(error)fail(error);else done(result);}
      child.onerror=event=>finish(new Error(event.message));scene.onerror=event=>finish(new Error(event.message));scene.onmessage=event=>{if(event.data.type==="failure")finish(new Error(event.data.message));else finish(undefined,event.data.result);};
      child.postMessage({type:"initialize",version:10,port:channel.port2,maximumInFlight:2},[channel.port2]);scene.postMessage({canvas,port:channel.port1,origin},[canvas,channel.port1]);
    }),http.url);
    const a=report.actual,identity=`${a.adapter.vendor} ${a.adapter.architecture} ${a.adapter.description}`;assert.ok(identity.trim());assert.equal(/swiftshader|software|warp/i.test(identity),false);
    assert.deepEqual(a.remote,{independent:true,pixels:[flipped,flipped],canonicalCloses:1,canonicalSize:[0,0],requests:1});
    assert.deepEqual(a.local,{independent:true,pixels:[original,original],blobDecodes:1,bitmapClones:2,requests:0,canonicalCloses:1});assert.deepEqual(a.flags,{pixels:[original,flipped],canonicalCount:2});
    assert.deepEqual(a.cancellation,{error:"AbortError",lateCloneCloses:1,lateCloneSize:[0,0],canonicalCloses:1,canonicalSize:[0,0]});assert.equal(a.blobDecodes,3);assert.equal(a.bitmapClones,7);
    assert.equal(http.state.counts["/image"],2);assert.equal(http.state.counts["/cancelImage"],1);assert.equal(a.diagnostics.pending,0);assert.equal(a.diagnostics.ownedRequests,0);assert.equal(a.diagnostics.sharedSubscribers,0);assert.equal(a.diagnostics.sharedEntries,0);assert.equal(a.diagnostics.localInFlight,0);assert.equal(a.diagnostics.admissionOutstanding,0);assert.equal(a.frames,a.submissions);assert.ok(a.frames>0);assert.deepEqual(a.errors,[]);assert.deepEqual(report.errors,[]);report.status="passed";
  }catch(error){report.status="failed";report.failure=error.stack??String(error);throw error;}
  finally{if(watchdog!==undefined)clearTimeout(watchdog);report.httpRequests=http.state.counts;await writeFile(resolve(output,"results.json"),JSON.stringify(report,null,2)+"\n");if(browser!==undefined)await browser.close();await closeServer(http.server);await closeServer(host.server);process.stdout.write(`Image sharing acceptance: ${resolve(output,"results.json")}\n`);}
}
try{await main(process.argv[2]??"tools/projectConfig.json");}catch(error){console.error(error);process.exitCode=1;}
