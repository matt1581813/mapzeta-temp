import assert from "node:assert/strict";
import {createServer} from "node:http";
import {readFile,writeFile,mkdir} from "node:fs/promises";
import {createHash} from "node:crypto";
import {resolve} from "node:path";
import {build} from "esbuild";
import {chromium} from "playwright-core";
import {closeServer,projectRoot,readProjectConfig,startServer} from "./projectTools.mjs";

/** Verify the cache-byte/native-decoder ownership adapter on its actual Resource Worker and original IDB store.
 * @param {string} configPath Standard browser/build/functional deadline configuration.
 * @returns {Promise<void>} Real pixels, HTTP hit counts, current fencing, late close and both source identities.
 * @throws {Error} Any native/ownership/fence/persistence assertion, preserving all failure results.
 */
export async function main(configPath){
  const config=await readProjectConfig(configPath),id=new Date().toISOString().replaceAll(":","-").replaceAll(".","-"),output=resolve(projectRoot,"artifacts/migration/imageryPersistentCache/sourceBrowser",id);await mkdir(output,{recursive:true});const report={status:"running",scope:"Source cache bytes-to-bitmap consumption; ordinary Viewer/GPU consumer integration pending",errors:[]};let browser,host,http,watchdog;const counts={};
  try{
    const built=await build({absWorkingDir:projectRoot,entryPoints:{"imageryPersistentCache/sourceWorker":"tests/browser/imageryPersistentCache/sourceWorker.ts"},outdir:".tmp/.build/browserTests",bundle:true,format:"esm",platform:"browser",target:"es2022",metafile:true,loader:{".wgsl":"text"}}),sources=[];for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),"tests/browser/imageryPersistentCache/source.html","tools/runSourceImageCacheAcceptance.mjs","package-lock.json"])sources.push({path,sha256:createHash("sha256").update(await readFile(path)).digest("hex")});await writeFile(resolve(output,"testBuildMetadata.json"),JSON.stringify({sources,metafile:built.metafile},null,2)+"\n");await writeFile(resolve(output,"buildMetadata.json"),await readFile(config.build.metadataPath));
    host=await startServer("127.0.0.1",0);const png=await readFile("tests/browser/imageryLayers/fixtures/red.png");http=createServer(/** Actual persistent-hit fixture is fresh; request.cache=no-store independently prevents browser HTTP-cache hits. */(request,response)=>{counts[request.url]=(counts[request.url]??0)+1;response.setHeader("Access-Control-Allow-Origin","*");response.writeHead(200,{"Content-Type":"image/png","Cache-Control":"public, max-age=3600"}).end(request.url==="/retry.png"&&counts[request.url]===1?Buffer.from("corrupt image"):png);});await new Promise(done=>http.listen(0,"127.0.0.1",done));browser=await chromium.launch({executablePath:config.tests.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.tests.browserTimeoutMs*2);const page=await browser.newPage();page.on("pageerror",error=>report.errors.push(error.message));await page.goto(host.url+"/tests/browser/imageryPersistentCache/source.html");report.actual=await page.evaluate(({origin,partition})=>new Promise((done,fail)=>{const worker=new Worker("/testAssets/imageryPersistentCache/sourceWorker.js",{type:"module"});worker.onerror=event=>{worker.terminate();fail(new Error(event.message));};worker.onmessage=event=>{worker.terminate();done(event.data);};worker.postMessage({origin,partition});}),{origin:"http://127.0.0.1:"+http.address().port,partition:id});assert.equal(report.actual.status,"passed",report.actual.failure);for(const key of ["coldPixel","hitPixel","retryPixel"])assert.deepEqual(report.actual.evidence[key],[255,0,0,255]);assert.equal(counts["/red.png"],1,"Two later consumers must use actual persistent bytes.");assert.equal(counts["/retry.png"],2);assert.equal(counts["/cancel.png"],1);assert.deepEqual(report.errors,[]);report.status="passed";
  }catch(error){report.status="failed";report.failure=error.stack??String(error);throw error;}
  finally{if(watchdog!==undefined)clearTimeout(watchdog);report.http=counts;await writeFile(resolve(output,"results.json"),JSON.stringify(report,null,2)+"\n");if(browser!==undefined)await browser.close();if(http!==undefined)await closeServer(http);if(host!==undefined)await closeServer(host.server);console.log("Source image cache acceptance: "+resolve(output,"results.json"));}
}
try{await main(process.argv[2]??"tools/projectConfig.json");}catch(error){console.error(error);process.exitCode=1;}
