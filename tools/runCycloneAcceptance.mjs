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

const phase = '.ai/subagents_tasks/2026-11-24/horizon-regional-cloud-stage1';
const baselineUrl = '/testAssets/cyclone/cyclone_cat5_256.mzcv';
const baselineFile = phase + '/phase-b-assets/cyclone_cat5_256.mzcv';
const bundledFile = 'src/render/features/volume/clouds/assets/cyclone_cat5_384.mzcv';
const afternoon = '2025-11-18T17:00:00Z';
const cyclone = {
  longitudeDegrees: -55,
  latitudeDegrees: 22,
  radiusMetres: 600_000,
  baseAltitudeMetres: 600,
  topAltitudeMetres: 15_000,
  eyeClearStrength: 1,
};
const south = { ...cyclone, longitudeDegrees: 158, latitudeDegrees: -18, hemisphere: 'south' };
const hfwVortex = {
  longitudeDegrees: -55,
  latitudeDegrees: 22,
  radiusMetres: 62_000,
  baseAltitudeMetres: 450,
  topAltitudeMetres: 14_800,
  rotationDegrees: 25,
  densityScale: 1.25,
  eyeClearStrength: 1,
};
const leo = { pose: [-63, 18.5, 400_000, -31, 65], fov: 80, date: afternoon };
const inside = { pose: [-55.12, 21.92, 4200, 12, 52], fov: 68, date: afternoon };
const globalLeo = { pose: [-61, -37, 400_000, -36, 120], fov: 56, date: '2025-11-18T13:00:00Z' };
const map = { enabled: true };

const scenes = [
  { name: '01_cyclone384_space_14000km', pose: [-49, 8, 14_000_000, -90, 0], fov: 69, date: afternoon },
  { name: '02_cyclone384_leo_400km', ...leo, volume: 384, timing: true },
  { name: '03_cyclone384_terminator_400km', ...leo, date: '2025-11-18T20:44:00Z' },
  {
    name: '04_cyclone384_stratosphere_35km',
    pose: [-56.05, 21.15, 42_000, -24, 52],
    fov: 76,
    date: afternoon,
  },
  { name: '05_cyclone384_inside_eye_3800m', ...inside },
  {
    name: '06_cyclone384_hfw_vortex_flythrough',
    pose: [-55.28, 21.74, 9200, -14, 38],
    fov: 74,
    date: '2025-11-18T20:10:00Z',
    hfwVortex: true,
  },
  {
    name: '07_cyclone384_south_cw',
    pose: [150.1, -21.4, 400_000, -31, 66],
    fov: 80,
    date: '2025-11-18T02:05:00Z',
    southern: true,
  },
  { name: '08_cyclone256_leo_400km', ...leo, volume: 256, timing: true },
  { name: '09_cyclone256_inside_eye_3800m', ...inside, volume: 256 },
];

const modes = [
  { name: 'm1_global', view: globalLeo, cyclones: [], times: [0, 15], rates: [0.12, 0, 0] },
  { name: 'm2_highalt', view: globalLeo, cyclones: [], times: [0, 15], rates: [0, 3, 0] },
  { name: 'm3_near3d', view: inside, cyclones: [cyclone], times: [0, 15], rates: [0, 3, 0] },
  { name: 'm4_spin', view: leo, cyclones: [cyclone], times: [0, 15], rates: [0, 0, 4] },
  { name: 'm5_combined', view: leo, cyclones: [cyclone], times: [0, 10, 20], rates: [0.08, 2, 3] },
];

const allocationCounters = [
  'imageRequests',
  'fetchRequests',
  'uploads',
  'textures',
  'samplers',
  'pipelines',
  'bindGroups',
  'layouts',
];
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

function motion(
  [globalDriftDegreesPerSecond, detailAdvectionSpeed, cycloneSpinDegreesPerSecond],
  timeOffsetSeconds,
  speed = 0
) {
  return {
    enabled: true,
    speed,
    timeOffsetSeconds,
    globalDriftDegreesPerSecond,
    detailAdvectionSpeed,
    cycloneSpinDegreesPerSecond,
  };
}

function deltas(before, after) {
  return Object.fromEntries(
    Object.entries(before.counts).map(([key, value]) => [key, after.counts[key] - value])
  );
}

function noAllocations(counts, includeBuffers = true) {
  return allocationCounters.every((key) => counts[key] === 0) && (!includeBuffers || counts.buffers === 0);
}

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
  const cycloneFixtures = resolve(projectRoot, '.tmp/.build/browserTests/cyclone');
  await mkdir(cycloneFixtures, { recursive: true });
  const copied = await Promise.all([
    copyCloudAssets(config.stage),
    cp('packages/cesiumCore/Assets/IAU2006_XYS', resolve(config.stage, 'assets/IAU2006_XYS'), {
      recursive: true,
    }),
    copyFile('tests/browser/globalClouds/viewer.mjs', resolve(fixtures, 'viewer.js')),
    copyFile(resolve(config.earthFixtureDirectory, 'earth-0.jpg'), resolve(fixtures, 'earth-0.jpg')),
    copyFile(resolve(config.earthFixtureDirectory, 'earth-1.jpg'), resolve(fixtures, 'earth-1.jpg')),
    copyFile(baselineFile, resolve(cycloneFixtures, 'cyclone_cat5_256.mzcv')),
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

async function pixels(page, before, after, extent = [2560, 1440]) {
  return page.evaluate(
    async ([a, b, extent]) => {
      const canvas = new OffscreenCanvas(...extent);
      const context = canvas.getContext('2d', { willReadFrequently: true });
      async function load(data) {
        const image = await createImageBitmap(await (await fetch('data:image/png;base64,' + data)).blob());
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        image.close();
        return context.getImageData(0, 0, canvas.width, canvas.height).data;
      }
      const source = await load(a);
      const target = await load(b);
      let darkened = 0;
      let brightened = 0;
      let sum = 0;
      for (let i = 0; i < source.length; i += 4) {
        const delta =
          (target[i] - source[i]) * 0.2126 +
          (target[i + 1] - source[i + 1]) * 0.7152 +
          (target[i + 2] - source[i + 2]) * 0.0722;
        sum += Math.abs(delta);
        if (delta > 1) brightened++;
        if (delta < -1) darkened++;
      }
      return {
        sampled: source.length / 4,
        darkened,
        brightened,
        changedPixels: darkened + brightened,
        meanAbsoluteLuma: (sum * 4) / source.length,
      };
    },
    [before.toString('base64'), after.toString('base64'), extent]
  );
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

function acceptance(page) {
  return {
    state: () => page.evaluate(() => window.globalCloudAcceptance.state()),
    pose: (view) => page.evaluate((view) => window.globalCloudAcceptance.setPose(view), view),
    clouds: (patch) => page.evaluate((patch) => window.globalCloudAcceptance.setClouds(patch), patch),
    frames: (count) => page.evaluate((count) => window.globalCloudAcceptance.frames(count), count),
    timing: async (count) =>
      summarizeTiming(await page.evaluate((count) => window.globalCloudAcceptance.timing(count), count)),
    motionWindow: (count) =>
      page.evaluate((count) => window.globalCloudAcceptance.motionWindow(count), count),
    close: () => page.evaluate(() => window.globalCloudAcceptance.close()),
  };
}

async function capture(page, path, config) {
  const png = await page.locator('canvas').screenshot({ path, timeout: 60000 });
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [config.width, config.height]);
  return png;
}

async function verifyMotion(page, test, report, directory, config, selectedModes) {
  const canvas = page.locator('canvas');
  for (const mode of selectedModes) {
    const row = {
      name: mode.name,
      rates: mode.rates,
      view: mode.view,
      captures: [],
      transitions: [],
      gates: {},
    };
    report.motion.push(row);
    await test.pose(mode.view);
    await test.clouds({ cyclones: mode.cyclones, globalMap: map, motion: motion(mode.rates, 0) });
    await test.frames(config.settleFrames);
    const before = await test.state();
    let previous;
    let latest;
    let first;
    for (const [index, time] of mode.times.entries()) {
      if (index > 0) {
        await test.clouds({ motion: motion(mode.rates, time) });
        await test.frames(config.settleFrames);
      }
      const screenshot = `motion_${mode.name}_t${index}.png`;
      latest = await capture(page, resolve(directory, screenshot), config);
      first ??= latest;
      row.captures.push({ screenshot, timeSeconds: time, sha256: hash(latest) });
      if (previous !== undefined) {
        row.transitions.push(await pixels(page, previous, latest));
      }
      previous = latest;
    }
    const after = await test.state();
    row.counts = deltas(before, after);
    row.gates.loaded = noAllocations(row.counts) && before.cloud.record === after.cloud.record;
    row.gates.visible = row.transitions.every((delta) => delta.meanAbsoluteLuma > 0.3);

    if (mode.name === 'm1_global') {
      const staticCheck = await canvas.screenshot();
      row.staticRepeat = await pixels(page, latest, staticCheck);
      const deg = mode.rates[0] * mode.times.at(-1);
      await test.clouds({ globalMap: { ...map, longitudeOffsetDegrees: deg }, motion: { enabled: false } });
      await test.frames(config.settleFrames);
      const fixedOffset = await canvas.screenshot();
      row.fixedLongitudeOffset = await pixels(page, latest, fixedOffset);
      await test.clouds({ globalMap: { ...map, longitudeOffsetDegrees: deg, surfaceShadowStrength: 0 } });
      await test.frames(config.settleFrames);
      const unshadowed = await canvas.screenshot();
      row.surfaceShadow = await pixels(page, fixedOffset, unshadowed);
      // At native 2560x1440 under 4x4 Bayer TAA, static repeats carry ~0.2-0.5 luma of STBN/phase noise;
      // require lockstep error to stay tiny (<4% of actual drift and within TAA phase noise) and shadow visible.
      const driftDelta = row.transitions[0].meanAbsoluteLuma;
      row.gates.lockstep =
        row.fixedLongitudeOffset.meanAbsoluteLuma < Math.max(0.85, row.staticRepeat.meanAbsoluteLuma * 3.5) &&
        row.fixedLongitudeOffset.meanAbsoluteLuma < driftDelta * 0.04 &&
        row.surfaceShadow.brightened > 100;
    }
    if (mode.name === 'm2_highalt') {
      row.coarseEnvelope = await pixels(page, first, latest, [80, 45]);
      row.gates.envelope = row.coarseEnvelope.meanAbsoluteLuma < row.transitions[0].meanAbsoluteLuma;
    }
    if (mode.name === 'm5_combined') {
      const stationary = await canvas.screenshot();
      row.staticRepeat = await pixels(page, latest, stationary);
      await test.clouds({ motion: motion(mode.rates, 20, 1) });
      const start = await test.state();
      const firstLive = await canvas.screenshot();
      const frames = await test.motionWindow(20);
      const end = await test.state();
      const lastLive = await capture(page, resolve(directory, 'motion_m5_live_end.png'), config);
      const timeAfterCapture = (await test.state()).cloud.motionElapsed;
      const liveTime = 20 + timeAfterCapture;
      const liveTiming = await test.timing(config.timingFrames);
      await test.clouds({ motion: motion(mode.rates, liveTime) });
      await test.frames(config.settleFrames);
      const reference = await capture(page, resolve(directory, 'motion_m5_live_pinned.png'), config);
      const screen = await pixels(page, firstLive, lastLive);
      const counts = deltas(start, end);
      row.live = {
        frames,
        pixels: screen,
        counts,
        timing: liveTiming,
        reference: { timeSeconds: liveTime, delta: await pixels(page, lastLive, reference) },
      };
      row.gates.live =
        noAllocations(counts) &&
        end.cloud.history.valid &&
        counts.contentResets === 0 &&
        frames.every((frame) => frame.history.valid && frame.contentResets === start.counts.contentResets) &&
        frames.length === 20 &&
        frames.slice(1).every((frame, index) => {
          const preceding = frames[index];
          return (
            frame.serial === preceding.serial + 1 &&
            frame.cycloneWrites === preceding.cycloneWrites + 1 &&
            frame.elapsedSeconds > preceding.elapsedSeconds &&
            frame.turns > preceding.turns &&
            frame.wisp[0] > preceding.wisp[0] &&
            frame.billowMetres > preceding.billowMetres &&
            frame.cycloneEast.some((value, i) => value !== preceding.cycloneEast[i])
          );
        }) &&
        screen.meanAbsoluteLuma > row.staticRepeat.meanAbsoluteLuma + 0.01;
    }
    console.log(
      `${mode.name} luma deltas ${row.transitions.map((value) => value.meanAbsoluteLuma.toFixed(3)).join(', ')}`
    );
  }
}

async function verifySouthernMutation(page, test, report, config) {
  const before = await test.state();
  const moved = {
    ...south,
    rotationDegrees: 45,
    longitudeDegrees: 157.75,
    densityScale: 0.78,
    hemisphere: 'north',
  };
  const initial = await page.locator('canvas').screenshot();
  await test.clouds({ cyclones: [moved] });
  await test.frames(config.settleFrames);
  const after = await test.state();
  const changed = await page.locator('canvas').screenshot();
  const counts = deltas(before, after);
  report.mutation = {
    before: before.cloud.config.cyclones,
    after: after.cloud.config.cyclones,
    counts,
    pixelDelta: await pixels(page, initial, changed),
  };
  report.mutation.passed =
    noAllocations(counts) &&
    counts.cycloneWrites === 1 &&
    before.cloud.record === after.cloud.record &&
    after.cloud.config.cyclones[0].hemisphere === 'north' &&
    report.mutation.pixelDelta.meanAbsoluteLuma > 0.3;
}

/** Capture actual cyclone materials and isolated motion modes on the native fullscreen Viewer. */
export async function main(
  directory = resolve(projectRoot, phase, 'phase-b-captures/b2-run'),
  configPath = 'tools/globalCloudAcceptanceConfig.json'
) {
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  config.stage = '.tmp/.build/cycloneAcceptance/distribution';
  await mkdir(directory, { recursive: true });
  config.settleFrames = Math.max(32, config.settleFrames);
  const lowExtent = [Math.ceil(config.width / 4), Math.ceil(config.height / 4)];
  const runStarted = Date.now();
  const report = { status: 'running', aa: 'taa', lowExtent, scenes: [], motion: [], errors: [], volumes: {} };
  let host;
  let browser;
  let watchdog;
  let deadlineReached = false;
  let test;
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
    // A cold Edge profile prepares distinct native Bayer/repair shaders for
    // both material variants. Keep that time out of the timing windows.
    report.deadlineMs = Math.max(config.deadlineMs, 900_000);
    watchdog = setTimeout(() => {
      deadlineReached = true;
      void browser.close();
    }, report.deadlineMs);
    report.browserVersion = browser.version();
    const page = await browser.newPage({ viewport: null });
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
      initial: globalLeo,
      aa: 'taa',
      clouds: { globalMap: map },
    });
    test = acceptance(page);
    assert.equal(report.initial.state.adapter.vendor, 'nvidia');
    assert.equal(report.initial.state.adapter.architecture, 'lovelace');
    assert.deepEqual(report.initial.canvas, [config.width, config.height]);
    assert.deepEqual(report.initial.state.extent, [config.width, config.height]);
    assert.deepEqual(report.initial.state.cloud.texture, [4096, 2048, 13]);
    assert.equal(report.initial.state.cloud.cyclone, undefined);
    assert.equal(report.initial.state.counts.cycloneWrites, 0);
    assert.deepEqual(report.initial.state.cloud.history.extent, lowExtent);
    await test.frames(config.settleFrames);

    report.initialElapsedMs = Date.now() - runStarted;
    await verifyMotion(page, test, report, directory, config, modes.slice(0, 2));

    const volumeStarted = Date.now();
    await test.clouds({ cyclones: [cyclone], motion: { enabled: false } });
    report.bundledVolumeReadyMs = Date.now() - volumeStarted;
    for (const scene of scenes) {
      await test.pose(scene);
      if (scene.hfwVortex) await test.clouds({ cyclones: [hfwVortex] });
      if (scene.southern) await test.clouds({ cyclones: [south] });
      if (scene.name.startsWith('08_')) {
        const baselineStarted = Date.now();
        await test.clouds({
          cyclones: [{ ...cyclone, url: new URL(baselineUrl, host.url).href }],
          motion: { enabled: false },
        });
        report.baselineVolumeReadyMs = Date.now() - baselineStarted;
      }
      await test.frames(config.settleFrames);
      const screenshot = scene.name + '.png';
      const png = await capture(page, resolve(directory, screenshot), config);
      const state = await test.state();
      const row = { ...scene, screenshot, sha256: hash(png), state };
      assert.deepEqual(state.cloud.history.extent, lowExtent);
      assert.equal(state.cloud.history.valid, true);
      assert.equal(state.cloud.cyclone.width, scene.volume ?? 384);
      if (scene.timing) {
        const bytes = await readFile(scene.volume === 256 ? baselineFile : bundledFile);
        const { width, height, depth } = state.cloud.cyclone;
        row.timing = await test.timing(config.timingFrames);
        report.volumes[scene.volume] = {
          dimensions: [width, height, depth],
          rgba8TextureBytes: width * height * depth * 4,
          compressedBytes: bytes.byteLength,
          sha256: hash(bytes),
          timing: row.timing,
        };
      }
      report.scenes.push(row);
      console.log(
        `${screenshot}${row.timing ? ' cloud p95 ' + row.timing.cloudMs.p95.toFixed(3) + ' ms' : ''}`
      );
      if (scene.southern) {
        await verifySouthernMutation(page, test, report, config);
        await verifyMotion(page, test, report, directory, config, modes.slice(2));
      }
    }
    report.gates = {
      orbitalCloudBudget: [384, 256].every((width) => report.volumes[width].timing.cloudMs.p95 < 4),
      southernMutation: report.mutation.passed,
      motion: report.motion.every((row) => Object.values(row.gates).every(Boolean)),
    };
    report.closed = await test.close();
    test = undefined;
    assert.deepEqual(report.closed.final.after, { textures: 0, buffers: 0, registry: 0 });
    assert.deepEqual(report.closed.final.errors, []);
    assert.deepEqual(report.closed.errors, []);
    assert.deepEqual(report.errors, []);
    assert.ok(Object.values(report.gates).every(Boolean), JSON.stringify(report.gates));
    report.status = 'passed';
  } catch (error) {
    report.status = 'failed';
    report.failure = deadlineReached
      ? `Native browser deadline reached after ${report.deadlineMs} ms. ${error.message}`
      : (error.stack ?? String(error));
    if (test !== undefined) {
      report.failureState = await test.state().catch(() => undefined);
      report.closed = await test.close().catch(() => undefined);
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
      report.elapsedMs = Date.now() - runStarted;
      await writeFile(resolve(directory, 'results.json'), JSON.stringify(report, null, 2) + '\n');
      console.log(resolve(directory, 'results.json'));
    }
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await main(process.argv[2], process.argv[3]);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
