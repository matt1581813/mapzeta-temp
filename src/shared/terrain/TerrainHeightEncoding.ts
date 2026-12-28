import { captureResourceFields } from '../data/ResourceRequest.js';

/** Supported Terrain-RGB / numeric raster height encoding families. */
export type TerrainHeightEncodingKind = 'rgb24' | 'rgba32' | 'float32';

/** Linear 24-bit RGB height encoding: height = base + (R*65536 + G*256 + B) * interval. */
export interface TerrainRgb24EncodingOptions {
  readonly kind: 'rgb24';
  readonly base: number;
  readonly interval: number;
}

/** Linear 32-bit unsigned RGBA height encoding: height = base + (R*16777216 + G*65536 + B*256 + A) * interval. */
export interface TerrainRgba32EncodingOptions {
  readonly kind: 'rgba32';
  readonly base: number;
  readonly interval: number;
  /** Optional raw unsigned 32-bit code reserved for NoData (e.g. 0). */
  readonly noDataCode?: number | undefined;
}

/** Direct IEEE-754 float32 raster encoding (reserved for raw/COG/float DEM pipelines). */
export interface TerrainFloat32EncodingOptions {
  readonly kind: 'float32';
  readonly scale?: number | undefined;
  readonly offset?: number | undefined;
  readonly noDataValue?: number | undefined;
}

/** Caller-supplied terrain height encoding options. */
export type TerrainHeightEncodingOptions =
  | TerrainRgb24EncodingOptions
  | TerrainRgba32EncodingOptions
  | TerrainFloat32EncodingOptions;

/** Admitted immutable 24-bit RGB encoding. */
export interface TerrainRgb24Encoding extends TerrainRgb24EncodingOptions {}

/** Admitted immutable 32-bit RGBA encoding. */
export interface TerrainRgba32Encoding {
  readonly kind: 'rgba32';
  readonly base: number;
  readonly interval: number;
  readonly noDataCode: number | undefined;
}

/** Admitted immutable float32 encoding. */
export interface TerrainFloat32Encoding {
  readonly kind: 'float32';
  readonly scale: number;
  readonly offset: number;
  readonly noDataValue: number | undefined;
}

/** Admitted immutable height encoding configuration carried across worker boundaries. */
export type TerrainHeightEncoding =
  | TerrainRgb24Encoding
  | TerrainRgba32Encoding
  | TerrainFloat32Encoding;

/** Standard Mapbox Terrain-RGB encoding (0.1 m precision, [-10000, +1667721.5] m). */
export const MAPBOX_TERRAIN_RGB_ENCODING: TerrainRgb24Encoding = Object.freeze({
  kind: 'rgb24',
  base: -10000,
  interval: 0.1,
});

/** AWS Open Data / Mapzen Terrarium PNG encoding (1/256 m ≈ 3.9 mm precision, [-32768, +32767.996] m). */
export const TERRARIUM_TERRAIN_RGB_ENCODING: TerrainRgb24Encoding = Object.freeze({
  kind: 'rgb24',
  base: -32768,
  interval: 1 / 256,
});

/** Millimetre-precision RGB24 encoding (1 mm precision, [-500, +16277.215] m, covers Earth land extremes). */
export const MILLIMETER_TERRAIN_RGB_ENCODING: TerrainRgb24Encoding = Object.freeze({
  kind: 'rgb24',
  base: -500,
  interval: 0.001,
});

const MAX_RGB24_CODE = 0xffffff;
const MAX_RGBA32_CODE = 0xffffffff;
const FLOAT32_CONSERVATIVE_BOUND = 1e9;

const rgb24Fields = new Set(['kind', 'base', 'interval']);
const rgba32Fields = new Set(['kind', 'base', 'interval', 'noDataCode']);
const float32Fields = new Set(['kind', 'scale', 'offset', 'noDataValue']);
const kindProbeFields = new Set([
  'kind',
  'base',
  'interval',
  'noDataCode',
  'scale',
  'offset',
  'noDataValue',
]);

/**
 * Admit and freeze a caller or wire height-encoding descriptor without invoking getters.
 * @param value Structured encoding descriptor; plain string shorthands are rejected.
 * @returns Immutable admitted encoding descriptor.
 * @throws TypeError for unsupported kind, non-finite parameters or out-of-range codes.
 */
export function readTerrainHeightEncoding(value: unknown): TerrainHeightEncoding {
  const probe = captureResourceFields(value, kindProbeFields, 'Terrain height encoding');
  if (probe.kind === 'rgb24') {
    const raw = captureResourceFields(value, rgb24Fields, 'Terrain rgb24 encoding');
    const base = raw.base;
    const interval = raw.interval;
    if (
      typeof base !== 'number' ||
      !Number.isFinite(base) ||
      typeof interval !== 'number' ||
      !Number.isFinite(interval) ||
      interval <= 0
    ) {
      throw new TypeError('Terrain rgb24 encoding requires finite base and positive interval.');
    }
    return Object.freeze({ kind: 'rgb24', base, interval });
  }
  if (probe.kind === 'rgba32') {
    const raw = captureResourceFields(value, rgba32Fields, 'Terrain rgba32 encoding');
    const base = raw.base;
    const interval = raw.interval;
    const noDataCode = raw.noDataCode;
    if (
      typeof base !== 'number' ||
      !Number.isFinite(base) ||
      typeof interval !== 'number' ||
      !Number.isFinite(interval) ||
      interval <= 0
    ) {
      throw new TypeError('Terrain rgba32 encoding requires finite base and positive interval.');
    }
    if (
      noDataCode !== undefined &&
      (typeof noDataCode !== 'number' ||
        !Number.isInteger(noDataCode) ||
        noDataCode < 0 ||
        noDataCode > MAX_RGBA32_CODE)
    ) {
      throw new TypeError('Terrain rgba32 noDataCode must be an integer in 0..4294967295.');
    }
    return Object.freeze({ kind: 'rgba32', base, interval, noDataCode });
  }
  if (probe.kind === 'float32') {
    const raw = captureResourceFields(value, float32Fields, 'Terrain float32 encoding');
    const scale = raw.scale ?? 1;
    const offset = raw.offset ?? 0;
    const noDataValue = raw.noDataValue;
    if (
      typeof scale !== 'number' ||
      !Number.isFinite(scale) ||
      scale <= 0 ||
      typeof offset !== 'number' ||
      !Number.isFinite(offset)
    ) {
      throw new TypeError('Terrain float32 encoding requires positive finite scale and finite offset.');
    }
    if (noDataValue !== undefined && (typeof noDataValue !== 'number' || !Number.isFinite(noDataValue))) {
      throw new TypeError('Terrain float32 noDataValue must be finite.');
    }
    return Object.freeze({ kind: 'float32', scale, offset, noDataValue });
  }
  throw new TypeError('Terrain height encoding kind must be rgb24, rgba32 or float32.');
}

/**
 * Compute the full representable elevation range [min, max] in metres for an admitted encoding.
 * @param encoding Admitted height encoding.
 * @returns Conservative representable range in metres.
 */
export function getTerrainHeightEncodingRange(
  encoding: TerrainHeightEncoding
): readonly [number, number] {
  if (encoding.kind === 'rgb24') {
    return [encoding.base, encoding.base + MAX_RGB24_CODE * encoding.interval];
  }
  if (encoding.kind === 'rgba32') {
    return [encoding.base, encoding.base + MAX_RGBA32_CODE * encoding.interval];
  }
  return [-FLOAT32_CONSERVATIVE_BOUND, FLOAT32_CONSERVATIVE_BOUND];
}

/**
 * Deterministic cache key fragment isolating decoded rasters across distinct height encodings.
 * @param encoding Admitted height encoding.
 * @returns Stable key string.
 */
export function getTerrainHeightEncodingKey(encoding: TerrainHeightEncoding): string {
  if (encoding.kind === 'rgb24') {
    return `rgb24:${encoding.base}:${encoding.interval}`;
  }
  if (encoding.kind === 'rgba32') {
    return `rgba32:${encoding.base}:${encoding.interval}:${encoding.noDataCode ?? 'none'}`;
  }
  return `float32:${encoding.scale}:${encoding.offset}:${encoding.noDataValue ?? 'none'}`;
}

/**
 * Decode one 24-bit RGB sample in IEEE-754 double precision.
 * @param r Red channel 0..255.
 * @param g Green channel 0..255.
 * @param b Blue channel 0..255.
 * @param encoding Admitted rgb24 encoding.
 * @returns Elevation in metres.
 */
export function decodeRgb24Height(
  r: number,
  g: number,
  b: number,
  encoding: TerrainRgb24Encoding
): number {
  return encoding.base + (r * 65536 + g * 256 + b) * encoding.interval;
}

/**
 * Decode one 32-bit unsigned RGBA sample in IEEE-754 double precision.
 * @param r Red channel 0..255.
 * @param g Green channel 0..255.
 * @param b Blue channel 0..255.
 * @param a Alpha channel 0..255.
 * @param encoding Admitted rgba32 encoding.
 * @returns Elevation in metres, or NaN when matching encoding.noDataCode.
 */
export function decodeRgba32Height(
  r: number,
  g: number,
  b: number,
  a: number,
  encoding: TerrainRgba32Encoding
): number {
  const code = r * 16777216 + g * 65536 + b * 256 + a;
  if (encoding.noDataCode !== undefined && code === encoding.noDataCode) {
    return NaN;
  }
  return encoding.base + code * encoding.interval;
}

/**
 * Encode a metre elevation into clamped 24-bit RGB channels.
 * @param height Elevation in metres.
 * @param encoding Admitted rgb24 encoding.
 * @returns Clamped [R, G, B] bytes.
 */
export function encodeRgb24Height(
  height: number,
  encoding: TerrainRgb24Encoding
): readonly [number, number, number] {
  const raw = Math.round((height - encoding.base) / encoding.interval);
  const clamped = Math.max(0, Math.min(MAX_RGB24_CODE, raw));
  return [(clamped >>> 16) & 255, (clamped >>> 8) & 255, clamped & 255];
}

/**
 * Encode a metre elevation into clamped 32-bit RGBA channels.
 * @param height Elevation in metres (NaN encodes noDataCode when configured, else 0).
 * @param encoding Admitted rgba32 encoding.
 * @returns Clamped [R, G, B, A] bytes.
 */
export function encodeRgba32Height(
  height: number,
  encoding: TerrainRgba32Encoding
): readonly [number, number, number, number] {
  let code: number;
  if (!Number.isFinite(height)) {
    code = encoding.noDataCode ?? 0;
  } else {
    const raw = Math.round((height - encoding.base) / encoding.interval);
    code = Math.max(0, Math.min(MAX_RGBA32_CODE, raw));
  }
  const u = code >>> 0;
  return [(u >>> 24) & 255, (u >>> 16) & 255, (u >>> 8) & 255, u & 255];
}
