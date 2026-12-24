import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { projectRoot, readProjectConfig, startServer, closeServer } from './projectTools.mjs';

/** Capture the actual presented red glTF and its pixel centroid,without a replacement rasterizer.
 * @param {import('playwright-core').Page} page Actual Viewer with real Scene/Resource Workers.
 * @param {string} path Retained native canvas screenshot.
 * @returns {Promise<{red:number,x:number,y:number}>} Count and center of actual visible red pixels.
 * @throws {Error} Native screenshot/image decode error or missing rendered model.
 * @private
 */
async function _pixels(page, path) {
  await page.evaluate(() => window.waitFrames(3));
  const bytes = await page.locator('canvas').screenshot({ path });
  const pixels = await page.evaluate(async (base64) => {
    const image = new Image();
    image.src = 'data:image/png;base64,' + base64;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    const rgba = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let red = 0,
      x = 0,
      y = 0;
    for (let index = 0; index < rgba.length; index += 4)
      if (rgba[index] > 150 && rgba[index + 1] < 60 && rgba[index + 2] < 60) {
        red++;
        x += (index / 4) % canvas.width;
        y += Math.floor(index / 4 / canvas.width);
      }
    return { red, x: x / red, y: y / red };
  }, bytes.toString('base64'));
  assert.ok(pixels.red > 20, JSON.stringify(pixels));
  return pixels;
}
/** Compare actual Scene-owned halves with IEEE-754 48-bit Math.fround split; never infer precision from a class name.
 * @param {object} state Explicit test-only numeric observation of actual Camera/model values.
 * @returns {void} Exact 48-bit split values and shared frame-camera values hold.
 * @throws {Error} Missing high/low data,wrong axes or reconstructed-position substitution.
 * @private
 */
function _froundSplit(triple) {
  const hi = [Math.fround(triple[0]), Math.fround(triple[1]), Math.fround(triple[2])];
  return { high: hi, low: [triple[0] - hi[0], triple[1] - hi[1], triple[2] - hi[2]] };
}
function _halves(state) {
  const expected = _froundSplit(state.camera.position);
  assert.deepEqual(state.camera.high.slice(0, 3), expected.high);
  assert.deepEqual(state.camera.low.slice(0, 3), expected.low);
  for (const model of state.models) {
    const origin = _froundSplit(model.origin);
    assert.deepEqual(model.anchorHigh.slice(0, 3), origin.high);
    assert.deepEqual(model.anchorLow.slice(0, 3), origin.low);
    assert.deepEqual(model.cameraHigh, state.camera.high);
    assert.deepEqual(model.cameraLow, state.camera.low);
  }
}

/** Accept real GPU high/low relative-to-eye positioning at Earth,LEO and geostationary distances.
 * @param {string} configPath Existing project build/browser configuration; no satellite propagator or inertial conversion is fabricated.
 * @returns {Promise<void>} Actual sub-centimetre/centimetre pose evidence,projection/ownership and stable resource facts.
 * @throws {Error} Original split,pixel,depth,stability or lifetime assertion failure,with all failed samples retained.
 */
export async function main(configPath) {
  const config = await readProjectConfig(configPath),
    output = resolve(
      projectRoot,
      'artifacts/migration/highLowPosition/browser',
      new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')
    );
  await mkdir(output, { recursive: true });
  await writeFile(resolve(output, 'buildMetadata.json'), await readFile(config.build.metadataPath));
  const built = await build({
      absWorkingDir: projectRoot,
      entryPoints: {
        'highLowPosition/sceneWorker': 'tests/browser/globeLighting/sceneWorker.ts',
        'highLowPosition/resourceWorker': 'src/resource/resourceWorker.ts',
      },
      outdir: '.tmp/.build/browserTests',
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      metafile: true,
      loader: { '.wgsl': 'text' },
    }),
    sources = [];
  for (const path of [
    ...Object.keys(built.metafile.inputs),
    ...Object.keys(built.metafile.outputs),
    'tools/runHighLowPositionAcceptance.mjs',
    'tests/browser/globeLighting/index.html',
    'tests/browser/gltfAsset/fixtures/Box.gltf',
    'artifacts/migration/highLowPosition/reference/manifest.json',
    'package-lock.json',
  ])
    sources.push({
      path,
      sha256: createHash('sha256')
        .update(await readFile(path))
        .digest('hex'),
    });
  await writeFile(
    resolve(output, 'testBuildMetadata.json'),
    JSON.stringify({ sources, metafile: built.metafile }, null, 2) + '\n'
  );
  const report = {
    status: 'running',
    errors: [],
    cases: [],
    scope:
      'Actual ECEF high/low GPU positioning and Reverse-Z; no satellite trajectory/inertial/EOP acceptance is implied',
  };
  let host, browser, watchdog;
  try {
    host = await startServer('127.0.0.1', 0, config.build.outputDirectory);
    browser = await chromium.launch({ executablePath: config.tests.browserExecutable, headless: true });
    watchdog = setTimeout(() => {
      report.watchdogExpired = true;
      void browser.close();
    }, 180000);
    const page = await browser.newPage({ viewport: { width: 320, height: 320 }, deviceScaleFactor: 1 });
    page.on('pageerror', (error) => report.errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') report.errors.push(message.text());
    });
    await page.goto(host.url + '/tests/browser/globeLighting/index.html');
    await page.waitForFunction(() => typeof window.initialize === 'function');
    for (const input of [
      { name: 'fixed-point-boundary', cartesian: [6356992.125, 0, 0], width: 0.2, scale: 0.03, delta: 0.001 },
      { name: 'Earth', degrees: [116.3913, 39.9075, 123.456], width: 0.5, scale: 0.1, delta: 0.01 },
      { name: 'LEO', degrees: [-179.9999, -45, 500000], width: 0.5, scale: 0.1, delta: 0.01 },
      { name: 'GEO', degrees: [114, 0, 35786000], width: 0.5, scale: 0.1, delta: 0.01 },
    ]) {
      const row = { input };
      report.cases.push(row);
      await page.evaluate(async (input) => {
        const m = window.mapzeta,
          position = input.cartesian
            ? new m.Cartesian3(...input.cartesian)
            : m.Cartesian3.fromDegrees(...input.degrees),
          placement = input.cartesian
            ? m.Matrix4.fromTranslation(position)
            : m.Transforms.eastNorthUpToFixedFrame(position),
          eye = m.Matrix4.multiplyByPoint(placement, new m.Cartesian3(0, -1, 0), new m.Cartesian3()),
          up = m.Matrix4.multiplyByPointAsVector(placement, new m.Cartesian3(0, 0, 1), new m.Cartesian3()),
          direction = m.Cartesian3.normalize(
            m.Cartesian3.subtract(position, eye, new m.Cartesian3()),
            new m.Cartesian3()
          );
        window.placement = placement;
        await window.initialize({
          width: 256,
          height: 256,
          workerBaseUrl: new URL('/testAssets/highLowPosition/', location.href),
          globe: false,
          camera: {
            view: { destination: eye, orientation: { direction, up } },
            projection: { kind: 'orthographic', width: input.width, near: 0.0001, far: 1e9 },
          },
        });
        window.model = await window.viewer.scene.models.load({
          url: new URL('/tests/browser/gltfAsset/fixtures/Box.gltf', location.href).href,
          modelMatrix: placement,
          scale: input.scale,
        });
      }, input);
      row.before = await _pixels(page, resolve(output, input.name + '-before.png'));
      row.beforeState = await page.evaluate(() => window.observe('highLowState'));
      _halves(row.beforeState);
      assert.equal(row.beforeState.camera.depthConvention, 'reverse-z-finite-orthographic');
      await page.evaluate((delta) => {
        const m = window.mapzeta;
        return window.model.configure({
          modelMatrix: m.Matrix4.multiplyByTranslation(
            window.placement,
            new m.Cartesian3(delta, 0, 0),
            new m.Matrix4()
          ),
        });
      }, input.delta);
      row.after = await _pixels(page, resolve(output, input.name + '-after.png'));
      row.afterState = await page.evaluate(() => window.observe('highLowState'));
      _halves(row.afterState);
      row.expectedShift = (input.delta / input.width) * 256;
      row.actualShift = row.after.x - row.before.x;
      row.allowedPixels = 1;
      assert.ok(Math.abs(row.actualShift - row.expectedShift) <= row.allowedPixels, JSON.stringify(row));
      assert.ok(row.actualShift > 0);
      await page.evaluate(() => window.model.configure({ modelMatrix: window.placement }));
      row.restored = await _pixels(page, resolve(output, input.name + '-restored.png'));
      assert.deepEqual(row.restored, row.before);
      await page.evaluate(() =>
        window.viewer.camera.setProjection({ kind: 'perspective', fov: Math.PI / 3, near: 0.0001, far: 1e9 })
      );
      row.perspective = await _pixels(page, resolve(output, input.name + '-perspective.png'));
      row.perspectiveState = await page.evaluate(() => window.observe('highLowState'));
      assert.equal(row.perspectiveState.camera.depthConvention, 'reverse-z-infinite-perspective');
      _halves(row.perspectiveState);
      await page.evaluate(() => window.waitFrames(8));
      row.stableBefore = await page.evaluate(() => window.observe('state'));
      await page.evaluate(() => window.waitFrames(24));
      row.stableAfter = await page.evaluate(() => window.observe('state'));
      assert.ok(row.stableAfter.serial - row.stableBefore.serial >= 24);
      for (const field of ['textures', 'views', 'groups', 'buffers', 'pipelines', 'writes'])
        assert.equal(row.stableAfter.counts[field], row.stableBefore.counts[field]);
      await page.evaluate(async () => {
        await window.model.destroy();
        await window.waitFrames(3);
      });
      row.final = await page.evaluate(() => window.observe('state'));
      assert.deepEqual(row.final.resources, { textures: 0, buffers: 0, registry: 0 });
      assert.equal(row.final.requests.ownedRequests, 0);
      await page.evaluate(() => window.viewer.destroy());
    }
    report.errors.push(...(await page.evaluate(() => window.errors)));
    assert.deepEqual(report.errors, []);
    report.status = 'passed';
  } catch (error) {
    report.status = 'failed';
    report.failure = error.stack ?? String(error);
    throw error;
  } finally {
    if (watchdog !== undefined) clearTimeout(watchdog);
    await writeFile(resolve(output, 'results.json'), JSON.stringify(report, null, 2) + '\n');
    if (browser !== undefined) await browser.close();
    if (host !== undefined) await closeServer(host.server);
    console.log('High/low position acceptance: ' + resolve(output, 'results.json'));
  }
}
try {
  await main(process.argv[2] ?? 'tools/projectConfig.json');
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
