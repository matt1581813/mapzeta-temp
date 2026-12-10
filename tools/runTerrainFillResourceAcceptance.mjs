import assert from "node:assert/strict";
import {mkdir,readFile,writeFile,copyFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import {resolve} from "node:path";
import {build} from "esbuild";
import {chromium} from "playwright-core";
import {closeServer,projectRoot,readProjectConfig,startServer} from "./projectTools.mjs";

/**
 * Verify actual formal Resource Worker fill computation/transfer, Scene budget/cancellation and native GPU upload.
 * @param {string} configPath Browser path, functional deadline and retained fill-resource evidence directory.
 * @returns {Promise<void>} Passed real-owner gate; ordinary Scene fill draw and whole-engine performance are separate.
 * @throws {Error} Native/fixture assertion failures, retained together with the exact source identity.
 */
export async function main(configPath){
  const config=await readProjectConfig(configPath),id=new Date().toISOString().replaceAll(":","-").replaceAll(".","-"),output=resolve(projectRoot,config.tests.terrainFillResourceOutputDirectory,id);await mkdir(output,{recursive:true});const report={status:"running",errors:[]};let browser,host,watchdog;
  try{
    const built=await build({absWorkingDir:projectRoot,entryPoints:{"terrainFill/resourceWorker":"tests/browser/terrainFill/resourceWorker.ts"},outdir:".tmp/.build/browserTests",bundle:true,format:"esm",platform:"browser",target:"es2022",metafile:true,loader:{".wgsl":"text"}});
    await copyFile(resolve(projectRoot,"tests/fixtures/terrainFill/nativeMeshes.json"),resolve(projectRoot,".tmp/.build/browserTests/terrainFill/nativeMeshes.json"));
    const sources=[];for(const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),"tests/browser/terrainFill/resourceProbe.js","tests/browser/terrainFill/resource.html","tests/fixtures/terrainFill/nativeMeshes.json","dist/workers/resourceWorker.js","artifacts/framework/buildMetadata.json","tools/runTerrainFillResourceAcceptance.mjs"])sources.push({path,sha256:createHash("sha256").update(await readFile(resolve(projectRoot,path))).digest("hex")});
    await writeFile(resolve(output,"testBuildMetadata.json"),JSON.stringify({sources,metafile:built.metafile},null,2)+'\n');await copyFile(resolve(projectRoot,config.build.metadataPath),resolve(output,"buildMetadata.json"));
    host=await startServer("127.0.0.1",0);browser=await chromium.launch({executablePath:config.tests.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.tests.browserTimeoutMs);
    const page=await browser.newPage();page.on("pageerror",error=>report.errors.push(error.message));await page.goto(host.url+"/tests/browser/terrainFill/resource.html");
    report.actual=await page.evaluate(()=>new Promise((done,fail)=>{const worker=new Worker("/testAssets/terrainFill/resourceWorker.js",{type:"module"});worker.onerror=event=>{worker.terminate();fail(new Error(event.message));};worker.onmessage=event=>{worker.terminate();done(event.data);};const canvas=document.querySelector("canvas").transferControlToOffscreen();worker.postMessage({canvas},[canvas]);}));
    assert.equal(report.actual.status,"passed",report.actual.failure);assert.deepEqual(report.errors,[]);const end=report.actual.evidence.end;
    for(const field of ["pending","remoteInFlight","localInFlight","ownedRequests","admissionOutstanding"])assert.equal(end.resources[field],0);assert.equal(end.buffers,0);assert.equal(end.textures,0);assert.equal(end.frames,end.submissions);report.status="passed";
  }catch(error){report.status="failed";report.failure=error.stack??String(error);throw error;}
  finally{if(watchdog!==undefined)clearTimeout(watchdog);await writeFile(resolve(output,"results.json"),JSON.stringify(report,null,2)+'\n');if(browser!==undefined)await browser.close();if(host!==undefined)await closeServer(host.server);process.stdout.write(`Terrain fill resource acceptance: ${resolve(output,"results.json")}\n`);}
}
try{await main(process.argv[2]??"tools/projectConfig.json");}catch(error){console.error(error);process.exitCode=1;}
