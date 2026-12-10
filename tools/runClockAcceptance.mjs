import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright-core";
import { closeServer, projectRoot, readProjectConfig, startServer } from "./projectTools.mjs";

/**
 * Check native scene time and ordered manual operations through actual built Workers.
 * @param {string} configPath Browser timeout and retained output settings.
 * @returns {Promise<void>} Functionality and lifecycle acceptance, not a performance measurement.
 * @throws {Error} A failed assertion or native Worker/GPU error after retaining evidence.
 */
export async function main(configPath) {
  const config = await readProjectConfig(configPath);
  const runId = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const output = resolve(projectRoot, config.tests.clockOutputDirectory, runId);
  await mkdir(output, { recursive: true });
  await writeFile(resolve(output, "buildMetadata.json"), await readFile(resolve(projectRoot, config.build.metadataPath)));
  const report = { status: "running", scope: "Native Clock in Scene Worker; small GPU fixture, no performance acceptance", checks: [], errors: [] };
  const host = await startServer("127.0.0.1", 0); let browser; let watchdog;
  try {
    browser = await chromium.launch({ executablePath: config.tests.browserExecutable, headless: true });
    /** Bound native startup/response failures solely from the test host. */
    watchdog = setTimeout(() => { report.watchdogExpired = true; void browser.close(); }, config.tests.browserTimeoutMs);
    const page = await browser.newPage({ viewport: { width: 640, height: 480 }, deviceScaleFactor: 1 });
    /** Preserve uncaught application/Worker failures. */
    page.on("pageerror", (error) => report.errors.push(error.message));
    /** Preserve uncaptured native WebGPU errors. */
    page.on("console", (message) => { if (message.type() === "error") report.errors.push(message.text()); });
    await page.goto(`${host.url}/tests/browser/clock/index.html`);
    await page.waitForFunction(() => window.mapzeta !== undefined);
    report.initial = await page.evaluate(async () => {
      window.startDate = window.mapzeta.JulianDate.fromIso8601("2026-10-09T00:00:00Z");
      window.viewer = await window.mapzeta.Viewer.create("stage", { globe: false, width: 320, height: 180, pixelRatio: 1, clock: { currentTime: window.startDate, shouldAnimate: false, clockStep: window.mapzeta.ClockStep.TICK_DEPENDENT } });
      window.viewer.addEventListener("error", (event) => window.renderErrors.push(event.message));
      await window.viewer.configureRenderLoop({ enabled: false, targetFrameRate: 240 });
      return window.viewer.inspect();
    });
    report.ticks = await page.evaluate(async () => {
      await window.viewer.clock.configure({ shouldAnimate: true, multiplier: 2 });
      const first = await window.viewer.clock.tick();
      await window.viewer.clock.configure({ multiplier: 3 });
      const second = await window.viewer.clock.tick();
      return { offsets: [window.mapzeta.JulianDate.secondsDifference(first, window.startDate), window.mapzeta.JulianDate.secondsDifference(second, window.startDate)], nativeDates: first instanceof window.mapzeta.JulianDate && second instanceof window.mapzeta.JulianDate, snapshot: await window.viewer.inspect() };
    });
    assert.deepEqual(report.ticks.offsets, [2, 5]); assert.equal(report.ticks.nativeDates, true);
    assert.equal(report.ticks.snapshot.frameSerial, report.initial.frameSerial);
    report.checks.push({ name: "manual ticks preserve ordered native results without submitting a frame", passed: true });

    report.precision = await page.evaluate(async () => {
      const value = window.mapzeta.JulianDate.clone(window.startDate); value.secondsOfDay += 0.00001;
      await window.viewer.clock.configure({ currentTime: value, shouldAnimate: false });
      return { expected: value.secondsOfDay, actual: window.viewer.clock.getSnapshot().currentTime.secondsOfDay };
    });
    assert.equal(report.precision.actual, report.precision.expected);
    report.checks.push({ name: "TAI precision crosses the real wire without an ISO conversion", passed: true });

    report.rejected = await page.evaluate(async () => {
      const before = window.viewer.clock.getSnapshot(); let rejected = false;
      try { await window.viewer.clock.configure({ multiplier: Infinity }); } catch { rejected = true; }
      return { rejected, before, after: window.viewer.clock.getSnapshot() };
    });
    assert.equal(report.rejected.rejected, true); assert.deepEqual(report.rejected.after, report.rejected.before);
    report.checks.push({ name: "invalid clock configuration preserves admitted state", passed: true });

    report.resume = await page.evaluate(async () => {
      await window.viewer.clock.configure({ currentTime: window.startDate, multiplier: 1, shouldAnimate: true });
      return window.viewer.configureRenderLoop({ enabled: true, targetFrameRate: 60 });
    });
    await page.waitForTimeout(200);
    report.animated = await page.evaluate(() => window.viewer.configureRenderLoop({ enabled: false, targetFrameRate: 60 }));
    const submitted = report.animated.frameSerial - report.resume.frameSerial;
    const tickCount = report.animated.clock.tickCount - report.resume.clock.tickCount;
    assert.ok(submitted > 0); assert.equal(tickCount, submitted);
    report.checks.push({ name: "exactly one native Clock tick per admitted rendered frame", passed: true });

    report.destroyed = await page.evaluate(async () => {
      const oldClock = window.viewer.clock; await window.viewer.destroy(); let closed = false;
      try { await oldClock.tick(); } catch { closed = true; }
      window.viewer = await window.mapzeta.Viewer.create("stage", { globe: false, width: 320, height: 180, pixelRatio: 1 });
      const differentOwner = oldClock !== window.viewer.clock; await window.viewer.destroy();
      return { closed, differentOwner, errors: window.renderErrors };
    });
    assert.equal(report.destroyed.closed, true); assert.equal(report.destroyed.differentOwner, true);
    assert.deepEqual(report.destroyed.errors, []); assert.deepEqual(report.errors, []);
    report.checks.push({ name: "old Clock handle cannot operate a recreated Scene", passed: true });
    report.status = "passed";
  } catch (error) { report.status = "failed"; report.failure = error.stack ?? String(error); throw error; }
  finally {
    if (watchdog !== undefined) clearTimeout(watchdog);
    await writeFile(resolve(output, "results.json"), `${JSON.stringify(report, null, 2)}\n`);
    if (browser !== undefined) await browser.close(); await closeServer(host.server);
    process.stdout.write(`Clock acceptance: ${resolve(output, "results.json")}\n`);
  }
}

try { await main(process.argv[2] ?? "tools/projectConfig.json"); }
catch (error) { console.error(error); process.exitCode = 1; }
