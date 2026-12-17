/// <reference lib="webworker" />
import {
  Cartesian3,
  Ellipsoid,
  JulianDate,
  Matrix3,
  Simon1994PlanetaryPositions,
  computeTemeToPseudoFixedMatrix,
} from '@cesium/core';
import {
  defaultUnifiedCloudSettings,
  highCloudSpecies,
  midCloudSpecies,
  normalizeUnifiedCloudSettings,
  type CloudShellAtlasId,
  type UnifiedCloudSettings,
  type UnifiedCloudTimingSnapshot,
} from '../../src/shared/volume/UnifiedClouds.js';
import {
  UnifiedCloudRenderer,
  type GlobalSynopticCycloneConfig,
  type UnifiedCloudFrameCamera,
  type UnifiedCloudFrameLight,
  type UnifiedCloudHighPackAsset,
  type UnifiedCloudHighPackId,
} from '../../src/render/features/volume/unifiedClouds/UnifiedCloudRenderer.js';

export interface CameraSpec {
  longitude: number;
  latitude: number;
  altitude: number;
  headingDeg: number;
  pitchDeg: number;
  fovDeg: number;
}

export const CAMERA_PRESETS: Record<string, CameraSpec & { label: string }> = {
  lowUp: {
    label: '云下远眺 (260 m)',
    longitude: 26.805,
    latitude: 2.865,
    altitude: 260,
    headingDeg: 150,
    pitchDeg: 19,
    fovDeg: 52,
  },
  groundUp: {
    label: '地面仰视 (50 m)',
    longitude: 26.82,
    latitude: 2.845,
    altitude: 50,
    headingDeg: 154,
    pitchDeg: 34,
    fovDeg: 56,
  },
  highSky: {
    label: '仰看高空云 (1.2 km)',
    longitude: 26.76326,
    latitude: 2.93272,
    altitude: 1200,
    headingDeg: 148,
    pitchDeg: 22,
    fovDeg: 54,
  },
  highZenith: {
    label: '仰视天顶 (1.2 km)',
    longitude: 26.76326,
    latitude: 2.93272,
    altitude: 1200,
    headingDeg: 148,
    pitchDeg: 52,
    fovDeg: 58,
  },
  highPass: {
    label: '穿高云层 (6.6 km)',
    longitude: 26.76326,
    latitude: 2.93272,
    altitude: 6600,
    headingDeg: 148,
    pitchDeg: 3,
    fovDeg: 56,
  },
  highAbove: {
    label: '万米俯瞰 (13.8 km)',
    longitude: 26.76326,
    latitude: 2.93272,
    altitude: 13800,
    headingDeg: 148,
    pitchDeg: -22,
    fovDeg: 54,
  },
  side: {
    label: '侧看浅积云 (2.2 km)',
    longitude: 26.76326,
    latitude: 2.93272,
    altitude: 2150,
    headingDeg: 150,
    pitchDeg: -5,
    fovDeg: 54,
  },
  above: {
    label: '俯看云海 (4.9 km)',
    longitude: 26.76326,
    latitude: 2.93272,
    altitude: 4850,
    headingDeg: 145,
    pitchDeg: -36,
    fovDeg: 54,
  },
  flythrough: {
    label: '穿云近景 (2.0 km)',
    longitude: 26.785,
    latitude: 2.905,
    altitude: 2000,
    headingDeg: 148,
    pitchDeg: 4,
    fovDeg: 56,
  },
  baseThick: {
    label: '云底仰视·厚云 (440 m)',
    longitude: 26.76326,
    latitude: 2.93272,
    altitude: 440,
    headingDeg: 165,
    pitchDeg: 46,
    fovDeg: 56,
  },
  baseEdge: {
    label: '云底仰视·云缘 (420 m)',
    longitude: 26.82,
    latitude: 2.84,
    altitude: 420,
    headingDeg: 155,
    pitchDeg: 48,
    fovDeg: 56,
  },
  horizon: {
    label: '地平线远眺 (2.8 km)',
    longitude: 26.76326,
    latitude: 2.93272,
    altitude: 2800,
    headingDeg: 150,
    pitchDeg: -4.5,
    fovDeg: 52,
  },
  heroTower: {
    label: '英雄塔云远景 (2.7 km)',
    longitude: 26.76326,
    latitude: 2.93272,
    altitude: 2650,
    headingDeg: 152,
    pitchDeg: 2.5,
    fovDeg: 50,
  },
  ue59Origin: {
    label: 'UE5.9 对标视角 (25 m)',
    longitude: 0.0,
    latitude: 0.0,
    altitude: 25,
    headingDeg: 90,
    pitchDeg: 18,
    fovDeg: 50,
  },
  ue59Orbit90: {
    label: 'UE5.9 转向90° (25 m)',
    longitude: 0.0,
    latitude: 0.0,
    altitude: 25,
    headingDeg: 0,
    pitchDeg: 18,
    fovDeg: 50,
  },
  stratosphere55k: {
    label: '平流层俯瞰 (55 km)',
    longitude: -28.0,
    latitude: 42.0,
    altitude: 55000,
    headingDeg: 120,
    pitchDeg: -22,
    fovDeg: 58,
  },
  leo360k: {
    label: '低轨弧面 (360 km)',
    longitude: -32.0,
    latitude: 34.0,
    altitude: 360000,
    headingDeg: 112,
    pitchDeg: -28,
    fovDeg: 62,
  },
  fullGlobe: {
    label: '太空整球 (12,500 km)',
    longitude: -18.0,
    latitude: 18.0,
    altitude: 12500000,
    headingDeg: 0,
    pitchDeg: -89,
    fovDeg: 50,
  },
};

export const TIME_PRESETS: Record<
  string,
  {
    label: string;
    iso: string;
    fixedMoon?: boolean;
    moonElevOverrideDeg?: number;
    moonAzimuthDeg?: number;
    solarElevOverrideDeg?: number;
    solarAzimuthDeg?: number;
  }
> = {
  noon: { label: '正午 (66°)', iso: '2025-06-21T11:00:00Z' },
  sunset6: {
    label: '夕照金边 (6°)',
    iso: '2025-06-21T15:36:00Z',
    solarElevOverrideDeg: 6.0,
    solarAzimuthDeg: 154,
  },
  sunrise: {
    label: '日出太阳盘 (1.2°)',
    iso: '2025-06-21T03:54:00Z',
    solarElevOverrideDeg: 1.2,
    solarAzimuthDeg: 148,
  },
  dusk: {
    label: '暮光 (−2°)',
    iso: '2025-06-21T16:12:00Z',
    solarElevOverrideDeg: -2.0,
    solarAzimuthDeg: 150,
  },
  moonrise: {
    label: '升月夜 (7.5°)',
    iso: '2025-03-20T21:18:58.187Z',
    fixedMoon: true,
    moonElevOverrideDeg: 7.5,
    moonAzimuthDeg: 148,
  },
  night: {
    label: '满月夜 (37°)',
    iso: '2025-03-20T21:18:58.187Z',
    fixedMoon: true,
    moonElevOverrideDeg: 37.5,
    moonAzimuthDeg: 128,
  },
};

let canvas: OffscreenCanvas | undefined;
let context: GPUCanvasContext | undefined;
let device: GPUDevice | undefined;
let renderer: UnifiedCloudRenderer | undefined;
let adapterMeta: { vendor: string; architecture: string; device: string; description: string } = {
  vendor: '',
  architecture: '',
  device: '',
  description: '',
};
const errors: string[] = [];

let settings: UnifiedCloudSettings = defaultUnifiedCloudSettings;
let cameraSpec: CameraSpec = { ...CAMERA_PRESETS.lowUp! };
let timeIso = TIME_PRESETS.noon!.iso;
let fixedMoon = false;
let moonElevOverrideDeg = 37.5;
let moonAzimuthDeg = 128;
let solarElevOverrideDeg: number | undefined;
let solarAzimuthDeg: number | undefined;
let cameraCutPending = true;
let timeCutPending = true;
let motionMode: 'none' | 'lateral' = 'none';
let motionStartMs = 0;
let rafHandle = 0;
let running = false;
let lastStatusPostMs = 0;
let forceTelemetryPost = false;

// Reusable scratch math objects (zero per-frame heap churn).
const ellipsoid = Ellipsoid.WGS84;
const scratchPos = new Cartesian3();
const scratchEast = new Cartesian3();
const scratchNorth = new Cartesian3();
const scratchUp = new Cartesian3();
const scratchFwd = new Cartesian3();
const scratchRight = new Cartesian3();
const scratchCamUp = new Cartesian3();
const scratchSunI = new Cartesian3();
const scratchMoonI = new Cartesian3();
const scratchRot = new Matrix3();
const scratchSunW = new Cartesian3();
const scratchMoonW = new Cartesian3();
const projArr = new Float64Array(16);
const invProjArr = new Float64Array(16);
const viewRotArr = new Float64Array(16);
const invViewRotArr = new Float64Array(16);

// Window capture state for exact native GPU benchmarking.
let benchActive:
  | {
      readonly id: number;
      readonly targetFrames: number;
      readonly warmupFrames: number;
      readonly track: 'static' | 'lateral';
      warmupLeft: number;
      startFrame: number;
      samples: UnifiedCloudTimingSnapshot[];
      stepIdx: number;
    }
  | undefined;

let teacherWait:
  | {
      readonly id: number;
      readonly targetSamples: number;
    }
  | undefined;

function buildReverseZPerspective(fovRad: number, aspect: number, near: number): void {
  const f = 1.0 / Math.tan(fovRad * 0.5);
  projArr.fill(0);
  projArr[0] = f / aspect;
  projArr[5] = f;
  projArr[11] = -1.0;
  projArr[14] = near;

  invProjArr.fill(0);
  invProjArr[0] = aspect / f;
  invProjArr[5] = 1.0 / f;
  invProjArr[11] = 1.0 / near;
  invProjArr[14] = -1.0;
}

function buildFrameCamera(
  spec: CameraSpec,
  width: number,
  height: number,
  bottomRadius: number
): UnifiedCloudFrameCamera {
  const lon = (spec.longitude * Math.PI) / 180;
  const lat = (spec.latitude * Math.PI) / 180;
  Cartesian3.fromRadians(lon, lat, spec.altitude, ellipsoid, scratchPos);
  const sinLon = Math.sin(lon);
  const cosLon = Math.cos(lon);
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  // Exact geodetic ENU orthonormal frame on the WGS84 oblate spheroid.
  scratchEast.x = -sinLon;
  scratchEast.y = cosLon;
  scratchEast.z = 0;
  scratchNorth.x = -sinLat * cosLon;
  scratchNorth.y = -sinLat * sinLon;
  scratchNorth.z = cosLat;
  scratchUp.x = cosLat * cosLon;
  scratchUp.y = cosLat * sinLon;
  scratchUp.z = sinLat;

  const heading = (spec.headingDeg * Math.PI) / 180;
  const pitch = (spec.pitchDeg * Math.PI) / 180;
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  const sh = Math.sin(heading);
  const ch = Math.cos(heading);

  scratchFwd.x = cp * (sh * scratchEast.x + ch * scratchNorth.x) + sp * scratchUp.x;
  scratchFwd.y = cp * (sh * scratchEast.y + ch * scratchNorth.y) + sp * scratchUp.y;
  scratchFwd.z = cp * (sh * scratchEast.z + ch * scratchNorth.z) + sp * scratchUp.z;
  Cartesian3.normalize(scratchFwd, scratchFwd);

  Cartesian3.cross(scratchFwd, scratchUp, scratchRight);
  if (Cartesian3.magnitudeSquared(scratchRight) < 1e-10) {
    Cartesian3.clone(scratchEast, scratchRight);
  } else {
    Cartesian3.normalize(scratchRight, scratchRight);
  }
  Cartesian3.cross(scratchRight, scratchFwd, scratchCamUp);
  Cartesian3.normalize(scratchCamUp, scratchCamUp);

  // Column-major invViewRotation (eye -> ECEF): columns = [right, camUp, -fwd, 0]
  invViewRotArr.set([
    scratchRight.x,
    scratchRight.y,
    scratchRight.z,
    0,
    scratchCamUp.x,
    scratchCamUp.y,
    scratchCamUp.z,
    0,
    -scratchFwd.x,
    -scratchFwd.y,
    -scratchFwd.z,
    0,
    0,
    0,
    0,
    1,
  ]);
  // viewRotation = transpose(invViewRotation)
  viewRotArr.set([
    scratchRight.x,
    scratchCamUp.x,
    -scratchFwd.x,
    0,
    scratchRight.y,
    scratchCamUp.y,
    -scratchFwd.y,
    0,
    scratchRight.z,
    scratchCamUp.z,
    -scratchFwd.z,
    0,
    0,
    0,
    0,
    1,
  ]);

  const fovRad = (spec.fovDeg * Math.PI) / 180;
  const aspect = width / Math.max(1, height);
  buildReverseZPerspective(fovRad, aspect, 1.0);

  const rx = bottomRadius / ellipsoid.radii.x;
  const ry = bottomRadius / ellipsoid.radii.y;
  const rz = bottomRadius / ellipsoid.radii.z;
  const mx = scratchPos.x * rx;
  const my = scratchPos.y * ry;
  const mz = scratchPos.z * rz;
  const rMag = Math.hypot(mx, my, mz);
  const ux = mx / rMag;
  const uy = my / rMag;
  const uz = mz / rMag;

  // Orthonormal tangent basis on the mapped sphere for skyView azimuth alignment.
  let ex = -uy;
  let ey = ux;
  let ez = 0;
  const eLen = Math.hypot(ex, ey, ez);
  if (eLen < 1e-6) {
    ex = 1;
    ey = 0;
    ez = 0;
  } else {
    ex /= eLen;
    ey /= eLen;
  }
  const nx = uy * ez - uz * ey;
  const ny = uz * ex - ux * ez;
  const nz = ux * ey - uy * ex;

  const radiansPerPixel = (2.0 * Math.tan(fovRad * 0.5)) / Math.max(1, height);
  const cut = cameraCutPending;
  cameraCutPending = false;
  return {
    mappedPosition: [mx, my, mz],
    heightMetres: rMag - bottomRadius,
    unitUp: [ux, uy, uz],
    east: [ex, ey, ez],
    north: [nx, ny, nz],
    mapScale: [rx, ry, rz],
    projection: projArr,
    inverseProjection: invProjArr,
    viewRotation: viewRotArr,
    inverseViewRotation: invViewRotArr,
    radiansPerPixel,
    cameraCut: cut,
  };
}

function mapUnitDir(
  x: number,
  y: number,
  z: number,
  scale: readonly [number, number, number]
): [number, number, number] {
  const sx = x * scale[0];
  const sy = y * scale[1];
  const sz = z * scale[2];
  const len = Math.max(1e-12, Math.hypot(sx, sy, sz));
  return [sx / len, sy / len, sz / len];
}

function buildFrameLight(camera: UnifiedCloudFrameCamera): {
  light: UnifiedCloudFrameLight;
  sunElevDeg: number;
} {
  const jd = JulianDate.fromIso8601(timeIso);
  Simon1994PlanetaryPositions.computeSunPositionInEarthInertialFrame(jd, scratchSunI);
  Simon1994PlanetaryPositions.computeMoonPositionInEarthInertialFrame(jd, scratchMoonI);
  computeTemeToPseudoFixedMatrix(jd, scratchRot);
  Matrix3.multiplyByVector(scratchRot, scratchSunI, scratchSunW);
  Matrix3.multiplyByVector(scratchRot, scratchMoonI, scratchMoonW);

  let sunDirMapped: [number, number, number];
  let sunLux = 100000.0;
  if (solarElevOverrideDeg !== undefined) {
    const el = (solarElevOverrideDeg * Math.PI) / 180;
    const az = ((solarAzimuthDeg ?? 150) * Math.PI) / 180;
    const ce = Math.cos(el);
    const se = Math.sin(el);
    const sa = Math.sin(az);
    const ca = Math.cos(az);
    sunDirMapped = [
      ce * (sa * camera.east[0] + ca * camera.north[0]) + se * camera.unitUp[0],
      ce * (sa * camera.east[1] + ca * camera.north[1]) + se * camera.unitUp[1],
      ce * (sa * camera.east[2] + ca * camera.north[2]) + se * camera.unitUp[2],
    ];
    const l = Math.hypot(sunDirMapped[0], sunDirMapped[1], sunDirMapped[2]);
    sunDirMapped = [sunDirMapped[0] / l, sunDirMapped[1] / l, sunDirMapped[2] / l];
  } else {
    sunDirMapped = mapUnitDir(scratchSunW.x, scratchSunW.y, scratchSunW.z, camera.mapScale);
  }

  let moonDirMapped: [number, number, number];
  let moonLux: number;
  if (fixedMoon) {
    // Full moon geometry aligned to requested elevation/azimuth (default 37.5 deg high moon or 4.5 deg moonrise).
    const el = (moonElevOverrideDeg * Math.PI) / 180;
    const az = (moonAzimuthDeg * Math.PI) / 180;
    const ce = Math.cos(el);
    const se = Math.sin(el);
    moonDirMapped = [
      ce * (Math.sin(az) * camera.east[0] + Math.cos(az) * camera.north[0]) + se * camera.unitUp[0],
      ce * (Math.sin(az) * camera.east[1] + Math.cos(az) * camera.north[1]) + se * camera.unitUp[1],
      ce * (Math.sin(az) * camera.east[2] + Math.cos(az) * camera.north[2]) + se * camera.unitUp[2],
    ];
    const ml = Math.max(1e-12, Math.hypot(moonDirMapped[0], moonDirMapped[1], moonDirMapped[2]));
    moonDirMapped = [moonDirMapped[0] / ml, moonDirMapped[1] / ml, moonDirMapped[2] / ml];
    // Strict astronomical full-moon opposition vector so auto-phase evaluates 100% full illumination.
    sunDirMapped = [-moonDirMapped[0], -moonDirMapped[1], -moonDirMapped[2]];
    sunLux = 0.0;
    moonLux = 0.25;
  } else {
    moonDirMapped = mapUnitDir(scratchMoonW.x, scratchMoonW.y, scratchMoonW.z, camera.mapScale);
    // Lambert phase brightness matching NaturalLightingGeometry.
    const sx = scratchSunW.x - scratchMoonW.x;
    const sy = scratchSunW.y - scratchMoonW.y;
    const sz = scratchSunW.z - scratchMoonW.z;
    const ox = -scratchMoonW.x;
    const oy = -scratchMoonW.y;
    const oz = -scratchMoonW.z;
    const denom = Math.max(1e-12, Math.hypot(sx, sy, sz) * Math.hypot(ox, oy, oz));
    const cosP = Math.max(-1, Math.min(1, (sx * ox + sy * oy + sz * oz) / denom));
    const ang = Math.acos(cosP);
    const bright = Math.max(0, (Math.sin(ang) + (Math.PI - ang) * cosP) / Math.PI);
    moonLux = 0.2134 * bright;
  }

  const sunDotUp =
    camera.unitUp[0] * sunDirMapped[0] +
    camera.unitUp[1] * sunDirMapped[1] +
    camera.unitUp[2] * sunDirMapped[2];
  const sunElevDeg = fixedMoon ? -35.0 : (Math.asin(Math.max(-1, Math.min(1, sunDotUp))) * 180) / Math.PI;
  const tCut = timeCutPending;
  timeCutPending = false;
  return {
    sunElevDeg,
    light: {
      sunDirectionMapped: sunDirMapped,
      sunColor: [1.0, 0.99, 0.97],
      sunLux,
      moonDirectionMapped: moonDirMapped,
      moonColor: [0.84, 0.94, 1.18],
      moonLux,
      timeCut: tCut,
    },
  };
}

function lateralCameraAt(seconds: number): CameraSpec {
  const s = (seconds % 24) / 24;
  const distM = Math.sin(s * Math.PI * 2) * 1400;
  const base = CAMERA_PRESETS.side!;
  return {
    ...base,
    longitude: base.longitude + distM / 111170,
    latitude: base.latitude + (distM * 0.577) / 110577,
  };
}

async function loadImage(url: string, flipY: boolean): Promise<ImageBitmap> {
  const resp = await fetch(url);
  if (!resp.ok) {
    throw new Error(`Failed to fetch ${url}: ${resp.status}`);
  }
  const blob = await resp.blob();
  return createImageBitmap(blob, {
    imageOrientation: flipY ? 'flipY' : 'from-image',
    premultiplyAlpha: 'none',
    colorSpaceConversion: 'none',
  });
}

async function loadRaw(url: string, expectedBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const resp = await fetch(url);
  if (!resp.ok) {
    throw new Error(`Failed to fetch ${url}: ${resp.status}`);
  }
  const buf = await resp.arrayBuffer();
  if (buf.byteLength !== expectedBytes) {
    throw new Error(`Unexpected byte size for ${url}: ${buf.byteLength} != ${expectedBytes}`);
  }
  return new Uint8Array(buf);
}

function tick(nowMs: number): void {
  if (!running || !renderer || !context || !canvas) {
    return;
  }
  rafHandle = self.requestAnimationFrame(tick);

  let activeCam = cameraSpec;
  if (benchActive && benchActive.track === 'lateral') {
    activeCam = lateralCameraAt(benchActive.stepIdx / 60.0);
    benchActive.stepIdx += 1;
  } else if (motionMode === 'lateral') {
    activeCam = lateralCameraAt((nowMs - motionStartMs) * 0.001);
  }

  const cam = buildFrameCamera(activeCam, canvas.width, canvas.height, renderer.bottomRadiusMetres);
  const { light, sunElevDeg } = buildFrameLight(cam);
  const tex = context.getCurrentTexture();
  renderer.renderFrame(tex.createView(), canvas.width, canvas.height, cam, light, settings, nowMs);

  if (teacherWait && renderer.teacherSampleCount >= teacherWait.targetSamples) {
    const done = teacherWait;
    teacherWait = undefined;
    lastStatusPostMs = nowMs;
    self.postMessage({
      type: 'telemetry',
      timing: renderer.latestTiming,
      teacherSamples: renderer.teacherSampleCount,
      sunElevDeg,
      camera: activeCam,
      width: canvas.width,
      height: canvas.height,
      liveResources: renderer.liveResourceCount(),
      errorCount: errors.length,
    });
    self.postMessage({ type: 'teacherDone', id: done.id, samples: renderer.teacherSampleCount });
  }

  if (nowMs - lastStatusPostMs >= 160 || forceTelemetryPost) {
    forceTelemetryPost = false;
    lastStatusPostMs = nowMs;
    self.postMessage({
      type: 'telemetry',
      timing: renderer.latestTiming,
      teacherSamples: renderer.teacherSampleCount,
      sunElevDeg,
      camera: activeCam,
      width: canvas.width,
      height: canvas.height,
      liveResources: renderer.liveResourceCount(),
      errorCount: errors.length,
    });
  }
}

interface HighCloudManifestPack {
  readonly id: string;
  readonly out: string;
  readonly midTauMax: number;
  readonly highTauMax: number;
  readonly uvOffsetX: number;
  readonly uvOffsetY: number;
  readonly midSigmaM: number;
  readonly highSigmaM: number;
  readonly midGain: number;
  readonly highGain: number;
  readonly phaseG: number;
  readonly phaseG2: number;
  readonly phaseBlend: number;
  readonly msContrib: number;
  readonly msOcc: number;
  readonly msEcc: number;
  readonly shadowWeight: number;
}

const HIGH_PACK_SPECS: readonly (readonly [UnifiedCloudHighPackId, string, string])[] = [
  ['synoptic', 'synoptic', 'ue59_synoptic_2048.png'],
  ['altocumulusRadiatus', 'ue59Sea', 'ue59_sea_2048.png'],
  ['altocumulusFrontal', 'ue59Bank', 'ue59_bank_2048.png'],
  ['altocumulusUndulatus', 'ue59Wave', 'ue59_wave_2048.png'],
  ['cirrostratusFibratus', 'ue59Veil', 'ue59_veil_2048.png'],
  ['cirrusVertebratus', 'ue59Cirrus', 'ue59_cirrus_2048.png'],
];

type GlobalCloudSource = 'nasa' | 'procedural';

let initSession = 0;
let assetBaseUrl = '';
let cachedHighManifest: Partial<Record<string, HighCloudManifestPack>> | undefined;
const highPackInflight = new Map<UnifiedCloudHighPackId, Promise<void>>();
let globalCloudInflight: Promise<void> | undefined;
let globalCloudSource: GlobalCloudSource = 'nasa';
let globalSourceToken = 0;

function needsGlobalCloudMapNow(): boolean {
  return (
    settings.enabled &&
    settings.globalCloudEnabled &&
    (cameraSpec.altitude >= 14000 || settings.globalClimateDrive)
  );
}

async function fetchGlobalCloudStateBitmap(
  base: string,
  source: GlobalCloudSource
): Promise<ImageBitmap | undefined> {
  if (source === 'procedural') {
    return fetchOptionalImage(base + 'global_weather_state_proc_4k.png', false);
  }
  const stratified = await fetchOptionalImage(base + 'global_weather_state_nasa_4k.png', false);
  if (stratified) {
    return stratified;
  }
  return fetchOptionalImage(base + 'global_clouds_4k.jpg', false);
}

function loadGlobalCloudMap(session: number, force: boolean): Promise<void> {
  if (session !== initSession || !renderer || (!force && renderer.hasGlobalCloudMap())) {
    return Promise.resolve();
  }
  if (!force && globalCloudInflight) {
    return globalCloudInflight;
  }
  const source = globalCloudSource;
  const token = ++globalSourceToken;
  const task = fetchGlobalCloudStateBitmap(assetBaseUrl, source)
    .then((bmp) => {
      if (!bmp) {
        return;
      }
      try {
        if (
          session !== initSession ||
          token !== globalSourceToken ||
          !running ||
          !renderer ||
          (!force && renderer.hasGlobalCloudMap())
        ) {
          return;
        }
        renderer.registerGlobalCloudMap(bmp);
        renderer.invalidateHistory();
      } finally {
        bmp.close();
      }
    })
    .catch((err: unknown) => {
      if (session === initSession && token === globalSourceToken && running) {
        const text = err instanceof Error ? err.message : String(err);
        errors.push(text);
        self.postMessage({ type: 'gpuError', message: text });
      }
    })
    .finally(() => {
      if (globalCloudInflight === task) {
        globalCloudInflight = undefined;
      }
    });
  globalCloudInflight = task;
  return task;
}

function ensureGlobalCloudMapLoaded(session: number): Promise<void> {
  return loadGlobalCloudMap(session, false);
}
let pendingRuntimeSync: Promise<void> = Promise.resolve();

function buildHighPackAsset(
  id: UnifiedCloudHighPackId,
  manifestKey: string,
  bitmap: ImageBitmap,
  packs: Partial<Record<string, HighCloudManifestPack>> | undefined
): UnifiedCloudHighPackAsset | undefined {
  const meta = packs?.[id] ?? packs?.[manifestKey];
  if (!meta) {
    return undefined;
  }
  return {
    bitmap,
    midTauMax: meta.midTauMax,
    highTauMax: meta.highTauMax,
    uvOffsetX: meta.uvOffsetX,
    uvOffsetY: meta.uvOffsetY,
    midSigmaM: meta.midSigmaM,
    highSigmaM: meta.highSigmaM,
    midGain: meta.midGain,
    highGain: meta.highGain,
    phaseG: meta.phaseG,
    phaseG2: meta.phaseG2,
    phaseBlend: meta.phaseBlend,
    msContrib: meta.msContrib,
    msOcc: meta.msOcc,
    msEcc: meta.msEcc,
    shadowWeight: meta.shadowWeight,
    albedoMid:
      id === 'cirrusVertebratus' || id === 'cirrostratusFibratus'
        ? 0.996
        : id === 'altocumulusRadiatus'
          ? 0.955
          : id === 'synoptic'
            ? 0.968
            : 0.992,
  };
}

async function fetchOptionalImage(url: string, flipY: boolean): Promise<ImageBitmap | undefined> {
  const resp = await fetch(url);
  if (resp.status === 404) {
    return undefined;
  }
  if (!resp.ok) {
    throw new Error(`Failed to fetch ${url}: ${resp.status}`);
  }
  const blob = await resp.blob();
  return createImageBitmap(blob, {
    imageOrientation: flipY ? 'flipY' : 'from-image',
    premultiplyAlpha: 'none',
    colorSpaceConversion: 'none',
  });
}

function ensureHighCloudPackLoaded(id: UnifiedCloudHighPackId, session: number): Promise<void> {
  if (session !== initSession || !renderer || renderer.hasHighCloudPack(id)) {
    return Promise.resolve();
  }
  const existing = highPackInflight.get(id);
  if (existing) {
    return existing;
  }
  const spec = HIGH_PACK_SPECS.find((entry) => entry[0] === id);
  if (!spec) {
    return Promise.resolve();
  }
  const [, manifestKey, fileName] = spec;
  const task = fetchOptionalImage(assetBaseUrl + fileName, false)
    .then((bmp) => {
      if (!bmp) {
        return;
      }
      try {
        if (session !== initSession || !running || !renderer || renderer.hasHighCloudPack(id)) {
          return;
        }
        const asset = buildHighPackAsset(id, manifestKey, bmp, cachedHighManifest);
        if (asset) {
          renderer.registerHighCloudPack(id, asset);
        }
      } finally {
        bmp.close();
      }
    })
    .catch((err: unknown) => {
      if (session === initSession && running) {
        const text = err instanceof Error ? err.message : String(err);
        errors.push(text);
        self.postMessage({ type: 'gpuError', message: text });
      }
    })
    .finally(() => {
      if (highPackInflight.get(id) === task) {
        highPackInflight.delete(id);
      }
    });
  highPackInflight.set(id, task);
  return task;
}

function collectRequiredShellAtlases(s: UnifiedCloudSettings): CloudShellAtlasId[] {
  if (!s.enabled) {
    return [];
  }
  const ids: CloudShellAtlasId[] = [];
  if (s.midCloudEnabled) {
    ids.push(midCloudSpecies[s.midCloudType].atlasId);
  }
  if (s.highCloudEnabled) {
    const highId = highCloudSpecies[s.highCloudType].atlasId;
    if (!ids.includes(highId)) {
      ids.push(highId);
    }
  }
  return ids;
}

async function prefetchRemainingHighPacks(
  session: number,
  initialPacks: readonly CloudShellAtlasId[]
): Promise<void> {
  if (
    session === initSession &&
    running &&
    renderer &&
    settings.globalCloudEnabled &&
    !renderer.hasGlobalCloudMap()
  ) {
    await ensureGlobalCloudMapLoaded(session);
  }
  for (const [id] of HIGH_PACK_SPECS) {
    if (session !== initSession || !running || !renderer) {
      return;
    }
    if (initialPacks.includes(id) || renderer.hasHighCloudPack(id)) {
      continue;
    }
    await ensureHighCloudPackLoaded(id, session);
  }
}

function syncRuntimeForCurrentState(session: number): Promise<void> {
  const activeRenderer = renderer;
  if (!activeRenderer || session !== initSession) {
    return Promise.resolve();
  }
  const tasks: Promise<void>[] = [activeRenderer.ensureVariantsReady(settings, cameraSpec.altitude)];
  for (const atlasId of collectRequiredShellAtlases(settings)) {
    if (!activeRenderer.hasHighCloudPack(atlasId)) {
      tasks.push(ensureHighCloudPackLoaded(atlasId, session));
    }
  }
  if (needsGlobalCloudMapNow() && !activeRenderer.hasGlobalCloudMap()) {
    tasks.push(ensureGlobalCloudMapLoaded(session));
  }
  const combined = Promise.all(tasks).then(() => undefined);
  pendingRuntimeSync = pendingRuntimeSync.then(
    () => combined,
    () => combined
  );
  return combined;
}

async function init(msg: {
  canvas: OffscreenCanvas;
  width: number;
  height: number;
  origin: string;
  initialSettings?: Partial<UnifiedCloudSettings>;
  initialCamera?: Partial<CameraSpec>;
  initialTimePreset?: string;
}): Promise<void> {
  const t0 = performance.now();
  const session = ++initSession;
  highPackInflight.clear();
  globalCloudInflight = undefined;
  pendingRuntimeSync = Promise.resolve();

  // Apply initial settings/camera BEFORE adapter creation & asset fetches so only the first-frame high-cloud pack blocks startup.
  if (msg.initialSettings) {
    settings = normalizeUnifiedCloudSettings(msg.initialSettings, settings);
  }
  if (msg.initialCamera) {
    cameraSpec = { ...cameraSpec, ...msg.initialCamera };
  }
  if (msg.initialTimePreset && TIME_PRESETS[msg.initialTimePreset]) {
    const tp = TIME_PRESETS[msg.initialTimePreset]!;
    timeIso = tp.iso;
    fixedMoon = Boolean(tp.fixedMoon);
    moonElevOverrideDeg = tp.moonElevOverrideDeg ?? 37.5;
    moonAzimuthDeg = tp.moonAzimuthDeg ?? 128;
    solarElevOverrideDeg = tp.solarElevOverrideDeg;
    solarAzimuthDeg = tp.solarAzimuthDeg;
  }

  canvas = msg.canvas;
  canvas.width = Math.max(1, Math.round(msg.width));
  canvas.height = Math.max(1, Math.round(msg.height));

  if (!navigator.gpu) {
    throw new Error('WebGPU is not available in this Worker.');
  }

  const base = msg.origin + '/assets/clouds/';
  assetBaseUrl = base;
  const vdbAtlasBytes = 256 * 256 * 96 * 2;
  const loadOptionalRaw = async (
    url: string,
    expectedBytes: number
  ): Promise<Uint8Array<ArrayBuffer> | undefined> => {
    const resp = await fetch(url);
    if (resp.status === 404) {
      return undefined;
    }
    if (!resp.ok) {
      throw new Error(`Failed to fetch ${url}: ${resp.status}`);
    }
    const buf = await resp.arrayBuffer();
    if (buf.byteLength !== expectedBytes) {
      throw new Error(`Unexpected byte size for ${url}: ${buf.byteLength} != ${expectedBytes}`);
    }
    return new Uint8Array(buf);
  };
  const loadOptionalJson = async <T>(url: string): Promise<T | undefined> => {
    const resp = await fetch(url);
    if (resp.status === 404) {
      return undefined;
    }
    if (!resp.ok) {
      throw new Error(`Failed to fetch ${url}: ${resp.status}`);
    }
    return (await resp.json()) as T;
  };

  const initialAtlasIds = collectRequiredShellAtlases(settings);
  const initialShellSpecs = initialAtlasIds
    .map((id) => HIGH_PACK_SPECS.find((entry) => entry[0] === id))
    .filter((entry): entry is (typeof HIGH_PACK_SPECS)[number] => entry !== undefined);
  const openedBitmaps: ImageBitmap[] = [];
  const trackBmp = <T extends ImageBitmap | undefined>(bmp: T): T => {
    if (bmp) {
      openedBitmaps.push(bmp);
    }
    return bmp;
  };

  // Launch core asset fetches & ImageBitmap decoding immediately so they overlap with requestAdapter/requestDevice and pipeline compilation.
  // Default mid (synopticMid) and high (cirrusJet) share the `synoptic` atlas, so startup still fetches only one 2048^2 shell PNG.
  const assetsPromise = Promise.all([
    loadImage(base + 'local_weather.png', true).then(trackBmp),
    loadImage(base + 'turbulence.png', true).then(trackBmp),
    loadRaw(base + 'shape.bin', 128 * 128 * 128),
    loadRaw(base + 'shape_detail.bin', 32 * 32 * 32),
    loadRaw(base + 'weather_noise_64.rgba8', 64 * 64 * 64 * 4),
    loadRaw(base + 'stbn.bin', 128 * 128 * 64),
    loadOptionalRaw(base + 'hero4_256x256x96.rg8', vdbAtlasBytes),
    loadOptionalJson<{ readonly packs: Partial<Record<string, HighCloudManifestPack>> }>(
      base + 'ue59_high360_manifest.json'
    ),
    Promise.all(initialShellSpecs.map((spec) => fetchOptionalImage(base + spec[2], false).then(trackBmp))),
    needsGlobalCloudMapNow()
      ? fetchGlobalCloudStateBitmap(base, globalCloudSource).then(trackBmp)
      : Promise.resolve(undefined),
  ]).then(
    ([
      weather,
      turbulence,
      shape,
      detail,
      curl,
      stbn,
      vdbRaw,
      highManifest,
      initialShellBmps,
      globalCloudMap,
    ]) => {
      cachedHighManifest = highManifest?.packs;
      const highCloudPacks: Partial<Record<UnifiedCloudHighPackId, UnifiedCloudHighPackAsset>> = {};
      for (let i = 0; i < initialShellSpecs.length; i++) {
        const bmp = initialShellBmps[i];
        if (!bmp) {
          continue;
        }
        const [id, manifestKey] = initialShellSpecs[i]!;
        const asset = buildHighPackAsset(id, manifestKey, bmp, cachedHighManifest);
        if (asset) {
          highCloudPacks[id] = asset;
        }
      }
      return {
        weather,
        turbulence,
        shape,
        detail,
        curl,
        stbn,
        ...(vdbRaw
          ? { vdbAtlas: { data: vdbRaw, width: 256, height: 256, depth: 96, format: 'rg8unorm' as const } }
          : {}),
        ...(Object.keys(highCloudPacks).length > 0 ? { highCloudPacks } : {}),
        ...(globalCloudMap ? { globalCloudMap } : {}),
      };
    }
  );

  try {
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) {
      throw new Error('No WebGPU adapter returned.');
    }
    const info = adapter.info;
    adapterMeta = {
      vendor: info.vendor ?? '',
      architecture: info.architecture ?? '',
      device: info.device ?? '',
      description: info.description ?? '',
    };
    const requiredFeatures: GPUFeatureName[] = [];
    if (adapter.features.has('timestamp-query')) {
      requiredFeatures.push('timestamp-query');
    }
    device = await adapter.requestDevice({ requiredFeatures });
    device.addEventListener('uncapturederror', (ev) => {
      const text = (ev as GPUUncapturedErrorEvent).error.message;
      errors.push(text);
      self.postMessage({ type: 'gpuError', message: text });
    });

    const format = navigator.gpu.getPreferredCanvasFormat();
    context = canvas.getContext('webgpu') as GPUCanvasContext;
    context.configure({ device, format, alphaMode: 'opaque' });

    renderer = await UnifiedCloudRenderer.create(device, format, assetsPromise, {
      initialSettings: settings,
      initialCameraHeightMetres: cameraSpec.altitude,
    });
  } finally {
    await assetsPromise.catch(() => undefined);
    for (const bmp of openedBitmaps) {
      bmp.close();
    }
  }

  renderer.addTimingListener((snap) => {
    if (!benchActive) {
      return;
    }
    if (benchActive.warmupLeft > 0) {
      benchActive.warmupLeft -= 1;
      return;
    }
    if (snap.frameIndex <= benchActive.startFrame) {
      return;
    }
    benchActive.samples.push(snap);
    if (benchActive.samples.length >= benchActive.targetFrames) {
      const done = benchActive;
      benchActive = undefined;
      self.postMessage({ type: 'benchDone', id: done.id, samples: done.samples });
    }
  });

  running = true;
  const startupMs = performance.now() - t0;
  self.postMessage({
    type: 'ready',
    startupMs,
    adapter: adapterMeta,
    timestampsSupported: renderer.timestampsSupported,
    settings,
    camera: cameraSpec,
    width: canvas.width,
    height: canvas.height,
    liveResources: renderer.liveResourceCount(),
  });
  rafHandle = self.requestAnimationFrame(tick);
  // Lazily stream and register the remaining 2048^2 curved-shell cloud atlases one by one after first-frame readiness.
  void prefetchRemainingHighPacks(session, initialAtlasIds);
}

self.addEventListener('message', (event: MessageEvent) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') {
    return;
  }
  switch (msg.type) {
    case 'init':
      void init(msg).catch((err: unknown) => {
        const text = err instanceof Error ? err.message : String(err);
        errors.push(text);
        self.postMessage({ type: 'fatal', message: text });
      });
      break;
    case 'resize':
      if (canvas && context && device) {
        const w = Math.max(1, Math.round(msg.width));
        const h = Math.max(1, Math.round(msg.height));
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
          cameraCutPending = true;
        }
      }
      break;
    case 'setSettings': {
      settings = normalizeUnifiedCloudSettings(msg.patch, settings);
      const sync = syncRuntimeForCurrentState(initSession);
      if (msg.id !== undefined) {
        const ackId = msg.id;
        void sync.then(() => {
          self.postMessage({ type: 'ack', id: ackId, settings });
        });
      }
      break;
    }
    case 'setCamera': {
      cameraSpec = {
        longitude: Number.isFinite(msg.camera.longitude) ? msg.camera.longitude : cameraSpec.longitude,
        latitude: Math.max(
          -89.9,
          Math.min(89.9, Number.isFinite(msg.camera.latitude) ? msg.camera.latitude : cameraSpec.latitude)
        ),
        altitude: Math.max(
          25,
          Math.min(25000000, Number.isFinite(msg.camera.altitude) ? msg.camera.altitude : cameraSpec.altitude)
        ),
        headingDeg:
          (((Number.isFinite(msg.camera.headingDeg) ? msg.camera.headingDeg : cameraSpec.headingDeg) % 360) +
            360) %
          360,
        pitchDeg: Math.max(
          -89,
          Math.min(89, Number.isFinite(msg.camera.pitchDeg) ? msg.camera.pitchDeg : cameraSpec.pitchDeg)
        ),
        fovDeg: Math.max(
          25,
          Math.min(100, Number.isFinite(msg.camera.fovDeg) ? msg.camera.fovDeg : cameraSpec.fovDeg)
        ),
      };
      if (msg.cut !== false) {
        cameraCutPending = true;
      }
      const sync = syncRuntimeForCurrentState(initSession);
      if (msg.id !== undefined) {
        const ackId = msg.id;
        void sync.then(() => {
          self.postMessage({ type: 'ack', id: ackId, camera: cameraSpec });
        });
      }
      break;
    }
    case 'setTime':
      if (msg.preset && TIME_PRESETS[msg.preset]) {
        const tp = TIME_PRESETS[msg.preset]!;
        timeIso = tp.iso;
        fixedMoon = Boolean(tp.fixedMoon);
        moonElevOverrideDeg = tp.moonElevOverrideDeg ?? 37.5;
        moonAzimuthDeg = tp.moonAzimuthDeg ?? 128;
        solarElevOverrideDeg = tp.solarElevOverrideDeg;
        solarAzimuthDeg = tp.solarAzimuthDeg;
      } else {
        if (typeof msg.iso === 'string') {
          timeIso = msg.iso;
        }
        fixedMoon = Boolean(msg.fixedMoon);
        moonElevOverrideDeg = typeof msg.moonElevOverrideDeg === 'number' ? msg.moonElevOverrideDeg : 37.5;
        moonAzimuthDeg = typeof msg.moonAzimuthDeg === 'number' ? msg.moonAzimuthDeg : 128;
        solarElevOverrideDeg =
          typeof msg.solarElevOverrideDeg === 'number' ? msg.solarElevOverrideDeg : undefined;
        solarAzimuthDeg = typeof msg.solarAzimuthDeg === 'number' ? msg.solarAzimuthDeg : undefined;
      }
      timeCutPending = true;
      if (msg.id !== undefined) {
        self.postMessage({ type: 'ack', id: msg.id });
      }
      break;
    case 'setGlobalCloudSource': {
      globalCloudSource = msg.source === 'procedural' ? 'procedural' : 'nasa';
      const task = renderer ? loadGlobalCloudMap(initSession, true) : Promise.resolve();
      pendingRuntimeSync = pendingRuntimeSync.then(
        () => task,
        () => task
      );
      if (msg.id !== undefined) {
        const ackId = msg.id;
        const source = globalCloudSource;
        void task.then(() => {
          self.postMessage({ type: 'ack', id: ackId, source });
        });
      }
      break;
    }
    case 'setGlobalSynopticCyclone': {
      renderer?.setGlobalSynopticCyclone(
        (msg.config as GlobalSynopticCycloneConfig | undefined) ?? undefined
      );
      if (msg.id !== undefined) {
        self.postMessage({ type: 'ack', id: msg.id });
      }
      break;
    }
    case 'setMotion':
      motionMode = msg.mode === 'lateral' ? 'lateral' : 'none';
      motionStartMs = performance.now();
      if (msg.id !== undefined) {
        self.postMessage({ type: 'ack', id: msg.id });
      }
      break;
    case 'waitFrames': {
      const target = Math.max(1, Math.round(msg.count ?? 20));
      const ackId = msg.id;
      const beginWait = (): void => {
        const start = renderer?.latestTiming.frameIndex ?? 0;
        const poll = (): void => {
          if (!running || !renderer) {
            self.postMessage({ type: 'ack', id: ackId });
            return;
          }
          if (renderer.latestTiming.frameIndex >= start + target) {
            forceTelemetryPost = true;
            self.requestAnimationFrame(() => {
              self.postMessage({
                type: 'ack',
                id: ackId,
                frameIndex: renderer?.latestTiming.frameIndex ?? 0,
              });
            });
          } else {
            self.requestAnimationFrame(poll);
          }
        };
        self.requestAnimationFrame(poll);
      };
      void pendingRuntimeSync.then(beginWait, beginWait);
      break;
    }
    case 'waitTeacher':
      renderer?.invalidateHistory();
      teacherWait = { id: msg.id, targetSamples: Math.max(1, Math.round(msg.samples ?? 24)) };
      break;
    case 'runBench':
      benchActive = {
        id: msg.id,
        targetFrames: Math.max(8, Math.round(msg.frames ?? 64)),
        warmupFrames: Math.max(4, Math.round(msg.warmup ?? 20)),
        track: msg.track === 'lateral' ? 'lateral' : 'static',
        warmupLeft: Math.max(4, Math.round(msg.warmup ?? 20)),
        startFrame: renderer?.latestTiming.frameIndex ?? 0,
        samples: [],
        stepIdx: 0,
      };
      break;
    case 'inspect':
      self.postMessage({
        type: 'inspectResult',
        id: msg.id,
        adapter: adapterMeta,
        errors: [...errors],
        settings,
        camera: cameraSpec,
        width: canvas?.width ?? 0,
        height: canvas?.height ?? 0,
        liveResources: renderer?.liveResourceCount() ?? 0,
        globalCloudSource,
        timing: renderer?.latestTiming,
      });
      break;
    case 'destroy':
      initSession += 1;
      globalSourceToken += 1;
      globalCloudSource = 'nasa';
      highPackInflight.clear();
      globalCloudInflight = undefined;
      cachedHighManifest = undefined;
      running = false;
      if (rafHandle) {
        self.cancelAnimationFrame(rafHandle);
        rafHandle = 0;
      }
      renderer?.destroy();
      const remaining = renderer?.liveResourceCount() ?? 0;
      renderer = undefined;
      device?.destroy();
      device = undefined;
      self.postMessage({ type: 'destroyed', id: msg.id, remainingResources: remaining, errors: [...errors] });
      break;
  }
});
