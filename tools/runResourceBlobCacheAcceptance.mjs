import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdir,readFile,writeFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import {resolve} from "node:path";
import {build} from "esbuild";
import {chromium} from "playwright-core";
import {closeServer,projectRoot,readProjectConfig,startServer} from "./projectTools.mjs";
/** @returns Actual native HTTP fixtures and counters; conditional status depends on the request's real ETag header. */
async function _fixtureServer(){const counts={},server=createServer((request,response)=>{const path=new URL(request.url,"http://fixture").pathname;counts[path]=(counts[path]??0)+1;response.setHeader("Access-Control-Allow-Origin","*");response.setHeader("Access-Control-Allow-Headers","x-identity,if-none-match");response.setHeader("Access-Control-Expose-Headers","ETag,Cache-Control");if(request.method==="OPTIONS"){response.writeHead(204).end();return;}if(path==="/model-catalog"){response.writeHead(200,{"Cache-Control":"max-age=3600"}).end(counts[path]===1?"abc":"abcd");return;}if(path==="/fresh"){response.writeHead(200,{"Content-Type":"image/png","Cache-Control":"max-age=3600"}).end("fresh");return;}if(path==="/conditional"){if(request.headers["if-none-match"]==='"fixture"')response.writeHead(304,{ETag:'"fixture"',"Cache-Control":"no-cache"}).end();else response.writeHead(200,{ETag:'"fixture"',"Cache-Control":"no-cache","Content-Type":"image/png"}).end("conditional");return;}if(path==="/noStore"){response.writeHead(200,{"Cache-Control":"no-store","Content-Type":"image/png"}).end("private");return;}if(path==="/identity"){response.writeHead(200,{"Cache-Control":"max-age=3600","Content-Type":"image/png"}).end(request.headers["x-identity"]??"none");return;}response.writeHead(404).end("missing");});await new Promise((done,fail)=>{server.once("error",fail);server.listen(0,"127.0.0.1",done);});return {server,counts,url:`http://127.0.0.1:${server.address().port}`};}
/**
 * Verify actual resource-side HTTP cache policy, ticket-scoped in-flight sharing, leases and native persistence.
 * @param {string} configPath Native browser, bounded deadline and resourceBlobCacheOutputDirectory.
 * @returns {Promise<void>} Eighteen original cases plus four native HTTP and two actual admission cases, with source/output identities.
 * @throws {Error} Actual build/Worker/HTTP/storage or original assertion failure.
 */
export async function main(configPath){
  const config=await readProjectConfig(configPath),runId=new Date().toISOString().replaceAll(":","-").replaceAll(".","-"),output=resolve(projectRoot,config.tests.resourceBlobCacheOutputDirectory,runId);await mkdir(output,{recursive:true});
  const built=await build({absWorkingDir:projectRoot,entryPoints:{"resourceBlobCache/worker":"tests/browser/resourceBlobCache/worker.mjs"},outdir:".tmp/.build/browserTests",bundle:true,format:"esm",platform:"browser",target:"es2022",metafile:true}),sources=[];
  for(const path of [...Object.keys(built.metafile.inputs),".tmp/.build/browserTests/resourceBlobCache/worker.js","package-lock.json","tests/browser/resourceBlobCache/index.html"])sources.push({path});await writeFile(resolve(output,"testBuildMetadata.json"),JSON.stringify({sources,metafile:built.metafile},null,2)+"\n");
  const report={status:"running",scope:"Standalone actual HTTP Blob cache/storage; direct cache control/lease protocol and Scene binding pending",errors:[]},host=await startServer("127.0.0.1",0),http=await _fixtureServer();let browser,watchdog;
  try{
    browser=await chromium.launch({executablePath:config.tests.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.tests.browserTimeoutMs);const page=await browser.newPage();page.on("pageerror",error=>report.errors.push(error.message));await page.goto(`${host.url}/tests/browser/resourceBlobCache/index.html`);
    report.actual=await page.evaluate(origin=>new Promise((done,fail)=>{const worker=new Worker("/testAssets/resourceBlobCache/worker.js",{type:"module",name:"Actual resource HTTP cache consumer"});worker.onerror=event=>{worker.terminate();fail(new Error(event.message));};worker.onmessage=event=>{worker.terminate();if(event.data.type==="failure")fail(new Error(event.data.message));else done(event.data.result);};worker.postMessage({origin});}),http.url);
    assert.equal(report.actual.status,"passed");assert.equal(report.actual.specs.length,25);assert.ok(report.actual.specs.every(spec=>spec.status==="passed"));assert.deepEqual(report.actual.suiteFailures,[]);assert.deepEqual(report.actual.failures,[]);assert.deepEqual(report.errors,[]);assert.ok(http.counts["/conditional"]>=2);assert.ok(http.counts["/identity"]>=2);report.status="passed";
  }catch(error){report.status="failed";report.failure=error.stack??String(error);throw error;}
  finally{if(watchdog!==undefined)clearTimeout(watchdog);report.httpRequests=http.counts;await writeFile(resolve(output,"results.json"),JSON.stringify(report,null,2)+"\n");if(browser!==undefined)await browser.close();await closeServer(http.server);await closeServer(host.server);process.stdout.write(`Resource Blob cache acceptance: ${resolve(output,"results.json")}\n`);}
}
try{await main(process.argv[2]??"tools/projectConfig.json");}catch(error){console.error(error);process.exitCode=1;}
