/**
 * Procedural 4-channel 2D synoptic weather map, 64x64 toroidal Void-and-Cluster Blue Noise,
 * mip-chain helpers, and Resource-Worker transfer protocol for MapZeta volumetric clouds.
 */

import { captureResourceFields } from '../data/ResourceRequest.js';

export const CLOUD_NOISE_SIZE = 128;
export const CLOUD_DETAIL_SIZE = 64;
export const CLOUD_CURL_SIZE = 128;
export const CLOUD_BLUE_NOISE_SIZE = 64;
export const CLOUD_WEATHER_SIZE = 512;
export const CLOUD_CELL_PERIOD = 52428.8;
export const CLOUD_REF_DEPTH = 478.0;

/** Resource-Worker request for procedural cloud CPU lookup tables. */
export interface CloudAssetsRequest {
  readonly includeWeatherMap: boolean;
  readonly includeBlueNoise: boolean;
}

/** Transferred RGBA8 byte payloads produced in Resource Worker for Scene Worker GPU upload. */
export interface CloudAssetsResult {
  readonly weatherMap?: Uint8Array<ArrayBuffer> | undefined;
  readonly weatherMapSize: number;
  readonly blueNoise?: Uint8Array<ArrayBuffer> | undefined;
  readonly blueNoiseSize: number;
}

const requestFields = new Set(['includeWeatherMap', 'includeBlueNoise']);
const resultFields = new Set(['weatherMap', 'weatherMapSize', 'blueNoise', 'blueNoiseSize']);

export function readCloudAssetsRequest(value: unknown): CloudAssetsRequest {
  const raw = value === undefined ? {} : captureResourceFields(value, requestFields, 'cloud assets request');
  const includeWeatherMap = raw.includeWeatherMap === undefined ? true : raw.includeWeatherMap;
  const includeBlueNoise = raw.includeBlueNoise === undefined ? true : raw.includeBlueNoise;
  if (typeof includeWeatherMap !== 'boolean' || typeof includeBlueNoise !== 'boolean') {
    throw new TypeError('Cloud assets request flags must be booleans.');
  }
  return Object.freeze({ includeWeatherMap, includeBlueNoise });
}

export function readCloudAssetsResult(value: unknown): CloudAssetsResult {
  const raw = captureResourceFields(value, resultFields, 'cloud assets result');
  if (raw.weatherMapSize !== CLOUD_WEATHER_SIZE || raw.blueNoiseSize !== CLOUD_BLUE_NOISE_SIZE) {
    throw new TypeError('Cloud assets result dimensions do not match contract.');
  }
  const weatherMap = raw.weatherMap;
  if (
    weatherMap !== undefined &&
    (!(weatherMap instanceof Uint8Array) || weatherMap.byteLength !== CLOUD_WEATHER_SIZE * CLOUD_WEATHER_SIZE * 4)
  ) {
    throw new TypeError('Cloud weather map payload has invalid byte length.');
  }
  const blueNoise = raw.blueNoise;
  if (
    blueNoise !== undefined &&
    (!(blueNoise instanceof Uint8Array) ||
      blueNoise.byteLength !== CLOUD_BLUE_NOISE_SIZE * CLOUD_BLUE_NOISE_SIZE * 4)
  ) {
    throw new TypeError('Cloud blue noise payload has invalid byte length.');
  }
  return Object.freeze({
    ...(weatherMap === undefined ? {} : { weatherMap: weatherMap as Uint8Array<ArrayBuffer> }),
    weatherMapSize: CLOUD_WEATHER_SIZE,
    ...(blueNoise === undefined ? {} : { blueNoise: blueNoise as Uint8Array<ArrayBuffer> }),
    blueNoiseSize: CLOUD_BLUE_NOISE_SIZE,
  });
}

export function collectCloudAssetsTransferables(result: CloudAssetsResult): Transferable[] {
  const buffers: Transferable[] = [];
  if (result.weatherMap !== undefined) {
    buffers.push(result.weatherMap.buffer);
  }
  if (result.blueNoise !== undefined && result.blueNoise.buffer !== result.weatherMap?.buffer) {
    buffers.push(result.blueNoise.buffer);
  }
  return buffers;
}

function weatherHash(x: number, y: number): number {
  const v = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return v - Math.floor(v);
}

function weatherPeriodicNoise(x: number, y: number, period: number): number {
  const wrap = (n: number): number => n - period * Math.floor((n + period * 0.5) / period);
  const lattice = (a: number, b: number): number => weatherHash(wrap(a), wrap(b));
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  let u = x - ix;
  let v = y - iy;
  u = u * u * (3 - 2 * u);
  v = v * v * (3 - 2 * v);
  return (
    (lattice(ix, iy) * (1 - u) + lattice(ix + 1, iy) * u) * (1 - v) +
    (lattice(ix, iy + 1) * (1 - u) + lattice(ix + 1, iy + 1) * u) * v
  );
}

function clampByte(v: number): number {
  return Math.max(0, Math.min(255, Math.round(v)));
}

/**
 * 4-channel 512x512 RGBA8 Mesoscale Synoptic Weather Map (pure low-altitude cumulus):
 *   - R: multi-scale cloud coverage blending mesoscale synoptic fronts (19 cycles) with cumulus field (77 & 158)
 *   - G: continuous WMO low-cloud morph type (0 = flat wispy stratocumulus/humilis -> 0.5 = mediocris -> 1 = congestus)
 *   - B: regional LCL condensation base undulation (centered at 128; organically shifts cloud base +/-10% across km)
 *   - A: anisotropic 32-weight blurred moisture & precipitation-column field
 */
export function buildCloudWeatherMap(): Uint8Array<ArrayBuffer> {
  const size = CLOUD_WEATHER_SIZE;
  const fieldData = new Uint8Array(new ArrayBuffer(size * size * 4));
  for (let z = 0; z < size; z++) {
    for (let x = 0; x < size; x++) {
      const px = (x + 0.5) * 32 - 8192;
      const pz = (z + 0.5) * 32 - 8192;
      const i = (z * size + x) * 4;

      const frontSwell =
        weatherPeriodicNoise((px * 19) / 16384 + 3.7, (pz * 19) / 16384 - 5.2, 19) * 0.65 +
        weatherPeriodicNoise((px * 37) / 16384 - 9.1, (pz * 37) / 16384 + 4.3, 37) * 0.35;
      const baseCov =
        weatherPeriodicNoise((px * 77) / 16384, (pz * 77) / 16384, 77) * 0.70 +
        weatherPeriodicNoise((px * 158) / 16384 + 21, (pz * 158) / 16384 + 21, 158) * 0.30;
      const cov = baseCov * 0.78 + frontSwell * 0.22;
      fieldData[i] = clampByte(255 * cov);

      const typeMacro = weatherPeriodicNoise((px * 13) / 16384 + 11.4, (pz * 13) / 16384 + 6.8, 13);
      const typeMeso = weatherPeriodicNoise((px * 29) / 16384 - 7.3, (pz * 29) / 16384 + 14.2, 29);
      const typeFine = weatherPeriodicNoise((px * 61) / 16384 + 19.1, (pz * 61) / 16384 - 3.6, 61);
      const rawType = typeMacro * 0.50 + typeMeso * 0.34 + typeFine * 0.16;
      const stretchedType = Math.max(0, Math.min(1, (rawType - 0.18) / 0.64));
      fieldData[i + 1] = clampByte(255 * stretchedType);

      const lclMacro = weatherPeriodicNoise((px * 17) / 16384 - 15.2, (pz * 17) / 16384 + 9.4, 17);
      const lclMeso = weatherPeriodicNoise((px * 41) / 16384 + 8.7, (pz * 41) / 16384 - 12.1, 41);
      const lclVal = 0.5 + ((lclMacro * 0.68 + lclMeso * 0.32) - 0.5) * 1.45;
      fieldData[i + 2] = clampByte(255 * lclVal);
    }
  }
  for (let z = 0; z < size; z++) {
    const row = z * size;
    const up = ((z + size - 1) % size) * size;
    const down = ((z + 1) % size) * size;
    const north = ((z + size - 2) % size) * size;
    const south = ((z + 2) % size) * size;
    for (let x = 0; x < size; x++) {
      const l = (x + size - 1) % size;
      const r = (x + 1) % size;
      const sum =
        6 * fieldData[4 * (row + x)]! +
        4 * (fieldData[4 * (row + l)]! + fieldData[4 * (row + r)]!) +
        4 * (fieldData[4 * (up + x)]! + fieldData[4 * (down + x)]!) +
        2 *
          (fieldData[4 * (up + l)]! +
            fieldData[4 * (down + r)]! +
            fieldData[4 * (up + r)]! +
            fieldData[4 * (down + l)]!) +
        fieldData[4 * (north + l)]! +
        fieldData[4 * (south + r)]!;
      fieldData[4 * (row + x) + 3] = (sum + 16) >> 5;
    }
  }
  return fieldData;
}

/** Deterministic 64x64 RGBA8 toroidal Ulichney Void-and-Cluster Blue Noise texture. */
export function buildCloudBlueNoise64(): Uint8Array<ArrayBuffer> {
  const N = CLOUD_BLUE_NOISE_SIZE;
  const mask = N - 1;
  const total = N * N;
  const rad = 5;
  const kSpan = rad * 2 + 1;
  const invTwoSigma2 = 1.0 / (2.0 * 1.9 * 1.9);
  const kernel = new Float32Array(kSpan * kSpan);
  for (let dy = -rad; dy <= rad; dy++) {
    for (let dx = -rad; dx <= rad; dx++) {
      kernel[(dy + rad) * kSpan + (dx + rad)] = Math.exp(-(dx * dx + dy * dy) * invTwoSigma2);
    }
  }

  const addKernel = (energy: Float32Array, px: number, py: number, sign: number): void => {
    for (let dy = -rad; dy <= rad; dy++) {
      const yy = ((py + dy) & mask) * N;
      const kRow = (dy + rad) * kSpan;
      for (let dx = -rad; dx <= rad; dx++) {
        energy[yy + ((px + dx) & mask)]! += sign * kernel[kRow + (dx + rad)]!;
      }
    }
  };

  let rng = 0x51a7c391 >>> 0;
  const nextRand = (): number => {
    rng = (rng + 0x6d2b79f5) >>> 0;
    let t = Math.imul(rng ^ (rng >>> 15), 1 | rng);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const initGrid = new Uint8Array(total);
  const initEnergy = new Float32Array(total);
  const kOnes = Math.floor(total * 0.1);
  let placed = 0;
  while (placed < kOnes) {
    const idx = Math.floor(nextRand() * total);
    if (initGrid[idx] === 0) {
      initGrid[idx] = 1;
      addKernel(initEnergy, idx & mask, idx >>> 6, 1);
      placed += 1;
    }
  }

  for (let iter = 0; iter < 180; iter++) {
    let maxE = -1;
    let maxIdx = 0;
    for (let i = 0; i < total; i++) {
      if (initGrid[i] === 1 && initEnergy[i]! > maxE) {
        maxE = initEnergy[i]!;
        maxIdx = i;
      }
    }
    initGrid[maxIdx] = 0;
    addKernel(initEnergy, maxIdx & mask, maxIdx >>> 6, -1);

    let minE = 1e9;
    let minIdx = 0;
    for (let i = 0; i < total; i++) {
      if (initGrid[i] === 0 && initEnergy[i]! < minE) {
        minE = initEnergy[i]!;
        minIdx = i;
      }
    }
    initGrid[minIdx] = 1;
    addKernel(initEnergy, minIdx & mask, minIdx >>> 6, 1);
    if (minIdx === maxIdx) {
      break;
    }
  }

  const ranks = new Uint16Array(total);

  const g1 = initGrid.slice();
  const e1 = initEnergy.slice();
  for (let r = kOnes - 1; r >= 0; r--) {
    let maxE = -1;
    let maxIdx = 0;
    for (let i = 0; i < total; i++) {
      if (g1[i] === 1 && e1[i]! > maxE) {
        maxE = e1[i]!;
        maxIdx = i;
      }
    }
    g1[maxIdx] = 0;
    addKernel(e1, maxIdx & mask, maxIdx >>> 6, -1);
    ranks[maxIdx] = r;
  }

  const g2 = initGrid.slice();
  const e2 = initEnergy.slice();
  const half = total >>> 1;
  for (let r = kOnes; r < half; r++) {
    let minE = 1e9;
    let minIdx = 0;
    for (let i = 0; i < total; i++) {
      if (g2[i] === 0 && e2[i]! < minE) {
        minE = e2[i]!;
        minIdx = i;
      }
    }
    g2[minIdx] = 1;
    addKernel(e2, minIdx & mask, minIdx >>> 6, 1);
    ranks[minIdx] = r;
  }

  const e3 = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    if (g2[i] === 0) {
      addKernel(e3, i & mask, i >>> 6, 1);
    }
  }
  for (let r = half; r < total; r++) {
    let maxE = -1;
    let maxIdx = 0;
    for (let i = 0; i < total; i++) {
      if (g2[i] === 0 && e3[i]! > maxE) {
        maxE = e3[i]!;
        maxIdx = i;
      }
    }
    g2[maxIdx] = 1;
    addKernel(e3, maxIdx & mask, maxIdx >>> 6, -1);
    ranks[maxIdx] = r;
  }

  const baseByte = new Uint8Array(total);
  const scale = 256 / total;
  for (let i = 0; i < total; i++) {
    baseByte[i] = Math.min(255, Math.floor((ranks[i]! + 0.5) * scale));
  }

  const out = new Uint8Array(new ArrayBuffer(total * 4));
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const dst = (y * N + x) * 4;
      out[dst] = baseByte[y * N + x]!;
      out[dst + 1] = baseByte[((x + 19) & mask) * N + ((N - 1 - y + 37) & mask)]!;
      out[dst + 2] = baseByte[((N - 1 - y + 29) & mask) * N + ((N - 1 - x + 11) & mask)]!;
      out[dst + 3] = baseByte[((N - 1 - x + 43) & mask) * N + ((y + 23) & mask)]!;
    }
  }
  return out;
}

/** Compute exact power-of-2 / integer-halving 3D noise mip dimensions down to 1^3. */
export function cloudNoiseMipDims(baseSize = CLOUD_NOISE_SIZE): readonly number[] {
  const dims: number[] = [];
  let n = baseSize;
  while (n >= 1) {
    dims.push(n);
    if (n === 1) {
      break;
    }
    n = Math.floor(n / 2);
  }
  return dims;
}
