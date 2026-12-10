import assert from "node:assert/strict";
import {mkdir,readFile,writeFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import {resolve} from "node:path";
import {build} from "esbuild";
import {chromium} from "playwright-core";
import {closeServer,projectRoot,readProjectConfig,startServer} from "./projectTools.mjs";
/**
 * Verify the actual frame/publication loading window on native Worker rAF and real WebGPU submissions.
 * @param {string} configPath Native browser, deadline and retained loadBudgetOutputDirectory.
 * @returns {Promise<void>} Build-bound cadence/window/pause/resume and native frame evidence.
 * @throws {Error} Actual build/Worker/GPU or preserved behavioral assertion failure.
 */
export async function main(configPath){
  const config=await readProjectConfig(configPath),runId=new Date().toISOString().replaceAll(":","-").replaceAll(".","-"),output=resolve(projectRoot,config.tests.loadBudgetOutputDirectory,runId);await mkdir(output,{recursive:true});
  const built=await build({absWorkingDir:projectRoot,entryPoints:{"loadBudget/worker":"tests/browser/loadBudget/worker.ts"},outdir:".tmp/.build/browserTests",bundle:true,format:"esm",platform:"browser",target:"es2022",metafile:true}),sources=[];
  for(const path of ["src/render/pipeline/FrameLoadBudget.ts","src/render/pipeline/FramePipeline.ts","src/render/runtime/FrameScheduler.ts","tests/browser/loadBudget/worker.ts","tests/browser/loadBudget/index.html",".tmp/.build/browserTests/loadBudget/worker.js","artifacts/framework/buildMetadata.json","package-lock.json"])sources.push({path,sha256:createHash("sha256").update(await readFile(resolve(projectRoot,path))).digest("hex")});
  await writeFile(resolve(output,"testBuildMetadata.json"),JSON.stringify({sources,metafile:built.metafile},null,2)+"\n");
  const report={status:"running",scope:"Ordinary frame loading budget integration; no content-loading or full-scene performance acceptance",errors:[]},host=await startServer("127.0.0.1",0);let browser,watchdog;
  try{
    browser=await chromium.launch({executablePath:config.tests.browserExecutable,headless:true});watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.tests.browserTimeoutMs);const page=await browser.newPage();page.on("pageerror",error=>report.errors.push(error.message));await page.goto(`${host.url}/tests/browser/loadBudget/index.html`);
    report.actual=await page.evaluate(()=>new Promise((done,fail)=>{const worker=new Worker("/testAssets/loadBudget/worker.js",{type:"module"}),canvas=document.querySelector("canvas").transferControlToOffscreen();worker.onerror=event=>{worker.terminate();fail(new Error(event.message));};worker.onmessage=event=>{worker.terminate();if(event.data.type==="failure")fail(new Error(event.data.message));else done(event.data.result);};worker.postMessage({canvas},[canvas]);}));
    const a=report.actual,identity=`${a.adapter.vendor} ${a.adapter.architecture} ${a.adapter.description}`;assert.ok(identity.trim());assert.equal(/swiftshader|software|warp/i.test(identity),false);assert.ok(Number.isFinite(a.initialDeadline));
    assert.deepEqual(a.commits.map(commit=>commit.key),["one","two","three"]);for(const commit of a.commits){assert.ok(commit.serial>=1);assert.ok(commit.deadline!==undefined);assert.ok(commit.time<=commit.deadline);}
    assert.equal(a.active.budget.targetFrameRate,60);assert.equal(a.active.budget.loadTimeRatio,0.5);assert.ok(a.active.budget.fastestAnimationFrameIntervalMs>0);assert.ok(a.active.rawCallbacks>=a.active.frames);assert.deepEqual(a.paused,{deadlineCleared:true,pending:false,committed:true,unchangedSerial:true});assert.ok(Number.isFinite(a.resumeDeadline));
    // Record delivery delay rather than using a stall threshold as a false clock-origin assertion.
    for(const sample of a.clock.samples){assert.ok(Number.isFinite(sample.timestamp));assert.ok(Number.isFinite(sample.now));}assert.equal(a.diagnostics.frameActive,false);assert.equal(a.diagnostics.framePending,false);assert.equal(a.diagnostics.pending,0);assert.equal(a.diagnostics.failed,0);assert.equal(a.frames,a.submissions);assert.ok(a.frames>=12);assert.deepEqual(a.errors,[]);assert.deepEqual(report.errors,[]);report.status="passed";
  }catch(error){report.status="failed";report.failure=error.stack??String(error);throw error;}
  finally{if(watchdog!==undefined)clearTimeout(watchdog);await writeFile(resolve(output,"results.json"),JSON.stringify(report,null,2)+"\n");if(browser!==undefined)await browser.close();await closeServer(host.server);process.stdout.write(`Loading budget acceptance: ${resolve(output,"results.json")}\n`);}
}
try{await main(process.argv[2]??"tools/projectConfig.json");}catch(error){console.error(error);process.exitCode=1;}
