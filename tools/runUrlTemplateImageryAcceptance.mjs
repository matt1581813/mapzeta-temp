import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdir,readFile,writeFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import {resolve} from "node:path";
import {build} from "esbuild";
import {chromium} from "playwright-core";
import {closeServer,projectRoot,readProjectConfig,startServer} from "./projectTools.mjs";
/** @private Real PNG HTTP endpoint records only native network activity; it does not implement source/queue coordination. */
async function fixtureServer(){
  const image=await readFile(resolve(projectRoot,"tests/browser/urlTemplateImagery/fixtures/source.png")),state={counts:{},headers:[],preflights:0};let slowStarted;
  const started=new Promise(resolve=>{slowStarted=resolve;}),server=createServer((request,response)=>{
    response.setHeader("Access-Control-Allow-Origin","*");response.setHeader("Access-Control-Allow-Headers","X-Source");response.setHeader("Access-Control-Allow-Methods","GET, OPTIONS");
    if(request.method==="OPTIONS"){state.preflights++;response.writeHead(204).end();return;}
    const path=new URL(request.url,"http://fixture").pathname;state.counts[path]=(state.counts[path]??0)+1;state.headers.push({path,source:request.headers["x-source"]??null});
    if(path==="/health"){response.writeHead(200).end("healthy");return;}
    if(path.startsWith("/retry/")&&state.counts[path]===1){response.writeHead(503).end("retry once");return;}
    if(path.startsWith("/slow/")){slowStarted();setTimeout(()=>{if(!response.destroyed)response.writeHead(200,{"Content-Type":"image/png"}).end(image);},500);return;}
    if(path.startsWith("/tiles/")||path.startsWith("/retry/")||path.startsWith("/shared/")||path.startsWith("/changed/")){response.writeHead(200,{"Content-Type":"image/png"}).end(image);return;}response.writeHead(404).end();
  });await new Promise((done,fail)=>{server.once("error",fail);server.listen(0,"127.0.0.1",done);});return {server,state,started,image,url:`http://127.0.0.1:${server.address().port}`};
}
/**
 * Verify actual URL sources, imported callbacks, HTTP/image sharing and cancellation while native Worker frames continue.
 * @param {string} configPath Browser executable/deadline and ordinary build identity.
 * @returns {Promise<void>} Real pixels/network/ownership/submit evidence and exact source/output identities; ordinary globe imagery is a later consumer.
 * @throws {Error} Build, network, native GPU/Worker, timeout or assertion failures after retaining evidence.
 */
export async function main(configPath){
  const config=await readProjectConfig(configPath),runId=new Date().toISOString().replaceAll(":","-").replaceAll(".","-"),output=resolve(projectRoot,"artifacts/migration/urlTemplateImagery/browser",runId);await mkdir(output,{recursive:true});
  const built=await build({absWorkingDir:projectRoot,entryPoints:{"urlTemplateImagery/worker":"tests/browser/urlTemplateImagery/worker.ts","urlTemplateImagery/sourceTags":"tests/browser/urlTemplateImagery/sourceTags.mjs"},outdir:".tmp/.build/browserTests",bundle:true,format:"esm",platform:"browser",target:"es2022",metafile:true,loader:{".wgsl":"text"}}),sources=[];
  for(const path of new Set([...Object.keys(built.metafile.inputs),".tmp/.build/browserTests/urlTemplateImagery/worker.js",".tmp/.build/browserTests/urlTemplateImagery/sourceTags.js","package-lock.json","tests/browser/urlTemplateImagery/index.html","tests/browser/urlTemplateImagery/fixtures/source.png"]))sources.push({path,sha256:createHash("sha256").update(await readFile(resolve(projectRoot,path))).digest("hex")});await writeFile(resolve(output,"testBuildMetadata.json"),JSON.stringify({sources,metafile:built.metafile},null,2)+'\n');await writeFile(resolve(output,"buildMetadata.json"),await readFile(resolve(projectRoot,"artifacts/framework/buildMetadata.json")));
  const report={status:"running",scope:"Actual URL-template source/resource channel; ordinary globe imagery consumer pending",errors:[]};let host,http,browser,watchdog;
  try{
    host=await startServer("127.0.0.1",0);http=await fixtureServer();browser=await chromium.launch({executablePath:config.tests.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.tests.browserTimeoutMs*2);const page=await browser.newPage();page.on("pageerror",error=>report.errors.push(error.message));await page.goto(host.url+"/tests/browser/urlTemplateImagery/index.html");
    const running=page.evaluate(({origin,moduleUrl})=>new Promise((done,fail)=>{const canvas=document.querySelector("canvas"),worker=new Worker("/testAssets/urlTemplateImagery/worker.js",{type:"module",name:"Actual URL-template imagery source"});globalThis.urlTemplateWorker=worker;worker.onerror=event=>fail(new Error(event.message));worker.onmessage=event=>{if(event.data.type==="result"){worker.terminate();done(event.data.result);}else if(event.data.type==="failure"){worker.terminate();fail(new Error(event.data.message));}};const offscreen=canvas.transferControlToOffscreen();worker.postMessage({canvas:offscreen,origin,moduleUrl},[offscreen]);}),{origin:http.url,moduleUrl:host.url+"/testAssets/urlTemplateImagery/sourceTags.js"});
    // Observe early Worker failure while waiting for the real HTTP milestone; otherwise a module/setup failure leaves that milestone unresolved and rejects without a handler.
    const outcome=running.then(result=>({kind:"finished",result}),error=>({kind:"failed",error})),milestone=await Promise.race([http.started.then(()=>({kind:"slow"})),outcome]);if(milestone.kind==="failed")throw milestone.error;if(milestone.kind!=="slow")throw new Error("Source test finished before its required slow-request milestone.");await page.evaluate(()=>globalThis.urlTemplateWorker.postMessage({type:"cancelSlow"}));report.actual=await running;
    const actual=report.actual,expected=[0,0,255,255,255,255,0,255,255,0,0,255,0,255,0,255];for(const pixels of [actual.decoded,actual.retryPixels,actual.sharedPixels,actual.changedPixels])assert.deepEqual(pixels,expected);assert.equal(actual.independent,true);assert.equal(actual.survivingWidth,2);assert.equal(actual.retries,1);assert.equal(actual.sharedCancelled,"AbortError");assert.equal(actual.cancelled,"AbortError");assert.equal(actual.health,"healthy");for(const source of actual.sourceStates){assert.equal(source.pending,0);assert.equal(source.closed,true);}for(const field of ["pending","remoteInFlight","localInFlight","ownedRequests","admissionOutstanding","sharedEntries","sharedSubscribers"])assert.equal(actual.resources[field],0);assert.equal(actual.resources.serverAdmission.queued,0);assert.equal(actual.resources.serverAdmission.serverGroups,0);assert.ok(actual.endFrame>=actual.startFrame+3);assert.equal(actual.submissions,actual.endFrame);assert.deepEqual(actual.errors,[]);assert.deepEqual(report.errors,[]);
    assert.deepEqual(http.state.counts,{"/tiles/2/3/2/a/worker-256-3-1-2.png":1,"/retry/0/0/0.png":2,"/shared/0/0/0.png":1,"/slow/0/0/0.png":1,"/changed/0/0/0.png":1,"/health":1});assert.equal(http.state.headers.find(item=>item.path.startsWith("/tiles/")).source,"captured");report.status="passed";
  }catch(error){report.status="failed";report.failure=error.stack??String(error);throw error;}finally{if(watchdog!==undefined)clearTimeout(watchdog);if(http!==undefined)report.http=http.state;await writeFile(resolve(output,"results.json"),JSON.stringify(report,null,2)+'\n');if(browser!==undefined)await browser.close();if(http!==undefined)await closeServer(http.server);if(host!==undefined)await closeServer(host.server);process.stdout.write(`URL-template imagery acceptance: ${resolve(output,"results.json")}\n`);}
}
try{await main(process.argv[2]??"tools/projectConfig.json");}catch(error){console.error(error);process.exitCode=1;}
