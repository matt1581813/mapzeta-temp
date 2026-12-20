/**
 * Zero-edit external bridge coordinating `MZWX v1` weather decoding in Resource Worker
 * between `UnifiedCloudRenderer` (read-only public APIs) and `SceneWindHub`.
 *
 * Hard architecture invariants:
 * - ZERO edits to `src/render/features/volume/unifiedClouds/**`.
 * - Single Resource-Worker decode per weather frame feeds BOTH clouds and wind (no duplicate download/decode).
 * - Strict cloud update order: ALWAYS call `registerGlobalCloudMap()` BEFORE `setGlobalWeatherRegion()`
 *   because `GlobalWeatherSystem.registerGlobalCloudMap` clears any resident region overlay.
 * - Honest generation tracking: separates `cloudActiveGeneration` (cloud internal immediate `writeTexture`)
 *   from `windActiveGeneration` (`SceneWindHub` FrameTransaction-settled state) without faking cross-submit atomicity.
 */

import {
  DEFAULT_REGION_ENTER_ALTITUDE_METRES,
  parseGlobalWeatherStateManifest,
  selectActiveWeatherRegion,
  type GlobalWeatherFrameEntry,
  type GlobalWeatherRegionEntry,
  type GlobalWeatherStateManifest,
} from '../../../shared/volume/GlobalWeatherStateManifest.js';
import type { WeatherStateRaster } from '../../../shared/volume/WeatherExchangeFormat.js';
import type {
  NormalizedCycloneSource,
  WindCloudBridgeSyncState,
} from '../../../shared/wind/WindFieldProtocol.js';
import {
  DEFAULT_MZWX_WIND_ABS_MAX_MPS,
  type WeatherExchangeDecodeRequest,
  type WeatherExchangeEndpoint,
} from '../../../shared/wind/WeatherExchangeProtocol.js';
import type { ResourceOperation } from '../../resources/ResourceClient.js';
import type { SceneWindHub } from './SceneWindHub.js';

export interface BridgeableCloudConfiguration {
  readonly enabled: boolean;
  readonly unified?: {
    readonly enabled?: boolean;
    readonly globalCloudEnabled?: boolean;
  };
  readonly globalMap: {
    readonly enabled: boolean;
    readonly url?: string | undefined;
    readonly manifestUrl?: string | undefined;
    readonly frameIndex: number;
  };
}

export interface UnifiedCloudRegionOverlay {
  readonly boundsDeg: readonly [number, number, number, number];
  readonly featherDeg: number;
  readonly layer0: WeatherStateRaster;
  readonly layer1?: WeatherStateRaster | undefined;
  readonly maxAltitudeMetres?: number | undefined;
  readonly preserveFade?: boolean | undefined;
}

export interface GlobalSynopticCycloneConfig {
  readonly enabled: boolean;
  readonly longitudeDeg: number;
  readonly latitudeDeg: number;
  readonly eyeRadiusKm: number;
  readonly eyewallWidthKm: number;
  readonly outerRadiusKm: number;
  readonly intensity: number;
  readonly outflowScale: number;
  readonly hemisphere: 'north' | 'south';
}

/** Narrow read-only public surface satisfied natively by `UnifiedCloudRenderer` and unit-test mocks. */
export interface UnifiedCloudBridgeTarget {
  registerGlobalCloudMap(layer0: WeatherStateRaster, layer1?: WeatherStateRaster): void;
  setGlobalWeatherRegion(region: UnifiedCloudRegionOverlay | undefined): void;
  setGlobalSynopticCyclone?(config: GlobalSynopticCycloneConfig | undefined): void;
}

/** Narrow Resource-Worker client surface satisfied natively by `ResourceClient` and unit-test mocks. */
export interface UnifiedCloudBridgeResourceClient {
  fetch(options: unknown, priority?: number): ResourceOperation<unknown>;
  decodeWeatherExchange(
    options: WeatherExchangeDecodeRequest,
    signal?: AbortSignal,
    priority?: number
  ): ResourceOperation<WeatherExchangeEndpoint>;
}

/** Optional camera geographic hint used for manifest regional weather selection. */
export interface BridgeCameraGeography {
  readonly longitudeDeg: number;
  readonly latitudeDeg: number;
  readonly altitudeMetres: number;
}

function isMzwxPath(url: string): boolean {
  const pathPart = url.split(/[?#]/, 1)[0] ?? url;
  return pathPart.toLowerCase().endsWith('.mzwx');
}

/**
 * Determine whether a `CloudConfiguration` requests an MZWX-backed global weather source
 * eligible for zero-edit external bridging via Resource Worker.
 */
export function isBridgeableMzwxCloudConfiguration(config: BridgeableCloudConfiguration): boolean {
  if (!config.enabled || config.unified === undefined || !config.globalMap.enabled) {
    return false;
  }
  if (config.globalMap.manifestUrl !== undefined && config.globalMap.manifestUrl.length > 0) {
    return true;
  }
  return config.globalMap.url !== undefined && isMzwxPath(config.globalMap.url);
}

/**
 * Build the internal weather-bridge configuration so a consumer skips duplicate Scene-Worker MZWX
 * fetching/decoding while preserving `unified.globalCloudEnabled` for GPU shading.
 *
 * When `bridgeActive` is false or the source is not MZWX-backed, returns the exact input object unchanged.
 */
export function buildBypassCloudConfiguration<T extends BridgeableCloudConfiguration>(
  config: T,
  bridgeActive: boolean
): T {
  if (!bridgeActive || !isBridgeableMzwxCloudConfiguration(config)) {
    return config;
  }
  return Object.freeze({
    ...config,
    globalMap: Object.freeze({
      ...config.globalMap,
      enabled: false,
    }),
  });
}

function toCloudSynopticCyclone(cyclone: NormalizedCycloneSource): GlobalSynopticCycloneConfig {
  const intensity = Math.min(1.0, Math.max(0.15, cyclone.maximumWindMps / 85.0));
  return Object.freeze({
    enabled: cyclone.enabled,
    longitudeDeg: cyclone.longitudeDeg,
    latitudeDeg: cyclone.latitudeDeg,
    eyeRadiusKm: Math.max(12, (cyclone.radiusOfMaximumWindM * 0.65) / 1000),
    eyewallWidthKm: Math.max(18, (cyclone.radiusOfMaximumWindM * 0.9) / 1000),
    outerRadiusKm: Math.max(120, cyclone.outerRadiusM / 1000),
    intensity,
    outflowScale: cyclone.upperOutflowScale,
    hemisphere: cyclone.spinSign > 0 ? 'north' : 'south',
  });
}

function resolveDeltaBaseGlobalUrl(
  manifest: GlobalWeatherStateManifest,
  frame: GlobalWeatherFrameEntry
): string | undefined {
  if (frame.deltaBase === undefined) {
    return undefined;
  }
  const baseFrame = manifest.frames[frame.deltaBase];
  return baseFrame?.packageUrl ?? baseFrame?.layer0;
}

function resolveDeltaBaseRegionUrl(
  manifest: GlobalWeatherStateManifest,
  region: GlobalWeatherRegionEntry
): string | undefined {
  if (region.deltaBase === undefined) {
    return undefined;
  }
  const baseFrame = manifest.frames[region.deltaBase];
  const baseRegion = baseFrame?.regions.find((entry) => entry.id === region.id);
  return baseRegion?.packageUrl ?? baseRegion?.layer0;
}

/**
 * Coordinates Resource-Worker `MZWX v1` weather decoding across `UnifiedCloudRenderer` and `SceneWindHub`.
 */
export class UnifiedCloudWeatherBridge {
  private readonly _resources: UnifiedCloudBridgeResourceClient;
  private readonly _windHub: SceneWindHub;
  private _destroyed = false;
  private _epoch = 0;

  private _target: UnifiedCloudBridgeTarget | undefined;
  private _activeSourceKey: string | undefined;
  private _activeRegionId: string | undefined;
  private _cachedManifestUrl: string | undefined;
  private _cachedManifest: GlobalWeatherStateManifest | undefined;

  private _inFlightController: AbortController | undefined;
  private readonly _inFlightOps = new Set<ResourceOperation<unknown>>();

  private _cloudActiveGeneration = 0;
  private _windActiveGeneration = 0;
  private _bridgeEnabled = false;
  private _lastError: string | undefined;

  constructor(resources: UnifiedCloudBridgeResourceClient, windHub: SceneWindHub) {
    this._resources = resources;
    this._windHub = windHub;
  }

  /** Current honest bridge synchronization state. */
  get syncState(): WindCloudBridgeSyncState {
    return Object.freeze({
      enabled: this._bridgeEnabled,
      cloudActiveGeneration: this._cloudActiveGeneration,
      windActiveGeneration: this._windActiveGeneration,
      synchronized:
        !this._bridgeEnabled ||
        (this._cloudActiveGeneration > 0 && this._windActiveGeneration > 0 && this._lastError === undefined),
      lastError: this._lastError,
    });
  }

  /**
   * Synchronize the external bridge with the currently adopted `UnifiedCloudRenderer` and user `CloudConfiguration`.
   * No-op on stable frames when source URL / frame index / target identity are unchanged.
   */
  sync(
    target: UnifiedCloudBridgeTarget | undefined,
    configuration: BridgeableCloudConfiguration,
    cameraGeo?: BridgeCameraGeography
  ): Promise<void> {
    if (this._destroyed) {
      return Promise.resolve();
    }
    const bridgeActive =
      this._windHub.configuration.bridgeCloudWeather &&
      target !== undefined &&
      isBridgeableMzwxCloudConfiguration(configuration);

    if (!bridgeActive) {
      this._cancelInFlight();
      this._target = undefined;
      this._activeSourceKey = undefined;
      this._activeRegionId = undefined;
      if (this._bridgeEnabled) {
        this._bridgeEnabled = false;
        this._lastError = undefined;
        this._publishSyncState();
      }
      return Promise.resolve();
    }

    this._bridgeEnabled = true;
    this._target = target;
    this.syncPrimaryCyclone(target);

    const manifestUrl = configuration.globalMap.manifestUrl;
    const directUrl = configuration.globalMap.url;
    const frameIndex = configuration.globalMap.frameIndex;
    const sourceKey =
      manifestUrl !== undefined ? `manifest:${manifestUrl}#${frameIndex}` : `direct:${directUrl ?? ''}`;

    if (sourceKey === this._activeSourceKey && this._lastError === undefined) {
      if (manifestUrl !== undefined && this._cachedManifest !== undefined && cameraGeo !== undefined) {
        return this._maybeUpdateManifestRegion(target, this._cachedManifest, frameIndex, cameraGeo);
      }
      return Promise.resolve();
    }

    this._cancelInFlight();
    const epoch = ++this._epoch;
    const controller = new AbortController();
    this._inFlightController = controller;
    this._activeSourceKey = sourceKey;
    this._lastError = undefined;
    this._publishSyncState();

    const task =
      manifestUrl !== undefined
        ? this._loadFromManifest(epoch, target, manifestUrl, frameIndex, cameraGeo, controller.signal)
        : this._loadDirectMzwx(epoch, target, directUrl!, controller.signal);

    return task.catch((error: unknown) => {
      if (controller.signal.aborted || this._destroyed || epoch !== this._epoch) {
        return;
      }
      this._activeSourceKey = undefined;
      this._lastError = error instanceof Error ? error.message : String(error);
      this._publishSyncState();
    });
  }

  /**
   * Forward the primary enabled `SceneWindHub` synoptic cyclone (if any) to `UnifiedCloudRenderer`.
   */
  syncPrimaryCyclone(target: UnifiedCloudBridgeTarget | undefined = this._target): void {
    if (
      this._destroyed ||
      !this._windHub.configuration.bridgeCloudWeather ||
      target?.setGlobalSynopticCyclone === undefined
    ) {
      return;
    }
    const activeCyclone = this._windHub.configuration.cyclones.find((c) => c.enabled);
    target.setGlobalSynopticCyclone(
      activeCyclone === undefined ? undefined : toCloudSynopticCyclone(activeCyclone)
    );
  }

  /** Cancel any in-flight Resource-Worker fetch/decode jobs without destroying the bridge. */
  cancelPending(): void {
    this._epoch += 1;
    this._cancelInFlight();
  }

  /** Permanently dispose the bridge and abort all active requests. */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._epoch += 1;
    this._cancelInFlight();
    this._target = undefined;
    this._cachedManifest = undefined;
    this._cachedManifestUrl = undefined;
  }

  private async _loadDirectMzwx(
    epoch: number,
    target: UnifiedCloudBridgeTarget,
    url: string,
    signal: AbortSignal
  ): Promise<void> {
    const op = this._resources.decodeWeatherExchange(
      {
        action: 'decode',
        url,
        datasetId: 'global-mzwx',
        windAbsMaxMps: DEFAULT_MZWX_WIND_ABS_MAX_MPS,
      },
      signal
    );
    this._trackOp(op);
    const endpoint = await op.promise;
    if (
      this._isStale(epoch, target, signal) ||
      endpoint.kind !== 'decoded' ||
      endpoint.layer0 === undefined
    ) {
      return;
    }
    // Strict order invariant: registerGlobalCloudMap BEFORE setGlobalWeatherRegion.
    target.registerGlobalCloudMap(endpoint.layer0, endpoint.layer1);
    target.setGlobalWeatherRegion(undefined);
    this._activeRegionId = undefined;
    this._cloudActiveGeneration += 1;

    this._windHub.clearWeatherEndpoints('region');
    this._windActiveGeneration = this._windHub.ingestWeatherEndpoint(endpoint);
    this._lastError = undefined;
    this._publishSyncState();
  }

  private async _loadFromManifest(
    epoch: number,
    target: UnifiedCloudBridgeTarget,
    manifestUrl: string,
    frameIndex: number,
    cameraGeo: BridgeCameraGeography | undefined,
    signal: AbortSignal
  ): Promise<void> {
    let manifest = this._cachedManifestUrl === manifestUrl ? this._cachedManifest : undefined;
    if (manifest === undefined) {
      const fetchOp = this._resources.fetch({ url: manifestUrl, responseType: 'json', signal });
      this._trackOp(fetchOp);
      const rawJson = await fetchOp.promise;
      if (this._isStale(epoch, target, signal)) {
        return;
      }
      manifest = parseGlobalWeatherStateManifest(rawJson, manifestUrl);
      this._cachedManifestUrl = manifestUrl;
      this._cachedManifest = manifest;
    }

    const clampedIndex = Math.max(0, Math.min(manifest.frames.length - 1, Math.floor(frameIndex)));
    const frame = manifest.frames[clampedIndex];
    if (frame === undefined) {
      throw new TypeError(`Weather manifest "${manifestUrl}" contains no frames.`);
    }
    const globalUrl = frame.packageUrl ?? frame.layer0;
    if (globalUrl === undefined || !isMzwxPath(globalUrl)) {
      throw new TypeError(
        `UnifiedCloudWeatherBridge requires an .mzwx global package for manifest frame ${clampedIndex}.`
      );
    }
    const windAbsMaxMps = manifest.layer1Scale?.windAbsMaxMps ?? DEFAULT_MZWX_WIND_ABS_MAX_MPS;
    const validTimeMs = Date.parse(frame.timeIso);
    const globalDeltaBaseUrl = resolveDeltaBaseGlobalUrl(manifest, frame);

    const selectedRegion = this._pickRegionForFrame(frame, cameraGeo);
    const regionUrl =
      selectedRegion !== undefined ? (selectedRegion.packageUrl ?? selectedRegion.layer0) : undefined;
    const canDecodeRegion = selectedRegion !== undefined && regionUrl !== undefined && isMzwxPath(regionUrl);

    const globalOp = this._resources.decodeWeatherExchange(
      {
        action: 'decode',
        url: globalUrl,
        deltaBaseUrl: globalDeltaBaseUrl,
        datasetId: manifest.sourceLabel,
        windAbsMaxMps,
        frameIndex: clampedIndex,
        validTimeMs: Number.isFinite(validTimeMs) ? validTimeMs : undefined,
      },
      signal
    );
    this._trackOp(globalOp);

    let regionOp: ResourceOperation<WeatherExchangeEndpoint> | undefined;
    if (canDecodeRegion && selectedRegion !== undefined && regionUrl !== undefined) {
      regionOp = this._resources.decodeWeatherExchange(
        {
          action: 'decode',
          url: regionUrl,
          deltaBaseUrl: resolveDeltaBaseRegionUrl(manifest, selectedRegion),
          datasetId: manifest.sourceLabel,
          regionId: selectedRegion.id,
          boundsDeg: selectedRegion.boundsDeg,
          featherDeg: selectedRegion.featherDeg,
          windAbsMaxMps,
          frameIndex: clampedIndex,
          validTimeMs: Number.isFinite(validTimeMs) ? validTimeMs : undefined,
        },
        signal
      );
      this._trackOp(regionOp);
    }

    const [globalEndpoint, regionEndpoint] = await Promise.all([
      globalOp.promise,
      regionOp === undefined ? Promise.resolve(undefined) : regionOp.promise,
    ]);
    if (
      this._isStale(epoch, target, signal) ||
      globalEndpoint.kind !== 'decoded' ||
      globalEndpoint.layer0 === undefined
    ) {
      return;
    }

    // Strict order invariant: registerGlobalCloudMap ALWAYS precedes setGlobalWeatherRegion.
    target.registerGlobalCloudMap(globalEndpoint.layer0, globalEndpoint.layer1);

    if (
      selectedRegion !== undefined &&
      regionEndpoint !== undefined &&
      regionEndpoint.kind === 'decoded' &&
      regionEndpoint.layer0 !== undefined
    ) {
      const sameRegion = this._activeRegionId === selectedRegion.id;
      target.setGlobalWeatherRegion({
        boundsDeg: selectedRegion.boundsDeg,
        featherDeg: selectedRegion.featherDeg,
        layer0: regionEndpoint.layer0,
        layer1: regionEndpoint.layer1,
        maxAltitudeMetres: DEFAULT_REGION_ENTER_ALTITUDE_METRES,
        preserveFade: sameRegion,
      });
      this._activeRegionId = selectedRegion.id;
    } else {
      target.setGlobalWeatherRegion(undefined);
      this._activeRegionId = undefined;
    }
    this._cloudActiveGeneration += 1;

    let windGen = this._windHub.ingestWeatherEndpoint(globalEndpoint);
    if (regionEndpoint !== undefined && regionEndpoint.kind === 'decoded') {
      windGen = this._windHub.ingestWeatherEndpoint(regionEndpoint);
    } else {
      this._windHub.clearWeatherEndpoints('region');
    }
    this._windActiveGeneration = windGen;
    this._lastError = undefined;
    this._publishSyncState();
  }

  private async _maybeUpdateManifestRegion(
    target: UnifiedCloudBridgeTarget,
    manifest: GlobalWeatherStateManifest,
    frameIndex: number,
    cameraGeo: BridgeCameraGeography
  ): Promise<void> {
    const clampedIndex = Math.max(0, Math.min(manifest.frames.length - 1, Math.floor(frameIndex)));
    const frame = manifest.frames[clampedIndex];
    if (frame === undefined) {
      return;
    }
    const nextRegion = this._pickRegionForFrame(frame, cameraGeo);
    const nextId = nextRegion?.id;
    if (nextId === this._activeRegionId) {
      return;
    }
    if (nextRegion === undefined) {
      target.setGlobalWeatherRegion(undefined);
      this._windHub.clearWeatherEndpoints('region');
      this._activeRegionId = undefined;
      this._cloudActiveGeneration += 1;
      this._publishSyncState();
      return;
    }
    const regionUrl = nextRegion.packageUrl ?? nextRegion.layer0;
    if (regionUrl === undefined || !isMzwxPath(regionUrl)) {
      return;
    }
    const epoch = this._epoch;
    const controller = new AbortController();
    this._inFlightController?.abort();
    this._inFlightController = controller;
    const windAbsMaxMps = manifest.layer1Scale?.windAbsMaxMps ?? DEFAULT_MZWX_WIND_ABS_MAX_MPS;
    const regionOp = this._resources.decodeWeatherExchange(
      {
        action: 'decode',
        url: regionUrl,
        deltaBaseUrl: resolveDeltaBaseRegionUrl(manifest, nextRegion),
        datasetId: manifest.sourceLabel,
        regionId: nextRegion.id,
        boundsDeg: nextRegion.boundsDeg,
        featherDeg: nextRegion.featherDeg,
        windAbsMaxMps,
        frameIndex: clampedIndex,
      },
      controller.signal
    );
    this._trackOp(regionOp);
    const endpoint = await regionOp.promise;
    if (
      this._isStale(epoch, target, controller.signal) ||
      endpoint.kind !== 'decoded' ||
      endpoint.layer0 === undefined
    ) {
      return;
    }
    target.setGlobalWeatherRegion({
      boundsDeg: nextRegion.boundsDeg,
      featherDeg: nextRegion.featherDeg,
      layer0: endpoint.layer0,
      layer1: endpoint.layer1,
      maxAltitudeMetres: DEFAULT_REGION_ENTER_ALTITUDE_METRES,
      preserveFade: false,
    });
    this._activeRegionId = nextRegion.id;
    this._cloudActiveGeneration += 1;
    this._windActiveGeneration = this._windHub.ingestWeatherEndpoint(endpoint);
    this._publishSyncState();
  }

  private _pickRegionForFrame(
    frame: GlobalWeatherFrameEntry,
    cameraGeo: BridgeCameraGeography | undefined
  ): GlobalWeatherRegionEntry | undefined {
    if (frame.regions.length === 0) {
      return undefined;
    }
    if (cameraGeo !== undefined) {
      return selectActiveWeatherRegion(
        frame.regions,
        cameraGeo.longitudeDeg,
        cameraGeo.latitudeDeg,
        cameraGeo.altitudeMetres,
        this._activeRegionId
      );
    }
    // Fall back to Hub anchor geography at surface altitude when camera geography isn't supplied.
    const basis = this._windHub.basis;
    const lonDeg = (basis.longitudeRad * 180) / Math.PI;
    const latDeg = (basis.latitudeRad * 180) / Math.PI;
    return selectActiveWeatherRegion(frame.regions, lonDeg, latDeg, 1000, this._activeRegionId);
  }

  private _isStale(epoch: number, target: UnifiedCloudBridgeTarget, signal: AbortSignal): boolean {
    return this._destroyed || signal.aborted || epoch !== this._epoch || this._target !== target;
  }

  private _trackOp<T>(op: ResourceOperation<T>): void {
    this._inFlightOps.add(op);
    void op.promise.finally(() => {
      this._inFlightOps.delete(op);
    });
  }

  private _cancelInFlight(): void {
    this._inFlightController?.abort();
    this._inFlightController = undefined;
    for (const op of this._inFlightOps) {
      op.cancel();
    }
    this._inFlightOps.clear();
  }

  private _publishSyncState(): void {
    this._windHub.setCloudBridgeState(this.syncState);
  }
}
