import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright-core";
import { closeServer, projectRoot, readProjectConfig, startServer } from "./projectTools.mjs";

/**
 * Verify the built main-thread mathematical API without a legacy engine or rendering substitute.
 * @param {string} configPath Browser/watchdog and geographic evidence configuration.
 * @returns {Promise<void>} Actual browser ENU/HPR and Float64 placement checks.
 * @throws {Error} Build/API/numerical failure, with retained results.
 */
export async function main(configPath) {
  const config = await readProjectConfig(configPath);
  const runId = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const output = resolve(projectRoot, config.tests.geographicOutputDirectory, runId);
  await mkdir(output, { recursive: true });
  await writeFile(resolve(output, "buildMetadata.json"), await readFile(resolve(projectRoot, config.build.metadataPath)));
  const report = { status: "running", scope: "Main-thread fixed-frame mathematics; no model/GPU acceptance", errors: [] };
  const host = await startServer("127.0.0.1", 0); let browser; let watchdog;
  try {
    browser = await chromium.launch({ executablePath: config.tests.browserExecutable, headless: true });
    /** Test-host-only deadline for a failed module load or unresolved native browser call. */
    watchdog = setTimeout(() => { report.watchdogExpired = true; void browser.close(); }, config.tests.browserTimeoutMs);
    const page = await browser.newPage();
    /** Preserve failed main-module execution. */
    page.on("pageerror", (error) => report.errors.push(error.message));
    await page.goto(`${host.url}/tests/browser/geographic/index.html`);
    await page.waitForFunction(() => window.mapzeta !== undefined);
    report.actual = await page.evaluate(() => {
      const { Cartesian3, Ellipsoid, HeadingPitchRoll, Matrix4, Transforms } = window.mapzeta;
      const position = Cartesian3.fromDegrees(116.3913, 39.9075, 123.456, Ellipsoid.WGS84);
      const placement = new Matrix4();
      const sameResult = Transforms.eastNorthUpToFixedFrame(position, Ellipsoid.WGS84, placement) === placement;
      const storage = new Float64Array(16); Matrix4.pack(placement, storage);
      const copied = structuredClone(storage);
      const roundTrip = Matrix4.unpack(copied, 0, new Matrix4());
      const translated = Matrix4.getTranslation(roundTrip, new Cartesian3());
      const hpr = new HeadingPitchRoll(0, 0, 0);
      const identityHpr = Transforms.headingPitchRollToFixedFrame(position, hpr, Ellipsoid.WGS84);
      const result = { sameResult, sameMatrix: Matrix4.equals(placement, roundTrip), zeroHprMatchesEnu: Matrix4.equals(placement, identityHpr), height: Ellipsoid.WGS84.cartesianToCartographic(translated).height, translation: [translated.x, translated.y, translated.z], sourcePosition: [position.x, position.y, position.z], matrix: Array.from(copied) };
      document.querySelector("#result").textContent = JSON.stringify(result, null, 2);
      return result;
    });
    assert.equal(report.actual.sameResult, true); assert.equal(report.actual.sameMatrix, true);
    assert.equal(report.actual.zeroHprMatchesEnu, true);
    assert.deepEqual(report.actual.translation, report.actual.sourcePosition);
    assert.ok(Math.abs(report.actual.height - 123.456) < 1e-6);
    assert.deepEqual(report.errors, []); report.status = "passed";
  } catch (error) { report.status = "failed"; report.failure = error.stack ?? String(error); throw error; }
  finally {
    if (watchdog !== undefined) clearTimeout(watchdog);
    await writeFile(resolve(output, "results.json"), `${JSON.stringify(report, null, 2)}\n`);
    if (browser !== undefined) await browser.close(); await closeServer(host.server);
    process.stdout.write(`Geographic acceptance: ${resolve(output, "results.json")}\n`);
  }
}

try { await main(process.argv[2] ?? "tools/projectConfig.json"); }
catch (error) { console.error(error); process.exitCode = 1; }
