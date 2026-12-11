import type { Cartesian3 } from '@cesium/core';
import type { CloudConfiguration } from '../../../../shared/volume/Clouds.js';
import type { UnifiedCloudSettings } from '../../../../shared/volume/UnifiedClouds.js';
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
} from './UnifiedCloudRenderer.js';

const SHAPE_BYTES = 128 * 128 * 128;
const DETAIL_BYTES = 32 * 32 * 32;
const CURL_BYTES = 64 * 64 * 64 * 4;
const STBN_BYTES = 128 * 128 * 64;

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
    globalLongitudeOffsetDeg: number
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
    globalCloudMap: string | undefined;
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
    const globalCloudMap = configuration.globalMap.enabled
      ? (configuration.globalMap.url ?? (base !== undefined ? new URL('global_clouds_4k.jpg', base).href : undefined))
      : undefined;
    return { weather, turbulence, shape, detail, curl, stbn, globalCloudMap };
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
      globalCloudMap: string | undefined;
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

    try {
      const [weather, turbulence, shape, detail, curl, stbn, globalCloudMap] = await Promise.all([
        fetchImage(urls.weather, true),
        fetchImage(urls.turbulence, true),
        fetchBytes(urls.shape, SHAPE_BYTES, 'shape'),
        fetchBytes(urls.detail, DETAIL_BYTES, 'detail'),
        fetchBytes(urls.curl, CURL_BYTES, 'curl'),
        fetchBytes(urls.stbn, STBN_BYTES, 'stbn'),
        urls.globalCloudMap !== undefined ? fetchImage(urls.globalCloudMap, false) : Promise.resolve(undefined),
      ]);
      if (this._destroyed || signal.aborted) {
        throw createAbortError();
      }
      const bundle: UnifiedCloudAssetBundle = {
        weather,
        turbulence,
        shape,
        detail,
        curl,
        stbn,
        ...(globalCloudMap !== undefined ? { globalCloudMap } : {}),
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
      return {
        materialKey,
        renderer,
        pass: new UnifiedCloudPassAdapter(renderer, this._radii, initialSettings, globalLongitudeOffsetDeg),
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
