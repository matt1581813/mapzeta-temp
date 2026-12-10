import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { closeServer, projectRoot, readProjectConfig, startServer } from "./projectTools.mjs";

/**
 * Verify clone-safe CPU layout references as real GPU buffer sizes and binding requirements.
 * @param {string} configPath Browser executable, deadline and retained uniformLayoutReferenceOutputDirectory.
 * @returns {Promise<void>} Preserved source identities and native results for all three original block shapes.
 * @throws {Error} Actual build, native validation, readback or assertion failure.
 */
export async function main(configPath) {
  const config = await readProjectConfig(configPath), runId = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const output = resolve(projectRoot, config.tests.uniformLayoutReferenceOutputDirectory, runId); await mkdir(output, {recursive:true});
  const built = await build({absWorkingDir:projectRoot,entryPoints:{"uniformLayoutReference/worker":"tests/browser/uniformLayoutReference/worker.ts"},outdir:".tmp/.build/browserTests",bundle:true,format:"esm",platform:"browser",target:"es2022",metafile:true});
  const sources = [];
  for (const path of ["src/render/gpu/uniforms/createUniformLayoutReference.ts","src/render/gpu/uniforms/UniformPacker.ts","src/render/gpu/uniforms/createUniformLayout.ts","tests/browser/uniformLayoutReference/worker.ts",".tmp/.build/browserTests/uniformLayoutReference/worker.js","package-lock.json"]) sources.push({path});
  await writeFile(resolve(output,"testBuildMetadata.json"),`${JSON.stringify({sources,metafile:built.metafile},null,2)}\n`);
  const report = {status:"running",scope:"CPU layout reference admission and original frame/pass/draw structures consumed by real WGSL; full draw binding/scene pending",errors:[]};
  const host = await startServer("127.0.0.1",0); let browser, watchdog;
  try {
    browser = await chromium.launch({executablePath:config.tests.browserExecutable,headless:true});
    /** Host deadline only; it does not add polling or change GPU synchronization. */
    watchdog = setTimeout(() => {report.watchdogExpired=true;void browser.close();},config.tests.browserTimeoutMs);
    const page = await browser.newPage();
    /** Preserve unexpected page faults. */
    page.on("pageerror", (error) => report.errors.push(error.message));
    /** Preserve native errors not handled by the fixture's validation scope. */
    page.on("console", (message) => {if(message.type()==="error")report.errors.push(message.text());});
    await page.goto(`${host.url}/tests/browser/uniformLayoutReference/index.html`);
    report.actual = await page.evaluate(() => new Promise((resolveRun,rejectRun) => {
      const worker = new Worker("/testAssets/uniformLayoutReference/worker.js",{type:"module",name:"Uniform reference acceptance"});
      /** Settle with real product execution only. */
      worker.onmessage = (event) => {worker.terminate();if(event.data.type==="failure")rejectRun(new Error(event.data.message));else resolveRun(event.data.result);};
      /** Do not turn an early module fault into an empty pass. */
      worker.onerror = (event) => {worker.terminate();rejectRun(new Error(event.message));};
      worker.postMessage({type:"run"});
    }));
    const actual = report.actual, adapter = actual.adapter, identity = `${adapter.vendor} ${adapter.architecture} ${adapter.device} ${adapter.description}`;
    assert.ok(identity.trim().length>0);assert.equal(/swiftshader|software|warp/i.test(identity),false);
    assert.deepEqual(actual.references.map((reference)=>reference.blockSize),[80,112,128]);
    assert.deepEqual(actual.references[0],{schemaVersion:1,addressSpace:"uniform",alignment:16,blockSize:80,layoutId:actual.references[0].layoutId});
    assert.deepEqual(actual.clonedReferences,actual.references);
    for(const reference of actual.references)assert.deepEqual(Object.keys(reference).sort(),["addressSpace","alignment","blockSize","layoutId","schemaVersion"]);
    assert.deepEqual(actual.actual,[1,4,5,7,9,12,17,20,21,24,25,28]);
    assert.deepEqual(actual.remaining,{buffers:0,resources:0,bindings:0});assert.deepEqual(actual.errors,[]);assert.deepEqual(report.errors,[]);report.status="passed";
  } catch(error) {report.status="failed";report.failure=error.stack??String(error);throw error;}
  finally {
    if(watchdog!==undefined)clearTimeout(watchdog);
    await writeFile(resolve(output,"results.json"),`${JSON.stringify(report,null,2)}\n`);
    if(browser!==undefined)await browser.close();await closeServer(host.server);
    process.stdout.write(`Uniform layout reference acceptance: ${resolve(output,"results.json")}\n`);
  }
}

try {await main(process.argv[2]??"tools/projectConfig.json");}
catch(error) {console.error(error);process.exitCode=1;}
