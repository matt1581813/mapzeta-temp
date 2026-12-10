import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { closeServer, projectRoot, readProjectConfig, startServer } from "./projectTools.mjs";

/**
 * Validate product native uniform layout/packing and a prepared writer with independent WGSL declarations and real GPU readback.
 * @param {string} configPath Native browser executable, deadline and retained evidence directory.
 * @returns {Promise<void>} Source/bundle identities and actual native correctness/admission results.
 * @throws {Error} Native, browser or assertion failure after preserving actual results.
 */
export async function main(configPath) {
  const config = await readProjectConfig(configPath), runId = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const output = resolve(projectRoot, config.tests.uniformPackingOutputDirectory, runId); await mkdir(output, { recursive: true });
  const built = await build({ absWorkingDir: projectRoot, entryPoints: { "uniformPacking/worker": "tests/browser/uniformPacking/worker.ts" }, outdir: ".tmp/.build/browserTests", bundle: true, format: "esm", platform: "browser", target: "es2022", metafile: true });
  const sources = [];
  for (const path of ["src/render/gpu/uniforms/UniformPacker.ts", "src/render/gpu/uniforms/createUniformLayout.ts", "src/render/gpu/uniforms/writeUniformValue.ts", "src/render/gpu/uniforms/createPreparedUniformWriter.ts", "tests/browser/uniformPacking/worker.ts", ".tmp/.build/browserTests/uniformPacking/worker.js", "package-lock.json"]) sources.push({ path, sha256: createHash("sha256").update(await readFile(resolve(projectRoot, path))).digest("hex") });
  await writeFile(resolve(output, "testBuildMetadata.json"), `${JSON.stringify({ sources, metafile: built.metafile }, null, 2)}\n`);
  const report = { status: "running", scope: "Product native WGSL uniform layout/packing and prepared writer; draw compiler/scene pending", errors: [] };
  const host = await startServer("127.0.0.1", 0); let browser, watchdog;
  try {
    browser = await chromium.launch({ executablePath: config.tests.browserExecutable, headless: true });
    /** Bounded host deadline does not alter native preparation or submission. */
    watchdog = setTimeout(() => { report.watchdogExpired = true; void browser.close(); }, config.tests.browserTimeoutMs);
    const page = await browser.newPage();
    /** Preserve unexpected page faults. */
    page.on("pageerror", (error) => report.errors.push(error.message));
    /** Expected validation is scoped by product; any remaining error is unexpected. */
    page.on("console", (message) => { if (message.type() === "error") report.errors.push(message.text()); });
    await page.goto(`${host.url}/tests/browser/uniformPacking/index.html`);
    report.actual = await page.evaluate(() => new Promise((resolveRun, rejectRun) => {
      const worker = new Worker("/testAssets/uniformPacking/worker.js", { type: "module", name: "Product Uniform packing acceptance" });
      /** Settle from the actual completed native result only. */
      worker.onmessage = (event) => { worker.terminate(); if (event.data.type === "failure") rejectRun(new Error(event.data.message)); else resolveRun(event.data.result); };
      /** Native module faults cannot yield an empty success. */
      worker.onerror = (event) => { worker.terminate(); rejectRun(new Error(event.message)); };
      worker.postMessage({ type: "run" });
    }));
    const actual = report.actual, adapter = actual.adapter, identity = `${adapter.vendor} ${adapter.architecture} ${adapter.device} ${adapter.description}`;
    assert.ok(identity.trim().length>0);assert.equal(/swiftshader|software|warp/i.test(identity),false);
    assert.equal(actual.blockSize,192);assert.deepEqual(actual.offsets,[0,8,24,32,44,48,96,112,120,128,160]);assert.equal(actual.sameInitialBytes,true);assert.equal(actual.stablePreparedBytes,true);
    assert.deepEqual(actual.results[0],{floats:[1.5,1,2,3,4,6,7,8,9,10,11,15,19,20,21,22,23],unsigned:[0,1,4294967295,2147483648],signed:[-2147483648,2147483647],flag:1});
    assert.deepEqual(actual.results[1],{floats:[1.5,1,2,3,4,6,7,8,9,10,31,35,39,20,21,22,23],unsigned:[0,1,4294967295,2147483648],signed:[-2147483648,2147483647],flag:0});
    assert.deepEqual(actual.remaining,{buffers:0,resources:0,bindings:0});assert.deepEqual(actual.errors,[]);assert.deepEqual(report.errors,[]);report.status="passed";
  } catch (error) { report.status = "failed"; report.failure = error.stack ?? String(error); throw error; }
  finally {
    if (watchdog !== undefined) clearTimeout(watchdog);
    await writeFile(resolve(output, "results.json"), `${JSON.stringify(report, null, 2)}\n`);
    if (browser !== undefined) await browser.close(); await closeServer(host.server);
    process.stdout.write(`Uniform packing acceptance: ${resolve(output, "results.json")}\n`);
  }
}

try { await main(process.argv[2] ?? "tools/projectConfig.json"); }
catch (error) { console.error(error); process.exitCode = 1; }
