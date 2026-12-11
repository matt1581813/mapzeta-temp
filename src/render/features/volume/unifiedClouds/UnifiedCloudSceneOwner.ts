import type { Cartesian3 } from '@cesium/core';
import type { CloudConfiguration } from '../../../../shared/volume/Clouds.js';
import {
  parseGlobalWeatherStateManifest,
  selectActiveWeatherRegion,
  type GlobalWeatherFrameEntry,
  type GlobalWeatherRegionEntry,
} from '../../../../shared/volume/GlobalWeatherStateManifest.js';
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

class WeatherRegionResidencyController {
  private _desiredRegionId: string | undefined;
  private _mountedRegionId: string | undefined;
  private _inFlightController: AbortController | undefined;
  private _inFlightOps: ResourceOperation<unknown>[] = [];
  private _disposed = false;

  constructor(
    private readonly _resources: ResourceClient,
    private readonly _renderer: UnifiedCloudRenderer,
    private readonly _regions: readonly GlobalWeatherRegionEntry[]
  ) {}

  /** Reset mounted tracking after the backing global array texture is replaced (e.g. preview -> full promotion). */
  invalidateMounted(): void {
    this._mountedRegionId = undefined;
    this._desiredRegionId = undefined;
    this._cancelInFlight();
  }

  /** Pure arithmetic check invoked once per frame in Scene Worker `beginFrame`; zero allocation when steady. */
  updateObserver(lonDeg: number, latDeg: number, heightMetres: number): void {
    if (this._disposed || this._regions.length === 0) {
      return;
    }
    const target = selectActiveWeatherRegion(
      this._regions,
      lonDeg,
      latDeg,
      heightMetres,
      this._desiredRegionId ?? this._mountedRegionId
    );
    const nextId = target?.id;
    if (nextId === this._desiredRegionId) {
      return;
    }
    this._desiredRegionId = nextId;
    this._cancelInFlight();
    if (target === undefined) {
      if (this._mountedRegionId !== undefined) {
        this._mountedRegionId = undefined;
        this._renderer.setGlobalWeatherRegion(undefined);
      }
      return;
    }
    if (target.id === this._mountedRegionId) {
      return;
    }
    const controller = new AbortController();
    const signal = controller.signal;
    const ops: ResourceOperation<unknown>[] = [];
    this._inFlightController = controller;
    this._inFlightOps = ops;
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
    void Promise.all([loadImg(target.layer0), target.layer1 ? loadImg(target.layer1) : Promise.resolve(undefined)])
      .then(([layer0, layer1]) => {
        if (this._disposed || signal.aborted || this._desiredRegionId !== target.id) {
          return;
        }
        this._renderer.setGlobalWeatherRegion({
          boundsDeg: target.boundsDeg,
          featherDeg: target.featherDeg,
          layer0,
          layer1,
        });
        this._mountedRegionId = target.id;
      })
      .catch(() => {
        if (this._inFlightController === controller) {
          this._desiredRegionId = this._mountedRegionId;
        }
      })
      .finally(() => {
        for (const bmp of bitmaps) {
          bmp.close();
        }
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
    private readonly _highPackResidency?: HighCloudPackResidencyController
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
    const hasSun = light.illuminanceLux > 0 && mapUnitDirection(light.direction, scale, dstLight.sunDirectionMapped);
    dstLight.sunColor[0] = light.color[0] ?? 1;
    dstLight.sunColor[1] = light.color[1] ?? 1;
    dstLight.sunColor[2] = light.color[2] ?? 1;
    dstLight.sunLux = hasSun ? light.illuminanceLux : 0;

    const hasMoon =
      light.moonIlluminanceLux > 0 && mapUnitDirection(light.moonDirection, scale, dstLight.moonDirectionMapped);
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
      const latDeg = Math.asin(Math.max(-1, Math.min(1, uz))) * radToDeg;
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
    return JSON.stringify(urls);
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
    const key = JSON.stringify(urls);
    if (this._current !== undefined && this._current.materialKey === key) {
      this._current.pass.setSettings(unified, configuration.globalMap.longitudeOffsetDegrees);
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
        ? (configuration.globalMap.url ?? (base !== undefined ? new URL('global_clouds_4k.jpg', base).href : undefined))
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
    const fetchBytes = (url: string, expectedBytes: number, label: string): Promise<Uint8Array<ArrayBuffer>> => {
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
      let manifestFrame: GlobalWeatherFrameEntry | undefined;
      let initialL0Url = urls.globalCloudMap;
      let initialL1Url = urls.globalWeatherLayer1;
      let deferredFullUrls: { readonly layer0: string; readonly layer1: string | undefined } | undefined;

      let highPackEntries: Partial<Record<CloudShellAtlasId, ParsedHighPackEntry>> | undefined;
      const [rawWeatherManifest, rawHighManifest] = await Promise.all([
        urls.manifestUrl !== undefined ? fetchText(urls.manifestUrl) : Promise.resolve(undefined),
        urls.highCloudManifestUrl !== undefined ? fetchText(urls.highCloudManifestUrl) : Promise.resolve(undefined),
      ]);
      if (this._destroyed || signal.aborted) {
        throw createAbortError();
      }
      if (rawHighManifest !== undefined && urls.highCloudManifestUrl !== undefined) {
        highPackEntries = parseHighCloudPackManifest(JSON.parse(rawHighManifest) as unknown, urls.highCloudManifestUrl);
      }
      if (rawWeatherManifest !== undefined && urls.manifestUrl !== undefined) {
        const manifest = parseGlobalWeatherStateManifest(JSON.parse(rawWeatherManifest) as unknown, urls.manifestUrl);
        if (urls.frameIndex < 0 || urls.frameIndex >= manifest.frames.length) {
          throw new RangeError(
            `Cloud global map frameIndex ${urls.frameIndex} out of range [0, ${manifest.frames.length - 1}].`
          );
        }
        manifestFrame = manifest.frames[urls.frameIndex]!;
        if (manifestFrame.preview !== undefined) {
          initialL0Url = manifestFrame.preview;
          initialL1Url = undefined;
          deferredFullUrls = { layer0: manifestFrame.layer0, layer1: manifestFrame.layer1 };
        } else {
          initialL0Url = manifestFrame.layer0;
          initialL1Url = manifestFrame.layer1;
        }
      }

      const initialHighIds =
        highPackEntries !== undefined
          ? collectRequiredHighAtlasIds(initialSettings).filter((id) => highPackEntries![id] !== undefined)
          : [];
      const [weather, turbulence, shape, detail, curl, stbn, globalCloudMap, globalWeatherLayer1, initialHighBitmaps] =
        await Promise.all([
          fetchImage(urls.weather, true),
          fetchImage(urls.turbulence, true),
          fetchBytes(urls.shape, SHAPE_BYTES, 'shape'),
          fetchBytes(urls.detail, DETAIL_BYTES, 'detail'),
          fetchBytes(urls.curl, CURL_BYTES, 'curl'),
          fetchBytes(urls.stbn, STBN_BYTES, 'stbn'),
          initialL0Url !== undefined ? fetchImage(initialL0Url, false) : Promise.resolve(undefined),
          initialL1Url !== undefined ? fetchImage(initialL1Url, false) : Promise.resolve(undefined),
          Promise.all(initialHighIds.map((id) => fetchImage(highPackEntries![id]!.url, false))),
        ]);
      if (this._destroyed || signal.aborted) {
        throw createAbortError();
      }
      const highCloudPacks: Partial<Record<CloudShellAtlasId, UnifiedCloudHighPackAsset>> = {};
      for (let i = 0; i < initialHighIds.length; i++) {
        const id = initialHighIds[i]!;
        highCloudPacks[id] = toHighCloudPackAsset(highPackEntries![id]!, initialHighBitmaps[i]!);
      }
      const bundle: UnifiedCloudAssetBundle = {
        weather,
        turbulence,
        shape,
        detail,
        curl,
        stbn,
        ...(initialHighIds.length > 0 ? { highCloudPacks } : {}),
        ...(globalCloudMap !== undefined ? { globalCloudMap } : {}),
        ...(globalWeatherLayer1 !== undefined ? { globalWeatherLayer1 } : {}),
      };
      const effective = resolveEffectiveSettings(initialSettings, globalLongitudeOffsetDeg);
      const renderer = await UnifiedCloudRenderer.create(this._backend.device, this._backend.format, bundle, {
        initialSettings: effective,
        ...(initialCameraHeightMetres !== undefined ? { initialCameraHeightMetres } : {}),
        enableSceneIntegration: true,
      });
      if (this._destroyed || signal.aborted) {
        renderer.destroy();
        throw createAbortError();
      }
      const regionResidency =
        manifestFrame !== undefined && manifestFrame.regions.length > 0
          ? new WeatherRegionResidencyController(this._resources, renderer, manifestFrame.regions)
          : undefined;
      const highPackResidency =
        highPackEntries !== undefined
          ? new HighCloudPackResidencyController(this._resources, renderer, highPackEntries)
          : undefined;
      const streamController = new AbortController();
      const streamOps: ResourceOperation<unknown>[] = [];
      let streamDisposed = false;
      if (deferredFullUrls !== undefined) {
        const promoSignal = streamController.signal;
        const promoBitmaps: ImageBitmap[] = [];
        const loadPromo = (url: string): Promise<ImageBitmap> => {
          const op = this._resources.image({
            url,
            flipY: false,
            premultiplyAlpha: false,
            skipColorSpaceConversion: true,
            signal: promoSignal,
          });
          streamOps.push(op);
          return op.promise.then((bmp) => {
            promoBitmaps.push(bmp);
            return bmp;
          });
        };
        void Promise.all([
          loadPromo(deferredFullUrls.layer0),
          deferredFullUrls.layer1 !== undefined ? loadPromo(deferredFullUrls.layer1) : Promise.resolve(undefined),
        ])
          .then(([fullL0, fullL1]) => {
            if (this._destroyed || streamDisposed || promoSignal.aborted) {
              return;
            }
            renderer.registerGlobalCloudMap(fullL0, fullL1);
            regionResidency?.invalidateMounted();
          })
          .catch(() => undefined)
          .finally(() => {
            for (const bmp of promoBitmaps) {
              bmp.close();
            }
          });
      }
      const disposeStreams = (): void => {
        streamDisposed = true;
        streamController.abort();
        for (const op of streamOps) {
          op.cancel();
        }
        streamOps.length = 0;
        regionResidency?.dispose();
        highPackResidency?.dispose();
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
          highPackResidency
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
