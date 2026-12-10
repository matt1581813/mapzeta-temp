import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { closeServer, projectRoot, readProjectConfig, startServer } from "./projectTools.mjs";

/**
 * Verify real uniform history values, ordered submissions, cancellation and logical resource retirement.
 * @param {string} configPath Browser executable, watchdog and retained evidence settings.
 * @returns {Promise<void>} Successful production/GPU checks with source and bundle identities saved.
 * @throws {Error} Build, browser, native validation or assertion failure; unfavorable results are retained.
 */
export async function main(configPath) {
  const config = await readProjectConfig(configPath), runId = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const output = resolve(projectRoot, config.tests.uniformValueHistoryOutputDirectory, runId); await mkdir(output, { recursive: true });
  const built = await build({ absWorkingDir: projectRoot, entryPoints: { "uniformValueHistory/worker": "tests/browser/uniformValueHistory/worker.ts" }, outdir: ".tmp/.build/browserTests", bundle: true, format: "esm", platform: "browser", target: "es2022", metafile: true });
  const sources = [];
  for (const path of ["src/render/gpu/UniformValueHistory.ts", "src/render/gpu/UniformPageSet.ts", "src/render/gpu/WebGPUBackend.ts", "tests/browser/uniformValueHistory/worker.ts", ".tmp/.build/browserTests/uniformValueHistory/worker.js", "package-lock.json"]) sources.push({ path, sha256: createHash("sha256").update(await readFile(resolve(projectRoot, path))).digest("hex") });
  await writeFile(resolve(output, "testBuildMetadata.json"), `${JSON.stringify({ sources, metafile: built.metafile }, null, 2)}\n`);
  const report = { status: "running", scope: "A/B/A and B/A/B real GPU uniform values; cancellation/retirement; no scene FPS claim", errors: [] };
  const host = await startServer("127.0.0.1", 0); let browser, watchdog;
  try {
    browser = await chromium.launch({ executablePath: config.tests.browserExecutable, headless: true });
    /** This host deadline does not drive or alter the Worker submission sequence. */
    watchdog = setTimeout(() => { report.watchdogExpired = true; void browser.close(); }, config.tests.browserTimeoutMs);
    const page = await browser.newPage();
    /** Preserve page execution errors independently of Worker results. */
    page.on("pageerror", (error) => report.errors.push(error.message));
    /** Preserve browser/native validation error output. */
    page.on("console", (message) => { if (message.type() === "error") report.errors.push(message.text()); });
    await page.goto(`${host.url}/tests/browser/uniformValueHistory/index.html`);
    report.actual = await page.evaluate(() => new Promise((resolveRun, rejectRun) => {
      const worker = new Worker("/testAssets/uniformValueHistory/worker.js", { type: "module", name: "Uniform history hardware acceptance" });
      /** Only the real bounded GPU result settles this test. */
      worker.onmessage = (event) => { worker.terminate(); if (event.data.type === "failure") rejectRun(new Error(event.data.message)); else resolveRun(event.data.result); };
      /** Native module failure cannot satisfy the test as an empty success. */
      worker.onerror = (event) => { worker.terminate(); rejectRun(new Error(event.message)); };
      worker.postMessage({ type: "run" });
    }));
    const actual = report.actual, adapter = actual.adapter, identity = `${adapter.vendor} ${adapter.architecture} ${adapter.device} ${adapter.description}`;
    assert.ok(identity.trim().length > 0); assert.equal(/swiftshader|software|warp/i.test(identity), false);
    assert.deepEqual(actual.values, [1, 2, 1, 2, 1, 2, 7, 8, 7]); assert.deepEqual(actual.uploads, [{ calls: 1, bytes: 272 }, { calls: 0, bytes: 0 }, { calls: 1, bytes: 272 }]);
    assert.equal(actual.stableAddresses, true); assert.equal(actual.sameFrameAddressReuse, true); assert.equal(actual.outsideFrameRejected, true);
    assert.equal(actual.deviceInvalidationRejected, true);
    assert.deepEqual(actual.beforeSettle, { buffers: 1, snapshots: 2 }); assert.deepEqual(actual.afterSettle, { buffers: 0, snapshots: 0, pages: 0 });
    assert.equal(actual.owners, 0); assert.equal(actual.paddingMismatches, 0); assert.deepEqual(actual.errors, []); assert.deepEqual(report.errors, []); report.status = "passed";
  } catch (error) { report.status = "failed"; report.failure = error.stack ?? String(error); throw error; }
  finally {
    if (watchdog !== undefined) clearTimeout(watchdog);
    await writeFile(resolve(output, "results.json"), `${JSON.stringify(report, null, 2)}\n`);
    if (browser !== undefined) await browser.close(); await closeServer(host.server);
    process.stdout.write(`Uniform value history acceptance: ${resolve(output, "results.json")}\n`);
  }
}

try { await main(process.argv[2] ?? "tools/projectConfig.json"); }
catch (error) { console.error(error); process.exitCode = 1; }
