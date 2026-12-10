import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { connect } from 'node:net';
import { copyFile, cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { copyCloudAssets } from './build.mjs';
import { closeServer, projectRoot, readProjectConfig, runNode, startServer } from './projectTools.mjs';
import { readPrimaryDisplayMode } from './performance/readPrimaryDisplayMode.mjs';

const afternoon = '2025-11-18T13:00:00Z';
const leo = { pose: [-61, -37, 400_000, -36, 120], fov: 56, date: afternoon };
const earth = { pose: [-19, -20, 14_000_000, -90, 0], fov: 69, date: '2025-11-18T10:45:00Z' };
const scenes = [
  { name: '01_legacy_leo_before', ...leo, map: { enabled: false } },
  { name: '02_global_leo_after', ...leo, budgetMs: 3.8 },
  { name: '03_full_earth_space', ...earth, budgetMs: 2.6 },
  { name: '04_leo_terminator', pose: [-73.5, 19, 400_000, -24, 52], fov: 59, date: '2025-03-20T11:12:00Z' },
  {
    name: '05_pole_antimeridian_seam',
    pose: [179, 86, 1_500_000, -80, 0],
    fov: 75,
    date: '2025-06-21T00:00:00Z',
  },
  {
    name: '06_live_satellite_composite',
    pose: [148, 2, 14_000_000, -90, 0],
    fov: 69,
    date: '2025-08-15T02:00:00Z',
    map: {
      url: '/testAssets/globalClouds/satellite.jpg',
      channel: 'luminance',
      threshold: 0.36,
      contrast: 1.35,
      polarFadeStartDegrees: 50,
      polarFadeStrength: 0.92,
    },
  },
  {
    name: '07_low_altitude_below',
    pose: [-54.2, -40.5, 400, 16, 45],
    fov: 68,
    date: afternoon,
    budgetMs: 4,
  },
  {
    name: '08_low_altitude_above',
    pose: [-46.33, -43.35, 3800, -20, 351],
    fov: 69,
    date: afternoon,
    budgetMs: 4,
  },
  {
    name: '09_descent_01_space_14000km',
    pose: [-52, -40, 14_000_000, -90, 0],
    fov: 65,
    date: afternoon,
  },
  {
    name: '10_descent_02_leo_400km',
    pose: [-55, -39, 400_000, -45, 125],
    fov: 58,
    date: afternoon,
  },
  {
    name: '11_descent_03_stratosphere_35km',
    pose: [-54.5, -40.2, 35_000, -34, 125],
    fov: 62,
    date: afternoon,
  },
  {
    name: '12_descent_04_above_3800m',
    pose: [-54.2, -40.5, 3800, -22, 125],
    fov: 68,
    date: afternoon,
  },
  {
    name: '13_descent_05_below_400m',
    pose: [-54.2, -40.5, 400, 18, 125],
    fov: 68,
    date: afternoon,
  },
];
const mutations = [
  { longitudeOffsetDegrees: 45 },
  { threshold: 0.28 },
  { contrast: 1.7 },
  { reliefShadowStrength: 0 },
  { surfaceShadowStrength: 0 },
  { enabled: false },
];
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const stableCounts = [
  'imageRequests',
  'fetchRequests',
  'uploads',
  'textures',
  'buffers',
  'samplers',
  'pipelines',
  'bindGroups',
  'layouts',
];

async function stageViewer(config) {
  await runNode(['tools/shaders/checkWgsl.mjs', 'tools/shaders/wgslConfig.json']);
  const project = await readProjectConfig('tools/projectConfig.json');
  const fixtures = resolve(projectRoot, '.tmp/.build/browserTests/globalClouds');
  await mkdir(fixtures, { recursive: true });
  const probe = resolve(projectRoot, 'tests/browser/globalClouds/probe.mjs').replaceAll('\\', '/');
  const staged = await build({
    absWorkingDir: projectRoot,
    entryPoints: project.build.entryPoints,
    outdir: config.stage,
    bundle: true,
    splitting: true,
    format: 'esm',
    target: 'es2022',
    platform: 'browser',
    loader: { '.wgsl': 'text' },
    metafile: true,
    plugins: [
      {
        name: 'global-cloud-native-observer',
        setup(plugin) {
          plugin.onLoad({ filter: /src[\\/]render[\\/]sceneWorker\.ts$/ }, async ({ path }) => ({
            contents: `import ${JSON.stringify(probe)};\n${await readFile(path, 'utf8')}`,
            loader: 'ts',
          }));
        },
      },
    ],
  });
  const copied = await Promise.all([
    copyCloudAssets(config.stage),
    cp('packages/cesiumCore/Assets/IAU2006_XYS', resolve(config.stage, 'assets/IAU2006_XYS'), {
      recursive: true,
    }),
    copyFile('tests/browser/globalClouds/viewer.mjs', resolve(fixtures, 'viewer.js')),
    copyFile(resolve(config.earthFixtureDirectory, 'earth-0.jpg'), resolve(fixtures, 'earth-0.jpg')),
    copyFile(resolve(config.earthFixtureDirectory, 'earth-1.jpg'), resolve(fixtures, 'earth-1.jpg')),
    copyFile(config.satelliteFixture, resolve(fixtures, 'satellite.jpg')),
  ]);
  return {
    assets: copied[0],
    entries: await Promise.all(
      Object.entries(staged.metafile.outputs)
        .filter(([, item]) => item.entryPoint !== undefined)
        .map(async ([path, item]) => ({ source: item.entryPoint, path, sha256: hash(await readFile(path)) }))
    ),
  };
}

function distribution(values) {
  const sorted = [...values].sort((a, b) => a - b);
  assert.ok(sorted.length > 0 && sorted.every(Number.isFinite));
  return {
    count: sorted.length,
    median: sorted[Math.floor(sorted.length / 2)],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    maximum: sorted.at(-1),
  };
}

function summarizeTiming(raw) {
  const frames = new Map();
  const labels = {};
  for (const pass of raw.passes) {
    assert.ok(pass.end >= pass.start && pass.end > 0);
    const frame = frames.get(pass.frame) ?? { start: pass.start, end: pass.end, cloud: 0 };
    const milliseconds = (pass.end - pass.start) / 1e6;
    frame.start = Math.min(frame.start, pass.start);
    frame.end = Math.max(frame.end, pass.end);
    if (/cloud/i.test(pass.label ?? '')) {
      frame.cloud += milliseconds;
    }
    frames.set(pass.frame, frame);
    (labels[pass.label ?? '(unlabeled)'] ??= []).push(milliseconds);
  }
  assert.equal(frames.size, raw.submissionTimes.length);
  assert.ok([...frames.values()].some((frame) => frame.cloud > 0));
  return {
    cloudMs: distribution([...frames.values()].map((frame) => frame.cloud)),
    frameGpuMs: distribution([...frames.values()].map((frame) => (frame.end - frame.start) / 1e6)),
    submitIntervalMs: distribution(
      raw.submissionTimes.slice(1).map((value, index) => value - raw.submissionTimes[index])
    ),
    passes: Object.fromEntries(
      Object.entries(labels).map(([label, values]) => [label, distribution(values)])
    ),
  };
}

async function pixels(page, before, after) {
  return page.evaluate(
    async ([a, b]) => {
      const canvas = new OffscreenCanvas(2560, 1440);
      const context = canvas.getContext('2d', { willReadFrequently: true });
      async function load(data) {
        const image = await createImageBitmap(await (await fetch('data:image/png;base64,' + data)).blob());
        const { width, height } = image;
        if (width !== canvas.width || height !== canvas.height) {
          image.close();
          throw new Error(`Expected a native 2560×1440 PNG, measured ${width}×${height}.`);
        }
        context.drawImage(image, 0, 0);
        image.close();
        return context.getImageData(0, 0, canvas.width, canvas.height).data;
      }
      async function average(images) {
        const first = await load(images[0]);
        if (images.length === 1) return first;
        const result = Float32Array.from(first);
        for (const data of images.slice(1)) {
          const frame = await load(data);
          for (let i = 0; i < frame.length; i++) result[i] += frame[i];
        }
        for (let i = 0; i < result.length; i++) result[i] /= images.length;
        return result;
      }
      const source = await average(a);
      const target = await average(b);
      let darkened = 0;
      let brightened = 0;
      let sum = 0;
      let signed = 0;
      for (let i = 0; i < source.length; i += 4) {
        const delta =
          (target[i] - source[i]) * 0.2126 +
          (target[i + 1] - source[i + 1]) * 0.7152 +
          (target[i + 2] - source[i + 2]) * 0.0722;
        sum += Math.abs(delta);
        signed += delta;
        if (delta > 1) brightened++;
        if (delta < -1) darkened++;
      }
      return {
        sampled: source.length / 4,
        darkened,
        brightened,
        meanAbsoluteLuma: (sum * 4) / source.length,
        meanSignedLuma: (signed * 4) / source.length,
      };
    },
    [before, after].map((image) => [image].flat().map((png) => png.toString('base64')))
  );
}

async function checkProjection(page) {
  const values = await page.evaluate(() => window.globalCloudAcceptance.projection());
  const expected = [
    [0.5, 0.5],
    [0.75, 0.5],
    [0.25, 0.5],
    [0.5, 0],
    [0.5, 1],
    [1, 0.5],
    [0, 0.5],
    [0.5, 0.25],
  ];
  for (let i = 0; i < expected.length; i++) {
    for (let axis = 0; axis < 2; axis++) {
      assert.ok(Math.abs(values[i * 4 + axis] - expected[i][axis]) < 2e-6);
    }
  }
  assert.ok(Math.abs(values[5 * 4 + 3] - values[6 * 4 + 3]) <= 1 / 255, 'Antimeridian discontinuity.');
  return values;
}

async function mutate(page, settleFrames, report) {
  const wait = () => page.evaluate((count) => window.globalCloudAcceptance.frames(count), settleFrames);
  const state = () => page.evaluate(() => window.globalCloudAcceptance.state());
  const setMap = (value) => page.evaluate((map) => window.globalCloudAcceptance.setMap(map), value);
  const canvas = page.locator('canvas');
  for (const change of mutations) {
    const relief = change.reliefShadowStrength === 0;
    const count = relief ? 4 : 1;
    if (relief) {
      await page.evaluate((view) => window.globalCloudAcceptance.setPose(view), scenes[3]);
      await page.evaluate(() => window.globalCloudAcceptance.settleSurface());
    }
    const capture = async () => {
      const samples = [];
      for (let i = 0; i < count; i++) samples.push(await canvas.screenshot());
      return samples;
    };
    await setMap({});
    await wait();
    const baseline = await capture();
    const repeat = await pixels(page, baseline, await capture());
    const before = await state();
    await setMap(change);
    await wait();
    const changed = await capture();
    const after = await state();
    const delta = Object.fromEntries(
      Object.entries(after.counts).map(([key, value]) => [key, value - before.counts[key]])
    );
    const viewDispatches = {
      sky: after.cloud.viewStatistics.skyViewDispatches - before.cloud.viewStatistics.skyViewDispatches,
      aerial:
        after.cloud.viewStatistics.aerialPerspectiveDispatches -
        before.cloud.viewStatistics.aerialPerspectiveDispatches -
        (after.serial - before.serial),
      cloudSkyRows: after.cloud.skyRows - before.cloud.skyRows,
    };
    const difference = await pixels(page, baseline, changed);
    report.mutations.push({ change, delta, viewDispatches, difference, repeat });
    for (const name of [...stableCounts, 'atmosphereWrites']) {
      assert.equal(delta[name], 0, JSON.stringify({ change, name, delta }));
    }
    assert.equal(delta.mapWrites, 1);
    assert.equal(before.cloud.record, after.cloud.record);
    assert.deepEqual(viewDispatches, { sky: 0, aerial: 0, cloudSkyRows: 0 });
    if (relief) {
      assert.ok(
        difference.meanAbsoluteLuma > repeat.meanAbsoluteLuma + 0.004 &&
          difference.brightened + difference.darkened > repeat.brightened + repeat.darkened + 1000,
        JSON.stringify({ change, difference, repeat })
      );
      await page.evaluate((view) => window.globalCloudAcceptance.setPose(view), earth);
      await page.evaluate(() => window.globalCloudAcceptance.settleSurface());
    } else if (change.surfaceShadowStrength !== 0) {
      assert.ok(
        difference.meanAbsoluteLuma > repeat.meanAbsoluteLuma + 0.5,
        JSON.stringify({ change, difference, repeat })
      );
    }
    if (change.surfaceShadowStrength === 0) {
      assert.ok(difference.brightened > difference.darkened * 1.5, JSON.stringify(difference));
    }
  }
  await setMap({});
  await wait();
}

async function verifySurfaceShadowAltitudes(page, report, frameCount) {
  const wait = () => page.evaluate((count) => window.globalCloudAcceptance.frames(count), frameCount);
  const canvas = page.locator('canvas');
  for (const altitude of [300_000, 1_500_000]) {
    const pose = [...leo.pose];
    pose[2] = altitude;
    pose[3] = altitude === 300_000 ? -42 : -67;
    await page.evaluate((view) => window.globalCloudAcceptance.setPose(view), { ...leo, pose });
    await page.evaluate(() => window.globalCloudAcceptance.setMap({}));
    await wait();
    const shaded = await canvas.screenshot();
    await page.evaluate(() => window.globalCloudAcceptance.setMap({ surfaceShadowStrength: 0 }));
    await wait();
    const unshaded = await canvas.screenshot();
    const difference = await pixels(page, shaded, unshaded);
    report.surfaceShadowAltitudes.push({ altitude, difference });
    assert.ok(difference.brightened > Math.max(100, difference.darkened * 1.5), JSON.stringify(difference));
  }
}

async function verifyMotion(page, report, settleFrames) {
  const probe = () => page.evaluate(() => window.globalCloudAcceptance.state());
  const frames = (count) => page.evaluate((value) => window.globalCloudAcceptance.frames(value), count);
  const canvas = page.locator('canvas');
  const before = await canvas.screenshot();
  const phases = [];
  for (let i = 1; i <= 8; i++) {
    const pose = [...leo.pose];
    pose[0] += i * 0.16;
    pose[1] += i * 0.08;
    await page.evaluate((value) => window.globalCloudAcceptance.move(value), pose);
    await frames(2);
    const state = await probe();
    phases.push({ serial: state.serial, ...state.cloud.history });
  }
  const moving = await canvas.screenshot();
  await page.evaluate((value) => window.globalCloudAcceptance.move(value), leo.pose);
  await frames(settleFrames);
  const restored = await canvas.screenshot();
  report.motion = {
    phases,
    moving: await pixels(page, before, moving),
    restored: await pixels(page, before, restored),
  };
  assert.ok(report.motion.moving.meanAbsoluteLuma > 0.3);
  assert.ok(report.motion.restored.meanAbsoluteLuma < report.motion.moving.meanAbsoluteLuma * 0.55);
  assert.ok(new Set(phases.map((phase) => phase.phase)).size > 2);
  assert.equal((await probe()).cloud.history.valid, true);
}

/** Verify each ordinary-cloud scale with frozen lighting and the production TAA renderer. */
async function verifyOrdinaryMotion(page, report, directory, settleFrames) {
  const modes = [
    { name: 'm1_global', view: leo, drift: 0.2, detail: 0, time: 22 },
    { name: 'm2_highalt', view: scenes[9], drift: 0, detail: 9, time: 27 },
    { name: 'm3_near3d', view: scenes[11], drift: 0, detail: 4, time: 9 },
  ];
  const canvas = page.locator('canvas');
  const state = () => page.evaluate(() => window.globalCloudAcceptance.state());
  const frames = () => page.evaluate((count) => window.globalCloudAcceptance.frames(count), settleFrames);
  const setClouds = (patch) => page.evaluate((value) => window.globalCloudAcceptance.setClouds(value), patch);
  const capture = (name, suffix) =>
    canvas.screenshot({ path: resolve(directory, `motion_${name}_${suffix}.png`), timeout: 60000 });
  for (const { name, view, drift, detail, time } of modes) {
    const motion = {
      enabled: true,
      speed: 0,
      timeOffsetSeconds: 0,
      globalDriftDegreesPerSecond: drift,
      detailAdvectionSpeed: detail,
      cycloneSpinDegreesPerSecond: 0,
    };
    const row = { name, altitude: view.pose[2], motion, time };
    report.ordinaryMotion.push(row);
    await page.evaluate((pose) => window.globalCloudAcceptance.setPose(pose), view);
    await page.evaluate(() => window.globalCloudAcceptance.settleSurface());
    await setClouds({ cyclones: [], globalMap: {}, motion });
    await frames();
    const baseline = await capture(name, 'start');
    row.static = await pixels(page, baseline, await canvas.screenshot());
    const before = await state();
    await setClouds({ motion: { ...motion, timeOffsetSeconds: time } });
    await frames();
    const shifted = await capture(name, 'offset');
    const after = await state();
    row.delta = await pixels(page, baseline, shifted);
    row.allocations = Object.fromEntries(
      stableCounts.map((key) => [key, after.counts[key] - before.counts[key]])
    );
    assert.ok(
      Object.values(row.allocations).every((count) => count === 0),
      JSON.stringify(row.allocations)
    );
    assert.equal(after.cloud.record, before.cloud.record);
    assert.ok(
      row.delta.meanAbsoluteLuma > Math.max(0.5, row.static.meanAbsoluteLuma * 1.5),
      JSON.stringify(row)
    );

    if (name === 'm1_global') {
      // The volume and ocean receiver should agree with the same positive (eastward) map rotation.
      const longitudeOffsetDegrees = drift * time;
      await setClouds({ globalMap: { longitudeOffsetDegrees }, motion: { enabled: false } });
      await frames();
      const fixed = await canvas.screenshot();
      row.lockstep = await pixels(page, shifted, fixed);
      await setClouds({ globalMap: { longitudeOffsetDegrees, surfaceShadowStrength: 0 } });
      await frames();
      row.oceanShadow = await pixels(page, fixed, await canvas.screenshot());
      assert.ok(
        row.lockstep.meanAbsoluteLuma < Math.max(0.75, 2 * row.static.meanAbsoluteLuma) &&
          row.lockstep.meanAbsoluteLuma < row.delta.meanAbsoluteLuma * 0.1,
        JSON.stringify(row)
      );
      assert.ok(
        row.oceanShadow.brightened > Math.max(100, 1.5 * row.oceanShadow.darkened),
        JSON.stringify(row)
      );
    }
    if (name === 'm3_near3d') {
      await setClouds({ motion: { ...motion, speed: 12, timeOffsetSeconds: time } });
      const startState = await state();
      const { frames: observed, pngs } = await page.evaluate(() =>
        window.globalCloudAcceptance.motionWindow(16, true)
      );
      const endState = await state();
      const [start, end] = pngs.map((png) => Buffer.from(png, 'base64'));
      await Promise.all([
        writeFile(resolve(directory, `motion_${name}_live_start.png`), start),
        writeFile(resolve(directory, `motion_${name}_live_end.png`), end),
      ]);
      row.live = {
        difference: await pixels(page, start, end),
        frames: observed,
        allocations: Object.fromEntries(
          stableCounts.map((key) => [key, endState.counts[key] - startState.counts[key]])
        ),
        contentResets: endState.counts.contentResets - startState.counts.contentResets,
      };
      assert.equal(observed.length, 16);
      assert.equal(row.live.contentResets, 0);
      assert.deepEqual(endState.resources, startState.resources);
      assert.ok(
        Object.values(row.live.allocations).every((count) => count === 0),
        JSON.stringify(row.live.allocations)
      );
      assert.ok(
        observed.every(
          (frame, index) =>
            frame.history.valid &&
            frame.contentResets === startState.counts.contentResets &&
            (index === 0 ||
              (frame.serial === observed[index - 1].serial + 1 &&
                frame.cycloneWrites === observed[index - 1].cycloneWrites + 1 &&
                frame.billowMetres > observed[index - 1].billowMetres &&
                frame.turns === 0))
        ),
        JSON.stringify(observed)
      );
      assert.ok(row.live.difference.meanAbsoluteLuma > 0.5, JSON.stringify(row.live.difference));
    }
    console.log(`${name} native mean absolute luma ${row.delta.meanAbsoluteLuma.toFixed(3)}`);
  }
}

async function portClosed(port) {
  return new Promise((done) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.end();
      done(false);
    });
    socket.once('error', (error) => done(error.code === 'ECONNREFUSED'));
  });
}

/** Run actual full-size Viewer captures and persist observations before releasing the test-owned browser and server. */
export async function main(configPath, outputOverride, mode = 'taa') {
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(mode, 'taa');
  assert.deepEqual([config.width, config.height], [2560, 1440]);
  const directory = resolve(projectRoot, outputOverride ?? config.captureDirectory);
  await mkdir(directory, { recursive: true });
  const report = {
    status: 'running',
    mode,
    scenes: [],
    mutations: [],
    surfaceShadowAltitudes: [],
    ordinaryMotion: [],
    errors: [],
  };
  let host;
  let browser;
  let page;
  let watchdog;
  let didDestroy = false;
  try {
    report.build = await stageViewer(config);
    report.display = await readPrimaryDisplayMode();
    assert.deepEqual(
      [report.display.physicalWidth, report.display.physicalHeight],
      [config.width, config.height]
    );
    host = await startServer('127.0.0.1', 0, config.stage);
    report.serverPort = host.server.address().port;
    browser = await chromium.launch({
      executablePath: config.browserExecutable,
      headless: false,
      args: ['--window-position=0,0', '--force-device-scale-factor=1', '--enable-unsafe-webgpu'],
    });
    watchdog = setTimeout(() => {
      void browser.close();
    }, config.deadlineMs);
    report.browserVersion = browser.version();
    page = await browser.newPage({ viewport: null });
    page.on('pageerror', (error) => report.errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') report.errors.push(message.text());
    });
    const session = await browser.newBrowserCDPSession();
    const workerSession = await page.context().newCDPSession(page);
    const { targetInfo } = await workerSession.send('Target.getTargetInfo');
    const { windowId } = await session.send('Browser.getWindowForTarget', { targetId: targetInfo.targetId });
    const processInfo = (await session.send('SystemInfo.getProcessInfo')).processInfo;
    report.browserPid = processInfo.find((item) => item.type === 'browser')?.id;
    await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'fullscreen' } });
    await page.bringToFront();
    await page.goto(host.url + '/tests/browser/globalClouds/index.html');
    await page.waitForFunction(
      ([width, height]) =>
        window.globalCloudAcceptance &&
        innerWidth === width &&
        innerHeight === height &&
        devicePixelRatio === 1,
      [config.width, config.height]
    );
    report.initial = await page.evaluate((options) => window.globalCloudAcceptance.initialize(options), {
      width: config.width,
      height: config.height,
      initial: scenes[0],
      aa: mode,
      clouds: { cyclones: [] },
    });
    assert.equal(report.initial.state.adapter.vendor, 'nvidia');
    assert.equal(report.initial.state.adapter.architecture, 'lovelace');
    assert.deepEqual(report.initial.canvas, [config.width, config.height]);
    assert.deepEqual(report.initial.state.extent, [config.width, config.height]);
    assert.deepEqual(report.initial.state.cloud.texture, [4096, 2048, 13]);
    assert.deepEqual(report.initial.state.cloud.history.extent, [640, 360]);
    await page.evaluate((count) => window.globalCloudAcceptance.frames(count), config.settleFrames);

    for (const [index, scene] of scenes.entries()) {
      await page.evaluate((view) => window.globalCloudAcceptance.setPose(view), scene);
      await page.evaluate((map) => window.globalCloudAcceptance.setMap(map), scene.map ?? {});
      const camera = await page.evaluate(() => window.globalCloudAcceptance.settleSurface());
      await page.evaluate((count) => window.globalCloudAcceptance.frames(count), config.settleFrames);
      const screenshot = scene.name + '.png';
      const png = await page
        .locator('canvas')
        .screenshot({ path: resolve(directory, screenshot), timeout: 60000 });
      assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [config.width, config.height]);
      const row = { ...scene, screenshot, sha256: hash(png), camera };
      if (scene.budgetMs !== undefined) {
        row.timing = summarizeTiming(
          await page.evaluate((count) => window.globalCloudAcceptance.timing(count), config.timingFrames)
        );
      }
      row.state = await page.evaluate(() => window.globalCloudAcceptance.state());
      assert.deepEqual(row.state.cloud.history.extent, [640, 360]);
      report.scenes.push(row);
      console.log(
        `${screenshot}${row.timing ? ` cloud p50/p95 ${row.timing.cloudMs.median.toFixed(3)}/${row.timing.cloudMs.p95.toFixed(3)} ms` : ''}`
      );
      if (index === 2) {
        report.projection = await checkProjection(page);
      }
    }
    report.cloudBudget = report.scenes
      .filter((scene) => scene.timing)
      .map(({ name, budgetMs, timing }) => ({
        name,
        budgetMs,
        p95: timing.cloudMs.p95,
        passed: timing.cloudMs.p95 < budgetMs,
      }));
    {
      await page.evaluate((view) => window.globalCloudAcceptance.setPose(view), leo);
      await page.evaluate((count) => window.globalCloudAcceptance.frames(count), config.settleFrames);
      await verifyMotion(page, report, config.settleFrames);
      const before = await page.evaluate(() => window.globalCloudAcceptance.state());
      await page.evaluate(() => window.globalCloudAcceptance.setMap({ contrast: 1.7 }));
      await page.evaluate((count) => window.globalCloudAcceptance.frames(count), 4);
      const after = await page.evaluate(() => window.globalCloudAcceptance.state());
      report.taaMutation = {
        frames: after.serial - before.serial,
        aerial:
          after.cloud.viewStatistics.aerialPerspectiveDispatches -
          before.cloud.viewStatistics.aerialPerspectiveDispatches,
        sky: after.cloud.viewStatistics.skyViewDispatches - before.cloud.viewStatistics.skyViewDispatches,
        mapWrites: after.counts.mapWrites - before.counts.mapWrites,
        resetReason: after.cloud.history.resetReason,
      };
      // The existing TAA projection advances its aerial LUT once per raster
      // frame. Verify the edit adds no dispatch on top of that cadence.
      assert.equal(report.taaMutation.aerial, report.taaMutation.frames);
      assert.equal(report.taaMutation.sky, 0);
      assert.equal(report.taaMutation.mapWrites, 1);
      assert.equal(report.taaMutation.resetReason, 'cloud-content');
    }
    await page.evaluate((view) => window.globalCloudAcceptance.setPose(view), earth);
    await page.evaluate(() => window.globalCloudAcceptance.settleSurface());
    await mutate(page, config.settleFrames, report);
    await verifySurfaceShadowAltitudes(page, report, config.settleFrames);
    await verifyOrdinaryMotion(page, report, directory, config.settleFrames);
    report.closed = await page.evaluate(() => window.globalCloudAcceptance.close());
    didDestroy = true;
    assert.deepEqual(report.closed, {
      final: {
        before: report.closed.final.before,
        after: { textures: 0, buffers: 0, registry: 0 },
        errors: [],
      },
      errors: [],
    });
    assert.deepEqual(report.errors, []);
    assert.ok(
      report.cloudBudget.every((scene) => scene.passed),
      JSON.stringify(report.cloudBudget)
    );
    report.status = 'passed';
  } catch (error) {
    report.status = 'failed';
    report.failure = error.stack ?? String(error);
    if (page !== undefined && !page.isClosed() && report.initial !== undefined && !didDestroy) {
      report.failureState = await page
        .evaluate(() => window.globalCloudAcceptance.state())
        .catch(() => undefined);
      report.closed = await page.evaluate(() => window.globalCloudAcceptance.close()).catch(() => undefined);
    }
    throw error;
  } finally {
    if (watchdog !== undefined) clearTimeout(watchdog);
    try {
      if (browser !== undefined) {
        await browser.close();
        report.browserClosed = !browser.isConnected();
      }
    } finally {
      if (host !== undefined) {
        await closeServer(host.server);
        report.serverClosed = await portClosed(report.serverPort);
      }
      await writeFile(resolve(directory, 'results.json'), JSON.stringify(report, null, 2) + '\n');
      console.log(resolve(directory, 'results.json'));
    }
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await main(process.argv[2] ?? 'tools/globalCloudAcceptanceConfig.json', process.argv[3], process.argv[4]);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
