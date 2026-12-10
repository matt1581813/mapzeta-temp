import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { closeServer, projectRoot, readProjectConfig, startServer } from "./projectTools.mjs";

/**
 * Verify native modules, GPU execution and exact cache/reference/cancellation behavior in a real Worker.
 * @param {string} configPath Browser executable, retained output and bounded deadline settings.
 * @returns {Promise<void>} Persisted native values, source/bundle identity and lifecycle results.
 * @throws {Error} Build, native, browser or assertion failure after retaining the actual result.
 */
export async function main(configPath) {
  const config = await readProjectConfig(configPath), runId = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const output = resolve(projectRoot, config.tests.shaderModuleOutputDirectory, runId); await mkdir(output, { recursive: true });
  const built = await build({ absWorkingDir: projectRoot, entryPoints: { "shaderModules/worker": "tests/browser/shaderModules/worker.ts" }, outdir: ".tmp/.build/browserTests", bundle: true, format: "esm", platform: "browser", target: "es2022", metafile: true });
  const sources = [];
  for (const path of ["src/render/gpu/shaders/ShaderModuleHandle.ts", "src/render/gpu/shaders/ShaderModuleCache.ts", "src/render/gpu/shaders/ShaderDiagnostic.ts", "src/render/gpu/shaders/CompilationReport.ts", "src/render/gpu/shaders/mapCompilationMessages.ts", "src/render/gpu/WebGPUBackend.ts", "tests/browser/shaderModules/worker.ts", ".tmp/.build/browserTests/shaderModules/worker.js", "package-lock.json"]) sources.push({ path, sha256: createHash("sha256").update(await readFile(resolve(projectRoot, path))).digest("hex") });
  await writeFile(resolve(output, "testBuildMetadata.json"), `${JSON.stringify({ sources, metafile: built.metafile }, null, 2)}\n`);
  const report = { status: "running", scope: "Native module cache/handle/diagnostic lifecycle; full compiler Artifact/interface/pipeline admission pending", errors: [] };
  const host = await startServer("127.0.0.1", 0); let browser, watchdog;
  try {
    browser = await chromium.launch({ executablePath: config.tests.browserExecutable, headless: true });
    /** Bound only the host wait, keeping real native creation and submission. */
    watchdog = setTimeout(() => { report.watchdogExpired = true; void browser.close(); }, config.tests.browserTimeoutMs);
    const page = await browser.newPage();
    /** Preserve unexpected page errors. */
    page.on("pageerror", (error) => report.errors.push(error.message));
    /** Preserve unexpected native/browser errors, independently of expected captured WGSL failure. */
    page.on("console", (message) => { if (message.type() === "error") report.errors.push(message.text()); });
    await page.goto(`${host.url}/tests/browser/shaderModules/index.html`);
    report.actual = await page.evaluate(() => new Promise((resolveRun, rejectRun) => {
      const worker = new Worker("/testAssets/shaderModules/worker.js", { type: "module", name: "Shader module lifecycle acceptance" });
      /** Require real completed native evidence. */
      worker.onmessage = (event) => { worker.terminate(); if (event.data.type === "failure") rejectRun(new Error(event.data.message)); else resolveRun(event.data.result); };
      /** Module faults cannot appear as successful empty results. */
      worker.onerror = (event) => { worker.terminate(); rejectRun(new Error(event.message)); };
      worker.postMessage({ type: "run" });
    }));
    const actual = report.actual, adapter = actual.adapter, identity = `${adapter.vendor} ${adapter.architecture} ${adapter.device} ${adapter.description}`;
    assert.ok(identity.trim().length > 0); assert.equal(/swiftshader|software|warp/i.test(identity), false);
    assert.deepEqual(actual.values, [17, 31, 59, 127]); assert.equal(actual.shared, true);
    assert.deepEqual(actual.afterRelease, { firstRefCount: 1, finalRefCount: 0, retainedUntilFinalRelease: true, releasedFromPromise: true, cacheSize: 0 });
    assert.equal(actual.badCreates, 1); assert.equal(actual.negativeHits, 1); assert.equal(actual.failureMessages.length, 2); assert.equal(actual.rejectedLate, true); assert.equal(actual.keptReplacement, true);
    assert.deepEqual(actual.loss, { staleState: "stale", clearedNative: true, destroyed: true, negativeSize: 0 }); assert.equal(actual.nativeModules, 4); assert.equal(actual.remainingCacheEntries, 0);
    assert.deepEqual(actual.errors, []); assert.deepEqual(report.errors, []); report.status = "passed";
  } catch (error) { report.status = "failed"; report.failure = error.stack ?? String(error); throw error; }
  finally {
    if (watchdog !== undefined) clearTimeout(watchdog);
    await writeFile(resolve(output, "results.json"), `${JSON.stringify(report, null, 2)}\n`);
    if (browser !== undefined) await browser.close(); await closeServer(host.server);
    process.stdout.write(`Shader module acceptance: ${resolve(output, "results.json")}\n`);
  }
}

try { await main(process.argv[2] ?? "tools/projectConfig.json"); }
catch (error) { console.error(error); process.exitCode = 1; }
