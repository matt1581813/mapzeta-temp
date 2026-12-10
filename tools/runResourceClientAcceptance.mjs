import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdir,readFile,writeFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import {resolve} from "node:path";
import {build} from "esbuild";
import {chromium} from "playwright-core";
import {closeServer,projectRoot,readProjectConfig,startServer} from "./projectTools.mjs";

/** @returns An actual HTTP resource source with controlled image bytes and real abortable body work. */
async function _fixtureServer(){const state={image:Buffer.alloc(0),counts:{}},server=createServer((request,response)=>{
  const path=new URL(request.url,"http://fixture").pathname;state.counts[path]=(state.counts[path]??0)+1;response.setHeader("Access-Control-Allow-Origin","*");response.setHeader("Access-Control-Expose-Headers","ETag");
  if(path==="/image"){response.writeHead(200,{"Content-Type":"image/png"}).end(state.image);return;}
  if(path==="/binary"){response.writeHead(200,{"Content-Type":"application/octet-stream"}).end(Buffer.from([1,2,3]));return;}
  if(path==="/json"){response.writeHead(200,{"Content-Type":"application/json"}).end('{"value":7}');return;}
  if(path==="/xml"){response.writeHead(200,{"Content-Type":"application/xml"}).end("<root />");return;}
  if(path==="/missing"){response.writeHead(404,{"Content-Type":"text/plain",ETag:'"missing"'}).end("missing");return;}
  if(path==="/slow"){response.writeHead(200,{"Content-Type":"text/plain"});response.write("started");const timer=setTimeout(()=>response.end("done"),1000);response.on("close",()=>clearTimeout(timer));return;}
  response.writeHead(404).end();
});await new Promise((resolveListen,rejectListen)=>{server.once("error",rejectListen);server.listen(0,"127.0.0.1",resolveListen);});return {server,state,url:`http://127.0.0.1:${server.address().port}`};}

/**
 * Verify direct Scene/resource communication with the real built Resource Worker and real Scene/GPU frame components.
 * @param {string} configPath Browser executable, deadline and resourceClientOutputDirectory evidence directory.
 * @returns {Promise<void>} Source/output identity and real network, bitmap, protocol and native submission results.
 * @throws {Error} Actual build, Worker, network, GPU or assertion failure.
 */
export async function main(configPath){
  const config=await readProjectConfig(configPath),runId=new Date().toISOString().replaceAll(":","-").replaceAll(".","-"),output=resolve(projectRoot,config.tests.resourceClientOutputDirectory,runId);await mkdir(output,{recursive:true});
  const built=await build({absWorkingDir:projectRoot,entryPoints:{"resourceClient/worker":"tests/browser/resourceClient/worker.ts"},outdir:".tmp/.build/browserTests",bundle:true,format:"esm",platform:"browser",target:"es2022",metafile:true}),sources=[];
  for(const path of ["src/render/resources/ResourceClient.ts","src/resource/ResourceWorkerRuntime.ts","src/shared/protocol/ResourceProtocol.ts","src/render/pipeline/FramePipeline.ts","src/render/runtime/SceneWorkerRuntime.ts","tests/browser/resourceClient/worker.ts",".tmp/.build/browserTests/resourceClient/worker.js","dist/workers/resourceWorker.js","artifacts/framework/buildMetadata.json","package-lock.json"])sources.push({path,sha256:createHash("sha256").update(await readFile(resolve(projectRoot,path))).digest("hex")});
  await writeFile(resolve(output,"testBuildMetadata.json"),`${JSON.stringify({sources,metafile:built.metafile},null,2)}\n`);
  const report={status:"running",scope:"Actual built Resource Worker, direct native port, local/remote image ownership and Scene frame publication; dedupe/cache/content pending",errors:[]},host=await startServer("127.0.0.1",0),http=await _fixtureServer();let browser,watchdog;
  try{
    browser=await chromium.launch({executablePath:config.tests.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.tests.browserTimeoutMs);const page=await browser.newPage();page.on("pageerror",(error)=>report.errors.push(error.message));await page.goto(`${host.url}/tests/browser/resourceClient/index.html`);
    http.state.image=Buffer.from(await page.evaluate(async()=>{const canvas=new OffscreenCanvas(2,2),context=canvas.getContext("2d");context.putImageData(new ImageData(new Uint8ClampedArray([255,0,0,255,0,255,0,255,0,0,255,255,255,255,255,255]),2,2),0,0);return [...new Uint8Array(await (await canvas.convertToBlob({type:"image/png"})).arrayBuffer())];}));
    report.actual=await page.evaluate((origin)=>new Promise((resolveRun,rejectRun)=>{
      const child=new Worker("/dist/workers/resourceWorker.js",{type:"module",name:"Real production Resource Worker"}),render=new Worker("/testAssets/resourceClient/worker.js",{type:"module",name:"Direct resource Scene consumer"}),channel=new MessageChannel(),canvas=document.querySelector("canvas").transferControlToOffscreen();
      /** Close both native Workers only after actual completion or failure. */
      function finish(error,result){render.terminate();child.terminate();if(error)rejectRun(error);else resolveRun(result);}
      child.onerror=(event)=>finish(new Error(event.message));render.onerror=(event)=>finish(new Error(event.message));render.onmessage=(event)=>{if(event.data.type==="failure")finish(new Error(event.data.message));else finish(undefined,event.data.result);};
      child.postMessage({type:"initialize",version:10,port:channel.port2,maximumInFlight:2},[channel.port2]);render.postMessage({canvas,port:channel.port1,origin},[canvas,channel.port1]);
    }),http.url);
    const a=report.actual,identity=`${a.adapter.vendor} ${a.adapter.architecture} ${a.adapter.device} ${a.adapter.description}`;assert.ok(identity.trim().length>0);assert.equal(/swiftshader|software|warp/i.test(identity),false);assert.equal(a.held.sent,2);assert.equal(a.held.pending,2);assert.equal(a.held.waiting.length,1);assert.ok(a.held.frames>=3);
    for(const pixels of a.imagePixels)assert.deepEqual(pixels,[0,0,255,255,255,255,255,255,255,0,0,255,0,255,0,255]);assert.deepEqual(a.localPixels,[255,0,0,255,0,255,0,255,0,0,255,255,255,255,255,255]);assert.deepEqual(a.localCancellation,{error:"AbortError",closes:1,width:0,height:0});assert.equal(a.localRequestDelta,0);assert.deepEqual(a.binary,[1,2,3]);assert.deepEqual(a.json,{value:7});assert.equal(a.xml,"root");assert.deepEqual(a.http,{statusCode:404,response:"missing",etag:'"missing"'});assert.equal(a.aborted,"AbortError");assert.equal(a.diagnostics.pending,0);assert.equal(a.diagnostics.admissionOutstanding,0);assert.equal(a.diagnostics.remoteInFlight,0);assert.equal(a.diagnostics.localInFlight,0);assert.equal(a.submissions,a.frames);assert.ok(a.frames>=6);assert.deepEqual(a.errors,[]);assert.deepEqual(report.errors,[]);assert.ok(http.state.counts["/slow"]>=1);report.status="passed";
  }catch(error){report.status="failed";report.failure=error.stack??String(error);throw error;}
  finally{if(watchdog!==undefined)clearTimeout(watchdog);report.httpRequests=http.state.counts;await writeFile(resolve(output,"results.json"),`${JSON.stringify(report,null,2)}\n`);if(browser!==undefined)await browser.close();await closeServer(http.server);await closeServer(host.server);process.stdout.write(`Resource client acceptance: ${resolve(output,"results.json")}\n`);}
}
try{await main(process.argv[2]??"tools/projectConfig.json");}catch(error){console.error(error);process.exitCode=1;}
