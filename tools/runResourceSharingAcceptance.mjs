import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdir,readFile,writeFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import {resolve} from "node:path";
import {build} from "esbuild";
import {chromium} from "playwright-core";
import {closeServer,projectRoot,readProjectConfig,startServer} from "./projectTools.mjs";

/** @returns Real bounded HTTP source and request counts; the arrival barrier observes the first slow request. */
async function _fixtureServer() {
  const counts={},barriers=[];let started=false;
  const server=createServer((request,response)=>{
    const path=new URL(request.url,"http://fixture").pathname;counts[path]=(counts[path]??0)+1;
    response.setHeader("Access-Control-Allow-Origin","*");response.setHeader("Access-Control-Expose-Headers","ETag");
    if(path==="/abortStarted"){if(started)response.end("started");else barriers.push(response);return;}
    if(path==="/tile"){response.writeHead(200,{"Content-Type":"image/png"}).end("tile");return;}
    if(path==="/metadata"){response.writeHead(200,{"Content-Type":"image/png",ETag:'"version"'}).end("meta");return;}
    if(path==="/survivor"){const timer=setTimeout(()=>response.writeHead(200,{"Content-Type":"image/png"}).end("survivor"),50);response.on("close",()=>clearTimeout(timer));return;}
    if(path==="/abort"){
      started=true;for(const barrier of barriers)barrier.end("started");barriers.length=0;
      response.writeHead(200,{"Content-Type":"image/png"});response.write("slow-");const timer=setTimeout(()=>response.end("done"),200);response.on("close",()=>clearTimeout(timer));return;
    }
    response.writeHead(404).end();
  });
  await new Promise((resolveListen,rejectListen)=>{server.once("error",rejectListen);server.listen(0,"127.0.0.1",resolveListen);});
  return {server,counts,url:`http://127.0.0.1:${server.address().port}`};
}

/**
 * Verify in-flight Blob sharing with actual Resource Worker/MessagePort and ongoing native Scene GPU submissions.
 * @param {string} configPath Browser executable, bounded test deadline and retained output directory.
 * @returns {Promise<void>} Source-bound native HTTP/cancellation/Blob/submit evidence.
 * @throws {Error} Real build, HTTP, protocol, Worker, GPU or assertion failure.
 */
export async function main(configPath) {
  const config=await readProjectConfig(configPath),runId=new Date().toISOString().replaceAll(":","-").replaceAll(".","-"),output=resolve(projectRoot,config.tests.resourceSharingOutputDirectory,runId);await mkdir(output,{recursive:true});
  const built=await build({absWorkingDir:projectRoot,entryPoints:{"resourceSharing/worker":"tests/browser/resourceSharing/worker.ts"},outdir:".tmp/.build/browserTests",bundle:true,format:"esm",platform:"browser",target:"es2022",metafile:true}),sources=[];
  for(const path of ["src/render/resources/ResourceClient.ts","src/shared/data/ResourceRequest.ts","src/resource/ResourceWorkerRuntime.ts","tests/browser/resourceSharing/worker.ts","tests/browser/resourceSharing/index.html",".tmp/.build/browserTests/resourceSharing/worker.js","dist/workers/resourceWorker.js","artifacts/framework/buildMetadata.json","package-lock.json"])sources.push({path,sha256:createHash("sha256").update(await readFile(resolve(projectRoot,path))).digest("hex")});
  await writeFile(resolve(output,"testBuildMetadata.json"),JSON.stringify({sources,metafile:built.metafile},null,2)+"\n");
  const report={status:"running",scope:"In-flight Blob sharing, independent subscriber cancellation and real native capacity; image-sharing/cache not claimed",errors:[]},host=await startServer("127.0.0.1",0),http=await _fixtureServer();let browser,watchdog;
  try {
    browser=await chromium.launch({executablePath:config.tests.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.tests.browserTimeoutMs);
    const page=await browser.newPage();page.on("pageerror",error=>report.errors.push(error.message));await page.goto(`${host.url}/tests/browser/resourceSharing/index.html`);
    report.actual=await page.evaluate(origin=>new Promise((resolveRun,rejectRun)=>{
      const child=new Worker("/dist/workers/resourceWorker.js",{type:"module",name:"Actual Resource Worker"}),scene=new Worker("/testAssets/resourceSharing/worker.js",{type:"module",name:"Shared resource Scene consumer"}),channel=new MessageChannel(),canvas=document.querySelector("canvas").transferControlToOffscreen();
      /** Release the two native Worker owners only after a result or concrete failure. */
      function finish(error,result){scene.terminate();child.terminate();if(error)rejectRun(error);else resolveRun(result);}
      child.onerror=event=>finish(new Error(event.message));scene.onerror=event=>finish(new Error(event.message));scene.onmessage=event=>{if(event.data.type==="failure")finish(new Error(event.data.message));else finish(undefined,event.data.result);};
      child.postMessage({type:"initialize",version:10,port:channel.port2,maximumInFlight:1},[channel.port2]);scene.postMessage({canvas,port:channel.port1,origin},[canvas,channel.port1]);
    }),http.url);
    const a=report.actual,identity=`${a.adapter.vendor} ${a.adapter.architecture} ${a.adapter.description}`;
    assert.ok(identity.trim());assert.equal(/swiftshader|software|warp/i.test(identity),false);
    assert.deepEqual(a.blobs,{independent:true,body:["tile","tile"],type:["image/png","image/png"]});
    assert.deepEqual(a.singleCancellation,{error:"AbortError",survivor:"survivor",nativeCancels:0});
    assert.deepEqual(a.metadata,{independent:true,body:["meta","meta"],status:200,etag:'"version"'});
    assert.deepEqual(a.allCancellation,{errors:["AbortError","AbortError"],creditWhileCancelled:1,sendsBeforeResult:4,nativeCancels:1,fresh:"slow-done"});
    assert.equal(a.requestCount,5);assert.equal(http.counts["/tile"],1);assert.equal(http.counts["/survivor"],1);assert.equal(http.counts["/metadata"],1);assert.equal(http.counts["/abort"],2);
    assert.equal(a.diagnostics.pending,0);assert.equal(a.diagnostics.sharedSubscribers,0);assert.equal(a.diagnostics.sharedEntries,0);assert.equal(a.diagnostics.ownedRequests,0);assert.equal(a.diagnostics.remoteInFlight,0);
    assert.ok(a.frames>0);assert.equal(a.frames,a.submissions);assert.deepEqual(a.errors,[]);assert.deepEqual(report.errors,[]);report.status="passed";
  }catch(error){report.status="failed";report.failure=error.stack??String(error);throw error;}
  finally{if(watchdog!==undefined)clearTimeout(watchdog);report.httpRequests=http.counts;await writeFile(resolve(output,"results.json"),JSON.stringify(report,null,2)+"\n");if(browser!==undefined)await browser.close();await closeServer(http.server);await closeServer(host.server);process.stdout.write(`Resource sharing acceptance: ${resolve(output,"results.json")}\n`);}
}
try{await main(process.argv[2]??"tools/projectConfig.json");}catch(error){console.error(error);process.exitCode=1;}
