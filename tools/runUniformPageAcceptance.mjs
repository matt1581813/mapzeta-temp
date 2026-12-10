import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { closeServer, projectRoot, readProjectConfig, startServer } from "./projectTools.mjs";

/**
 * Preserve the original uniform-page hardware gate with actual Backend ownership and three native submits.
 * Modification:Codex,2026-11-01;append sparse-span native byte/discard verification without changing the original3073-slot assertions.
 * @param {string} configPath Browser/watchdog and retained evidence settings.
 * @returns {Promise<void>} Zero-mismatch, bounded-page, stable-binding and complete-release checks.
 * @throws {Error} Assertion/native/GPU identity failure, after retaining build/results.
 */
export async function main(configPath) {
  const config = await readProjectConfig(configPath); const runId = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const output = resolve(projectRoot, config.tests.uniformPageOutputDirectory, runId); await mkdir(output, { recursive: true });
  const result = await build({ absWorkingDir: projectRoot, entryPoints: { "uniformPages/worker": "tests/browser/uniformPages/worker.ts" }, outdir: ".tmp/.build/browserTests", bundle: true, format: "esm", platform: "browser", target: "es2022", metafile: true });
  const sources = [];
  for (const path of ["src/render/gpu/UniformPageSet.ts", "src/render/gpu/WebGPUBackend.ts", "tests/browser/uniformPages/worker.ts", ".tmp/.build/browserTests/uniformPages/worker.js", "package-lock.json"]) sources.push({ path, sha256: createHash("sha256").update(await readFile(resolve(projectRoot, path))).digest("hex") });
  await writeFile(resolve(output, "testBuildMetadata.json"), `${JSON.stringify({ sources, metafile: result.metafile }, null, 2)}\n`);
  const report = { status: "running", scope: "3073 retained uniform slots/four pages/three native submissions; no scene FPS claim", errors: [] };
  const host = await startServer("127.0.0.1", 0); let browser; let watchdog;
  try {
    browser = await chromium.launch({ executablePath: config.tests.browserExecutable, headless: true });
    /** Test-host-only bounded deadline, independent of the actual submission sequence. */
    watchdog = setTimeout(() => { report.watchdogExpired = true; void browser.close(); }, config.tests.browserTimeoutMs);
    const page = await browser.newPage();
    /** Preserve real page/Worker failures. */
    page.on("pageerror", (error) => report.errors.push(error.message));
    /** Capture native validation/error output. */
    page.on("console", (message) => { if (message.type() === "error") report.errors.push(message.text()); });
    await page.goto(`${host.url}/tests/browser/uniformPages/index.html`);
    report.actual = await page.evaluate(() => new Promise((resolveRun, rejectRun) => {
      const worker = new Worker("/testAssets/uniformPages/worker.js", { type: "module", name: "Uniform pages hardware acceptance" });
      /** Settle the host only from the actual bounded hardware result. */
      worker.onmessage = (event) => { worker.terminate(); if (event.data.type === "failure") rejectRun(new Error(event.data.message)); else resolveRun(event.data.result); };
      /** A native module failure cannot be silently accepted as an empty result. */
      worker.onerror = (event) => { worker.terminate(); rejectRun(new Error(event.message)); };
      worker.postMessage({ type: "run" });
    }));
    const actual = report.actual; const adapter = actual.adapter; const description = `${adapter.vendor} ${adapter.architecture} ${adapter.device} ${adapter.description}`;
    assert.ok(description.trim().length > 0); assert.equal(/swiftshader|software|warp/i.test(description), false, `Hardware gate selected software: ${description}`);
    assert.equal(actual.count, 3073); assert.equal(actual.peakPages, 4); assert.equal(actual.peakBuffers, 4);
    assert.deepEqual(actual.uploads.map((upload) => upload.calls), [4, 4, 0]); assert.equal(actual.stableBindings, true);
    assert.equal(actual.changedValueErrors, 0); assert.equal(actual.mismatches, 0);
    assert.equal(actual.remainingPages, 0); assert.equal(actual.remainingBuffers, 0); assert.equal(actual.remainingOwners, 0);
    assert.deepEqual(actual.retirement.beforeSettle, { buffers: 1, owners: 1 });
    assert.deepEqual(actual.retirement.afterSettle, { buffers: 0, owners: 0 }); assert.equal(actual.retirement.value, 77);
    assert.deepEqual(actual.span.values,[10,20,30,11,20,31,12,20,32]);assert.deepEqual(actual.span.uploads,[{calls:1,bytes:528},{calls:1,bytes:528},{calls:1,bytes:528}]);assert.deepEqual(actual.span.discardUpload,{calls:1,bytes:528});assert.deepEqual(actual.spanRemaining,{buffers:0,owners:0});
    assert.equal(actual.webglAttempts, 0);
    assert.deepEqual(actual.errors, []); assert.deepEqual(report.errors, []); report.status = "passed";
  } catch (error) { report.status = "failed"; report.failure = error.stack ?? String(error); throw error; }
  finally {
    if (watchdog !== undefined) clearTimeout(watchdog);
    await writeFile(resolve(output, "results.json"), `${JSON.stringify(report, null, 2)}\n`);
    if (browser !== undefined) await browser.close(); await closeServer(host.server);
    process.stdout.write(`Uniform page acceptance: ${resolve(output, "results.json")}\n`);
  }
}

try { await main(process.argv[2] ?? "tools/projectConfig.json"); }
catch (error) { console.error(error); process.exitCode = 1; }
