import assert from "node:assert/strict";
import {mkdir,readFile,writeFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import {resolve} from "node:path";
import {build} from "esbuild";
import {chromium} from "playwright-core";
import {closeServer,projectRoot,readProjectConfig,startServer} from "./projectTools.mjs";
/**
 * Run real GPU/dual-Worker cancellation, late delivery and recreation with the smallest admitted resource budgets.
 * @param {string} configPath Existing browser/deadline/evidence configuration.
 * @returns {Promise<void>} Verified actual-owner lifecycle, separate from ordinary Viewer pixels and performance.
 * @throws {Error} Original native/functional failure, retaining the controlled message-boundary evidence.
 */
export async function main(configPath){
  const config=await readProjectConfig(configPath),id=new Date().toISOString().replaceAll(":","-").replaceAll(".","-"),output=resolve(projectRoot,config.tests.quadtreeOutputDirectory,`lifecycle-${id}`);await mkdir(output,{recursive:true});const report={status:"running",errors:[]};let browser,host,watchdog;
  try{
    const built=await build({absWorkingDir:projectRoot,entryPoints:{"quadtree/lifecycleWorker":"tests/browser/quadtree/lifecycleWorker.ts"},outdir:".tmp/.build/browserTests",bundle:true,format:"esm",platform:"browser",target:"es2022",metafile:true,loader:{".wgsl":"text"}}),sources=[];for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),"dist/workers/resourceWorker.js","artifacts/framework/buildMetadata.json","tools/runQuadtreeLifecycleAcceptance.mjs"])sources.push({path,sha256:createHash("sha256").update(await readFile(resolve(projectRoot,path))).digest("hex")});await writeFile(resolve(output,"testBuildMetadata.json"),JSON.stringify({sources,metafile:built.metafile},null,2)+'\n');
    host=await startServer("127.0.0.1",0,config.build.outputDirectory);browser=await chromium.launch({executablePath:config.tests.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.tests.browserTimeoutMs);const page=await browser.newPage();page.on("pageerror",error=>report.errors.push(error.message));await page.goto(host.url+"/tests/browser/quadtree/lifecycle.html");
    report.actual=await page.evaluate(()=>new Promise((done,fail)=>{const worker=new Worker("/testAssets/quadtree/lifecycleWorker.js",{type:"module"});worker.onerror=event=>{worker.terminate();fail(new Error(event.message));};worker.onmessage=event=>{worker.terminate();done(event.data);};const canvas=document.querySelector("canvas").transferControlToOffscreen();worker.postMessage({canvas},[canvas]);}));
    assert.equal(report.actual.status,"passed",report.actual.failure);assert.deepEqual(report.errors,[]);const end=report.actual.evidence.end;for(const key of ["pending","remoteInFlight","localInFlight","ownedRequests","admissionOutstanding"])assert.equal(end.resources[key],0);assert.equal(end.frames,end.submissions);report.status="passed";
  }catch(error){report.status="failed";report.failure=error.stack??String(error);throw error;}
  finally{if(watchdog!==undefined)clearTimeout(watchdog);await writeFile(resolve(output,"results.json"),JSON.stringify(report,null,2)+'\n');if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);process.stdout.write(`Quadtree lifecycle acceptance: ${resolve(output,"results.json")}\n`);}
}
try{await main(process.argv[2]??"tools/projectConfig.json");}catch(error){console.error(error);process.exitCode=1;}
