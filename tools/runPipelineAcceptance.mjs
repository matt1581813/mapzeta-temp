import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { closeServer, projectRoot, readProjectConfig, startServer } from "./projectTools.mjs";

/**
 * Validate actual product compute/render pipeline creation, shared ownership and native output.
 * Modification: Codex,2026-10-31 — retain all original assertions and add native cancelled-warmup ownership;record the whole actual test build closure.
 * @param {string} configPath Native browser executable, deadline and retained evidence directory.
 * @returns {Promise<void>} Source/bundle identities and actual native correctness/admission results.
 * @throws {Error} Native, browser or assertion failure after preserving actual results.
 */
export async function main(configPath) {
  const config = await readProjectConfig(configPath), runId = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const output = resolve(projectRoot, config.tests.pipelinesOutputDirectory, runId); await mkdir(output, { recursive: true });
  const built = await build({ absWorkingDir: projectRoot, entryPoints: { "pipelines/worker": "tests/browser/pipelines/worker.ts" }, outdir: ".tmp/.build/browserTests", bundle: true, format: "esm", platform: "browser", target: "es2022", metafile: true });
  const sources = [];
  for (const path of [...Object.keys(built.metafile.inputs),...Object.keys(built.metafile.outputs),"tools/runPipelineAcceptance.mjs","tools/projectConfig.json","package-lock.json"]) sources.push({ path, sha256: createHash("sha256").update(await readFile(resolve(projectRoot, path))).digest("hex") });
  await writeFile(resolve(output, "testBuildMetadata.json"), `${JSON.stringify({ sources, metafile: built.metafile }, null, 2)}\n`);
  const report = { status: "running", scope: "Product compute/render pipeline compilation and render warmup cancellation/native ownership,not whole-scene performance", errors: [] };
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
    await page.goto(`${host.url}/tests/browser/pipelines/index.html`);
    report.actual = await page.evaluate(() => new Promise((resolveRun, rejectRun) => {
      const worker = new Worker("/testAssets/pipelines/worker.js", { type: "module", name: "Product Pipeline compiler acceptance" });
      /** Settle from the actual completed native result only. */
      worker.onmessage = (event) => { worker.terminate(); if (event.data.type === "failure") rejectRun(new Error(event.data.message)); else resolveRun(event.data.result); };
      /** Native module faults cannot yield an empty success. */
      worker.onerror = (event) => { worker.terminate(); rejectRun(new Error(event.message)); };
      worker.postMessage({ type: "run" });
    }));
    const actual = report.actual, adapter = actual.adapter, identity = `${adapter.vendor} ${adapter.architecture} ${adapter.device} ${adapter.description}`;
    assert.ok(identity.trim().length > 0); assert.equal(/swiftshader|software|warp/i.test(identity), false);
    assert.deepEqual(actual.sharing, {render:true,compute:true}); assert.deepEqual(actual.values, [17,31,59,127]); assert.deepEqual(actual.pixel, [51,102,153,255]);
    assert.equal(actual.failureCode, "webgpu-compute-pipeline-create-failed"); assert.equal(actual.badCreates,1); assert.equal(actual.negativeRejected,true); assert.equal(actual.retired,true);
    assert.deepEqual(actual.warmup.rejected,["PipelineWarmupCancelledError","PipelineWarmupCancelledError"]);assert.equal(actual.warmup.destroyed,true);assert.equal(actual.warmup.afterDestroy.queued,0);assert.equal(actual.warmup.afterDestroy.running,1);assert.equal(actual.warmup.afterSettlement.running,0);assert.equal(actual.warmup.afterSettlement.cancelled,2);assert.equal(actual.warmup.nativeCreates,1);assert.equal(actual.warmup.lateReleases,1);assert.equal(actual.warmup.moduleRefs.afterDestroy,actual.warmup.moduleRefs.before+1);assert.equal(actual.warmup.moduleRefs.afterSettlement,actual.warmup.moduleRefs.before);
    assert.deepEqual(actual.remaining,{render:0,compute:0,modules:0}); assert.deepEqual(actual.errors,[]); assert.deepEqual(report.errors,[]); report.status="passed";
  } catch (error) { report.status = "failed"; report.failure = error.stack ?? String(error); throw error; }
  finally {
    if (watchdog !== undefined) clearTimeout(watchdog);
    await writeFile(resolve(output, "results.json"), `${JSON.stringify(report, null, 2)}\n`);
    if (browser !== undefined) await browser.close(); await closeServer(host.server);
    process.stdout.write(`Pipeline compiler acceptance: ${resolve(output, "results.json")}\n`);
  }
}

try { await main(process.argv[2] ?? "tools/projectConfig.json"); }
catch (error) { console.error(error); process.exitCode = 1; }
