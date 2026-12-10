import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdir,readFile,writeFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import {resolve} from "node:path";
import {build} from "esbuild";
import {chromium} from "playwright-core";
import {closeServer,projectRoot,readProjectConfig,startServer} from "./projectTools.mjs";

/** @returns A real bounded local network side effect, including response bodies, metadata and an abortable stream. */
async function _fixtureServer(){
  const counts={},server=createServer((request,response)=>{
    const path=new URL(request.url,"http://fixture").pathname;counts[path]=(counts[path]??0)+1;
    response.setHeader("Access-Control-Allow-Origin",request.headers.origin??"*");response.setHeader("Access-Control-Allow-Credentials","true");response.setHeader("Access-Control-Allow-Headers","X-Test, Content-Type");response.setHeader("Access-Control-Allow-Methods","GET, HEAD, OPTIONS, POST");response.setHeader("Access-Control-Expose-Headers","ETag, Content-Range");
    if(request.method==="OPTIONS"&&request.headers["access-control-request-method"]!==undefined){response.writeHead(204).end();return;}
    if(path==="/echo"){let body="";request.setEncoding("utf8");request.on("data",(part)=>{body+=part;});request.on("end",()=>response.writeHead(200,{"Content-Type":"application/json"}).end(JSON.stringify({method:request.method,header:request.headers["x-test"],body})));return;}
    if(path==="/binary"){response.writeHead(200,{"Content-Type":"image/png"}).end(Buffer.from([1,2,3]));return;}
    if(path==="/charset"){response.writeHead(200,{"Content-Type":"application/octet-stream"}).end(Buffer.from([0x68,0,0x69,0]));return;}
    if(path==="/xml"){response.writeHead(200,{"Content-Type":"application/xml"}).end("<root />");return;}
    if(path==="/headers"){response.writeHead(200,{ETag:'"fixture"',"Content-Range":"bytes 0-3/4"}).end("ignored");return;}
    if(path==="/empty"){response.writeHead(204).end();return;}
    if(path==="/notModified"){response.writeHead(304,{ETag:'"cached"'}).end();return;}
    if(path==="/missing"){response.writeHead(404,{"Content-Type":"text/plain",ETag:'"missing"'}).end("missing");return;}
    if(path==="/disconnect"){request.socket.destroy();return;}
    if(path==="/slow"){response.writeHead(200,{"Content-Type":"text/plain"});response.write("started");const timer=setTimeout(()=>response.end("complete"),1000);response.on("close",()=>clearTimeout(timer));return;}
    response.writeHead(404).end();
  });
  await new Promise((resolveListen,rejectListen)=>{server.once("error",rejectListen);server.listen(0,"127.0.0.1",resolveListen);});return {server,url:`http://127.0.0.1:${server.address().port}`,counts};
}

/**
 * Execute original Fetch response behaviors in an actual Worker against local HTTP, including real body cancellation.
 * @param {string} configPath Browser executable, deadline and fetchTransportOutputDirectory retained evidence root.
 * @returns {Promise<void>} Source/dependency identities and native HTTP evidence.
 * @throws {Error} Actual build, HTTP, Worker or assertion failures.
 */
export async function main(configPath){
  const config=await readProjectConfig(configPath),runId=new Date().toISOString().replaceAll(":","-").replaceAll(".","-"),output=resolve(projectRoot,config.tests.fetchTransportOutputDirectory,runId);await mkdir(output,{recursive:true});
  const built=await build({absWorkingDir:projectRoot,entryPoints:{"fetchTransport/worker":"tests/browser/fetchTransport/worker.ts"},outdir:".tmp/.build/browserTests",bundle:true,format:"esm",platform:"browser",target:"es2022",metafile:true}),sources=[];
  for(const path of ["src/resource/transport/FetchTransport.ts","src/shared/data/ResourceRequest.ts","src/shared/data/parseXml.ts","tests/browser/fetchTransport/worker.ts",".tmp/.build/browserTests/fetchTransport/worker.js","package-lock.json"])sources.push({path,sha256:createHash("sha256").update(await readFile(resolve(projectRoot,path))).digest("hex")});
  await writeFile(resolve(output,"testBuildMetadata.json"),`${JSON.stringify({sources,metafile:built.metafile},null,2)}\n`);
  const report={status:"running",scope:"Actual Worker Fetch transport and XML parsing; request client/streaming integration pending",errors:[]},host=await startServer("127.0.0.1",0),http=await _fixtureServer();let browser,watchdog;
  try{
    browser=await chromium.launch({executablePath:config.tests.browserExecutable,headless:true});
    /** Host timeout does not alter native request completion or cancellation semantics. */
    watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.tests.browserTimeoutMs);
    const page=await browser.newPage();page.on("pageerror",(error)=>report.errors.push(error.message));await page.goto(`${host.url}/tests/browser/fetchTransport/index.html`);
    report.actual=await page.evaluate((origin)=>new Promise((resolveRun,rejectRun)=>{
      const worker=new Worker("/testAssets/fetchTransport/worker.js",{type:"module",name:"Fetch transport acceptance"});
      /** Preserve the actual native result or the concrete rejected operation. */
      worker.onmessage=(event)=>{worker.terminate();if(event.data.type==="failure")rejectRun(new Error(event.data.message));else resolveRun(event.data.result);};
      /** Native module failure cannot yield an empty passing result. */
      worker.onerror=(event)=>{worker.terminate();rejectRun(new Error(event.message));};worker.postMessage({origin});
    }),http.url);
    const actual=report.actual;assert.deepEqual(actual.echo,{method:"POST",header:"value",body:"payload"});assert.deepEqual(actual.binary,[1,2,3]);assert.deepEqual(actual.blob,{status:200,type:"application/custom",bytes:[1,2,3],serverType:"image/png"});assert.equal(actual.charset,"hi");assert.equal(actual.xml,"root");assert.equal(actual.head.etag,'"fixture"');assert.equal(actual.options["content-range"],"bytes 0-3/4");assert.equal(actual.empty,undefined);assert.equal(actual.notModified.status,304);assert.equal(actual.notModified.body,undefined);assert.equal(actual.notModified.headers.etag,'"cached"');assert.deepEqual(actual.http,{statusCode:404,response:"missing",etag:'"missing"'});assert.deepEqual(actual.network,{name:"ResourceRequestError",statusCode:undefined,response:undefined,headers:undefined});assert.deepEqual(actual.abort,{name:"AbortError"});assert.ok(http.counts["/slow"]>=1);assert.deepEqual(report.errors,[]);report.status="passed";
  }catch(error){report.status="failed";report.failure=error.stack??String(error);throw error;}
  finally{if(watchdog!==undefined)clearTimeout(watchdog);report.httpRequests=http.counts;await writeFile(resolve(output,"results.json"),`${JSON.stringify(report,null,2)}\n`);if(browser!==undefined)await browser.close();await closeServer(http.server);await closeServer(host.server);process.stdout.write(`Fetch transport acceptance: ${resolve(output,"results.json")}\n`);}
}
try{await main(process.argv[2]??"tools/projectConfig.json");}catch(error){console.error(error);process.exitCode=1;}
