import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { closeServer, projectRoot, readProjectConfig, startServer } from "./projectTools.mjs";

/**
 * Validate production depth matrices in a bounded real Worker/WebGPU numerical batch.
 * @param {string} configPath Browser/watchdog and retained hardware-test output paths.
 * @returns {Promise<void>} CPU-to-GPU math, precision and zero-error acceptance.
 * @throws {Error} Actual GPU/precision/lifecycle failure, after retaining the test-source identity.
 */
export async function main(configPath) {
  const config = await readProjectConfig(configPath);
  const runId = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const output = resolve(projectRoot, config.tests.depthStateOutputDirectory, runId); await mkdir(output, { recursive: true });
  const buildResult = await build({ absWorkingDir: projectRoot, entryPoints: { "depthState/worker": "tests/browser/depthState/worker.ts" }, outdir: ".tmp/.build/browserTests", bundle: true, format: "esm", platform: "browser", target: "es2022", metafile: true });
  const sources = [];
  for (const path of ["src/render/scene/ViewDepthState.ts", "tests/browser/depthState/worker.ts", ".tmp/.build/browserTests/depthState/worker.js", "package-lock.json"]) sources.push({ path, sha256: createHash("sha256").update(await readFile(resolve(projectRoot, path))).digest("hex") });
  await writeFile(resolve(output, "testBuildMetadata.json"), `${JSON.stringify({ sources, metafile: buildResult.metafile }, null, 2)}\n`);
  const report = { status: "running", scope: "Isolated production projection/math in real Worker/WebGPU; no integrated Scene or FPS claim", errors: [] };
  const host = await startServer("127.0.0.1", 0); let browser; let watchdog;
  try {
    browser = await chromium.launch({ executablePath: config.tests.browserExecutable, headless: true });
    /** Bound native GPU/map failures only from the test host. */
    watchdog = setTimeout(() => { report.watchdogExpired = true; void browser.close(); }, config.tests.browserTimeoutMs);
    const page = await browser.newPage();
    /** Preserve uncaught test-page or Worker execution failures. */
    page.on("pageerror", (error) => report.errors.push(error.message));
    /** Capture real WebGPU/native console errors. */
    page.on("console", (message) => { if (message.type() === "error") report.errors.push(message.text()); });
    await page.goto(`${host.url}/tests/browser/depthState/index.html`);
    report.actual = await page.evaluate(() => new Promise((resolveRun, rejectRun) => {
      const worker = new Worker("/testAssets/depthState/worker.js", { type: "module", name: "Depth state hardware acceptance" });
      /** Resolve only actual native GPU/readback results; errors fail and terminate this test worker. */
      worker.onmessage = (event) => { worker.terminate(); if (event.data.type === "failure") rejectRun(new Error(event.data.message)); else resolveRun(event.data.result); };
      /** Module loading/execution failure cannot leave the test awaiting a fictitious result. */
      worker.onerror = (event) => { worker.terminate(); rejectRun(new Error(event.message)); };
      worker.postMessage({ type: "run" });
    }));
    assert.equal(report.actual.cases.length, 9);
    for (const item of report.actual.cases) {
      assert.ok(Math.abs(item.depth - item.expectedDepth) <= 1e-6, `Unexpected GPU depth ${item.depth} vs ${item.expectedDepth}`);
      assert.ok(Math.abs(item.reconstructed[0] - item.point[0]) <= item.tolerance);
      assert.ok(Math.abs(item.reconstructed[1] - item.point[1]) <= item.tolerance);
      assert.ok(Math.abs(item.reconstructed[2] - item.point[2]) <= item.tolerance, `Depth-distance gate failed: ${JSON.stringify(item)}`);
    }
    assert.deepEqual(report.actual.errors, []); assert.deepEqual(report.errors, []); report.status = "passed";
  } catch (error) { report.status = "failed"; report.failure = error.stack ?? String(error); throw error; }
  finally {
    if (watchdog !== undefined) clearTimeout(watchdog);
    await writeFile(resolve(output, "results.json"), `${JSON.stringify(report, null, 2)}\n`);
    if (browser !== undefined) await browser.close(); await closeServer(host.server);
    process.stdout.write(`Depth state acceptance: ${resolve(output, "results.json")}\n`);
  }
}

try { await main(process.argv[2] ?? "tools/projectConfig.json"); }
catch (error) { console.error(error); process.exitCode = 1; }
