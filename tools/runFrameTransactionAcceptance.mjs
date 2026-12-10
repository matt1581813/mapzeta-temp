import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { closeServer, projectRoot, readProjectConfig, startServer } from "./projectTools.mjs";

/**
 * Verify original native uniform frame/abort gates and pre/post-submit failure semantics in the actual Backend.
 * @param {string} configPath Browser executable, evidence path and bounded deadline settings.
 * @returns {Promise<void>} Retained source/bundle identity, exact GPU values and submission/resource results.
 * @throws {Error} Native, browser or assertion failure after preserving the test result.
 */
export async function main(configPath) {
  const config = await readProjectConfig(configPath), runId = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const output = resolve(projectRoot, config.tests.frameTransactionOutputDirectory, runId); await mkdir(output, { recursive: true });
  const built = await build({ absWorkingDir: projectRoot, entryPoints: { "frameTransaction/worker": "tests/browser/frameTransaction/worker.ts" }, outdir: ".tmp/.build/browserTests", bundle: true, format: "esm", platform: "browser", target: "es2022", metafile: true });
  const sources = [];
  for (const path of ["src/render/pipeline/FrameTransaction.ts", "src/render/gpu/WebGPUBackend.ts", "src/render/gpu/UniformPageSet.ts", "src/render/gpu/UniformValueHistory.ts", "src/render/gpu/GBufferManager.ts", "tests/browser/frameTransaction/worker.ts", ".tmp/.build/browserTests/frameTransaction/worker.js", "package-lock.json"]) sources.push({ path, sha256: createHash("sha256").update(await readFile(resolve(projectRoot, path))).digest("hex") });
  await writeFile(resolve(output, "testBuildMetadata.json"), `${JSON.stringify({ sources, metafile: built.metafile }, null, 2)}\n`);
  const report = { status: "running", scope: "Actual native Backend submission/abort/resource transaction; post-process/imagery/TAA settlement pending", errors: [] };
  const host = await startServer("127.0.0.1", 0); let browser, watchdog;
  try {
    browser = await chromium.launch({ executablePath: config.tests.browserExecutable, headless: true });
    /** Test-host deadline, without replacing the actual native submission path. */
    watchdog = setTimeout(() => { report.watchdogExpired = true; void browser.close(); }, config.tests.browserTimeoutMs);
    const page = await browser.newPage();
    /** Preserve page faults even if a Worker result arrives. */
    page.on("pageerror", (error) => report.errors.push(error.message));
    /** Preserve unexpected native console errors. */
    page.on("console", (message) => { if (message.type() === "error") report.errors.push(message.text()); });
    await page.goto(`${host.url}/tests/browser/frameTransaction/index.html`);
    report.actual = await page.evaluate(() => new Promise((resolveRun, rejectRun) => {
      const worker = new Worker("/testAssets/frameTransaction/worker.js", { type: "module", name: "Native frame transaction acceptance" });
      /** Wait only for the real completed GPU result. */
      worker.onmessage = (event) => { worker.terminate(); if (event.data.type === "failure") rejectRun(new Error(event.data.message)); else resolveRun(event.data.result); };
      /** A native module fault cannot become an empty success. */
      worker.onerror = (event) => { worker.terminate(); rejectRun(new Error(event.message)); };
      worker.postMessage({ type: "run" });
    }));
    const actual = report.actual, adapter = actual.adapter, identity = `${adapter.vendor} ${adapter.architecture} ${adapter.device} ${adapter.description}`;
    assert.ok(identity.trim().length > 0); assert.equal(/swiftshader|software|warp/i.test(identity), false);
    assert.deepEqual(actual.actual, [17, 31, 59, 127, 22, 0, 0, 0, 33, 0, 0, 0, 33, 0, 0, 0]);
    assert.deepEqual(actual.uploaded, [{ calls: 1, bytes: 16 }, { calls: 1, bytes: 16 }, { calls: 1, bytes: 16 }, { calls: 0, bytes: 0 }]);
    assert.deepEqual(actual.originalBeforeSettle, { buffers: 1, owners: 1 }); assert.deepEqual(actual.originalAfterSettle, { buffers: 0, owners: 0 });
    assert.equal(actual.firstSerial, 1); assert.deepEqual(actual.cancellation, { serial: 1, buffers: 0, owners: 0, active: false });
    assert.deepEqual(actual.failedUpload, { rejected: true, serial: 1, active: false, textures: 0, beforeSubmit: 6 });
    assert.equal(actual.retrySerial, 2); assert.deepEqual(actual.diagnostic, { rejected: true, serial: 3, active: false }); assert.equal(actual.finalSerial, 4);
    assert.equal(actual.active, false); assert.equal(actual.remainingBuffers, 0); assert.equal(actual.remainingOwners, 0); assert.equal(actual.remainingTextures, 0);
    assert.deepEqual(actual.errors, []); assert.deepEqual(report.errors, []); report.status = "passed";
  } catch (error) { report.status = "failed"; report.failure = error.stack ?? String(error); throw error; }
  finally {
    if (watchdog !== undefined) clearTimeout(watchdog);
    await writeFile(resolve(output, "results.json"), `${JSON.stringify(report, null, 2)}\n`);
    if (browser !== undefined) await browser.close(); await closeServer(host.server);
    process.stdout.write(`Frame transaction acceptance: ${resolve(output, "results.json")}\n`);
  }
}

try { await main(process.argv[2] ?? "tools/projectConfig.json"); }
catch (error) { console.error(error); process.exitCode = 1; }
