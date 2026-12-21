/**
 * Formal Scene Worker 10-Scene Cloud Benchmark & Ground-Truth Regression Runner (M0–M4).
 *
 * Uses production `/dist/mapzeta.js` + `/dist/workers/` (sole Scene Worker GPUCommandEncoder,
 * real Atmosphere High/Standard, real Reverse-Z depth, real Scene TAA & AA-off HDR paths,
 * async hardware `timestamp-query`, and opt-in `@group(3)` atomic diagnostic counters).
 *
 * Usage:
 *   node tools/cloudBench/runCloudBenchmark.mjs --mode capture-reference
 *   node tools/cloudBench/runCloudBenchmark.mjs --mode evaluate --tag M1
 */

import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { readProjectConfig, projectRoot } from '../projectTools.mjs';
import { compareImages, inspectNightQuantization, readPng } from './imageMetrics.mjs';

const require = createRequire(resolve(projectRoot, 'package.json'));
const { chromium } = require('playwright-core');

const BENCH_ROOT = resolve(projectRoot, '.tmp/.build/cloudBench');
const REF_DIR = resolve(BENCH_ROOT, 'reference');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
};

function parseArgs(argv) {
  const opts = { mode: 'capture-reference', tag: 'v0.7.0-m0', quality: null, skip1440: false, unlockFps: false, only: null };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mode' && argv[i + 1]) opts.mode = argv[++i];
    else if (a === '--tag' && argv[i + 1]) opts.tag = argv[++i];
    else if (a === '--quality' && argv[i + 1]) opts.quality = argv[++i];
    else if (a === '--skip-1440') opts.skip1440 = true;
    else if (a === '--unlock-fps') opts.unlockFps = true;
    else if (a === '--only' && argv[i + 1]) opts.only = new Set(argv[++i].split(',').map((s) => s.trim()).filter(Boolean));
  }
  return opts;
}

function queryGpuClockSnapshot() {
  try {
    const out = execFileSync(
      'nvidia-smi',
      ['--query-gpu=name,clocks.gr,clocks.max.gr,pstate', '--format=csv,noheader'],
      { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim();
    const parts = out.split(',').map((s) => s.trim());
    if (parts.length >= 4) {
      return { name: parts[0], clockMHz: parts[1], maxClockMHz: parts[2], pstate: parts[3] };
    }
  } catch {
    // Non-NVIDIA host or nvidia-smi unavailable.
  }
  return null;
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.floor((s.length - 1) * p)));
  return s[idx];
}

function summarizeTimings(samples, pairedDisplayOffMs = null) {
  if (samples.length === 0) {
    return { count: 0, fieldP50: 0, fieldMax: 0, marchP50: 0, marchP95: 0, overrideP50: 0, resolveP50: 0, compositeP50: 0, displayP50: 0, displayOffP50: null, displayDeltaP50: null, totalP50: 0, totalP95: 0, totalMax: 0 };
  }
  const f = samples.map((s) => s.fieldMs);
  const m = samples.map((s) => s.marchMs);
  const ov = samples.map((s) => s.overrideMs ?? 0);
  const r = samples.map((s) => s.resolveMs);
  const c = samples.map((s) => s.compositeMs);
  const d = samples.map((s) => s.displayMs);
  const dispDelta = pairedDisplayOffMs === null ? null : Math.max(0, percentile(d, 0.5) - pairedDisplayOffMs);
  // Same-frame total cloud cost: cloudPassesMs + paired display delta (when TAA paired control measured)
  const sameFrameTotals = samples.map((s) =>
    s.cloudPassesMs + (s.compositeMs > 0 || pairedDisplayOffMs === null ? 0 : Math.max(0, s.displayMs - pairedDisplayOffMs))
  );
  return {
    count: samples.length,
    fieldP50: Number(percentile(f, 0.5).toFixed(3)),
    fieldMax: Number(Math.max(...f).toFixed(3)),
    marchP50: Number(percentile(m, 0.5).toFixed(3)),
    marchP95: Number(percentile(m, 0.95).toFixed(3)),
    overrideP50: Number(percentile(ov, 0.5).toFixed(3)),
    resolveP50: Number(percentile(r, 0.5).toFixed(3)),
    compositeP50: Number(percentile(c, 0.5).toFixed(3)),
    displayP50: Number(percentile(d, 0.5).toFixed(3)),
    displayOffP50: pairedDisplayOffMs === null ? null : Number(pairedDisplayOffMs.toFixed(3)),
    displayDeltaP50: dispDelta === null ? null : Number(dispDelta.toFixed(3)),
    totalP50: Number(percentile(sameFrameTotals, 0.5).toFixed(3)),
    totalP95: Number(percentile(sameFrameTotals, 0.95).toFixed(3)),
    totalMax: Number(Math.max(...sameFrameTotals).toFixed(3)),
  };
}

function summarizeCounters(c) {
  if (!c || c.totalPixels === 0) return null;
  const hit = Math.max(1, c.shellHitPixels);
  return {
    width: c.width,
    height: c.height,
    totalPixels: c.totalPixels,
    shellHitPct: Number(((c.shellHitPixels / c.totalPixels) * 100).toFixed(2)),
    partialClippedPct: Number(((c.partialClippedPixels / c.totalPixels) * 100).toFixed(2)),
    nonZeroCloudPct: Number(((c.nonZeroCloudPixels / c.totalPixels) * 100).toFixed(2)),
    earlyExitPctOfHit: Number(((c.earlyExitPixels / hit) * 100).toFixed(2)),
    budgetExhaustedPixels: c.budgetExhaustedPixels,
    maxSteps: c.maxSteps,
    avgDensityCallsAll: Number((c.densityCalls / c.totalPixels).toFixed(2)),
    avgDensityCallsHit: Number((c.densityCalls / hit).toFixed(2)),
    avgRadianceCallsHit: Number((c.radianceCalls / hit).toFixed(2)),
    nonZeroSampleRatio: Number((c.nonZeroDensitySamples / Math.max(1, c.densityCalls)).toFixed(3)),
    avgEmptySkipMetresHit: Number((c.emptySkipMetres / hit).toFixed(1)),
    avgRemainingTransHit: Number((c.remainingTransSum / hit).toFixed(4)),
    densityCalls: c.densityCalls,
    radianceCalls: c.radianceCalls,
    queue0Tiles: c.queue0Tiles,
    queue1Tiles: c.queue1Tiles,
    queue2Tiles: c.queue2Tiles,
  };
}

async function startServer() {
  const server = createServer(async (req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
    if (pathname === '/favicon.ico') {
      res.writeHead(204).end();
      return;
    }
    const full =
      pathname === '/' || pathname === '/bench.html'
        ? resolve(projectRoot, 'tools/cloudBench/page.html')
        : resolve(projectRoot, pathname.replace(/^\/+/, ''));
    try {
      const body = await readFile(full);
      res.writeHead(200, { 'Content-Type': MIME[extname(full)] || 'application/octet-stream' }).end(body);
    } catch {
      res.writeHead(404).end('Not found: ' + pathname);
    }
  });
  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', ok);
  });
  return { server, url: 'http://127.0.0.1:' + server.address().port };
}

/** 10 canonical M0–M4 regression scenes on the formal MapZeta Scene Worker. */
const SCENES = [
  {
    id: '01_ground_cloudBank_80m',
    label: 'Ground Horizon CloudBank (80m, pitch 12°, sun 38°, TAA + Atmo High)',
    iso: '2026-03-20T08:30:00Z',
    hdr: { enabled: true, pipeline: 'cesium', cesium: { tonemapper: 'ACES', exposure: 1.0, gamma: 2.2 } },
    aa: { mode: 'taa' },
    atmoQuality: 'high',
    ev100: 14.3,
    light: { kind: 'sun' },
    cam: { altM: 80, yawDeg: 75, pitchDeg: 12, fovDeg: 54 },
    clouds: { enabled: true, preset: 'cloudBank', windSpeedMetresPerSecond: 0, goldenRimStrength: 1.0, goldenRimWidth: 1.0 },
    roi: { x0: 0.0, y0: 0.0, x1: 1.0, y1: 0.72 },
    multiRes: true,
    pairedControl: true,
  },
  {
    id: '02_flight_congestus_2800m',
    label: 'Flight Inside Formal Congestus (2800m inside 900..4100m shell, pitch -2°, sun 60°)',
    iso: '2026-03-20T10:15:00Z',
    hdr: { enabled: true, pipeline: 'cesium', cesium: { tonemapper: 'ACES', exposure: 1.0, gamma: 2.2 } },
    aa: { mode: 'taa' },
    atmoQuality: 'high',
    ev100: 14.9,
    light: { kind: 'sun' },
    cam: { altM: 2800, yawDeg: 95, pitchDeg: -2, fovDeg: 54 },
    clouds: { enabled: true, preset: 'congestus', windSpeedMetresPerSecond: 0, goldenRimStrength: 1.0, goldenRimWidth: 1.0 },
    roi: { x0: 0.0, y0: 0.0, x1: 1.0, y1: 1.0 },
    multiRes: true,
    pairedControl: true,
  },
  {
    id: '03_aerial_weatherFront_12km',
    label: 'Aerial 12km WeatherFront (12km, pitch -28°, sun 53°)',
    iso: '2026-03-20T14:30:00Z',
    hdr: { enabled: true, pipeline: 'cesium', cesium: { tonemapper: 'ACES', exposure: 1.0, gamma: 2.2 } },
    aa: { mode: 'taa' },
    atmoQuality: 'high',
    ev100: 14.9,
    light: { kind: 'sun' },
    cam: { altM: 12000, yawDeg: 70, pitchDeg: -28, fovDeg: 54 },
    clouds: { enabled: true, preset: 'weatherFront', windSpeedMetresPerSecond: 0, goldenRimStrength: 1.0, goldenRimWidth: 1.0 },
    roi: { x0: 0.0, y0: 0.15, x1: 1.0, y1: 1.0 },
    multiRes: true,
  },
  {
    id: '04_sunset_backlit_fair',
    label: 'Sunrise/Sunset Backlit Golden Rim (350m, sun +7°, fair)',
    iso: '2026-03-20T06:34:00Z',
    hdr: { enabled: true, pipeline: 'cesium', cesium: { tonemapper: 'ACES', exposure: 1.0, gamma: 2.2 } },
    aa: { mode: 'taa' },
    atmoQuality: 'high',
    ev100: 13.7,
    light: { kind: 'sun' },
    cam: { altM: 350, yawDeg: 90, pitchDeg: 9, fovDeg: 54 },
    clouds: { enabled: true, preset: 'fair', windSpeedMetresPerSecond: 0, goldenRimStrength: 1.15, goldenRimWidth: 1.1 },
    roi: { x0: 0.15, y0: 0.15, x1: 0.85, y1: 0.72 },
    multiRes: true,
  },
  {
    id: '05_fullmoon_night_fair',
    label: 'Full-Moon Night Fair (2026-04-02 02:00Z, EV100 -2.2, FP16 quantization gate)',
    iso: '2026-04-02T02:00:00Z',
    hdr: { enabled: true, pipeline: 'cesium', cesium: { tonemapper: 'ACES', exposure: 1.0, gamma: 2.2 } },
    aa: { mode: 'taa' },
    atmoQuality: 'high',
    ev100: -2.2,
    moon: { enabled: true, elevDeg: 34, azDeg: 95, lux: 0.4 },
    light: { kind: 'sun' },
    cam: { altM: 350, yawDeg: 95, pitchDeg: 14, fovDeg: 54 },
    clouds: { enabled: true, preset: 'fair', windSpeedMetresPerSecond: 0, goldenRimStrength: 0.0, goldenRimWidth: 1.0 },
    roi: { x0: 0.0, y0: 0.0, x1: 1.0, y1: 0.7 },
    nightGate: true,
  },
  {
    id: '06_dusk_to_night_handover',
    label: 'Dusk -> Full-Moon Handover (tests solar-to-lunar cache & history reset)',
    preIso: '2026-03-20T17:58:00Z',
    iso: '2026-04-02T02:00:00Z',
    hdr: { enabled: true, pipeline: 'cesium', cesium: { tonemapper: 'ACES', exposure: 1.0, gamma: 2.2 } },
    aa: { mode: 'taa' },
    atmoQuality: 'high',
    ev100: -2.2,
    moon: { enabled: true, elevDeg: 34, azDeg: 95, lux: 0.4 },
    light: { kind: 'sun' },
    cam: { altM: 350, yawDeg: 95, pitchDeg: 14, fovDeg: 54 },
    clouds: { enabled: true, preset: 'fair', windSpeedMetresPerSecond: 0, goldenRimStrength: 0.0, goldenRimWidth: 1.0 },
    roi: { x0: 0.0, y0: 0.0, x1: 1.0, y1: 0.7 },
    nightGate: true,
  },
  {
    id: '07_silhouette_building_taa',
    label: 'Foreground Tower + Thin Spire Silhouette under Scene TAA (Cov(T,S) gate)',
    iso: '2026-03-20T08:30:00Z',
    hdr: { enabled: true, pipeline: 'cesium', cesium: { tonemapper: 'ACES', exposure: 1.0, gamma: 2.2 } },
    aa: { mode: 'taa' },
    atmoQuality: 'high',
    ev100: 14.3,
    light: { kind: 'sun' },
    cam: { altM: 350, yawDeg: 90, pitchDeg: 10, fovDeg: 54 },
    clouds: { enabled: true, preset: 'cloudBank', windSpeedMetresPerSecond: 0, goldenRimStrength: 1.0, goldenRimWidth: 1.0 },
    models: [
      { altM: 320, eastM: 760, northM: 0, sizeUpM: 380, sizeEastM: 70, sizeNorthM: 90, color: [0.85, 0.87, 0.9, 1.0] },
      { altM: 600, eastM: 760, northM: 0, sizeUpM: 220, sizeEastM: 6, sizeNorthM: 6, color: [0.18, 0.2, 0.24, 1.0] },
    ],
    roi: { x0: 0.35, y0: 0.05, x1: 0.65, y1: 0.95 },
  },
  {
    id: '08_terrain_piercing_clouds',
    label: 'High-Relief Ridge Piercing Cloud Layer (high Partial clipped-pixel stress)',
    iso: '2026-03-20T08:30:00Z',
    hdr: { enabled: true, pipeline: 'cesium', cesium: { tonemapper: 'ACES', exposure: 1.0, gamma: 2.2 } },
    aa: { mode: 'taa' },
    atmoQuality: 'high',
    ev100: 14.5,
    light: { kind: 'sun' },
    cam: { altM: 2450, yawDeg: 90, pitchDeg: -10, fovDeg: 54 },
    clouds: { enabled: true, preset: 'cloudBank', windSpeedMetresPerSecond: 0, goldenRimStrength: 1.0, goldenRimWidth: 1.0 },
    models: [
      { altM: 1350, eastM: 3800, northM: 0, sizeUpM: 1850, sizeEastM: 1100, sizeNorthM: 2200, color: [0.28, 0.32, 0.26, 1.0] },
      { altM: 2380, eastM: 3800, northM: -200, sizeUpM: 520, sizeEastM: 480, sizeNorthM: 700, color: [0.42, 0.44, 0.46, 1.0] },
    ],
    roi: { x0: 0.15, y0: 0.15, x1: 0.85, y1: 0.92 },
  },
  {
    id: '09_fast_pan_flight_sequence',
    label: 'Fast Pan + Forward Flight Inside Congestus (temporal stability & peak GPU ms)',
    iso: '2026-03-20T10:15:00Z',
    hdr: { enabled: true, pipeline: 'cesium', cesium: { tonemapper: 'ACES', exposure: 1.0, gamma: 2.2 } },
    aa: { mode: 'taa' },
    atmoQuality: 'high',
    ev100: 14.9,
    light: { kind: 'sun' },
    cam: { altM: 2800, yawDeg: 85, pitchDeg: -2, fovDeg: 54 },
    clouds: { enabled: true, preset: 'congestus', windSpeedMetresPerSecond: 10, goldenRimStrength: 1.0, goldenRimWidth: 1.0 },
    motionSteps: 6,
    roi: { x0: 0.0, y0: 0.0, x1: 1.0, y1: 1.0 },
  },
  {
    id: '10_aa_off_unreal_horizon',
    label: 'AA-off CloudHdrCompositePass + Unreal SDR + Atmosphere High Horizon',
    iso: '2026-03-20T08:30:00Z',
    hdr: {
      enabled: true,
      pipeline: 'unreal',
      unreal: {
        exposure: { mode: 'manual', physicalCamera: true, fStop: 16, shutterSpeed: 125, iso: 100, lensAttenuation: 0.78, compensation: 1 },
      },
    },
    aa: { mode: 'off' },
    atmoQuality: 'high',
    ev100: 14.3,
    light: { kind: 'sun' },
    cam: { altM: 350, yawDeg: 75, pitchDeg: 12, fovDeg: 54 },
    clouds: { enabled: true, preset: 'cloudBank', windSpeedMetresPerSecond: 0, goldenRimStrength: 1.0, goldenRimWidth: 1.0 },
    roi: { x0: 0.0, y0: 0.0, x1: 1.0, y1: 0.72 },
    multiRes: true,
    pairedControl: true,
  },
];

async function runSceneOnPage(page, scene, { width, height, dpr, cloudsEnabled = true, cloudQuality = null, sampleCount = 8, captureDiag = false, capturePngPath = null }) {
  const outW = width * dpr;
  const outH = height * dpr;
  const tStart = Date.now();
  const mark = (step) => {
    if (process.env.BENCH_TRACE) console.log(`  [trace ${((Date.now() - tStart) / 1000).toFixed(1)}s] ${scene.id}(clouds=${cloudsEnabled}): ${step}`);
  };
  mark('create+ready');
  const configResult = await page.evaluate(async ({ scene, width, height, dpr, cloudsEnabled, cloudQuality }) => {
    const jd = window.MapZeta.JulianDate.fromIso8601(scene.preIso || scene.iso);
    const makeEnv = (isPre) => {
      const moonCfg = !isPre && scene.moon
        ? {
            moonEnabled: true,
            moonIlluminanceLux: scene.moon.lux,
            moonDirectionWC: (() => {
              const e = (scene.moon.elevDeg * Math.PI) / 180;
              const a = (scene.moon.azDeg * Math.PI) / 180;
              return [Math.sin(e), Math.cos(e) * Math.sin(a), Math.cos(e) * Math.cos(a)];
            })(),
          }
        : { moonEnabled: false };
      return {
        atmosphere: { enabled: true, quality: scene.atmoQuality },
        sky: true,
        sun: { show: true },
        sunBloom: false,
        naturalLighting: { exposureEV100: isPre ? 12.6 : scene.ev100, ...moonCfg },
        light: scene.light,
        clouds: cloudsEnabled
          ? (cloudQuality ? { ...scene.clouds, quality: cloudQuality } : scene.clouds)
          : { enabled: false },
      };
    };

    await window.createCloudViewer({
      width,
      height,
      pixelRatio: dpr,
      clock: {
        currentTime: { dayNumber: jd.dayNumber, secondsOfDay: jd.secondsOfDay },
        shouldAnimate: false,
      },
      hdrConfiguration: scene.hdr,
      antiAliasingConfiguration: scene.aa,
      environment: makeEnv(Boolean(scene.preIso)),
    });
    await window.waitReady();

    if (scene.models) {
      for (const m of scene.models) {
        await window.addEnuBoxModel(m);
      }
    }

    await window.setLocalCamera(scene.cam.altM, scene.cam.yawDeg, scene.cam.pitchDeg, 0, 0, scene.cam.fovDeg);
    await window.waitFrames(8);

    // For dusk-to-night handover scene, switch time & moon live after dusk warmed up
    if (scene.preIso) {
      const jd2 = window.MapZeta.JulianDate.fromIso8601(scene.iso);
      await window.viewer.clock.configure({
        currentTime: { dayNumber: jd2.dayNumber, secondsOfDay: jd2.secondsOfDay },
        shouldAnimate: false,
      });
      await window.viewer.scene.configureEnvironment(makeEnv(false));
      await window.waitReady();
      await window.waitFrames(10);
    }

    const preSnap = await window.viewer.inspect();
    return {
      startSerial: preSnap.frameSerial,
      width: preSnap.width,
      height: preSnap.height,
    };
  }, { scene, width, height, dpr, cloudsEnabled, cloudQuality });

  // Motion sequence test (Scene 09)
  let motionResiduals = null;
  if (scene.motionSteps && cloudsEnabled && capturePngPath) {
    const frames = [];
    for (let s = 0; s < scene.motionSteps; s++) {
      await page.evaluate(async ({ scene, s }) => {
        await window.setLocalCamera(
          scene.cam.altM,
          scene.cam.yawDeg + s * 3.0,
          scene.cam.pitchDeg,
          s * 35.0,
          0,
          scene.cam.fovDeg
        );
        await window.waitFrames(2);
      }, { scene, s });
      await page.evaluate(async () => {
        await window.viewer.configureRenderLoop({ enabled: false, targetFrameRate: 240, loadTimeRatio: 0.5 });
      });
      const buf = await page.screenshot({ type: 'png', timeout: 60000 });
      frames.push(buf);
      await page.evaluate(async () => {
        await window.viewer.configureRenderLoop({ enabled: true, targetFrameRate: 240, loadTimeRatio: 0.5 });
      });
    }
    await writeFile(capturePngPath, frames[frames.length - 1]);
    // Also record final PNG as motion end frame and compute consecutive diff stats
    const { decodePng } = await import('./imageMetrics.mjs');
    const decoded = frames.map(decodePng);
    const stepDiffs = [];
    for (let i = 1; i < decoded.length; i++) {
      stepDiffs.push(compareImages(decoded[i - 1], decoded[i], scene.roi));
    }
    motionResiduals = {
      steps: scene.motionSteps,
      meanMae: Number((stepDiffs.reduce((a, b) => a + b.mae, 0) / stepDiffs.length).toFixed(3)),
      minPsnr: Number(Math.min(...stepDiffs.map((d) => d.psnr)).toFixed(2)),
    };
  }

  mark('collectSamples');
  // Collect steady-state GPU timestamps strictly from normal rAF frames (BEFORE any diagnostic probe!)
  const { snap, fresh } = await page.evaluate(async ({ sampleCount, startSerial }) => {
    return await window.collectCloudGpuSamples(sampleCount, startSerial);
  }, { sampleCount, startSerial: configResult.startSerial });

  // Capture opt-in hardware atomic counters on ONE separate frame AFTER normal timings!
  let counters = null;
  if (captureDiag && cloudsEnabled) {
    mark('diagCounters');
    const diagSnap = await page.evaluate(async () => {
      return await window.viewer.inspect({ cloudDiagnostics: true });
    });
    counters = summarizeCounters(diagSnap.gpu?.clouds?.counters);
  }

  // Pause render loop AFTER all real rAF timings & counters are collected so Chromium compositor snapshots cleanly.
  if (capturePngPath && !scene.motionSteps) {
    mark('screenshot');
    await page.evaluate(async () => {
      await window.viewer.configureRenderLoop({ enabled: false, targetFrameRate: 240, loadTimeRatio: 0.5 });
    });
    await page.screenshot({ path: capturePngPath, type: 'png', timeout: 60000 });
  }

  const pageErrors = await page.evaluate(() => {
    const copy = [...window.errors];
    window.errors.length = 0;
    return copy;
  });

  mark('destroy');
  await page.evaluate(() => window.destroyCloudViewer());
  mark('done');

  return {
    outputSize: `${configResult.width}x${configResult.height}`,
    requestedSize: `${outW}x${outH}`,
    adapter: {
      vendor: snap.gpu?.clouds?.adapterVendor ?? '',
      architecture: snap.gpu?.clouds?.adapterArchitecture ?? '',
      description: snap.gpu?.clouds?.adapterDescription ?? '',
      timestampsSupported: snap.gpu?.clouds?.timestampsSupported ?? false,
    },
    meta: {
      internalWidth: snap.gpu?.clouds?.internalWidth ?? outW,
      internalHeight: snap.gpu?.clouds?.internalHeight ?? outH,
      aaMode: snap.gpu?.clouds?.aaMode ?? '',
      hdrPipeline: snap.gpu?.clouds?.hdrPipeline ?? '',
      hasHorizon: snap.gpu?.clouds?.hasHorizon ?? false,
    },
    rawSamples: fresh,
    counters,
    motionResiduals,
    errors: pageErrors,
  };
}

async function main() {
  const opts = parseArgs(process.argv);
  const outDir = opts.mode === 'capture-reference' ? REF_DIR : resolve(BENCH_ROOT, opts.tag);
  await mkdir(outDir, { recursive: true });

  const config = await readProjectConfig(resolve(projectRoot, 'tools/projectConfig.json'));
  const host = await startServer();
  const browser = await chromium.launch({
    executablePath: config.tests.browserExecutable,
    headless: false,
    args: [
      '--enable-unsafe-webgpu',
      '--ignore-gpu-blocklist',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--window-size=1320,800',
      ...(opts.unlockFps ? ['--disable-frame-rate-limit', '--disable-gpu-vsync'] : []),
    ],
  });

  const report = {
    mode: opts.mode,
    tag: opts.tag,
    quality: opts.quality ?? 'default(high)',
    vsync: opts.unlockFps ? 'unlocked' : 'default',
    timestamp: new Date().toISOString(),
    adapter: null,
    scenes720p: [],
    multiResMatrix: [],
    errors: [],
  };

  try {
    // 1. Full 10-scene formal Scene Worker pass at 1280x720 (visual truth + counters + GPU ms)
    console.log(`\n=== M0–M4 Formal Scene Worker Cloud Benchmark [${opts.mode} / ${opts.tag}] ===`);
    console.log('--- Phase A: 10 Canonical Scenes @ 1280x720 (Real Scene Worker + Counters + PNGs) ---');
    {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
      const page = await ctx.newPage();
      page.on('pageerror', (e) => report.errors.push('pageerror(720p): ' + e.message));
      page.on('console', (m) => {
        if (m.type() === 'error') report.errors.push('console.error(720p): ' + m.text());
      });
      await page.goto(host.url + '/bench.html');
      await page.waitForFunction(() => window.readyToTest === true);

      const targetScenes = opts.only ? SCENES.filter((s) => opts.only.has(s.id)) : SCENES;
      for (const scene of targetScenes) {
        let pairedOffDisplayMs = null;
        if (scene.pairedControl) {
          const offRes = await runSceneOnPage(page, scene, {
            width: 1280,
            height: 720,
            dpr: 1,
            cloudsEnabled: false,
            sampleCount: 6,
            captureDiag: false,
          });
          pairedOffDisplayMs = percentile(offRes.rawSamples.map((s) => s.displayMs), 0.5);
        }
        const pngPath = resolve(outDir, `${scene.id}.png`);
        const res = await runSceneOnPage(page, scene, {
          width: 1280,
          height: 720,
          dpr: 1,
          cloudsEnabled: true,
          cloudQuality: opts.quality,
          sampleCount: 10,
          captureDiag: true,
          capturePngPath: pngPath,
        });
        if (!report.adapter) report.adapter = res.adapter;
        if (res.errors.length > 0) report.errors.push(...res.errors.map((e) => `${scene.id}: ${e}`));

        const timing = summarizeTimings(res.rawSamples, pairedOffDisplayMs);
        let quality = null;
        if (opts.mode === 'evaluate') {
          const refImg = await readPng(resolve(REF_DIR, `${scene.id}.png`));
          const candImg = await readPng(pngPath);
          quality = {
            full: compareImages(refImg, candImg),
            roi: compareImages(refImg, candImg, scene.roi),
          };
        }
        let nightQuant = null;
        if (scene.nightGate) {
          nightQuant = inspectNightQuantization(await readPng(pngPath), scene.roi);
        }

        const entry = {
          id: scene.id,
          label: scene.label,
          outputSize: res.outputSize,
          meta: res.meta,
          timing,
          counters: res.counters,
          nightQuant,
          motionResiduals: res.motionResiduals,
          quality,
        };
        report.scenes720p.push(entry);

        const cStr = res.counters
          ? `hit=${res.counters.shellHitPct}% clip=${res.counters.partialClippedPct}% Q=${res.counters.queue0Tiles}/${res.counters.queue1Tiles}/${res.counters.queue2Tiles} steps(hit)=${res.counters.avgDensityCallsHit} max=${res.counters.maxSteps} rad(hit)=${res.counters.avgRadianceCallsHit} skip=${res.counters.avgEmptySkipMetresHit}m`
          : 'no-counters';
        const gpuClock = queryGpuClockSnapshot();
        const clkStr = gpuClock ? ` clk=${gpuClock.clockMHz}(${gpuClock.pstate})` : '';
        const qStr = quality ? ` | ROI PSNR=${quality.roi.psnr}dB SSIM=${quality.roi.ssim}` : '';
        const deltaStr = timing.displayDeltaP50 === null ? 'n/a' : `+${timing.displayDeltaP50.toFixed(2)}`;
        console.log(
          `[720p] ${scene.id.padEnd(28)} | in=${res.meta.internalWidth}x${res.meta.internalHeight} field=${timing.fieldP50.toFixed(2)}/${timing.fieldMax.toFixed(2)} march=${timing.marchP50.toFixed(2)} ov=${timing.overrideP50.toFixed(2)} res=${timing.resolveP50.toFixed(2)} comp=${timing.compositeP50.toFixed(2)} disp=${timing.displayP50.toFixed(2)}(${deltaStr}) TOT(p50/p95)=${timing.totalP50.toFixed(2)}/${timing.totalP95.toFixed(2)}ms${clkStr} | ${cStr}${qStr}`
        );
      }
      await ctx.close();
    }

    // 2. Multi-Resolution Stress Matrix (1920x1080 and 2560x1440) on formal Scene Worker!
    if (!opts.skip1440) {
      console.log('\n--- Phase B: Multi-Resolution Formal Scene Worker Stress Matrix (1080p & 1440p) ---');
      const resSpecs = [
        { label: '1920x1080', width: 960, height: 540, dpr: 2 },
        { label: '2560x1440', width: 1280, height: 720, dpr: 2 },
      ];
      const multiScenes = SCENES.filter((s) => s.multiRes && (!opts.only || opts.only.has(s.id)));
      for (const rs of resSpecs) {
        const ctx = await browser.newContext({ viewport: { width: rs.width, height: rs.height }, deviceScaleFactor: rs.dpr });
        const page = await ctx.newPage();
        page.on('pageerror', (e) => report.errors.push(`pageerror(${rs.label}): ` + e.message));
        page.on('console', (m) => {
          if (m.type() === 'error') report.errors.push(`console.error(${rs.label}): ` + m.text());
        });
        await page.goto(host.url + '/bench.html');
        await page.waitForFunction(() => window.readyToTest === true);

        for (const scene of multiScenes) {
          let pairedOffDisplayMs = null;
          if (scene.pairedControl) {
            const offRes = await runSceneOnPage(page, scene, {
              width: rs.width,
              height: rs.height,
              dpr: rs.dpr,
              cloudsEnabled: false,
              sampleCount: 5,
              captureDiag: false,
            });
            pairedOffDisplayMs = percentile(offRes.rawSamples.map((s) => s.displayMs), 0.5);
          }
          const res = await runSceneOnPage(page, scene, {
            width: rs.width,
            height: rs.height,
            dpr: rs.dpr,
            cloudsEnabled: true,
            cloudQuality: opts.quality,
            sampleCount: 10,
            captureDiag: rs.label === '2560x1440',
          });
          if (res.errors.length > 0) report.errors.push(...res.errors.map((e) => `${rs.label}/${scene.id}: ${e}`));
          const timing = summarizeTimings(res.rawSamples, pairedOffDisplayMs);
          report.multiResMatrix.push({
            resolution: rs.label,
            outputSize: res.outputSize,
            sceneId: scene.id,
            meta: res.meta,
            timing,
            counters: res.counters,
          });
          const gpuClock = queryGpuClockSnapshot();
          const clkStr = gpuClock ? ` clk=${gpuClock.clockMHz}(${gpuClock.pstate})` : '';
          const cStr = res.counters
            ? ` | Q=${res.counters.queue0Tiles}/${res.counters.queue1Tiles}/${res.counters.queue2Tiles} steps(hit)=${res.counters.avgDensityCallsHit} max=${res.counters.maxSteps} rad(hit)=${res.counters.avgRadianceCallsHit}`
            : '';
          const deltaStr = timing.displayDeltaP50 === null ? 'n/a' : `+${timing.displayDeltaP50.toFixed(2)}`;
          console.log(
            `[${rs.label}] ${scene.id.padEnd(28)} | in=${res.meta.internalWidth}x${res.meta.internalHeight} field=${timing.fieldP50.toFixed(2)}/${timing.fieldMax.toFixed(2)} march=${timing.marchP50.toFixed(2)} ov=${timing.overrideP50.toFixed(2)} res=${timing.resolveP50.toFixed(2)} comp=${timing.compositeP50.toFixed(2)} disp=${timing.displayP50.toFixed(2)}(${deltaStr}) TOT(p50/p95/max)=${timing.totalP50.toFixed(2)}/${timing.totalP95.toFixed(2)}/${timing.totalMax.toFixed(2)}ms${clkStr}${cStr}`
          );
        }
        await ctx.close();
      }
    }

    const outJson = resolve(outDir, 'benchmark_report.json');
    if (opts.only) {
      try {
        const existing = JSON.parse(await readFile(outJson, 'utf8'));
        const byId = new Map(existing.scenes720p.map((e) => [e.id, e]));
        for (const e of report.scenes720p) byId.set(e.id, e);
        existing.scenes720p = SCENES.map((s) => byId.get(s.id)).filter(Boolean);
        existing.timestamp = report.timestamp;
        await writeFile(outJson, JSON.stringify(existing, null, 2));
      } catch {
        await writeFile(outJson, JSON.stringify(report, null, 2));
      }
    } else {
      await writeFile(outJson, JSON.stringify(report, null, 2));
    }
    console.log('\nSaved formal Scene Worker cloud benchmark ->', outJson);
    console.log('Total page/console errors:', report.errors.length);
    if (report.errors.length > 0) {
      console.error('Errors:', report.errors);
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
    host.server.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
