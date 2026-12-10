import assert from "node:assert/strict";
import {mkdir,readFile,writeFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import {resolve} from "node:path";
import {build} from "esbuild";
import {chromium} from "playwright-core";
import {closeServer,projectRoot,readProjectConfig,startServer} from "./projectTools.mjs";
/**
 * Verify original array-pool behaviors and actual mipmap/array integration on a real hardware adapter.
 * @param {string} configPath Browser executable/deadline plus ordinary project identity.
 * @returns {Promise<void>} Nine original hardware results,one pressure/old-frame and two compatible-storage supplements,retained failures and exact source/output identities.
 * Modification: Codex,2026-10-31 — keep original10bodies and thresholds,add real raw/sRGB shared-page/mip and native byte-budget assertions.
 * @throws {Error} Failed native assertions, software GPU, timeout or build/browser failure after saving evidence.
 */
export async function main(configPath){
  const config=await readProjectConfig(configPath),runId=new Date().toISOString().replaceAll(":","-").replaceAll(".","-"),output=resolve(projectRoot,"artifacts/migration/imageryArrayPool/browser",runId);await mkdir(output,{recursive:true});
  const built=await build({absWorkingDir:projectRoot,entryPoints:{"imageryArrayPool/worker":"tests/browser/imageryArrayPool/worker.mjs"},outdir:".tmp/.build/browserTests",bundle:true,format:"esm",platform:"browser",target:"es2022",metafile:true,loader:{".wgsl":"text"}}),sources=[];
  for(const path of [...Object.keys(built.metafile.inputs),".tmp/.build/browserTests/imageryArrayPool/worker.js","tools/runImageryArrayPoolAcceptance.mjs","package-lock.json","tests/browser/imageryArrayPool/index.html"])sources.push({path,sha256:createHash("sha256").update(await readFile(resolve(projectRoot,path))).digest("hex")});await writeFile(resolve(output,"testBuildMetadata.json"),JSON.stringify({sources,metafile:built.metafile},null,2)+'\n');
  const report={status:"running",scope:"Actual bounded array pool resource preparation; ordinary imagery consumer integration pending",errors:[]},host=await startServer("127.0.0.1",0);let browser,watchdog;
  try{
    browser=await chromium.launch({executablePath:config.tests.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.tests.browserTimeoutMs*2);const page=await browser.newPage();page.on("pageerror",error=>report.errors.push(error.message));await page.goto(host.url+"/tests/browser/imageryArrayPool/index.html");
    report.actual=await page.evaluate(()=>new Promise((done,fail)=>{const worker=new Worker("/testAssets/imageryArrayPool/worker.js",{type:"module",name:"Actual imagery array pool acceptance"});worker.onerror=event=>{worker.terminate();fail(new Error(event.message));};worker.onmessage=event=>{worker.terminate();if(event.data.type==="failure")fail(new Error(event.data.message));else done(event.data.result);};worker.postMessage({type:"run"});}));
    assert.equal(report.actual.status,"passed");assert.equal(report.actual.specs.length,12);assert.ok(report.actual.specs.every(spec=>spec.status==="passed"));assert.deepEqual(report.actual.suiteFailures,[]);assert.deepEqual(report.actual.failures,[]);assert.deepEqual(report.errors,[]);assert.equal(report.actual.adapters.length,12);for(const adapter of report.actual.adapters)assert.equal(/swiftshader|software|warp/i.test(`${adapter.vendor} ${adapter.architecture} ${adapter.device} ${adapter.description}`),false);report.status="passed";
  }catch(error){report.status="failed";report.failure=error.stack??String(error);throw error;}finally{if(watchdog!==undefined)clearTimeout(watchdog);await writeFile(resolve(output,"results.json"),JSON.stringify(report,null,2)+'\n');if(browser!==undefined)await browser.close();await closeServer(host.server);process.stdout.write(`Imagery array pool acceptance: ${resolve(output,"results.json")}\n`);}
}
try{await main(process.argv[2]??"tools/projectConfig.json");}catch(error){console.error(error);process.exitCode=1;}
