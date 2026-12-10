import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { chromium } from "playwright-core";
import { closeServer, projectRoot, readProjectConfig, startServer } from "./projectTools.mjs";

/**
 * Verify the real built entries in a local Chrome instance at explicit functional-fixture resolution.
 * Modification: Codex,2026-11-01 — bind test-runner sources and mutate caller clearColor after create to verify actual entry capture and presented pixels.
 * @param {string} configPath Browser executable, bounded timeout and evidence directory.
 * @returns {Promise<void>} Successful functional checks; no FPS or performance acceptance is produced.
 * @throws {Error} A browser, GPU, lifecycle or assertion failure, after preserving evidence.
 */
export async function main(configPath) {
  const config = await readProjectConfig(configPath);
  const runId = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const output = resolve(projectRoot, config.tests.browserOutputDirectory, runId);
  await mkdir(output, { recursive: true });
  const manifest = JSON.parse(await readFile(resolve(projectRoot, config.build.metadataPath), "utf8"));
  await writeFile(resolve(output, "buildMetadata.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  const sources=[];for(const path of ["tools/runBrowserSmoke.mjs","tests/browser/framework.html",configPath,"package-lock.json"])sources.push({path,sha256:createHash("sha256").update(await readFile(resolve(projectRoot,path))).digest("hex")});
  await writeFile(resolve(output,"testBuildMetadata.json"),JSON.stringify({sources},null,2)+"\n");
  const report = { status: "running", scope: "Framework functionality only, 320x180 fixture, no performance acceptance", browser: "", checks: [], workerUrls: [], closedWorkers: 0, errors: [], expectedStartupErrors: [] };
  const host = await startServer("127.0.0.1", 0);
  let browser;
  let deadline;
  let phase = "normal";
  try {
    browser = await chromium.launch({ executablePath: config.tests.browserExecutable, headless: true, timeout: config.tests.browserTimeoutMs });
    /** Bound even an unresolved browser evaluate/Worker initialization; this timer belongs only to the test host. */
    deadline = setTimeout(() => {
      report.watchdogExpired = true;
      void browser.close();
    }, config.tests.browserTimeoutMs);
    report.browser = browser.version();
    const page = await browser.newPage({ viewport: { width: 640, height: 480 }, deviceScaleFactor: 1 });
    page.setDefaultTimeout(config.tests.browserTimeoutMs);
    /** Record native browser errors separately from the intentional startup-failure test. */
    page.on("pageerror", (error) => {
      if (phase === "expectedStartupFailure") report.expectedStartupErrors.push(error.message);
      else report.errors.push(error.message);
    });
    /** Capture console errors; ordinary text output is not a test failure. */
    page.on("console", (message) => {
      if (message.type() !== "error") return;
      if (phase === "expectedStartupFailure") report.expectedStartupErrors.push(message.text());
      else report.errors.push(message.text());
    });
    /** Track the actual dedicated Worker targets and their eventual closure. */
    page.on("worker", (worker) => {
      report.workerUrls.push(worker.url());
      /** Observe worker lifecycle through the browser, not a product-side fake counter. */
      worker.on("close", () => { report.closedWorkers += 1; });
    });
    const cdp = await browser.newBrowserCDPSession();
    report.browserGpu = await cdp.send("SystemInfo.getInfo");
    await page.goto(`${host.url}/tests/browser/framework.html`);
    await page.waitForFunction(() => window.mapzeta !== undefined);

    /** Exercise the real mathematical package exported by the built public module. */
    const position = await page.evaluate(() => {
      const point = window.mapzeta.Cartesian3.fromDegrees(0, 0, 0);
      return [point.x, point.y, point.z];
    });
    assert.deepEqual(position, [6378137, 0, 0]);
    report.checks.push({ name: "core package integration", passed: true });

    /** Initialize actual OffscreenCanvas and both production Worker entries. */
    report.initial = await page.evaluate(async () => {
      const clearColor=[0.125,0.25,0.5,1];
      const creating=window.mapzeta.Viewer.create("stage", { globe: false, width: 320, height: 180, pixelRatio: 1, clearColor });
      // The original caller owns this array;entry capture must preserve the requested first-frame color.
      clearColor[0]=.875;clearColor[1]=.75;clearColor[2]=.25;
      window.viewer = await creating;
      window.viewer.addEventListener("error", (event) => window.renderErrors.push(event.message));
      return window.viewer.inspect();
    });
    assert.equal(report.initial.resourceConnected, true);
    assert.equal(report.initial.running, true);
    assert.deepEqual(report.initial.backgroundColor,[.125,.25,.5,1]);
    assert.deepEqual([report.initial.width, report.initial.height], [320, 180]);
    await page.waitForTimeout(200);
    report.stationary = await page.evaluate(() => window.viewer.inspect());
    assert.ok(report.stationary.frameSerial > report.initial.frameSerial);
    report.checks.push({ name: "real workers and continuing stationary submissions", passed: true });

    /** Read the presented HTML canvas through a test-only 2D probe; the renderer remains WebGPU. */
    report.pixel = await page.evaluate(() => {
      const probe = document.createElement("canvas");
      probe.width = 1;
      probe.height = 1;
      const context = probe.getContext("2d");
      context.drawImage(window.viewer.canvas, 0, 0, 1, 1);
      return Array.from(context.getImageData(0, 0, 1, 1).data);
    });
    assert.ok(Math.abs(report.pixel[0] - 32) <= 2 && Math.abs(report.pixel[1] - 64) <= 2 && Math.abs(report.pixel[2] - 128) <= 2 && report.pixel[3] === 255, `Unexpected presented pixel: ${report.pixel}`);
    await page.screenshot({ path: resolve(output, "framework.png") });
    report.checks.push({ name: "presented clear pixel", passed: true });

    report.resized = await page.evaluate(() => window.viewer.resize(256, 144, 2));
    assert.deepEqual([report.resized.width, report.resized.height], [512, 288]);
    /** These are deliberate invalid API requests, not uncaptured GPU errors. */
    report.rejectedSizes = await page.evaluate(async () => {
      const failures = [];
      try { await window.viewer.resize(0, 144); } catch (error) { failures.push(error.message); }
      try { await window.viewer.resize(1000000000, 144, 1); } catch (error) { failures.push(error.message); }
      return { failures, state: await window.viewer.inspect() };
    });
    assert.equal(report.rejectedSizes.failures.length, 2);
    assert.deepEqual([report.rejectedSizes.state.width, report.rejectedSizes.state.height], [512, 288]);
    assert.equal(report.rejectedSizes.state.running, true);
    assert.deepEqual(report.rejectedSizes.state.camera, report.resized.camera);
    report.checks.push({ name: "physical resize and rejected-size recovery", passed: true });

    report.destroyed = await page.evaluate(async () => {
      const first = window.viewer.destroy();
      const second = window.viewer.destroy();
      const samePromise = first === second;
      await first;
      let rejected = false;
      try { await window.viewer.inspect(); } catch { rejected = true; }
      return { samePromise, rejected, canvases: document.querySelectorAll("#stage canvas").length };
    });
    assert.deepEqual(report.destroyed, { samePromise: true, rejected: true, canvases: 0 });
    report.checks.push({ name: "idempotent disposal and closed-handle rejection", passed: true });

    /** Invalid URL parsing must not leave an appended canvas or partially constructed viewer. */
    const invalidUrl = await page.evaluate(async () => {
      let rejected = false;
      try { await window.mapzeta.Viewer.create("stage", { globe: false, workerBaseUrl: "http://[" }); } catch { rejected = true; }
      return { rejected, canvases: document.querySelectorAll("#stage canvas").length };
    });
    assert.deepEqual(invalidUrl, { rejected: true, canvases: 0 });

    phase = "expectedStartupFailure";
    /** Exercise a real Worker-load failure instead of mocking the startup protocol. */
    const startupFailure = await page.evaluate(async () => {
      let rejected = false;
      try { await window.mapzeta.Viewer.create("stage", { globe: false, workerBaseUrl: "/missingWorkers/" }); } catch { rejected = true; }
      return { rejected, canvases: document.querySelectorAll("#stage canvas").length };
    });
    assert.deepEqual(startupFailure, { rejected: true, canvases: 0 });
    await page.waitForTimeout(100);
    phase = "normal";
    report.checks.push({ name: "startup failure releases partial ownership", passed: true });

    report.recreated = await page.evaluate(async () => {
      window.viewer = await window.mapzeta.Viewer.create("stage", { globe: false, width: 160, height: 90, pixelRatio: 1 });
      window.viewer.addEventListener("error", (event) => window.renderErrors.push(event.message));
      const state = await window.viewer.inspect();
      await window.viewer.destroy();
      return state;
    });
    assert.equal(report.recreated.resourceConnected, true);
    await page.waitForTimeout(100);
    report.renderErrors = await page.evaluate(() => window.renderErrors);
    assert.deepEqual(report.renderErrors, []);
    assert.deepEqual(report.errors, []);
    assert.ok(report.closedWorkers >= 4);
    report.checks.push({ name: "recreation, native worker closure and no unexpected errors", passed: true });
    report.status = "passed";
  } catch (error) {
    report.status = "failed";
    report.failure = error.stack ?? String(error);
    throw error;
  } finally {
    if (deadline !== undefined) clearTimeout(deadline);
    await writeFile(resolve(output, "results.json"), `${JSON.stringify(report, null, 2)}\n`);
    if (browser !== undefined) await browser.close();
    await closeServer(host.server);
    process.stdout.write(`Framework browser result: ${resolve(output, "results.json")}\n`);
  }
}

try {
  await main(process.argv[2] ?? "tools/projectConfig.json");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
