import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { closeServer, projectRoot, readProjectConfig, startServer } from "./projectTools.mjs";

/**
 * Check the actual three-queue binding through built Workers and presented GPU pixels.
 * @param {string} configPath Browser executable, watchdog and retained output settings.
 * @returns {Promise<void>} Completion of functional assertions, without a performance claim.
 * @throws {Error} Failed product assertion or native browser failure, after retaining results.
 */
export async function main(configPath) {
  const config = await readProjectConfig(configPath);
  const runId = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const output = resolve(projectRoot, config.tests.frameTaskOutputDirectory, runId);
  await mkdir(output, { recursive: true });
  await build({ absWorkingDir: projectRoot, entryPoints: ["tests/browser/frameTasks/counterModule.ts"], outdir: ".tmp/.build/browserTests", bundle: true, format: "esm", platform: "browser", target: "es2022" });
  await writeFile(resolve(output, "buildMetadata.json"), await readFile(resolve(projectRoot, config.build.metadataPath)));
  const report = { status: "running", scope: "Three task queues; 320x180 functional fixture, not performance acceptance", checks: [], errors: [] };
  const host = await startServer("127.0.0.1", 0);
  let browser;
  let watchdog;
  try {
    browser = await chromium.launch({ executablePath: config.tests.browserExecutable, headless: true });
    /** Bound unresolved native Worker startup or task acknowledgement in the test host only. */
    watchdog = setTimeout(() => { report.watchdogExpired = true; void browser.close(); }, config.tests.browserTimeoutMs);
    report.browser = browser.version();
    const page = await browser.newPage({ viewport: { width: 640, height: 480 }, deviceScaleFactor: 1 });
    /** Retain uncaught native/page failures instead of silently accepting missing task execution. */
    page.on("pageerror", (error) => report.errors.push(error.message));
    /** Record errors from the actual WebGPU/Worker console. */
    page.on("console", (message) => { if (message.type() === "error") report.errors.push(message.text()); });
    await page.goto(`${host.url}/tests/browser/frameTasks/index.html`);
    await page.waitForFunction(() => window.mapzeta !== undefined);
    report.initial = await page.evaluate(async () => {
      window.viewer = await window.mapzeta.Viewer.create("stage", { globe: false, width: 320, height: 180, pixelRatio: 1, clearColor: [0, 0, 0, 1], workerTaskModules: [{ moduleId: "counter", version: "1", url: "/testAssets/counterModule.js" }] });
      window.viewer.addEventListener("error", (event) => window.taskErrors.push(event.message));
      return window.viewer.inspect();
    });
    assert.equal(report.initial.frameTasks.workerCount, 0);
    assert.equal(report.initial.frameTasks.mainNotificationCount, 0);
    assert.equal(report.initial.frameTasks.systemCount, 1);

    report.registered = await page.evaluate(async () => {
      window.mainCalls = [];
      window.sameScene = true;
      const reference = { moduleId: "counter", version: "1", options: { channel: "red", increment: 0.001 } };
      const registration = window.viewer.scene.frameTasks.addWorkerTask(reference);
      reference.options.increment = 0.5;
      window.workerTaskId = await registration;
      await window.viewer.scene.frameTasks.enqueueWorkerCommand({ moduleId: "counter", version: "1", options: { channel: "green", increment: 0.25 } });
      window.mainTaskId = window.viewer.scene.frameTasks.addMainTask((scene, timestamp) => { window.sameScene &&= scene === window.viewer.scene; window.mainCalls.push(timestamp); });
      return { startedAt: performance.now(), snapshot: await window.viewer.inspect() };
    });
    await page.waitForTimeout(1200);
    report.active = await page.evaluate(async () => ({ elapsed: performance.now() - window.mainCalls[0], mainCalls: window.mainCalls, sameScene: window.sameScene, snapshot: await window.viewer.inspect() }));
    const workerRuns = Math.round(report.active.snapshot.backgroundColor[0] / 0.001);
    assert.ok(workerRuns >= 4 && workerRuns <= Math.ceil((report.active.elapsed + 100) * 60 / 1000) + 4, `Unexpected Worker task cadence/captured options: ${workerRuns}`);
    assert.equal(report.active.snapshot.backgroundColor[1], 0.25);
    assert.equal(report.active.snapshot.frameTasks.workerCount, 1);
    assert.equal(report.active.snapshot.frameTasks.mainNotificationCount, 1);
    assert.equal(report.active.sameScene, true);
    assert.ok(report.active.mainCalls.length >= 2 && report.active.mainCalls.length <= 20);
    report.workerRuns = workerRuns;
    report.checks.push({ name: "real Worker tasks, captured options, once and local callbacks", passed: true });

    report.cancelled = await page.evaluate(async () => {
      await window.viewer.scene.frameTasks.removeWorkerTask(window.workerTaskId);
      window.viewer.scene.frameTasks.removeMainTask(window.mainTaskId);
      return { count: window.mainCalls.length, snapshot: await window.viewer.inspect() };
    });
    await page.waitForTimeout(180);
    report.afterCancel = await page.evaluate(async () => ({ count: window.mainCalls.length, snapshot: await window.viewer.inspect() }));
    assert.equal(report.afterCancel.count, report.cancelled.count);
    assert.deepEqual(report.afterCancel.snapshot.backgroundColor, report.cancelled.snapshot.backgroundColor);
    assert.equal(report.afterCancel.snapshot.frameTasks.workerCount, 0);
    assert.equal(report.afterCancel.snapshot.frameTasks.mainNotificationCount, 0);
    assert.ok(report.afterCancel.snapshot.frameSerial > report.cancelled.snapshot.frameSerial);
    report.checks.push({ name: "cancellation stops tasks while stationary new frames continue", passed: true });

    report.pixel = await page.evaluate(() => {
      const probe = document.createElement("canvas"); probe.width = 1; probe.height = 1;
      const context = probe.getContext("2d"); context.drawImage(window.viewer.canvas, 0, 0, 1, 1);
      return Array.from(context.getImageData(0, 0, 1, 1).data);
    });
    assert.ok(Math.abs(report.pixel[0] - report.afterCancel.snapshot.backgroundColor[0] * 255) <= 2);
    assert.ok(Math.abs(report.pixel[1] - 64) <= 2);
    await page.screenshot({ path: resolve(output, "frameTasks.png") });
    report.checks.push({ name: "Worker task changes reach real WebGPU presented pixels", passed: true });

    report.rejected = await page.evaluate(async () => {
      const failures = [];
      try { await window.viewer.scene.frameTasks.addWorkerTask({ moduleId: "missing", version: "1", options: {} }); } catch (error) { failures.push(error.message); }
      try { await window.viewer.scene.frameTasks.addWorkerTask({ moduleId: "counter", version: "1", options: { callback() {} } }); } catch (error) { failures.push(error.message); }
      return { failures, snapshot: await window.viewer.inspect() };
    });
    assert.equal(report.rejected.failures.length, 2);
    assert.equal(report.rejected.snapshot.running, true);
    report.checks.push({ name: "missing module and noncloneable function rejected without corrupting transport", passed: true });

    report.once = await page.evaluate(async () => {
      window.onceCount = 0;
      window.viewer.scene.frameTasks.enqueueMainCommand(() => { window.onceCount++; });
    });
    await page.waitForFunction(() => window.onceCount === 1);
    await page.waitForTimeout(120);
    report.once = await page.evaluate(async () => ({ count: window.onceCount, snapshot: await window.viewer.inspect() }));
    assert.equal(report.once.count, 1);
    assert.equal(report.once.snapshot.frameTasks.mainNotificationCount, 0);
    report.checks.push({ name: "main one-shot command automatically unsubscribes", passed: true });

    report.recreated = await page.evaluate(async () => {
      window.oldScene = window.viewer.scene;
      window.viewer.scene.frameTasks.addMainTask(() => { throw new Error("disposed callback executed"); });
      await window.viewer.destroy();
      let closed = false;
      try { window.oldScene.frameTasks.addMainTask(() => {}); } catch { closed = true; }
      window.viewer = await window.mapzeta.Viewer.create("stage", { globe: false, width: 320, height: 180, pixelRatio: 1 });
      const snapshot = await window.viewer.inspect();
      await window.viewer.destroy();
      return { closed, sameScene: window.viewer.scene === window.oldScene, snapshot, errors: window.taskErrors };
    });
    assert.equal(report.recreated.closed, true);
    assert.equal(report.recreated.sameScene, false);
    assert.equal(report.recreated.snapshot.frameTasks.workerCount, 0);
    assert.equal(report.recreated.snapshot.frameTasks.mainNotificationCount, 0);
    assert.deepEqual(report.recreated.errors, []);
    assert.deepEqual(report.errors, []);
    report.checks.push({ name: "destroy cancels callbacks; old Scene cannot affect recreated owner", passed: true });
    report.status = "passed";
  } catch (error) {
    report.status = "failed"; report.failure = error.stack ?? String(error); throw error;
  } finally {
    if (watchdog !== undefined) clearTimeout(watchdog);
    await writeFile(resolve(output, "results.json"), `${JSON.stringify(report, null, 2)}\n`);
    if (browser !== undefined) await browser.close();
    await closeServer(host.server);
    process.stdout.write(`Frame task acceptance: ${resolve(output, "results.json")}\n`);
  }
}

try { await main(process.argv[2] ?? "tools/projectConfig.json"); }
catch (error) { console.error(error); process.exitCode = 1; }
