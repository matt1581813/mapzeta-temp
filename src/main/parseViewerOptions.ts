import { readSurfaceConfiguration } from '../shared/protocol/SceneProtocol.js';
import type { SurfaceConfiguration } from '../shared/protocol/SceneProtocol.js';
import type { WorkerTaskModuleRegistration } from '../shared/protocol/FrameTaskProtocol.js';
import type { ClockConfiguration } from '../shared/protocol/ClockProtocol.js';
import type { CameraConfiguration } from '../shared/protocol/CameraProtocol.js';
import { readGlobeOptions } from '../shared/protocol/GlobeProtocol.js';
import type { GlobeOptions, GlobeConfiguration } from '../shared/protocol/GlobeProtocol.js';
import { TerrainRgbProvider } from './terrain/TerrainRgbProvider.js';
import type { CameraControllerPatch } from '../shared/protocol/CameraInputProtocol.js';
import type { ResourceCacheConfiguration } from '../shared/protocol/SceneCacheProtocol.js';
import type { EnvironmentOptions } from '../shared/environment/EnvironmentConfiguration.js';
import type { HdrOptions } from '../shared/postProcess/HdrTypes.js';
import type { EarthOrientationOptions } from '../shared/astronomy/EarthOrientationConfiguration.js';
import type { AntiAliasingOptions } from '../shared/postProcess/AntiAliasingConfiguration.js';

/** Initial public configuration. Width/height are CSS pixels; pixelRatio controls drawing pixels. */
export interface ViewerOptions {
  /** Opt-in Cesium-style bottom timeline;DOM only,drives the existing authoritative Worker Clock. Defaultfalse preserves the SDK's canvas-only layout. */
  readonly timeline?: boolean;
  /** Main-local cancellation of this asynchronous creation only;not cloned to Worker and no effect after create resolves. Native signal.reason is preserved. */
  readonly signal?: AbortSignal;
  /** Optional Scene-owned IAU2006/ICRF data source; omission preserves the accepted approximate natural-body display. */
  readonly earthOrientation?: EarthOrientationOptions;
  readonly width?: number;
  readonly height?: number;
  readonly pixelRatio?: number;
  readonly clearColor?: readonly [number, number, number, number];
  /** Override the directory containing both built Worker entries when hosting assets elsewhere. */
  readonly workerBaseUrl?: string | URL;
  /** Explicit module exports loaded once by the Scene Worker; task options reference ID/version. */
  readonly workerTaskModules?: readonly WorkerTaskModuleRegistration[];
  /** Render admission and the existing post-frame loading window;neither setting is revalidated by frame execution. */
  readonly rendering?: {
    /** Shared geometry capacity allocated on first MZTT demand, in bytes. Default 32 MiB. */
    readonly naniteInitialGeometryBytes?: number;
    /** Index capacity per vertex in each shared MZTT geometry BANK. Defaults to 3. */
    readonly naniteIndicesPerVertex?: 2 | 3;
    /** Default240;null uses native browser callback cadence. */
    readonly targetFrameRate?: number | null;
    /** Frame-interval share for existing resource preparation/publication after rendering,in[0,1],default0.5;not a request/GPU-operation count. */
    readonly loadTimeRatio?: number;
  };
  /** Native scene Clock options; default shouldAnimate=false still ticks and renders every admitted frame. */
  readonly clock?: ClockConfiguration;
  /** Initial 3D ECEF pose and native-frustum configuration. */
  readonly camera?: CameraConfiguration;
  /** Worker wheel/anchor/inertia and collision configuration; omitted values retain native ellipsoid defaults. */
  readonly cameraController?: CameraControllerPatch;
  /** Default ellipsoid globe with 3D quadtree LOD; false disables it. Viewer readiness does not wait for terrain convergence. */
  readonly globe?: GlobeOptions | false;
  /** Independently created terrain provider loaded at Viewer creation. Omitted retains the ellipsoid; incompatible with globe:false. */
  readonly terrain?: TerrainRgbProvider;
  /** Optional persistent encoded-byte partition; omitted means no native cache is opened. Source identities are declared by each cached imagery descriptor. */
  readonly resourceCache?: ResourceCacheConfiguration;
  /** Optional opt-in atmosphere/sky and physical light configuration, owned by the Scene Worker. */
  readonly environment?: EnvironmentOptions;
  /** HDR starts disabled. With globe:false and no environment, Unreal manual exposure defaults to unit exposure for unlit models. */
  readonly hdrConfiguration?: HdrOptions;
  /** Default Off. TAA uses the active SDR or HDR color path in the Scene Worker. */
  readonly antiAliasingConfiguration?: AntiAliasingOptions;
}

/** Immutable values admitted once for initialization or an explicit resize. */
export interface PreparedViewport {
  readonly cssWidth: number;
  readonly cssHeight: number;
  readonly pixelRatio: number;
  readonly surface: SurfaceConfiguration;
}

/** Prepare the public globe/provider boundary before creating DOM or Worker owners.
 * @param options Optional globe settings/false and independently created terrain provider.
 * @returns Wire-safe globe configuration, or undefined for an explicitly disabled globe. Provider configuration is already immutable and admitted.
 * @throws TypeError for a raw/fake provider, inline globe terrain or conflicting disabled-globe settings.
 */
export function prepareViewerGlobe(
  options: Pick<ViewerOptions, 'globe' | 'terrain'>
): GlobeConfiguration | undefined {
  const terrain = options.terrain;
  if (terrain !== undefined && !(terrain instanceof TerrainRgbProvider)) {
    throw new TypeError('Viewer terrain must be a TerrainRgbProvider instance.');
  }
  if (options.globe === false) {
    if (terrain !== undefined) {
      throw new TypeError('Viewer terrain cannot be loaded with globe:false.');
    }
    return undefined;
  }
  const globe = readGlobeOptions(options.globe ?? {});
  return terrain === undefined ? globe : { ...globe, terrain: terrain.configuration };
}

/**
 * Normalize an external Viewer configuration into drawing-buffer values.
 * @param options User options; retained color values are copied once at this boundary.
 * @param containerWidth Current CSS width when the caller did not specify one.
 * @param containerHeight Current CSS height when the caller did not specify one.
 * @param devicePixelRatio Browser scale used only when no explicit ratio is supplied.
 * @returns Prepared CSS dimensions, scale, and the transferable surface descriptor.
 * @throws TypeError or RangeError when dimensions, scale, or color are invalid.
 */
export function parseViewerOptions(
  options: ViewerOptions,
  containerWidth: number,
  containerHeight: number,
  devicePixelRatio: number
): PreparedViewport {
  const cssWidth = options.width ?? containerWidth;
  const cssHeight = options.height ?? containerHeight;
  const pixelRatio = options.pixelRatio ?? devicePixelRatio;
  _requirePositive(cssWidth, 'width');
  _requirePositive(cssHeight, 'height');
  _requirePositive(pixelRatio, 'pixelRatio');
  const color = options.clearColor ?? [0.04, 0.07, 0.12, 1];
  // Preserve caller ownership: later mutation of its array is not a configuration update.
  const admitted = readSurfaceConfiguration({
    width: Math.round(cssWidth * pixelRatio),
    height: Math.round(cssHeight * pixelRatio),
    clearColor: color,
  });
  const surface: SurfaceConfiguration = {
    width: admitted.width,
    height: admitted.height,
    pixelRatio,
    clearColor: [
      admitted.clearColor[0],
      admitted.clearColor[1],
      admitted.clearColor[2],
      admitted.clearColor[3],
    ],
  };
  return { cssWidth, cssHeight, pixelRatio, surface };
}

/**
 * @private Validate CSS sizes and scale only at public configuration entry.
 */
function _requirePositive(value: number, name: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a finite positive number`);
  }
}
