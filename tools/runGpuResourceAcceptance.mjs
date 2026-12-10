import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { closeServer, projectRoot, readProjectConfig, startServer } from "./projectTools.mjs";

/**
 * Validate actual Backend resource identities, native use, transaction retirement and cleanup after device invalidation.
 * @param {string} configPath Native browser executable, deadline and retained evidence directory.
 * @returns {Promise<void>} Source/bundle identities and actual native correctness/admission results.
 * @throws {Error} Native, browser or assertion failure after preserving actual results.
 */
export async function main(configPath) {
  const config = await readProjectConfig(configPath), runId = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const output = resolve(projectRoot, config.tests.gpuResourcesOutputDirectory, runId); await mkdir(output, { recursive: true });
  const built = await build({ absWorkingDir: projectRoot, entryPoints: { "gpuResources/worker": "tests/browser/gpuResources/worker.ts" }, outdir: ".tmp/.build/browserTests", bundle: true, format: "esm", platform: "browser", target: "es2022", metafile: true });
  const sources = [];
  for (const path of ["src/render/gpu/GpuResourceRegistry.ts", "src/render/gpu/WebGPUBackend.ts", "tests/browser/gpuResources/worker.ts", ".tmp/.build/browserTests/gpuResources/worker.js", "package-lock.json"]) sources.push({ path, sha256: createHash("sha256").update(await readFile(resolve(projectRoot, path))).digest("hex") });
  await writeFile(resolve(output, "testBuildMetadata.json"), `${JSON.stringify({ sources, metafile: built.metafile }, null, 2)}\n`);
  const report = { status: "running", scope: "Product GPU resource identity/retirement; full binding cache/scene pending", errors: [] };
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
    await page.goto(`${host.url}/tests/browser/gpuResources/index.html`);
    report.actual = await page.evaluate(() => new Promise((resolveRun, rejectRun) => {
      const worker = new Worker("/testAssets/gpuResources/worker.js", { type: "module", name: "Product GPU resource acceptance" });
      /** Settle from the actual completed native result only. */
      worker.onmessage = (event) => { worker.terminate(); if (event.data.type === "failure") rejectRun(new Error(event.data.message)); else resolveRun(event.data.result); };
      /** Native module faults cannot yield an empty success. */
      worker.onerror = (event) => { worker.terminate(); rejectRun(new Error(event.message)); };
      worker.postMessage({ type: "run" });
    }));
    const actual = report.actual, adapter = actual.adapter, identity = `${adapter.vendor} ${adapter.architecture} ${adapter.device} ${adapter.description}`;
    assert.ok(identity.trim().length>0); assert.equal(/swiftshader|software|warp/i.test(identity),false);
    for(const field of ["stable","distinctViews","bufferKeptUntilSubmit","logicalRetirement","bufferRetiredAfterSubmit","staleRejected","revokedAtDeviceLoss"]) assert.equal(actual[field],true,field);
    assert.deepEqual(actual.values,[17,31,59,127]); assert.deepEqual(actual.remaining,{resources:0,textures:0,buffers:0}); assert.deepEqual(actual.errors,[]); assert.deepEqual(report.errors,[]); report.status="passed";
  } catch (error) { report.status = "failed"; report.failure = error.stack ?? String(error); throw error; }
  finally {
    if (watchdog !== undefined) clearTimeout(watchdog);
    await writeFile(resolve(output, "results.json"), `${JSON.stringify(report, null, 2)}\n`);
    if (browser !== undefined) await browser.close(); await closeServer(host.server);
    process.stdout.write(`GPU resource acceptance: ${resolve(output, "results.json")}\n`);
  }
}

try { await main(process.argv[2] ?? "tools/projectConfig.json"); }
catch (error) { console.error(error); process.exitCode = 1; }
