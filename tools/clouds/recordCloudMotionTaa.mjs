import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { copyCloudAssets } from '../build.mjs';
import { readPrimaryDisplayMode } from '../performance/readPrimaryDisplayMode.mjs';
import { closeServer, projectRoot, readProjectConfig, runNode, startServer } from '../projectTools.mjs';

const radians = Math.PI / 180;
const longitude = -54.2;
const latitude = -40.5;
const afternoon = '2025-11-18T13:00:00Z';
const defaultDirectory =
  '.ai/subagents_tasks/2026-11-24/horizon-regional-cloud-stage1/stage3-integration/recordings';

// Apparent solar longitude and local sidereal time (low-order Meeus equations).
// Elevation is geometric, matching the camera's local tangent frame.
function solarPosition(ms, lon, lat) {
  const days = ms / 86400000 - 10957.5; // Days since J2000 noon.
  const centuries = days / 36525;
  const anomaly = (357.52911 + 35999.05029 * centuries) * radians;
  const omega = (125.04 - 1934.136 * centuries) * radians;
  const apparentLongitude =
    (280.46646 +
      36000.76983 * centuries +
      (1.914602 - 0.004817 * centuries) * Math.sin(anomaly) +
      0.019993 * Math.sin(2 * anomaly) +
      0.000289 * Math.sin(3 * anomaly) -
      0.00569 -
      0.00478 * Math.sin(omega)) *
    radians;
  const obliquity = (23.439291 - 0.0130042 * centuries + 0.00256 * Math.cos(omega)) * radians;
  const declination = Math.asin(Math.sin(obliquity) * Math.sin(apparentLongitude));
  const ra = Math.atan2(Math.cos(obliquity) * Math.sin(apparentLongitude), Math.cos(apparentLongitude));
  const hourAngle =
    (280.46061837 + 360.98564736629 * days + lon - 0.00478 * Math.sin(omega) * Math.cos(obliquity)) *
      radians -
    ra;
  const phi = lat * radians;
  const east = -Math.cos(declination) * Math.sin(hourAngle);
  const north =
    Math.sin(declination) * Math.cos(phi) - Math.cos(declination) * Math.cos(hourAngle) * Math.sin(phi);
  const up =
    Math.sin(declination) * Math.sin(phi) + Math.cos(declination) * Math.cos(hourAngle) * Math.cos(phi);
  return { elevation: Math.asin(up) / radians, azimuth: (360 + Math.atan2(east, north) / radians) % 360 };
}

/** Solve the descending 5-degree crossing to the nearest millisecond in the solar model. */
export function sunsetGeometry() {
  let early = Date.parse('2025-11-18T18:00:00Z');
  let late = Date.parse('2025-11-18T23:59:59Z');
  while (late - early > 1) {
    const mid = Math.floor((early + late) / 2);
    if (solarPosition(mid, longitude, latitude).elevation > 5) early = mid;
    else late = mid;
  }
  const ms =
    Math.abs(solarPosition(early, longitude, latitude).elevation - 5) <
    Math.abs(solarPosition(late, longitude, latitude).elevation - 5)
      ? early
      : late;
  return { date: new Date(ms).toISOString(), ...solarPosition(ms, longitude, latitude) };
}

const sunset = sunsetGeometry();
const ease = (t) => t * t * (3 - 2 * t);
const descentStops = [
  [0, 26000, -34],
  [35, 12000, -28],
  [75, 3800, -22],
  [115, 1350, -8],
  [149, 400, 14],
];
const clips = {
  above_flight: {
    file: '01_above_cloud_sea_flight_2560x1440.mp4',
    frames: 120,
    fov: 68,
    date: afternoon,
    keyframes: { 0: 'keyframe_01_above_start.png', 60: 'keyframe_01_above_mid.png' },
    pose(i) {
      const t = ease(i / 119);
      return [longitude + 0.00045 * i, latitude + 0.00045 * i, 3800, -22 + 4 * t, 125 + 14 * t];
    },
  },
  below_sunset: {
    file: '02_below_sunset_pan_2560x1440.mp4',
    frames: 120,
    fov: 68,
    date: sunset.date,
    keyframes: { 0: 'keyframe_02_below_sunset_start.png', 60: 'keyframe_02_below_sunset_sun.png' },
    pose(i) {
      const t = ease(i / 119);
      const arc = (20 * i) / 6371008.8;
      const bearing = sunset.azimuth * radians;
      const phi = latitude * radians;
      const lat = Math.asin(
        Math.sin(phi) * Math.cos(arc) + Math.cos(phi) * Math.sin(arc) * Math.cos(bearing)
      );
      const lon =
        longitude +
        Math.atan2(
          Math.sin(bearing) * Math.sin(arc) * Math.cos(phi),
          Math.cos(arc) - Math.sin(phi) * Math.sin(lat)
        ) /
          radians;
      return [lon, lat / radians, 400, 11 + 4 * t, sunset.azimuth - 16 + 32 * t];
    },
  },
  descent: {
    file: '03_stratosphere_to_below_descent_2560x1440.mp4',
    frames: 150,
    fov: 66,
    date: afternoon,
    keyframes: {
      0: 'keyframe_03_descent_26km.png',
      35: 'keyframe_03_descent_12km.png',
      75: 'keyframe_03_descent_3800m.png',
      115: 'keyframe_03_descent_1350m.png',
      149: 'keyframe_03_descent_400m.png',
    },
    pose(i) {
      const endIndex = descentStops.findIndex(([frame], index) => index > 0 && frame >= i);
      const [start, h0, p0] = descentStops[endIndex - 1];
      const [end, h1, p1] = descentStops[endIndex];
      const t = ease((i - start) / (end - start));
      return [longitude, latitude, h0 * (h1 / h0) ** t, p0 + (p1 - p0) * t, 125];
    },
  },
};
async function stageViewer(config) {
  await runNode(['tools/shaders/checkWgsl.mjs', 'tools/shaders/wgslConfig.json']);
  const project = await readProjectConfig('tools/projectConfig.json');
  const fixtures = resolve(projectRoot, '.tmp/.build/browserTests/globalClouds');
  await mkdir(fixtures, { recursive: true });
  const probe = resolve(projectRoot, 'tests/browser/globalClouds/probe.mjs').replaceAll('\\', '/');
  await build({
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
  await Promise.all([
    copyCloudAssets(config.stage),
    cp('packages/cesiumCore/Assets/IAU2006_XYS', resolve(config.stage, 'assets/IAU2006_XYS'), {
      recursive: true,
    }),
    copyFile('tests/browser/globalClouds/viewer.mjs', resolve(fixtures, 'viewer.js')),
    copyFile(resolve(config.earthFixtureDirectory, 'earth-0.jpg'), resolve(fixtures, 'earth-0.jpg')),
    copyFile(resolve(config.earthFixtureDirectory, 'earth-1.jpg'), resolve(fixtures, 'earth-1.jpg')),
    copyFile(config.satelliteFixture, resolve(fixtures, 'satellite.jpg')),
  ]);
}

async function recordClip(page, name, directory, fps) {
  const clip = clips[name];
  const initial = { pose: clip.pose(0), date: clip.date, fov: clip.fov };
  const baseline = await page.evaluate(async (view) => {
    const viewer = window.globalCloudAcceptance;
    await viewer.setPose(view);
    await viewer.settleSurface();
    await viewer.frames(24);
    return viewer.state();
  }, initial);
  const canvas = page.locator('canvas');
  let historyValidAllFrames = true;
  let last = baseline;
  async function* screenshots() {
    for (let i = 0; i < clip.frames; ++i) {
      last = await page.evaluate(async (pose) => {
        const viewer = window.globalCloudAcceptance;
        await viewer.move(pose);
        await viewer.frames(1);
        return viewer.state();
      }, clip.pose(i));
      historyValidAllFrames &&= last.cloud.history.valid === true;
      const png = await canvas.screenshot({ type: 'png', timeout: 60000 });
      if (i === 0) {
        assert.equal(png.toString('ascii', 12, 16), 'IHDR');
        assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [2560, 1440]);
      }
      if (clip.keyframes[i]) await writeFile(resolve(directory, clip.keyframes[i]), png);
      yield png;
    }
  }
  const ffmpeg = spawn(
    'ffmpeg.exe',
    [
      '-y',
      '-f',
      'image2pipe',
      '-vcodec',
      'png',
      '-framerate',
      String(fps),
      '-i',
      '-',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-crf',
      '16',
      '-preset',
      'medium',
      '-movflags',
      '+faststart',
      resolve(directory, clip.file),
    ],
    { stdio: ['pipe', 'ignore', 'inherit'], windowsHide: true }
  );
  const closed = once(ffmpeg, 'close');
  try {
    // pipeline waits for stdin drain before requesting more screenshots.
    await Promise.all([
      pipeline(screenshots(), ffmpeg.stdin),
      closed.then(([code, signal]) => assert.equal(code, 0, 'ffmpeg stopped: ' + (signal ?? code))),
    ]);
  } finally {
    if (ffmpeg.exitCode === null && ffmpeg.signalCode === null && ffmpeg.pid) ffmpeg.kill();
    await closed;
  }
  return {
    name,
    file: clip.file,
    frames: clip.frames,
    fps,
    initial,
    keyframes: clip.keyframes,
    historyValidAllFrames,
    contentResetsDelta: last.counts.contentResets - baseline.counts.contentResets,
    seaLightingDispatchesDelta:
      last.cloud.statistics.seaLightingDispatches - baseline.cloud.statistics.seaLightingDispatches,
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      'out-dir': { type: 'string', default: defaultDirectory },
      clips: { type: 'string', default: Object.keys(clips).join(',') },
      fps: { type: 'string', default: '30' },
      edge: { type: 'string', default: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' },
    },
  });
  const names = values.clips.split(',').map((s) => s.trim());
  assert.ok(
    names.every((name) => Object.hasOwn(clips, name)) && new Set(names).size === names.length,
    'Provide unique clip names from ' + Object.keys(clips).join(', ')
  );
  const fps = Number(values.fps);
  assert.ok(Number.isFinite(fps) && fps > 0, '--fps must be a positive number');
  const directory = resolve(projectRoot, values['out-dir']);
  const config = await readProjectConfig('tools/globalCloudAcceptanceConfig.json');
  const report = { status: 'running', sunset, clips: [], errors: [] };
  await mkdir(directory, { recursive: true });
  let host, browser, page;
  let initialized = false;
  try {
    await stageViewer(config);
    const mode = await readPrimaryDisplayMode();
    const width = mode.physicalWidth,
      height = mode.physicalHeight;
    assert.deepEqual([width, height], [2560, 1440]);
    report.display = mode;
    host = await startServer('127.0.0.1', 0, config.stage);
    browser = await chromium.launch({
      executablePath: values.edge,
      headless: false,
      args: ['--window-position=0,0', '--force-device-scale-factor=1', '--enable-unsafe-webgpu'],
    });
    // Chromium disallows an explicit deviceScaleFactor with viewport:null.
    // Force the native device scale via the launch switch and measure DPR below.
    page = await browser.newPage({ viewport: null });
    page.on('pageerror', (e) => report.errors.push(e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') report.errors.push(m.text());
    });
    const session = await browser.newBrowserCDPSession();
    const workerSession = await page.context().newCDPSession(page);
    const { targetInfo } = await workerSession.send('Target.getTargetInfo');
    const { windowId } = await session.send('Browser.getWindowForTarget', { targetId: targetInfo.targetId });
    await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'fullscreen' } });
    await page.bringToFront();
    await page.goto(host.url + '/tests/browser/globalClouds/index.html');
    await page.waitForFunction(
      ([w, h]) =>
        window.globalCloudAcceptance && innerWidth === w && innerHeight === h && devicePixelRatio === 1,
      [width, height]
    );
    const first = clips[names[0]];
    const opened = await page.evaluate((options) => window.globalCloudAcceptance.initialize(options), {
      width,
      height,
      aa: 'taa',
      initial: { pose: first.pose(0), date: first.date, fov: first.fov },
      clouds: {
        enabled: true,
        coverage: 0.44,
        globalMap: { enabled: true },
        regionalSea: { enabled: true, globalMapCoupling: 1 },
        motion: { enabled: true, speed: 1, detailAdvectionSpeed: 1.5, globalDriftDegreesPerSecond: 0.008 },
      },
    });
    initialized = true;
    assert.deepEqual(opened.canvas, [width, height]);
    assert.deepEqual(opened.state.extent, [width, height]);
    for (const name of names) report.clips.push(await recordClip(page, name, directory, fps));
  } catch (error) {
    report.errors.push(error.stack ?? String(error));
    throw error;
  } finally {
    try {
      if (initialized) {
        report.closed = await page.evaluate(() => window.globalCloudAcceptance.close());
        assert.deepEqual(report.closed.final.after, { textures: 0, buffers: 0, registry: 0 });
        assert.deepEqual(report.closed.final.errors, []);
        assert.deepEqual(report.closed.errors, []);
      }
      if (report.clips.length === names.length) {
        assert.deepEqual(report.errors, []);
        report.status = 'passed';
      }
    } finally {
      if (report.status !== 'passed') report.status = 'failed';
      try {
        await browser?.close();
      } finally {
        try {
          if (host) await closeServer(host.server);
        } finally {
          await writeFile(
            resolve(directory, 'recordings_summary.json'),
            JSON.stringify(report, null, 2) + '\n'
          );
        }
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
