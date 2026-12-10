import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { closeServer, projectRoot, readProjectConfig, startServer } from "./projectTools.mjs";

/**
 * Read six real MRT targets and validate the original material values plus actual GPU ownership transitions.
 * @param {string} configPath Browser executable, deadline and retained output directories.
 * @returns {Promise<void>} Verified target/layout/resize/retirement results and source/bundle identities.
 * @throws {Error} Build, GPU, browser or numeric failure, after preserving unfavorable results.
 */
export async function main(configPath) {
  const config = await readProjectConfig(configPath), runId = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const output = resolve(projectRoot, config.tests.gBufferOutputDirectory, runId); await mkdir(output, { recursive: true });
  const built = await build({ absWorkingDir: projectRoot, entryPoints: { "gBuffer/worker": "tests/browser/gBuffer/worker.ts" }, outdir: ".tmp/.build/browserTests", bundle: true, format: "esm", platform: "browser", target: "es2022", metafile: true });
  const sources = [];
  for (const path of ["src/render/gpu/GBufferManager.ts", "src/render/gpu/RenderAttachmentLayout.ts", "src/render/gpu/WebGPUBackend.ts", "tests/browser/gBuffer/worker.ts", ".tmp/.build/browserTests/gBuffer/worker.js", "package-lock.json"]) sources.push({ path, sha256: createHash("sha256").update(await readFile(resolve(projectRoot, path))).digest("hex") });
  await writeFile(resolve(output, "testBuildMetadata.json"), `${JSON.stringify({ sources, metafile: built.metafile }, null, 2)}\n`);
  const report = { status: "running", scope: "GBuffer manager/attachment layout and six native outputs; full Scene forward/MRT and camera-motion integration pending", errors: [] };
  const host = await startServer("127.0.0.1", 0); let browser, watchdog;
  try {
    browser = await chromium.launch({ executablePath: config.tests.browserExecutable, headless: true });
    /** A host watchdog bounds a stalled native gate without driving its rendering work. */
    watchdog = setTimeout(() => { report.watchdogExpired = true; void browser.close(); }, config.tests.browserTimeoutMs);
    const page = await browser.newPage();
    /** Preserve real page errors separately from the GPU result. */
    page.on("pageerror", (error) => report.errors.push(error.message));
    /** Preserve native console validation failures. */
    page.on("console", (message) => { if (message.type() === "error") report.errors.push(message.text()); });
    await page.goto(`${host.url}/tests/browser/gBuffer/index.html`);
    report.actual = await page.evaluate(() => new Promise((resolveRun, rejectRun) => {
      const worker = new Worker("/testAssets/gBuffer/worker.js", { type: "module", name: "GBuffer manager hardware acceptance" });
      /** Wait for actual GPU readback or a concrete Worker failure. */
      worker.onmessage = (event) => { worker.terminate(); if (event.data.type === "failure") rejectRun(new Error(event.data.message)); else resolveRun(event.data.result); };
      /** A failed native module cannot look like a zero-error test. */
      worker.onerror = (event) => { worker.terminate(); rejectRun(new Error(event.message)); };
      worker.postMessage({ type: "run" });
    }));
    const actual = report.actual, adapter = actual.adapter, identity = `${adapter.vendor} ${adapter.architecture} ${adapter.device} ${adapter.description}`;
    assert.ok(identity.trim().length > 0); assert.equal(/swiftshader|software|warp/i.test(identity), false);
    assert.equal(actual.bytesPerSample, 32); assert.equal(actual.byteLength, 16 * 8 * 28); assert.equal(actual.stableResources, true); assert.equal(actual.stableTextureCount, 6);
    assert.equal(actual.failedResizePreserved, true); assert.equal(actual.atomicResize, true); assert.equal(actual.beforeSettle, 6); assert.equal(actual.remainingTextures, 0); assert.equal(actual.destroyed, true);
    assert.deepEqual(actual.rounds.map((round) => [round.width, round.height]), [[16, 8], [32, 16]]);
    for (const round of actual.rounds) {
      const pixels = round.pixels;
      const base = [0.18, 0.4, 0.7].map((value) => 1.055 * value ** (1 / 2.4) - 0.055); base.push(0.6);
      for (let i = 0; i < 4; i++) assert.ok(Math.abs(pixels[0].center[i] - base[i]) <= 1 / 255);
      for (const value of pixels[1].center) assert.ok(Math.abs(value - 1 / 3) <= 0.0003);
      for (let i = 0; i < 4; i++) assert.ok(Math.abs(pixels[2].center[i] - [0.25, 0.5, 0.04, 7 / 255][i]) <= 1 / 255);
      assert.equal(pixels[2].center[3] * 255, 7);
      for (let i = 0; i < 4; i++) assert.ok(Math.abs(pixels[3].center[i] - [0.1, 0.2, 0.3, 0][i]) <= 0.0003);
      assert.deepEqual(pixels[4].center, [0, 0]); assert.equal(pixels[5].center[0], 0.5);
    }
    assert.deepEqual(actual.errors, []); assert.deepEqual(report.errors, []); report.status = "passed";
  } catch (error) { report.status = "failed"; report.failure = error.stack ?? String(error); throw error; }
  finally {
    if (watchdog !== undefined) clearTimeout(watchdog);
    await writeFile(resolve(output, "results.json"), `${JSON.stringify(report, null, 2)}\n`);
    if (browser !== undefined) await browser.close(); await closeServer(host.server);
    process.stdout.write(`GBuffer acceptance: ${resolve(output, "results.json")}\n`);
  }
}

try { await main(process.argv[2] ?? "tools/projectConfig.json"); }
catch (error) { console.error(error); process.exitCode = 1; }
