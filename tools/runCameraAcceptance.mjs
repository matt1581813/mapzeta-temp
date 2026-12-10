import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright-core";
import { closeServer, projectRoot, readProjectConfig, startServer } from "./projectTools.mjs";

/**
 * Exercise actual Worker Camera commands, projection changes, resize and closed-handle ownership.
 * @param {string} configPath Browser/watchdog and evidence output configuration.
 * @returns {Promise<void>} API/math integration acceptance; no scene-content or FPS claim.
 * @throws {Error} Product/native assertion failure after retaining exact build/results.
 */
export async function main(configPath) {
  const config = await readProjectConfig(configPath); const runId = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const output = resolve(projectRoot, config.tests.cameraOutputDirectory, runId); await mkdir(output, { recursive: true });
  await writeFile(resolve(output, "buildMetadata.json"), await readFile(resolve(projectRoot, config.build.metadataPath)));
  const report = { status: "running", scope: "Worker Camera/FrameView foundation; 320x180 clear fixture, no model/globe or performance acceptance", checks: [], errors: [] };
  const host = await startServer("127.0.0.1", 0); let browser; let watchdog;
  try {
    browser = await chromium.launch({ executablePath: config.tests.browserExecutable, headless: true });
    /** Test-host-only watchdog for unresolved native Worker operations. */
    watchdog = setTimeout(() => { report.watchdogExpired = true; void browser.close(); }, config.tests.browserTimeoutMs);
    const page = await browser.newPage({ viewport: { width: 640, height: 480 }, deviceScaleFactor: 1 });
    /** Record actual application/Worker execution failures. */
    page.on("pageerror", (error) => report.errors.push(error.message));
    /** Preserve native WebGPU error output. */
    page.on("console", (message) => { if (message.type() === "error") report.errors.push(message.text()); });
    await page.goto(`${host.url}/tests/browser/camera/index.html`); await page.waitForFunction(() => window.mapzeta !== undefined);
    report.initial = await page.evaluate(async () => {
      window.viewer = await window.mapzeta.Viewer.create("stage", { globe: false, width: 320, height: 180, pixelRatio: 1 });
      window.viewer.addEventListener("error", (event) => window.renderErrors.push(event.message)); return window.viewer.inspect();
    });
    report.pose = await page.evaluate(async () => {
      const point = window.mapzeta.Cartesian3.fromDegrees(-117.16, 32.71, 12345.678);
      const expected = [point.x, point.y, point.z];
      const pending = window.viewer.camera.setView({ destination: point, orientation: { heading: 0.3, pitch: -0.7, roll: 0.1 } });
      point.x += 1000; // Native postMessage must already have captured the admitted caller value.
      const result = await pending;
      return { expected, result, mirror: window.viewer.camera.getSnapshot() };
    });
    assert.deepEqual(report.pose.result.position, report.pose.expected); assert.deepEqual(report.pose.mirror, report.pose.result);
    assert.ok(Math.abs(report.pose.result.heading - 0.3) < 1e-6); assert.ok(Math.abs(report.pose.result.pitch + 0.7) < 1e-6); assert.ok(Math.abs(report.pose.result.roll - 0.1) < 1e-6);
    report.checks.push({ name: "real Worker ECEF and HPR commands update the dedicated Camera mirror", passed: true });
    report.projection = await page.evaluate(async () => {
      await window.viewer.camera.setProjection({ kind: "orthographic", width: 1000, near: 1, far: 1001 });
      const resized = await window.viewer.resize(256, 144, 2); return { resized, camera: window.viewer.camera.getSnapshot() };
    });
    assert.equal(report.projection.camera.projection.kind, "orthographic"); assert.equal(report.projection.camera.depthConvention, "reverse-z-finite-orthographic");
    assert.equal(report.projection.camera.aspectRatio, 512 / 288);
    assert.deepEqual([report.projection.resized.width, report.projection.resized.height], [512, 288]);
    report.checks.push({ name: "orthographic Reverse-Z and physical resize update the same View owner", passed: true });
    report.invalid = await page.evaluate(async () => {
      const before = window.viewer.camera.getSnapshot(); let rejected = false;
      try { await window.viewer.camera.setView({ orientation: { direction: { x: 1, y: 0, z: 0 }, up: { x: 1, y: 0, z: 0 } } }); } catch { rejected = true; }
      return { rejected, before, after: (await window.viewer.inspect()).camera };
    });
    assert.equal(report.invalid.rejected, true); assert.deepEqual(report.invalid.after, report.invalid.before);
    report.checks.push({ name: "invalid orientation is rejected before changing Camera state", passed: true });
    await page.waitForTimeout(120); report.stationary = await page.evaluate(() => window.viewer.inspect());
    assert.ok(report.stationary.frameSerial > report.projection.resized.frameSerial);
    report.destroyed = await page.evaluate(async () => {
      const oldCamera = window.viewer.camera; await window.viewer.destroy(); let closed = false;
      try { await oldCamera.setView({}); } catch { closed = true; }
      window.viewer = await window.mapzeta.Viewer.create("stage", { globe: false, width: 160, height: 90, pixelRatio: 1 });
      const different = oldCamera !== window.viewer.camera; await window.viewer.destroy(); return { closed, different, errors: window.renderErrors };
    });
    assert.equal(report.destroyed.closed, true); assert.equal(report.destroyed.different, true);
    assert.deepEqual(report.destroyed.errors, []); assert.deepEqual(report.errors, []);
    report.checks.push({ name: "stationary real frames continue and old Camera cannot operate a new Viewer", passed: true });
    report.status = "passed";
  } catch (error) { report.status = "failed"; report.failure = error.stack ?? String(error); throw error; }
  finally {
    if (watchdog !== undefined) clearTimeout(watchdog);
    await writeFile(resolve(output, "results.json"), `${JSON.stringify(report, null, 2)}\n`);
    if (browser !== undefined) await browser.close(); await closeServer(host.server);
    process.stdout.write(`Camera acceptance: ${resolve(output, "results.json")}\n`);
  }
}

try { await main(process.argv[2] ?? "tools/projectConfig.json"); }
catch (error) { console.error(error); process.exitCode = 1; }
