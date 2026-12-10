import assert from "node:assert/strict";
import {mkdir,readFile,writeFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import {resolve} from "node:path";
import {build} from "esbuild";
import {chromium} from "playwright-core";
import {closeServer,projectRoot,readProjectConfig,startServer} from "./projectTools.mjs";

/**
 * Verify publication gating with native Worker rAF, accepted GPU frames and actual ImageBitmap ownership.
 * @param {string} configPath Browser executable, deadline and publicationQueueOutputDirectory evidence root.
 * @returns {Promise<void>} Preserved source/bundle identity and native results; not full streaming/performance acceptance.
 * @throws {Error} Build, browser, GPU or publication correctness failure.
 */
export async function main(configPath){
  const config=await readProjectConfig(configPath),runId=new Date().toISOString().replaceAll(":","-").replaceAll(".","-"),output=resolve(projectRoot,config.tests.publicationQueueOutputDirectory,runId);await mkdir(output,{recursive:true});
  const built=await build({absWorkingDir:projectRoot,entryPoints:{"publicationQueue/worker":"tests/browser/publicationQueue/worker.ts"},outdir:".tmp/.build/browserTests",bundle:true,format:"esm",platform:"browser",target:"es2022",metafile:true}),sources=[];
  for(const path of ["src/render/resources/PublicationQueue.ts","tests/browser/publicationQueue/worker.ts",".tmp/.build/browserTests/publicationQueue/worker.js","package-lock.json"])sources.push({path,sha256:createHash("sha256").update(await readFile(resolve(projectRoot,path))).digest("hex")});
  await writeFile(resolve(output,"testBuildMetadata.json"),`${JSON.stringify({sources,metafile:built.metafile},null,2)}\n`);
  const report={status:"running",scope:"Independent resource publication queue on actual native frames; direct request/Bridge integration remains pending",errors:[]},host=await startServer("127.0.0.1",0);let browser,watchdog;
  try{
    browser=await chromium.launch({executablePath:config.tests.browserExecutable,headless:true});
    /** Host timeout only; no timer drives native frames or alters publication budgets. */
    watchdog=setTimeout(()=>{report.watchdogExpired=true;void browser.close();},config.tests.browserTimeoutMs);
    const page=await browser.newPage();
    /** Preserve unexpected page/native failures. */
    page.on("pageerror",(error)=>report.errors.push(error.message));
    /** Native errors are never interpreted as an empty successful run. */
    page.on("console",(message)=>{if(message.type()==="error")report.errors.push(message.text());});
    await page.goto(`${host.url}/tests/browser/publicationQueue/index.html`);
    report.actual=await page.evaluate(()=>new Promise((resolveRun,rejectRun)=>{
      const canvas=document.querySelector("canvas"),offscreen=canvas.transferControlToOffscreen(),worker=new Worker("/testAssets/publicationQueue/worker.js",{type:"module",name:"Publication queue acceptance"});
      /** Preserve the actual completed native result. */
      worker.onmessage=(event)=>{worker.terminate();if(event.data.type==="failure")rejectRun(new Error(event.data.message));else resolveRun(event.data.result);};
      /** A module failure is a failed gate. */
      worker.onerror=(event)=>{worker.terminate();rejectRun(new Error(event.message));};worker.postMessage({canvas:offscreen},[offscreen]);
    }));
    const actual=report.actual,adapter=actual.adapter,identity=`${adapter.vendor} ${adapter.architecture} ${adapter.device} ${adapter.description}`;
    assert.ok(identity.trim().length>0);assert.equal(/swiftshader|software|warp/i.test(identity),false);assert.deepEqual(actual.publishedAt.map((item)=>item.key),["first","second"]);assert.equal(actual.publishedAt[0].serial,4);assert.ok(actual.publishedAt[1].serial>=8);assert.equal(actual.submissions,actual.publishedAt[1].serial);
    assert.equal(actual.diagnostics.pending,0);assert.equal(actual.diagnostics.completed,2);assert.equal(actual.diagnostics.guaranteedGrants,2);assert.equal(actual.diagnostics.failed,0);assert.equal(actual.nativeTimerCommits,1);assert.deepEqual(actual.image,{closes:1,width:0,height:0});assert.deepEqual(actual.dimensions,[16,16]);assert.deepEqual(actual.errors,[]);assert.deepEqual(report.errors,[]);report.status="passed";
  }catch(error){report.status="failed";report.failure=error.stack??String(error);throw error;}
  finally{if(watchdog!==undefined)clearTimeout(watchdog);await writeFile(resolve(output,"results.json"),`${JSON.stringify(report,null,2)}\n`);if(browser!==undefined)await browser.close();await closeServer(host.server);process.stdout.write(`Publication queue acceptance: ${resolve(output,"results.json")}\n`);}
}
try{await main(process.argv[2]??"tools/projectConfig.json");}catch(error){console.error(error);process.exitCode=1;}
