/**
 * Shared Resource-Worker protocol for unified `MZWX v1` weather decoding.
 * Designed as the single shared decode boundary consumed by both `SceneWindHub`
 * and future Volumetric Clouds v2 Phase 1 (zero duplicate downloads/decoders).
 */

import type {
  WeatherExchangeHeader,
  WeatherExchangePredictor,
  WeatherStateRaster,
} from '../volume/WeatherExchangeFormat.js';
import { WEATHER_EXCHANGE_VERSION } from '../volume/WeatherExchangeFormat.js';
import { captureResourceFields } from '../data/ResourceRequest.js';

/** Default NOAA MZWX Layer 1 wind encoding ceiling (+/- 60 m/s). */
export const DEFAULT_MZWX_WIND_ABS_MAX_MPS = 60.0;

/** Request dispatched from Scene Worker to Resource Worker over the dedicated direct port. */
export interface WeatherExchangeDecodeRequest {
  readonly action: 'decode' | 'clearCache';
  /** Target `.mzwx` package URL (required when action === 'decode'). */
  readonly url?: string | undefined;
  /** Optional I-frame base `.mzwx` URL when `url` is a delta P-frame. */
  readonly deltaBaseUrl?: string | undefined;
  /** Logical dataset identifier for provenance & cache scoping. */
  readonly datasetId?: string | undefined;
  /** Optional nested regional domain identifier (e.g. 'hrrr-conus'). */
  readonly regionId?: string | undefined;
  /** Optional regional bounds [westDeg, southDeg, eastDeg, northDeg]. */
  readonly boundsDeg?: readonly [number, number, number, number] | undefined;
  /** Optional regional feather width in degrees. */
  readonly featherDeg?: number | undefined;
  /** Layer 1 wind scale (+/- windAbsMaxMps, default 60 m/s). */
  readonly windAbsMaxMps?: number | undefined;
  /** Optional manifest frame index & valid timestamp (UTC ms). */
  readonly frameIndex?: number | undefined;
  readonly validTimeMs?: number | undefined;
}

/**
 * Decoded weather endpoint transferred zero-copy from Resource Worker to Scene Worker.
 * Note: I-frame `quantizedPlanes` stay safely retained inside Resource Worker's bounded cache
 * and are NEVER transferred or detached.
 */
export interface WeatherExchangeEndpoint {
  readonly kind: 'decoded' | 'cleared';
  readonly url?: string | undefined;
  readonly datasetId?: string | undefined;
  readonly regionId?: string | undefined;
  readonly frameIndex?: number | undefined;
  readonly validTimeMs?: number | undefined;
  readonly boundsDeg?: readonly [number, number, number, number] | undefined;
  readonly featherDeg?: number | undefined;
  readonly header?: WeatherExchangeHeader | undefined;
  readonly layer0?: WeatherStateRaster | undefined;
  readonly layer1?: WeatherStateRaster | undefined;
  readonly windAbsMaxMps: number;
  /** Exact quantization step for windU/windV in m/s (e.g. 1.905 m/s for 6-bit balanced). */
  readonly quantizationStepMps: number;
  /** Honest minimum-speed noise floor below which decoded wind is reported as `effective-calm`. */
  readonly effectiveCalmThresholdMps: number;
  readonly decodeDurationMs: number;
}

const REQUEST_FIELDS = new Set([
  'action',
  'url',
  'deltaBaseUrl',
  'datasetId',
  'regionId',
  'boundsDeg',
  'featherDeg',
  'windAbsMaxMps',
  'frameIndex',
  'validTimeMs',
]);

const ENDPOINT_FIELDS = new Set([
  'kind',
  'url',
  'datasetId',
  'regionId',
  'frameIndex',
  'validTimeMs',
  'boundsDeg',
  'featherDeg',
  'header',
  'layer0',
  'layer1',
  'windAbsMaxMps',
  'quantizationStepMps',
  'effectiveCalmThresholdMps',
  'decodeDurationMs',
]);

const HEADER_FIELDS = new Set([
  'version',
  'flags',
  'hasLayer1',
  'isDelta',
  'usesPredictor',
  'usesDeflateRaw',
  'predictor',
  'channelCount',
  'width',
  'height',
  'quantBits',
  'constValues',
  'payloadBytes',
]);

const RASTER_FIELDS = new Set(['width', 'height', 'data']);

function _readOptionalBounds(value: unknown): readonly [number, number, number, number] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.length !== 4) {
    throw new TypeError('boundsDeg must be a 4-number tuple [west, south, east, north].');
  }
  const out: [number, number, number, number] = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) {
    const n = value[i];
    if (typeof n !== 'number' || !Number.isFinite(n)) {
      throw new TypeError(`boundsDeg[${i}] must be finite.`);
    }
    out[i] = n;
  }
  return Object.freeze(out);
}

function _readOptionalFinite(value: unknown, label: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be finite.`);
  }
  return value;
}

function _readOptionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a string.`);
  }
  return value;
}

function _readRaster(value: unknown, label: string): WeatherStateRaster {
  const raw = captureResourceFields(value, RASTER_FIELDS, label);
  if (
    typeof raw.width !== 'number' ||
    !Number.isInteger(raw.width) ||
    raw.width < 1 ||
    typeof raw.height !== 'number' ||
    !Number.isInteger(raw.height) ||
    raw.height < 1 ||
    !(raw.data instanceof Uint8Array) ||
    !(raw.data.buffer instanceof ArrayBuffer) ||
    raw.data.byteLength !== raw.width * raw.height * 4
  ) {
    throw new TypeError(`${label} must be a valid RGBA8 WeatherStateRaster.`);
  }
  return {
    width: raw.width,
    height: raw.height,
    data: raw.data as Uint8Array<ArrayBuffer>,
  };
}

function _readHeader(value: unknown): WeatherExchangeHeader {
  const raw = captureResourceFields(value, HEADER_FIELDS, 'weatherExchange header');
  if (
    raw.version !== WEATHER_EXCHANGE_VERSION ||
    typeof raw.flags !== 'number' ||
    typeof raw.hasLayer1 !== 'boolean' ||
    typeof raw.isDelta !== 'boolean' ||
    typeof raw.usesPredictor !== 'boolean' ||
    typeof raw.usesDeflateRaw !== 'boolean' ||
    (raw.predictor !== 0 && raw.predictor !== 1 && raw.predictor !== 2 && raw.predictor !== 3) ||
    (raw.channelCount !== 4 && raw.channelCount !== 8) ||
    typeof raw.width !== 'number' ||
    typeof raw.height !== 'number' ||
    !Array.isArray(raw.quantBits) ||
    !Array.isArray(raw.constValues) ||
    typeof raw.payloadBytes !== 'number'
  ) {
    throw new TypeError('Malformed WeatherExchangeHeader.');
  }
  return Object.freeze({
    version: WEATHER_EXCHANGE_VERSION,
    flags: raw.flags,
    hasLayer1: raw.hasLayer1,
    isDelta: raw.isDelta,
    usesPredictor: raw.usesPredictor,
    usesDeflateRaw: raw.usesDeflateRaw,
    predictor: raw.predictor as WeatherExchangePredictor,
    channelCount: raw.channelCount,
    width: raw.width,
    height: raw.height,
    quantBits: Object.freeze(raw.quantBits.map(Number)),
    constValues: Object.freeze(raw.constValues.map(Number)),
    payloadBytes: raw.payloadBytes,
  });
}

/** Validate a Resource Worker weatherExchange request at the message boundary. */
export function readWeatherExchangeRequest(value: unknown): WeatherExchangeDecodeRequest {
  const raw = captureResourceFields(value, REQUEST_FIELDS, 'weatherExchange request');
  if (raw.action !== 'decode' && raw.action !== 'clearCache') {
    throw new TypeError('weatherExchange action must be "decode" or "clearCache".');
  }
  const url = _readOptionalString(raw.url, 'weatherExchange.url');
  if (raw.action === 'decode' && (url === undefined || url.length === 0)) {
    throw new TypeError('weatherExchange decode request requires a non-empty url.');
  }
  const windAbsMaxMps = _readOptionalFinite(raw.windAbsMaxMps, 'weatherExchange.windAbsMaxMps');
  if (windAbsMaxMps !== undefined && (windAbsMaxMps <= 0 || windAbsMaxMps > 500)) {
    throw new RangeError('weatherExchange.windAbsMaxMps must be in (0, 500].');
  }
  const featherDeg = _readOptionalFinite(raw.featherDeg, 'weatherExchange.featherDeg');
  if (featherDeg !== undefined && featherDeg < 0) {
    throw new RangeError('weatherExchange.featherDeg must be >= 0.');
  }
  return Object.freeze({
    action: raw.action,
    url,
    deltaBaseUrl: _readOptionalString(raw.deltaBaseUrl, 'weatherExchange.deltaBaseUrl'),
    datasetId: _readOptionalString(raw.datasetId, 'weatherExchange.datasetId'),
    regionId: _readOptionalString(raw.regionId, 'weatherExchange.regionId'),
    boundsDeg: _readOptionalBounds(raw.boundsDeg),
    featherDeg,
    windAbsMaxMps,
    frameIndex: _readOptionalFinite(raw.frameIndex, 'weatherExchange.frameIndex'),
    validTimeMs: _readOptionalFinite(raw.validTimeMs, 'weatherExchange.validTimeMs'),
  });
}

/** Validate a decoded weatherExchange reply at the Scene Worker receiving boundary. */
export function readWeatherExchangeEndpoint(value: unknown): WeatherExchangeEndpoint {
  const raw = captureResourceFields(value, ENDPOINT_FIELDS, 'weatherExchange result');
  if (raw.kind !== 'decoded' && raw.kind !== 'cleared') {
    throw new TypeError('Malformed weatherExchange result kind.');
  }
  const windAbsMaxMps =
    _readOptionalFinite(raw.windAbsMaxMps, 'windAbsMaxMps') ?? DEFAULT_MZWX_WIND_ABS_MAX_MPS;
  const quantizationStepMps = _readOptionalFinite(raw.quantizationStepMps, 'quantizationStepMps') ?? 0;
  const effectiveCalmThresholdMps =
    _readOptionalFinite(raw.effectiveCalmThresholdMps, 'effectiveCalmThresholdMps') ?? 0;
  const decodeDurationMs = _readOptionalFinite(raw.decodeDurationMs, 'decodeDurationMs') ?? 0;
  if (raw.kind === 'cleared') {
    return Object.freeze({
      kind: 'cleared',
      windAbsMaxMps,
      quantizationStepMps: 0,
      effectiveCalmThresholdMps: 0,
      decodeDurationMs,
    });
  }
  const header = _readHeader(raw.header);
  const layer0 = _readRaster(raw.layer0, 'weatherExchange.layer0');
  const layer1 = raw.layer1 === undefined ? undefined : _readRaster(raw.layer1, 'weatherExchange.layer1');
  return Object.freeze({
    kind: 'decoded',
    url: _readOptionalString(raw.url, 'url'),
    datasetId: _readOptionalString(raw.datasetId, 'datasetId'),
    regionId: _readOptionalString(raw.regionId, 'regionId'),
    frameIndex: _readOptionalFinite(raw.frameIndex, 'frameIndex'),
    validTimeMs: _readOptionalFinite(raw.validTimeMs, 'validTimeMs'),
    boundsDeg: _readOptionalBounds(raw.boundsDeg),
    featherDeg: _readOptionalFinite(raw.featherDeg, 'featherDeg'),
    header,
    layer0,
    layer1,
    windAbsMaxMps,
    quantizationStepMps,
    effectiveCalmThresholdMps,
    decodeDurationMs,
  });
}

/** Collect owned output ArrayBuffers for zero-copy postMessage transfer (never includes cached I-frame planes). */
export function collectWeatherExchangeTransferables(endpoint: WeatherExchangeEndpoint): ArrayBuffer[] {
  const transfers: ArrayBuffer[] = [];
  if (endpoint.layer0 !== undefined) {
    transfers.push(endpoint.layer0.data.buffer);
  }
  if (endpoint.layer1 !== undefined && endpoint.layer1.data.buffer !== endpoint.layer0?.data.buffer) {
    transfers.push(endpoint.layer1.data.buffer);
  }
  return transfers;
}

/** Compute exact physical quantization step and calm noise floor for MZWX Layer 1 windU/windV channels. */
export function computeMzwxWindQuantizationMetrics(
  quantBitsU: number,
  quantBitsV: number,
  windAbsMaxMps: number
): { readonly quantizationStepMps: number; readonly effectiveCalmThresholdMps: number } {
  const effectiveBits =
    quantBitsU > 0 && quantBitsV > 0 ? Math.min(quantBitsU, quantBitsV) : Math.max(quantBitsU, quantBitsV);
  if (effectiveBits <= 0) {
    return { quantizationStepMps: 0, effectiveCalmThresholdMps: 0 };
  }
  const levels = (1 << effectiveBits) - 1;
  const stepMps = (2.0 * windAbsMaxMps) / Math.max(1, levels);
  // Even-power bit depths have odd `levels` (e.g. 63 for 6-bit), lacking an exact 0.5 midpoint:
  // residual per-axis offset is ~0.5 * step -> 2D vector floor is ~sqrt(2) * 0.5 * step (empirically 1.664 m/s @ 6-bit/60m/s).
  const floorMps = Math.hypot(0.62 * stepMps, 0.62 * stepMps);
  return {
    quantizationStepMps: Math.round(stepMps * 1000) / 1000,
    effectiveCalmThresholdMps: Math.round(floorMps * 1000) / 1000,
  };
}
