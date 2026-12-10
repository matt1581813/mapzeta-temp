import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { closeServer, projectRoot, readProjectConfig, startServer } from "./projectTools.mjs";

/**
 * Verify actual cached native layouts, four-group execution and native validation failure caching.
 * Modification: Codex,2026-11-01;also require original descriptor ordering/empty groups,the native-default API adaptation and all six original resource kinds on the real GPU.
 * @param {string} configPath Browser executable, retained output and bounded deadline settings.
 * @returns {Promise<void>} Retained source identities, GPU values and cache/lifetime results.
 * @throws {Error} Build, native, browser or assertion failure; all actual results remain retained.
 */
export async function main(configPath) {
  const config = await readProjectConfig(configPath), runId = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const output = resolve(projectRoot, config.tests.shaderLayoutOutputDirectory, runId); await mkdir(output, { recursive: true });
  const built = await build({ absWorkingDir: projectRoot, entryPoints: { "shaderLayouts/worker": "tests/browser/shaderLayouts/worker.ts" }, outdir: ".tmp/.build/browserTests", bundle: true, format: "esm", platform: "browser", target: "es2022", metafile: true });
  const sources = [];
  for (const path of ["src/render/gpu/shaders/PreparedLayoutCache.ts", "src/render/gpu/shaders/BindGroupLayoutCache.ts", "src/render/gpu/shaders/PipelineLayoutCache.ts", "src/render/gpu/WebGPUBackend.ts", "tests/browser/shaderLayouts/worker.ts", ".tmp/.build/browserTests/shaderLayouts/worker.js", "package-lock.json"]) sources.push({ path, sha256: createHash("sha256").update(await readFile(resolve(projectRoot, path))).digest("hex") });
  await writeFile(resolve(output, "testBuildMetadata.json"), `${JSON.stringify({ sources, metafile: built.metafile }, null, 2)}\n`);
  const report = { status: "running", scope: "Prepared native group/pipeline layout caches; full Shader/interface/compiler/draw binding remains pending", errors: [] };
  const host = await startServer("127.0.0.1", 0); let browser, watchdog;
  try {
    browser = await chromium.launch({ executablePath: config.tests.browserExecutable, headless: true });
    /** Bound only the host wait; actual GPU preparation retains its native ordering. */
    watchdog = setTimeout(() => { report.watchdogExpired = true; void browser.close(); }, config.tests.browserTimeoutMs);
    const page = await browser.newPage();
    /** Preserve unexpected page execution errors. */
    page.on("pageerror", (error) => report.errors.push(error.message));
    /** Preserve unexpected native/browser console errors. */
    page.on("console", (message) => { if (message.type() === "error") report.errors.push(message.text()); });
    await page.goto(`${host.url}/tests/browser/shaderLayouts/index.html`);
    report.actual = await page.evaluate(() => new Promise((resolveRun, rejectRun) => {
      const worker = new Worker("/testAssets/shaderLayouts/worker.js", { type: "module", name: "Shader layout hardware acceptance" });
      /** Require actual completed preparation and readback. */
      worker.onmessage = (event) => { worker.terminate(); if (event.data.type === "failure") rejectRun(new Error(event.data.message)); else resolveRun(event.data.result); };
      /** A module failure cannot satisfy the native gate. */
      worker.onerror = (event) => { worker.terminate(); rejectRun(new Error(event.message)); };
      worker.postMessage({ type: "run" });
    }));
    const actual = report.actual, adapter = actual.adapter, identity = `${adapter.vendor} ${adapter.architecture} ${adapter.device} ${adapter.description}`;
    assert.ok(identity.trim().length > 0); assert.equal(/swiftshader|software|warp/i.test(identity), false);
    assert.deepEqual(actual.values, [17, 31, 59, 127, 17, 31, 59, 127, 17, 31, 59, 127]);
    assert.deepEqual(actual.before, { groups: 3, pipelines: 1 }); assert.deepEqual(actual.after, actual.before); assert.equal(actual.sameGroup, true); assert.equal(actual.samePipeline, true);
    assert.equal(actual.groupFailureCreates, 1); assert.equal(actual.groupFailures.length, 2); assert.match(actual.groupFailures[0], /validation/);
    assert.equal(actual.pipelineFailureCreates, 1); assert.equal(actual.pipelineFailures.length, 2); assert.match(actual.pipelineFailures[0], /validation/);
    assert.deepEqual(actual.descriptorAdaptation,{sameTexture:true,sameResourceOrder:true,bindings:[1,2,3],minimum:80,dynamic:true,frozen:true,empty:0});
    // Independent literal expectations preserve the original native ABI rather than approving whatever the fixture emits.
    assert.deepEqual(actual.resourceCapture.map(item=>({index:item.index,entry:item.descriptor.entries[0],frozen:item.frozen})),[
      {index:1,entry:{binding:0,visibility:2,buffer:{type:'uniform',hasDynamicOffset:false,minBindingSize:80}},frozen:true},
      {index:2,entry:{binding:0,visibility:2,buffer:{type:'read-only-storage',hasDynamicOffset:false,minBindingSize:16}},frozen:true},
      {index:3,entry:{binding:0,visibility:2,buffer:{type:'storage',hasDynamicOffset:true,minBindingSize:16}},frozen:true},
      {index:4,entry:{binding:0,visibility:2,texture:{sampleType:'float',viewDimension:'2d',multisampled:false}},frozen:true},
      {index:5,entry:{binding:0,visibility:2,storageTexture:{access:'write-only',format:'rgba8unorm',viewDimension:'2d'}},frozen:true},
      {index:6,entry:{binding:0,visibility:2,sampler:{type:'filtering'}},frozen:true},
    ]);
    assert.equal(actual.staleRejected, true); assert.equal(actual.remainingReadyLayouts, 0); assert.equal(actual.remainingBuffers, 0); assert.equal(actual.remainingOwners, 0);
    assert.deepEqual(actual.errors, []); assert.deepEqual(report.errors, []); report.status = "passed";
  } catch (error) { report.status = "failed"; report.failure = error.stack ?? String(error); throw error; }
  finally {
    if (watchdog !== undefined) clearTimeout(watchdog);
    await writeFile(resolve(output, "results.json"), `${JSON.stringify(report, null, 2)}\n`);
    if (browser !== undefined) await browser.close(); await closeServer(host.server);
    process.stdout.write(`Shader layout acceptance: ${resolve(output, "results.json")}\n`);
  }
}

try { await main(process.argv[2] ?? "tools/projectConfig.json"); }
catch (error) { console.error(error); process.exitCode = 1; }
