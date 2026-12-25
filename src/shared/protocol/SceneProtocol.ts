import type { WeatherLightningEventDetail } from '../weather/WeatherTypes.js';
import {
  isWeatherOperation,
  readWeatherOperation,
  readWeatherLightning,
  readWeatherSnapshot,
  readWeatherLocalState,
  type WeatherOperation,
} from './WeatherProtocol.js';
import type { WeatherSnapshot } from '../weather/WeatherTypes.js';
import { readAssetLoaderSlots, type AssetLoaderGroup } from '../assets/AssetLoaderOptions.js';
import { NATIVE_STREAMING_GEOMETRY_MAX_BYTES } from '../nanite/NativeProfileLimits.js';
import type {
  NaniteGeometryDebugOptions,
  NaniteGeometryStreamDiagnostics,
  NanitePbrTextureDiagnostics,
  NaniteSvtControlOptions,
} from '../nanite/NanitePbrMaterial.js';
import type { GltfPbrDiagnostics } from '../textures/GltfPbrDescriptor.js';
import { readSvtControlOptions, type SvtControlOptions } from '../textures/SvtTypes.js';
import { readFrameTaskOperation, readWorkerTaskModules } from './FrameTaskProtocol.js';
import type { FrameTaskOperation, WorkerTaskModuleRegistration } from './FrameTaskProtocol.js';
import { readClockState } from './ClockProtocol.js';
import type { ClockConfiguration, ClockState } from './ClockProtocol.js';
import { readCameraMotion, readCameraSnapshot } from './CameraProtocol.js';
import type {
  CameraConfiguration,
  CameraMotion,
  CameraProjection,
  CameraSnapshot,
  CameraView,
} from './CameraProtocol.js';
import type { ResourceEnvironmentOptions } from '../data/ResourceAddress.js';
import { readModelCreateConfiguration, readModelTransformPatch, readModelSnapshot } from './ModelProtocol.js';
import type { ModelCreateConfiguration, ModelTransformPatch, ModelSnapshot } from './ModelProtocol.js';
import {
  readFeatureBoundsPolicy,
  readFeatureTransformProgramRuntimeSnapshot,
  readNormalizedFeatureTransformProgramOptions,
  readOriginEcef,
  type FeatureTransformProgramPatch,
  type FeatureTransformProgramRuntimeSnapshot,
  type NormalizedFeatureTransformProgramOptions,
} from './FeatureTransformProgramProtocol.js';
import {
  readFeatureFractureOptions,
  readFeatureFractureResult,
  readFeatureFractureRuntimeSnapshot,
  type FeatureFractureResult,
  type FeatureFractureRuntimeSnapshot,
  type FracturePhysicsBackendMode,
  type NormalizedFeatureFractureOptions,
} from './FeatureFractureProtocol.js';
import {
  readImpactFractureConfig,
  readPhysicsFieldDesc,
  type NormalizedImpactFractureConfig,
  type NormalizedPhysicsFieldDesc,
} from '../fields/FieldTypes.js';
import {
  readBatchFractureVolumeOptions,
  readBatchFractureVolumeResult,
  readDestructionVolumeQuery,
  type BatchFractureVolumeResult,
  type NormalizedBatchFractureVolumeOptions,
  type NormalizedDestructionVolumeQuery,
  type SpatialFeatureCandidate,
} from '../destruction/DestructionVolumeProtocol.js';
import {
  readDestructionMaterialSyncPayload,
  type DestructionMaterialSyncPayload,
} from '../destruction/DestructionMaterialProtocol.js';
import {
  readModelExplodeOptions,
  readModelFeatureStyleEntries,
  readModelStyleTargets,
  type NormalizedModelExplodeOptions,
  type NormalizedModelFeatureStyleEntry,
  type NormalizedModelStyleTarget,
} from './ModelStyleProtocol.js';
import { readGlobeConfiguration, readGlobePatch, readGlobeSnapshot } from './GlobeProtocol.js';
import type { GlobeConfiguration, GlobePatch, GlobeSnapshot } from './GlobeProtocol.js';
import { readCameraControllerConfiguration, readCameraInput } from './CameraInputProtocol.js';
import type {
  CameraControllerConfiguration,
  CameraControllerPatch,
  CameraInput,
} from './CameraInputProtocol.js';
import {
  readImageryLayerConfiguration,
  readImageryLayerPatch,
  readImageryLayerSnapshot,
  readImagerySnapshot,
  readImageryTileErrors,
} from './ImageryProtocol.js';
import type {
  ImageryLayerConfiguration,
  ImageryLayerPatch,
  ImageryLayerSnapshot,
  ImagerySnapshot,
  ImageryTileError,
} from './ImageryProtocol.js';
import {
  readResourceCacheConfiguration,
  readSceneCacheCommand,
  readSceneCacheResult,
} from './SceneCacheProtocol.js';
import type {
  ResourceCacheConfiguration,
  SceneCacheCommand,
  SceneCacheResult,
} from './SceneCacheProtocol.js';

import { readEnvironmentSnapshot } from '../environment/EnvironmentConfiguration.js';
import type { EnvironmentOptions, EnvironmentSnapshot } from '../environment/EnvironmentConfiguration.js';
import { readHdrState } from '../postProcess/HdrState.js';
import type { HdrState } from '../postProcess/HdrState.js';
import type { HdrConfigurationSnapshot } from '../postProcess/HdrTypes.js';
import { readEarthOrientationSnapshot } from '../astronomy/EarthOrientationConfiguration.js';
import type {
  EarthOrientationOptions,
  EarthOrientationSnapshot,
} from '../astronomy/EarthOrientationConfiguration.js';
import { readAntiAliasingState } from '../postProcess/AntiAliasingState.js';
import { readCloudGpuDiagnostics, type CloudGpuDiagnostics } from '../volume/CloudDiagnostics.js';
import type { AntiAliasingState } from '../postProcess/AntiAliasingState.js';
import type { AntiAliasingSnapshot } from '../postProcess/AntiAliasingConfiguration.js';
import {
  normalizeWindFieldConfiguration,
  readSceneWindRuntimeSnapshot,
  type SceneWindRuntimeSnapshot,
  type WindFieldConfiguration,
} from '../wind/WindFieldProtocol.js';

/** Version23 confirms the actual loading-window ratio;Resource protocol remains independent. */
/** Version29 adds bounded non-temporal clouds to environment configuration. */
/** Version33 adds incremental per-model/component/primitive/feature style and outline commands. */
/** Version34 adds per-feature local transforms and GPU explode effect commands. */
export const SCENE_PROTOCOL_VERSION = 36;

/** Normalized drawing-buffer dimensions and linear RGBA clear color. */
export interface SurfaceConfiguration {
  readonly width: number;
  readonly height: number;
  /** Drawing scale for CSS-pixel LOD. Direct low-level surfaces may omit it to use 1. */
  readonly pixelRatio?: number;
  readonly clearColor: readonly [number, number, number, number];
}

/** Explicit loop ownership/configuration; enabled=false is a user pause, never an idle-view heuristic. */
export interface RenderLoopConfiguration {
  readonly enabled: boolean;
  readonly targetFrameRate: number | null;
  /** Resource preparation/publication share in[0,1];creation defaults0.5,subsequent omission preserves the active ratio. */
  readonly loadTimeRatio?: number;
}

/** A requested operation; initialization transfers canvas and resource-port ownership. */
export type SceneOperation =
  | { readonly type: 'pick'; readonly u: number; readonly v: number }
  | WeatherOperation
  | {
      readonly type: 'initialize';
      readonly canvas: OffscreenCanvas;
      readonly resourcePort: MessagePort;
      readonly surface: SurfaceConfiguration;
      readonly resourceEnvironment?: ResourceEnvironmentOptions;
      readonly workerTaskModules?: readonly WorkerTaskModuleRegistration[];
      readonly renderLoop?: RenderLoopConfiguration;
      readonly naniteInitialGeometryBytes?: number;
      readonly naniteIndicesPerVertex?: 2 | 3;
      readonly clock?: ClockConfiguration;
      readonly camera?: CameraConfiguration;
      readonly globe?: GlobeConfiguration | undefined;
      readonly cameraController?: CameraControllerPatch;
      readonly resourceCache?: ResourceCacheConfiguration;
      readonly environment?: EnvironmentOptions;
      readonly earthOrientation?: EarthOrientationOptions;
      readonly hdrConfiguration?: HdrConfigurationSnapshot;
      readonly antiAliasingConfiguration?: AntiAliasingSnapshot;
    }
  | { readonly type: 'configureEnvironment'; readonly configuration: EnvironmentOptions }
  | { readonly type: 'configureEarthOrientation'; readonly configuration: EarthOrientationOptions }
  | { readonly type: 'configureHdr'; readonly configuration: HdrConfigurationSnapshot }
  | { readonly type: 'configureAntiAliasing'; readonly configuration: AntiAliasingSnapshot }
  | { readonly type: 'resetAntiAliasingHistory' }
  | { readonly type: 'resize'; readonly width: number; readonly height: number; readonly pixelRatio?: number }
  | {
      readonly type: 'inspect';
      readonly naniteDraws?: boolean;
      readonly naniteTextures?: boolean;
      readonly cloudDiagnostics?: boolean;
    }
  | { readonly type: 'configureNaniteSvt'; readonly options: NaniteSvtControlOptions }
  | { readonly type: 'configureNaniteGeometry'; readonly options: NaniteGeometryDebugOptions }
  | { readonly type: 'configureGltfSvt'; readonly options: SvtControlOptions }
  | { readonly type: 'destroy' }
  | { readonly type: 'configureRenderLoop'; readonly configuration: RenderLoopConfiguration }
  | { readonly type: 'configureClock'; readonly configuration: ClockConfiguration }
  | { readonly type: 'tickClock' }
  | { readonly type: 'setCameraView'; readonly view: CameraView }
  | { readonly type: 'setCameraProjection'; readonly projection: CameraProjection }
  | { readonly type: 'moveCamera'; readonly motion: CameraMotion }
  | { readonly type: 'configureCameraController'; readonly configuration: CameraControllerPatch }
  | {
      readonly type: 'createModel';
      readonly group?: AssetLoaderGroup;
      readonly id: number;
      readonly configuration: ModelCreateConfiguration;
    }
  | { readonly type: 'configureModel'; readonly id: number; readonly patch: ModelTransformPatch }
  | { readonly type: 'inspectModel' | 'destroyModel'; readonly id: number }
  | {
      readonly type: 'setModelFeatureStyles';
      readonly entries: readonly NormalizedModelFeatureStyleEntry[];
    }
  | {
      readonly type: 'clearModelFeatureStyles';
      readonly targets?: readonly NormalizedModelStyleTarget[] | undefined;
      readonly modelId?: number | undefined;
    }
  | {
      readonly type: 'setModelExplodeEffect';
      readonly options: NormalizedModelExplodeOptions | null;
    }
  | {
      readonly type: 'createModelFeatureTransformProgram';
      readonly id: number;
      readonly options: NormalizedFeatureTransformProgramOptions;
    }
  | {
      readonly type: 'updateModelFeatureTransformProgram';
      readonly id: number;
      readonly patch: FeatureTransformProgramPatch;
    }
  | {
      readonly type: 'destroyModelFeatureTransformProgram';
      readonly id: number;
    }
  | {
      readonly type: 'inspectModelFeatureTransformProgram';
      readonly id: number;
    }
  | {
      readonly type: 'fractureModelFeature';
      readonly target: NormalizedModelStyleTarget;
      readonly options: NormalizedFeatureFractureOptions;
    }
  | {
      readonly type: 'fractureModelAt';
      readonly u: number;
      readonly v: number;
      readonly options: NormalizedFeatureFractureOptions;
    }
  | {
      readonly type: 'clearModelFractures';
      readonly modelId?: number | undefined;
    }
  | {
      readonly type: 'inspectModelFractures';
    }
  | {
      readonly type: 'setPhysicsField';
      readonly field: NormalizedPhysicsFieldDesc;
    }
  | {
      readonly type: 'removePhysicsField';
      readonly fieldId: number;
    }
  | {
      readonly type: 'clearPhysicsFields';
    }
  | {
      readonly type: 'setImpactFractureConfig';
      readonly config: NormalizedImpactFractureConfig;
    }
  | {
      readonly type: 'setPhysicsGravity';
      readonly gravity: number;
    }
  | {
      readonly type: 'setPhysicsBackend';
      readonly backend: FracturePhysicsBackendMode;
    }
  | {
      readonly type: 'queryFeaturesInVolume';
      readonly query: NormalizedDestructionVolumeQuery;
    }
  | {
      readonly type: 'fractureInVolume';
      readonly options: NormalizedBatchFractureVolumeOptions;
    }
  | {
      readonly type: 'syncDestructionMaterials';
      readonly payload: DestructionMaterialSyncPayload;
    }
  | { readonly type: 'configureGlobe'; readonly patch: GlobePatch }
  | { readonly type: 'removeGlobe' }
  | {
      readonly type: 'createImageryLayer';
      readonly id: number;
      readonly configuration: ImageryLayerConfiguration;
      readonly index?: number | undefined;
    }
  | { readonly type: 'configureImageryLayer'; readonly id: number; readonly patch: ImageryLayerPatch }
  | { readonly type: 'moveImageryLayer'; readonly id: number; readonly index: number }
  | { readonly type: 'inspectImageryLayer' | 'destroyImageryLayer'; readonly id: number }
  | { readonly type: 'resourceCache'; readonly command: SceneCacheCommand }
  | { readonly type: 'configureWind'; readonly configuration: WindFieldConfiguration }
  | { readonly type: 'inspectWind' }
  | { readonly type: 'resetWindStreamlines' }
  | FrameTaskOperation;

/** The request ID belongs to an explicit API operation, never to each rendered frame. */
export type SceneCommand = SceneOperation & {
  readonly version: typeof SCENE_PROTOCOL_VERSION;
  readonly requestId: number;
};
/** Same FIFO channel as API commands, without a request/reply allocation for native input. */
export type SceneMessage =
  | SceneCommand
  | {
      readonly type: 'cameraInput';
      readonly version: typeof SCENE_PROTOCOL_VERSION;
      readonly input: CameraInput;
    };

/** Root and detail color-pass instances in one submitted MZTT frame. */
export interface NaniteDrawSample {
  readonly frameSerial: number;
  readonly opaqueCandidateClusters: number;
  readonly opaqueCandidateTriangles: number;
  readonly opaqueDrawnClusters: number;
  readonly opaqueDrawnTriangles: number;
  readonly glassCandidateClusters: number;
  readonly glassCandidateTriangles: number;
  readonly glassDrawnClusters: number;
  readonly glassDrawnTriangles: number;
}

/** Framework state; frameSerial counts accepted submissions, not monitor refreshes. */
export interface SceneSnapshot {
  readonly weather?: WeatherSnapshot | undefined;
  readonly running: boolean;
  readonly frameSerial: number;
  readonly width: number;
  readonly height: number;
  readonly format: string;
  readonly resourceConnected: boolean;
  readonly targetFrameRate: number | null;
  /** Actual Worker loading-window configuration,independent of achieved FPS or per-frame preparation count. */
  readonly loadTimeRatio: number;
  readonly timestamp: number;
  readonly backgroundColor: readonly [number, number, number, number];
  readonly frameTasks: {
    readonly workerCount: number;
    readonly systemCount: number;
    readonly mainNotificationCount: number;
  };
  readonly clock: ClockState;
  readonly camera: CameraSnapshot;
  readonly globe?: GlobeSnapshot | undefined;
  readonly imagery?: ImagerySnapshot | undefined;
  readonly environment?: EnvironmentSnapshot | undefined;
  readonly hdr?: HdrState | undefined;
  readonly earthOrientation?: EarthOrientationSnapshot | undefined;
  readonly antiAliasing?: AntiAliasingState | undefined;
  /** Explicit owned-resource counters; draws counts model draw definitions, while actual selected globe draws are globe.renderedTiles. */
  readonly gpu?:
    | {
        readonly buffers: number;
        readonly textures: number;
        readonly bindGroupCreates: number;
        readonly models: number;
        readonly draws: number;
        readonly naniteStreaming?: {
          readonly registrations: number;
          readonly rootRegistrations: number;
          readonly residentMzttTiles: number;
          readonly loaders?: readonly {
            readonly id: number;
            readonly members: number;
            readonly readSlots: number;
            readonly activeReads: number;
            readonly waitingReads: number;
            readonly queuedPages: number;
            readonly readingBatches: number;
            readonly heldSlots: number;
          }[];
          readonly contributedBytes: number;
          readonly geometryBanks: number;
          readonly geometryBackingBytes: number;
          readonly geometryUsedBytes: number;
          readonly indexBanks: number;
          readonly indexAllocations: number;
          readonly indexBackingBytes: number;
          readonly indexUsedBytes: number;
        };
        readonly naniteDraws?: NaniteDrawSample;
        readonly naniteTextures?: NanitePbrTextureDiagnostics;
        readonly naniteGeometryStream?: NaniteGeometryStreamDiagnostics;
        readonly gltfPbr?: GltfPbrDiagnostics;
        readonly fineClusters?: number;
        readonly fineComponents?: number;
        readonly glassFineClusters?: number;
        readonly glassGpuComponents?: number;
        readonly fineErrors?: number;
        readonly fineError?: string;
        readonly clouds?: CloudGpuDiagnostics;
      }
    | undefined;
}

/** Explicit request responses and asynchronous GPU/worker faults. */
export type SceneReply =
  | {
      readonly type: 'result';
      readonly requestId: number;
      readonly snapshot: SceneSnapshot;
      readonly pick?: import('../data/ScenePick.js').ScenePickResult | undefined;
      readonly lightning?: WeatherLightningEventDetail | undefined;
      readonly weatherQuery?: WeatherSnapshot['localState'] | undefined;
      readonly model?: ModelSnapshot | undefined;
      readonly cameraController?: CameraControllerConfiguration | undefined;
      readonly imageryLayer?: ImageryLayerSnapshot | undefined;
      readonly resourceCache?: SceneCacheResult | undefined;
      readonly featureTransformProgram?: FeatureTransformProgramRuntimeSnapshot | null | undefined;
      readonly fracture?: FeatureFractureResult | null | undefined;
      readonly fractures?: FeatureFractureRuntimeSnapshot | undefined;
      readonly spatialFeatures?: readonly SpatialFeatureCandidate[] | undefined;
      readonly batchFracture?: BatchFractureVolumeResult | undefined;
      readonly wind?: SceneWindRuntimeSnapshot | undefined;
    }
  | { readonly type: 'lightning'; readonly lightning: WeatherLightningEventDetail }
  | { readonly type: 'weatherState'; readonly weather: WeatherSnapshot }
  | { readonly type: 'environmentState'; readonly environment: EnvironmentSnapshot }
  | { readonly type: 'earthOrientationState'; readonly earthOrientation: EarthOrientationSnapshot }
  | { readonly type: 'hdrState'; readonly hdr: HdrState }
  | { readonly type: 'antiAliasingState'; readonly antiAliasing: AntiAliasingState }
  | { readonly type: 'modelState'; readonly model: ModelSnapshot }
  | { readonly type: 'imageryLayerState'; readonly imageryLayer: ImageryLayerSnapshot }
  | { readonly type: 'imageryTileErrors'; readonly errors: readonly ImageryTileError[] }
  | { readonly type: 'cameraInputInterest'; readonly trackCursor: boolean }
  | { readonly type: 'error'; readonly requestId: number; readonly message: string }
  | { readonly type: 'frameTasks'; readonly snapshot: SceneSnapshot }
  | { readonly type: 'fault'; readonly message: string };

/**
 * Admit a command at the Worker message boundary.
 * @param value Structured-clone input received from the main thread.
 * @returns The admitted command; frame execution does not repeat these checks.
 * @throws TypeError or RangeError when the envelope or operation is invalid.
 */
export function readSceneMessage(value: unknown): SceneMessage {
  const record = _readRecord(value);
  if (record.version !== SCENE_PROTOCOL_VERSION) {
    throw new TypeError('Unsupported Scene protocol version');
  }
  if (record.type === 'cameraInput') {
    readCameraInput(record.input);
    return value as SceneMessage;
  }
  _readPositiveInteger(record.requestId, 'requestId');
  if (isWeatherOperation(record.type)) {
    return {
      ...readWeatherOperation(record.type, record),
      version: SCENE_PROTOCOL_VERSION,
      requestId: record.requestId as number,
    };
  }
  switch (record.type) {
    case 'initialize':
      if (!(record.canvas instanceof OffscreenCanvas)) {
        throw new TypeError('initialize.canvas must be an OffscreenCanvas');
      }
      if (!(record.resourcePort instanceof MessagePort)) {
        throw new TypeError('initialize.resourcePort must be a MessagePort');
      }
      readSurfaceConfiguration(record.surface);
      if (record.workerTaskModules !== undefined) {
        readWorkerTaskModules(record.workerTaskModules);
      }
      if (record.naniteInitialGeometryBytes !== undefined) {
        readNaniteInitialGeometryBytes(record.naniteInitialGeometryBytes);
      }
      if (record.naniteIndicesPerVertex !== undefined) {
        readNaniteIndicesPerVertex(record.naniteIndicesPerVertex);
      }
      if (record.renderLoop !== undefined) {
        readRenderLoopConfiguration(record.renderLoop);
      }
      return {
        ...(value as SceneCommand),
        ...(record.globe === undefined ? {} : { globe: readGlobeConfiguration(record.globe) }),
        ...(record.resourceCache === undefined
          ? {}
          : { resourceCache: readResourceCacheConfiguration(record.resourceCache) }),
      } as SceneCommand;
    case 'pick':
      for (const coordinate of [record.u, record.v]) {
        if (typeof coordinate !== 'number' || !(coordinate >= 0 && coordinate < 1)) {
          throw new RangeError('Pick coordinates must fall inside the viewport.');
        }
      }
      break;
    case 'resize':
      _readPositiveInteger(record.width, 'width');
      _readPositiveInteger(record.height, 'height');
      _readPixelRatio(record.pixelRatio);
      break;
    case 'inspect':
      if (record.naniteDraws !== undefined && typeof record.naniteDraws !== 'boolean') {
        throw new TypeError('Invalid Nanite draw sample option');
      }
      if (record.naniteTextures !== undefined && typeof record.naniteTextures !== 'boolean') {
        throw new TypeError('Invalid Nanite texture sample option');
      }
      if (record.cloudDiagnostics !== undefined && typeof record.cloudDiagnostics !== 'boolean') {
        throw new TypeError('Invalid cloud diagnostics sample option');
      }
      break;
    case 'configureNaniteSvt':
      if (typeof record.options !== 'object' || record.options === null) {
        throw new TypeError('Invalid Nanite SVT options');
      }
      break;
    case 'configureNaniteGeometry': {
      const opts = _readRecord(record.options);
      if (
        opts.visMode !== undefined &&
        opts.visMode !== 'lit' &&
        opts.visMode !== 'clusters' &&
        opts.visMode !== 'triangles' &&
        opts.visMode !== 'lod' &&
        opts.visMode !== 'pages'
      ) {
        throw new TypeError('Invalid Nanite geometry visMode');
      }
      if (opts.wireframe !== undefined && typeof opts.wireframe !== 'boolean') {
        throw new TypeError('Invalid Nanite geometry wireframe option');
      }
      if (opts.streamPaused !== undefined && typeof opts.streamPaused !== 'boolean') {
        throw new TypeError('Invalid Nanite geometry streamPaused option');
      }
      if (opts.evictDetailPages !== undefined && typeof opts.evictDetailPages !== 'boolean') {
        throw new TypeError('Invalid Nanite geometry evictDetailPages option');
      }
      break;
    }
    case 'configureGltfSvt':
      readSvtControlOptions(record.options);
      break;
    case 'destroy':
    case 'configureEnvironment':
    case 'configureEarthOrientation':
    case 'configureHdr':
    case 'configureAntiAliasing':
    case 'resetAntiAliasingHistory':
    case 'configureClock':
    case 'tickClock':
    case 'setCameraView':
    case 'setCameraProjection':
    case 'configureCameraController':
      // Clock's owner validates config at the command ingress, with the current interval available.
      break;
    case 'addWorkerTask':
    case 'removeWorkerTask':
    case 'setMainFrameTasks':
      readFrameTaskOperation(value);
      break;
    case 'configureRenderLoop':
      readRenderLoopConfiguration(record.configuration);
      break;
    case 'moveCamera':
      readCameraMotion(record.motion);
      break;
    case 'createModel':
      if (record.group !== undefined) {
        const group = _readRecord(record.group);
        _readPositiveInteger(group.id, 'loader id');
        readAssetLoaderSlots(group.readSlots);
      }
      _readPositiveInteger(record.id, 'model id');
      return {
        ...(value as SceneCommand),
        configuration: readModelCreateConfiguration(record.configuration),
      } as SceneCommand;
    case 'configureModel':
      _readPositiveInteger(record.id, 'model id');
      return { ...(value as SceneCommand), patch: readModelTransformPatch(record.patch) } as SceneCommand;
    case 'inspectModel':
    case 'destroyModel':
      _readPositiveInteger(record.id, 'model id');
      break;
    case 'setModelFeatureStyles':
      return {
        ...(value as SceneCommand),
        entries: readModelFeatureStyleEntries(record.entries),
      } as SceneCommand;
    case 'clearModelFeatureStyles': {
      let modelId: number | undefined;
      if (record.modelId !== undefined) {
        _readPositiveInteger(record.modelId, 'model id');
        modelId = record.modelId as number;
      }
      const targets =
        record.targets === undefined ? undefined : readModelStyleTargets(record.targets, modelId);
      return {
        ...(value as SceneCommand),
        ...(modelId === undefined ? {} : { modelId }),
        ...(targets === undefined ? {} : { targets }),
      } as SceneCommand;
    }
    case 'setModelExplodeEffect':
      return {
        ...(value as SceneCommand),
        options: readModelExplodeOptions(record.options),
      } as SceneCommand;
    case 'createModelFeatureTransformProgram':
      _readPositiveInteger(record.id, 'feature transform program id');
      return {
        ...(value as SceneCommand),
        options: readNormalizedFeatureTransformProgramOptions(record.options),
      } as SceneCommand;
    case 'updateModelFeatureTransformProgram': {
      _readPositiveInteger(record.id, 'feature transform program id');
      const rawPatch = record.patch;
      if (typeof rawPatch !== 'object' || rawPatch === null || Array.isArray(rawPatch)) {
        throw new TypeError('Feature transform program patch must be an object.');
      }
      const p = rawPatch as Record<string, unknown>;
      const patch: FeatureTransformProgramPatch = {
        ...(p.enabled === undefined
          ? {}
          : typeof p.enabled === 'boolean'
            ? { enabled: p.enabled }
            : (() => {
                throw new TypeError('Feature transform program patch enabled must be a boolean.');
              })()),
        ...(p.paused === undefined
          ? {}
          : typeof p.paused === 'boolean'
            ? { paused: p.paused }
            : (() => {
                throw new TypeError('Feature transform program patch paused must be a boolean.');
              })()),
        ...(p.wake === undefined
          ? {}
          : typeof p.wake === 'boolean'
            ? { wake: p.wake }
            : (() => {
                throw new TypeError('Feature transform program patch wake must be a boolean.');
              })()),
        ...(p.resetState === undefined
          ? {}
          : typeof p.resetState === 'boolean'
            ? { resetState: p.resetState }
            : (() => {
                throw new TypeError('Feature transform program patch resetState must be a boolean.');
              })()),
        ...(p.uniformBytes === undefined
          ? {}
          : p.uniformBytes instanceof Uint8Array
            ? { uniformBytes: new Uint8Array(p.uniformBytes) }
            : (() => {
                throw new TypeError('Feature transform program patch uniformBytes must be a Uint8Array.');
              })()),
        ...(p.originEcef === undefined
          ? {}
          : p.originEcef === null
            ? { originEcef: null }
            : { originEcef: readOriginEcef(p.originEcef, 'originEcef')! }),
        ...(p.boundsPolicy === undefined
          ? {}
          : {
              boundsPolicy: readFeatureBoundsPolicy(
                typeof p.boundsPolicy === 'object' &&
                  p.boundsPolicy !== null &&
                  (p.boundsPolicy as { mode?: unknown }).mode !== 'bounded'
                  ? (p.boundsPolicy as { mode?: unknown }).mode
                  : p.boundsPolicy
              ),
            }),
      };
      return {
        ...(value as SceneCommand),
        patch,
      } as SceneCommand;
    }
    case 'destroyModelFeatureTransformProgram':
    case 'inspectModelFeatureTransformProgram':
      _readPositiveInteger(record.id, 'feature transform program id');
      break;
    case 'fractureModelFeature': {
      const targets = readModelStyleTargets([record.target]);
      return {
        ...(value as SceneCommand),
        target: targets[0]!,
        options: readFeatureFractureOptions(record.options, { allowCustomIds: true }),
      } as SceneCommand;
    }
    case 'fractureModelAt': {
      const u = record.u;
      const v = record.v;
      if (
        typeof u !== 'number' ||
        !Number.isFinite(u) ||
        u < 0 ||
        u > 1 ||
        typeof v !== 'number' ||
        !Number.isFinite(v) ||
        v < 0 ||
        v > 1
      ) {
        throw new RangeError('fractureModelAt coordinates u/v must be finite numbers in [0, 1].');
      }
      return {
        ...(value as SceneCommand),
        u,
        v,
        options: readFeatureFractureOptions(record.options, { allowCustomIds: true }),
      } as SceneCommand;
    }
    case 'clearModelFractures':
      if (record.modelId !== undefined) {
        _readPositiveInteger(record.modelId, 'model id');
      }
      break;
    case 'inspectModelFractures':
      break;
    case 'setPhysicsField':
      return {
        ...(value as SceneCommand),
        field: readPhysicsFieldDesc(record.field),
      } as SceneCommand;
    case 'removePhysicsField':
      _readPositiveInteger(record.fieldId, 'field id');
      break;
    case 'clearPhysicsFields':
      break;
    case 'setImpactFractureConfig':
      return {
        ...(value as SceneCommand),
        config: readImpactFractureConfig(record.config),
      } as SceneCommand;
    case 'setPhysicsGravity': {
      const gravity = record.gravity;
      if (typeof gravity !== 'number' || !Number.isFinite(gravity) || gravity < 0 || gravity > 100) {
        throw new RangeError('Physics gravity must be a finite number in [0, 100] m/s².');
      }
      break;
    }
    case 'setPhysicsBackend': {
      const backend = record.backend;
      if (backend !== 'gpu' && backend !== 'wasm-rapier') {
        throw new TypeError(
          `Unsupported physics backend: ${String(backend)}. Expected 'gpu' or 'wasm-rapier'.`
        );
      }
      break;
    }
    case 'queryFeaturesInVolume':
      return {
        ...(value as SceneCommand),
        query: readDestructionVolumeQuery(record.query),
      } as SceneCommand;
    case 'fractureInVolume':
      return {
        ...(value as SceneCommand),
        options: readBatchFractureVolumeOptions(record.options, { allowCustomIds: true }),
      } as SceneCommand;
    case 'syncDestructionMaterials':
      return {
        ...(value as SceneCommand),
        payload: readDestructionMaterialSyncPayload(record.payload),
      } as SceneCommand;
    case 'configureGlobe':
      return { ...(value as SceneCommand), patch: readGlobePatch(record.patch) } as SceneCommand;
    case 'removeGlobe':
      break;
    case 'resourceCache':
      return { ...(value as SceneCommand), command: readSceneCacheCommand(record.command) } as SceneCommand;
    case 'createImageryLayer':
      _readPositiveInteger(record.id, 'imagery layer id');
      if (record.index !== undefined && !_taskCount(record.index)) {
        throw new RangeError('Invalid imagery insertion index.');
      }
      return {
        ...(value as SceneCommand),
        configuration: readImageryLayerConfiguration(record.configuration),
      } as SceneCommand;
    case 'configureImageryLayer':
      _readPositiveInteger(record.id, 'imagery layer id');
      return { ...(value as SceneCommand), patch: readImageryLayerPatch(record.patch) } as SceneCommand;
    case 'moveImageryLayer':
      if (!_taskCount(record.index)) {
        throw new RangeError('Invalid imagery move index.');
      }
      _readPositiveInteger(record.id, 'imagery layer id');
      break;
    case 'inspectImageryLayer':
    case 'destroyImageryLayer':
      _readPositiveInteger(record.id, 'imagery layer id');
      break;
    case 'configureWind':
      return {
        ...(value as SceneCommand),
        configuration: normalizeWindFieldConfiguration(record.configuration as WindFieldConfiguration),
      } as SceneCommand;
    case 'inspectWind':
    case 'resetWindStreamlines':
      break;
    default:
      throw new TypeError('Unsupported Scene operation');
  }
  return value as SceneCommand;
}

/**
 * @param value External RPC command.
 * @returns Admitted RPC, never a one-way input event.
 * @throws TypeError for invalid input or a non-RPC message.
 */
export function readSceneCommand(value: unknown): SceneCommand {
  const message = readSceneMessage(value);
  if (message.type === 'cameraInput') {
    throw new TypeError('Camera input is not an RPC command.');
  }
  return message;
}

/**
 * Admit a loop configuration once at public or Worker message ingress.
 * Modification: Codex,2026-10-31;admit the optional loading-window ratio only at this actual public/wire boundary.
 * @param value Explicit enabled flag,positive finite cap or null,and optional loadTimeRatio in[0,1].
 * @returns The admitted configuration;stable frame execution consumes prepared scalars.
 * @throws TypeError for invalid external fields; leaves the active scheduler unchanged.
 */
export function readRenderLoopConfiguration(value: unknown): RenderLoopConfiguration {
  const record = _readRecord(value);
  if (typeof record.enabled !== 'boolean') {
    throw new TypeError('Render loop enabled must be boolean');
  }
  const rate = record.targetFrameRate;
  if (
    rate !== null &&
    (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0 || !Number.isFinite(1000 / rate))
  ) {
    throw new TypeError('targetFrameRate must be a positive finite rate or null');
  }
  if (record.loadTimeRatio !== undefined) {
    _readLoadTimeRatio(record.loadTimeRatio);
  }
  return value as RenderLoopConfiguration;
}

/**
 * @private Shared only by actual configuration/received-state ingress;never called from frame scheduling or budget execution.
 */
function _readLoadTimeRatio(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new TypeError('loadTimeRatio must be a finite number in[0,1]');
  }
  return value;
}

/**
 * Validate a surface at a configuration or message ingress.
 * @param value Unknown dimensions and RGBA values.
 * @returns The validated surface; callers must retain its admitted ownership.
 * @throws TypeError or RangeError for invalid dimensions or color values.
 */
export function readSurfaceConfiguration(value: unknown): SurfaceConfiguration {
  const record = _readRecord(value);
  _readPositiveInteger(record.width, 'width');
  _readPositiveInteger(record.height, 'height');
  _readPixelRatio(record.pixelRatio);
  if (!Array.isArray(record.clearColor) || record.clearColor.length !== 4) {
    throw new TypeError('clearColor must contain four numbers');
  }
  for (const component of record.clearColor) {
    if (typeof component !== 'number' || !Number.isFinite(component) || component < 0 || component > 1) {
      throw new RangeError('clearColor components must be finite numbers between 0 and 1');
    }
  }
  return value as SurfaceConfiguration;
}

/**
 * @private Only new initialization/resize messages admit the physical/CSS scale; frame selection uses the stored scalar.
 */
function _readPixelRatio(value: unknown): void {
  if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)) {
    throw new RangeError('pixelRatio must be finite and positive');
  }
}

/**
 * Admit a reply at the main-thread message boundary.
 * @param value Structured-clone input from Scene Worker.
 * @returns A validated response or fault.
 * @throws TypeError for malformed reply data.
 */
export function readSceneReply(value: unknown): SceneReply {
  const record = _readRecord(value);
  if (record.type === 'cameraInputInterest') {
    if (typeof record.trackCursor !== 'boolean') {
      throw new TypeError('Invalid camera cursor interest.');
    }
    return value as SceneReply;
  }
  if (record.type === 'lightning') {
    return { type: 'lightning', lightning: readWeatherLightning(record.lightning) };
  }
  if (record.type === 'weatherState') {
    return { type: 'weatherState', weather: readWeatherSnapshot(record.weather) };
  }
  if (record.type === 'environmentState') {
    return { type: 'environmentState', environment: readEnvironmentSnapshot(record.environment) };
  }
  if (record.type === 'earthOrientationState') {
    return {
      type: 'earthOrientationState',
      earthOrientation: readEarthOrientationSnapshot(record.earthOrientation),
    };
  }
  if (record.type === 'modelState') {
    return { type: 'modelState', model: readModelSnapshot(record.model) };
  }
  if (record.type === 'hdrState') {
    return { type: 'hdrState', hdr: readHdrState(record.hdr) };
  }
  if (record.type === 'antiAliasingState') {
    return { type: 'antiAliasingState', antiAliasing: readAntiAliasingState(record.antiAliasing) };
  }
  if (record.type === 'imageryLayerState') {
    return { type: 'imageryLayerState', imageryLayer: readImageryLayerSnapshot(record.imageryLayer) };
  }
  if (record.type === 'imageryTileErrors') {
    return { type: 'imageryTileErrors', errors: readImageryTileErrors(record.errors) };
  }
  if (record.type === 'fault') {
    if (typeof record.message !== 'string') {
      throw new TypeError('Invalid Worker fault');
    }
    return value as SceneReply;
  }
  if (record.type === 'frameTasks') {
    return { type: 'frameTasks', snapshot: _readSnapshot(record.snapshot) };
  }
  _readPositiveInteger(record.requestId, 'requestId');
  if (record.type === 'error') {
    if (typeof record.message !== 'string') {
      throw new TypeError('Invalid Worker error');
    }
  } else if (record.type === 'result') {
    const snapshot = _readSnapshot(record.snapshot);
    return {
      type: 'result',
      requestId: record.requestId as number,
      snapshot,
      ...(record.pick === undefined ? {} : { pick: readPick(record.pick) }),
      ...(record.lightning === undefined ? {} : { lightning: readWeatherLightning(record.lightning) }),
      ...(record.weatherQuery === undefined
        ? {}
        : { weatherQuery: readWeatherLocalState(record.weatherQuery) }),
      ...(record.model === undefined ? {} : { model: readModelSnapshot(record.model) }),
      ...(record.cameraController === undefined
        ? {}
        : { cameraController: readCameraControllerConfiguration(record.cameraController) }),
      ...(record.imageryLayer === undefined
        ? {}
        : { imageryLayer: readImageryLayerSnapshot(record.imageryLayer) }),
      ...(record.resourceCache === undefined
        ? {}
        : { resourceCache: readSceneCacheResult(record.resourceCache) }),
      ...(record.featureTransformProgram === undefined
        ? {}
        : {
            featureTransformProgram: readFeatureTransformProgramRuntimeSnapshot(
              record.featureTransformProgram
            ),
          }),
      ...(record.fracture === undefined
        ? {}
        : {
            fracture: record.fracture === null ? null : readFeatureFractureResult(record.fracture),
          }),
      ...(record.fractures === undefined
        ? {}
        : {
            fractures: readFeatureFractureRuntimeSnapshot(record.fractures),
          }),
      ...(record.spatialFeatures === undefined
        ? {}
        : {
            spatialFeatures: Array.isArray(record.spatialFeatures)
              ? (record.spatialFeatures as readonly SpatialFeatureCandidate[])
              : (() => {
                  throw new TypeError('Invalid spatialFeatures reply.');
                })(),
          }),
      ...(record.batchFracture === undefined
        ? {}
        : {
            batchFracture: readBatchFractureVolumeResult(record.batchFracture),
          }),
      ...(record.wind === undefined
        ? {}
        : {
            wind: readSceneWindRuntimeSnapshot(record.wind),
          }),
    };
  } else {
    throw new TypeError('Unsupported Scene reply');
  }
  return value as SceneReply;
}

/**
 * @private Validate received state once on explicit replies or subscribed low-rate notifications.
 */
function readPick(value: unknown): import('../data/ScenePick.js').ScenePickResult {
  const hit = _readRecord(value);
  _readPositiveInteger(hit.modelId, 'modelId');
  if (hit.kind !== 'gltf' && hit.kind !== 'mztt' && hit.kind !== 'fracture') {
    throw new TypeError('Invalid model pick result.');
  }
  return value as import('../data/ScenePick.js').ScenePickResult;
}
function _readSnapshot(value: unknown): SceneSnapshot {
  const snapshot = _readRecord(value);
  if (
    typeof snapshot.running !== 'boolean' ||
    typeof snapshot.resourceConnected !== 'boolean' ||
    typeof snapshot.format !== 'string'
  ) {
    throw new TypeError('Invalid Worker snapshot');
  }
  if (
    typeof snapshot.frameSerial !== 'number' ||
    !Number.isSafeInteger(snapshot.frameSerial) ||
    snapshot.frameSerial < 0
  ) {
    throw new TypeError('Invalid frameSerial');
  }
  _readPositiveInteger(snapshot.width, 'width');
  _readPositiveInteger(snapshot.height, 'height');
  if (typeof snapshot.timestamp !== 'number' || !Number.isFinite(snapshot.timestamp)) {
    throw new TypeError('Invalid frame timestamp');
  }
  if (
    snapshot.targetFrameRate !== null &&
    (typeof snapshot.targetFrameRate !== 'number' ||
      !Number.isFinite(snapshot.targetFrameRate) ||
      snapshot.targetFrameRate <= 0)
  ) {
    throw new TypeError('Invalid targetFrameRate');
  }
  _readLoadTimeRatio(snapshot.loadTimeRatio);
  if (
    !Array.isArray(snapshot.backgroundColor) ||
    snapshot.backgroundColor.length !== 4 ||
    !snapshot.backgroundColor.every(_finiteComponent)
  ) {
    throw new TypeError('Invalid Scene background color');
  }
  const tasks = _readRecord(snapshot.frameTasks);
  if (
    !_taskCount(tasks.workerCount) ||
    !_taskCount(tasks.systemCount) ||
    !_taskCount(tasks.mainNotificationCount)
  ) {
    throw new TypeError('Invalid frame task counts');
  }
  readClockState(snapshot.clock);
  readCameraSnapshot(snapshot.camera);
  if (snapshot.globe !== undefined) {
    readGlobeSnapshot(snapshot.globe);
  }
  if (snapshot.imagery !== undefined) {
    readImagerySnapshot(snapshot.imagery);
  }
  if (snapshot.gpu !== undefined) {
    const gpu = _readRecord(snapshot.gpu);
    if (gpu.naniteDraws !== undefined) {
      const sample = _readRecord(gpu.naniteDraws);
      for (const name of [
        'frameSerial',
        'opaqueCandidateClusters',
        'opaqueCandidateTriangles',
        'opaqueDrawnClusters',
        'opaqueDrawnTriangles',
        'glassCandidateClusters',
        'glassCandidateTriangles',
        'glassDrawnClusters',
        'glassDrawnTriangles',
      ]) {
        if (!_taskCount(sample[name])) {
          throw new TypeError('Invalid Nanite draw sample field ' + name);
        }
      }
    }
    for (const name of ['buffers', 'textures', 'bindGroupCreates', 'models', 'draws']) {
      if (!_taskCount(gpu[name])) {
        throw new TypeError('Invalid explicit GPU counters');
      }
    }
    for (const name of [
      'fineClusters',
      'fineComponents',
      'glassFineClusters',
      'glassGpuComponents',
      'fineErrors',
    ]) {
      if (gpu[name] !== undefined && !_taskCount(gpu[name])) {
        throw new TypeError('Invalid MZTT detail counters');
      }
    }
    if (gpu.clouds !== undefined) {
      readCloudGpuDiagnostics(gpu.clouds);
    }
    if (gpu.naniteStreaming !== undefined) {
      const counters = _readRecord(gpu.naniteStreaming);
      if (counters.loaders !== undefined) {
        if (!Array.isArray(counters.loaders)) {
          throw new TypeError('Invalid Nanite loader statistics.');
        }
        for (const entry of counters.loaders) {
          const loader = _readRecord(entry);
          for (const name of [
            'id',
            'members',
            'readSlots',
            'activeReads',
            'waitingReads',
            'queuedPages',
            'readingBatches',
            'heldSlots',
          ]) {
            if (!_taskCount(loader[name])) {
              throw new TypeError('Invalid Nanite loader counter: ' + name);
            }
          }
        }
      }
      for (const name of [
        'registrations',
        'rootRegistrations',
        'residentMzttTiles',
        'contributedBytes',
        'geometryBanks',
        'geometryBackingBytes',
        'geometryUsedBytes',
        'indexBanks',
        'indexAllocations',
        'indexBackingBytes',
        'indexUsedBytes',
      ]) {
        if (!_taskCount(counters[name])) {
          throw new TypeError('Invalid Nanite streaming counter: ' + name);
        }
      }
    }
    if (gpu.fineError !== undefined && typeof gpu.fineError !== 'string') {
      throw new TypeError('Invalid MZTT detail error');
    }
  }
  return snapshot.weather === undefined &&
    snapshot.environment === undefined &&
    snapshot.hdr === undefined &&
    snapshot.earthOrientation === undefined &&
    snapshot.antiAliasing === undefined
    ? (value as SceneSnapshot)
    : {
        ...(value as SceneSnapshot),
        ...(snapshot.weather === undefined ? {} : { weather: readWeatherSnapshot(snapshot.weather) }),
        ...(snapshot.antiAliasing === undefined
          ? {}
          : { antiAliasing: readAntiAliasingState(snapshot.antiAliasing) }),
        ...(snapshot.environment === undefined
          ? {}
          : { environment: readEnvironmentSnapshot(snapshot.environment) }),
        ...(snapshot.hdr === undefined ? {} : { hdr: readHdrState(snapshot.hdr) }),
        ...(snapshot.earthOrientation === undefined
          ? {}
          : { earthOrientation: readEarthOrientationSnapshot(snapshot.earthOrientation) }),
      };
}

/**
 * @private Scene color may exceed display range; only external configuration restricts normalized RGBA.
 */
function _finiteComponent(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * @private Queue sizes are nonnegative exact counters, inspected outside rendering.
 */
function _taskCount(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * @private Require an object at a decoding boundary; never called by the frame loop.
 */
function _readRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    throw new TypeError('Expected a message object');
  }
  return value as Record<string, unknown>;
}

/**
 * @private Require a positive safe integer for message IDs or pixel dimensions.
 */
function _readPositiveInteger(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return value;
}

export function readNaniteIndicesPerVertex(value: unknown): 2 | 3 {
  if (value !== 2 && value !== 3) {
    throw new RangeError('naniteIndicesPerVertex must be 2 or 3.');
  }
  return value;
}

export function readNaniteInitialGeometryBytes(value: unknown): number {
  const bytes = _readPositiveInteger(value, 'naniteInitialGeometryBytes');
  if (bytes > NATIVE_STREAMING_GEOMETRY_MAX_BYTES) {
    throw new RangeError('Nanite initial capacity exceeds the geometry budget.');
  }
  return bytes;
}
