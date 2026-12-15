import type { Cartesian3 } from '@cesium/core';
import type { CloudConfiguration } from '../../../../shared/volume/Clouds.js';
import {
  DEFAULT_REGION_ENTER_ALTITUDE_METRES,
  parseGlobalWeatherStateManifest,
  selectActiveWeatherRegion,
  type GlobalWeatherFrameEntry,
  type GlobalWeatherRegionEntry,
  type GlobalWeatherStateManifest,
} from '../../../../shared/volume/GlobalWeatherStateManifest.js';
import {
  decodeWeatherExchangePackage,
  type DecodedWeatherExchangePackage,
} from '../../../../shared/volume/WeatherExchangeFormat.js';
import {
  highCloudSpecies,
  midCloudSpecies,
  type CloudShellAtlasId,
  type UnifiedCloudSettings,
} from '../../../../shared/volume/UnifiedClouds.js';
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import type { ResourceClient, ResourceOperation } from '../../../resources/ResourceClient.js';
import type { NaturalLightSnapshot } from '../../environment/lighting/NaturalLightingState.js';
import { SCENE_COLOR_SCALE } from '../../../../shared/color/SceneColorEncoding.js';
import {
  UnifiedCloudRenderer,
  type UnifiedCloudAssetBundle,
  type UnifiedCloudFrameCamera,
  type UnifiedCloudFrameLight,
  type UnifiedCloudHighPackAsset,
  type UnifiedCloudWeatherSource,
} from './UnifiedCloudRenderer.js';

const SHAPE_BYTES = 128 * 128 * 128;
const DETAIL_BYTES = 32 * 32 * 32;
const CURL_BYTES = 64 * 64 * 64 * 4;
const STBN_BYTES = 128 * 128 * 64;

const HIGH_PACK_MANIFEST_ALIASES: readonly (readonly [CloudShellAtlasId, string, string, number])[] = [
  ['synoptic', 'synoptic', 'ue59_synoptic_2048.png', 0.968],
  ['altocumulusRadiatus', 'ue59Sea', 'ue59_sea_2048.png', 0.955],
  ['altocumulusFrontal', 'ue59Bank', 'ue59_bank_2048.png', 0.992],
  ['altocumulusUndulatus', 'ue59Wave', 'ue59_wave_2048.png', 0.992],
  ['cirrostratusFibratus', 'ue59Veil', 'ue59_veil_2048.png', 0.996],
  ['cirrusVertebratus', 'ue59Cirrus', 'ue59_cirrus_2048.png', 0.996],
];

interface ParsedHighPackEntry {
  readonly url: string;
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
  readonly albedoMid: number;
}

function readFinitePackNumber(record: Record<string, unknown>, key: string, packId: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`High cloud manifest pack "${packId}" requires a finite numeric "${key}".`);
  }
  return value;
}

function resolveSafeAssetUrl(raw: string, baseUrl: string, label: string): string {
  let resolved: URL;
  try {
    resolved = new URL(raw, new URL(baseUrl, 'https://cloud-assets.invalid/'));
  } catch {
    throw new TypeError(`High cloud manifest ${label} is not a valid URL.`);
  }
  if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
    throw new TypeError(`High cloud manifest ${label} uses an unsupported protocol.`);
  }
  return resolved.origin === 'https://cloud-assets.invalid'
    ? `${resolved.pathname}${resolved.search}${resolved.hash}`
    : resolved.href;
}

function parseHighCloudPackManifest(
  raw: unknown,
  manifestUrl: string
): Partial<Record<CloudShellAtlasId, ParsedHighPackEntry>> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new TypeError('High cloud pack manifest must be a JSON object.');
  }
  const packsRaw = (raw as Record<string, unknown>).packs;
  if (typeof packsRaw !== 'object' || packsRaw === null || Array.isArray(packsRaw)) {
    throw new TypeError('High cloud pack manifest requires a "packs" object.');
  }
  const packsObj = packsRaw as Record<string, unknown>;
  const result: Partial<Record<CloudShellAtlasId, ParsedHighPackEntry>> = {};
  for (const [id, legacyKey, defaultFile, albedoMid] of HIGH_PACK_MANIFEST_ALIASES) {
    const candidate = packsObj[id] ?? packsObj[legacyKey];
    if (candidate === undefined) {
      continue;
    }
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
      throw new TypeError(`High cloud manifest pack "${id}" must be an object.`);
    }
    const rec = candidate as Record<string, unknown>;
    const fileField = rec.url ?? rec.out ?? defaultFile;
    if (typeof fileField !== 'string' || fileField.trim().length === 0) {
      throw new TypeError(`High cloud manifest pack "${id}" requires a nonempty image path.`);
    }
    result[id] = {
      url: resolveSafeAssetUrl(fileField, manifestUrl, `pack "${id}"`),
      midTauMax: readFinitePackNumber(rec, 'midTauMax', id),
      highTauMax: readFinitePackNumber(rec, 'highTauMax', id),
      uvOffsetX: readFinitePackNumber(rec, 'uvOffsetX', id),
      uvOffsetY: readFinitePackNumber(rec, 'uvOffsetY', id),
      midSigmaM: readFinitePackNumber(rec, 'midSigmaM', id),
      highSigmaM: readFinitePackNumber(rec, 'highSigmaM', id),
      midGain: readFinitePackNumber(rec, 'midGain', id),
      highGain: readFinitePackNumber(rec, 'highGain', id),
      phaseG: readFinitePackNumber(rec, 'phaseG', id),
      phaseG2: readFinitePackNumber(rec, 'phaseG2', id),
      phaseBlend: readFinitePackNumber(rec, 'phaseBlend', id),
      msContrib: readFinitePackNumber(rec, 'msContrib', id),
      msOcc: readFinitePackNumber(rec, 'msOcc', id),
      msEcc: readFinitePackNumber(rec, 'msEcc', id),
      shadowWeight: readFinitePackNumber(rec, 'shadowWeight', id),
      albedoMid,
    };
  }
  return result;
}

function collectRequiredHighAtlasIds(settings: UnifiedCloudSettings): CloudShellAtlasId[] {
  const ids: CloudShellAtlasId[] = [];
  if (settings.midCloudEnabled) {
    ids.push(midCloudSpecies[settings.midCloudType].atlasId);
  }
  if (settings.highCloudEnabled) {
    const highId = highCloudSpecies[settings.highCloudType].atlasId;
    if (!ids.includes(highId)) {
      ids.push(highId);
    }
  }
  return ids;
}

function toHighCloudPackAsset(entry: ParsedHighPackEntry, bitmap: ImageBitmap): UnifiedCloudHighPackAsset {
  return {
    bitmap,
    midTauMax: entry.midTauMax,
    highTauMax: entry.highTauMax,
    uvOffsetX: entry.uvOffsetX,
    uvOffsetY: entry.uvOffsetY,
    midSigmaM: entry.midSigmaM,
    highSigmaM: entry.highSigmaM,
    midGain: entry.midGain,
    highGain: entry.highGain,
    phaseG: entry.phaseG,
    phaseG2: entry.phaseG2,
    phaseBlend: entry.phaseBlend,
    msContrib: entry.msContrib,
    msOcc: entry.msOcc,
    msEcc: entry.msEcc,
    shadowWeight: entry.shadowWeight,
    albedoMid: entry.albedoMid,
  };
}

class HighCloudPackResidencyController {
  private readonly _controller = new AbortController();
  private readonly _inflight = new Set<CloudShellAtlasId>();
  private readonly _ops = new Set<ResourceOperation<ImageBitmap>>();
  private _disposed = false;

  constructor(
    private readonly _resources: ResourceClient,
    private readonly _renderer: UnifiedCloudRenderer,
    private readonly _entries: Partial<Record<CloudShellAtlasId, ParsedHighPackEntry>>
  ) {}

  ensureForSettings(settings: UnifiedCloudSettings): void {
    if (this._disposed || !settings.enabled) {
      return;
    }
    for (const id of collectRequiredHighAtlasIds(settings)) {
      if (this._renderer.hasHighCloudPack(id) || this._inflight.has(id)) {
        continue;
      }
      const entry = this._entries[id];
      if (entry === undefined) {
        continue;
      }
      this._inflight.add(id);
      const op = this._resources.image({
        url: entry.url,
        flipY: false,
        premultiplyAlpha: false,
        skipColorSpaceConversion: true,
        signal: this._controller.signal,
      });
      this._ops.add(op);
      void op.promise
        .then((bitmap) => {
          try {
            if (!this._disposed && !this._controller.signal.aborted) {
              this._renderer.registerHighCloudPack(id, toHighCloudPackAsset(entry, bitmap));
            }
          } finally {
            bitmap.close();
          }
        })
        .catch(() => undefined)
        .finally(() => {
          this._inflight.delete(id);
          this._ops.delete(op);
        });
    }
  }

  dispose(): void {
    if (this._disposed) {
      return;
    }
    this._disposed = true;
    this._controller.abort();
    for (const op of this._ops) {
      op.cancel();
    }
    this._ops.clear();
    this._inflight.clear();
  }
}

interface MutableCameraWorkspace {
  readonly mappedPosition: [number, number, number];
  heightMetres: number;
  readonly unitUp: [number, number, number];
  readonly east: [number, number, number];
  readonly north: [number, number, number];
  readonly mapScale: [number, number, number];
  readonly projection: Float64Array;
  readonly inverseProjection: Float64Array;
  readonly viewRotation: Float64Array;
  readonly inverseViewRotation: Float64Array;
  radiansPerPixel: number;
  cameraCut: boolean;
}

interface MutableLightWorkspace {
  readonly sunDirectionMapped: [number, number, number];
  readonly sunColor: [number, number, number];
  sunLux: number;
  readonly moonDirectionMapped: [number, number, number];
  readonly moonColor: [number, number, number];
  moonLux: number;
  timeCut: boolean;
}

/** Scene-pass contract consumed by {@link HdrScenePasses} when `clouds.unified` is active. */
export interface UnifiedCloudScenePass {
  setPreparedColorScale(multiplier: number): void;
  setSettings(settings: UnifiedCloudSettings, globalLongitudeOffsetDeg: number): void;
  /** Hot-switch the active time step in a multi-frame weather manifest without rebuilding GPU pipelines. */
  setWeatherFrame?(frameIndex: number): void;
  invalidateHistory(): void;
  beginFrame(
    view: FrameView,
    width: number,
    height: number,
    light: NaturalLightSnapshot,
    timestampMs: number
  ): void;
  encode(
    encoder: GPUCommandEncoder,
    targetView: GPUTextureView,
    sourceColorView: GPUTextureView,
    sceneDepthView: GPUTextureView
  ): void;
  settleFrame(accepted: boolean): void;
}

/** Reference-counted Scene Worker generation owning one initialized {@link UnifiedCloudRenderer}. */
export interface UnifiedCloudGeneration {
  readonly materialKey: string;
  readonly renderer: UnifiedCloudRenderer;
  readonly pass: UnifiedCloudScenePass;
  readonly disposeStreams: () => void;
  references: number;
}

function createAbortError(): Error {
  const error = new Error('Unified cloud preparation was aborted.');
  error.name = 'AbortError';
  return error;
}

function mapUnitDirection(
  direction: readonly number[],
  scale: readonly [number, number, number],
  out: [number, number, number]
): boolean {
  const x = (direction[0] ?? 0) * scale[0];
  const y = (direction[1] ?? 0) * scale[1];
  const z = (direction[2] ?? 0) * scale[2];
  const length = Math.hypot(x, y, z);
  if (length <= 1e-8) {
    out[0] = 0;
    out[1] = 0;
    out[2] = 1;
    return false;
  }
  const inv = 1 / length;
  out[0] = x * inv;
  out[1] = y * inv;
  out[2] = z * inv;
  return true;
}

function resolveEffectiveSettings(
  settings: UnifiedCloudSettings,
  globalLongitudeOffsetDeg: number
): UnifiedCloudSettings {
  if (globalLongitudeOffsetDeg === 0 || settings.globalCloudLongitudeOffsetDeg !== 0) {
    return settings;
  }
  const clamped = Math.max(-180, Math.min(180, globalLongitudeOffsetDeg));
  return Object.freeze({ ...settings, globalCloudLongitudeOffsetDeg: clamped });
}

function isMzwxUrl(url: string): boolean {
  const pathPart = url.split(/[?#]/, 1)[0] ?? url;
  return pathPart.toLowerCase().endsWith('.mzwx');
}

interface LoadedWeatherSources {
  readonly layer0: UnifiedCloudWeatherSource;
  readonly layer1: UnifiedCloudWeatherSource | undefined;
  readonly bitmaps: readonly ImageBitmap[];
}

/**
 * Shared loader for `.mzwx` compact binary weather packages (with bounded keyframe cache for P-frame deltas)
 * and standard lossless `.webp` / `.png` weather images via {@link ResourceClient}.
 */
class WeatherSourceLoader {
  private readonly _keyframeCache = new Map<string, DecodedWeatherExchangePackage>();
  private readonly _maxCachedKeyframes = 4;

  constructor(private readonly _resources: ResourceClient) {}

  clear(): void {
    this._keyframeCache.clear();
  }

  private _cacheKeyframe(url: string, decoded: DecodedWeatherExchangePackage): void {
    if (decoded.header.isDelta) {
      return;
    }
    this._keyframeCache.delete(url);
    this._keyframeCache.set(url, decoded);
    while (this._keyframeCache.size > this._maxCachedKeyframes) {
      const oldest = this._keyframeCache.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this._keyframeCache.delete(oldest);
    }
  }

  async loadMzwx(
    url: string,
    deltaBaseUrl: string | undefined,
    signal: AbortSignal,
    ops: ResourceOperation<unknown>[]
  ): Promise<DecodedWeatherExchangePackage> {
    const fetchBuf = (targetUrl: string): Promise<ArrayBuffer> => {
      const op = this._resources.fetch({ url: targetUrl, responseType: 'arraybuffer', signal });
      ops.push(op);
      return op.promise.then((buf) => {
        if (!(buf instanceof ArrayBuffer)) {
          throw new TypeError(`MZWX weather package "${targetUrl}" must resolve to an ArrayBuffer.`);
        }
        return buf;
      });
    };

    if (deltaBaseUrl === undefined) {
      const cached = this._keyframeCache.get(url);
      if (cached !== undefined) {
        return cached;
      }
      const buf = await fetchBuf(url);
      const decoded = await decodeWeatherExchangePackage(buf);
      this._cacheKeyframe(url, decoded);
      return decoded;
    }

    const cachedBase = this._keyframeCache.get(deltaBaseUrl);
    const [deltaBuf, basePkg] = await Promise.all([
      fetchBuf(url),
      cachedBase !== undefined
        ? Promise.resolve(cachedBase)
        : fetchBuf(deltaBaseUrl).then(async (baseBuf) => {
            const decodedBase = await decodeWeatherExchangePackage(baseBuf);
            this._cacheKeyframe(deltaBaseUrl, decodedBase);
            return decodedBase;
          }),
    ]);
    return decodeWeatherExchangePackage(deltaBuf, basePkg);
  }

  async loadPair(
    spec: {
      readonly packageUrl?: string | undefined;
      readonly deltaBaseUrl?: string | undefined;
      readonly layer0Url?: string | undefined;
      readonly layer1Url?: string | undefined;
    },
    signal: AbortSignal,
    ops: ResourceOperation<unknown>[]
  ): Promise<LoadedWeatherSources> {
    const mzwxUrl =
      spec.packageUrl !== undefined
        ? spec.packageUrl
        : spec.layer0Url !== undefined && isMzwxUrl(spec.layer0Url)
          ? spec.layer0Url
          : undefined;
    if (mzwxUrl !== undefined) {
      const pkg = await this.loadMzwx(mzwxUrl, spec.deltaBaseUrl, signal, ops);
      return { layer0: pkg.layer0, layer1: pkg.layer1, bitmaps: [] };
    }
    if (spec.layer0Url === undefined) {
      throw new TypeError('Weather source requires either a .mzwx package URL or a layer0 image URL.');
    }
    const bitmaps: ImageBitmap[] = [];
    const loadImg = (url: string): Promise<ImageBitmap> => {
      const op = this._resources.image({
        url,
        flipY: false,
        premultiplyAlpha: false,
        skipColorSpaceConversion: true,
        signal,
      });
      ops.push(op);
      return op.promise.then((bmp) => {
        bitmaps.push(bmp);
        return bmp;
      });
    };
    try {
      const [layer0, layer1] = await Promise.all([
        loadImg(spec.layer0Url),
        spec.layer1Url !== undefined ? loadImg(spec.layer1Url) : Promise.resolve(undefined),
      ]);
      return { layer0, layer1, bitmaps };
    } catch (error) {
      for (const bmp of bitmaps) {
        bmp.close();
      }
      throw error;
    }
  }
}

class WeatherRegionResidencyController {
  private _frameIndex: number;
  private _regions: readonly GlobalWeatherRegionEntry[];
  private _desiredKey: string | undefined;
  private _mountedKey: string | undefined;
  private _activeRegionId: string | undefined;
  private _hasObserver = false;
  private _lastLonDeg = 0;
  private _lastLatDeg = 0;
  private _lastHeightMetres = 0;
  private _inFlightController: AbortController | undefined;
  private _inFlightOps: ResourceOperation<unknown>[] = [];
  private _disposed = false;

  constructor(
    private readonly _loader: WeatherSourceLoader,
    private readonly _renderer: UnifiedCloudRenderer,
    private readonly _manifest: GlobalWeatherStateManifest,
    initialFrameIndex: number,
    initialRegions: readonly GlobalWeatherRegionEntry[]
  ) {
    this._frameIndex = initialFrameIndex;
    this._regions = initialRegions;
  }

  /** Reset mounted tracking after the backing global array texture is replaced (e.g. preview -> full or frame switch). */
  invalidateMounted(): void {
    this._mountedKey = undefined;
    this._desiredKey = undefined;
    this._activeRegionId = undefined;
    this._cancelInFlight();
    if (this._hasObserver) {
      this.updateObserver(this._lastLonDeg, this._lastLatDeg, this._lastHeightMetres);
    }
  }

  /** Switch the candidate region list when the manifest hot-switches to another forecast time step. */
  setFrameRegions(frameIndex: number, regions: readonly GlobalWeatherRegionEntry[]): void {
    this._frameIndex = frameIndex;
    this._regions = regions;
    this.invalidateMounted();
  }

  /** Pure arithmetic check invoked once per frame in Scene Worker `beginFrame`; zero allocation when steady. */
  updateObserver(lonDeg: number, latDeg: number, heightMetres: number): void {
    this._hasObserver = true;
    this._lastLonDeg = lonDeg;
    this._lastLatDeg = latDeg;
    this._lastHeightMetres = heightMetres;
    if (this._disposed) {
      return;
    }
    if (this._regions.length === 0) {
      if (this._mountedKey !== undefined || this._desiredKey !== undefined) {
        this._desiredKey = undefined;
        this._mountedKey = undefined;
        this._activeRegionId = undefined;
        this._cancelInFlight();
        this._renderer.setGlobalWeatherRegion(undefined);
      }
      return;
    }
    const target = selectActiveWeatherRegion(
      this._regions,
      lonDeg,
      latDeg,
      heightMetres,
      this._activeRegionId
    );
    const nextKey = target !== undefined ? `${this._frameIndex}:${target.id}` : undefined;
    if (nextKey === this._desiredKey) {
      return;
    }
    this._desiredKey = nextKey;
    this._activeRegionId = target?.id;
    this._cancelInFlight();
    if (target === undefined) {
      if (this._mountedKey !== undefined) {
        this._mountedKey = undefined;
        this._renderer.setGlobalWeatherRegion(undefined);
      }
      return;
    }
    if (nextKey === this._mountedKey) {
      return;
    }
    const controller = new AbortController();
    const signal = controller.signal;
    const ops: ResourceOperation<unknown>[] = [];
    this._inFlightController = controller;
    this._inFlightOps = ops;
    const deltaBaseUrl =
      target.deltaBase !== undefined
        ? this._manifest.frames[target.deltaBase]?.regions.find((r) => r.id === target.id)?.packageUrl
        : undefined;
    void this._loader
      .loadPair(
        {
          packageUrl: target.packageUrl,
          deltaBaseUrl,
          layer0Url: target.layer0,
          layer1Url: target.layer1,
        },
        signal,
        ops
      )
      .then((loaded) => {
        try {
          if (this._disposed || signal.aborted || this._desiredKey !== nextKey) {
            return;
          }
          this._renderer.setGlobalWeatherRegion({
            boundsDeg: target.boundsDeg,
            featherDeg: target.featherDeg,
            layer0: loaded.layer0,
            layer1: loaded.layer1,
            maxAltitudeMetres: DEFAULT_REGION_ENTER_ALTITUDE_METRES,
            preserveFade: this._mountedKey !== undefined && this._mountedKey.endsWith(`:${target.id}`),
          });
          this._mountedKey = nextKey;
        } finally {
          for (const bmp of loaded.bitmaps) {
            bmp.close();
          }
        }
      })
      .catch(() => {
        if (this._inFlightController === controller) {
          this._desiredKey = this._mountedKey;
        }
      })
      .finally(() => {
        if (this._inFlightController === controller) {
          this._inFlightController = undefined;
          this._inFlightOps = [];
        }
      });
  }

  dispose(): void {
    this._disposed = true;
    this._cancelInFlight();
  }

  private _cancelInFlight(): void {
    this._inFlightController?.abort();
    this._inFlightController = undefined;
    for (const op of this._inFlightOps) {
      op.cancel();
    }
    this._inFlightOps = [];
  }
}

/**
 * Hot-switches global weather time steps (`frameIndex`) inside one {@link GlobalWeatherStateManifest}
 * without rebuilding GPU pipelines or reloading 3D cloud noise volumes.
 */
class WeatherFrameController {
  private _desiredFrameIndex: number;
  private _inFlightController: AbortController | undefined;
  private _inFlightOps: ResourceOperation<unknown>[] = [];
  private _disposed = false;

  constructor(
    private readonly _manifest: GlobalWeatherStateManifest,
    private readonly _loader: WeatherSourceLoader,
    private readonly _renderer: UnifiedCloudRenderer,
    private readonly _regionResidency: WeatherRegionResidencyController | undefined,
    initialFrameIndex: number
  ) {
    this._desiredFrameIndex = initialFrameIndex;
  }

  get desiredFrameIndex(): number {
    return this._desiredFrameIndex;
  }

  setFrameIndex(frameIndex: number): void {
    if (this._disposed) {
      return;
    }
    if (frameIndex < 0 || frameIndex >= this._manifest.frames.length) {
      throw new RangeError(
        `Cloud global map frameIndex ${frameIndex} out of range [0, ${this._manifest.frames.length - 1}].`
      );
    }
    if (frameIndex === this._desiredFrameIndex) {
      return;
    }
    this._desiredFrameIndex = frameIndex;
    this._cancelInFlight();
    const frame = this._manifest.frames[frameIndex]!;
    const deltaBaseUrl =
      frame.deltaBase !== undefined ? this._manifest.frames[frame.deltaBase]?.packageUrl : undefined;
    const controller = new AbortController();
    const signal = controller.signal;
    const ops: ResourceOperation<unknown>[] = [];
    this._inFlightController = controller;
    this._inFlightOps = ops;
    void this._loader
      .loadPair(
        {
          packageUrl: frame.packageUrl,
          deltaBaseUrl,
          layer0Url: frame.layer0,
          layer1Url: frame.layer1,
        },
        signal,
        ops
      )
      .then((loaded) => {
        try {
          if (this._disposed || signal.aborted || this._desiredFrameIndex !== frameIndex) {
            return;
          }
          this._renderer.registerGlobalCloudMap(loaded.layer0, loaded.layer1);
          this._regionResidency?.setFrameRegions(frameIndex, frame.regions);
        } finally {
          for (const bmp of loaded.bitmaps) {
            bmp.close();
          }
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (this._inFlightController === controller) {
          this._inFlightController = undefined;
          this._inFlightOps = [];
        }
      });
  }

  dispose(): void {
    this._disposed = true;
    this._cancelInFlight();
  }

  private _cancelInFlight(): void {
    this._inFlightController?.abort();
    this._inFlightController = undefined;
    for (const op of this._inFlightOps) {
      op.cancel();
    }
    this._inFlightOps = [];
  }
}

class UnifiedCloudPassAdapter implements UnifiedCloudScenePass {
  private readonly _camera: MutableCameraWorkspace;
  private readonly _light: MutableLightWorkspace = {
    sunDirectionMapped: [0, 0, 1],
    sunColor: [1, 1, 1],
    sunLux: 0,
    moonDirectionMapped: [0, 0, -1],
    moonColor: [1, 1, 1],
    moonLux: 0,
    timeCut: false,
  };
  private _rawSettings: UnifiedCloudSettings;
  private _rawLongitudeOffsetDeg: number;
  private _effectiveSettings: UnifiedCloudSettings;
  private _colorScale = SCENE_COLOR_SCALE;
  private _width = 0;
  private _height = 0;
  private _timestampMs = 0;
  private _frameReady = false;
  private _encoded = false;
  private _pendingCut = false;

  constructor(
    private readonly _renderer: UnifiedCloudRenderer,
    radii: Readonly<Cartesian3>,
    initialSettings: UnifiedCloudSettings,
    globalLongitudeOffsetDeg: number,
    private readonly _regionResidency?: WeatherRegionResidencyController,
    private readonly _highPackResidency?: HighCloudPackResidencyController,
    private readonly _frameController?: WeatherFrameController
  ) {
    const bottom = _renderer.bottomRadiusMetres;
    this._camera = {
      mappedPosition: [bottom, 0, 0],
      heightMetres: 0,
      unitUp: [1, 0, 0],
      east: [0, 1, 0],
      north: [0, 0, 1],
      mapScale: [bottom / radii.x, bottom / radii.y, bottom / radii.z],
      projection: new Float64Array(16),
      inverseProjection: new Float64Array(16),
      viewRotation: new Float64Array(16),
      inverseViewRotation: new Float64Array(16),
      radiansPerPixel: 1e-3,
      cameraCut: true,
    };
    this._rawSettings = initialSettings;
    this._rawLongitudeOffsetDeg = globalLongitudeOffsetDeg;
    this._effectiveSettings = resolveEffectiveSettings(initialSettings, globalLongitudeOffsetDeg);
  }

  setPreparedColorScale(multiplier: number): void {
    if (!Number.isFinite(multiplier) || multiplier < 0) {
      throw new RangeError('Unified cloud prepared color multiplier must be finite and nonnegative.');
    }
    this._colorScale = multiplier;
  }

  setSettings(settings: UnifiedCloudSettings, globalLongitudeOffsetDeg: number): void {
    if (this._rawSettings === settings && this._rawLongitudeOffsetDeg === globalLongitudeOffsetDeg) {
      return;
    }
    this._rawSettings = settings;
    this._rawLongitudeOffsetDeg = globalLongitudeOffsetDeg;
    this._effectiveSettings = resolveEffectiveSettings(settings, globalLongitudeOffsetDeg);
    this._highPackResidency?.ensureForSettings(this._effectiveSettings);
  }

  setWeatherFrame(frameIndex: number): void {
    this._frameController?.setFrameIndex(frameIndex);
  }

  invalidateHistory(): void {
    this._pendingCut = true;
    this._renderer.invalidateHistory();
  }

  beginFrame(
    view: FrameView,
    width: number,
    height: number,
    light: NaturalLightSnapshot,
    timestampMs: number
  ): void {
    const cam = this._camera;
    const scale = cam.mapScale;
    const mx = view.positionWC.x * scale[0];
    const my = view.positionWC.y * scale[1];
    const mz = view.positionWC.z * scale[2];
    const radius = Math.hypot(mx, my, mz);
    const invRadius = radius > 1e-6 ? 1 / radius : 0;
    const ux = mx * invRadius;
    const uy = my * invRadius;
    const uz = mz * invRadius;
    cam.mappedPosition[0] = mx;
    cam.mappedPosition[1] = my;
    cam.mappedPosition[2] = mz;
    cam.heightMetres = radius - this._renderer.bottomRadiusMetres;
    cam.unitUp[0] = ux;
    cam.unitUp[1] = uy;
    cam.unitUp[2] = uz;

    if (Math.abs(uz) < 0.999999) {
      const eLen = Math.hypot(-uy, ux);
      cam.east[0] = -uy / eLen;
      cam.east[1] = ux / eLen;
      cam.east[2] = 0;
    } else {
      cam.east[0] = 0;
      cam.east[1] = 1;
      cam.east[2] = 0;
    }
    cam.north[0] = uy * cam.east[2] - uz * cam.east[1];
    cam.north[1] = uz * cam.east[0] - ux * cam.east[2];
    cam.north[2] = ux * cam.east[1] - uy * cam.east[0];

    const proj = view.projection;
    const invProj = view.inverseProjection;
    const invView = view.inverseViewMatrix;
    for (let i = 0; i < 16; i++) {
      cam.projection[i] = proj[i]!;
      cam.inverseProjection[i] = invProj[i]!;
      cam.inverseViewRotation[i] = invView[i]!;
    }
    cam.inverseViewRotation[12] = 0;
    cam.inverseViewRotation[13] = 0;
    cam.inverseViewRotation[14] = 0;
    cam.inverseViewRotation[15] = 1;

    const vr = cam.viewRotation;
    vr[0] = cam.inverseViewRotation[0]!;
    vr[1] = cam.inverseViewRotation[4]!;
    vr[2] = cam.inverseViewRotation[8]!;
    vr[3] = 0;
    vr[4] = cam.inverseViewRotation[1]!;
    vr[5] = cam.inverseViewRotation[5]!;
    vr[6] = cam.inverseViewRotation[9]!;
    vr[7] = 0;
    vr[8] = cam.inverseViewRotation[2]!;
    vr[9] = cam.inverseViewRotation[6]!;
    vr[10] = cam.inverseViewRotation[10]!;
    vr[11] = 0;
    vr[12] = 0;
    vr[13] = 0;
    vr[14] = 0;
    vr[15] = 1;

    cam.radiansPerPixel = (2 * Math.abs(invProj[5]!)) / Math.max(1, height);
    cam.cameraCut = this._pendingCut;

    const dstLight = this._light;
    const hasSun =
      light.illuminanceLux > 0 && mapUnitDirection(light.direction, scale, dstLight.sunDirectionMapped);
    dstLight.sunColor[0] = light.color[0] ?? 1;
    dstLight.sunColor[1] = light.color[1] ?? 1;
    dstLight.sunColor[2] = light.color[2] ?? 1;
    dstLight.sunLux = hasSun ? light.illuminanceLux : 0;

    const hasMoon =
      light.moonIlluminanceLux > 0 &&
      mapUnitDirection(light.moonDirection, scale, dstLight.moonDirectionMapped);
    dstLight.moonColor[0] = light.moonColor[0] ?? 1;
    dstLight.moonColor[1] = light.moonColor[1] ?? 1;
    dstLight.moonColor[2] = light.moonColor[2] ?? 1;
    dstLight.moonLux = hasMoon ? light.moonIlluminanceLux : 0;
    dstLight.timeCut = false;

    this._width = width;
    this._height = height;
    this._timestampMs = timestampMs;
    this._frameReady = true;
    this._encoded = false;
    if (this._regionResidency !== undefined && this._effectiveSettings.globalCloudEnabled) {
      const radToDeg = 180 / Math.PI;
      const lonDeg = Math.atan2(uy, ux) * radToDeg + this._effectiveSettings.globalCloudLongitudeOffsetDeg;
      // Recover geodetic latitude from mapped radial unit vector via zRatio = mapScale.z / mapScale.x = a / b.
      const zRatio = scale[0] > 1e-6 ? scale[2] / scale[0] : 1;
      const geoZ = uz * zRatio;
      const geoLen = Math.hypot(ux, uy, geoZ);
      const latDeg = Math.asin(Math.max(-1, Math.min(1, geoLen > 1e-6 ? geoZ / geoLen : uz))) * radToDeg;
      this._regionResidency.updateObserver(lonDeg, latDeg, cam.heightMetres);
    }
  }

  encode(
    encoder: GPUCommandEncoder,
    targetView: GPUTextureView,
    sourceColorView: GPUTextureView,
    sceneDepthView: GPUTextureView
  ): void {
    if (!this._frameReady) {
      return;
    }
    this._renderer.encodeSceneClouds(
      encoder,
      targetView,
      sourceColorView,
      sceneDepthView,
      this._width,
      this._height,
      this._camera as UnifiedCloudFrameCamera,
      this._light as UnifiedCloudFrameLight,
      this._effectiveSettings,
      this._colorScale,
      this._timestampMs
    );
    this._encoded = true;
  }

  settleFrame(accepted: boolean): void {
    this._frameReady = false;
    if (!this._encoded) {
      this._renderer.settleSceneFrame(false);
      return;
    }
    this._encoded = false;
    if (accepted) {
      this._pendingCut = false;
    }
    this._renderer.settleSceneFrame(accepted);
  }
}

/**
 * Scene Worker lifecycle owner for optional `clouds.unified` integration beside {@link NaturalEnvironment}.
 * Loads every texture and binary volume strictly through the dedicated-port {@link ResourceClient} and never submits GPU commands during frames.
 */
export class UnifiedCloudSceneOwner {
  private _current: UnifiedCloudGeneration | undefined;
  private _pending:
    | {
        readonly materialKey: string;
        readonly controller: AbortController;
        readonly promise: Promise<UnifiedCloudGeneration>;
      }
    | undefined;
  private _destroyed = false;

  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _resources: ResourceClient,
    private readonly _radii: Readonly<Cartesian3>,
    private readonly _defaultBase: string | undefined
  ) {}

  /** Compute the stable material/asset identity requiring a new renderer generation when changed. */
  materialKey(configuration: CloudConfiguration): string {
    const urls = this._resolveUrls(configuration);
    return JSON.stringify({
      weather: urls.weather,
      turbulence: urls.turbulence,
      shape: urls.shape,
      detail: urls.detail,
      curl: urls.curl,
      stbn: urls.stbn,
      highCloudManifestUrl: urls.highCloudManifestUrl,
      manifestUrl: urls.manifestUrl,
      globalCloudMap: urls.globalCloudMap,
      globalWeatherLayer1: urls.globalWeatherLayer1,
    });
  }

  /** Whether an existing generation already serves the material URLs requested by `configuration`. */
  matchesMaterial(generation: UnifiedCloudGeneration, configuration: CloudConfiguration): boolean {
    if (configuration.unified === undefined) {
      return false;
    }
    return generation.materialKey === this.materialKey(configuration);
  }

  /** Reuse or asynchronously initialize the renderer generation matching `configuration`. */
  async prepare(
    configuration: CloudConfiguration,
    signal: AbortSignal,
    initialCameraHeightMetres?: number
  ): Promise<UnifiedCloudGeneration> {
    if (this._destroyed || signal.aborted) {
      throw createAbortError();
    }
    const unified = configuration.unified;
    if (unified === undefined) {
      throw new TypeError('Unified cloud preparation requires clouds.unified settings.');
    }
    const urls = this._resolveUrls(configuration);
    const key = this.materialKey(configuration);
    if (this._current !== undefined && this._current.materialKey === key) {
      this._current.pass.setSettings(unified, configuration.globalMap.longitudeOffsetDegrees);
      this._current.pass.setWeatherFrame?.(configuration.globalMap.frameIndex);
      return this._current;
    }
    if (this._pending !== undefined && this._pending.materialKey !== key) {
      this._pending.controller.abort();
      this._pending = undefined;
    }
    if (this._pending === undefined) {
      const controller = new AbortController();
      const pending = {
        materialKey: key,
        controller,
        promise: this._createGeneration(
          key,
          urls,
          unified,
          configuration.globalMap.longitudeOffsetDegrees,
          initialCameraHeightMetres,
          controller.signal
        ),
      };
      this._pending = pending;
      void pending.promise
        .then((generation) => {
          if (this._pending === pending) {
            this._pending = undefined;
          }
          if (this._destroyed || controller.signal.aborted) {
            this.release(generation);
            return;
          }
          const previous = this._current;
          this._current = generation;
          if (previous !== undefined && previous !== generation) {
            this.release(previous);
          }
        })
        .catch(() => {
          if (this._pending === pending) {
            this._pending = undefined;
          }
        });
    }
    const generation = await this._awaitWithSignal(this._pending.promise, signal);
    if (this._destroyed || signal.aborted) {
      throw createAbortError();
    }
    generation.pass.setSettings(unified, configuration.globalMap.longitudeOffsetDegrees);
    generation.pass.setWeatherFrame?.(configuration.globalMap.frameIndex);
    return generation;
  }

  /** Increment the reference count when a render record retains `generation`. */
  retain(generation: UnifiedCloudGeneration): void {
    generation.references += 1;
  }

  /** Decrement the reference count and destroy native GPU resources once no owner or record references `generation`. */
  release(generation: UnifiedCloudGeneration): void {
    if (--generation.references === 0) {
      generation.disposeStreams();
      generation.renderer.destroy();
    }
  }

  /** Abort any in-flight preparation whose configuration was superseded or disabled. */
  cancelPending(): void {
    if (this._pending !== undefined) {
      this._pending.controller.abort();
      this._pending = undefined;
    }
  }

  /** Release cached ownership and cancel pending loads; active records release their own retained reference before return. */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this.cancelPending();
    if (this._current !== undefined) {
      const current = this._current;
      this._current = undefined;
      this.release(current);
    }
  }

  private _resolveUrls(configuration: CloudConfiguration): {
    weather: string;
    turbulence: string;
    shape: string;
    detail: string;
    curl: string;
    stbn: string;
    highCloudManifestUrl: string | undefined;
    manifestUrl: string | undefined;
    frameIndex: number;
    globalCloudMap: string | undefined;
    globalWeatherLayer1: string | undefined;
  } {
    const assets = configuration.assets;
    const base = this._defaultBase;
    if (assets === undefined && base === undefined) {
      throw new TypeError('Unified clouds require cloudAssetBase or explicit clouds.assets URLs.');
    }
    const weather = assets?.weather ?? new URL('local_weather.png', base!).href;
    const turbulence = assets?.turbulence ?? new URL('turbulence.png', base!).href;
    const shape = assets?.shape ?? new URL('shape.bin', base!).href;
    const detail = assets?.detail ?? new URL('shape_detail.bin', base!).href;
    const curl =
      base !== undefined
        ? new URL('weather/weather_noise_64.rgba8', base).href
        : new URL('weather/weather_noise_64.rgba8', assets!.weather).href;
    const stbn = assets?.stbn ?? new URL('stbn.bin', base!).href;
    const highCloudManifestUrl = configuration.highCloudManifestUrl;
    const manifestUrl = configuration.globalMap.enabled ? configuration.globalMap.manifestUrl : undefined;
    const frameIndex = configuration.globalMap.frameIndex;
    const globalCloudMap =
      configuration.globalMap.enabled && manifestUrl === undefined
        ? (configuration.globalMap.url ??
          (base !== undefined ? new URL('global_clouds_4k.jpg', base).href : undefined))
        : undefined;
    const globalWeatherLayer1 =
      configuration.globalMap.enabled && manifestUrl === undefined && globalCloudMap !== undefined
        ? configuration.globalMap.layer1Url
        : undefined;
    return {
      weather,
      turbulence,
      shape,
      detail,
      curl,
      stbn,
      highCloudManifestUrl,
      manifestUrl,
      frameIndex,
      globalCloudMap,
      globalWeatherLayer1,
    };
  }

  private async _createGeneration(
    materialKey: string,
    urls: {
      weather: string;
      turbulence: string;
      shape: string;
      detail: string;
      curl: string;
      stbn: string;
      highCloudManifestUrl: string | undefined;
      manifestUrl: string | undefined;
      frameIndex: number;
      globalCloudMap: string | undefined;
      globalWeatherLayer1: string | undefined;
    },
    initialSettings: UnifiedCloudSettings,
    globalLongitudeOffsetDeg: number,
    initialCameraHeightMetres: number | undefined,
    signal: AbortSignal
  ): Promise<UnifiedCloudGeneration> {
    const operations: ResourceOperation<unknown>[] = [];
    const bitmaps: ImageBitmap[] = [];
    const trackBitmap = (bitmap: ImageBitmap): ImageBitmap => {
      bitmaps.push(bitmap);
      return bitmap;
    };
    const fetchImage = (url: string, flipY: boolean): Promise<ImageBitmap> => {
      const op = this._resources.image({
        url,
        flipY,
        premultiplyAlpha: false,
        skipColorSpaceConversion: true,
        signal,
      });
      operations.push(op);
      return op.promise.then(trackBitmap);
    };
    const fetchBytes = (
      url: string,
      expectedBytes: number,
      label: string
    ): Promise<Uint8Array<ArrayBuffer>> => {
      const op = this._resources.fetch({ url, responseType: 'arraybuffer', signal });
      operations.push(op);
      return op.promise.then((buffer) => {
        if (!(buffer instanceof ArrayBuffer) || buffer.byteLength !== expectedBytes) {
          throw new TypeError(`Unified cloud ${label} requires exactly ${expectedBytes} bytes.`);
        }
        return new Uint8Array(buffer);
      });
    };

    const fetchText = (url: string): Promise<string> => {
      const op = this._resources.fetch({ url, responseType: 'text', signal });
      operations.push(op);
      return op.promise.then((text) => {
        if (typeof text !== 'string') {
          throw new TypeError('Unified cloud weather manifest response must be text.');
        }
        return text;
      });
    };

    try {
      const weatherLoader = new WeatherSourceLoader(this._resources);
      let weatherManifest: GlobalWeatherStateManifest | undefined;
      let manifestFrame: GlobalWeatherFrameEntry | undefined;
      let initialGlobalSpec:
        | {
            readonly packageUrl?: string | undefined;
            readonly deltaBaseUrl?: string | undefined;
            readonly layer0Url?: string | undefined;
            readonly layer1Url?: string | undefined;
          }
        | undefined =
        urls.globalCloudMap !== undefined
          ? { layer0Url: urls.globalCloudMap, layer1Url: urls.globalWeatherLayer1 }
          : undefined;
      let deferredFullSpec:
        | {
            readonly packageUrl?: string | undefined;
            readonly deltaBaseUrl?: string | undefined;
            readonly layer0Url?: string | undefined;
            readonly layer1Url?: string | undefined;
          }
        | undefined;

      let highPackEntries: Partial<Record<CloudShellAtlasId, ParsedHighPackEntry>> | undefined;
      const [rawWeatherManifest, rawHighManifest] = await Promise.all([
        urls.manifestUrl !== undefined ? fetchText(urls.manifestUrl) : Promise.resolve(undefined),
        urls.highCloudManifestUrl !== undefined
          ? fetchText(urls.highCloudManifestUrl)
          : Promise.resolve(undefined),
      ]);
      if (this._destroyed || signal.aborted) {
        throw createAbortError();
      }
      if (rawHighManifest !== undefined && urls.highCloudManifestUrl !== undefined) {
        highPackEntries = parseHighCloudPackManifest(
          JSON.parse(rawHighManifest) as unknown,
          urls.highCloudManifestUrl
        );
      }
      if (rawWeatherManifest !== undefined && urls.manifestUrl !== undefined) {
        weatherManifest = parseGlobalWeatherStateManifest(
          JSON.parse(rawWeatherManifest) as unknown,
          urls.manifestUrl
        );
        if (urls.frameIndex < 0 || urls.frameIndex >= weatherManifest.frames.length) {
          throw new RangeError(
            `Cloud global map frameIndex ${urls.frameIndex} out of range [0, ${weatherManifest.frames.length - 1}].`
          );
        }
        manifestFrame = weatherManifest.frames[urls.frameIndex]!;
        const frameDeltaBaseUrl =
          manifestFrame.deltaBase !== undefined
            ? weatherManifest.frames[manifestFrame.deltaBase]?.packageUrl
            : undefined;
        const fullSpec = {
          packageUrl: manifestFrame.packageUrl,
          deltaBaseUrl: frameDeltaBaseUrl,
          layer0Url: manifestFrame.layer0,
          layer1Url: manifestFrame.layer1,
        };
        if (manifestFrame.preview !== undefined) {
          initialGlobalSpec = isMzwxUrl(manifestFrame.preview)
            ? { packageUrl: manifestFrame.preview }
            : { layer0Url: manifestFrame.preview };
          deferredFullSpec = fullSpec;
        } else {
          initialGlobalSpec = fullSpec;
        }
      }

      const initialHighIds =
        highPackEntries !== undefined
          ? collectRequiredHighAtlasIds(initialSettings).filter((id) => highPackEntries![id] !== undefined)
          : [];
      // Overlap asset fetching/decoding with shader compilation and atmosphere LUT baking via renderer.create().
      const bundlePromise: Promise<UnifiedCloudAssetBundle> = Promise.all([
        fetchImage(urls.weather, true),
        fetchImage(urls.turbulence, true),
        fetchBytes(urls.shape, SHAPE_BYTES, 'shape'),
        fetchBytes(urls.detail, DETAIL_BYTES, 'detail'),
        fetchBytes(urls.curl, CURL_BYTES, 'curl'),
        fetchBytes(urls.stbn, STBN_BYTES, 'stbn'),
        initialGlobalSpec !== undefined
          ? weatherLoader.loadPair(initialGlobalSpec, signal, operations)
          : Promise.resolve(undefined),
        Promise.all(initialHighIds.map((id) => fetchImage(highPackEntries![id]!.url, false))),
      ]).then(([weather, turbulence, shape, detail, curl, stbn, initialWeather, initialHighBitmaps]) => {
        if (initialWeather !== undefined) {
          for (const bmp of initialWeather.bitmaps) {
            bitmaps.push(bmp);
          }
        }
        if (this._destroyed || signal.aborted) {
          throw createAbortError();
        }
        const highCloudPacks: Partial<Record<CloudShellAtlasId, UnifiedCloudHighPackAsset>> = {};
        for (let i = 0; i < initialHighIds.length; i++) {
          const id = initialHighIds[i]!;
          highCloudPacks[id] = toHighCloudPackAsset(highPackEntries![id]!, initialHighBitmaps[i]!);
        }
        return {
          weather,
          turbulence,
          shape,
          detail,
          curl,
          stbn,
          ...(initialHighIds.length > 0 ? { highCloudPacks } : {}),
          ...(initialWeather !== undefined ? { globalCloudMap: initialWeather.layer0 } : {}),
          ...(initialWeather?.layer1 !== undefined ? { globalWeatherLayer1: initialWeather.layer1 } : {}),
        };
      });
      const effective = resolveEffectiveSettings(initialSettings, globalLongitudeOffsetDeg);
      const renderer = await UnifiedCloudRenderer.create(
        this._backend.device,
        this._backend.format,
        bundlePromise,
        {
          initialSettings: effective,
          ...(initialCameraHeightMetres !== undefined ? { initialCameraHeightMetres } : {}),
          enableSceneIntegration: true,
        }
      );
      if (this._destroyed || signal.aborted) {
        renderer.destroy();
        throw createAbortError();
      }
      const hasAnyRegions =
        weatherManifest !== undefined && weatherManifest.frames.some((frame) => frame.regions.length > 0);
      const regionResidency =
        weatherManifest !== undefined && manifestFrame !== undefined && hasAnyRegions
          ? new WeatherRegionResidencyController(
              weatherLoader,
              renderer,
              weatherManifest,
              urls.frameIndex,
              manifestFrame.regions
            )
          : undefined;
      const frameController =
        weatherManifest !== undefined && weatherManifest.frames.length > 1
          ? new WeatherFrameController(
              weatherManifest,
              weatherLoader,
              renderer,
              regionResidency,
              urls.frameIndex
            )
          : undefined;
      const highPackResidency =
        highPackEntries !== undefined
          ? new HighCloudPackResidencyController(this._resources, renderer, highPackEntries)
          : undefined;
      const streamController = new AbortController();
      const streamOps: ResourceOperation<unknown>[] = [];
      let streamDisposed = false;
      if (deferredFullSpec !== undefined) {
        const promoSignal = streamController.signal;
        void weatherLoader
          .loadPair(deferredFullSpec, promoSignal, streamOps)
          .then((loaded) => {
            try {
              if (
                this._destroyed ||
                streamDisposed ||
                promoSignal.aborted ||
                (frameController !== undefined && frameController.desiredFrameIndex !== urls.frameIndex)
              ) {
                return;
              }
              renderer.registerGlobalCloudMap(loaded.layer0, loaded.layer1);
              regionResidency?.invalidateMounted();
            } finally {
              for (const bmp of loaded.bitmaps) {
                bmp.close();
              }
            }
          })
          .catch(() => undefined);
      }
      const disposeStreams = (): void => {
        streamDisposed = true;
        streamController.abort();
        for (const op of streamOps) {
          op.cancel();
        }
        streamOps.length = 0;
        frameController?.dispose();
        regionResidency?.dispose();
        highPackResidency?.dispose();
        weatherLoader.clear();
      };
      return {
        materialKey,
        renderer,
        pass: new UnifiedCloudPassAdapter(
          renderer,
          this._radii,
          initialSettings,
          globalLongitudeOffsetDeg,
          regionResidency,
          highPackResidency,
          frameController
        ),
        disposeStreams,
        references: 1,
      };
    } catch (error) {
      for (const op of operations) {
        op.cancel();
      }
      throw error;
    } finally {
      for (const bitmap of bitmaps) {
        bitmap.close();
      }
    }
  }

  private _awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) {
      return Promise.reject(createAbortError());
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => reject(createAbortError());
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
}
