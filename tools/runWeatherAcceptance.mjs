import { cameraPose } from '../.ai/subagents_tasks/2026-12-01/teacher-clouds-6styles/cameraPose.mjs';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { startServer, closeServer } from './projectTools.mjs';
import { readPrimaryDisplayMode } from './performance/readPrimaryDisplayMode.mjs';
import { comparisonPanel } from '../tests/browser/weather/comparisonPanel.mjs';
import { verifyWeatherLifecycle, verifyLegacyPixels } from '../tests/browser/weather/lifecycle.mjs';
const base = '.ai/phase2-weather-verify';
const dist = '.ai/phase1-weather-dist';
const teacher = JSON.parse(
  await readFile('.ai/subagents_tasks/2026-12-01/teacher-clouds-6styles/config.json', 'utf8')
);
const quick = process.argv.includes('--quick');
const width = quick ? 960 : 2560;
const height = quick ? 540 : 1440;
await mkdir(base, { recursive: true });
const stamp = new Date().toISOString().replaceAll(':', '-');
const reportPath = base + '/' + (quick ? 'smoke-' : 'native-') + stamp + '.json';
const report = {
  status: 'running',
  errors: [],
  requests: [],
  windows: {},
  screens: [],
  monitor: await readPrimaryDisplayMode(),
};
const save = () => writeFile(reportPath, JSON.stringify(report, null, 2));
const shaderDirectory = 'src/render/features/weather/shaders/';
const [field, sampling, features, student, cached, probeEntry, probe, harness] = await Promise.all([
  ...['weatherField', 'weatherContextSampling', 'solarFeatures', 'solarStudent', 'weatherCachedTargets'].map(
    (s) => readFile(shaderDirectory + s + '.wgsl', 'utf8')
  ),
  readFile('tests/browser/weather/solarCacheProbe.wgsl', 'utf8'),
  readFile('tests/browser/weather/cacheComparison.mjs', 'utf8'),
  readFile('tests/browser/weather/probe.mjs', 'utf8'),
]);
const observation = (code) => 'fn observeLighting(p:vec3f,h:f32,m:WeatherSample)->ProbeRecord{' + code + '}';
const solarProbeSources = {
  realtime: [
    field,
    sampling,
    cached,
    probeEntry,
    observation(
      'let l=weatherTargets(p,h,m);let raw=cachedLighting(p,h).sunOrders;return ProbeRecord(vec4f(l.skyVis,m.medium.x+m.medium.y),raw,l.sunOrders);'
    ),
  ].join('\n'),
  reference: [
    field,
    sampling,
    features,
    student,
    probeEntry,
    observation(
      'let l=studentLightingTargets(p,h,m.medium);return ProbeRecord(vec4f(l.skyVis,m.medium.x+m.medium.y),l.sunOrders,l.sunOrders);'
    ),
  ].join('\n'),
};
const workerSource = [
  await readFile(dist + '/workers/sceneWorker.js', 'utf8'),
  harness,
  'self.solarProbeSources=' + JSON.stringify(solarProbeSources) + ';',
  probe,
].join('\n');
const host = await startServer('127.0.0.1', 0, dist);
let browser;
try {
  browser = await chromium.launch({
    executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true,
    args: [
      '--enable-unsafe-webgpu',
      '--force_high_performance_gpu',
      '--disable-dawn-features=timestamp_quantization',
      '--enable-features=WebGPUDeveloperFeatures',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
    ],
  });
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
  await page
    .context()
    .route('**/dist/workers/sceneWorker.js', (route) =>
      route.fulfill({ contentType: 'text/javascript', body: workerSource })
    );
  page.setDefaultTimeout(120000);
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      report.errors.push(msg.text());
    }
    if (msg.text().startsWith('WEATHER_FINAL ')) {
      report.destroy = JSON.parse(msg.text().slice(14));
    }
  });
  page.on('pageerror', (e) => report.errors.push(e.stack ?? String(e)));
  page.on('response', (res) => {
    if (res.status() >= 400) {
      report.errors.push(res.status() + ' ' + res.url());
    }
  });
  page.on('request', (req) => {
    if (/solar_student_v2|local_student_v1|\.mzwv|weather_noise_64|\.mzcv|\.mzcs/.test(req.url())) {
      report.requests.push(req.url());
    }
  });
  await page.goto(host.url + '/tests/browser/weather/index.html');
  await page.waitForFunction(() => typeof window.create === 'function');
  await page.evaluate(([a, b]) => create(a, b), [width, height]);
  const worker = page.workers().find((w) => w.url().endsWith('/sceneWorker.js'));
  assert.ok(worker);
  const state = () => worker.evaluate(() => proofState());
  const win = (frames, moving = false) => worker.evaluate(([n, m]) => captureWindow(n, m), [frames, moving]);
  async function ready() {
    await page.evaluate(() => ready());
  }
  async function preset(id) {
    await page.evaluate((p) => w.setPreset(p), id);
    await ready();
  }
  async function measure(key, moving = false) {
    report.windows[key] = await win(quick ? 8 : 64, moving);
    await save();
    console.log(key, JSON.stringify(report.windows[key].mean));
  }
  report.adapter = (await state()).adapter;
  const poses = {
    'cumulus-sea': 'overview',
    'cumulus-congestus': 'close',
    'stratocumulus-banks': 'overview',
    overcast: 'overview',
    rain: 'horizon',
    storm: 'close',
  };
  async function survey(id) {
    const kind = poses[id];
    const pose = { ...teacher.camera[kind], ...teacher.styles[id].cameras[kind] };
    await page.evaluate((p) => viewer.camera.setView(p), cameraPose(pose));
    return pose;
  }
  await ready();
  await measure('clearSteady');
  if (!quick) {
    await measure('clearMoving', true);
  }
  report.poses = {};
  for (const id of Object.keys(poses)) {
    await preset(id);
    report.poses[id] = await survey(id);
    await win(quick ? 32 : 48);
    await win(64);
    const screen = id + '.png';
    await page.locator('canvas').screenshot({ path: base + '/' + (quick ? 'smoke-' : '') + screen });
    report.screens.push((quick ? 'smoke-' : '') + screen);
    if (id === 'cumulus-sea') {
      report.history = (await state()).history;
      assert.deepEqual(report.history, { color: 'rgba16float', front: 'r32float', moments: 'rg32float' });
    }
    await measure(id + 'Steady');
    if (!quick) {
      await measure(id + 'Moving', true);
    }
  }
  await preset('cumulus-sea');
  await page.evaluate(() => viewer.clock.configure({ shouldAnimate: true }));
  await worker.evaluate(() => {
    self.transitionWindow = captureWindow(9600, false, true);
  });
  report.transition = await page.evaluate(
    (durationSeconds) => w.transitionTo({ preset: 'rain' }, { durationSeconds, easing: 'smoothstep' }),
    quick ? 1 : 10
  );
  await ready();
  const transitionWindow = await worker.evaluate(() => self.transitionWindow);
  assert.equal(transitionWindow.rows.length, transitionWindow.submits);
  assert.equal(transitionWindow.rows.length, transitionWindow.presentationFrames);
  assert.equal(transitionWindow.completeFrames, 2);
  assert.ok(transitionWindow.transitionStartFrame >= 0);
  const progression = transitionWindow.progress.slice(transitionWindow.transitionStartFrame);
  assert.ok(
    transitionWindow.progress.some(([p]) => p > 0.1 && p < 0.9),
    'Timed transition must include mixed density'
  );
  assert.ok(
    progression.every(([p], i, a) => i === 0 || p >= a[i - 1][0]),
    'Transition advanced backwards'
  );
  report.windows.transition = transitionWindow;
  await save();
  console.log('transition', transitionWindow.frames, JSON.stringify(transitionWindow.passes.total));
  await page.waitForFunction(
    () => w.getSnapshot().transitionProgress === 1 && w.getSnapshot().targetPreset === 'rain'
  );
  await page.evaluate(() => viewer.clock.configure({ shouldAnimate: false }));
  await page.evaluate(() =>
    w.upsertZone({
      id: 'calibration',
      longitudeDegrees: 0,
      latitudeDegrees: 0,
      innerRadiusMetres: 5000,
      outerRadiusMetres: 15000,
      preset: 'overcast',
    })
  );
  await ready();
  report.query = await page.evaluate(() => w.queryAt(0, 0, 10));
  assert.equal(report.query.cloudCoverage, 0.97);
  await page.evaluate(() => w.removeZone('calibration'));
  await ready();
  report.lightning = await page.evaluate(() =>
    w.triggerLightning({ kind: 'ic', longitudeDegrees: 0, latitudeDegrees: 0 })
  );
  assert.equal(report.lightning.kind, 'ic');
  assert.equal(report.lightning.thunderDelaySeconds, report.lightning.distanceToCameraMetres / 343);
  await page.evaluate(() => seek(1));
  if (!quick) {
    report.clearControls = {};
    await preset('clear');
    for (const id of Object.keys(poses)) {
      await survey(id);
      await win(64);
      report.clearControls[id + 'Steady'] = (await win(64)).passes;
      report.clearControls[id + 'Moving'] = (await win(64, true)).passes;
      if (id === 'storm') {
        // The transition was timed at the storm showcase pose with an advancing clock.
        await page.evaluate(() => viewer.clock.configure({ shouldAnimate: true }));
        report.clearControls.transition = (await win(128)).passes;
        await page.evaluate(() => viewer.clock.configure({ shouldAnimate: false }));
      }
    }
  }
  const comparisonWidth = quick ? 960 : 1280;
  const comparisonHeight = quick ? 540 : 720;
  await page.setViewportSize({ width: comparisonWidth, height: comparisonHeight });
  await page.evaluate(([x, y]) => viewer.resize(x, y, 1), [comparisonWidth, comparisonHeight]);
  await page.evaluate(() => seek(0));
  report.solarCache = {};
  report.parities = {};
  for (const id of quick ? ['cumulus-sea'] : Object.keys(poses)) {
    await page.evaluate(() => w.setQuality('realtime'));
    await preset(id);
    await survey(id);
    await win(48);
    await win(64);
    const realtime = await page.locator('canvas').screenshot();
    if (!quick) {
      await worker.evaluate(() => compareSolarCache('realtime'));
    }
    await page.evaluate(() => w.setQuality('reference'));
    await ready();
    await win(3);
    const reference = await page.locator('canvas').screenshot();
    if (!quick) {
      report.solarCache[id] = await worker.evaluate(() => compareSolarCache('reference'));
    }
    const { png, ...scores } = await comparisonPanel(
      page,
      realtime,
      reference,
      comparisonWidth,
      comparisonHeight
    );
    const name = id === 'cumulus-sea' ? 'realtime-vs-reference.png' : 'comparison-' + id + '.png';
    const filename = (quick ? 'smoke-' : '') + name;
    await writeFile(base + '/' + filename, Buffer.from(png, 'base64'));
    report.parities[id] = scores;
    report.screens.push(filename);
    if (id === 'cumulus-sea') {
      report.parity = scores;
      report.reference = await state();
    }
    await save();
  }
  await page.evaluate(() => w.setQuality('realtime'));
  await ready();
  if (!quick) {
    report.lifecycle = await verifyWeatherLifecycle({ page, state, ready, preset, win });
    await preset('rain');
    await page.evaluate(async () => {
      const m = await import('/dist/mapzeta.js');
      const camera = pose(0);
      camera.destination.x = 6378137 + 1100;
      await viewer.camera.setView(camera);
      const center = m.Cartesian3.add(
        camera.destination,
        m.Cartesian3.multiplyByScalar(camera.orientation.direction, 450, new m.Cartesian3()),
        new m.Cartesian3()
      );
      window.occluder = await viewer.scene.models.add({
        url: new URL('/tests/browser/gltfAsset/fixtures/Box.gltf', location.href).href,
        modelMatrix: m.Matrix4.fromTranslation(center),
        scale: 140,
      });
      await occluder.readyPromise;
    });
    await win(24);
    report.occlusion = await worker.evaluate(() => readWeatherOcclusion());
    assert.ok(report.occlusion.nearest > 300 && report.occlusion.farthest < 500);
    assert.equal(report.occlusion.nonzeroMetadata, 0);
    assert.equal(report.occlusion.nonzeroMoments, 0);
    await page.evaluate(() => occluder.destroy());
  }
  await page.evaluate(() => w.configure({ enabled: false }));
  await ready();
  report.disabled = await page.evaluate(() => w.getSnapshot());
  report.native = await state();
  assert.ok(report.native.fragmentBindings.textures <= 16 && report.native.fragmentBindings.uniforms <= 12);
  assert.ok(!report.native.enabledFeatures.includes('float32-filterable'));
  report.errors.push(...report.native.errors, ...(await page.evaluate(() => errors)));
  assert.deepEqual(report.native.slots, []);
  assert.equal(report.native.noiseResident, false);
  await page.evaluate(() => viewer.destroy());
  await page.waitForTimeout(100);
  assert.equal(report.destroy?.buffers, 0);
  assert.equal(report.destroy?.textures, 0);
  assert.equal(report.destroy?.samplers, 0);
  assert.deepEqual(report.errors, []);
  if (!quick) {
    report.legacy = await verifyLegacyPixels(browser, host.url);
  }
  report.gates = {};
  for (const [key, window] of Object.entries(report.windows)) {
    const steady = key.endsWith('Steady');
    report.gates[key] = {
      presented: window.frames === window.submits && window.frames === window.presentationFrames,
      sharedDisplayMeasured: window.counts.sharedDisplay === window.frames,
      cloudViews: (window.counts.view ?? 0) === (key.startsWith('clear') ? 0 : window.frames),
      staggered: window.rows.every(
        (row) => Number(row.density > 0) + Number(row.lighting > 0) + Number(row.shadow > 0) <= 1
      ),
      timing: steady
        ? window.mean.total <= 1.5 && window.p95 <= 1.8 && window.max <= 2
        : window.mean.total <= 2 && window.p95 <= 2 && window.max <= 2,
      steadyResources: !steady || Object.values(window.allocations).every((n) => n === 0),
      steadyCompute: !steady || (!window.counts.density && !window.counts.lighting),
    };
  }
  report.status = Object.values(report.gates).every((gate) => Object.values(gate).every(Boolean))
    ? 'passed'
    : 'gates-missed';
  if (!quick && report.status !== 'passed') {
    process.exitCode = 1;
  }
} catch (e) {
  report.status = 'failed';
  report.failure = e.stack;
  console.error(e.stack, report.errors);
  process.exitCode = 1;
} finally {
  await save();
  await browser?.close();
  await closeServer(host.server);
  console.log(reportPath);
}
