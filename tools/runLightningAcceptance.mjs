import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { startServer, closeServer } from './projectTools.mjs';
import { readPrimaryDisplayMode } from './performance/readPrimaryDisplayMode.mjs';
import { cameraPose } from '../.ai/subagents_tasks/2026-12-01/teacher-clouds-6styles/cameraPose.mjs';
import { verifyLegacyPixels } from '../tests/browser/weather/lifecycle.mjs';
import { captureCgFilm, captureCgTracks } from '../tests/browser/weather/cgShapeCapture.mjs';

const base = process.env.MAPZETA_LIGHTNING_OUTPUT ?? '.ai/phase3-lightning-verify',
  dist = '.ai/phase1-weather-dist';
await mkdir(base, { recursive: true });
const baselineShape = process.argv.includes('--cg-baseline');
const reviewShape = baselineShape || process.argv.includes('--cg-review');
const teacher = '.ai/subagents_tasks/2026-12-01/teacher-clouds-6styles/';
const configs = JSON.parse(await readFile(teacher + 'config.json'));
const profiles = JSON.parse(await readFile(teacher + 'internal-lighting/scenes.json')).profiles;
const quick = process.argv.includes('--quick');
const compareOnly = process.argv.includes('--compare-only');
const taaOnly = process.argv.includes('--taa-only');
const label = taaOnly ? 'paired-taa' : quick ? 'smoke' : compareOnly ? 'comparison-probe' : 'gpu-timestamps';
const report = { monitor: await readPrimaryDisplayMode(), windows: {}, scenes: {}, requests: [], errors: [] };
const save = () => writeFile(base + '/' + label + '.json', JSON.stringify(report, null, 2));
const workerSource = (
  await Promise.all(
    [
      dist + '/workers/sceneWorker.js',
      'tests/browser/weather/probe.mjs',
      'tests/browser/weather/lightningProbe.mjs',
      ...(reviewShape ? ['tests/browser/weather/cgShapeProbe.mjs'] : []),
    ].map((f) => readFile(f, 'utf8'))
  )
).join('\n');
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
  const width = quick ? 960 : 2560,
    height = quick ? 540 : 1440;
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
  page.setDefaultTimeout(90000);
  await page
    .context()
    .route('**/dist/workers/sceneWorker.js', (r) =>
      r.fulfill({ contentType: 'text/javascript', body: workerSource })
    );
  page.on('console', (m) => {
    if (m.type() === 'error') {
      report.errors.push(m.text());
      console.error(m.text().slice(0, 1000));
    }
    if (m.text().startsWith('WEATHER_FINAL ')) report.destroy = JSON.parse(m.text().slice(14));
  });
  page.on('pageerror', (e) => {
    report.errors.push(String(e));
    console.error(String(e));
  });
  page.on('request', (r) => {
    if (/student_v[12]|\.mzwv|weather_noise_64/.test(r.url())) report.requests.push(r.url());
  });
  await page.goto(host.url + '/tests/browser/weather/index.html');
  await page.evaluate(
    ([w, h]) =>
      create(w, h, 'taa', {
        enabled: true,
        preset: 'storm',
        wind: { speedMetresPerSecond: 0 },
        lightning: { activity: 0 },
      }),
    [width, height]
  );
  const worker = page.workers().find((w) => w.url().endsWith('/sceneWorker.js'));
  assert.ok(worker);
  const ready = () => page.evaluate(() => ready());
  const capture = (n, moving = false) => worker.evaluate(([a, b]) => captureWindow(a, b), [n, moving]);
  const clock = (iso) =>
    page.evaluate(async (date) => {
      const { JulianDate } = await import('/dist/mapzeta.js');
      const t = JulianDate.fromIso8601(date);
      await viewer.clock.configure({
        shouldAnimate: false,
        currentTime: { dayNumber: t.dayNumber, secondsOfDay: t.secondsOfDay },
      });
      return t.secondsOfDay;
    }, iso);
  const configure = async (id, quality) => {
    const p = profiles[id],
      kind = id === 'heavy-rain-cg' ? 'under' : 'close';
    const pose = { ...configs.camera[kind], ...configs.styles[p.style].cameras[kind], ...p.views[kind].pose };
    const fov = p.views[kind].fov;
    const iso =
      id === 'dusk-ic'
        ? '2025-03-20T19:15:00Z'
        : id === 'heavy-rain-cg'
          ? '2025-03-20T17:56:00Z'
          : '2025-03-20T15:30:00Z';
    const t = await clock(iso);
    await page.evaluate(
      async ({ pose, fov, opts }) => {
        await viewer.camera.setView(pose);
        const horizontal = (fov * Math.PI) / 180;
        await viewer.camera.setProjection({ kind: 'perspective', fov: horizontal, near: 1, far: 600000 });
        await w.configure(opts);
        await ready();
      },
      {
        pose: cameraPose(pose),
        fov,
        opts: {
          enabled: true,
          preset: p.style,
          quality,
          rainCurtainScale: p.rainScale,
          wetMistScale: p.mistScale,
          wind: { speedMetresPerSecond: 0 },
          surfaceWetness: 0.8,
          lightning: { activity: 0 },
        },
      }
    );
    const [east, north, altitude] = id === 'heavy-rain-cg' ? [-3530, -700, 0] : p.nodes[0].position;
    const request = {
      kind: id === 'heavy-rain-cg' ? 'cg' : 'ic',
      longitudeDegrees: p.anchor[0] + east / 111319.49,
      latitudeDegrees: p.anchor[1] + north / 110574.3,
      altitudeMetres: altitude,
      seed: id === 'day-ic' ? 1 : 0,
      strokes: 1,
    };
    await setSeconds(t);
    return { t, request, pose, fov, iso };
  };
  const setSeconds = (s) => worker.evaluate((s) => setLightningSeconds(s), s);
  const writePng = (name, png) =>
    writeFile(base + '/' + (quick ? 'smoke-' : '') + name + '.png', Buffer.from(png, 'base64'));
  const picture = async (name) => writePng(name, await worker.evaluate(() => captureLightningFilm()));
  async function measure(key, n, moving = false) {
    const result = await capture(n, moving);
    report.windows[key] = result;
    await save();
    console.log(key, JSON.stringify(result.mean), 'max', result.max);
  }
  await ready();
  report.gpu = await worker.evaluate(() => proofState());
  await page.evaluate(() => {
    window.events = [];
    w.addEventListener('lightning', (e) => events.push(e.detail));
  });
  for (const id of compareOnly ? [] : quick ? ['dusk-ic'] : Object.keys(profiles)) {
    const data = await configure(id, 'realtime');
    report.scenes[id] = data;
    if (taaOnly) {
      // The OFF/OFF arm checks repeatability independently of lightning. Keep all four
      // arms, including failures; compare native canvas readbacks before image grading.
      const pairs = {};
      const pngs = new Map();
      (report.taa ??= {})[id] = pairs;
      for (const name of ['off', 'off-repeat', 'on', 'on-repeat']) {
        await setSeconds(data.t + 0.2);
        await capture(96);
        const withStrike = name === 'on' || name === 'on-repeat';
        const { png, ...metadata } = await worker.evaluate((args) => lightningSequence(args), {
          withStrike,
          secondsOfDay: data.t + 0.2,
          request: data.request,
        });
        pairs[name] = metadata;
        pngs.set(name, png);
        for (const [i, image] of png.entries()) {
          await writePng(id + '-' + name + '-' + ['T', 'T1', 'T2'][i], image);
        }
        assert.deepEqual(metadata.pulses.slice(withStrike ? 1 : 0).flat(), Array(withStrike ? 6 : 9).fill(0));
        if (withStrike) assert.ok(metadata.pulses[0][2] > 0.99);
        assert.deepEqual(
          metadata.states.map((state) => state.shadowPhase),
          [0, 1, 2]
        );
        for (const state of metadata.states)
          assert.ok(Math.abs(state.renderTimestamp - state.previousTimestamp - 1000 / 60) < 1e-8);
      }
      pairs.identical = Object.fromEntries(
        ['off-repeat', 'on', 'on-repeat'].map((name) => [
          name,
          pngs.get('off').map((frame, i) => frame === pngs.get(name)[i]),
        ])
      );
      console.log(id, 'OFF/OFF and OFF/ON, T/T1/T2:', pairs.identical);
      await save();
      continue;
    }
    await capture(quick ? 20 : 80);
    if (id === 'dusk-ic') {
      await page.evaluate(async () => {
        await w.setPreset('storm', { lightning: { activity: 0 } });
        await ready();
      });
      await capture(quick ? 16 : 96);
      await measure('stormSteady', quick ? 8 : 64);
      await measure('stormMoving', quick ? 8 : 64, true);
      await setSeconds(data.t);
      await capture(2);
      await configure(id, 'realtime');
      await capture(quick ? 16 : 96);
    }
    await measure(id + 'Off', quick ? 4 : 32);
    await picture(id + '-off');
    const receipt = await page.evaluate((req) => w.triggerLightning(req), data.request);
    report.scenes[id].receipt = receipt;
    await setSeconds(data.t + 0.003);
    await capture(quick ? 3 : 16);
    report.scenes[id].rig = await worker.evaluate(() => lightningState());
    assert.equal(report.scenes[id].rig.nodes, id === 'heavy-rain-cg' ? 6 : 5);
    assert.equal(report.scenes[id].rig.channels, id === 'day-ic' ? 57 : 64);
    assert.ok(report.scenes[id].rig.pulse > 0.99);
    console.log('rig', id, report.scenes[id].rig);
    await picture(id + '-on');
    await measure(id, quick ? 8 : 64);
    await setSeconds(data.t + 0.1);
    await capture(2);
    if (!quick) {
      const measured = await worker.evaluate((data) => measureReturnStrokes(data), {
        seconds: data.t + 0.1,
        request: data.request,
      });
      (report.pulses ??= {})[id] = measured;
      assert.equal(measured.timeline.length, measured.window.frames);
      assert.ok(
        measured.timeline.some((row) => row[0] === 0) && measured.timeline.some((row) => row[2] > 0.8)
      );
    }
    if (reviewShape && id === 'heavy-rain-cg') {
      await captureCgTracks(worker, data, base + '/tracks', !baselineShape);
      if (baselineShape) break;
      await captureCgFilm(page, worker, data, base + '/film');
      await page.setViewportSize({ width, height });
      await page.evaluate(([w, h]) => viewer.resize(w, h, 1), [width, height]);
    }
    if (!quick && id === 'dusk-ic') {
      for (const withStrike of [false, true]) {
        const result = await worker.evaluate((data) => lightningSequence(data), {
          withStrike,
          request: data.request,
          secondsOfDay: data.t + 0.2,
        });
        for (const [i, png] of result.png.entries())
          await writePng((withStrike ? 'taa' : 'control') + '-' + ['T', 'T1', 'T2'][i], png);
        const { png, ...metadata } = result;
        (report.taa ??= {})[withStrike ? 'strike' : 'control'] = metadata;
        assert.equal(metadata.pulses.length, 3);
        if (withStrike) assert.ok(metadata.pulses[0][2] > 0.99);
        assert.ok(metadata.pulses.slice(withStrike ? 1 : 0).every((v) => v.every((n) => n === 0)));
      }
      // The receiver is placed on the first emitting node's actual line of sight.
      const target = await page.evaluate(
        async ({ request, pose }) => {
          const m = await import('/dist/mapzeta.js');
          const node = m.Cartesian3.fromDegrees(
            request.longitudeDegrees,
            request.latitudeDegrees,
            request.altitudeMetres
          );
          const eye = pose.destination;
          const delta = m.Cartesian3.normalize(
            m.Cartesian3.subtract(node, eye, new m.Cartesian3()),
            new m.Cartesian3()
          );
          const center = m.Cartesian3.add(
            eye,
            m.Cartesian3.multiplyByScalar(delta, 450, new m.Cartesian3()),
            new m.Cartesian3()
          );
          window.blocker = await viewer.scene.models.add({
            url: new URL('/tests/browser/gltfAsset/fixtures/Box.gltf', location.href).href,
            modelMatrix: m.Matrix4.fromTranslation(center),
            scale: 160,
          });
          await blocker.readyPromise;
          return { x: node.x, y: node.y, z: node.z };
        },
        { request: data.request, pose: cameraPose(data.pose) }
      );
      await capture(64);
      report.occlusion = await worker.evaluate((target) => readWeatherOcclusion(target), target);
      assert.ok(report.occlusion.nearest > 250 && report.occlusion.farthest < 600);
      for (const withStrike of [false, true]) {
        const png = await worker.evaluate(async (data) => (await lightningSequence(data)).png[0], {
          withStrike,
          request: data.request,
          secondsOfDay: data.t + 0.5,
        });
        await writePng(withStrike ? 'occluder-on' : 'occluder-off', png);
      }
      await page.evaluate(() => blocker.destroy());
      await save();
    }
  }
  if (!quick && !baselineShape && !taaOnly) {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.evaluate(() => viewer.resize(1280, 720, 1));
    for (const id of ['dusk-ic', 'heavy-rain-cg']) {
      for (const quality of ['realtime', 'reference']) {
        const data = await configure(id, quality);
        await capture(quality === 'realtime' ? 96 : 3);
        await page.evaluate((req) => w.triggerLightning(req), data.request);
        await setSeconds(data.t + 0.003);
        await capture(3);
        (report.comparisons ??= {})[id + '-' + quality] = {
          rig: await worker.evaluate(() => lightningState()),
          sample: await capture(1),
        };
        assert.equal(report.comparisons[id + '-' + quality].rig.nodes, id === 'dusk-ic' ? 5 : 6);
        assert.ok(report.comparisons[id + '-' + quality].rig.pulse > 0.99);
        console.log(
          'comparison',
          id,
          quality,
          JSON.stringify(report.comparisons[id + '-' + quality].rig),
          report.comparisons[id + '-' + quality].sample.counts
        );
        await picture(id + '-' + quality);
        await save();
        await setSeconds(data.t + 0.1);
        await capture(2);
      }
    }
  }
  if (!quick && !compareOnly && !baselineShape && !taaOnly) {
    await page.setViewportSize({ width: 640, height: 360 });
    await page.evaluate(() => viewer.resize(640, 360, 1));
    const data = await configure('dusk-ic', 'realtime');
    report.displayModes = {};
    for (const [pipeline, mode] of [
      ['cesium', 'off'],
      ['unreal', 'off'],
      ['unreal', 'taa'],
    ]) {
      await page.evaluate(
        async ({ pipeline, mode }) => {
          await viewer.scene.updateAntiAliasingConfiguration({ mode });
          await viewer.scene.updateHdrConfiguration({ enabled: true, pipeline });
          await ready();
        },
        { pipeline, mode }
      );
      await setSeconds(data.t);
      await capture(12);
      await page.evaluate((req) => w.triggerLightning(req), data.request);
      await setSeconds(data.t + 0.003);
      const frame = await capture(2);
      assert.equal(frame.counts.lightningChannels, 2);
      report.displayModes[pipeline + '-' + mode] = frame.counts;
      await setSeconds(data.t + 0.1);
      await capture(2);
    }
  }
  report.events = await page.evaluate(() => events);
  report.finalState = await worker.evaluate(() => proofState());
  await page.evaluate(() => w.configure({ enabled: false }));
  await ready();
  await capture(2);
  report.disabled = await worker.evaluate(() => proofState());
  await page.evaluate(() => viewer.destroy());
  if (!quick && !compareOnly && !baselineShape && !taaOnly) {
    const legacyHost = await startServer('127.0.0.1', 0, 'dist');
    try {
      report.legacy = await verifyLegacyPixels(browser, host.url, {
        width,
        height,
        legacyUrl: legacyHost.url,
        onImage: (label, png) => writeFile(base + '/legacy-' + label + '.png', png),
      });
    } finally {
      await closeServer(legacyHost.server);
    }
  }
  await page.waitForFunction(() => true);
  assert.equal(report.destroy?.buffers, 0);
  assert.equal(report.destroy.textures, 0);
  assert.equal(report.destroy.samplers, 0);
  assert.equal(report.destroy.bindings.size, 0);
  assert.equal(report.destroy.bindings.pendingSize, 0);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.finalState.errors, []);
  assert.ok(
    report.finalState.fragmentBindings.textures <= 16 && report.finalState.fragmentBindings.uniforms <= 12
  );
  assert.ok(!report.finalState.enabledFeatures.includes('float32-filterable'));
  if (!quick) {
    assert.deepEqual([report.monitor.physicalWidth, report.monitor.physicalHeight], [width, height]);
    assert.equal(report.gpu.adapter.vendor, 'nvidia');
    for (const [key, { window, timeline }] of Object.entries(report.pulses ?? {})) {
      const activeCount = timeline.filter((rig) => rig[0] > 0).length;
      for (const pass of ['flashRay', 'flashIncident', 'flashUpsample', 'lightningChannels']) {
        assert.equal(window.counts[pass], activeCount);
      }
      assert.ok(Object.values(window.allocations).every((n) => n === 0));
      assert.ok(window.max <= 2.6, key + ' return strokes: ' + window.max + ' ms');
    }
  }
  for (const [key, window] of Object.entries(report.windows)) {
    assert.deepEqual(window.drawingBuffer, [width, height]);
    assert.ok(window.frames === window.submits && window.frames === window.presentationFrames);
    assert.ok(
      Object.values(window.allocations).every((n) => n === 0),
      key + ' introduced a native allocation'
    );
    const active = !!profiles[key];
    assert.equal(window.counts.lightningChannels ?? 0, active ? window.frames : 0);
    assert.equal(window.counts.flashRay ?? 0, active ? window.frames : 0);
    assert.equal(window.counts.flashIncident ?? 0, active ? window.frames : 0);
    assert.equal(window.counts.flashUpsample ?? 0, active ? window.frames : 0);
    if (!quick) assert.ok(window.max <= (active ? 2.6 : 2), key + ': ' + window.max + ' ms');
  }
  if (taaOnly) {
    for (const [id, pair] of Object.entries(report.taa)) {
      assert.deepEqual(pair.identical['off-repeat'], [true, true, true], id + ' OFF/OFF repeat');
      for (const arm of ['on', 'on-repeat'])
        assert.deepEqual(pair.identical[arm], [false, true, true], id + ' ' + arm + ' vs OFF');
    }
  }
  report.status = 'measured';
} catch (e) {
  report.failure = String(e.stack ?? e);
  report.status = 'failed';
  console.error(report.failure);
  process.exitCode = 1;
} finally {
  await save();
  await browser?.close();
  await closeServer(host.server);
}
