import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { closeServer, projectRoot, readProjectConfig, startServer } from "./projectTools.mjs";

/**
 * Validate the real product Shader compiler, native WGSL diagnostics and GPU execution.
 * @param {string} configPath Native browser executable, deadline and retained evidence directory.
 * @returns {Promise<void>} Source/bundle identities and actual native correctness/admission results.
 * @throws {Error} Native, browser or assertion failure after preserving actual results.
 */
export async function main(configPath) {
  const config = await readProjectConfig(configPath), runId = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const output = resolve(projectRoot, config.tests.shaderCompilerOutputDirectory, runId); await mkdir(output, { recursive: true });
  const built = await build({ absWorkingDir: projectRoot, entryPoints: { "shaderCompiler/worker": "tests/browser/shaderCompiler/worker.ts" }, outdir: ".tmp/.build/browserTests", bundle: true, format: "esm", platform: "browser", target: "es2022", metafile: true });
  const sources = [];
  for (const path of ["src/render/gpu/shaders/ShaderSource.ts", "src/render/gpu/shaders/ShaderCompiler.ts", "src/render/gpu/shaders/ShaderModuleCache.ts", "src/render/gpu/shaders/CompilationReport.ts", "src/render/gpu/shaders/ShaderDiagnostic.ts", "src/render/gpu/shaders/PreparedResourceIds.ts", "src/render/gpu/WebGPUBackend.ts", "tests/browser/shaderCompiler/worker.ts", ".tmp/.build/browserTests/shaderCompiler/worker.js", "package-lock.json"]) sources.push({ path });
  await writeFile(resolve(output, "testBuildMetadata.json"), `${JSON.stringify({ sources, metafile: built.metafile }, null, 2)}\n`);
  const report = { status: "running", scope: "Product WGSL compiler and source snapshot; pipelines/bindings/full scene remain pending", errors: [] };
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
    await page.goto(`${host.url}/tests/browser/shaderCompiler/index.html`);
    report.actual = await page.evaluate(() => new Promise((resolveRun, rejectRun) => {
      const worker = new Worker("/testAssets/shaderCompiler/worker.js", { type: "module", name: "Product Shader compiler acceptance" });
      /** Settle from the actual completed native result only. */
      worker.onmessage = (event) => { worker.terminate(); if (event.data.type === "failure") rejectRun(new Error(event.data.message)); else resolveRun(event.data.result); };
      /** Native module faults cannot yield an empty success. */
      worker.onerror = (event) => { worker.terminate(); rejectRun(new Error(event.message)); };
      worker.postMessage({ type: "run" });
    }));
    const actual = report.actual, adapter = actual.adapter, identity = `${adapter.vendor} ${adapter.architecture} ${adapter.device} ${adapter.description}`;
    assert.ok(identity.trim().length > 0); assert.equal(/swiftshader|software|warp/i.test(identity), false); assert.deepEqual(actual.values, [17, 31, 59, 127]); assert.equal(actual.shared, true);
    assert.equal(actual.badCreates, 1); assert.equal(actual.negativeRejected, true); assert.equal(actual.failedReportStatus, "failed");
    assert.equal(actual.primary.code, "webgpu-compilation-error"); assert.equal(actual.primary.sourceId, "fixture.compute"); assert.equal(actual.primary.sourceLine, 102); assert.equal(Object.hasOwn(actual.primary, "sourceColumn"), false);
    assert.deepEqual(actual.blockedCodes, ["webgpu-limit-insufficient", "webgpu-feature-missing"]); assert.equal(actual.blockedNativeCreates, 0); assert.equal(actual.finalCacheSize, 0);
    assert.deepEqual(actual.errors, []); assert.deepEqual(report.errors, []); report.status = "passed";
  } catch (error) { report.status = "failed"; report.failure = error.stack ?? String(error); throw error; }
  finally {
    if (watchdog !== undefined) clearTimeout(watchdog);
    await writeFile(resolve(output, "results.json"), `${JSON.stringify(report, null, 2)}\n`);
    if (browser !== undefined) await browser.close(); await closeServer(host.server);
    process.stdout.write(`Shader compiler acceptance: ${resolve(output, "results.json")}\n`);
  }
}

try { await main(process.argv[2] ?? "tools/projectConfig.json"); }
catch (error) { console.error(error); process.exitCode = 1; }
