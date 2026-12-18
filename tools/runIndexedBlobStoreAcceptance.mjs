import assert from "node:assert/strict";
import {mkdir,readFile,writeFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import {resolve} from "node:path";
import {build} from "esbuild";
import {chromium} from "playwright-core";
import {closeServer,projectRoot,readProjectConfig,startServer} from "./projectTools.mjs";

/**
 * Run unchanged original cache transaction/reliability assertions against the actual TS store in a native Worker and native IndexedDB.
 * @param {string} configPath Browser executable, dedicated bounded store timeout and retained output directory.
 * @returns {Promise<void>} Original transaction, schema, usage and cancellation cases, 32 MiB workload, timing and exact source/framework identities.
 * @throws {Error} Build/browser/native storage errors or failed/pending/skipped original assertions.
 */
export async function main(configPath){
  const config=await readProjectConfig(configPath),runId=new Date().toISOString().replaceAll(":","-").replaceAll(".","-"),output=resolve(projectRoot,config.tests.indexedBlobStoreOutputDirectory,runId);await mkdir(output,{recursive:true});
  const built=await build({absWorkingDir:projectRoot,entryPoints:{"indexedBlobStore/worker":"tests/browser/indexedBlobStore/worker.mjs"},outdir:".tmp/.build/browserTests",bundle:true,format:"esm",platform:"browser",target:"es2022",metafile:true}),sources=[];
  for(const path of Object.keys(built.metafile.inputs))sources.push({path,sha256:createHash("sha256").update(await readFile(resolve(projectRoot,path))).digest("hex")});for(const path of ["package-lock.json","tests/browser/indexedBlobStore/index.html"])sources.push({path,sha256:createHash("sha256").update(await readFile(resolve(projectRoot,path))).digest("hex")});
  await writeFile(resolve(output,"testBuildMetadata.json"),JSON.stringify({sources,metafile:built.metafile},null,2)+"\n");
  const report={status:"running",scope:"Standalone actual resource-side IndexedDB store; full cache/network/Scene protocol not claimed",errors:[],console:[],progress:[]},host=await startServer("127.0.0.1",0);let browser,watchdog;
  try{
    browser=await chromium.launch({executablePath:config.tests.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.tests.indexedBlobStoreTimeoutMs);const page=await browser.newPage();page.on("pageerror",error=>report.errors.push(error.message));page.on("console",message=>report.console.push({type:message.type(),text:message.text()}));
    /** Native Worker progress is observed once per completed spec, never by polling a measured renderer. */
    await page.exposeFunction("recordStoreProgress",async value=>{report.progress.push(value);await writeFile(resolve(output,"progress.json"),JSON.stringify({completed:report.progress.length,last:value},null,2)+"\n");});
    await page.goto(`${host.url}/tests/browser/indexedBlobStore/index.html`);
    report.actual=await page.evaluate(()=>new Promise((done,fail)=>{const worker=new Worker("/testAssets/indexedBlobStore/worker.js",{type:"module",name:"Actual IndexedDB resource consumer"});worker.onerror=event=>{worker.terminate();fail(new Error(event.message));};worker.onmessage=event=>{if(event.data.type==="progress"){void window.recordStoreProgress(event.data);return;}worker.terminate();if(event.data.type==="failure")fail(new Error(event.data.message));else done(event.data.result);};}));
    assert.equal(report.actual.status,"passed");assert.equal(report.actual.specs.length,37);assert.ok(report.actual.specs.every(spec=>spec.status==="passed"));assert.deepEqual(report.actual.suiteFailures,[]);assert.deepEqual(report.actual.failures,[]);assert.deepEqual(report.errors,[]);assert.ok(report.console.some(message=>message.text.startsWith("CacheCapacity ")));report.status="passed";
  }catch(error){report.status="failed";report.failure=error.stack??String(error);throw error;}
  finally{if(watchdog!==undefined)clearTimeout(watchdog);await writeFile(resolve(output,"results.json"),JSON.stringify(report,null,2)+"\n");if(browser!==undefined)await browser.close();await closeServer(host.server);process.stdout.write(`Indexed Blob store acceptance: ${resolve(output,"results.json")}\n`);}
}
try{await main(process.argv[2]??"tools/projectConfig.json");}catch(error){console.error(error);process.exitCode=1;}
