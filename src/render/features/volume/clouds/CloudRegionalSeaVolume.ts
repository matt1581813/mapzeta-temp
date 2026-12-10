import type { CloudMotionConfiguration } from '../../../../shared/volume/Clouds.js';
import type { CloudShellBounds } from './CloudGlobalMapParameters.js';

export const MZCS_HEADER_BYTES = 96;
export const MZCS_VERSION = 1;
export const MZCS_COMPRESS_RAW = 0;
export const MZCS_COMPRESS_DEFLATE = 1;
export const CLOUD_REGIONAL_SEA_UNIFORM_BYTES = 160;
export const CLOUD_REGIONAL_SEA_TILE_COUNT_LON = 1626;
export const CLOUD_REGIONAL_SEA_DETAIL_PERIOD_METRES = 512;
export const CLOUD_REGIONAL_SEA_DETAIL_CYCLES_PER_TILE = 48;

/** Structural subset shared with the public cloud configuration at the scene boundary. */
export interface CloudRegionalSeaSettings {
  readonly enabled?: boolean;
  readonly globalMapCoupling?: number;
  readonly densityScale?: number;
  readonly baseAltitudeMetres?: number;
  readonly topAltitudeMetres?: number;
  readonly cirrusEnabled?: boolean;
  readonly microShadowEnabled?: boolean;
  readonly sdfSkipEnabled?: boolean;
  readonly url?: string | undefined;
}

export interface CloudRegionalSeaPayload {
  readonly modeling: Uint8Array<ArrayBuffer>;
  readonly detail: Uint8Array<ArrayBuffer>;
  readonly cirrus: Uint8Array<ArrayBuffer>;
  readonly modelingDims: readonly [number, number, number];
  readonly detailSize: number;
  readonly cirrusSize: number;
  readonly tileSizeMetres: number;
  readonly baseAltitudeMetres: number;
  readonly topAltitudeMetres: number;
  readonly sdfMinMetres: number;
  readonly sdfMaxMetres: number;
}

async function decodeSection(bytes: Uint8Array<ArrayBuffer>, compression: number, length: number) {
  if (compression === MZCS_COMPRESS_RAW) {
    if (bytes.length !== length) {
      throw new RangeError('Wrong raw MZCS section length.');
    }
    return bytes;
  }
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
  const result = new Uint8Array(length);
  let offset = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (offset + value.length > length) {
      await reader.cancel();
      throw new RangeError('MZCS section expands beyond its declared dimensions.');
    }
    result.set(value, offset);
    offset += value.length;
  }
  if (offset !== length) {
    throw new RangeError('Truncated decompressed MZCS section.');
  }
  return result;
}

/** Decode the fixed MZCS v1 geometry. Uncompressed sections borrow the input buffer. */
export async function decodeCloudRegionalSeaVolume(buffer: ArrayBuffer): Promise<CloudRegionalSeaPayload> {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < MZCS_HEADER_BYTES) {
    throw new TypeError('Truncated MZCS header.');
  }
  const h = new DataView(buffer);
  if (h.getUint32(0) !== 0x4d5a4353 || h.getUint32(4, true) !== MZCS_VERSION) {
    throw new TypeError('Invalid MZCS magic or version.');
  }
  const compression = h.getUint32(8, true);
  if (compression !== MZCS_COMPRESS_RAW && compression !== MZCS_COMPRESS_DEFLATE) {
    throw new RangeError('Unsupported MZCS compression.');
  }
  const modelingDims = [h.getUint32(12, true), h.getUint32(16, true), h.getUint32(20, true)] as const;
  const detailSize = h.getUint32(24, true);
  const cirrusSize = h.getUint32(28, true);
  const tileSizeMetres = h.getFloat32(32, true);
  const baseAltitudeMetres = h.getFloat32(36, true);
  const topAltitudeMetres = h.getFloat32(40, true);
  const sdfMinMetres = h.getFloat32(44, true);
  const sdfMaxMetres = h.getFloat32(48, true);
  if (
    modelingDims[0] !== 512 ||
    modelingDims[1] !== 512 ||
    modelingDims[2] !== 64 ||
    detailSize !== 128 ||
    cirrusSize !== 512 ||
    (tileSizeMetres !== 24576 && tileSizeMetres !== 49152) ||
    baseAltitudeMetres !== 650 ||
    topAltitudeMetres !== 2250 ||
    sdfMinMetres !== -450 ||
    sdfMaxMetres !== 1867 ||
    new Uint8Array(buffer, 64, 32).some((byte) => byte !== 0)
  ) {
    throw new RangeError('Invalid MZCS v1 geometry, SDF range or reserved bytes.');
  }
  const modelBytes = h.getUint32(52, true);
  const detailBytes = h.getUint32(56, true);
  const cirrusBytes = h.getUint32(60, true);
  const detailOffset = MZCS_HEADER_BYTES + modelBytes;
  const cirrusOffset = detailOffset + detailBytes;
  if (!modelBytes || !detailBytes || !cirrusBytes || cirrusOffset + cirrusBytes !== buffer.byteLength) {
    throw new RangeError('Invalid MZCS section lengths.');
  }
  const modeling = await decodeSection(
    new Uint8Array(buffer, MZCS_HEADER_BYTES, modelBytes),
    compression,
    512 * 512 * 64 * 4
  );
  const detail = await decodeSection(
    new Uint8Array(buffer, detailOffset, detailBytes),
    compression,
    detailSize ** 3 * 4
  );
  const cirrus = await decodeSection(
    new Uint8Array(buffer, cirrusOffset, cirrusBytes),
    compression,
    cirrusSize ** 2
  );
  return {
    modeling,
    detail,
    cirrus,
    modelingDims,
    detailSize,
    cirrusSize,
    tileSizeMetres,
    baseAltitudeMetres,
    topAltitudeMetres,
    sdfMinMetres,
    sdfMaxMetres,
  };
}

/** Generate one RGBA8 mip from an even cubic source; all eight voxels have equal weight. */
export function downsampleRegionalSeaDetail(source: Uint8Array, inputSize: number): Uint8Array<ArrayBuffer> {
  if (
    !Number.isInteger(inputSize) ||
    inputSize < 2 ||
    inputSize % 2 !== 0 ||
    source.length !== inputSize ** 3 * 4
  ) {
    throw new RangeError('Expected an even cubic RGBA8 detail mip.');
  }
  const size = inputSize / 2;
  const row = inputSize * 4;
  const plane = row * inputSize;
  const result = new Uint8Array(size ** 3 * 4);
  let dst = 0;
  for (let z = 0; z < size; z++) {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const base = 2 * (z * plane + y * row + x * 4);
        for (let channel = 0; channel < 4; channel++) {
          const i = base + channel;
          const j = i + plane;
          result[dst++] = Math.round(
            (source[i]! +
              source[i + 4]! +
              source[i + row]! +
              source[i + row + 4]! +
              source[j]! +
              source[j + 4]! +
              source[j + row]! +
              source[j + row + 4]!) /
              8
          );
        }
      }
    }
  }
  return result;
}

export function expandCloudShellForRegionalSea(
  shell: CloudShellBounds,
  settings: CloudRegionalSeaSettings | undefined,
  active: boolean
): CloudShellBounds {
  if (!active || settings?.enabled === false) {
    return shell;
  }
  const minimumHeight = Math.min(shell.minimumHeight, settings?.baseAltitudeMetres ?? 650);
  const maximumHeight = Math.max(shell.maximumHeight, settings?.topAltitudeMetres ?? 2250);
  return minimumHeight === shell.minimumHeight && maximumHeight === shell.maximumHeight
    ? shell
    : Object.freeze({ minimumHeight, maximumHeight });
}

function fract(value: number): number {
  // The largest binary64 fractions round to exactly one in the uniform. Wrap that seam back to zero.
  const phase = Math.fround(value - Math.floor(value));
  return phase === 1 ? 0 : phase;
}

/** Write ABI lanes 12..35. Angles, projections and phase reductions stay in binary64 until each store. */
export function computeRegionalSeaLocalFrame(
  mappedObserver: ArrayLike<number>,
  sunMapped: ArrayLike<number>,
  planetRadiusMetres: number,
  target: Float32Array<ArrayBuffer> = new Float32Array(40),
  tileSizeMetres = 24576
): Float32Array<ArrayBuffer> {
  const x = mappedObserver[0]!;
  const y = mappedObserver[1]!;
  const z = mappedObserver[2]!;
  const lon = Math.atan2(y, x);
  const sinLon = Math.sin(lon);
  const cosLon = Math.cos(lon);
  const horizontalRadius = Math.hypot(x, y);
  const radius = Math.hypot(horizontalRadius, z);
  const upZ = z / radius;
  const upHorizontal = horizontalRadius / radius;
  const limit = (82 * Math.PI) / 180;
  const lat = Math.min(limit, Math.max(-limit, Math.asin(Math.min(0.999999, Math.max(-0.999999, upZ)))));
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const tiles = tileSizeMetres === 49152 ? 813 : CLOUD_REGIONAL_SEA_TILE_COUNT_LON;
  const cycles = Math.round(tileSizeMetres / CLOUD_REGIONAL_SEA_DETAIL_PERIOD_METRES);
  const u = (lon / (2 * Math.PI)) * tiles;
  const v = ((0.5 * Math.log((1 + sinLat) / (1 - sinLat))) / (2 * Math.PI)) * tiles;
  const tileMetres = (2 * Math.PI * planetRadiusMetres) / tiles;
  target[12] = -sinLon;
  target[13] = cosLon;
  target[14] = 0;
  target[15] = tiles;
  target[16] = -upZ * cosLon;
  target[17] = -upZ * sinLon;
  target[18] = upHorizontal;
  target[19] = cycles;
  target[20] = upHorizontal * cosLon;
  target[21] = upHorizontal * sinLon;
  target[22] = upZ;
  target[23] = cosLat;
  target[24] = sinLat;
  target[25] = cosLat * cosLat;
  target[26] = fract(u);
  target[27] = fract(v);
  target[28] = fract(u * cycles);
  target[29] = fract(v * cycles);
  target[30] = 1 / (tileMetres * cosLat);
  target[31] = cycles / (tileMetres * cosLat);
  const sx = sunMapped[0]!;
  const sy = sunMapped[1]!;
  const sz = sunMapped[2]!;
  const invLength = 1 / Math.hypot(sx, sy, sz);
  const horizontal = sx * cosLon + sy * sinLon;
  target[32] = (-sx * sinLon + sy * cosLon) * invLength;
  target[33] = (-upZ * horizontal + sz * upHorizontal) * invLength;
  target[34] = (upHorizontal * horizontal + sz * upZ) * invLength;
  target[35] = tileMetres;
  return target;
}

/** Write the ten vec4 uniform rows into caller-owned storage, including the shared motion clock. */
export function packCloudRegionalSeaParameters(
  settings: CloudRegionalSeaSettings | undefined,
  motion: CloudMotionConfiguration | undefined,
  elapsedSeconds: number,
  planetRadiusMetres: number,
  mappedObserver: ArrayLike<number>,
  sunMapped: ArrayLike<number>,
  active: boolean,
  target: Float32Array<ArrayBuffer> = new Float32Array(40),
  tileSizeMetres = 24576
): Float32Array<ArrayBuffer> {
  const base = settings?.baseAltitudeMetres ?? 650;
  target[0] = Number(active && settings?.enabled !== false);
  target[1] = settings?.globalMapCoupling ?? 1;
  target[2] = settings?.densityScale ?? 1;
  target[3] = 0.04;
  target[4] = Number(settings?.sdfSkipEnabled !== false);
  target[5] = Number(settings?.cirrusEnabled !== false);
  target[6] = settings?.microShadowEnabled === false ? 0 : 0.032;
  target[7] = target[0]!;
  target[8] = base;
  target[9] = 1 / ((settings?.topAltitudeMetres ?? 2250) - base);
  target[10] = -450;
  target[11] = 2317;
  computeRegionalSeaLocalFrame(mappedObserver, sunMapped, planetRadiusMetres, target, tileSizeMetres);
  const t = motion?.enabled ? motion.timeOffsetSeconds + elapsedSeconds * motion.speed : 0;
  const drift = t * 18 * (motion?.detailAdvectionSpeed ?? 0);
  const tiles = tileSizeMetres === 49152 ? 813 : CLOUD_REGIONAL_SEA_TILE_COUNT_LON;
  const tileMetres = (2 * Math.PI * planetRadiusMetres) / tiles;
  target[36] = fract((drift * 0.87) / tileMetres);
  target[37] = fract((drift * 0.44) / tileMetres);
  target[38] = fract((1.15 * drift * 0.87) / CLOUD_REGIONAL_SEA_DETAIL_PERIOD_METRES);
  target[39] = fract((1.15 * drift * 0.44) / CLOUD_REGIONAL_SEA_DETAIL_PERIOD_METRES);
  return target;
}

const disabled = 'const CLOUD_REGIONAL_SEA_ENABLED: bool = false;';
const enabled = 'const CLOUD_REGIONAL_SEA_ENABLED: bool = true;';
const dedicated = 'const CLOUD_REGIONAL_SEA_DEDICATED_CIRRUS: bool = true;';
const cirrusRead = 'textureSampleLevel(cloudSeaCirrus, cloudSeaSampler, streakUv, 0.0).r';
const fallbackRead = 'textureSampleLevel(cloudHighAltDetail, cloudSeaSampler, streakUv, 0.0).g';

/** Specialize resource references too: static WebGPU entry-point usage includes untaken branches. */
export function enableCloudRegionalSeaViewSampling(code: string, dedicatedCirrus: boolean): string {
  const view = code
    .replace(disabled, enabled)
    .replaceAll('textureSampleLevel(cloudWeather,', 'textureSampleLevel(cloudHighAltDetail,')
    .replaceAll('textureSampleLevel(cloudTurbulence,', 'textureSampleLevel(cloudHighAltDetail,');
  return dedicatedCirrus
    ? view.replaceAll('textureSampleLevel(cloudCycloneVolume,', 'textureSampleLevel(cloudSeaModeling,')
    : view
        .replace(dedicated, 'const CLOUD_REGIONAL_SEA_DEDICATED_CIRRUS: bool = false;')
        .replace(cirrusRead, fallbackRead);
}

export function enableCloudRegionalSeaShadowSampling(code: string): string {
  return code
    .replace(disabled, enabled)
    .replace(
      'const CLOUD_REGIONAL_SEA_SHADOW_ONLY: bool = false;',
      'const CLOUD_REGIONAL_SEA_SHADOW_ONLY: bool = true;'
    )
    .replace('@binding(2) var cloudSeaModeling:', '@binding(18) var cloudSeaModeling:');
}
