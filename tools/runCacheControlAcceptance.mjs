import assert from "node:assert/strict";
import {mkdir,readFile,writeFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import {resolve} from "node:path";
import {build} from "esbuild";
import {chromium} from "playwright-core";
import {closeServer,projectRoot,readProjectConfig,startServer} from "./projectTools.mjs";

/**
 * Verify cache control over a real direct port, actual built Resource Worker and native IndexedDB/BroadcastChannel.
 * @param {string} configPath Browser executable/deadline and cacheControlOutputDirectory evidence path.
 * @returns {Promise<void>} Nine control checks and source/output identity; no Blob lease or imagery acceptance claim.
 * @throws {Error} Actual build/native storage, original assertion or lifecycle failure.
 */
export async function main(configPath){
  const config=await readProjectConfig(configPath),runId=new Date().toISOString().replaceAll(":","-").replaceAll(".","-"),output=resolve(projectRoot,config.tests.cacheControlOutputDirectory,runId);await mkdir(output,{recursive:true});
  const report={status:"running",scope:"Direct resource cache control only; original Scene/provider and Blob lease consumers still pending",errors:[]};let browser,host,watchdog;
  try{
    const built=await build({absWorkingDir:projectRoot,entryPoints:{"cacheControl/worker":"tests/browser/cacheControl/worker.mjs","cacheControl/failingResourceWorker":"tests/browser/cacheControl/failingResourceWorker.ts","cacheControl/transactionFailureWorker":"tests/browser/cacheControl/transactionFailureWorker.ts"},outdir:".tmp/.build/browserTests",bundle:true,format:"esm",platform:"browser",target:"es2022",metafile:true}),sources=[];
    for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),"dist/workers/resourceWorker.js","artifacts/framework/buildMetadata.json","package-lock.json","tests/browser/cacheControl/index.html"])sources.push({path,sha256:createHash("sha256").update(await readFile(resolve(projectRoot,path))).digest("hex")});await writeFile(resolve(output,"testBuildMetadata.json"),JSON.stringify({sources,metafile:built.metafile},null,2)+"\n");
    host=await startServer("127.0.0.1",0);browser=await chromium.launch({executablePath:config.tests.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.tests.browserTimeoutMs);const page=await browser.newPage();page.on("pageerror",error=>report.errors.push(error.message));await page.goto(`${host.url}/tests/browser/cacheControl/index.html`);
    report.actual=await page.evaluate(()=>new Promise((done,fail)=>{const worker=new Worker("/testAssets/cacheControl/worker.js",{type:"module",name:"Cache-control actual Scene consumer"});worker.onerror=event=>{worker.terminate();fail(new Error(event.message));};worker.onmessage=event=>{worker.terminate();if(event.data.type==="failure")fail(new Error(event.data.message));else done(event.data.result);};worker.postMessage({});}));
    assert.equal(report.actual.status,"passed");assert.equal(report.actual.specs.length,9);assert.ok(report.actual.specs.every(spec=>spec.status==="passed"));assert.deepEqual(report.actual.suiteFailures,[]);assert.deepEqual(report.actual.failures,[]);assert.deepEqual(report.errors,[]);report.status="passed";
  }catch(error){report.status="failed";report.failure=error.stack??String(error);throw error;}
  finally{if(watchdog!==undefined)clearTimeout(watchdog);await writeFile(resolve(output,"results.json"),JSON.stringify(report,null,2)+"\n");if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);process.stdout.write(`Direct cache control acceptance: ${resolve(output,"results.json")}\n`);}
}
try{await main(process.argv[2]??"tools/projectConfig.json");}catch(error){console.error(error);process.exitCode=1;}
