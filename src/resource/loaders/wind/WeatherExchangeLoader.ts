/**
 * Shared Resource-Worker `MZWX v1` weather package loader and bounded I-frame delta cache.
 *
 * Design invariants:
 * - Zero DOM, WebGPU, or `unifiedClouds/**` dependencies (reusable by both `SceneWindHub` and Cloud v2 Phase 1).
 * - I-frame `quantizedPlanes` stay retained strictly inside Resource Worker's bounded LRU cache and NEVER share
 *   ArrayBuffers with transferred `layer0`/`layer1` RGBA8 rasters (zero postMessage detach hazard).
 * - Full `AbortSignal` cancellation support before/after fetch and decode.
 */

import { readFetchRequest } from '../../../shared/data/ResourceRequest.js';
import {
  decodeWeatherExchangePackage,
  parseWeatherExchangeHeader,
} from '../../../shared/volume/WeatherExchangeFormat.js';
import type {
  DecodedWeatherExchangePackage,
  WeatherStateRaster,
} from '../../../shared/volume/WeatherExchangeFormat.js';
import {
  computeMzwxWindQuantizationMetrics,
  DEFAULT_MZWX_WIND_ABS_MAX_MPS,
} from '../../../shared/wind/WeatherExchangeProtocol.js';
import type {
  WeatherExchangeDecodeRequest,
  WeatherExchangeEndpoint,
} from '../../../shared/wind/WeatherExchangeProtocol.js';
import { executeFetchRequest } from '../../transport/FetchTransport.js';

/** Default bounded I-frame keyframe LRU size kept inside Resource Worker. */
export const DEFAULT_WEATHER_KEYFRAME_CACHE_LIMIT = 6;

/** Injectable transport hook for unit tests; production uses `executeFetchRequest`. */
export type WeatherExchangeByteFetcher = (url: string, signal: AbortSignal) => Promise<ArrayBuffer>;

export interface WeatherExchangeLoaderOptions {
  readonly maxCachedKeyframes?: number | undefined;
  readonly fetchBytes?: WeatherExchangeByteFetcher | undefined;
}

const EMPTY_RASTER_BUFFER = new Uint8Array(new ArrayBuffer(0));

async function defaultFetchBytes(url: string, signal: AbortSignal): Promise<ArrayBuffer> {
  const request = readFetchRequest({
    url,
    responseType: 'arraybuffer',
    signal,
  });
  const body = await executeFetchRequest(request);
  if (!(body instanceof ArrayBuffer)) {
    throw new TypeError(`Expected ArrayBuffer response for MZWX package "${url}".`);
  }
  return body;
}

function retainKeyframeForDeltaCache(decoded: DecodedWeatherExchangePackage): DecodedWeatherExchangePackage {
  // Retain ONLY header + quantizedPlanes; never retain layer0/layer1 buffers that will be transferred to Scene Worker.
  const placeholder: WeatherStateRaster = Object.freeze({
    width: decoded.header.width,
    height: decoded.header.height,
    data: EMPTY_RASTER_BUFFER,
  });
  return Object.freeze({
    header: decoded.header,
    layer0: placeholder,
    layer1: undefined,
    quantizedPlanes: decoded.quantizedPlanes,
  });
}

function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new DOMException('Resource operation was aborted.', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new DOMException('Resource operation was aborted.', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

/**
 * Resource-Worker owner for fetching and decoding `MZWX v1` global & regional weather packages.
 */
export class WeatherExchangeLoader {
  private readonly _maxCachedKeyframes: number;
  private readonly _fetchBytes: WeatherExchangeByteFetcher;
  private readonly _keyframeCache = new Map<string, DecodedWeatherExchangePackage>();
  private readonly _inFlightKeyframes = new Map<string, Promise<DecodedWeatherExchangePackage>>();
  private _cacheEpoch = 0;

  constructor(options: WeatherExchangeLoaderOptions = {}) {
    const limit = options.maxCachedKeyframes ?? DEFAULT_WEATHER_KEYFRAME_CACHE_LIMIT;
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError('maxCachedKeyframes must be a positive safe integer.');
    }
    this._maxCachedKeyframes = limit;
    this._fetchBytes = options.fetchBytes ?? defaultFetchBytes;
  }

  /** Number of retained I-frame delta bases currently resident in Resource Worker memory. */
  get cachedKeyframeCount(): number {
    return this._keyframeCache.size;
  }

  /** Inspect whether an I-frame URL is currently cached (for diagnostics & tests). */
  hasCachedKeyframe(url: string): boolean {
    return this._keyframeCache.has(url);
  }

  /** Drop all cached I-frames and bump epoch so older in-flight base decodes cannot repopulate stale state. */
  clear(): void {
    this._cacheEpoch += 1;
    this._keyframeCache.clear();
    this._inFlightKeyframes.clear();
  }

  /** Execute one validated Resource-Worker `weatherExchange` command. */
  async execute(
    request: WeatherExchangeDecodeRequest,
    signal: AbortSignal
  ): Promise<WeatherExchangeEndpoint> {
    signal.throwIfAborted();
    if (request.action === 'clearCache') {
      this.clear();
      return Object.freeze({
        kind: 'cleared',
        windAbsMaxMps: DEFAULT_MZWX_WIND_ABS_MAX_MPS,
        quantizationStepMps: 0,
        effectiveCalmThresholdMps: 0,
        decodeDurationMs: 0,
      });
    }

    const url = request.url;
    if (url === undefined || url.length === 0) {
      throw new TypeError('weatherExchange decode requires a non-empty url.');
    }

    const startMs = performance.now();
    const rawBytes = await this._fetchBytes(url, signal);
    signal.throwIfAborted();

    const header = parseWeatherExchangeHeader(rawBytes);
    let deltaBase: DecodedWeatherExchangePackage | undefined;
    if (header.isDelta) {
      if (request.deltaBaseUrl === undefined || request.deltaBaseUrl.length === 0) {
        throw new TypeError(`MZWX delta frame "${url}" requires deltaBaseUrl.`);
      }
      deltaBase = await this._resolveDeltaBase(request.deltaBaseUrl, signal);
      signal.throwIfAborted();
    }

    const decoded = await decodeWeatherExchangePackage(rawBytes, deltaBase);
    signal.throwIfAborted();

    if (!decoded.header.isDelta) {
      this._putKeyframe(url, retainKeyframeForDeltaCache(decoded));
    }

    const windAbsMaxMps = request.windAbsMaxMps ?? DEFAULT_MZWX_WIND_ABS_MAX_MPS;
    const quantMetrics = decoded.header.hasLayer1
      ? computeMzwxWindQuantizationMetrics(
          decoded.header.quantBits[6] ?? 0,
          decoded.header.quantBits[7] ?? 0,
          windAbsMaxMps
        )
      : { quantizationStepMps: 0, effectiveCalmThresholdMps: 0 };

    const decodeDurationMs = Math.max(0, performance.now() - startMs);
    return Object.freeze({
      kind: 'decoded',
      url,
      datasetId: request.datasetId,
      regionId: request.regionId,
      frameIndex: request.frameIndex,
      validTimeMs: request.validTimeMs,
      boundsDeg: request.boundsDeg,
      featherDeg: request.featherDeg,
      header: decoded.header,
      layer0: decoded.layer0,
      layer1: decoded.layer1,
      windAbsMaxMps,
      quantizationStepMps: quantMetrics.quantizationStepMps,
      effectiveCalmThresholdMps: quantMetrics.effectiveCalmThresholdMps,
      decodeDurationMs,
    });
  }

  private async _resolveDeltaBase(
    baseUrl: string,
    signal: AbortSignal
  ): Promise<DecodedWeatherExchangePackage> {
    const cached = this._getKeyframe(baseUrl);
    if (cached !== undefined) {
      return cached;
    }

    let inFlight = this._inFlightKeyframes.get(baseUrl);
    if (inFlight === undefined) {
      const epoch = this._cacheEpoch;
      const controller = new AbortController();
      inFlight = (async (): Promise<DecodedWeatherExchangePackage> => {
        const raw = await this._fetchBytes(baseUrl, controller.signal);
        const decoded = await decodeWeatherExchangePackage(raw);
        if (decoded.header.isDelta) {
          throw new TypeError(`MZWX deltaBaseUrl "${baseUrl}" is itself a delta frame; expected a keyframe.`);
        }
        const retained = retainKeyframeForDeltaCache(decoded);
        if (this._cacheEpoch === epoch) {
          this._putKeyframe(baseUrl, retained);
        }
        return retained;
      })().finally(() => {
        if (this._inFlightKeyframes.get(baseUrl) === inFlight) {
          this._inFlightKeyframes.delete(baseUrl);
        }
      });
      this._inFlightKeyframes.set(baseUrl, inFlight);
    }

    return await awaitWithAbort(inFlight, signal);
  }

  private _getKeyframe(url: string): DecodedWeatherExchangePackage | undefined {
    const entry = this._keyframeCache.get(url);
    if (entry === undefined) {
      return undefined;
    }
    // Refresh LRU recency.
    this._keyframeCache.delete(url);
    this._keyframeCache.set(url, entry);
    return entry;
  }

  private _putKeyframe(url: string, entry: DecodedWeatherExchangePackage): void {
    if (this._keyframeCache.has(url)) {
      this._keyframeCache.delete(url);
    }
    this._keyframeCache.set(url, entry);
    while (this._keyframeCache.size > this._maxCachedKeyframes) {
      const oldestKey = this._keyframeCache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this._keyframeCache.delete(oldestKey);
    }
  }
}
