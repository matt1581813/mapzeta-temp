import assert from "node:assert/strict";
import {mkdir,readFile,writeFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import {resolve} from "node:path";
import {build} from "esbuild";
import {chromium} from "playwright-core";
import {closeServer,projectRoot,readProjectConfig,startServer} from "./projectTools.mjs";

/**
 * Validate production prepared draw bindings on the actual native GPU and existing submit/retirement path.
 * @param {string} configPath Browser executable, deadline and drawBindingOutputDirectory evidence root.
 * @returns {Promise<void>} Retained identities and numeric/native reuse/lifetime results.
 * @throws {Error} Actual build, browser, validation, readback or assertion failure.
 */
export async function main(configPath){
  const config=await readProjectConfig(configPath),runId=new Date().toISOString().replaceAll(":","-").replaceAll(".","-"),output=resolve(projectRoot,config.tests.drawBindingOutputDirectory,runId);await mkdir(output,{recursive:true});
  const built=await build({absWorkingDir:projectRoot,entryPoints:{"drawBindings/worker":"tests/browser/drawBindings/worker.ts"},outdir:".tmp/.build/browserTests",bundle:true,format:"esm",platform:"browser",target:"es2022",metafile:true}),sources=[];
  for(const path of ["src/render/gpu/shaders/DrawBindingCompiler.ts","src/render/gpu/UniformPageSet.ts","src/render/gpu/shaders/BindGroupCache.ts","src/render/gpu/uniforms/UniformPacker.ts","tests/browser/drawBindings/worker.ts",".tmp/.build/browserTests/drawBindings/worker.js","package-lock.json"])sources.push({path,sha256:createHash("sha256").update(await readFile(resolve(projectRoot,path))).digest("hex")});
  await writeFile(resolve(output,"testBuildMetadata.json"),`${JSON.stringify({sources,metafile:built.metafile},null,2)}\n`);
  const report={status:"running",scope:"Real prepared draw uniform/storage addresses, no native binding creation in frames, active-frame retirement; full scene pending",errors:[]},host=await startServer("127.0.0.1",0);let browser,watchdog;
  try{
    browser=await chromium.launch({executablePath:config.tests.browserExecutable,headless:true});
    /** Bounded host deadline without polling native state or altering submissions. */
    watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.tests.browserTimeoutMs);
    const page=await browser.newPage();
    /** Preserve unexpected page faults. */
    page.on("pageerror",(error)=>report.errors.push(error.message));
    /** Expected scoped errors cannot hide unhandled browser/native errors. */
    page.on("console",(message)=>{if(message.type()==="error")report.errors.push(message.text());});
    await page.goto(`${host.url}/tests/browser/drawBindings/index.html`);
    report.actual=await page.evaluate(()=>new Promise((resolveRun,rejectRun)=>{
      const worker=new Worker("/testAssets/drawBindings/worker.js",{type:"module",name:"Draw binding acceptance"});
      /** Finish only when the real product/native consumer returns. */
      worker.onmessage=(event)=>{worker.terminate();if(event.data.type==="failure")rejectRun(new Error(event.data.message));else resolveRun(event.data.result);};
      /** Module failures are failed tests. */
      worker.onerror=(event)=>{worker.terminate();rejectRun(new Error(event.message));};worker.postMessage({type:"run"});
    }));
    const actual=report.actual,adapter=actual.adapter,identity=`${adapter.vendor} ${adapter.architecture} ${adapter.device} ${adapter.description}`;
    assert.ok(identity.trim().length>0);assert.equal(/swiftshader|software|warp/i.test(identity),false);assert.deepEqual(actual.uniformOffsets,[0,actual.uniformAlignment]);
    assert.equal(actual.reusedUniformGroup,true);assert.equal(actual.reusedStorageGroup,true);assert.equal(actual.stableCommandStorage,true);assert.equal(actual.preparedCreates,3);assert.equal(actual.frameCreates,0);
    assert.deepEqual(actual.results,[[3.5,7,4.5,1,4.5,9,5.5,1],[5.5,11,6.5,1,6.5,13,7.5,1]]);assert.equal(actual.submissions,2);assert.deepEqual(actual.remaining,{buffers:0,resources:0,bindings:0});assert.deepEqual(actual.errors,[]);assert.deepEqual(report.errors,[]);report.status="passed";
  }catch(error){report.status="failed";report.failure=error.stack??String(error);throw error;}
  finally{if(watchdog!==undefined)clearTimeout(watchdog);await writeFile(resolve(output,"results.json"),`${JSON.stringify(report,null,2)}\n`);if(browser!==undefined)await browser.close();await closeServer(host.server);process.stdout.write(`Draw binding acceptance: ${resolve(output,"results.json")}\n`);}
}
try{await main(process.argv[2]??"tools/projectConfig.json");}catch(error){console.error(error);process.exitCode=1;}
