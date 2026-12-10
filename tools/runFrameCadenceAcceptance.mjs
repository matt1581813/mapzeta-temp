import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright-core";
import { closeServer, projectRoot, readProjectConfig, startServer } from "./projectTools.mjs";

/**
 * Verify the migrated cap and explicit pause/restart through real native Worker rAF and GPU submits.
 * @param {string} configPath Browser/watchdog and retained evidence configuration.
 * @returns {Promise<void>} Functional checks, without full-resolution performance acceptance.
 * @throws {Error} Failed assertions/native errors, after preserving the exact build and results.
 */
export async function main(configPath) {
  const config = await readProjectConfig(configPath);
  const runId = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const output = resolve(projectRoot, config.tests.frameCadenceOutputDirectory, runId);
  await mkdir(output, { recursive: true });
  await writeFile(resolve(output, "buildMetadata.json"), await readFile(resolve(projectRoot, config.build.metadataPath)));
  const report = { status: "running", scope: "Native Worker rAF and limiting; 320x180 functional fixture, not performance acceptance", checks: [], errors: [] };
  const host = await startServer("127.0.0.1", 0);
  let browser; let watchdog;
  try {
    browser = await chromium.launch({ executablePath: config.tests.browserExecutable, headless: true });
    /** Test-host-only watchdog; never drives the renderer. */
    watchdog = setTimeout(() => { report.watchdogExpired = true; void browser.close(); }, config.tests.browserTimeoutMs);
    report.browser = browser.version();
    const page = await browser.newPage({ viewport: { width: 640, height: 480 }, deviceScaleFactor: 1 });
    /** Preserve actual browser and Worker faults. */
    page.on("pageerror", (error) => report.errors.push(error.message));
    /** Capture WebGPU console errors without treating normal logging as failures. */
    page.on("console", (message) => { if (message.type() === "error") report.errors.push(message.text()); });
    await page.goto(`${host.url}/tests/browser/frameCadence/index.html`);
    await page.waitForFunction(() => window.mapzeta !== undefined);
    report.initial = await page.evaluate(async () => {
      window.viewer = await window.mapzeta.Viewer.create("stage", { globe: false, width: 320, height: 180, pixelRatio: 1, rendering: { targetFrameRate: 240 } });
      window.viewer.addEventListener("error", (event) => window.renderErrors.push(event.message));
      return window.viewer.inspect();
    });
    assert.equal(report.initial.running, true); assert.equal(report.initial.targetFrameRate, 240);
    report.paused = await page.evaluate(() => window.viewer.configureRenderLoop({ enabled: false, targetFrameRate: 60 }));
    await page.waitForTimeout(120);
    report.afterPause = await page.evaluate(() => window.viewer.inspect());
    assert.equal(report.paused.running, false);
    assert.equal(report.afterPause.frameSerial, report.paused.frameSerial);
    report.checks.push({ name: "explicit stop cancels native work without a timer fallback", passed: true });

    report.restarted = await page.evaluate(async () => ({ time: performance.now(), snapshot: await window.viewer.configureRenderLoop({ enabled: true, targetFrameRate: 60 }) }));
    await page.waitForTimeout(400);
    report.capped = await page.evaluate(async () => ({ time: performance.now(), snapshot: await window.viewer.inspect() }));
    const frames = report.capped.snapshot.frameSerial - report.restarted.snapshot.frameSerial;
    assert.ok(frames > 0 && frames <= Math.ceil((report.capped.time - report.restarted.time) * 60 / 1000) + 2);
    assert.equal(report.capped.snapshot.running, true);
    assert.equal(report.capped.snapshot.targetFrameRate, 60);
    report.checks.push({ name: "restart anchors at actual rAF time and caps accepted submissions", passed: true });

    report.rejected = await page.evaluate(async () => {
      let rejected = false;
      try { await window.viewer.configureRenderLoop({ enabled: true, targetFrameRate: 0 }); } catch { rejected = true; }
      return { rejected, snapshot: await window.viewer.inspect() };
    });
    assert.equal(report.rejected.rejected, true); assert.equal(report.rejected.snapshot.targetFrameRate, 60);
    report.checks.push({ name: "invalid configuration leaves the active loop unchanged", passed: true });

    report.unlimited = await page.evaluate(() => window.viewer.configureRenderLoop({ enabled: true, targetFrameRate: null }));
    await page.waitForTimeout(120);
    report.stationary = await page.evaluate(() => window.viewer.inspect());
    assert.equal(report.stationary.targetFrameRate, null);
    assert.ok(report.stationary.frameSerial > report.unlimited.frameSerial);
    await page.screenshot({ path: resolve(output, "frameCadence.png") });
    await page.evaluate(async () => { await window.viewer.configureRenderLoop({ enabled: false, targetFrameRate: 240 }); await window.viewer.destroy(); });
    assert.equal(await page.locator("#stage canvas").count(), 0);
    report.renderErrors = await page.evaluate(() => window.renderErrors);
    assert.deepEqual(report.errors, []); assert.deepEqual(report.renderErrors, []);
    report.checks.push({ name: "uncapped stationary new frames and disposal while stopped", passed: true });
    report.status = "passed";
  } catch (error) {
    report.status = "failed"; report.failure = error.stack ?? String(error); throw error;
  } finally {
    if (watchdog !== undefined) clearTimeout(watchdog);
    await writeFile(resolve(output, "results.json"), `${JSON.stringify(report, null, 2)}\n`);
    if (browser !== undefined) await browser.close();
    await closeServer(host.server);
    process.stdout.write(`Frame cadence acceptance: ${resolve(output, "results.json")}\n`);
  }
}

try { await main(process.argv[2] ?? "tools/projectConfig.json"); }
catch (error) { console.error(error); process.exitCode = 1; }
