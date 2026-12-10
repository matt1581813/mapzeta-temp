// Adapted original quality acceptance (Cesium,Apache-2.0);source/metrics/thresholds frozen in temporalQuality/reference.
/* global OffscreenCanvas, ImageData */
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath, URL } from "node:url";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import process from "node:process";
import console from "node:console";
import { chromium } from "playwright-core";
import { startTemporalQualityTestServer as startMinimalGltfTestServer,waitTemporalReady } from "./temporalQualitySupport.mjs";
import {projectRoot} from "./projectTools.mjs";


/** Computes independent spatial coverage and error from a 4x real-renderer reference.
 * @param {number[]} actual Linear HDR red output. @param {number[]} reference Independently downsampled Off reference.
 * @param {number} width Low-resolution width. @returns {object} Whole-image/edge errors and outside-two-pixel ghost coverage.
 * @private
 */
function _metrics(actual, reference, width) {
  let sum = 0,
    edgeSum = 0,
    edgeCount = 0,
    geometry = 0,
    ghost = 0,
    missing = 0;
  const peak = reference.reduce(
    (maximum, value) => Math.max(maximum, value),
    0.8,
  );
  const threshold = peak * 0.025;
  for (let i = 0; i < reference.length; i++) {
    const difference = actual[i] - reference[i];
    sum += difference * difference;
    if (reference[i] > threshold) {
      geometry++;
      if (actual[i] <= threshold) {
        missing++;
      }
    }
    if (reference[i] > peak * 0.05 && reference[i] < peak * 0.95) {
      edgeCount++;
      edgeSum += difference * difference;
    }
    if (actual[i] <= threshold) {
      continue;
    }
    const x = i % width,
      y = Math.floor(i / width),
      height = reference.length / width;
    let near = false;
    for (let dy = -2; dy <= 2 && !near; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        if (
          x + dx >= 0 &&
          dx * dx + dy * dy <= 4 &&
          x + dx < width &&
          y + dy >= 0 &&
          y + dy < height &&
          reference[(y + dy) * width + x + dx] > threshold
        ) {
          near = true;
          break;
        }
      }
    }
    if (!near) {
      ghost++;
    }
  }
  return {
    mse: sum / reference.length,
    edgeMse: edgeCount ? edgeSum / edgeCount : null,
    edgeCount,
    geometry,
    ghostPixels: ghost,
    ghostFraction: geometry ? ghost / geometry : ghost ? 1 : 0,
    missingCoveragePixels: missing,
  };
}

/** Box-filters the real high-resolution linear HDR output before display transforms.
 * @param {{width:number,height:number,red:number[]}} high Actual 4x Off capture.
 * @param {number} scale Integer dimensions ratio. @returns {number[]} Low-resolution linear reference.
 * @param {number} [channels=1] One red channel or three interleaved RGB channels in high.red.
 * @private
 */
function _downsample(high, scale, channels = 1) {
  const width = high.width / scale,
    height = high.height / scale,
    result = new Float64Array(width * height * channels);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      for (let channel = 0; channel < channels; channel++) {
        let sum = 0;
        for (let dy = 0; dy < scale; dy++) {
          for (let dx = 0; dx < scale; dx++) {
            sum += high.red[((y * scale + dy) * high.width + x * scale + dx) * channels + channel];
          }
        }
        result[(y * width + x) * channels + channel] = sum / (scale * scale);
      }
    }
  }
  return Array.from(result);
}

/** Saves raw linear data and a directly derived PNG for inspection; no render substitute.
 * @param {import('@playwright/test').Page} page Real test page. @param {string} output Evidence root.
 * @param {string} name Capture identity. @param {{width:number,height:number,red:number[]}} image Raw red channel.
 * @returns {Promise<void>} Binary Float32 values and PNG. @throws {Error} Browser conversion/file error.
 * @private
 */
async function _save(page, output, name, image) {
  const bytes = new Float32Array(image.rgb ?? image.red);
  await writeFile(resolve(output, `${name}.f32`), new Uint8Array(bytes.buffer));
  const encoded = await page.evaluate(async ({ width, height, red, rgb }) => {
    const canvas = new OffscreenCanvas(width, height),
      context = canvas.getContext("2d"),
      pixels = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      for (let channel = 0; channel < 3; channel++) {
        const value = rgb ? rgb[i * 3 + channel] : channel === 0 ? red[i] : 0;
        pixels[i * 4 + channel] = Math.round(Math.min(1, Math.max(0, value / 0.8)) ** (1 / 2.2) * 255);
      }
      pixels[i * 4 + 3] = 255;
    }
    context.putImageData(new ImageData(pixels, width, height), 0, 0);
    const png = new Uint8Array(
      await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer(),
    );
    let binary = "";
    for (let offset = 0; offset < png.length; offset += 8192) {
      binary += String.fromCharCode(...png.subarray(offset, offset + 8192));
    }
    return globalThis.btoa(binary);
  }, image);
  await writeFile(
    resolve(output, `${name}.png`),
    Buffer.from(encoded, "base64"),
  );
}

/** Runs real glTF static, fast-motion, disocclusion and first-frame cut quality gates.
 * @returns {Promise<void>} Independent reference metrics, actual images, submitted poses and failures.
 * @throws {Error} Build/setup failures; gate failures are saved before a nonzero exit.
 */
export async function main(configPath = process.argv[2] ?? "tools/temporalQualityConfig.json") {
  const repo = projectRoot,
    config = JSON.parse(
      await readFile(
        resolve(repo,configPath),
        "utf8",
      ),
    );
  const candidate = await startMinimalGltfTestServer(repo, config),
    result = {
      startedAt: new Date().toISOString(),
      functionalOnly: true,
      errors: [],
      passed: false,
      scenarios: [],
    };
  console.log(JSON.stringify({ output: candidate.output, status: "quality" }));
  let browser,watchdog;
  try {
    browser = await chromium.launch({
      executablePath: candidate.browserExecutable,
      headless: true,
      args: ["--enable-unsafe-webgpu", "--force-high-performance-gpu", "--disable-background-networking", "--disable-component-update", "--disable-sync", "--proxy-server=http://127.0.0.1:9", "--proxy-bypass-list=127.0.0.1;localhost", "--js-flags=--max-old-space-size=2048"],
      ignoreDefaultArgs: ["--disable-gpu"],
    });
    // Host-only watchdog bounds the complete functional suite;it never drives render frames or changes any original per-scenario threshold.
    watchdog=setTimeout(()=>{result.watchdogExpired=true;void browser.close();},config.timeoutMs*4);
    const page = await browser.newPage({
      viewport: { width: config.width, height: config.height + 44 },
      deviceScaleFactor: 1,
    });
    page.setDefaultTimeout(config.timeoutMs);
    // Codex,2026-11-09:the quality fixture uses only local glTF/Worker/data assets;external access is forbidden for this task.
    await page.route('**/*',async route=>{const url=new URL(route.request().url());if(url.origin===new URL(candidate.origin).origin||url.protocol==='data:'||url.protocol==='blob:')await route.continue();else{result.errors.push('Blocked external request: '+url.href);await route.abort();}});
    page.on('requestfailed',request=>result.errors.push('Request failed: '+request.url()+' '+request.failure()?.errorText));
    page.on('response',response=>{if(response.status()>=400)result.errors.push('HTTP '+response.status()+' '+response.url());});
    page.on("pageerror", (error) => result.errors.push(error.stack));
    page.on("console", (message) => {
      if (message.type() === "error") {
        result.errors.push(message.text());
      }
    });
    await page.goto(candidate.origin);
    await page.waitForFunction(()=>window.ready!==undefined);
    await page.evaluate(()=>window.ready);
    result.initialSurface=await page.evaluate(()=>window.viewer.inspect());
    assert.equal(result.initialSurface.targetFrameRate,config.viewerOptions.targetFrameRate);
    assert.equal(result.initialSurface.width,config.width);assert.equal(result.initialSurface.height,config.height);
    const worker =
      page.workers().find((w) => w.url().endsWith("temporalQuality/sceneWorker.js")) ??
      (await page.waitForEvent("worker", {
        predicate: (w) => w.url().endsWith("temporalQuality/sceneWorker.js"),
      }));
    result.initial = await waitTemporalReady(
      worker,
      config.timeoutMs,
      result.errors,
    );
    result.shaderSamples = await page.evaluate(()=>window.runResolveCases());
    for (const sample of result.shaderSamples) {
      assert.ok(Math.abs(sample.actual - sample.expected) < 1e-5, sample.name);
      assert.equal(sample.rawDepth, sample.expectedRawDepth, sample.name);
    }
    await worker.evaluate(async () =>
      (await import("/testAssets/temporalQuality/sceneWorker.js")).configureTemporalQuality(),
    );
    /** Configures the existing public AA mode and waits outside all performance windows.
     * @param {string} mode off/taa. @returns {Promise<void>} Real applied state. @private
     */
    const mode = async (mode) => {
      await page.evaluate(
        (mode) =>
          globalThis.viewer.scene.updateAntiAliasingConfiguration({ mode }),
        mode,
      );
      await waitTemporalReady(worker, config.timeoutMs, result.errors);
      await delay(config.settleMs);
    };
    /** Resizes the original renderer without changing aspect ratio.
     * @param {number} scale Physical dimensions multiple. @returns {Promise<void>} Complete new targets. @private
     */
    const resize = async (scale) => {
      await page.setViewportSize({
        width: config.width * scale,
        height: config.height * scale + 44,
      });
      await page.evaluate(() => globalThis.viewer.resize(document.getElementById("stage").clientWidth,document.getElementById("stage").clientHeight,1));
      await waitTemporalReady(worker, config.timeoutMs, result.errors);
      await delay(100);
    };
    /** Captures a future accepted frame through one debugger request.
     * @param {object} options Frame count/pose. @returns {Promise<object>} Original submitted pixels and state. @private
     */
    const capture = (options) =>
      worker.evaluate(
        async (options) =>
          (await import("/testAssets/temporalQuality/sceneWorker.js")).captureNextTemporalQuality(
            options,
          ),
        options,
      );
    const off = await capture({
      frames: 2,
      pose: { modelMeters: 0, cameraMeters: 0 },
    });
    await _save(page, candidate.output, "static-off", off);
    await mode("taa");
    const taa = await worker.evaluate(async () =>
      (await import("/testAssets/temporalQuality/sceneWorker.js")).captureTemporalQualityCycle(),
    );
    assert.equal(
      new Set(taa.map((image) => image.jitterIndex)).size,
      8,
      "One complete accepted Halton cycle must be covered",
    );
    for (let i = 0; i < taa.length; i++) {
      await _save(page, candidate.output, `static-taa-${i}`, taa[i]);
    }
    await mode("off");
    await resize(config.referenceScale);
    const high = await capture({ frames: 2, pose: { state: off } }),
      reference = _downsample(high, config.referenceScale);
    await _save(page, candidate.output, "static-reference", {
      width: config.width,
      height: config.height,
      red: reference,
    });
    await writeFile(
      resolve(candidate.output, "static-high-reference.f32"),
      new Uint8Array(new Float32Array(high.red).buffer),
    );
    const staticResult = {
      name: "static-diagonal-and-thin-lines",
      off: _metrics(off.red, reference, config.width),
      taa: taa.map((image) => _metrics(image.red, reference, config.width)),
      offState: { ...off, red: undefined },
      taaStates: taa.map((image) => ({ ...image, red: undefined })),
      referenceState: { ...high, red: undefined },
    };
    staticResult.meanTaaMse =
      staticResult.taa.reduce((sum, item) => sum + item.mse, 0) / 8;
    staticResult.meanTaaEdgeMse =
      staticResult.taa.reduce((sum, item) => sum + item.edgeMse, 0) / 8;
    staticResult.nonRegression = staticResult.taa.every(
      (item) => item.mse <= staticResult.off.mse * 1.05,
    );
    staticResult.improvement =
      staticResult.meanTaaEdgeMse <= staticResult.off.edgeMse * 0.85 ||
      staticResult.taa.every(
        (item) =>
          item.missingCoveragePixels < staticResult.off.missingCoveragePixels,
      );
    result.scenarios.push(staticResult);
    console.log(JSON.stringify(staticResult));
    await writeFile(
      resolve(candidate.output, "quality-progress.json"),
      JSON.stringify(result, null, 2),
    );
    for (const name of [
      "fast-rigid-motion",
      "fast-camera-motion",
      "camera-cut",
      "disocclusion",
    ]) {
      await resize(1);
      await worker.evaluate(async () =>
        (await import("/testAssets/temporalQuality/sceneWorker.js")).setTemporalQualityPose({
          modelMeters: 0,
          cameraMeters: 0,
          cut: true,
        }),
      );
      await mode("taa");
      let image;
      if (name === "fast-rigid-motion") {
        image = await capture({ frames: 12, pose: { motion: true } });
      } else if (name === "fast-camera-motion") {
        image = await capture({ frames: 12, pose: { motion: "camera" } });
      } else if (name === "camera-cut") {
        image = await capture({
          frames: 1,
          pose: { cameraMeters: 6, cut: true },
        });
      } else {
        image = await capture({ frames: 1, pose: { show: false } });
      }
      await worker.evaluate(
        async (state) =>
          (await import("/testAssets/temporalQuality/sceneWorker.js")).setTemporalQualityPose({
            state,
            show: state.show,
          }),
        { ...image, red: undefined, show: name !== "disocclusion" },
      );
      await _save(page, candidate.output, `${name}-taa`, image);
      await mode("off");
      await resize(config.referenceScale);
      const hi = await capture({ frames: 2 }),
        ref = _downsample(hi, config.referenceScale);
      await _save(page, candidate.output, `${name}-reference`, {
        width: config.width,
        height: config.height,
        red: ref,
      });
      const metric = _metrics(image.red, ref, config.width);
      if (name !== "disocclusion") {
        assert.ok(
          metric.geometry > 100,
          `${name} must keep actual geometry in view`,
        );
      }
      const scenario = {
        name,
        metric,
        state: { ...image, red: undefined },
        referenceState: { ...hi, red: undefined },
        passed:
          name === "disocclusion"
            ? metric.ghostPixels === 0
            : metric.ghostFraction <= 0.02,
      };
      result.scenarios.push(scenario);
      console.log(JSON.stringify(scenario));
      await writeFile(
        resolve(candidate.output, "quality-progress.json"),
        JSON.stringify(result, null, 2),
      );
    }
    if (config.verifyMultiObject) {
      await resize(1);
      await mode("off");
      await worker.evaluate(async () => (await import("/testAssets/temporalQuality/sceneWorker.js")).configureTemporalActors());
      await waitTemporalReady(worker, config.timeoutMs, result.errors);
      for (const name of ["partial-disocclusion-nonblack-rgb", "opposite-rigid-motions-rgb"]) {
        await worker.evaluate(async () => (await import("/testAssets/temporalQuality/sceneWorker.js")).setTemporalActorPose({ first: 0, second: 0 }));
        await mode("off");
        await resize(config.referenceScale);
        const beforeHigh = await capture({ frames: 2, rgb: true });
        const before = _downsample({ ...beforeHigh, red: beforeHigh.rgb }, config.referenceScale, 3);
        await resize(1);
        await mode("taa");
        await worker.evaluate(async (moving) => (await import("/testAssets/temporalQuality/sceneWorker.js")).setTemporalActorPose(moving ? { moving: true } : { second: 3 }), name === "opposite-rigid-motions-rgb");
        const image = await capture({ frames: name === "partial-disocclusion-nonblack-rgb" ? 1 : 12, rgb: true });
        await worker.evaluate(async (state) => (await import("/testAssets/temporalQuality/sceneWorker.js")).setTemporalQualityPose({ state }), { ...image, red: undefined, rgb: undefined });
        await _save(page, candidate.output, `${name}-taa`, image);
        await mode("off");
        const offImage = await capture({ frames: 2, rgb: true });
        await resize(config.referenceScale);
        const highImage = await capture({ frames: 2, rgb: true });
        const reference = _downsample({ ...highImage, red: highImage.rgb }, config.referenceScale, 3);
        await _save(page, candidate.output, `${name}-reference`, { width: config.width, height: config.height, rgb: reference });
        const metric = _rgbMetrics(image.rgb, offImage.rgb, reference, before, config.width);
        assert.equal(image.models.length, 2);
        assert.ok(image.models.every(model => model.show), "Partial disocclusion keeps both real actors visible");
        assert.ok(reference[0] > .001 && reference[1] > .001 && reference[2] > .001, "HDR reference must contain nonblack RGB background");
        const passed = metric.changedInteriorPixels > 20 && metric.mse <= Math.max(metric.offMse * 2, .001) && metric.revealedMse <= .001;
        result.scenarios.push({ name, metric, passed, state: { ...image, red: undefined, rgb: undefined } });
        await writeFile(resolve(candidate.output, "quality-progress.json"), JSON.stringify(result, null, 2));
      }
    }
    assert.ok(
      staticResult.off.geometry > 100,
      "Fixture must render actual geometry",
    );
    assert.ok(
      staticResult.off.edgeCount > 30,
      "Reference must contain fractional edge coverage",
    );
    assert.ok(
      staticResult.nonRegression,
      "TAA static error must stay within the frozen non-regression gate",
    );
    assert.ok(
      staticResult.improvement,
      "TAA must improve edges or recover missing thin-line coverage",
    );
    assert.ok(
      result.scenarios.slice(1).every((scenario) => scenario.passed),
      "Motion/cut/disocclusion ghost gate",
    );
    assert.deepEqual(result.errors, []);
    await page.evaluate(() => globalThis.viewer.destroy());
    result.retired=await page.evaluate(()=>window.retired);
    assert.equal(result.retired.textures,0);assert.equal(result.retired.buffers,0);assert.equal(result.retired.registry,0);assert.equal(result.retired.requests,0);
    await delay(200);
    assert.deepEqual(result.errors, []);
    result.passed = true;
  } catch (error) {
    result.failure = error.stack;
    result.lastUnconverged = error.snapshot;
    process.exitCode = 1;
    console.error(error.stack);
  } finally {
    if(watchdog!==undefined)clearTimeout(watchdog);
    await browser?.close();
    await candidate.close();
    result.finishedAt = new Date().toISOString();
    await writeFile(
      resolve(candidate.output, "quality.json"),
      JSON.stringify(result, null, 2),
    );
  }
  console.log(
    JSON.stringify({
      output: candidate.output,
      passed: result.passed,
      failure: result.failure,
    }),
  );
}

/** Compares actual RGB against independent supersampled references, including newly exposed flat interiors.
 * @param {number[]} actual TAA RGB. @param {number[]} off Native-resolution Off RGB.
 * @param {number[]} reference Current 4x Off box-filtered RGB. @param {number[]} before Previous-pose 4x Off RGB.
 * @param {number} width Native grid width.
 * @returns {{mse:number,offMse:number,changedInteriorPixels:number,revealedMse:number}} Full RGB error and interior exposure error.
 * @private
 */
function _rgbMetrics(actual, off, reference, before, width) {
  let error = 0, offError = 0, exposed = 0, exposedError = 0;
  const height = reference.length / (width * 3);
  for (let i = 0; i < reference.length; i++) {
    error += (actual[i] - reference[i]) ** 2;
    offError += (off[i] - reference[i]) ** 2;
  }
  for (let y = 1; y < height - 1; y++) for (let x = 1; x < width - 1; x++) {
    const i = (y * width + x) * 3;
    let changed = 0, flat = true, pixelError = 0;
    for (let c = 0; c < 3; c++) {
      changed += (before[i + c] - reference[i + c]) ** 2;
      pixelError += (actual[i + c] - reference[i + c]) ** 2;
      for (const delta of [-3, 3, -width * 3, width * 3]) {
        flat = flat && Math.abs(reference[i + c] - reference[i + delta + c]) < .025;
      }
    }
    if (flat && changed > .04) { exposed++; exposedError += pixelError; }
  }
  return { mse: error / reference.length, offMse: offError / reference.length, changedInteriorPixels: exposed, revealedMse: exposed ? exposedError / (3 * exposed) : Infinity };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
