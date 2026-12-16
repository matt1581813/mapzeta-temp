import { atmosphereMediumCode } from '../../environment/atmosphere/AtmosphereShaderSource.js';
import transmittanceCode from '../../environment/atmosphere/shaders/transmittance.wgsl';
import multipleScatteringCode from '../../environment/atmosphere/shaders/multipleScattering.wgsl';
import { cloudAtmosphereCode } from '../clouds/CloudAtmosphereInputs.js';
import skyIrradianceCode from '../clouds/shaders/cloudSkyIrradiance.wgsl';
import {
  atmosphereQualities,
  resolveAtmosphereParameters,
} from '../../../../shared/environment/AtmosphereParameters.js';
import {
  CLOUD_SHELL_SLOT_COUNT,
  CLOUD_SHELL_UNIFORM_FLOATS,
  UNIFIED_CLOUD_SECONDARY_LIGHT_THRESHOLD,
  highCloudSpecies,
  midCloudSpecies,
  unifiedCloudBayerOffset,
  unifiedCloudQualitySpecs,
  type CloudShellAtlasId,
  type UnifiedCloudHighPack,
  type UnifiedCloudQuality,
  type UnifiedCloudSettings,
  type UnifiedCloudTimingSnapshot,
} from '../../../../shared/volume/UnifiedClouds.js';
import type { WeatherStateRaster } from '../../../../shared/volume/WeatherExchangeFormat.js';
import {
  buildProceduralHeroScaffold,
  HERO_ATLAS_DEPTH,
  HERO_ATLAS_HEIGHT,
  HERO_ATLAS_WIDTH,
  HERO_SCAFFOLD_DEPTH,
  HERO_SCAFFOLD_HEIGHT,
  HERO_SCAFFOLD_WIDTH,
} from './buildProceduralHeroScaffold.js';
import { packCloudShellUniform, type CloudShellAtlasMeta } from './packCloudShellUniforms.js';

import fullscreenTriangleUvVertexCode from '../../../gpu/shaderLibrary/fullscreenTriangleUvVertex.wgsl';
import scatteringUtilsCode from '../../../gpu/shaderLibrary/scatteringUtils.wgsl';
import atmosphereSourceIntegralCode from '../../../gpu/shaderLibrary/atmosphereSourceIntegral.wgsl';
import sceneDepthReconstructionCode from '../../../gpu/shaderLibrary/sceneDepthReconstruction.wgsl';

import vertexCode from './shaders/unifiedCloudVertex.wgsl';
import mipBlitCode from './shaders/unifiedCloudMipBlit.wgsl';
import detailBakeCode from './shaders/unifiedCloudDetailBake.wgsl';
import heroBakeCode from './shaders/unifiedCloudHeroBake.wgsl';
import commonCode from './shaders/unifiedCloudCommon.wgsl';
import atmoLutCode from './shaders/unifiedCloudAtmoLut.wgsl';
import weatherCode from './shaders/unifiedCloudWeather.wgsl';
import fieldCode from './shaders/unifiedCloudField.wgsl';
import lightingCode from './shaders/unifiedCloudLighting.wgsl';
import teacherCode from './shaders/unifiedCloudTeacher.wgsl';
import marchCode from './shaders/unifiedCloudMarch.wgsl';
import resolveCode from './shaders/unifiedCloudResolve.wgsl';
import atmosphereViewCode from './shaders/unifiedCloudAtmosphereView.wgsl';
import highCloudCode from './shaders/unifiedCloudHigh.wgsl';
import compositeCode from './shaders/unifiedCloudComposite.wgsl';
import sceneCompositeCode from './shaders/unifiedCloudSceneComposite.wgsl';
import sceneOverCode from './shaders/unifiedCloudSceneOver.wgsl';
import bloomCode from './shaders/unifiedCloudBloom.wgsl';

export type UnifiedCloudHighPackId = UnifiedCloudHighPack;

export interface UnifiedCloudHighPackAsset {
  readonly bitmap: ImageBitmap;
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
  readonly albedoMid?: number;
}

/** Accepted non-premultiplied RGBA8 weather grid source (decoded MZWX raster or browser ImageBitmap). */
export type UnifiedCloudWeatherSource = ImageBitmap | WeatherStateRaster;

export interface UnifiedCloudAssetBundle {
  readonly weather: ImageBitmap;
  readonly turbulence: ImageBitmap;
  readonly shape: Uint8Array<ArrayBuffer>;
  readonly detail: Uint8Array<ArrayBuffer>;
  readonly curl: Uint8Array<ArrayBuffer>;
  readonly stbn: Uint8Array<ArrayBuffer>;
  /** Optional M2 hero VDB 3D atlas (RG8 or RGBA8); defaults to 1x1x1 zero texture when omitted. */
  readonly vdbAtlas?: {
    readonly data: Uint8Array<ArrayBuffer>;
    readonly width: number;
    readonly height: number;
    readonly depth: number;
    readonly format?: 'rg8unorm' | 'rgba8unorm';
  };
  /** Physical 2048^2 torus-periodic high-altitude cloud packs keyed by WMO cloud system ID. */
  readonly highCloudPacks?: Partial<Record<UnifiedCloudHighPackId, UnifiedCloudHighPackAsset>>;
  /** Optional 2:1 equirectangular non-premultiplied RGBA8 global cloud state map (R=CL, G=CM, B=CH, A=convIndex). */
  readonly globalCloudMap?: UnifiedCloudWeatherSource;
  /** Optional Layer 1 hydrology/wind map matching `globalCloudMap` size (R=precipNorm, G=lwpNorm, B=windUNorm, A=windVNorm). */
  readonly globalWeatherLayer1?: UnifiedCloudWeatherSource;
}

/** Optional high-resolution nested regional weather domain composited into slices 2/3 of `ucGlobalCloudTex`. */
export interface UnifiedCloudRegionOverlay {
  readonly boundsDeg: readonly [number, number, number, number];
  readonly featherDeg: number;
  readonly layer0: UnifiedCloudWeatherSource;
  readonly layer1?: UnifiedCloudWeatherSource | undefined;
  /** Optional upper altitude (metres) where regional visibility smoothly fades from 0 -> 1 as camera descends. */
  readonly maxAltitudeMetres?: number | undefined;
  /** Preserve existing fade progress when replacing the same resident region during multi-timestep hot-switching. */
  readonly preserveFade?: boolean | undefined;
}

/** Optional startup hints used to specialize the initial pipelines while warming generic variants asynchronously. */
export interface UnifiedCloudCreateOptions {
  readonly initialSettings?: Partial<UnifiedCloudSettings>;
  readonly initialCameraHeightMetres?: number;
  /** Compile premultiplied Reverse-Z main-scene composite & FP32 over pipelines during initialization. */
  readonly enableSceneIntegration?: boolean;
}

interface PendingFrameState {
  active: boolean;
  mappedPosX: number;
  mappedPosY: number;
  mappedPosZ: number;
  readonly viewRot: Float64Array;
  readonly proj: Float64Array;
  lowActive: boolean;
  isTeacher: boolean;
  writeHist: 0 | 1;
  writeTeacher: 0 | 1;
  secondaryMoonSkipped: boolean;
  prevLastTimestampMs: number | undefined;
  prevDriftX: number;
  prevDriftY: number;
  prevDriftZ: number;
  prevUpdraftX: number;
  prevUpdraftY: number;
  prevUpdraftZ: number;
  prevMidDriftX: number;
  prevMidDriftY: number;
  prevMidDriftZ: number;
  prevHighDriftX: number;
  prevHighDriftY: number;
  prevHighDriftZ: number;
  prevHistValid: boolean;
  prevTeacherSamples: number;
  prevParamMorphHold: number;
  prevMotionHoldFrames: number;
  prevLastRadScale: number;
  prevHardResetKey: string;
  prevSoftParamKey: string;
  prevHasLightSig: boolean;
  readonly prevLightQ: Float64Array;
  prevHasTeacherDrift: boolean;
  readonly prevTeacherDriftQ: Float64Array;
  prevHasAtmoSig: boolean;
  readonly nextAtmoQ: Float64Array;
  prevRegionFadeProgress: number;
}

interface PreparedFrameEncode {
  targets: SizeTargets;
  atmoDirty: boolean;
  lowActive: boolean;
  localPannusPossible: boolean;
  runSkyShell: boolean;
  nearSlabActive: boolean;
  teacherPipeline: GPURenderPipeline | undefined;
  isTeacher: boolean;
  midAtlasId: CloudShellAtlasId | undefined;
  highAtlasId: CloudShellAtlasId | undefined;
  writeHist: 0 | 1;
  writeTeacher: 0 | 1;
  activeCompositePipeline: GPURenderPipeline | undefined;
}

interface CompositeSpecialization {
  readonly enableHigh: boolean;
  readonly enableNearSlab: boolean;
}

const PANNUS_GLOBAL_GRID_W = 360;
const PANNUS_GLOBAL_GRID_H = 180;
const PANNUS_REGION_GRID_W = 64;
const PANNUS_REGION_GRID_H = 64;
const PANNUS_RAIN_BYTE_MIN = 22;
const PANNUS_LWP_BYTE_MIN = 118;

/**
 * Build a conservative coarse occupancy mask flagging any cell where Layer 1 hydrology could activate
 * sub-cloud pannus (`rain > 0.086 || lwpNorm > 0.463`, strictly below shader thresholds 0.10 / 0.48).
 * Returns `null` for opaque `ImageBitmap` sources so callers fall back conservatively to `pannusPossible = true`.
 */
function buildPannusCoarseMask(
  source: UnifiedCloudWeatherSource | undefined,
  gridW: number,
  gridH: number
): Uint8Array | null | undefined {
  if (source === undefined || source.width < 2 || source.height < 2) {
    return undefined;
  }
  if (!('data' in source)) {
    return null;
  }
  const { width, height, data } = source;
  const mask = new Uint8Array(gridW * gridH);
  const invH = gridH / height;
  const invW = gridW / width;
  for (let y = 0; y < height; y++) {
    const gy = Math.min(gridH - 1, Math.floor(y * invH));
    const maskRow = gy * gridW;
    const rowBase = y * width * 4;
    for (let x = 0; x < width; x++) {
      const idx = rowBase + x * 4;
      if (data[idx]! > PANNUS_RAIN_BYTE_MIN || data[idx + 1]! > PANNUS_LWP_BYTE_MIN) {
        const gx = Math.min(gridW - 1, Math.floor(x * invW));
        mask[maskRow + gx] = 1;
      }
    }
  }
  return mask;
}

const HIGH_SLAB_FADE_METRES = 450.0;

function resolveStartupCompositeSpec(options?: UnifiedCloudCreateOptions): CompositeSpecialization {
  const init = options?.initialSettings;
  if (!init) {
    return { enableHigh: true, enableNearSlab: true };
  }
  const midEnabled = init.midCloudEnabled ?? true;
  const highEnabled = init.highCloudEnabled ?? true;
  const enableHigh = (init.enabled ?? true) && (midEnabled || highEnabled);
  if (!enableHigh) {
    return { enableHigh: false, enableNearSlab: false };
  }
  const camH = options?.initialCameraHeightMetres;
  const midAlt = init.midCloudAltitudeMetres ?? init.highWaveAltitudeMetres ?? 5400;
  const cirrusAlt = init.highCirrusAltitudeMetres ?? 9400;
  const enableNearSlab =
    camH === undefined ||
    (midEnabled && Math.abs(camH - midAlt) < HIGH_SLAB_FADE_METRES) ||
    (highEnabled && Math.abs(camH - cirrusAlt) < HIGH_SLAB_FADE_METRES);
  return { enableHigh: true, enableNearSlab };
}

function buildCompositeConstants(spec: CompositeSpecialization): Record<string, number> {
  return {
    UC_ENABLE_HIGH: spec.enableHigh ? 1 : 0,
    UC_ENABLE_HIGH_NEAR_SLAB: spec.enableNearSlab ? 1 : 0,
  };
}

export interface UnifiedCloudFrameCamera {
  /** Authoritative Float64 mapped observer position (metres on bottomRadius sphere). */
  readonly mappedPosition: readonly [number, number, number];
  /** Authoritative Float64 observer height above mapped bottomRadius (metres). */
  readonly heightMetres: number;
  /** Unit radial up vector at observer (Float64-derived). */
  readonly unitUp: readonly [number, number, number];
  /** Local ENU east and north unit vectors at observer. */
  readonly east: readonly [number, number, number];
  readonly north: readonly [number, number, number];
  /** Ellipsoid -> sphere mapping scale factors (bottomRadius / radii.xyz). */
  readonly mapScale: readonly [number, number, number];
  /** Column-major 4x4 camera projection (Reverse-Z perspective) and its inverse. */
  readonly projection: ArrayLike<number>;
  readonly inverseProjection: ArrayLike<number>;
  /** Column-major 4x4 view rotation (ECEF -> eye, translation zero) and its inverse. */
  readonly viewRotation: ArrayLike<number>;
  readonly inverseViewRotation: ArrayLike<number>;
  /** Angular footprint in radians per pixel. */
  readonly radiansPerPixel: number;
  /** Set true on teleport/preset jump to discard temporal history & Teacher accumulation immediately. */
  readonly cameraCut: boolean;
}

export interface UnifiedCloudFrameLight {
  readonly sunDirectionMapped: readonly [number, number, number];
  readonly sunColor: readonly [number, number, number];
  readonly sunLux: number;
  readonly moonDirectionMapped: readonly [number, number, number];
  readonly moonColor: readonly [number, number, number];
  readonly moonLux: number;
  readonly timeCut: boolean;
}

const UNIFORM_SHELLS_OFFSET = 264;
const UNIFORM_REGION_OFFSET = UNIFORM_SHELLS_OFFSET + CLOUD_SHELL_SLOT_COUNT * CLOUD_SHELL_UNIFORM_FLOATS;
const UNIFORM_FLOATS = UNIFORM_REGION_OFFSET + 8;
const UNIFORM_BYTES = UNIFORM_FLOATS * 4;
const AP_WIDTH = 64;
const AP_HEIGHT = 64;
const AP_DEPTH = 64;
const AP_MAX_DIST_KM = 96.0;
const SKY_VIEW_WIDTH = 128;
const SKY_VIEW_HEIGHT = 64;
const SHAPE_PERIOD_M = 1600.0;
const CURL_PERIOD_M = 1100.0;
const DETAIL_PERIOD_M = 230.0;
const WARP_PERIOD_M = 126000.0;
const VDB_CELL_M = 6800.0;
const VDB_WRAP_CELLS = 1024;
const MAX_RAY_DIST_M = 240000.0;
const TIMESTAMP_SLOTS = 3;
const TIMESTAMP_QUERIES = 14;
const LIGHT_SIG_FLOATS = 8;
const TEACHER_DRIFT_FLOATS = 7;
const ATMO_SIG_FLOATS = 30;

interface TimestampRingSlot {
  readonly querySet: GPUQuerySet;
  readonly resolveBuffer: GPUBuffer;
  readonly readBuffer: GPUBuffer;
  pending: boolean;
  mask: number;
  isScene: boolean;
  frameIndex: number;
  cpuEncodeMs: number;
  teacherSamples: number;
  secondaryMoonSkipped: boolean;
  marchPipelineLabel: string;
  atmoDirty: boolean;
}

interface SizeTargets {
  readonly width: number;
  readonly height: number;
  readonly lowWidth: number;
  readonly lowHeight: number;
  readonly shellWidth: number;
  readonly shellHeight: number;
  readonly quality: UnifiedCloudQuality;
  readonly marchColor: GPUTexture;
  readonly marchFront: GPUTexture;
  readonly marchColorView: GPUTextureView;
  readonly marchFrontView: GPUTextureView;
  readonly skyShellBack: GPUTexture;
  readonly skyShellFront: GPUTexture;
  readonly skyShellBackView: GPUTextureView;
  readonly skyShellFrontView: GPUTextureView;
  readonly histColor: readonly [GPUTexture, GPUTexture];
  readonly histFront: readonly [GPUTexture, GPUTexture];
  readonly histMeta: readonly [GPUTexture, GPUTexture];
  readonly histColorView: readonly [GPUTextureView, GPUTextureView];
  readonly histFrontView: readonly [GPUTextureView, GPUTextureView];
  readonly histMetaView: readonly [GPUTextureView, GPUTextureView];
  teacherAccum: readonly [GPUTexture, GPUTexture] | undefined;
  teacherAccumView: readonly [GPUTextureView, GPUTextureView] | undefined;
  readonly resolveGroups: readonly [GPUBindGroup, GPUBindGroup];
  teacherGroups: readonly [GPUBindGroup, GPUBindGroup] | undefined;
  readonly compositeRealtimeGroups: readonly [GPUBindGroup, GPUBindGroup] | undefined;
  readonly compositePrepassRealtimeGroups: readonly [GPUBindGroup, GPUBindGroup] | undefined;
  compositeTeacherGroups: readonly [GPUBindGroup, GPUBindGroup] | undefined;
  hdrScene: GPUTexture | undefined;
  hdrSceneView: GPUTextureView | undefined;
  readonly bloomMips: readonly GPUTexture[];
  readonly bloomViews: readonly GPUTextureView[];
  readonly bloomDownGroups: readonly GPUBindGroup[];
  readonly bloomUpGroups: readonly GPUBindGroup[];
  readonly presentGroup: GPUBindGroup | undefined;
}

function posFract64(value: number): number {
  const f = value - Math.floor(value);
  return f >= 1.0 ? 0.0 : f < 0.0 ? f + 1.0 : f;
}

function setVec4(d: Float32Array, offset: number, x: number, y: number, z: number, w: number): void {
  d[offset] = x;
  d[offset + 1] = y;
  d[offset + 2] = z;
  d[offset + 3] = w;
}

function arraysEqual(a: ArrayLike<number>, b: ArrayLike<number>, eps = 1e-7): boolean {
  for (let i = 0; i < a.length; i++) {
    if (Math.abs(a[i]! - b[i]!) > eps) {
      return false;
    }
  }
  return true;
}

function exactFloatArraysEqual(a: Float64Array, b: Float64Array): boolean {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function quantScale(value: number, scale: number): number {
  return Math.round(value * scale);
}

const PHASE_LUT_ENTRIES = 513;
const PHASE_LUT_BYTES = PHASE_LUT_ENTRIES * 16;

function buildCloudPhaseLutData(): Float32Array<ArrayBuffer> {
  const inv4Pi = 1.0 / (4.0 * Math.PI);
  const hg = (g: number, cosT: number): number => {
    const gg = g * g;
    const denom = Math.max(1e-6, 1.0 + gg - 2.0 * g * cosT);
    return (inv4Pi * (1.0 - gg)) / (denom * Math.sqrt(denom));
  };
  const draine = (cosT: number, g: number, alpha: number): number => {
    const gg = g * g;
    const denom = Math.max(1e-6, 1.0 + gg - 2.0 * g * cosT);
    return (
      ((1.0 - gg) * (1.0 + alpha * cosT * cosT)) /
      (4.0 * (1.0 + (alpha * (2.0 * gg + 1.0)) / 3.0) * Math.PI * denom * Math.sqrt(denom))
    );
  };
  const cloudPhase = (cosT: number, atten: number): number => {
    const fwd = hg(0.92 * atten, cosT);
    const dr = draine(cosT, 0.55567 * atten, 21.9955);
    const base = fwd + (dr - fwd) * 0.52;
    const back = hg(-0.34 * atten, cosT);
    return base + (back - base) * 0.18;
  };
  const data = new Float32Array(PHASE_LUT_ENTRIES * 4);
  const a1 = 0.48;
  const a2 = a1 * 0.48;
  const a3 = a2 * 0.48;
  const a4 = a3 * 0.48;
  for (let i = 0; i < PHASE_LUT_ENTRIES; i++) {
    const cosT = -1.0 + (2.0 * i) / (PHASE_LUT_ENTRIES - 1);
    const base = i * 4;
    data[base] = cloudPhase(cosT, a1);
    data[base + 1] = cloudPhase(cosT, a2);
    data[base + 2] = cloudPhase(cosT, a3);
    data[base + 3] = cloudPhase(cosT, a4);
  }
  return data;
}

/**
 * Isolated Phase-A unified single-layer volumetric cloud & standard atmosphere renderer.
 * Runs exclusively inside a Scene Worker with a single GPUCommandEncoder and queue.submit per frame.
 */
export class UnifiedCloudRenderer {
  readonly timestampsSupported: boolean;
  readonly bottomRadiusMetres: number;
  readonly atmosphereHeightMetres: number;

  private readonly _resolvedAtmo = resolveAtmosphereParameters('standardEarth');
  private readonly _uniformData = new Float32Array(UNIFORM_FLOATS);
  private readonly _textures = new Set<GPUTexture>();
  private readonly _buffers = new Set<GPUBuffer>();
  private readonly _querySets = new Set<GPUQuerySet>();
  private readonly _tsRing: TimestampRingSlot[] = [];
  private _tsCursor = 0;

  private _uniformBuffer!: GPUBuffer;
  private _phaseLutBuffer!: GPUBuffer;
  private _repeatSampler!: GPUSampler;
  private _clampSampler!: GPUSampler;
  private _equirectSampler!: GPUSampler;

  private _transmittanceTex!: GPUTexture;
  private _multiScatterTex!: GPUTexture;
  private _skyIrradianceTex!: GPUTexture;
  private _skyViewTex!: GPUTexture;
  private _aerialTex!: GPUTexture;
  private _globalCloudTex!: GPUTexture;
  private _globalCloudView!: GPUTextureView;
  private _defaultHighTex!: GPUTexture;
  private _defaultHighView!: GPUTextureView;
  private _hasGlobalCloudMap = false;
  private _hasGlobalWeatherLayer1 = false;
  private _globalBaseWidth = 1;
  private _globalBaseHeight = 1;
  private _globalRegionBounds: [number, number, number, number] = [0, 0, 0, 0];
  private _globalRegionMeta: [number, number, number, number] = [0, 0, 0, 0];
  private _regionMaxAltMetres = 2_800_000;
  private _regionFadeProgress = 1;

  private _sharedGroup!: GPUBindGroup;
  private _emptyGroup!: GPUBindGroup;
  private _materialLayout!: GPUBindGroupLayout;
  private _compositeMaterialLayout!: GPUBindGroupLayout;
  private _compositePrepassMaterialLayout!: GPUBindGroupLayout;
  private _baseMaterialEntries: GPUBindGroupEntry[] = [];
  private _compositeBaseMaterialEntries: GPUBindGroupEntry[] = [];
  private _compositePrepassBaseMaterialEntries: GPUBindGroupEntry[] = [];
  private readonly _compositePrepassMaterialPairGroups = new Map<string, GPUBindGroup>();
  private readonly _highPackTextures = new Map<CloudShellAtlasId, GPUTexture>();
  private readonly _highPackViews = new Map<CloudShellAtlasId, GPUTextureView>();
  private readonly _materialPairGroups = new Map<string, GPUBindGroup>();
  private readonly _compositeMaterialPairGroups = new Map<string, GPUBindGroup>();
  private readonly _highPackMeta = new Map<CloudShellAtlasId, CloudShellAtlasMeta>();
  private _atmoComputeMaterialGroup!: GPUBindGroup;
  private _atmoComputeOutGroup!: GPUBindGroup;

  private _mipLayout!: GPUBindGroupLayout;
  private _mipPipeline!: GPURenderPipeline;
  private _stretchBlitPipeline!: GPURenderPipeline;
  private _resolveLayout!: GPUBindGroupLayout;
  private _teacherLayout!: GPUBindGroupLayout;
  private _compositeLayout: GPUBindGroupLayout | undefined;
  private _compositePrepassLayout: GPUBindGroupLayout | undefined;
  private _sceneCompositeLayout: GPUBindGroupLayout | undefined;
  private _sceneCompositePrepassLayout: GPUBindGroupLayout | undefined;
  private _sceneOverLayout: GPUBindGroupLayout | undefined;
  private _bloomSrcLayout: GPUBindGroupLayout | undefined;
  private _presentLayout: GPUBindGroupLayout | undefined;

  private _sceneIntegration = false;
  private _sceneTimingEnabled = false;
  private _pendingSceneTsSlot: TimestampRingSlot | undefined;
  private _sceneTimingLogCount = 0;
  private _vertexModule!: GPUShaderModule;
  private _marchModule!: GPUShaderModule;
  private _marchPipeLayout!: GPUPipelineLayout;
  private _compositeModule: GPUShaderModule | undefined;
  private _compositePipeLayout: GPUPipelineLayout | undefined;
  private _teacherPipeLayout!: GPUPipelineLayout;
  private _skyViewPipeline!: GPUComputePipeline;
  private _aerialPipeline!: GPUComputePipeline;
  private _marchPipeline: GPURenderPipeline | undefined;
  private _marchPipelineNoVdb: GPURenderPipeline | undefined;
  private _marchDayVdbPipeline: GPURenderPipeline | undefined;
  private _marchDayVdbNoHighPipeline: GPURenderPipeline | undefined;
  private _marchDayAnalyticPipeline: GPURenderPipeline | undefined;
  private _marchDayGlobalPipeline: GPURenderPipeline | undefined;
  private _marchDayGlobalNoPannusPipeline: GPURenderPipeline | undefined;
  private _marchDayDrivenDeckPipeline: GPURenderPipeline | undefined;
  private _marchDayDrivenDeckNoPannusPipeline: GPURenderPipeline | undefined;
  private _marchDayDrivenDeckNoHighPipeline: GPURenderPipeline | undefined;
  private _marchDayDrivenDeckNoPannusNoHighPipeline: GPURenderPipeline | undefined;
  private _marchDayHighAltGlobalPipeline: GPURenderPipeline | undefined;
  private _marchDayHighAltDrivenDeckPipeline: GPURenderPipeline | undefined;
  private _marchDayHumilisGlobalPipeline: GPURenderPipeline | undefined;
  private _marchDayHumilisAnalyticNoHighPipeline: GPURenderPipeline | undefined;
  private _marchLowAnalyticPipeline: GPURenderPipeline | undefined;
  private _marchLowGlobalPipeline: GPURenderPipeline | undefined;
  private _marchLowDrivenDeckPipeline: GPURenderPipeline | undefined;
  private _marchNightPipeline: GPURenderPipeline | undefined;
  private _marchLowNightPipeline: GPURenderPipeline | undefined;
  private _marchWarmupPromise: Promise<void> | undefined;
  private _resolvePipeline!: GPURenderPipeline;
  private _resolveStationaryPipeline: GPURenderPipeline | undefined;
  private _resolveMovingPipeline: GPURenderPipeline | undefined;
  private _teacherPipeline: GPURenderPipeline | undefined;
  private _teacherCompilePromise: Promise<void> | undefined;
  private _compositeSpec: CompositeSpecialization = { enableHigh: true, enableNearSlab: true };
  private _compositeStartupPipeline: GPURenderPipeline | undefined;
  private _compositeFullPipeline: GPURenderPipeline | undefined;
  private _compositeFullWarmupPromise: Promise<void> | undefined;
  private _skyShellPipeline: GPURenderPipeline | undefined;
  private _skyShellNoSlabPipeline: GPURenderPipeline | undefined;
  private _skyShellDayNoSlabPipeline: GPURenderPipeline | undefined;
  private _compositePrepassPipeline: GPURenderPipeline | undefined;
  private _sceneCompositePipeline: GPURenderPipeline | undefined;
  private _sceneSkyShellPipeline: GPURenderPipeline | undefined;
  private _sceneSkyShellNoSlabPipeline: GPURenderPipeline | undefined;
  private _sceneSkyShellDayNoSlabPipeline: GPURenderPipeline | undefined;
  private _sceneCompositePrepassPipeline: GPURenderPipeline | undefined;
  private _sceneCompositePrepassLowAltPipeline: GPURenderPipeline | undefined;
  private _sceneCompositePrepassOrbitOnlyPipeline: GPURenderPipeline | undefined;
  private _sceneOverPipeline: GPURenderPipeline | undefined;
  private _sceneCompositeDepthView: GPUTextureView | undefined;
  private _sceneCompositeRealtimeGroups: [GPUBindGroup | undefined, GPUBindGroup | undefined] = [
    undefined,
    undefined,
  ];
  // 2-slot ping-pong cache keyed by sourceColorView so double-buffered commonHdr targets never recreate bind groups.
  private _scenePrepassSourceViews: [GPUTextureView | undefined, GPUTextureView | undefined] = [
    undefined,
    undefined,
  ];
  private _scenePrepassGroups: [
    [GPUBindGroup | undefined, GPUBindGroup | undefined],
    [GPUBindGroup | undefined, GPUBindGroup | undefined],
  ] = [
    [undefined, undefined],
    [undefined, undefined],
  ];
  private _scenePrepassNextSlot: 0 | 1 = 0;
  private _sceneCompositeTeacherGroups: [GPUBindGroup | undefined, GPUBindGroup | undefined] = [
    undefined,
    undefined,
  ];
  private _sceneOverSourceView: GPUTextureView | undefined;
  private _sceneOverGroup: GPUBindGroup | undefined;
  private _bloomPrefilterPipeline: GPURenderPipeline | undefined;
  private _bloomDownPipeline: GPURenderPipeline | undefined;
  private _bloomUpPipeline: GPURenderPipeline | undefined;
  private _presentPipeline: GPURenderPipeline | undefined;

  private _targets: SizeTargets | undefined;
  private _histIndex: 0 | 1 = 0;
  private _histValid = false;
  private _hasPrevPose = false;
  private _teacherIndex: 0 | 1 = 0;
  private _teacherSamples = 0;
  private _phase = 0;
  private _frameIndex = 0;
  private _prevSubmitTime = 0;
  private _fpsEma = 0;
  private _driftMetresX = 0;
  private _driftMetresY = 0;
  private _driftMetresZ = 0;
  private _updraftMetresX = 0;
  private _updraftMetresY = 0;
  private _updraftMetresZ = 0;
  private _prevDriftMetresX = 0;
  private _prevDriftMetresY = 0;
  private _prevDriftMetresZ = 0;
  private _midDriftX = 0;
  private _midDriftY = 0;
  private _midDriftZ = 0;
  private _highDriftX = 0;
  private _highDriftY = 0;
  private _highDriftZ = 0;
  private _globalPannusMask: Uint8Array | null | undefined;
  private _regionPannusMask: Uint8Array | null | undefined;
  private _regionPannusBoundsDeg: readonly [number, number, number, number] | undefined;
  private _lastTimestampMs: number | undefined;
  private _destroyed = false;

  private _prevMappedPos: [number, number, number] = [0, 0, 0];
  private _prevViewRot = new Float64Array(16);
  private _prevProj = new Float64Array(16);
  private _prevHasAtmoSig = false;
  private readonly _prevAtmoQ = new Float64Array(ATMO_SIG_FLOATS);
  private readonly _currAtmoQ = new Float64Array(ATMO_SIG_FLOATS);
  private _prevHardResetKey = '';
  private _prevSoftParamKey = '';
  private _cachedSettingsRef: UnifiedCloudSettings | undefined;
  private _cachedHardResetKey = '';
  private _cachedSoftParamKey = '';
  private _prevHasLightSig = false;
  private readonly _prevLightQ = new Float64Array(LIGHT_SIG_FLOATS);
  private readonly _currLightQ = new Float64Array(LIGHT_SIG_FLOATS);
  private _prevHasTeacherDrift = false;
  private readonly _prevTeacherDriftQ = new Float64Array(TEACHER_DRIFT_FLOATS);
  private readonly _currTeacherDriftQ = new Float64Array(TEACHER_DRIFT_FLOATS);
  private _paramMorphHold = 0;
  private _motionHoldFrames = 0;
  private _lastRadScale = -1;
  private _hasVdbAtlas = false;
  private _timingListeners: Array<(snap: UnifiedCloudTimingSnapshot) => void> = [];
  private _latestTiming: UnifiedCloudTimingSnapshot;
  private _preparedFrameScratch: PreparedFrameEncode | undefined;
  private readonly _pendingCommit: PendingFrameState = {
    active: false,
    mappedPosX: 0,
    mappedPosY: 0,
    mappedPosZ: 0,
    viewRot: new Float64Array(16),
    proj: new Float64Array(16),
    lowActive: false,
    isTeacher: false,
    writeHist: 0,
    writeTeacher: 0,
    secondaryMoonSkipped: false,
    prevLastTimestampMs: undefined,
    prevDriftX: 0,
    prevDriftY: 0,
    prevDriftZ: 0,
    prevUpdraftX: 0,
    prevUpdraftY: 0,
    prevUpdraftZ: 0,
    prevMidDriftX: 0,
    prevMidDriftY: 0,
    prevMidDriftZ: 0,
    prevHighDriftX: 0,
    prevHighDriftY: 0,
    prevHighDriftZ: 0,
    prevHistValid: false,
    prevTeacherSamples: 0,
    prevParamMorphHold: 0,
    prevMotionHoldFrames: 0,
    prevLastRadScale: -1,
    prevHardResetKey: '',
    prevSoftParamKey: '',
    prevHasLightSig: false,
    prevLightQ: new Float64Array(LIGHT_SIG_FLOATS),
    prevHasTeacherDrift: false,
    prevTeacherDriftQ: new Float64Array(TEACHER_DRIFT_FLOATS),
    prevHasAtmoSig: false,
    nextAtmoQ: new Float64Array(ATMO_SIG_FLOATS),
    prevRegionFadeProgress: 1,
  };

  private constructor(
    readonly device: GPUDevice,
    readonly presentationFormat: GPUTextureFormat
  ) {
    this.timestampsSupported = device.features.has('timestamp-query');
    this.bottomRadiusMetres = this._resolvedAtmo.parameters.bottomRadius;
    this.atmosphereHeightMetres = this._resolvedAtmo.parameters.atmosphereHeight;
    this._latestTiming = Object.freeze({
      timestampsSupported: this.timestampsSupported,
      frameIndex: 0,
      submitFps: 0,
      cpuEncodeMs: 0,
      atmosphereViewMs: 0,
      cloudMarchMs: 0,
      cloudResolveMs: 0,
      compositeMs: 0,
      cloudTotalMs: 0,
      teacherPassMs: 0,
      teacherSamples: 0,
      totalGpuSpanMs: 0,
      secondaryMoonSkipped: false,
    });
  }

  static async create(
    device: GPUDevice,
    presentationFormat: GPUTextureFormat,
    assets: UnifiedCloudAssetBundle | Promise<UnifiedCloudAssetBundle>,
    options?: UnifiedCloudCreateOptions
  ): Promise<UnifiedCloudRenderer> {
    const renderer = new UnifiedCloudRenderer(device, presentationFormat);
    try {
      await renderer._initialize(assets, options);
      return renderer;
    } catch (error) {
      renderer.destroy();
      throw error;
    }
  }

  /** Whether the specified stratified curved-shell atlas has already been uploaded to the GPU. */
  hasShellAtlas(id: CloudShellAtlasId): boolean {
    return this._highPackTextures.has(id);
  }

  /** Upload a 2048^2 curved-shell cloud atlas lazily and invalidate cached slot-pair bind groups. */
  registerShellAtlas(id: CloudShellAtlasId, pack: UnifiedCloudHighPackAsset): void {
    this.registerHighCloudPack(id, pack);
  }

  /** Whether the specified high-altitude cloud atlas pack has already been uploaded to the GPU. */
  hasHighCloudPack(id: UnifiedCloudHighPackId): boolean {
    return this._highPackTextures.has(id);
  }

  /** Whether the 2:1 global equirectangular satellite cloud map has already been uploaded to the GPU. */
  hasGlobalCloudMap(): boolean {
    return this._hasGlobalCloudMap;
  }

  /** Whether Layer 1 global hydrology/wind state (precip, LWP, windU, windV) is currently resident. */
  hasGlobalWeatherLayer1(): boolean {
    return this._hasGlobalWeatherLayer1;
  }

  /** Whether a high-resolution nested weather region overlay is currently resident in slices 2/3. */
  hasGlobalWeatherRegion(): boolean {
    return this._globalRegionMeta[0] > 0.5;
  }

  /**
   * Mount or release a high-resolution nested regional weather overlay in slices 2/3 of `ucGlobalCloudTex`
   * without adding shader texture bindings. Existing global slices (0/1) move GPU-to-GPU across all mip levels.
   * Passing `undefined` compacts the backing array back to 2 layers immediately to free VRAM.
   */
  setGlobalWeatherRegion(region: UnifiedCloudRegionOverlay | undefined): void {
    if (this._destroyed || !this._hasGlobalCloudMap) {
      return;
    }
    const prev = this._globalCloudTex;
    const baseW = Math.max(2, this._globalBaseWidth);
    const baseH = Math.max(2, this._globalBaseHeight);
    const copyGlobalLayers = this._hasGlobalWeatherLayer1 ? 2 : 1;

    if (region === undefined) {
      this._globalRegionMeta[0] = 0;
      this._globalRegionMeta[1] = 0;
      this._regionFadeProgress = 0;
      this._regionPannusMask = undefined;
      this._regionPannusBoundsDeg = undefined;
      if (prev.depthOrArrayLayers <= 2 && prev.width === baseW && prev.height === baseH) {
        return;
      }
      const compactMips = 1 + Math.floor(Math.log2(Math.max(baseW, baseH)));
      const compact = this._trackTexture({
        label: 'ucGlobalCloud',
        size: [baseW, baseH, 2],
        format: 'rgba8unorm',
        mipLevelCount: compactMips,
        usage:
          GPUTextureUsage.COPY_SRC |
          GPUTextureUsage.COPY_DST |
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.RENDER_ATTACHMENT,
      });
      const enc = this.device.createCommandEncoder({ label: 'ucGlobalRegionCompact' });
      this._transferGlobalSlices(enc, prev, compact, copyGlobalLayers);
      this.device.queue.submit([enc.finish()]);
      this._globalCloudTex = compact;
      this._globalCloudView = compact.createView({
        dimension: '2d-array',
        baseArrayLayer: 0,
        arrayLayerCount: 2,
      });
      this._clearMaterialPairGroups();
      this._releaseTexture(prev);
      this._histValid = false;
      return;
    }

    const [westDeg, southDeg, eastDeg, northDeg] = region.boundsDeg;
    if (westDeg >= eastDeg || southDeg >= northDeg) {
      throw new RangeError('Unified cloud region boundsDeg must satisfy west < east and south < north.');
    }
    if (region.layer0.width < 2 || region.layer0.height < 2) {
      throw new RangeError('Unified cloud region layer0 source must be at least 2x2.');
    }
    const hasRegionL1 = region.layer1 !== undefined && region.layer1.width >= 2 && region.layer1.height >= 2;
    const totalLayers = hasRegionL1 ? 4 : 3;
    // Preserve native sharpness of high-resolution regional nests (e.g. 2.5 km HRRR) up to 4096x2048.
    const nextW = Math.min(4096, Math.max(baseW, region.layer0.width));
    const nextH = Math.min(2048, Math.max(baseH, region.layer0.height));
    const mipLevelCount = 1 + Math.floor(Math.log2(Math.max(nextW, nextH)));
    const next = this._trackTexture({
      label: 'ucGlobalCloudWithRegion',
      size: [nextW, nextH, totalLayers],
      format: 'rgba8unorm',
      mipLevelCount,
      usage:
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });
    const staging0 = this._uploadStagingWeather2D(region.layer0, 'ucRegionL0Stage');
    const staging1 = hasRegionL1
      ? this._uploadStagingWeather2D(region.layer1!, 'ucRegionL1Stage')
      : undefined;
    try {
      const enc = this.device.createCommandEncoder({ label: 'ucGlobalRegionMount' });
      this._transferGlobalSlices(enc, prev, next, copyGlobalLayers);
      this._blitIntoArraySlice(enc, staging0.createView(), next, 2, this._clampSampler, 0, true);
      this._encodeSliceMips(enc, next, 2, this._clampSampler);
      if (staging1 !== undefined) {
        this._blitIntoArraySlice(enc, staging1.createView(), next, 3, this._clampSampler, 0, true);
        this._encodeSliceMips(enc, next, 3, this._clampSampler);
      }
      this.device.queue.submit([enc.finish()]);
    } finally {
      staging0.destroy();
      staging1?.destroy();
    }

    const degToRad = Math.PI / 180;
    const lonSpanDeg = eastDeg - westDeg;
    const latSpanDeg = northDeg - southDeg;
    const featherDeg = Math.max(0, region.featherDeg);
    this._globalRegionBounds = [
      westDeg * degToRad,
      southDeg * degToRad,
      1 / (lonSpanDeg * degToRad),
      1 / (latSpanDeg * degToRad),
    ];
    const wasMounted = this._globalRegionMeta[0] > 0.5;
    this._globalRegionMeta = [
      1,
      hasRegionL1 ? 1 : 0,
      Math.min(0.49, featherDeg / lonSpanDeg),
      Math.min(0.49, featherDeg / latSpanDeg),
    ];
    this._regionMaxAltMetres =
      region.maxAltitudeMetres !== undefined && region.maxAltitudeMetres > 0
        ? region.maxAltitudeMetres
        : 2_800_000;
    // Start smoothly from 0 on fresh mount unless preserving fade across a same-region timestep hot-switch.
    if (!region.preserveFade || !wasMounted) {
      this._regionFadeProgress = 0;
    }
    this._regionPannusMask = hasRegionL1
      ? buildPannusCoarseMask(region.layer1, PANNUS_REGION_GRID_W, PANNUS_REGION_GRID_H)
      : undefined;
    this._regionPannusBoundsDeg = hasRegionL1 ? [westDeg, southDeg, eastDeg, northDeg] : undefined;
    this._globalCloudTex = next;
    this._globalCloudView = next.createView({
      dimension: '2d-array',
      baseArrayLayer: 0,
      arrayLayerCount: totalLayers,
    });
    this._clearMaterialPairGroups();
    this._releaseTexture(prev);
    // Only invalidate temporal history when directly replacing an already-visible region;
    // fresh mounts fade continuously from visibility 0 -> 1 without a 1-frame flash.
    if (wasMounted && region.preserveFade) {
      this._histValid = false;
    }
  }

  /** Upload or hot-swap a 2:1 equirectangular non-premultiplied RGBA8 global weather state pair (Layer 0 + optional Layer 1). */
  registerGlobalCloudMap(layer0: UnifiedCloudWeatherSource, layer1?: UnifiedCloudWeatherSource): void {
    if (this._destroyed || layer0.width <= 1 || layer0.height <= 1) {
      return;
    }
    const { tex, hasLayer1 } = this._uploadGlobalCloudArray(layer0, layer1, 'ucGlobalCloud');
    this._generateMipmaps([tex], this._equirectSampler, hasLayer1 ? 2 : 1);
    const prev = this._globalCloudTex;
    this._globalCloudTex = tex;
    this._globalCloudView = tex.createView({ dimension: '2d-array', baseArrayLayer: 0, arrayLayerCount: 2 });
    this._hasGlobalCloudMap = true;
    this._hasGlobalWeatherLayer1 = hasLayer1;
    this._globalPannusMask = hasLayer1
      ? buildPannusCoarseMask(layer1, PANNUS_GLOBAL_GRID_W, PANNUS_GLOBAL_GRID_H)
      : undefined;
    this._regionPannusMask = undefined;
    this._regionPannusBoundsDeg = undefined;
    this._globalBaseWidth = tex.width;
    this._globalBaseHeight = tex.height;
    this._globalRegionMeta[0] = 0;
    this._globalRegionMeta[1] = 0;
    this._clearMaterialPairGroups();
    if (prev) {
      this._releaseTexture(prev);
    }
    this._histValid = false;
  }

  /** Upload a 2048^2 high-altitude cloud pack lazily, generate its mip chain, and bind it without stalling startup. */
  registerHighCloudPack(id: UnifiedCloudHighPackId, pack: UnifiedCloudHighPackAsset): void {
    if (this._destroyed || pack.bitmap.width <= 1 || pack.bitmap.height <= 1) {
      return;
    }
    const tex = this._setHighCloudPackTexture(id, pack);
    this._generateMipmaps([tex]);
    this._clearMaterialPairGroups();
  }

  /** Wait for any in-flight background pipeline variant required by `settings` and `cameraHeightMetres`. */
  async ensureVariantsReady(settings: UnifiedCloudSettings, cameraHeightMetres: number): Promise<void> {
    if (this._destroyed) {
      return;
    }
    const pending: Promise<void>[] = [];
    if (settings.enabled && settings.lowCloudEnabled) {
      const needVdb = this._hasVdbAtlas && settings.vdbBlendWeight > 0.001;
      if (
        ((needVdb && !this._marchPipeline) || (!needVdb && !this._marchPipelineNoVdb)) &&
        this._marchWarmupPromise
      ) {
        pending.push(this._marchWarmupPromise);
      }
    }
    const wantAnyShell = settings.enabled && (settings.midCloudEnabled || settings.highCloudEnabled);
    if (wantAnyShell) {
      const matches = this._matchesStartupComposite(
        true,
        cameraHeightMetres,
        settings.midCloudEnabled ? settings.midCloudAltitudeMetres : undefined,
        settings.highCloudEnabled ? settings.highCirrusAltitudeMetres : undefined
      );
      if (!matches && !this._compositeFullPipeline && this._compositeFullWarmupPromise) {
        pending.push(this._compositeFullWarmupPromise);
      }
    }
    if (pending.length > 0) {
      await Promise.all(pending);
    }
  }

  get latestTiming(): UnifiedCloudTimingSnapshot {
    return this._latestTiming;
  }

  /** Enable or disable optional GPU pass timestamp queries on main-scene {@link encodeSceneClouds} frames. */
  setSceneTimingEnabled(enabled: boolean): void {
    this._sceneTimingEnabled = enabled;
  }

  /** Completed full-resolution Monte Carlo SPP across all 4x4 progressive tiles. */
  get teacherSampleCount(): number {
    return Math.floor(this._teacherSamples / 16);
  }

  /** Number of currently tracked live GPU allocations (must reach 0 after destroy). */
  liveResourceCount(): number {
    return this._textures.size + this._buffers.size + this._querySets.size;
  }

  addTimingListener(listener: (snap: UnifiedCloudTimingSnapshot) => void): () => void {
    this._timingListeners.push(listener);
    return () => {
      const idx = this._timingListeners.indexOf(listener);
      if (idx >= 0) {
        this._timingListeners.splice(idx, 1);
      }
    };
  }

  invalidateHistory(): void {
    this._histValid = false;
    this._teacherSamples = 0;
  }

  private _trackTexture(desc: GPUTextureDescriptor): GPUTexture {
    const tex = this.device.createTexture(desc);
    this._textures.add(tex);
    return tex;
  }

  private _releaseTexture(tex: GPUTexture | undefined): void {
    if (tex && this._textures.delete(tex)) {
      tex.destroy();
    }
  }

  private _trackBuffer(desc: GPUBufferDescriptor): GPUBuffer {
    const buf = this.device.createBuffer(desc);
    this._buffers.add(buf);
    return buf;
  }

  private _releaseBuffer(buf: GPUBuffer | undefined): void {
    if (buf && this._buffers.delete(buf)) {
      buf.destroy();
    }
  }

  private async _initialize(
    assetsOrPromise: UnifiedCloudAssetBundle | Promise<UnifiedCloudAssetBundle>,
    options?: UnifiedCloudCreateOptions
  ): Promise<void> {
    const dev = this.device;
    const assetsPromise = Promise.resolve(assetsOrPromise);

    this._uniformBuffer = this._trackBuffer({
      label: 'UnifiedCloudUniforms',
      size: UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._phaseLutBuffer = this._trackBuffer({
      label: 'UnifiedCloudPhaseLut',
      size: PHASE_LUT_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    dev.queue.writeBuffer(this._phaseLutBuffer, 0, buildCloudPhaseLutData());

    this._repeatSampler = dev.createSampler({
      label: 'UnifiedCloudRepeatLinear',
      addressModeU: 'repeat',
      addressModeV: 'repeat',
      addressModeW: 'repeat',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
    });

    this._clampSampler = dev.createSampler({
      label: 'UnifiedCloudClampLinear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      addressModeW: 'clamp-to-edge',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
    });

    this._equirectSampler = dev.createSampler({
      label: 'UnifiedCloudEquirectMip',
      addressModeU: 'repeat',
      addressModeV: 'clamp-to-edge',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
    });

    // Dedicated tiny fullscreen vertex module compiled ONCE and shared across all render passes.
    const vertexModule = dev.createShaderModule({ label: 'ucVertex', code: vertexCode });
    this._vertexModule = vertexModule;
    const bloomVertexModule = dev.createShaderModule({
      label: 'ucBloomVertex',
      code: fullscreenTriangleUvVertexCode,
    });
    const mipModule = dev.createShaderModule({ label: 'ucMipBlit', code: mipBlitCode });
    const detailBakeModule = dev.createShaderModule({ label: 'ucDetailBake', code: detailBakeCode });
    const heroBakeModule = dev.createShaderModule({ label: 'ucHeroBake', code: heroBakeCode });

    const stdQuality = atmosphereQualities.standard;
    this._transmittanceTex = this._trackTexture({
      label: 'ucAtmoTransmittance',
      size: [stdQuality.transmittance[0], stdQuality.transmittance[1]],
      format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    this._multiScatterTex = this._trackTexture({
      label: 'ucAtmoMultiScatter',
      size: [stdQuality.multipleScattering[0], stdQuality.multipleScattering[1]],
      format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    this._skyIrradianceTex = this._trackTexture({
      label: 'ucAtmoSkyIrradiance',
      size: [32, 16],
      format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    this._skyViewTex = this._trackTexture({
      label: 'ucAtmoSkyView',
      size: [SKY_VIEW_WIDTH, SKY_VIEW_HEIGHT],
      format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    this._aerialTex = this._trackTexture({
      label: 'ucAtmoAerialPerspective',
      size: [AP_WIDTH, AP_HEIGHT, AP_DEPTH],
      dimension: '3d',
      format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });

    this._mipLayout = dev.createBindGroupLayout({
      label: 'ucMipLayout',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        {
          binding: 1,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d' },
        },
      ],
    });
    // Start atmosphere LUT baking, mip pipeline compilation, and asset fetching concurrently with main pipelines.
    const atmoBakePromise = this._bakeAtmosphereLuts();
    const mipPipeLayout = dev.createPipelineLayout({ bindGroupLayouts: [this._mipLayout] });
    const mipPipePromise = dev.createRenderPipelineAsync({
      label: 'ucMipBlitPipeline',
      layout: mipPipeLayout,
      vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
      fragment: { module: mipModule, entryPoint: 'ucMipBlitMain', targets: [{ format: 'rgba8unorm' }] },
      primitive: { topology: 'triangle-list' },
    });
    const stretchBlitPipePromise = dev.createRenderPipelineAsync({
      label: 'ucStretchBlitPipeline',
      layout: mipPipeLayout,
      vertex: { module: bloomVertexModule, entryPoint: 'mzFullscreenUvVertexMain' },
      fragment: { module: mipModule, entryPoint: 'ucStretchBlitMain', targets: [{ format: 'rgba8unorm' }] },
      primitive: { topology: 'triangle-list' },
    });
    const detailBakeLayout = dev.createBindGroupLayout({
      label: 'ucDetailBakeLayout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: 'float', viewDimension: '3d' },
        },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
        {
          binding: 2,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '3d' },
        },
      ],
    });
    const detailMipLayout = dev.createBindGroupLayout({
      label: 'ucDetailMipLayout',
      entries: [
        {
          binding: 3,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: 'float', viewDimension: '3d' },
        },
        {
          binding: 4,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '3d' },
        },
      ],
    });
    const detailBakePipePromise = dev.createComputePipelineAsync({
      label: 'ucDetailBakePipeline',
      layout: dev.createPipelineLayout({ bindGroupLayouts: [detailBakeLayout] }),
      compute: { module: detailBakeModule, entryPoint: 'ucBakeDetailVolumeMain' },
    });
    const detailMipPipePromise = dev.createComputePipelineAsync({
      label: 'ucDetailMipPipeline',
      layout: dev.createPipelineLayout({ bindGroupLayouts: [detailMipLayout] }),
      compute: { module: detailBakeModule, entryPoint: 'ucDetailMipDownsampleMain' },
    });
    const heroBakeDensityLayout = dev.createBindGroupLayout({
      label: 'ucHeroBakeDensityLayout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: 'float', viewDimension: '3d' },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: 'float', viewDimension: '3d' },
        },
        {
          binding: 2,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: 'float', viewDimension: '3d' },
        },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
        {
          binding: 5,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '3d' },
        },
      ],
    });
    const heroBakeAoLayout = dev.createBindGroupLayout({
      label: 'ucHeroBakeAoLayout',
      entries: [
        { binding: 4, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
        {
          binding: 6,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: 'float', viewDimension: '3d' },
        },
        {
          binding: 7,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '3d' },
        },
      ],
    });
    const heroBakeDensityPipePromise = dev.createComputePipelineAsync({
      label: 'ucHeroBakeDensityPipeline',
      layout: dev.createPipelineLayout({ bindGroupLayouts: [heroBakeDensityLayout] }),
      compute: { module: heroBakeModule, entryPoint: 'ucHeroBakeDensityMain' },
    });
    const heroBakeAoPipePromise = dev.createComputePipelineAsync({
      label: 'ucHeroBakeAoPipeline',
      layout: dev.createPipelineLayout({ bindGroupLayouts: [heroBakeAoLayout] }),
      compute: { module: heroBakeModule, entryPoint: 'ucHeroBakeAoMain' },
    });

    // Compile all shader modules and create startup-critical pipelines in parallel with asset decode & LUT bake.
    const sharedLayout = dev.createBindGroupLayout({
      label: 'ucSharedLayout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE,
          buffer: { type: 'uniform', minBindingSize: UNIFORM_BYTES },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE,
          sampler: { type: 'filtering' },
        },
        {
          binding: 2,
          visibility: GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE,
          sampler: { type: 'filtering' },
        },
        {
          binding: 3,
          visibility: GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE,
          buffer: { type: 'uniform', minBindingSize: PHASE_LUT_BYTES },
        },
      ],
    });

    const materialLayoutEntries: GPUBindGroupLayoutEntry[] = [
      {
        binding: 0,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float', viewDimension: '2d' },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float', viewDimension: '2d' },
      },
      {
        binding: 2,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float', viewDimension: '3d' },
      },
      {
        binding: 3,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float', viewDimension: '3d' },
      },
      {
        binding: 4,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float', viewDimension: '3d' },
      },
      {
        binding: 5,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float', viewDimension: '3d' },
      },
      {
        binding: 6,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float', viewDimension: '3d' },
      },
      {
        binding: 7,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float', viewDimension: '2d' },
      },
      {
        binding: 8,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float', viewDimension: '2d' },
      },
      {
        binding: 9,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float', viewDimension: '2d' },
      },
      {
        binding: 10,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float', viewDimension: '2d' },
      },
      {
        binding: 11,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float', viewDimension: '3d' },
      },
      {
        binding: 12,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float', viewDimension: '2d' },
      },
      {
        binding: 13,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float', viewDimension: '2d-array' },
      },
      {
        binding: 14,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float', viewDimension: '2d' },
      },
    ];
    const materialLayout = dev.createBindGroupLayout({
      label: 'ucMaterialLayout',
      entries: materialLayoutEntries,
    });
    // Omit ucDetailTex (3) and ucVdbAtlasTex (6) unused by composite so group1(13) + group2(3) = 16 <= WebGPU base limit 16.
    const compositeMaterialLayout = dev.createBindGroupLayout({
      label: 'ucCompositeMaterialLayout',
      entries: materialLayoutEntries.filter((e) => e.binding !== 3 && e.binding !== 6),
    });
    // Prepass final composite omits 3D noise textures (2,3,4,5,6) while retaining high-atlas (12,14) for ground shadow -> group1(10) + group2(5) = 15 <= 16.
    const prepassMatBindings = new Set([0, 1, 7, 8, 9, 10, 11, 12, 13, 14]);
    const compositePrepassMaterialLayout = dev.createBindGroupLayout({
      label: 'ucCompositePrepassMaterialLayout',
      entries: materialLayoutEntries.filter((e) => prepassMatBindings.has(e.binding)),
    });

    // Separate compute material layout omits skyView/aerial to avoid read+write subresource aliasing.
    const atmoComputeMatLayout = dev.createBindGroupLayout({
      label: 'ucAtmoComputeMatLayout',
      entries: [
        {
          binding: 7,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: 'float', viewDimension: '2d' },
        },
        {
          binding: 8,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: 'float', viewDimension: '2d' },
        },
      ],
    });

    const atmoComputeOutLayout = dev.createBindGroupLayout({
      label: 'ucAtmoComputeOutLayout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' },
        },
      ],
    });

    this._resolveLayout = dev.createBindGroupLayout({
      label: 'ucResolveLayout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d' },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
        },
        {
          binding: 2,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d' },
        },
        {
          binding: 3,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
        },
        {
          binding: 4,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d' },
        },
      ],
    });

    this._teacherLayout = dev.createBindGroupLayout({
      label: 'ucTeacherLayout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
        },
      ],
    });

    const enableSceneIntegration = options?.enableSceneIntegration === true;
    this._sceneIntegration = enableSceneIntegration;

    if (!enableSceneIntegration) {
      this._compositeLayout = dev.createBindGroupLayout({
        label: 'ucCompositeLayout',
        entries: [
          {
            binding: 0,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
          },
          {
            binding: 1,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
          },
          {
            binding: 2,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
          },
        ],
      });

      this._compositePrepassLayout = dev.createBindGroupLayout({
        label: 'ucCompositePrepassLayout',
        entries: [
          {
            binding: 0,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
          },
          {
            binding: 1,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
          },
          {
            binding: 2,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
          },
          {
            binding: 4,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: 'float', viewDimension: '2d' },
          },
          {
            binding: 5,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: 'float', viewDimension: '2d' },
          },
        ],
      });

      this._bloomSrcLayout = dev.createBindGroupLayout({
        label: 'ucBloomSrcLayout',
        entries: [
          {
            binding: 0,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: 'float', viewDimension: '2d' },
          },
        ],
      });

      this._presentLayout = dev.createBindGroupLayout({
        label: 'ucPresentLayout',
        entries: [
          {
            binding: 0,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
          },
          {
            binding: 1,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: 'float', viewDimension: '2d' },
          },
        ],
      });
    }

    const atmoViewMod = dev.createShaderModule({
      label: 'ucAtmoView',
      code: [
        scatteringUtilsCode,
        atmosphereSourceIntegralCode,
        commonCode,
        atmoLutCode,
        atmosphereViewCode,
      ].join('\n'),
    });
    const marchMod = dev.createShaderModule({
      label: 'ucMarch',
      code: [
        scatteringUtilsCode,
        atmosphereSourceIntegralCode,
        commonCode,
        atmoLutCode,
        weatherCode,
        fieldCode,
        lightingCode,
        marchCode,
      ].join('\n'),
    });
    const resolveMod = dev.createShaderModule({
      label: 'ucResolve',
      code: [scatteringUtilsCode, commonCode, resolveCode].join('\n'),
    });
    const compositeMod = enableSceneIntegration
      ? undefined
      : dev.createShaderModule({
          label: 'ucComposite',
          code: [
            scatteringUtilsCode,
            atmosphereSourceIntegralCode,
            commonCode,
            atmoLutCode,
            weatherCode,
            highCloudCode,
            compositeCode,
          ].join('\n'),
        });
    const bloomMod = enableSceneIntegration
      ? undefined
      : dev.createShaderModule({
          label: 'ucBloom',
          code: [scatteringUtilsCode, commonCode, bloomCode].join('\n'),
        });

    const emptyGroupLayout = dev.createBindGroupLayout({ label: 'ucEmptyLayout', entries: [] });
    const atmoPipeLayout = dev.createPipelineLayout({
      label: 'ucAtmoPipeLayout',
      bindGroupLayouts: [sharedLayout, atmoComputeMatLayout, atmoComputeOutLayout],
    });
    const marchPipeLayout = dev.createPipelineLayout({
      label: 'ucMarchPipeLayout',
      bindGroupLayouts: [sharedLayout, materialLayout],
    });
    this._teacherPipeLayout = dev.createPipelineLayout({
      label: 'ucTeacherPipeLayout',
      bindGroupLayouts: [sharedLayout, materialLayout, this._teacherLayout],
    });
    // Resolve reads only group 0 (uniforms) + group 2 (5 textures), keeping sampled textures well under WebGPU's 16 limit.
    const resolvePipeLayout = dev.createPipelineLayout({
      label: 'ucResolvePipeLayout',
      bindGroupLayouts: [sharedLayout, emptyGroupLayout, this._resolveLayout],
    });
    const compositePipeLayout = enableSceneIntegration
      ? undefined
      : dev.createPipelineLayout({
          label: 'ucCompositePipeLayout',
          bindGroupLayouts: [sharedLayout, compositeMaterialLayout, this._compositeLayout!],
        });
    const compositePrepassPipeLayout = enableSceneIntegration
      ? undefined
      : dev.createPipelineLayout({
          label: 'ucCompositePrepassPipeLayout',
          bindGroupLayouts: [sharedLayout, compositePrepassMaterialLayout, this._compositePrepassLayout!],
        });
    const bloomPipeLayout = enableSceneIntegration
      ? undefined
      : dev.createPipelineLayout({
          label: 'ucBloomPipeLayout',
          bindGroupLayouts: [sharedLayout, emptyGroupLayout, this._bloomSrcLayout!],
        });
    const presentPipeLayout = enableSceneIntegration
      ? undefined
      : dev.createPipelineLayout({
          label: 'ucPresentPipeLayout',
          bindGroupLayouts: [sharedLayout, emptyGroupLayout, this._presentLayout!],
        });

    this._materialLayout = materialLayout;
    this._compositeMaterialLayout = compositeMaterialLayout;
    this._compositePrepassMaterialLayout = compositePrepassMaterialLayout;
    this._marchModule = marchMod;
    this._marchPipeLayout = marchPipeLayout;
    this._compositeModule = compositeMod;
    this._compositePipeLayout = compositePipeLayout;

    const preferVdb = (options?.initialSettings?.vdbBlendWeight ?? 0.36) > 0.001;
    const startupCompSpec = resolveStartupCompositeSpec(options);
    this._compositeSpec = startupCompSpec;
    const isStartupCompFull = startupCompSpec.enableHigh && startupCompSpec.enableNearSlab;

    const tView = this._transmittanceTex.createView();
    const msView = this._multiScatterTex.createView();
    const skyIrrView = this._skyIrradianceTex.createView();
    const skyViewV = this._skyViewTex.createView();
    const aerialV = this._aerialTex.createView({ dimension: '3d' });

    const uploadAndMipPromise = Promise.all([
      assetsPromise,
      mipPipePromise,
      stretchBlitPipePromise,
      detailBakePipePromise,
      detailMipPipePromise,
      heroBakeDensityPipePromise,
      heroBakeAoPipePromise,
    ]).then(
      ([
        assets,
        mipPipe,
        stretchBlitPipe,
        detailBakePipe,
        detailMipPipe,
        heroBakeDensityPipe,
        heroBakeAoPipe,
      ]) => {
        this._mipPipeline = mipPipe;
        this._stretchBlitPipeline = stretchBlitPipe;
        if (this._destroyed) {
          return;
        }
        const weatherTex = this._uploadBitmap2D(assets.weather, 'ucWeather');
        const turbulenceTex = this._uploadBitmap2D(assets.turbulence, 'ucTurbulence');
        const shapeTex = this._uploadVolume3D(assets.shape, 128, 128, 128, 'r8unorm', 'ucShape', true);
        const detailTex = this._bakeDetailVolume64(
          assets.detail,
          detailBakeLayout,
          detailBakePipe,
          detailMipLayout,
          detailMipPipe
        );
        const curlTex = this._uploadVolume3D(assets.curl, 64, 64, 64, 'rgba8unorm', 'ucCurl', true);
        const stbnTex = this._uploadVolume3D(assets.stbn, 128, 128, 64, 'r8unorm', 'ucStbn');
        const externalVdb =
          assets.vdbAtlas &&
          assets.vdbAtlas.width > 1 &&
          assets.vdbAtlas.height > 1 &&
          assets.vdbAtlas.depth > 1
            ? assets.vdbAtlas
            : undefined;
        this._hasVdbAtlas = true;
        const vdbTex = externalVdb
          ? this._uploadVolume3D(
              externalVdb.data,
              externalVdb.width,
              externalVdb.height,
              externalVdb.depth,
              externalVdb.format ?? 'rgba8unorm',
              'ucVdbAtlas'
            )
          : this._bakeProceduralHeroAtlas(
              shapeTex,
              curlTex,
              heroBakeDensityLayout,
              heroBakeDensityPipe,
              heroBakeAoLayout,
              heroBakeAoPipe
            );

        const mipTargets: GPUTexture[] = [weatherTex, turbulenceTex];
        if (assets.highCloudPacks) {
          const ids: readonly UnifiedCloudHighPackId[] = [
            'synoptic',
            'altocumulusRadiatus',
            'altocumulusFrontal',
            'altocumulusUndulatus',
            'cirrostratusFibratus',
            'cirrusVertebratus',
          ];
          for (const id of ids) {
            const pack = assets.highCloudPacks[id];
            if (pack && pack.bitmap.width > 1 && pack.bitmap.height > 1) {
              mipTargets.push(this._setHighCloudPackTexture(id, pack));
            }
          }
        }
        const defaultHighTex =
          this._highPackTextures.get('synoptic') ??
          this._highPackTextures.values().next().value ??
          this._uploadRaw2D(new Uint8Array(4) as Uint8Array<ArrayBuffer>, 1, 1, 'ucHighCloudFallback');
        this._defaultHighTex = defaultHighTex;
        this._defaultHighView = defaultHighTex.createView();

        if (assets.globalCloudMap && assets.globalCloudMap.width > 1 && assets.globalCloudMap.height > 1) {
          const uploaded = this._uploadGlobalCloudArray(
            assets.globalCloudMap,
            assets.globalWeatherLayer1,
            'ucGlobalCloud'
          );
          this._globalCloudTex = uploaded.tex;
          this._hasGlobalCloudMap = true;
          this._hasGlobalWeatherLayer1 = uploaded.hasLayer1;
          this._globalPannusMask = uploaded.hasLayer1
            ? buildPannusCoarseMask(assets.globalWeatherLayer1, PANNUS_GLOBAL_GRID_W, PANNUS_GLOBAL_GRID_H)
            : undefined;
          this._globalBaseWidth = uploaded.tex.width;
          this._globalBaseHeight = uploaded.tex.height;
        } else {
          this._globalCloudTex = this._uploadGlobalCloudFallback('ucGlobalCloudFallback');
          this._hasGlobalCloudMap = false;
          this._hasGlobalWeatherLayer1 = false;
          this._globalPannusMask = undefined;
          this._globalBaseWidth = 1;
          this._globalBaseHeight = 1;
        }

        this._generateMipmaps(mipTargets);
        if (this._hasGlobalCloudMap) {
          this._generateMipmaps(
            [this._globalCloudTex],
            this._equirectSampler,
            this._hasGlobalWeatherLayer1 ? 2 : 1
          );
        }
        this._globalCloudView = this._globalCloudTex.createView({
          dimension: '2d-array',
          baseArrayLayer: 0,
          arrayLayerCount: 2,
        });
        this._baseMaterialEntries = [
          { binding: 0, resource: weatherTex.createView() },
          { binding: 1, resource: turbulenceTex.createView() },
          { binding: 2, resource: shapeTex.createView({ dimension: '3d' }) },
          { binding: 3, resource: detailTex.createView({ dimension: '3d' }) },
          { binding: 4, resource: curlTex.createView({ dimension: '3d' }) },
          { binding: 5, resource: stbnTex.createView({ dimension: '3d' }) },
          { binding: 6, resource: vdbTex.createView({ dimension: '3d' }) },
          { binding: 7, resource: tView },
          { binding: 8, resource: msView },
          { binding: 9, resource: skyIrrView },
          { binding: 10, resource: skyViewV },
          { binding: 11, resource: aerialV },
        ];
        this._compositeBaseMaterialEntries = this._baseMaterialEntries.filter(
          (e) => e.binding !== 3 && e.binding !== 6
        );
        this._compositePrepassBaseMaterialEntries = this._baseMaterialEntries.filter((e) =>
          prepassMatBindings.has(e.binding)
        );
        this._clearMaterialPairGroups();
      }
    );

    let sceneCompositePipePromise: Promise<GPURenderPipeline> | undefined;
    let sceneSkyShellPipePromise: Promise<GPURenderPipeline> | undefined;
    let sceneSkyShellNoSlabPipePromise: Promise<GPURenderPipeline> | undefined;
    let sceneSkyShellDayNoSlabPipePromise: Promise<GPURenderPipeline> | undefined;
    let sceneCompositePrepassPipePromise: Promise<GPURenderPipeline> | undefined;
    let sceneCompositePrepassLowAltPipePromise: Promise<GPURenderPipeline> | undefined;
    let sceneCompositePrepassOrbitOnlyPipePromise: Promise<GPURenderPipeline> | undefined;
    let sceneOverPipePromise: Promise<GPURenderPipeline> | undefined;
    if (enableSceneIntegration) {
      this._sceneCompositeLayout = dev.createBindGroupLayout({
        label: 'ucSceneCompositeLayout',
        entries: [
          {
            binding: 0,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
          },
          {
            binding: 1,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
          },
          {
            binding: 3,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: 'depth', viewDimension: '2d' },
          },
        ],
      });
      this._sceneCompositePrepassLayout = dev.createBindGroupLayout({
        label: 'ucSceneCompositePrepassLayout',
        entries: [
          {
            binding: 0,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
          },
          {
            binding: 1,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
          },
          {
            binding: 3,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: 'depth', viewDimension: '2d' },
          },
          {
            binding: 4,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: 'float', viewDimension: '2d' },
          },
          {
            binding: 5,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: 'float', viewDimension: '2d' },
          },
          {
            binding: 6,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
          },
        ],
      });
      this._sceneOverLayout = dev.createBindGroupLayout({
        label: 'ucSceneOverLayout',
        entries: [
          {
            binding: 0,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
          },
          {
            binding: 1,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
          },
        ],
      });
      const sceneCompositeMod = dev.createShaderModule({
        label: 'ucSceneComposite',
        code: [
          scatteringUtilsCode,
          atmosphereSourceIntegralCode,
          sceneDepthReconstructionCode,
          commonCode,
          atmoLutCode,
          weatherCode,
          highCloudCode,
          compositeCode,
          sceneCompositeCode,
        ].join('\n'),
      });
      const sceneOverMod = dev.createShaderModule({
        label: 'ucSceneOver',
        code: sceneOverCode,
      });
      const sceneCompositePipeLayout = dev.createPipelineLayout({
        label: 'ucSceneCompositePipeLayout',
        bindGroupLayouts: [sharedLayout, compositeMaterialLayout, this._sceneCompositeLayout],
      });
      const sceneCompositePrepassPipeLayout = dev.createPipelineLayout({
        label: 'ucSceneCompositePrepassPipeLayout',
        bindGroupLayouts: [sharedLayout, compositePrepassMaterialLayout, this._sceneCompositePrepassLayout],
      });
      const sceneOverPipeLayout = dev.createPipelineLayout({
        label: 'ucSceneOverPipeLayout',
        bindGroupLayouts: [emptyGroupLayout, emptyGroupLayout, this._sceneOverLayout],
      });
      sceneCompositePipePromise = dev.createRenderPipelineAsync({
        label: 'ucSceneCompositePipeline',
        layout: sceneCompositePipeLayout,
        vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
        fragment: {
          module: sceneCompositeMod,
          entryPoint: 'ucSceneCompositeFragmentMain',
          constants: { UC_ENABLE_HIGH: 1, UC_ENABLE_HIGH_NEAR_SLAB: 1 },
          targets: [{ format: 'rgba16float' }],
        },
        primitive: { topology: 'triangle-list' },
      });
      sceneSkyShellPipePromise = dev.createRenderPipelineAsync({
        label: 'ucSceneSkyShellPipeline',
        layout: sceneCompositePipeLayout,
        vertex: { module: bloomVertexModule, entryPoint: 'mzFullscreenUvVertexMain' },
        fragment: {
          module: sceneCompositeMod,
          entryPoint: 'ucSceneSkyShellFragmentMain',
          constants: { UC_ENABLE_HIGH: 1, UC_ENABLE_HIGH_NEAR_SLAB: 1 },
          targets: [{ format: 'rgba16float' }, { format: 'rgba16float' }],
        },
        primitive: { topology: 'triangle-list' },
      });
      sceneSkyShellNoSlabPipePromise = dev.createRenderPipelineAsync({
        label: 'ucSceneSkyShellNoSlabPipeline',
        layout: sceneCompositePipeLayout,
        vertex: { module: bloomVertexModule, entryPoint: 'mzFullscreenUvVertexMain' },
        fragment: {
          module: sceneCompositeMod,
          entryPoint: 'ucSceneSkyShellFragmentMain',
          constants: { UC_ENABLE_HIGH: 1, UC_ENABLE_HIGH_NEAR_SLAB: 0 },
          targets: [{ format: 'rgba16float' }, { format: 'rgba16float' }],
        },
        primitive: { topology: 'triangle-list' },
      });
      sceneSkyShellDayNoSlabPipePromise = dev.createRenderPipelineAsync({
        label: 'ucSceneSkyShellDayNoSlabPipeline',
        layout: sceneCompositePipeLayout,
        vertex: { module: bloomVertexModule, entryPoint: 'mzFullscreenUvVertexMain' },
        fragment: {
          module: sceneCompositeMod,
          entryPoint: 'ucSceneSkyShellFragmentMain',
          constants: { UC_ENABLE_HIGH: 1, UC_ENABLE_HIGH_NEAR_SLAB: 0, UC_ENABLE_LUNAR: 0 },
          targets: [{ format: 'rgba16float' }, { format: 'rgba16float' }],
        },
        primitive: { topology: 'triangle-list' },
      });
      sceneCompositePrepassPipePromise = dev.createRenderPipelineAsync({
        label: 'ucSceneCompositeOverPrepassPipeline',
        layout: sceneCompositePrepassPipeLayout,
        vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
        fragment: {
          module: sceneCompositeMod,
          entryPoint: 'ucSceneCompositeOverPrepassMain',
          constants: { UC_ENABLE_HIGH: 1, UC_ENABLE_ORBITAL_COMPOSITE: 1 },
          targets: [{ format: 'rgba32float' }],
        },
        primitive: { topology: 'triangle-list' },
      });
      sceneCompositePrepassLowAltPipePromise = dev.createRenderPipelineAsync({
        label: 'ucSceneCompositeOverPrepassLowAltPipeline',
        layout: sceneCompositePrepassPipeLayout,
        vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
        fragment: {
          module: sceneCompositeMod,
          entryPoint: 'ucSceneCompositeOverPrepassMain',
          constants: { UC_ENABLE_HIGH: 1, UC_ENABLE_ORBITAL_COMPOSITE: 0 },
          targets: [{ format: 'rgba32float' }],
        },
        primitive: { topology: 'triangle-list' },
      });
      sceneCompositePrepassOrbitOnlyPipePromise = dev.createRenderPipelineAsync({
        label: 'ucSceneCompositeOverPrepassOrbitOnlyPipeline',
        layout: sceneCompositePrepassPipeLayout,
        vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
        fragment: {
          module: sceneCompositeMod,
          entryPoint: 'ucSceneCompositeOverPrepassMain',
          constants: { UC_ENABLE_HIGH: 0, UC_ENABLE_ORBITAL_COMPOSITE: 1, UC_ORBIT_ONLY_COMPOSITE: 1 },
          targets: [{ format: 'rgba32float' }],
        },
        primitive: { topology: 'triangle-list' },
      });
      sceneOverPipePromise = dev.createRenderPipelineAsync({
        label: 'ucSceneOverPipeline',
        layout: sceneOverPipeLayout,
        vertex: { module: bloomVertexModule, entryPoint: 'mzFullscreenUvVertexMain' },
        fragment: {
          module: sceneOverMod,
          entryPoint: 'ucSceneOverFragmentMain',
          targets: [{ format: 'rgba32float' }],
        },
        primitive: { topology: 'triangle-list' },
      });
    }

    const [
      skyP,
      airP,
      startupMarchP,
      marchDayVdbP,
      marchDayVdbNoHighP,
      marchDayAnalyticP,
      marchDayGlobalP,
      marchDayGlobalNoPannusP,
      marchDayDrivenDeckP,
      marchDayDrivenDeckNoPannusP,
      marchDayDrivenDeckNoHighP,
      marchDayDrivenDeckNoPannusNoHighP,
      marchDayHighAltGlobalP,
      marchDayHighAltDrivenDeckP,
      marchDayHumilisGlobalP,
      marchDayHumilisAnalyticNoHighP,
      marchLowAnalyticP,
      marchLowGlobalP,
      marchLowDrivenDeckP,
      marchNightP,
      marchLowNightP,
      resolveP,
      resolveStationaryP,
      resolveMovingP,
      startupCompP,
      skyShellP,
      skyShellNoSlabP,
      skyShellDayNoSlabP,
      compPrepassP,
      bloomPreP,
      bloomDownP,
      bloomUpP,
      presentP,
      sceneCompP,
      sceneSkyShellP,
      sceneSkyShellNoSlabP,
      sceneSkyShellDayNoSlabP,
      sceneCompPrepassP,
      sceneCompPrepassLowAltP,
      sceneCompPrepassOrbitOnlyP,
      sceneOverP,
    ] = await Promise.all([
      dev.createComputePipelineAsync({
        label: 'ucSkyViewPipeline',
        layout: atmoPipeLayout,
        compute: { module: atmoViewMod, entryPoint: 'ucSkyViewMain' },
      }),
      dev.createComputePipelineAsync({
        label: 'ucAerialPipeline',
        layout: atmoPipeLayout,
        compute: { module: atmoViewMod, entryPoint: 'ucAerialPerspectiveMain' },
      }),
      dev.createRenderPipelineAsync({
        label: preferVdb ? 'ucMarchPipeline' : 'ucMarchPipelineNoVdb',
        layout: marchPipeLayout,
        vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
        fragment: {
          module: marchMod,
          entryPoint: 'ucMarchFragmentMain',
          constants: { UC_ENABLE_VDB: preferVdb ? 1 : 0 },
          targets: [{ format: 'rgba16float' }, { format: 'r32float' }],
        },
        primitive: { topology: 'triangle-list' },
      }),
      dev.createRenderPipelineAsync({
        label: 'ucMarchDayVdbPipeline',
        layout: marchPipeLayout,
        vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
        fragment: {
          module: marchMod,
          entryPoint: 'ucMarchFragmentMain',
          constants: {
            UC_ENABLE_VDB: 1,
            UC_ENABLE_LUNAR: 0,
            UC_ENABLE_PANNUS: 0,
            UC_ENABLE_FINE_SHADOW: 0,
            UC_LOW_ALT_MARCH: 1,
          },
          targets: [{ format: 'rgba16float' }, { format: 'r32float' }],
        },
        primitive: { topology: 'triangle-list' },
      }),
      dev.createRenderPipelineAsync({
        label: 'ucMarchDayVdbNoHighPipeline',
        layout: marchPipeLayout,
        vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
        fragment: {
          module: marchMod,
          entryPoint: 'ucMarchFragmentMain',
          constants: {
            UC_ENABLE_VDB: 1,
            UC_ENABLE_HIGH: 0,
            UC_ENABLE_LUNAR: 0,
            UC_ENABLE_PANNUS: 0,
            UC_ENABLE_FINE_SHADOW: 0,
            UC_LOW_ALT_MARCH: 1,
          },
          targets: [{ format: 'rgba16float' }, { format: 'r32float' }],
        },
        primitive: { topology: 'triangle-list' },
      }),
      dev.createRenderPipelineAsync({
        label: 'ucMarchDayAnalyticPipeline',
        layout: marchPipeLayout,
        vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
        fragment: {
          module: marchMod,
          entryPoint: 'ucMarchFragmentMain',
          constants: {
            UC_ENABLE_VDB: 0,
            UC_ENABLE_GLOBAL_DRIVE: 0,
            UC_ENABLE_LUNAR: 0,
            UC_ENABLE_FINE_SHADOW: 0,
          },
          targets: [{ format: 'rgba16float' }, { format: 'r32float' }],
        },
        primitive: { topology: 'triangle-list' },
      }),
      dev.createRenderPipelineAsync({
        label: 'ucMarchDayGlobalPipeline',
        layout: marchPipeLayout,
        vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
        fragment: {
          module: marchMod,
          entryPoint: 'ucMarchFragmentMain',
          constants: {
            UC_ENABLE_VDB: 0,
            UC_ENABLE_GLOBAL_DRIVE: 1,
            UC_ENABLE_LUNAR: 0,
            UC_ENABLE_PANNUS: 1,
            UC_ENABLE_FINE_SHADOW: 0,
          },
          targets: [{ format: 'rgba16float' }, { format: 'r32float' }],
        },
        primitive: { topology: 'triangle-list' },
      }),
      dev.createRenderPipelineAsync({
        label: 'ucMarchDayGlobalNoPannusPipeline',
        layout: marchPipeLayout,
        vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
        fragment: {
          module: marchMod,
          entryPoint: 'ucMarchFragmentMain',
          constants: {
            UC_ENABLE_VDB: 0,
            UC_ENABLE_GLOBAL_DRIVE: 1,
            UC_ENABLE_LUNAR: 0,
            UC_ENABLE_PANNUS: 0,
            UC_ENABLE_FINE_SHADOW: 0,
          },
          targets: [{ format: 'rgba16float' }, { format: 'r32float' }],
        },
        primitive: { topology: 'triangle-list' },
      }),
      dev.createRenderPipelineAsync({
        label: 'ucMarchDayDrivenDeckPipeline',
        layout: marchPipeLayout,
        vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
        fragment: {
          module: marchMod,
          entryPoint: 'ucMarchFragmentMain',
          constants: {
            UC_ENABLE_VDB: 0,
            UC_ENABLE_GLOBAL_DRIVE: 1,
            UC_ENABLE_LUNAR: 0,
            UC_ENABLE_PANNUS: 1,
            UC_ENABLE_FINE_SHADOW: 0,
            UC_DRIVEN_DECK: 1,
            UC_LOW_ALT_MARCH: 1,
          },
          targets: [{ format: 'rgba16float' }, { format: 'r32float' }],
        },
        primitive: { topology: 'triangle-list' },
      }),
      dev.createRenderPipelineAsync({
        label: 'ucMarchDayDrivenDeckNoPannusPipeline',
        layout: marchPipeLayout,
        vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
        fragment: {
          module: marchMod,
          entryPoint: 'ucMarchFragmentMain',
          constants: {
            UC_ENABLE_VDB: 0,
            UC_ENABLE_GLOBAL_DRIVE: 1,
            UC_ENABLE_LUNAR: 0,
            UC_ENABLE_PANNUS: 0,
            UC_ENABLE_FINE_SHADOW: 0,
            UC_DRIVEN_DECK: 1,
            UC_LOW_ALT_MARCH: 1,
          },
          targets: [{ format: 'rgba16float' }, { format: 'r32float' }],
        },
        primitive: { topology: 'triangle-list' },
      }),
      dev.createRenderPipelineAsync({
        label: 'ucMarchDayDrivenDeckNoHighPipeline',
        layout: marchPipeLayout,
        vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
        fragment: {
          module: marchMod,
          entryPoint: 'ucMarchFragmentMain',
          constants: {
            UC_ENABLE_VDB: 0,
            UC_ENABLE_HIGH: 0,
            UC_ENABLE_GLOBAL_DRIVE: 1,
            UC_ENABLE_LUNAR: 0,
            UC_ENABLE_PANNUS: 1,
            UC_ENABLE_FINE_SHADOW: 0,
            UC_DRIVEN_DECK: 1,
            UC_LOW_ALT_MARCH: 1,
          },
          targets: [{ format: 'rgba16float' }, { format: 'r32float' }],
        },
        primitive: { topology: 'triangle-list' },
      }),
      dev.createRenderPipelineAsync({
        label: 'ucMarchDayDrivenDeckNoPannusNoHighPipeline',
        layout: marchPipeLayout,
        vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
        fragment: {
          module: marchMod,
          entryPoint: 'ucMarchFragmentMain',
          constants: {
            UC_ENABLE_VDB: 0,
            UC_ENABLE_HIGH: 0,
            UC_ENABLE_GLOBAL_DRIVE: 1,
            UC_ENABLE_LUNAR: 0,
            UC_ENABLE_PANNUS: 0,
            UC_ENABLE_FINE_SHADOW: 0,
            UC_DRIVEN_DECK: 1,
            UC_LOW_ALT_MARCH: 1,
          },
          targets: [{ format: 'rgba16float' }, { format: 'r32float' }],
        },
        primitive: { topology: 'triangle-list' },
      }),
      dev.createRenderPipelineAsync({
        label: 'ucMarchDayHighAltGlobalPipeline',
        layout: marchPipeLayout,
        vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
        fragment: {
          module: marchMod,
          entryPoint: 'ucMarchFragmentMain',
          constants: {
            UC_ENABLE_VDB: 0,
            UC_ENABLE_GLOBAL_DRIVE: 1,
            UC_ENABLE_LUNAR: 0,
            UC_ENABLE_PANNUS: 0,
            UC_ENABLE_FINE_SHADOW: 0,
            UC_HIGH_ALT_MARCH: 1,
          },
          targets: [{ format: 'rgba16float' }, { format: 'r32float' }],
        },
        primitive: { topology: 'triangle-list' },
      }),
      dev.createRenderPipelineAsync({
        label: 'ucMarchDayHighAltDrivenDeckPipeline',
        layout: marchPipeLayout,
        vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
        fragment: {
          module: marchMod,
          entryPoint: 'ucMarchFragmentMain',
          constants: {
            UC_ENABLE_VDB: 0,
            UC_ENABLE_GLOBAL_DRIVE: 1,
            UC_ENABLE_LUNAR: 0,
            UC_ENABLE_PANNUS: 0,
            UC_ENABLE_FINE_SHADOW: 0,
            UC_DRIVEN_DECK: 1,
            UC_HIGH_ALT_MARCH: 1,
          },
          targets: [{ format: 'rgba16float' }, { format: 'r32float' }],
        },
        primitive: { topology: 'triangle-list' },
      }),
      dev.createRenderPipelineAsync({
        label: 'ucMarchDayHumilisGlobalPipeline',
        layout: marchPipeLayout,
        vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
        fragment: {
          module: marchMod,
          entryPoint: 'ucMarchFragmentMain',
          constants: {
            UC_ENABLE_VDB: 0,
            UC_ENABLE_GLOBAL_DRIVE: 1,
            UC_ENABLE_LUNAR: 0,
            UC_ENABLE_PANNUS: 0,
            UC_ENABLE_FINE_SHADOW: 0,
            UC_LOW_ALT_MARCH: 1,
            UC_HUMILIS_ONLY: 1,
          },
          targets: [{ format: 'rgba16float' }, { format: 'r32float' }],
        },
        primitive: { topology: 'triangle-list' },
      }),
      dev.createRenderPipelineAsync({
        label: 'ucMarchDayHumilisAnalyticNoHighPipeline',
        layout: marchPipeLayout,
        vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
        fragment: {
          module: marchMod,
          entryPoint: 'ucMarchFragmentMain',
          constants: {
            UC_ENABLE_VDB: 0,
            UC_ENABLE_HIGH: 0,
            UC_ENABLE_GLOBAL_DRIVE: 0,
            UC_ENABLE_LUNAR: 0,
            UC_ENABLE_PANNUS: 0,
            UC_ENABLE_FINE_SHADOW: 0,
            UC_LOW_ALT_MARCH: 1,
            UC_HUMILIS_ONLY: 1,
          },
          targets: [{ format: 'rgba16float' }, { format: 'r32float' }],
        },
        primitive: { topology: 'triangle-list' },
      }),
      dev.createRenderPipelineAsync({
        label: 'ucMarchLowAnalyticPipeline',
        layout: marchPipeLayout,
        vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
        fragment: {
          module: marchMod,
          entryPoint: 'ucMarchFragmentMain',
          constants: {
            UC_ENABLE_VDB: 0,
            UC_ENABLE_HIGH: 0,
            UC_ENABLE_GLOBAL_DRIVE: 0,
            UC_ENABLE_LUNAR: 0,
            UC_LOW_TIER: 1,
            UC_ENABLE_FINE_SHADOW: 0,
          },
          targets: [{ format: 'rgba16float' }, { format: 'r32float' }],
        },
        primitive: { topology: 'triangle-list' },
      }),
      dev.createRenderPipelineAsync({
        label: 'ucMarchLowGlobalPipeline',
        layout: marchPipeLayout,
        vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
        fragment: {
          module: marchMod,
          entryPoint: 'ucMarchFragmentMain',
          constants: {
            UC_ENABLE_VDB: 0,
            UC_ENABLE_HIGH: 0,
            UC_ENABLE_GLOBAL_DRIVE: 1,
            UC_ENABLE_LUNAR: 0,
            UC_LOW_TIER: 1,
            UC_ENABLE_FINE_SHADOW: 0,
          },
          targets: [{ format: 'rgba16float' }, { format: 'r32float' }],
        },
        primitive: { topology: 'triangle-list' },
      }),
      dev.createRenderPipelineAsync({
        label: 'ucMarchLowDrivenDeckPipeline',
        layout: marchPipeLayout,
        vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
        fragment: {
          module: marchMod,
          entryPoint: 'ucMarchFragmentMain',
          constants: {
            UC_ENABLE_VDB: 0,
            UC_ENABLE_HIGH: 0,
            UC_ENABLE_GLOBAL_DRIVE: 1,
            UC_ENABLE_LUNAR: 0,
            UC_LOW_TIER: 1,
            UC_ENABLE_FINE_SHADOW: 0,
            UC_DRIVEN_DECK: 1,
            UC_LOW_ALT_MARCH: 1,
          },
          targets: [{ format: 'rgba16float' }, { format: 'r32float' }],
        },
        primitive: { topology: 'triangle-list' },
      }),
      dev.createRenderPipelineAsync({
        label: 'ucMarchNightPipeline',
        layout: marchPipeLayout,
        vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
        fragment: {
          module: marchMod,
          entryPoint: 'ucMarchFragmentMain',
          constants: { UC_ENABLE_VDB: 0, UC_ENABLE_SUN: 0, UC_ENABLE_LUNAR: 1, UC_ENABLE_FINE_SHADOW: 0 },
          targets: [{ format: 'rgba16float' }, { format: 'r32float' }],
        },
        primitive: { topology: 'triangle-list' },
      }),
      dev.createRenderPipelineAsync({
        label: 'ucMarchLowNightPipeline',
        layout: marchPipeLayout,
        vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
        fragment: {
          module: marchMod,
          entryPoint: 'ucMarchFragmentMain',
          constants: {
            UC_ENABLE_VDB: 0,
            UC_ENABLE_SUN: 0,
            UC_ENABLE_LUNAR: 1,
            UC_LOW_TIER: 1,
            UC_ENABLE_FINE_SHADOW: 0,
          },
          targets: [{ format: 'rgba16float' }, { format: 'r32float' }],
        },
        primitive: { topology: 'triangle-list' },
      }),
      dev.createRenderPipelineAsync({
        label: 'ucResolvePipeline',
        layout: resolvePipeLayout,
        vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
        fragment: {
          module: resolveMod,
          entryPoint: 'ucResolveFragmentMain',
          targets: [{ format: 'rgba16float' }, { format: 'r32float' }, { format: 'rg8unorm' }],
        },
        primitive: { topology: 'triangle-list' },
      }),
      dev.createRenderPipelineAsync({
        label: 'ucResolveStationaryPipeline',
        layout: resolvePipeLayout,
        vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
        fragment: {
          module: resolveMod,
          entryPoint: 'ucResolveFragmentMain',
          constants: { UC_RESOLVE_STATIONARY_ONLY: 1 },
          targets: [{ format: 'rgba16float' }, { format: 'r32float' }, { format: 'rg8unorm' }],
        },
        primitive: { topology: 'triangle-list' },
      }),
      dev.createRenderPipelineAsync({
        label: 'ucResolveMovingPipeline',
        layout: resolvePipeLayout,
        vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
        fragment: {
          module: resolveMod,
          entryPoint: 'ucResolveFragmentMain',
          constants: { UC_RESOLVE_MOVING_ONLY: 1 },
          targets: [{ format: 'rgba16float' }, { format: 'r32float' }, { format: 'rg8unorm' }],
        },
        primitive: { topology: 'triangle-list' },
      }),
      enableSceneIntegration
        ? Promise.resolve(undefined)
        : dev.createRenderPipelineAsync({
            label: isStartupCompFull ? 'ucCompositePipeline' : 'ucCompositeStartupPipeline',
            layout: compositePipeLayout!,
            vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
            fragment: {
              module: compositeMod!,
              entryPoint: 'ucCompositeFragmentMain',
              constants: buildCompositeConstants(startupCompSpec),
              targets: [{ format: 'rgba16float' }],
            },
            primitive: { topology: 'triangle-list' },
          }),
      enableSceneIntegration
        ? Promise.resolve(undefined)
        : dev.createRenderPipelineAsync({
            label: 'ucSkyShellPipeline',
            layout: compositePipeLayout!,
            vertex: { module: bloomVertexModule, entryPoint: 'mzFullscreenUvVertexMain' },
            fragment: {
              module: compositeMod!,
              entryPoint: 'ucSkyShellFragmentMain',
              constants: { UC_ENABLE_HIGH: 1, UC_ENABLE_HIGH_NEAR_SLAB: 1 },
              targets: [{ format: 'rgba16float' }, { format: 'rgba16float' }],
            },
            primitive: { topology: 'triangle-list' },
          }),
      enableSceneIntegration
        ? Promise.resolve(undefined)
        : dev.createRenderPipelineAsync({
            label: 'ucSkyShellNoSlabPipeline',
            layout: compositePipeLayout!,
            vertex: { module: bloomVertexModule, entryPoint: 'mzFullscreenUvVertexMain' },
            fragment: {
              module: compositeMod!,
              entryPoint: 'ucSkyShellFragmentMain',
              constants: { UC_ENABLE_HIGH: 1, UC_ENABLE_HIGH_NEAR_SLAB: 0 },
              targets: [{ format: 'rgba16float' }, { format: 'rgba16float' }],
            },
            primitive: { topology: 'triangle-list' },
          }),
      enableSceneIntegration
        ? Promise.resolve(undefined)
        : dev.createRenderPipelineAsync({
            label: 'ucSkyShellDayNoSlabPipeline',
            layout: compositePipeLayout!,
            vertex: { module: bloomVertexModule, entryPoint: 'mzFullscreenUvVertexMain' },
            fragment: {
              module: compositeMod!,
              entryPoint: 'ucSkyShellFragmentMain',
              constants: { UC_ENABLE_HIGH: 1, UC_ENABLE_HIGH_NEAR_SLAB: 0, UC_ENABLE_LUNAR: 0 },
              targets: [{ format: 'rgba16float' }, { format: 'rgba16float' }],
            },
            primitive: { topology: 'triangle-list' },
          }),
      enableSceneIntegration
        ? Promise.resolve(undefined)
        : dev.createRenderPipelineAsync({
            label: 'ucCompositePrepassPipeline',
            layout: compositePrepassPipeLayout!,
            vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
            fragment: {
              module: compositeMod!,
              entryPoint: 'ucCompositePrepassMain',
              constants: { UC_ENABLE_HIGH: 1 },
              targets: [{ format: 'rgba16float' }],
            },
            primitive: { topology: 'triangle-list' },
          }),
      enableSceneIntegration
        ? Promise.resolve(undefined)
        : dev.createRenderPipelineAsync({
            label: 'ucBloomPrefilterPipeline',
            layout: bloomPipeLayout!,
            vertex: { module: bloomVertexModule, entryPoint: 'mzFullscreenUvVertexMain' },
            fragment: {
              module: bloomMod!,
              entryPoint: 'ucBloomPrefilterMain',
              targets: [{ format: 'rgba16float' }],
            },
            primitive: { topology: 'triangle-list' },
          }),
      enableSceneIntegration
        ? Promise.resolve(undefined)
        : dev.createRenderPipelineAsync({
            label: 'ucBloomDownPipeline',
            layout: bloomPipeLayout!,
            vertex: { module: bloomVertexModule, entryPoint: 'mzFullscreenUvVertexMain' },
            fragment: {
              module: bloomMod!,
              entryPoint: 'ucBloomDownMain',
              targets: [{ format: 'rgba16float' }],
            },
            primitive: { topology: 'triangle-list' },
          }),
      enableSceneIntegration
        ? Promise.resolve(undefined)
        : dev.createRenderPipelineAsync({
            label: 'ucBloomUpPipeline',
            layout: bloomPipeLayout!,
            vertex: { module: bloomVertexModule, entryPoint: 'mzFullscreenUvVertexMain' },
            fragment: {
              module: bloomMod!,
              entryPoint: 'ucBloomUpMain',
              targets: [
                {
                  format: 'rgba16float',
                  blend: {
                    color: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
                    alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
                  },
                },
              ],
            },
            primitive: { topology: 'triangle-list' },
          }),
      enableSceneIntegration
        ? Promise.resolve(undefined)
        : dev.createRenderPipelineAsync({
            label: 'ucPresentPipeline',
            layout: presentPipeLayout!,
            vertex: { module: bloomVertexModule, entryPoint: 'mzFullscreenUvVertexMain' },
            fragment: {
              module: bloomMod!,
              entryPoint: 'ucPresentFragmentMain',
              targets: [{ format: this.presentationFormat }],
            },
            primitive: { topology: 'triangle-list' },
          }),
      sceneCompositePipePromise ?? Promise.resolve(undefined),
      sceneSkyShellPipePromise ?? Promise.resolve(undefined),
      sceneSkyShellNoSlabPipePromise ?? Promise.resolve(undefined),
      sceneSkyShellDayNoSlabPipePromise ?? Promise.resolve(undefined),
      sceneCompositePrepassPipePromise ?? Promise.resolve(undefined),
      sceneCompositePrepassLowAltPipePromise ?? Promise.resolve(undefined),
      sceneCompositePrepassOrbitOnlyPipePromise ?? Promise.resolve(undefined),
      sceneOverPipePromise ?? Promise.resolve(undefined),
      atmoBakePromise,
      uploadAndMipPromise,
    ]);

    this._sceneCompositePipeline = sceneCompP;
    this._sceneSkyShellPipeline = sceneSkyShellP;
    this._sceneSkyShellNoSlabPipeline = sceneSkyShellNoSlabP;
    this._sceneSkyShellDayNoSlabPipeline = sceneSkyShellDayNoSlabP;
    this._sceneCompositePrepassPipeline = sceneCompPrepassP;
    this._sceneCompositePrepassLowAltPipeline = sceneCompPrepassLowAltP;
    this._sceneCompositePrepassOrbitOnlyPipeline = sceneCompPrepassOrbitOnlyP;
    this._sceneOverPipeline = sceneOverP;

    this._skyViewPipeline = skyP;
    this._aerialPipeline = airP;
    if (preferVdb) {
      this._marchPipeline = startupMarchP;
    } else {
      this._marchPipelineNoVdb = startupMarchP;
    }
    this._marchDayVdbPipeline = marchDayVdbP;
    this._marchDayVdbNoHighPipeline = marchDayVdbNoHighP;
    this._marchDayAnalyticPipeline = marchDayAnalyticP;
    this._marchDayGlobalPipeline = marchDayGlobalP;
    this._marchDayGlobalNoPannusPipeline = marchDayGlobalNoPannusP;
    this._marchDayDrivenDeckPipeline = marchDayDrivenDeckP;
    this._marchDayDrivenDeckNoPannusPipeline = marchDayDrivenDeckNoPannusP;
    this._marchDayDrivenDeckNoHighPipeline = marchDayDrivenDeckNoHighP;
    this._marchDayDrivenDeckNoPannusNoHighPipeline = marchDayDrivenDeckNoPannusNoHighP;
    this._marchDayHighAltGlobalPipeline = marchDayHighAltGlobalP;
    this._marchDayHighAltDrivenDeckPipeline = marchDayHighAltDrivenDeckP;
    this._marchDayHumilisGlobalPipeline = marchDayHumilisGlobalP;
    this._marchDayHumilisAnalyticNoHighPipeline = marchDayHumilisAnalyticNoHighP;
    this._marchLowAnalyticPipeline = marchLowAnalyticP;
    this._marchLowGlobalPipeline = marchLowGlobalP;
    this._marchLowDrivenDeckPipeline = marchLowDrivenDeckP;
    this._marchNightPipeline = marchNightP;
    this._marchLowNightPipeline = marchLowNightP;
    this._resolvePipeline = resolveP;
    this._resolveStationaryPipeline = resolveStationaryP;
    this._resolveMovingPipeline = resolveMovingP;
    this._compositeStartupPipeline = startupCompP;
    if (isStartupCompFull) {
      this._compositeFullPipeline = startupCompP;
    }
    this._skyShellPipeline = skyShellP;
    this._skyShellNoSlabPipeline = skyShellNoSlabP;
    this._skyShellDayNoSlabPipeline = skyShellDayNoSlabP;
    this._compositePrepassPipeline = compPrepassP;
    this._bloomPrefilterPipeline = bloomPreP;
    this._bloomDownPipeline = bloomDownP;
    this._bloomUpPipeline = bloomUpP;
    this._presentPipeline = presentP;

    // Warm secondary march variant & generic full-mode composite only after startup-critical pipelines finish
    // so the shader compiler thread pool stays 100% dedicated to first-frame readiness.
    this._startBackgroundWarmup(preferVdb);

    this._sharedGroup = dev.createBindGroup({
      layout: sharedLayout,
      entries: [
        { binding: 0, resource: { buffer: this._uniformBuffer } },
        { binding: 1, resource: this._repeatSampler },
        { binding: 2, resource: this._clampSampler },
        { binding: 3, resource: { buffer: this._phaseLutBuffer } },
      ],
    });
    this._emptyGroup = dev.createBindGroup({ layout: emptyGroupLayout, entries: [] });

    this._atmoComputeMaterialGroup = dev.createBindGroup({
      layout: atmoComputeMatLayout,
      entries: [
        { binding: 7, resource: tView },
        { binding: 8, resource: msView },
      ],
    });

    this._atmoComputeOutGroup = dev.createBindGroup({
      layout: atmoComputeOutLayout,
      entries: [
        { binding: 0, resource: skyViewV },
        { binding: 1, resource: aerialV },
      ],
    });

    if (this.timestampsSupported) {
      for (let i = 0; i < TIMESTAMP_SLOTS; i++) {
        const querySet = dev.createQuerySet({
          label: `ucTimestamps_${i}`,
          type: 'timestamp',
          count: TIMESTAMP_QUERIES,
        });
        this._querySets.add(querySet);
        const resolveBuffer = this._trackBuffer({
          label: `ucTsResolve_${i}`,
          size: TIMESTAMP_QUERIES * 8,
          usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
        });
        const readBuffer = this._trackBuffer({
          label: `ucTsRead_${i}`,
          size: TIMESTAMP_QUERIES * 8,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        this._tsRing.push({
          querySet,
          resolveBuffer,
          readBuffer,
          pending: false,
          mask: 0,
          isScene: false,
          frameIndex: 0,
          cpuEncodeMs: 0,
          teacherSamples: 0,
          secondaryMoonSkipped: false,
          marchPipelineLabel: '',
          atmoDirty: false,
        });
      }
    }
  }

  private _matchesStartupComposite(
    wantAnyShell: boolean,
    cameraHeightMetres: number,
    midAltMetres: number | undefined,
    highAltMetres: number | undefined
  ): boolean {
    if (!wantAnyShell) {
      return true;
    }
    const spec = this._compositeSpec;
    if (!spec.enableHigh) {
      return false;
    }
    if (
      !spec.enableNearSlab &&
      ((midAltMetres !== undefined && Math.abs(cameraHeightMetres - midAltMetres) < HIGH_SLAB_FADE_METRES) ||
        (highAltMetres !== undefined && Math.abs(cameraHeightMetres - highAltMetres) < HIGH_SLAB_FADE_METRES))
    ) {
      return false;
    }
    return true;
  }

  private _startBackgroundWarmup(startupUsedVdb: boolean): void {
    if (this._destroyed) {
      return;
    }
    const secondaryVdb = !startupUsedVdb;
    this._marchWarmupPromise = this.device
      .createRenderPipelineAsync({
        label: secondaryVdb ? 'ucMarchPipeline' : 'ucMarchPipelineNoVdb',
        layout: this._marchPipeLayout,
        vertex: { module: this._vertexModule, entryPoint: 'ucVertexMain' },
        fragment: {
          module: this._marchModule,
          entryPoint: 'ucMarchFragmentMain',
          constants: { UC_ENABLE_VDB: secondaryVdb ? 1 : 0 },
          targets: [{ format: 'rgba16float' }, { format: 'r32float' }],
        },
        primitive: { topology: 'triangle-list' },
      })
      .then((pipeline) => {
        if (!this._destroyed) {
          if (secondaryVdb) {
            this._marchPipeline = pipeline;
          } else {
            this._marchPipelineNoVdb = pipeline;
          }
        }
        this._marchWarmupPromise = undefined;
      })
      .catch((error: unknown) => {
        this._marchWarmupPromise = undefined;
        console.error('Failed to warm secondary UnifiedCloud march pipeline:', error);
      });

    if (
      !this._sceneIntegration &&
      !this._compositeFullPipeline &&
      this._compositeModule &&
      this._compositePipeLayout
    ) {
      this._compositeFullWarmupPromise = this.device
        .createRenderPipelineAsync({
          label: 'ucCompositePipeline',
          layout: this._compositePipeLayout,
          vertex: { module: this._vertexModule, entryPoint: 'ucVertexMain' },
          fragment: {
            module: this._compositeModule,
            entryPoint: 'ucCompositeFragmentMain',
            constants: { UC_ENABLE_HIGH: 1, UC_ENABLE_HIGH_NEAR_SLAB: 1 },
            targets: [{ format: 'rgba16float' }],
          },
          primitive: { topology: 'triangle-list' },
        })
        .then((pipeline) => {
          if (!this._destroyed) {
            this._compositeFullPipeline = pipeline;
          }
          this._compositeFullWarmupPromise = undefined;
        })
        .catch((error: unknown) => {
          this._compositeFullWarmupPromise = undefined;
          console.error('Failed to warm generic UnifiedCloud composite pipeline:', error);
        });
    }
  }

  private _setHighCloudPackTexture(id: UnifiedCloudHighPackId, pack: UnifiedCloudHighPackAsset): GPUTexture {
    const prev = this._highPackTextures.get(id);
    if (prev) {
      this._releaseTexture(prev);
    }
    const tex = this._uploadBitmap2D(pack.bitmap, `ucHighCloud_${id}`);
    this._highPackTextures.set(id, tex);
    this._highPackViews.set(id, tex.createView());
    this._highPackMeta.set(id, {
      midTauMax: pack.midTauMax,
      highTauMax: pack.highTauMax,
      uvOffsetX: pack.uvOffsetX,
      uvOffsetY: pack.uvOffsetY,
      midSigmaM: pack.midSigmaM,
      highSigmaM: pack.highSigmaM,
      midGain: pack.midGain,
      highGain: pack.highGain,
      phaseG: pack.phaseG,
      phaseG2: pack.phaseG2,
      phaseBlend: pack.phaseBlend,
      msContrib: pack.msContrib,
      msOcc: pack.msOcc,
      msEcc: pack.msEcc,
      shadowWeight: pack.shadowWeight,
      albedoMid: pack.albedoMid ?? 0.96,
    });
    return tex;
  }

  private _clearMaterialPairGroups(): void {
    this._materialPairGroups.clear();
    this._compositeMaterialPairGroups.clear();
    this._compositePrepassMaterialPairGroups.clear();
  }

  private _getCompositePrepassMaterialGroup(
    midAtlasId: CloudShellAtlasId | undefined,
    highAtlasId: CloudShellAtlasId | undefined
  ): GPUBindGroup {
    const key = `${midAtlasId ?? '_default'}|${highAtlasId ?? '_default'}`;
    const cached = this._compositePrepassMaterialPairGroups.get(key);
    if (cached) {
      return cached;
    }
    const midView = (midAtlasId ? this._highPackViews.get(midAtlasId) : undefined) ?? this._defaultHighView;
    const highView =
      (highAtlasId ? this._highPackViews.get(highAtlasId) : undefined) ?? this._defaultHighView;
    const group = this.device.createBindGroup({
      layout: this._compositePrepassMaterialLayout,
      entries: [
        ...this._compositePrepassBaseMaterialEntries,
        { binding: 12, resource: midView },
        { binding: 13, resource: this._globalCloudView },
        { binding: 14, resource: highView },
      ],
    });
    this._compositePrepassMaterialPairGroups.set(key, group);
    return group;
  }

  private _getMaterialBindGroup(
    midAtlasId: CloudShellAtlasId | undefined,
    highAtlasId: CloudShellAtlasId | undefined,
    forComposite: boolean
  ): GPUBindGroup {
    const key = `${midAtlasId ?? '_default'}|${highAtlasId ?? '_default'}`;
    const cache = forComposite ? this._compositeMaterialPairGroups : this._materialPairGroups;
    const cached = cache.get(key);
    if (cached) {
      return cached;
    }
    const midView = (midAtlasId ? this._highPackViews.get(midAtlasId) : undefined) ?? this._defaultHighView;
    const highView =
      (highAtlasId ? this._highPackViews.get(highAtlasId) : undefined) ?? this._defaultHighView;
    const group = this.device.createBindGroup({
      layout: forComposite ? this._compositeMaterialLayout : this._materialLayout,
      entries: [
        ...(forComposite ? this._compositeBaseMaterialEntries : this._baseMaterialEntries),
        { binding: 12, resource: midView },
        { binding: 13, resource: this._globalCloudView },
        { binding: 14, resource: highView },
      ],
    });
    cache.set(key, group);
    return group;
  }

  private _generateMipmaps(
    mipTextures: readonly GPUTexture[],
    sampler: GPUSampler = this._repeatSampler,
    maxLayers?: number
  ): void {
    const dev = this.device;
    const enc = dev.createCommandEncoder({ label: 'ucMipGenerate' });
    let encoded = false;
    for (const tex of mipTextures) {
      const layerCount = Math.min(tex.depthOrArrayLayers, maxLayers ?? tex.depthOrArrayLayers);
      for (let layer = 0; layer < layerCount; layer++) {
        for (let level = 1; level < tex.mipLevelCount; level++) {
          const srcView = tex.createView({
            dimension: '2d',
            baseArrayLayer: layer,
            arrayLayerCount: 1,
            baseMipLevel: level - 1,
            mipLevelCount: 1,
          });
          const dstView = tex.createView({
            dimension: '2d',
            baseArrayLayer: layer,
            arrayLayerCount: 1,
            baseMipLevel: level,
            mipLevelCount: 1,
          });
          const bg = dev.createBindGroup({
            layout: this._mipLayout,
            entries: [
              { binding: 0, resource: sampler },
              { binding: 1, resource: srcView },
            ],
          });
          const pass = enc.beginRenderPass({
            colorAttachments: [
              { view: dstView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
            ],
          });
          pass.setPipeline(this._mipPipeline);
          pass.setBindGroup(0, bg);
          pass.draw(3);
          pass.end();
          encoded = true;
        }
      }
    }
    if (encoded) {
      dev.queue.submit([enc.finish()]);
    }
  }

  /** Compile the untimed Monte Carlo Teacher pipeline asynchronously on first entry into teacher mode. */
  private _ensureTeacherPipeline(): GPURenderPipeline | undefined {
    if (this._teacherPipeline) {
      return this._teacherPipeline;
    }
    if (!this._teacherCompilePromise && !this._destroyed) {
      const teacherMod = this.device.createShaderModule({
        label: 'ucTeacher',
        code: [
          scatteringUtilsCode,
          atmosphereSourceIntegralCode,
          commonCode,
          atmoLutCode,
          weatherCode,
          fieldCode,
          teacherCode,
        ].join('\n'),
      });
      this._teacherCompilePromise = this.device
        .createRenderPipelineAsync({
          label: 'ucTeacherPipeline',
          layout: this._teacherPipeLayout,
          vertex: { module: this._vertexModule, entryPoint: 'ucVertexMain' },
          fragment: {
            module: teacherMod,
            entryPoint: 'ucTeacherFragmentMain',
            targets: [{ format: 'rgba32float' }],
          },
          primitive: { topology: 'triangle-list' },
        })
        .then((pipeline) => {
          if (!this._destroyed) {
            this._teacherPipeline = pipeline;
          }
          this._teacherCompilePromise = undefined;
        })
        .catch((error: unknown) => {
          this._teacherCompilePromise = undefined;
          console.error('Failed to compile lazy UnifiedCloud teacher pipeline:', error);
        });
    }
    return undefined;
  }

  private _copyArrayMips(enc: GPUCommandEncoder, src: GPUTexture, dst: GPUTexture, layerCount: number): void {
    for (let level = 0; level < src.mipLevelCount; level++) {
      const mw = Math.max(1, src.width >> level);
      const mh = Math.max(1, src.height >> level);
      enc.copyTextureToTexture(
        { texture: src, mipLevel: level, origin: { x: 0, y: 0, z: 0 } },
        { texture: dst, mipLevel: level, origin: { x: 0, y: 0, z: 0 } },
        [mw, mh, layerCount]
      );
    }
  }

  private _blitIntoArraySlice(
    enc: GPUCommandEncoder,
    srcView: GPUTextureView,
    dst: GPUTexture,
    layer: number,
    sampler: GPUSampler,
    mipLevel = 0,
    stretch = false
  ): void {
    const dstView = dst.createView({
      dimension: '2d',
      baseArrayLayer: layer,
      arrayLayerCount: 1,
      baseMipLevel: mipLevel,
      mipLevelCount: 1,
    });
    const bg = this.device.createBindGroup({
      layout: this._mipLayout,
      entries: [
        { binding: 0, resource: sampler },
        { binding: 1, resource: srcView },
      ],
    });
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: dstView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }],
    });
    pass.setPipeline(stretch ? this._stretchBlitPipeline : this._mipPipeline);
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
  }

  private _encodeSliceMips(
    enc: GPUCommandEncoder,
    tex: GPUTexture,
    layer: number,
    sampler: GPUSampler
  ): void {
    for (let level = 1; level < tex.mipLevelCount; level++) {
      const srcView = tex.createView({
        dimension: '2d',
        baseArrayLayer: layer,
        arrayLayerCount: 1,
        baseMipLevel: level - 1,
        mipLevelCount: 1,
      });
      this._blitIntoArraySlice(enc, srcView, tex, layer, sampler, level);
    }
  }

  private _transferGlobalSlices(
    enc: GPUCommandEncoder,
    src: GPUTexture,
    dst: GPUTexture,
    layerCount: number
  ): void {
    if (src.width === dst.width && src.height === dst.height && src.mipLevelCount === dst.mipLevelCount) {
      this._copyArrayMips(enc, src, dst, layerCount);
      return;
    }
    for (let layer = 0; layer < layerCount; layer++) {
      const srcView = src.createView({
        dimension: '2d',
        baseArrayLayer: layer,
        arrayLayerCount: 1,
        baseMipLevel: 0,
        mipLevelCount: 1,
      });
      this._blitIntoArraySlice(enc, srcView, dst, layer, this._equirectSampler, 0, true);
      this._encodeSliceMips(enc, dst, layer, this._equirectSampler);
    }
  }

  private _writeWeatherSourceToTexture(
    src: UnifiedCloudWeatherSource,
    dst: GPUTexture,
    originZ: number
  ): void {
    if ('data' in src) {
      this.device.queue.writeTexture(
        { texture: dst, origin: { x: 0, y: 0, z: originZ } },
        src.data,
        { bytesPerRow: src.width * 4, rowsPerImage: src.height },
        [src.width, src.height, 1]
      );
      return;
    }
    this.device.queue.copyExternalImageToTexture(
      { source: src },
      { texture: dst, origin: { x: 0, y: 0, z: originZ }, premultipliedAlpha: false },
      [src.width, src.height]
    );
  }

  private _uploadStagingWeather2D(src: UnifiedCloudWeatherSource, label: string): GPUTexture {
    const tex = this.device.createTexture({
      label,
      size: [src.width, src.height],
      format: 'rgba8unorm',
      mipLevelCount: 1,
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this._writeWeatherSourceToTexture(src, tex, 0);
    return tex;
  }

  private _uploadGlobalCloudArray(
    layer0: UnifiedCloudWeatherSource,
    layer1: UnifiedCloudWeatherSource | undefined,
    label: string
  ): { readonly tex: GPUTexture; readonly hasLayer1: boolean } {
    const w = layer0.width;
    const h = layer0.height;
    if (w !== h * 2) {
      throw new RangeError('Unified cloud global map must be a 2:1 equirectangular weather grid.');
    }
    const hasLayer1 = layer1 !== undefined && layer1.width > 1 && layer1.height > 1;
    if (hasLayer1 && (layer1.width !== w || layer1.height !== h)) {
      throw new RangeError(
        `Unified cloud globalWeatherLayer1 (${layer1.width}x${layer1.height}) must match globalCloudMap (${w}x${h}).`
      );
    }
    const mipLevelCount = 1 + Math.floor(Math.log2(Math.max(w, h)));
    const tex = this._trackTexture({
      label,
      size: [w, h, 2],
      format: 'rgba8unorm',
      mipLevelCount,
      usage:
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this._writeWeatherSourceToTexture(layer0, tex, 0);
    if (hasLayer1) {
      this._writeWeatherSourceToTexture(layer1, tex, 1);
    }
    return { tex, hasLayer1 };
  }

  private _uploadGlobalCloudFallback(label: string): GPUTexture {
    const tex = this._trackTexture({
      label,
      size: [1, 1, 2],
      format: 'rgba8unorm',
      mipLevelCount: 1,
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
    });
    const data = new Uint8Array([128, 72, 88, 96, 0, 128, 128, 128]) as Uint8Array<ArrayBuffer>;
    this.device.queue.writeTexture({ texture: tex }, data, { bytesPerRow: 4, rowsPerImage: 1 }, [1, 1, 2]);
    return tex;
  }

  private _uploadBitmap2D(bitmap: ImageBitmap, label: string): GPUTexture {
    const mipLevelCount = 1 + Math.floor(Math.log2(Math.max(bitmap.width, bitmap.height)));
    const tex = this._trackTexture({
      label,
      size: [bitmap.width, bitmap.height],
      format: 'rgba8unorm',
      mipLevelCount,
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.device.queue.copyExternalImageToTexture(
      { source: bitmap },
      { texture: tex, premultipliedAlpha: false },
      [bitmap.width, bitmap.height]
    );
    return tex;
  }

  private _uploadRaw2D(
    data: Uint8Array<ArrayBuffer>,
    width: number,
    height: number,
    label: string
  ): GPUTexture {
    const mipLevelCount = 1 + Math.floor(Math.log2(Math.max(width, height)));
    const tex = this._trackTexture({
      label,
      size: [width, height],
      format: 'rgba8unorm',
      mipLevelCount,
      usage:
        mipLevelCount > 1
          ? GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT
          : GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
    });
    this.device.queue.writeTexture({ texture: tex }, data, { bytesPerRow: width * 4, rowsPerImage: height }, [
      width,
      height,
    ]);
    return tex;
  }

  private _bakeDetailVolume64(
    rawDetail32: Uint8Array<ArrayBuffer>,
    bakeLayout: GPUBindGroupLayout,
    bakePipe: GPUComputePipeline,
    mipLayout: GPUBindGroupLayout,
    mipPipe: GPUComputePipeline
  ): GPUTexture {
    const dev = this.device;
    const srcTex = dev.createTexture({
      label: 'ucDetailSrc32Tmp',
      size: [32, 32, 32],
      dimension: '3d',
      format: 'r8unorm',
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
    });
    dev.queue.writeTexture(
      { texture: srcTex, mipLevel: 0 },
      rawDetail32,
      { bytesPerRow: 32, rowsPerImage: 32 },
      [32, 32, 32]
    );
    const dstTex = this._trackTexture({
      label: 'ucDetail',
      size: [64, 64, 64],
      mipLevelCount: 3,
      dimension: '3d',
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    const mip0View = dstTex.createView({ dimension: '3d', baseMipLevel: 0, mipLevelCount: 1 });
    const mip1View = dstTex.createView({ dimension: '3d', baseMipLevel: 1, mipLevelCount: 1 });
    const mip2View = dstTex.createView({ dimension: '3d', baseMipLevel: 2, mipLevelCount: 1 });
    const bakeGroup = dev.createBindGroup({
      layout: bakeLayout,
      entries: [
        { binding: 0, resource: srcTex.createView({ dimension: '3d' }) },
        { binding: 1, resource: this._repeatSampler },
        { binding: 2, resource: mip0View },
      ],
    });
    const mip1Group = dev.createBindGroup({
      layout: mipLayout,
      entries: [
        { binding: 3, resource: mip0View },
        { binding: 4, resource: mip1View },
      ],
    });
    const mip2Group = dev.createBindGroup({
      layout: mipLayout,
      entries: [
        { binding: 3, resource: mip1View },
        { binding: 4, resource: mip2View },
      ],
    });
    const enc = dev.createCommandEncoder({ label: 'ucBakeDetailVolume64' });
    const pass0 = enc.beginComputePass({ label: 'ucDetailBakePass' });
    pass0.setPipeline(bakePipe);
    pass0.setBindGroup(0, bakeGroup);
    pass0.dispatchWorkgroups(16, 16, 16);
    pass0.end();
    const pass1 = enc.beginComputePass({ label: 'ucDetailMip1Pass' });
    pass1.setPipeline(mipPipe);
    pass1.setBindGroup(0, mip1Group);
    pass1.dispatchWorkgroups(8, 8, 8);
    pass1.end();
    const pass2 = enc.beginComputePass({ label: 'ucDetailMip2Pass' });
    pass2.setPipeline(mipPipe);
    pass2.setBindGroup(0, mip2Group);
    pass2.dispatchWorkgroups(4, 4, 4);
    pass2.end();
    dev.queue.submit([enc.finish()]);
    void dev.queue.onSubmittedWorkDone().then(() => {
      srcTex.destroy();
    });
    return dstTex;
  }

  private _bakeProceduralHeroAtlas(
    shapeTex: GPUTexture,
    curlTex: GPUTexture,
    densityLayout: GPUBindGroupLayout,
    densityPipe: GPUComputePipeline,
    aoLayout: GPUBindGroupLayout,
    aoPipe: GPUComputePipeline
  ): GPUTexture {
    const dev = this.device;
    const scaffoldData = buildProceduralHeroScaffold();
    const scaffoldTex = dev.createTexture({
      label: 'ucHeroScaffoldTmp',
      size: [HERO_SCAFFOLD_WIDTH, HERO_SCAFFOLD_HEIGHT, HERO_SCAFFOLD_DEPTH],
      dimension: '3d',
      format: 'r8unorm',
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
    });
    dev.queue.writeTexture(
      { texture: scaffoldTex, mipLevel: 0 },
      scaffoldData,
      { bytesPerRow: HERO_SCAFFOLD_WIDTH, rowsPerImage: HERO_SCAFFOLD_HEIGHT },
      [HERO_SCAFFOLD_WIDTH, HERO_SCAFFOLD_HEIGHT, HERO_SCAFFOLD_DEPTH]
    );

    const densityTmpTex = dev.createTexture({
      label: 'ucHeroDensityTmp',
      size: [HERO_ATLAS_WIDTH, HERO_ATLAS_HEIGHT, HERO_ATLAS_DEPTH],
      dimension: '3d',
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    const atlasTex = this._trackTexture({
      label: 'ucVdbAtlas',
      size: [HERO_ATLAS_WIDTH, HERO_ATLAS_HEIGHT, HERO_ATLAS_DEPTH],
      dimension: '3d',
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });

    const densityTmpView = densityTmpTex.createView({ dimension: '3d' });
    const densityGroup = dev.createBindGroup({
      layout: densityLayout,
      entries: [
        { binding: 0, resource: scaffoldTex.createView({ dimension: '3d' }) },
        { binding: 1, resource: curlTex.createView({ dimension: '3d' }) },
        { binding: 2, resource: shapeTex.createView({ dimension: '3d' }) },
        { binding: 3, resource: this._repeatSampler },
        { binding: 4, resource: this._clampSampler },
        { binding: 5, resource: densityTmpView },
      ],
    });
    const aoGroup = dev.createBindGroup({
      layout: aoLayout,
      entries: [
        { binding: 4, resource: this._clampSampler },
        { binding: 6, resource: densityTmpView },
        { binding: 7, resource: atlasTex.createView({ dimension: '3d' }) },
      ],
    });

    const wgX = Math.ceil(HERO_ATLAS_WIDTH / 4);
    const wgY = Math.ceil(HERO_ATLAS_HEIGHT / 4);
    const wgZ = Math.ceil(HERO_ATLAS_DEPTH / 4);
    const enc = dev.createCommandEncoder({ label: 'ucBakeProceduralHeroAtlas' });
    const pass0 = enc.beginComputePass({ label: 'ucHeroBakeDensityPass' });
    pass0.setPipeline(densityPipe);
    pass0.setBindGroup(0, densityGroup);
    pass0.dispatchWorkgroups(wgX, wgY, wgZ);
    pass0.end();
    const pass1 = enc.beginComputePass({ label: 'ucHeroBakeAoPass' });
    pass1.setPipeline(aoPipe);
    pass1.setBindGroup(0, aoGroup);
    pass1.dispatchWorkgroups(wgX, wgY, wgZ);
    pass1.end();
    dev.queue.submit([enc.finish()]);
    void dev.queue.onSubmittedWorkDone().then(() => {
      scaffoldTex.destroy();
      densityTmpTex.destroy();
    });
    return atlasTex;
  }

  private _uploadVolume3D(
    data: Uint8Array<ArrayBuffer>,
    width: number,
    height: number,
    depth: number,
    format: 'r8unorm' | 'rg8unorm' | 'rgba8unorm',
    label: string,
    generateMips = false
  ): GPUTexture {
    const bpp = format === 'rgba8unorm' ? 4 : format === 'rg8unorm' ? 2 : 1;
    const minDim = Math.min(width, height, depth);
    const mipLevelCount = generateMips && minDim >= 16 ? Math.min(4, 1 + Math.floor(Math.log2(minDim))) : 1;
    const tex = this._trackTexture({
      label,
      size: [width, height, depth],
      mipLevelCount,
      dimension: '3d',
      format,
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
    });
    this.device.queue.writeTexture(
      { texture: tex, mipLevel: 0 },
      data,
      { bytesPerRow: width * bpp, rowsPerImage: height },
      [width, height, depth]
    );
    if (mipLevelCount > 1) {
      let src = data;
      let sw = width;
      let sh = height;
      let sd = depth;
      for (let level = 1; level < mipLevelCount; level++) {
        const dw = Math.max(1, sw >> 1);
        const dh = Math.max(1, sh >> 1);
        const dd = Math.max(1, sd >> 1);
        const dst = new Uint8Array(dw * dh * dd * bpp) as Uint8Array<ArrayBuffer>;
        const sSlice = sw * sh;
        for (let z = 0; z < dd; z++) {
          const z0 = z * 2;
          const z1 = Math.min(sd - 1, z0 + 1);
          const dZOff = z * dw * dh;
          for (let y = 0; y < dh; y++) {
            const y0 = y * 2;
            const y1 = Math.min(sh - 1, y0 + 1);
            const dRow = (dZOff + y * dw) * bpp;
            for (let x = 0; x < dw; x++) {
              const x0 = x * 2;
              const x1 = Math.min(sw - 1, x0 + 1);
              const i000 = (z0 * sSlice + y0 * sw + x0) * bpp;
              const i100 = (z0 * sSlice + y0 * sw + x1) * bpp;
              const i010 = (z0 * sSlice + y1 * sw + x0) * bpp;
              const i110 = (z0 * sSlice + y1 * sw + x1) * bpp;
              const i001 = (z1 * sSlice + y0 * sw + x0) * bpp;
              const i101 = (z1 * sSlice + y0 * sw + x1) * bpp;
              const i011 = (z1 * sSlice + y1 * sw + x0) * bpp;
              const i111 = (z1 * sSlice + y1 * sw + x1) * bpp;
              const dIdx = dRow + x * bpp;
              for (let c = 0; c < bpp; c++) {
                dst[dIdx + c] =
                  (src[i000 + c]! +
                    src[i100 + c]! +
                    src[i010 + c]! +
                    src[i110 + c]! +
                    src[i001 + c]! +
                    src[i101 + c]! +
                    src[i011 + c]! +
                    src[i111 + c]! +
                    4) >>
                  3;
              }
            }
          }
        }
        this.device.queue.writeTexture(
          { texture: tex, mipLevel: level },
          dst,
          { bytesPerRow: dw * bpp, rowsPerImage: dh },
          [dw, dh, dd]
        );
        src = dst;
        sw = dw;
        sh = dh;
        sd = dd;
      }
    }
    return tex;
  }

  private async _bakeAtmosphereLuts(): Promise<void> {
    const dev = this.device;
    const km = this._resolvedAtmo.km;
    const std = atmosphereQualities.standard;

    // 18 slots of 512 bytes each: [0]=T, [1]=MS, [2..17]=skyIrradiance rows 0..15.
    const slotStride = 512;
    const bakeBytes = new Float32Array((18 * slotStride) / 4);
    const fillBase = (slot: number, d0: number, d1: number, d2: number, d3: number): void => {
      const o = (slot * slotStride) / 4;
      bakeBytes.set(
        [km.bottomRadius, km.bottomRadius + km.atmosphereHeight, km.rayleighScaleHeight, km.mieScaleHeight],
        o + 0
      );
      bakeBytes.set([...km.rayleighScattering, km.mieAnisotropy], o + 4);
      bakeBytes.set([...km.mieScattering, 0], o + 8);
      bakeBytes.set([...km.mieExtinction, 0], o + 12);
      bakeBytes.set([...km.absorptionExtinction, 0], o + 16);
      bakeBytes.set([km.ozoneLowerHeight, km.ozonePeakHeight, km.ozoneUpperHeight, 0], o + 20);
      bakeBytes.set([...km.groundAlbedo, 0], o + 24);
      bakeBytes.set([0, 0, km.bottomRadius, 0], o + 28);
      bakeBytes.set([0.001, 0.001, 0.001, 1], o + 32);
      bakeBytes.set([0, 0, 1, 0], o + 36);
      bakeBytes.set([1, 0, 0, 0], o + 40);
      bakeBytes.set([0, 1, 0, 0], o + 44);
      bakeBytes.set([d0, d1, d2, d3], o + 68);
    };
    fillBase(0, 0, std.transmittance[1], std.transmittance[2], 0);
    fillBase(1, 0, std.multipleScattering[1], std.multipleScattering[2], std.multipleScattering[3]);
    for (let row = 0; row < 16; row++) {
      fillBase(2 + row, row, 0, 0, 0);
    }

    const bakeBuf = dev.createBuffer({
      label: 'ucAtmoBakeUniforms',
      size: bakeBytes.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    dev.queue.writeBuffer(bakeBuf, 0, bakeBytes);

    try {
      const emptyLayout = dev.createBindGroupLayout({ entries: [] });
      const uboLayout = dev.createBindGroupLayout({
        entries: [
          {
            binding: 0,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 512 },
          },
        ],
      });
      const tMatLayout = dev.createBindGroupLayout({
        entries: [
          {
            binding: 0,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' },
          },
        ],
      });
      const msMatLayout = dev.createBindGroupLayout({
        entries: [
          {
            binding: 0,
            visibility: GPUShaderStage.COMPUTE,
            texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
          },
          {
            binding: 1,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' },
          },
        ],
      });
      const skyMatLayout = dev.createBindGroupLayout({
        entries: [
          {
            binding: 0,
            visibility: GPUShaderStage.COMPUTE,
            texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
          },
          {
            binding: 1,
            visibility: GPUShaderStage.COMPUTE,
            texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
          },
          {
            binding: 2,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' },
          },
        ],
      });
      const tMod = dev.createShaderModule({
        label: 'ucBakeT',
        code: atmosphereMediumCode + '\n' + transmittanceCode,
      });
      const msMod = dev.createShaderModule({
        label: 'ucBakeMS',
        code: atmosphereMediumCode + '\n' + multipleScatteringCode,
      });
      const skyMod = dev.createShaderModule({
        label: 'ucBakeSkyIrr',
        code: cloudAtmosphereCode + '\n' + skyIrradianceCode,
      });

      const [tPipe, msPipe, skyPipe] = await Promise.all([
        dev.createComputePipelineAsync({
          layout: dev.createPipelineLayout({ bindGroupLayouts: [emptyLayout, uboLayout, tMatLayout] }),
          compute: { module: tMod, entryPoint: 'atmosphereComputeMain' },
        }),
        dev.createComputePipelineAsync({
          layout: dev.createPipelineLayout({ bindGroupLayouts: [emptyLayout, uboLayout, msMatLayout] }),
          compute: { module: msMod, entryPoint: 'atmosphereComputeMain' },
        }),
        dev.createComputePipelineAsync({
          layout: dev.createPipelineLayout({ bindGroupLayouts: [emptyLayout, uboLayout, skyMatLayout] }),
          compute: { module: skyMod, entryPoint: 'cloudSkyIrradianceMain' },
        }),
      ]);
      if (this._destroyed) {
        return;
      }

      const emptyBg = dev.createBindGroup({ layout: emptyLayout, entries: [] });
      const uboBg = dev.createBindGroup({
        layout: uboLayout,
        entries: [{ binding: 0, resource: { buffer: bakeBuf, size: 512 } }],
      });
      const tView = this._transmittanceTex.createView();
      const msView = this._multiScatterTex.createView();
      const skyView = this._skyIrradianceTex.createView();

      const enc = dev.createCommandEncoder({ label: 'ucAtmoBake' });

      // Bake Transmittance LUT (256x64).
      {
        const pass = enc.beginComputePass({ label: 'ucBakeTransmittance' });
        pass.setPipeline(tPipe);
        pass.setBindGroup(0, emptyBg);
        pass.setBindGroup(1, uboBg, [0]);
        pass.setBindGroup(
          2,
          dev.createBindGroup({ layout: tMatLayout, entries: [{ binding: 0, resource: tView }] })
        );
        pass.dispatchWorkgroups(Math.ceil(std.transmittance[0] / 8), Math.ceil(std.transmittance[1] / 8));
        pass.end();
      }
      // Bake Multiple Scattering LUT (32x32).
      {
        const pass = enc.beginComputePass({ label: 'ucBakeMultiScatter' });
        pass.setPipeline(msPipe);
        pass.setBindGroup(0, emptyBg);
        pass.setBindGroup(1, uboBg, [slotStride]);
        pass.setBindGroup(
          2,
          dev.createBindGroup({
            layout: msMatLayout,
            entries: [
              { binding: 0, resource: tView },
              { binding: 1, resource: msView },
            ],
          })
        );
        pass.dispatchWorkgroups(
          Math.ceil(std.multipleScattering[0] / 8),
          Math.ceil(std.multipleScattering[1] / 8)
        );
        pass.end();
      }
      // Bake Sky Irradiance LUT (32x16).
      {
        const pass = enc.beginComputePass({ label: 'ucBakeSkyIrradiance' });
        pass.setPipeline(skyPipe);
        pass.setBindGroup(0, emptyBg);
        pass.setBindGroup(
          2,
          dev.createBindGroup({
            layout: skyMatLayout,
            entries: [
              { binding: 0, resource: tView },
              { binding: 1, resource: msView },
              { binding: 2, resource: skyView },
            ],
          })
        );
        for (let row = 0; row < 16; row++) {
          pass.setBindGroup(1, uboBg, [(2 + row) * slotStride]);
          pass.dispatchWorkgroups(4);
        }
        pass.end();
      }

      dev.queue.submit([enc.finish()]);
    } finally {
      bakeBuf.destroy();
    }
  }

  private _ensureTargets(width: number, height: number, quality: UnifiedCloudQuality): SizeTargets {
    const stride = unifiedCloudQualitySpecs[quality].bayerStride;
    const lowWidth = Math.max(1, Math.ceil(width / stride));
    const lowHeight = Math.max(1, Math.ceil(height / stride));
    const shellStride = quality === 'low' ? 4 : 2;
    const shellWidth = Math.max(1, Math.ceil(width / shellStride));
    const shellHeight = Math.max(1, Math.ceil(height / shellStride));
    const existing = this._targets;
    if (
      existing &&
      existing.width === width &&
      existing.height === height &&
      existing.lowWidth === lowWidth &&
      existing.lowHeight === lowHeight &&
      existing.shellWidth === shellWidth &&
      existing.shellHeight === shellHeight
    ) {
      return existing;
    }
    this._releaseSizeTargets();

    const dev = this.device;
    const rtUsage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;
    const marchColor = this._trackTexture({
      label: 'ucMarchColor',
      size: [lowWidth, lowHeight],
      format: 'rgba16float',
      usage: rtUsage,
    });
    const marchFront = this._trackTexture({
      label: 'ucMarchFront',
      size: [lowWidth, lowHeight],
      format: 'r32float',
      usage: rtUsage,
    });
    const skyShellBack = this._trackTexture({
      label: 'ucSkyShellBack',
      size: [shellWidth, shellHeight],
      format: 'rgba16float',
      usage: rtUsage,
    });
    const skyShellFront = this._trackTexture({
      label: 'ucSkyShellFront',
      size: [shellWidth, shellHeight],
      format: 'rgba16float',
      usage: rtUsage,
    });
    const histColor: [GPUTexture, GPUTexture] = [
      this._trackTexture({
        label: 'ucHistColor0',
        size: [width, height],
        format: 'rgba16float',
        usage: rtUsage,
      }),
      this._trackTexture({
        label: 'ucHistColor1',
        size: [width, height],
        format: 'rgba16float',
        usage: rtUsage,
      }),
    ];
    const histFront: [GPUTexture, GPUTexture] = [
      this._trackTexture({
        label: 'ucHistFront0',
        size: [width, height],
        format: 'r32float',
        usage: rtUsage,
      }),
      this._trackTexture({
        label: 'ucHistFront1',
        size: [width, height],
        format: 'r32float',
        usage: rtUsage,
      }),
    ];
    const histMeta: [GPUTexture, GPUTexture] = [
      this._trackTexture({ label: 'ucHistMeta0', size: [width, height], format: 'rg8unorm', usage: rtUsage }),
      this._trackTexture({ label: 'ucHistMeta1', size: [width, height], format: 'rg8unorm', usage: rtUsage }),
    ];

    const marchColorView = marchColor.createView();
    const marchFrontView = marchFront.createView();
    const skyShellBackView = skyShellBack.createView();
    const skyShellFrontView = skyShellFront.createView();
    const histColorView: [GPUTextureView, GPUTextureView] = [
      histColor[0].createView(),
      histColor[1].createView(),
    ];
    const histFrontView: [GPUTextureView, GPUTextureView] = [
      histFront[0].createView(),
      histFront[1].createView(),
    ];
    const histMetaView: [GPUTextureView, GPUTextureView] = [
      histMeta[0].createView(),
      histMeta[1].createView(),
    ];

    // Linear HDR scene target (allocated immediately for Lab Bloom+Present, or lazily on Teacher fallback in scene-integration mode -> saves 28.13 MiB at 1440p).
    let hdrScene: GPUTexture | undefined;
    let hdrSceneView: GPUTextureView | undefined;
    const bloomMips: GPUTexture[] = [];
    const bloomViews: GPUTextureView[] = [];
    const bloomDownGroups: GPUBindGroup[] = [];
    const bloomUpGroups: GPUBindGroup[] = [];
    let presentGroup: GPUBindGroup | undefined;
    if (!this._sceneIntegration) {
      hdrScene = this._trackTexture({
        label: 'ucHdrScene',
        size: [width, height],
        format: 'rgba16float',
        usage: rtUsage,
      });
      hdrSceneView = hdrScene.createView();
      let bw = width;
      let bh = height;
      for (let lvl = 0; lvl < 6; lvl++) {
        bw = Math.max(1, Math.floor(bw / 2));
        bh = Math.max(1, Math.floor(bh / 2));
        const tex = this._trackTexture({
          label: `ucBloomMip_${lvl}`,
          size: [bw, bh],
          format: 'rgba16float',
          usage: rtUsage,
        });
        bloomMips.push(tex);
        bloomViews.push(tex.createView());
      }
      bloomDownGroups.push(
        dev.createBindGroup({
          layout: this._bloomSrcLayout!,
          entries: [{ binding: 0, resource: hdrSceneView }],
        })
      );
      for (let lvl = 0; lvl < 5; lvl++) {
        bloomDownGroups.push(
          dev.createBindGroup({
            layout: this._bloomSrcLayout!,
            entries: [{ binding: 0, resource: bloomViews[lvl]! }],
          })
        );
      }
      for (let lvl = 5; lvl >= 1; lvl--) {
        bloomUpGroups.push(
          dev.createBindGroup({
            layout: this._bloomSrcLayout!,
            entries: [{ binding: 0, resource: bloomViews[lvl]! }],
          })
        );
      }
      presentGroup = dev.createBindGroup({
        layout: this._presentLayout!,
        entries: [
          { binding: 0, resource: hdrSceneView },
          { binding: 1, resource: bloomViews[0]! },
        ],
      });
    }

    const makeResolveGroup = (readIdx: 0 | 1): GPUBindGroup =>
      dev.createBindGroup({
        layout: this._resolveLayout,
        entries: [
          { binding: 0, resource: marchColorView },
          { binding: 1, resource: marchFrontView },
          { binding: 2, resource: histColorView[readIdx] },
          { binding: 3, resource: histFrontView[readIdx] },
          { binding: 4, resource: histMetaView[readIdx] },
        ],
      });

    const targets: SizeTargets = {
      width,
      height,
      lowWidth,
      lowHeight,
      shellWidth,
      shellHeight,
      quality,
      marchColor,
      marchFront,
      marchColorView,
      marchFrontView,
      skyShellBack,
      skyShellFront,
      skyShellBackView,
      skyShellFrontView,
      histColor,
      histFront,
      histMeta,
      histColorView,
      histFrontView,
      histMetaView,
      teacherAccum: undefined,
      teacherAccumView: undefined,
      resolveGroups: [makeResolveGroup(0), makeResolveGroup(1)],
      teacherGroups: undefined,
      compositeRealtimeGroups: this._sceneIntegration
        ? undefined
        : [
            dev.createBindGroup({
              layout: this._compositeLayout!,
              entries: [
                { binding: 0, resource: histColorView[0] },
                { binding: 1, resource: histFrontView[0] },
                { binding: 2, resource: histMetaView[0] },
              ],
            }),
            dev.createBindGroup({
              layout: this._compositeLayout!,
              entries: [
                { binding: 0, resource: histColorView[1] },
                { binding: 1, resource: histFrontView[1] },
                { binding: 2, resource: histMetaView[1] },
              ],
            }),
          ],
      compositePrepassRealtimeGroups: this._sceneIntegration
        ? undefined
        : [
            dev.createBindGroup({
              layout: this._compositePrepassLayout!,
              entries: [
                { binding: 0, resource: histColorView[0] },
                { binding: 1, resource: histFrontView[0] },
                { binding: 2, resource: histMetaView[0] },
                { binding: 4, resource: skyShellBackView },
                { binding: 5, resource: skyShellFrontView },
              ],
            }),
            dev.createBindGroup({
              layout: this._compositePrepassLayout!,
              entries: [
                { binding: 0, resource: histColorView[1] },
                { binding: 1, resource: histFrontView[1] },
                { binding: 2, resource: histMetaView[1] },
                { binding: 4, resource: skyShellBackView },
                { binding: 5, resource: skyShellFrontView },
              ],
            }),
          ],
      compositeTeacherGroups: undefined,
      hdrScene,
      hdrSceneView,
      bloomMips,
      bloomViews,
      bloomDownGroups,
      bloomUpGroups,
      presentGroup,
    };

    this._targets = targets;
    this._histValid = false;
    this._teacherSamples = 0;
    return targets;
  }

  /** Lazily allocate the two full-res FP32 Teacher accumulators (112.5 MiB at 1440p) only on Teacher entry. */
  private _ensureTeacherTargets(targets: SizeTargets): void {
    if (targets.teacherAccum !== undefined) {
      return;
    }
    const dev = this.device;
    const rtUsage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;
    const teacherAccum: [GPUTexture, GPUTexture] = [
      this._trackTexture({
        label: 'ucTeacher0',
        size: [targets.width, targets.height],
        format: 'rgba32float',
        usage: rtUsage,
      }),
      this._trackTexture({
        label: 'ucTeacher1',
        size: [targets.width, targets.height],
        format: 'rgba32float',
        usage: rtUsage,
      }),
    ];
    const teacherAccumView: [GPUTextureView, GPUTextureView] = [
      teacherAccum[0].createView(),
      teacherAccum[1].createView(),
    ];
    targets.teacherAccum = teacherAccum;
    targets.teacherAccumView = teacherAccumView;
    targets.teacherGroups = [
      dev.createBindGroup({
        layout: this._teacherLayout,
        entries: [{ binding: 0, resource: teacherAccumView[0] }],
      }),
      dev.createBindGroup({
        layout: this._teacherLayout,
        entries: [{ binding: 0, resource: teacherAccumView[1] }],
      }),
    ];
    if (!this._sceneIntegration && this._compositeLayout !== undefined) {
      targets.compositeTeacherGroups = [
        dev.createBindGroup({
          layout: this._compositeLayout,
          entries: [
            { binding: 0, resource: teacherAccumView[0] },
            { binding: 1, resource: targets.histFrontView[0] },
            { binding: 2, resource: targets.histMetaView[0] },
          ],
        }),
        dev.createBindGroup({
          layout: this._compositeLayout,
          entries: [
            { binding: 0, resource: teacherAccumView[1] },
            { binding: 1, resource: targets.histFrontView[0] },
            { binding: 2, resource: targets.histMetaView[0] },
          ],
        }),
      ];
    }
  }

  /** Lazily allocate the intermediate rgba16float hdrScene target only for Teacher / non-fused fallback in main-scene mode. */
  private _ensureSceneFallbackHdr(targets: SizeTargets): GPUTextureView {
    if (targets.hdrSceneView !== undefined) {
      return targets.hdrSceneView;
    }
    const rtUsage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;
    const hdrScene = this._trackTexture({
      label: 'ucHdrSceneFallback',
      size: [targets.width, targets.height],
      format: 'rgba16float',
      usage: rtUsage,
    });
    const hdrSceneView = hdrScene.createView();
    targets.hdrScene = hdrScene;
    targets.hdrSceneView = hdrSceneView;
    this._sceneOverGroup = undefined;
    return hdrSceneView;
  }

  private _clearSceneBindGroups(): void {
    this._sceneCompositeDepthView = undefined;
    this._sceneCompositeRealtimeGroups[0] = undefined;
    this._sceneCompositeRealtimeGroups[1] = undefined;
    this._scenePrepassSourceViews[0] = undefined;
    this._scenePrepassSourceViews[1] = undefined;
    this._scenePrepassGroups[0][0] = undefined;
    this._scenePrepassGroups[0][1] = undefined;
    this._scenePrepassGroups[1][0] = undefined;
    this._scenePrepassGroups[1][1] = undefined;
    this._scenePrepassNextSlot = 0;
    this._sceneCompositeTeacherGroups[0] = undefined;
    this._sceneCompositeTeacherGroups[1] = undefined;
    this._sceneOverSourceView = undefined;
    this._sceneOverGroup = undefined;
  }

  private _invalidateSceneDepthCache(depthView: GPUTextureView): void {
    if (this._sceneCompositeDepthView === depthView) {
      return;
    }
    this._sceneCompositeDepthView = depthView;
    this._sceneCompositeRealtimeGroups[0] = undefined;
    this._sceneCompositeRealtimeGroups[1] = undefined;
    this._scenePrepassSourceViews[0] = undefined;
    this._scenePrepassSourceViews[1] = undefined;
    this._scenePrepassGroups[0][0] = undefined;
    this._scenePrepassGroups[0][1] = undefined;
    this._scenePrepassGroups[1][0] = undefined;
    this._scenePrepassGroups[1][1] = undefined;
    this._scenePrepassNextSlot = 0;
    this._sceneCompositeTeacherGroups[0] = undefined;
    this._sceneCompositeTeacherGroups[1] = undefined;
  }

  private _getSceneCompositeBindGroup(
    targets: SizeTargets,
    depthView: GPUTextureView,
    index: 0 | 1,
    isTeacher: boolean
  ): GPUBindGroup {
    this._invalidateSceneDepthCache(depthView);
    const cache = isTeacher ? this._sceneCompositeTeacherGroups : this._sceneCompositeRealtimeGroups;
    const cached = cache[index];
    if (cached !== undefined) {
      return cached;
    }
    if (isTeacher) {
      this._ensureTeacherTargets(targets);
    }
    const group = this.device.createBindGroup({
      layout: this._sceneCompositeLayout!,
      entries: [
        {
          binding: 0,
          resource: isTeacher ? targets.teacherAccumView![index] : targets.histColorView[index],
        },
        { binding: 1, resource: targets.histFrontView[index] },
        { binding: 3, resource: depthView },
      ],
    });
    cache[index] = group;
    return group;
  }

  private _getSceneCompositePrepassBindGroup(
    targets: SizeTargets,
    depthView: GPUTextureView,
    sourceColorView: GPUTextureView,
    index: 0 | 1
  ): GPUBindGroup {
    this._invalidateSceneDepthCache(depthView);
    let slot: 0 | 1;
    if (this._scenePrepassSourceViews[0] === sourceColorView) {
      slot = 0;
    } else if (this._scenePrepassSourceViews[1] === sourceColorView) {
      slot = 1;
    } else {
      slot = this._scenePrepassNextSlot;
      this._scenePrepassNextSlot = slot === 0 ? 1 : 0;
      this._scenePrepassSourceViews[slot] = sourceColorView;
      this._scenePrepassGroups[slot][0] = undefined;
      this._scenePrepassGroups[slot][1] = undefined;
    }
    const cached = this._scenePrepassGroups[slot][index];
    if (cached !== undefined) {
      return cached;
    }
    const group = this.device.createBindGroup({
      layout: this._sceneCompositePrepassLayout!,
      entries: [
        { binding: 0, resource: targets.histColorView[index] },
        { binding: 1, resource: targets.histFrontView[index] },
        { binding: 3, resource: depthView },
        { binding: 4, resource: targets.skyShellBackView },
        { binding: 5, resource: targets.skyShellFrontView },
        { binding: 6, resource: sourceColorView },
      ],
    });
    this._scenePrepassGroups[slot][index] = group;
    return group;
  }

  private _getSceneOverBindGroup(targets: SizeTargets, sourceColorView: GPUTextureView): GPUBindGroup {
    const hdrSceneView = this._ensureSceneFallbackHdr(targets);
    if (this._sceneOverSourceView !== sourceColorView || this._sceneOverGroup === undefined) {
      this._sceneOverSourceView = sourceColorView;
      this._sceneOverGroup = this.device.createBindGroup({
        layout: this._sceneOverLayout!,
        entries: [
          { binding: 0, resource: hdrSceneView },
          { binding: 1, resource: sourceColorView },
        ],
      });
    }
    return this._sceneOverGroup;
  }

  private _releaseSizeTargets(): void {
    this._clearSceneBindGroups();
    const t = this._targets;
    if (!t) {
      return;
    }
    this._releaseTexture(t.marchColor);
    this._releaseTexture(t.marchFront);
    this._releaseTexture(t.skyShellBack);
    this._releaseTexture(t.skyShellFront);
    this._releaseTexture(t.histColor[0]);
    this._releaseTexture(t.histColor[1]);
    this._releaseTexture(t.histFront[0]);
    this._releaseTexture(t.histFront[1]);
    this._releaseTexture(t.histMeta[0]);
    this._releaseTexture(t.histMeta[1]);
    if (t.teacherAccum !== undefined) {
      this._releaseTexture(t.teacherAccum[0]);
      this._releaseTexture(t.teacherAccum[1]);
    }
    if (t.hdrScene !== undefined) {
      this._releaseTexture(t.hdrScene);
    }
    for (const tex of t.bloomMips) {
      this._releaseTexture(tex);
    }
    this._targets = undefined;
  }

  /**
   * Encode unified cloud passes directly into the host scene's sole GPUCommandEncoder without submitting.
   * Callers must pair every invocation with {@link settleSceneFrame} once submission acceptance is known.
   */
  encodeSceneClouds(
    encoder: GPUCommandEncoder,
    targetView: GPUTextureView,
    sourceColorView: GPUTextureView,
    sceneDepthView: GPUTextureView,
    width: number,
    height: number,
    camera: UnifiedCloudFrameCamera,
    light: UnifiedCloudFrameLight,
    settings: UnifiedCloudSettings,
    colorScale: number,
    timestampMs: number
  ): void {
    if (this._destroyed || width < 1 || height < 1) {
      return;
    }
    if (this._sceneCompositePipeline === undefined || this._sceneOverPipeline === undefined) {
      throw new Error('UnifiedCloudRenderer requires enableSceneIntegration: true for encodeSceneClouds.');
    }
    if (this._pendingCommit.active) {
      this._rollbackPendingFrame();
    }
    const cpuStart = performance.now();
    const prepared = this._prepareFrameUniforms(
      width,
      height,
      camera,
      light,
      settings,
      timestampMs,
      colorScale
    );
    const wantSceneTiming =
      this.timestampsSupported &&
      (this._sceneTimingEnabled ||
        this._timingListeners.length > 0 ||
        (globalThis as { __MAPZETA_CLOUD_TIMING__?: boolean }).__MAPZETA_CLOUD_TIMING__ === true);
    let tsSlot: TimestampRingSlot | undefined;
    if (wantSceneTiming) {
      const candidate = this._tsRing[this._tsCursor]!;
      if (!candidate.pending) {
        tsSlot = candidate;
        tsSlot.mask = 0;
        tsSlot.isScene = true;
        tsSlot.marchPipelineLabel = '';
        tsSlot.atmoDirty = prepared.atmoDirty;
        this._tsCursor = (this._tsCursor + 1) % TIMESTAMP_SLOTS;
      }
    }
    this._encodeCoreCloudPasses(encoder, prepared, tsSlot);

    if (prepared.isTeacher || !this._sceneSkyShellPipeline || !this._sceneCompositePrepassPipeline) {
      const hdrSceneView = this._ensureSceneFallbackHdr(prepared.targets);
      const activeCompositeMaterialGroup = this._getMaterialBindGroup(
        prepared.midAtlasId,
        prepared.highAtlasId,
        true
      );
      const layerGroup = this._getSceneCompositeBindGroup(
        prepared.targets,
        sceneDepthView,
        prepared.isTeacher ? prepared.writeTeacher : prepared.writeHist,
        prepared.isTeacher
      );
      const pass = encoder.beginRenderPass({
        label: 'Unified cloud scene layer',
        colorAttachments: [
          {
            view: hdrSceneView,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: [0, 0, 0, 1],
          },
        ],
        ...(tsSlot
          ? {
              timestampWrites: {
                querySet: tsSlot.querySet,
                beginningOfPassWriteIndex: 10,
                endOfPassWriteIndex: 11,
              },
            }
          : {}),
      });
      pass.setPipeline(this._sceneCompositePipeline);
      pass.setBindGroup(0, this._sharedGroup);
      pass.setBindGroup(1, activeCompositeMaterialGroup);
      pass.setBindGroup(2, layerGroup);
      pass.draw(3);
      pass.end();
      if (tsSlot) {
        tsSlot.mask |= 1 << 5;
      }
      const overPass = encoder.beginRenderPass({
        label: 'Unified cloud scene over',
        colorAttachments: [{ view: targetView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }],
        ...(tsSlot
          ? {
              timestampWrites: {
                querySet: tsSlot.querySet,
                beginningOfPassWriteIndex: 12,
                endOfPassWriteIndex: 13,
              },
            }
          : {}),
      });
      overPass.setPipeline(this._sceneOverPipeline);
      overPass.setBindGroup(0, this._emptyGroup);
      overPass.setBindGroup(1, this._emptyGroup);
      overPass.setBindGroup(2, this._getSceneOverBindGroup(prepared.targets, sourceColorView));
      overPass.draw(3);
      overPass.end();
      if (tsSlot) {
        tsSlot.mask |= 1 << 6;
      }
    } else {
      if (prepared.runSkyShell) {
        const activeCompositeMaterialGroup = this._getMaterialBindGroup(
          prepared.midAtlasId,
          prepared.highAtlasId,
          true
        );
        const shellLayerGroup = this._getSceneCompositeBindGroup(
          prepared.targets,
          sceneDepthView,
          prepared.writeHist,
          false
        );
        const pass = encoder.beginRenderPass({
          label: 'Unified cloud scene sky-shells',
          colorAttachments: [
            {
              view: prepared.targets.skyShellBackView,
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: [0, 0, 0, 1],
            },
            {
              view: prepared.targets.skyShellFrontView,
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: [0, 0, 0, 1],
            },
          ],
          ...(tsSlot
            ? {
                timestampWrites: {
                  querySet: tsSlot.querySet,
                  beginningOfPassWriteIndex: 8,
                  endOfPassWriteIndex: 9,
                },
              }
            : {}),
        });
        const lunarActive = this._uniformData[99]! > 0.0;
        const sceneShellNoSlab = !lunarActive
          ? (this._sceneSkyShellDayNoSlabPipeline ?? this._sceneSkyShellNoSlabPipeline)
          : this._sceneSkyShellNoSlabPipeline;
        pass.setPipeline(
          prepared.nearSlabActive
            ? this._sceneSkyShellPipeline
            : (sceneShellNoSlab ?? this._sceneSkyShellPipeline)
        );
        pass.setBindGroup(0, this._sharedGroup);
        pass.setBindGroup(1, activeCompositeMaterialGroup);
        pass.setBindGroup(2, shellLayerGroup);
        pass.draw(3);
        pass.end();
        if (tsSlot) {
          tsSlot.mask |= 1 << 4;
        }
      }
      const prepassLayerGroup = this._getSceneCompositePrepassBindGroup(
        prepared.targets,
        sceneDepthView,
        sourceColorView,
        prepared.writeHist
      );
      const orbitOnlyComposite =
        camera.heightMetres >= 66500.0 && this._uniformData[256]! > 0.5 && this._uniformData[257]! > 0.01;
      const fusedPipeline = orbitOnlyComposite
        ? (this._sceneCompositePrepassOrbitOnlyPipeline ?? this._sceneCompositePrepassPipeline)
        : camera.heightMetres < 14000.0
          ? (this._sceneCompositePrepassLowAltPipeline ?? this._sceneCompositePrepassPipeline)
          : this._sceneCompositePrepassPipeline;
      const pass = encoder.beginRenderPass({
        label: 'Unified cloud scene layer+over',
        colorAttachments: [
          {
            view: targetView,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: [0, 0, 0, 1],
          },
        ],
        ...(tsSlot
          ? {
              timestampWrites: {
                querySet: tsSlot.querySet,
                beginningOfPassWriteIndex: 10,
                endOfPassWriteIndex: 11,
              },
            }
          : {}),
      });
      pass.setPipeline(fusedPipeline);
      pass.setBindGroup(0, this._sharedGroup);
      pass.setBindGroup(1, this._getCompositePrepassMaterialGroup(prepared.midAtlasId, prepared.highAtlasId));
      pass.setBindGroup(2, prepassLayerGroup);
      pass.draw(3);
      pass.end();
      if (tsSlot) {
        tsSlot.mask |= 1 << 5;
      }
    }
    if (tsSlot && tsSlot.mask !== 0) {
      encoder.resolveQuerySet(tsSlot.querySet, 0, TIMESTAMP_QUERIES, tsSlot.resolveBuffer, 0);
      encoder.copyBufferToBuffer(tsSlot.resolveBuffer, 0, tsSlot.readBuffer, 0, TIMESTAMP_QUERIES * 8);
      tsSlot.cpuEncodeMs = performance.now() - cpuStart;
      tsSlot.secondaryMoonSkipped = this._pendingCommit.secondaryMoonSkipped;
      this._pendingSceneTsSlot = tsSlot;
    } else {
      this._pendingSceneTsSlot = undefined;
    }
  }

  /** Advance or revert pending temporal history, pose, and drift captured by {@link encodeSceneClouds}. */
  settleSceneFrame(accepted: boolean): void {
    const sceneTsSlot = this._pendingSceneTsSlot;
    this._pendingSceneTsSlot = undefined;
    if (!this._pendingCommit.active) {
      return;
    }
    if (accepted) {
      this._commitPendingFrame();
      if (sceneTsSlot && sceneTsSlot.mask !== 0) {
        this._scheduleTimestampReadback(sceneTsSlot);
      }
    } else {
      this._rollbackPendingFrame();
    }
  }

  /** Encode and submit one complete real frame using a single GPUCommandEncoder. */
  renderFrame(
    presentationView: GPUTextureView,
    width: number,
    height: number,
    camera: UnifiedCloudFrameCamera,
    light: UnifiedCloudFrameLight,
    settings: UnifiedCloudSettings,
    timestampMs: number
  ): void {
    if (this._destroyed || width < 1 || height < 1) {
      return;
    }
    if (this._pendingCommit.active) {
      this._rollbackPendingFrame();
    }
    const cpuStart = performance.now();
    const prepared = this._prepareFrameUniforms(
      width,
      height,
      camera,
      light,
      settings,
      timestampMs,
      undefined
    );
    const {
      targets,
      isTeacher,
      runSkyShell,
      nearSlabActive,
      writeHist,
      writeTeacher,
      midAtlasId,
      highAtlasId,
      activeCompositePipeline,
    } = prepared;
    const secondaryMoonSkipped = this._pendingCommit.secondaryMoonSkipped;

    // Choose a free timestamp slot (non-blocking; skips timing readback if ring is full).
    let tsSlot: TimestampRingSlot | undefined;
    if (this.timestampsSupported) {
      const candidate = this._tsRing[this._tsCursor]!;
      if (!candidate.pending) {
        tsSlot = candidate;
        tsSlot.mask = 0;
        tsSlot.isScene = false;
        tsSlot.marchPipelineLabel = '';
        tsSlot.atmoDirty = prepared.atmoDirty;
        this._tsCursor = (this._tsCursor + 1) % TIMESTAMP_SLOTS;
      }
    }

    const enc = this.device.createCommandEncoder({ label: 'ucFrameEncoder' });
    this._encodeCoreCloudPasses(enc, prepared, tsSlot);

    // 4. Offscreen reduced-resolution mid/high curved shells (skipped in Teacher MC or when shells inactive)
    //    followed by full-resolution sky + Earth + orbital/low/shell HDR composite.
    if (!isTeacher && runSkyShell) {
      const pass = enc.beginRenderPass({
        label: 'Unified cloud sky-shells',
        colorAttachments: [
          { view: targets.skyShellBackView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] },
          { view: targets.skyShellFrontView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] },
        ],
        ...(tsSlot
          ? {
              timestampWrites: {
                querySet: tsSlot.querySet,
                beginningOfPassWriteIndex: 8,
              },
            }
          : {}),
      });
      const activeCompositeMaterialGroup = this._getMaterialBindGroup(midAtlasId, highAtlasId, true);
      const lunarActive = this._uniformData[99]! > 0.0;
      const labShellNoSlab = !lunarActive ? this._skyShellDayNoSlabPipeline! : this._skyShellNoSlabPipeline!;
      pass.setPipeline(nearSlabActive ? this._skyShellPipeline! : labShellNoSlab);
      pass.setBindGroup(0, this._sharedGroup);
      pass.setBindGroup(1, activeCompositeMaterialGroup);
      pass.setBindGroup(2, targets.compositeRealtimeGroups![writeHist]);
      pass.draw(3);
      pass.end();
    }
    {
      const pass = enc.beginRenderPass({
        label: 'Unified cloud HDR composite',
        colorAttachments: [
          { view: targets.hdrSceneView!, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] },
        ],
        ...(tsSlot && (isTeacher || !runSkyShell)
          ? {
              timestampWrites: {
                querySet: tsSlot.querySet,
                beginningOfPassWriteIndex: 8,
              },
            }
          : {}),
      });
      if (isTeacher) {
        this._ensureTeacherTargets(targets);
        const activeCompositeMaterialGroup = this._getMaterialBindGroup(midAtlasId, highAtlasId, true);
        pass.setPipeline(activeCompositePipeline!);
        pass.setBindGroup(0, this._sharedGroup);
        pass.setBindGroup(1, activeCompositeMaterialGroup);
        pass.setBindGroup(2, targets.compositeTeacherGroups![writeTeacher]);
      } else {
        pass.setPipeline(this._compositePrepassPipeline!);
        pass.setBindGroup(0, this._sharedGroup);
        pass.setBindGroup(1, this._getCompositePrepassMaterialGroup(midAtlasId, highAtlasId));
        pass.setBindGroup(2, targets.compositePrepassRealtimeGroups![writeHist]);
      }
      pass.draw(3);
      pass.end();
    }

    // 5. Physical 6-level optical lens Bloom pyramid (1/2 -> 1/64 -> 1/2; strictly bypassed in unbiased Teacher MC mode).
    if (!isTeacher) {
      for (let lvl = 0; lvl < 6; lvl++) {
        const pass = enc.beginRenderPass({
          label: `Unified cloud bloom down ${lvl}`,
          colorAttachments: [
            { view: targets.bloomViews[lvl]!, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] },
          ],
        });
        pass.setPipeline(lvl === 0 ? this._bloomPrefilterPipeline! : this._bloomDownPipeline!);
        pass.setBindGroup(0, this._sharedGroup);
        pass.setBindGroup(1, this._emptyGroup);
        pass.setBindGroup(2, targets.bloomDownGroups[lvl]!);
        pass.draw(3);
        pass.end();
      }
      for (let step = 0; step < 5; step++) {
        const dstLvl = 4 - step;
        const pass = enc.beginRenderPass({
          label: `Unified cloud bloom up ${dstLvl}`,
          colorAttachments: [{ view: targets.bloomViews[dstLvl]!, loadOp: 'load', storeOp: 'store' }],
        });
        pass.setPipeline(this._bloomUpPipeline!);
        pass.setBindGroup(0, this._sharedGroup);
        pass.setBindGroup(1, this._emptyGroup);
        pass.setBindGroup(2, targets.bloomUpGroups[step]!);
        pass.draw(3);
        pass.end();
      }
    }

    // 6. Final presentation pass (HDR scene + physical optical glare -> AgX / ACES / UE Filmic tone map + dither).
    {
      const pass = enc.beginRenderPass({
        label: 'Unified cloud present',
        colorAttachments: [
          { view: presentationView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] },
        ],
        ...(tsSlot
          ? {
              timestampWrites: {
                querySet: tsSlot.querySet,
                endOfPassWriteIndex: 9,
              },
            }
          : {}),
      });
      pass.setPipeline(this._presentPipeline!);
      pass.setBindGroup(0, this._sharedGroup);
      pass.setBindGroup(1, this._emptyGroup);
      pass.setBindGroup(2, targets.presentGroup!);
      pass.draw(3);
      pass.end();
      if (tsSlot) {
        tsSlot.mask |= 1 << 4;
      }
    }

    if (tsSlot && tsSlot.mask !== 0) {
      enc.resolveQuerySet(tsSlot.querySet, 0, TIMESTAMP_QUERIES, tsSlot.resolveBuffer, 0);
      enc.copyBufferToBuffer(tsSlot.resolveBuffer, 0, tsSlot.readBuffer, 0, TIMESTAMP_QUERIES * 8);
    }

    this.device.queue.submit([enc.finish()]);
    const cpuEncodeMs = performance.now() - cpuStart;

    // Advance history & proofs ONLY after queue.submit succeeded.
    this._commitPendingFrame();

    if (tsSlot && tsSlot.mask !== 0) {
      tsSlot.cpuEncodeMs = cpuEncodeMs;
      tsSlot.secondaryMoonSkipped = secondaryMoonSkipped;
      this._scheduleTimestampReadback(tsSlot);
    } else if (!this.timestampsSupported) {
      const snap: UnifiedCloudTimingSnapshot = Object.freeze({
        timestampsSupported: false,
        frameIndex: this._frameIndex,
        submitFps: this._fpsEma,
        cpuEncodeMs,
        atmosphereViewMs: 0,
        cloudMarchMs: 0,
        cloudResolveMs: 0,
        compositeMs: 0,
        cloudTotalMs: 0,
        teacherPassMs: 0,
        teacherSamples: Math.floor(this._teacherSamples / 16),
        totalGpuSpanMs: 0,
        secondaryMoonSkipped,
      });
      this._latestTiming = snap;
    }
  }

  private _scheduleTimestampReadback(tsSlot: TimestampRingSlot): void {
    tsSlot.pending = true;
    tsSlot.frameIndex = this._frameIndex;
    tsSlot.teacherSamples = Math.floor(this._teacherSamples / 16);
    void tsSlot.readBuffer
      .mapAsync(GPUMapMode.READ)
      .then(() => {
        if (this._destroyed) {
          return;
        }
        const raw = new BigUint64Array(tsSlot.readBuffer.getMappedRange());
        const delta = (bit: number, baseIdx: number): number => {
          if ((tsSlot.mask & (1 << bit)) === 0) {
            return 0;
          }
          const a = raw[baseIdx]!;
          const b = raw[baseIdx + 1]!;
          return b >= a ? Number(b - a) * 1e-6 : 0;
        };
        let minTs: bigint | undefined;
        let maxTs: bigint | undefined;
        for (let bit = 0; bit < 7; bit++) {
          if ((tsSlot.mask & (1 << bit)) !== 0) {
            const a = raw[bit * 2]!;
            const b = raw[bit * 2 + 1]!;
            if (minTs === undefined || a < minTs) {
              minTs = a;
            }
            if (maxTs === undefined || b > maxTs) {
              maxTs = b;
            }
          }
        }
        const atmosphereViewMs = delta(0, 0);
        const cloudMarchMs = delta(1, 2);
        const cloudResolveMs = delta(2, 4);
        const teacherPassMs = delta(3, 6);
        const slot4Ms = delta(4, 8);
        const sceneLayerMs = tsSlot.isScene ? delta(5, 10) : 0;
        const sceneOverMs = tsSlot.isScene ? delta(6, 12) : 0;
        const skyShellMs = tsSlot.isScene ? slot4Ms : 0;
        const compositeMs = tsSlot.isScene ? skyShellMs + sceneLayerMs + sceneOverMs : slot4Ms;
        const totalGpuSpanMs =
          minTs !== undefined && maxTs !== undefined && maxTs >= minTs ? Number(maxTs - minTs) * 1e-6 : 0;
        tsSlot.readBuffer.unmap();
        tsSlot.pending = false;

        const snap: UnifiedCloudTimingSnapshot = Object.freeze({
          timestampsSupported: true,
          frameIndex: tsSlot.frameIndex,
          submitFps: this._fpsEma,
          cpuEncodeMs: tsSlot.cpuEncodeMs,
          atmosphereViewMs,
          cloudMarchMs,
          cloudResolveMs,
          compositeMs,
          cloudTotalMs: cloudMarchMs + cloudResolveMs,
          teacherPassMs,
          teacherSamples: tsSlot.teacherSamples,
          totalGpuSpanMs,
          secondaryMoonSkipped: tsSlot.secondaryMoonSkipped,
          ...(tsSlot.isScene
            ? {
                skyShellMs,
                sceneLayerMs,
                sceneOverMs,
                marchPipelineLabel: tsSlot.marchPipelineLabel,
                atmoDirty: tsSlot.atmoDirty,
              }
            : {}),
        });
        this._latestTiming = snap;
        if (
          tsSlot.isScene &&
          (globalThis as { __MAPZETA_CLOUD_TIMING__?: boolean }).__MAPZETA_CLOUD_TIMING__ === true
        ) {
          this._sceneTimingLogCount += 1;
          if (this._sceneTimingLogCount % 4 === 0) {
            console.debug('[uc-scene-timing]', JSON.stringify(snap));
          }
        }
        for (const listener of this._timingListeners) {
          listener(snap);
        }
      })
      .catch(() => {
        tsSlot.pending = false;
      });
  }

  private _prepareFrameUniforms(
    width: number,
    height: number,
    camera: UnifiedCloudFrameCamera,
    light: UnifiedCloudFrameLight,
    settings: UnifiedCloudSettings,
    timestampMs: number,
    overrideExposureScale: number | undefined
  ): PreparedFrameEncode {
    const p = this._pendingCommit;
    p.prevLastTimestampMs = this._lastTimestampMs;
    p.prevDriftX = this._driftMetresX;
    p.prevDriftY = this._driftMetresY;
    p.prevDriftZ = this._driftMetresZ;
    p.prevUpdraftX = this._updraftMetresX;
    p.prevUpdraftY = this._updraftMetresY;
    p.prevUpdraftZ = this._updraftMetresZ;
    p.prevMidDriftX = this._midDriftX;
    p.prevMidDriftY = this._midDriftY;
    p.prevMidDriftZ = this._midDriftZ;
    p.prevHighDriftX = this._highDriftX;
    p.prevHighDriftY = this._highDriftY;
    p.prevHighDriftZ = this._highDriftZ;
    p.prevHistValid = this._histValid;
    p.prevTeacherSamples = this._teacherSamples;
    p.prevParamMorphHold = this._paramMorphHold;
    p.prevMotionHoldFrames = this._motionHoldFrames;
    p.prevLastRadScale = this._lastRadScale;
    p.prevHardResetKey = this._prevHardResetKey;
    p.prevSoftParamKey = this._prevSoftParamKey;
    p.prevHasLightSig = this._prevHasLightSig;
    p.prevLightQ.set(this._prevLightQ);
    p.prevHasTeacherDrift = this._prevHasTeacherDrift;
    p.prevTeacherDriftQ.set(this._prevTeacherDriftQ);
    p.prevHasAtmoSig = this._prevHasAtmoSig;
    p.prevRegionFadeProgress = this._regionFadeProgress;

    const spec = unifiedCloudQualitySpecs[settings.quality];
    const targets = this._ensureTargets(width, height, settings.quality);

    // Shared synoptic flow heading + vertical Ekman/thermal-wind directional shear along the local tangent plane
    // (Northern Hemisphere veers clockwise for positive shear; Southern Hemisphere flips sign automatically).
    const hemiSign = camera.unitUp[2] < -0.02 ? -1.0 : 1.0;
    const degToRad = Math.PI / 180.0;
    const lowHeadingRad = settings.windHeadingDeg * degToRad;
    const midHeadingRad = lowHeadingRad + hemiSign * settings.windShearDeg * 0.55 * degToRad;
    const highHeadingRad = lowHeadingRad + hemiSign * settings.windShearDeg * degToRad;
    if (this._lastTimestampMs !== undefined) {
      const dt = Math.max(0, Math.min(0.25, (timestampMs - this._lastTimestampMs) * 0.001));
      if (settings.windSpeedMetresPerSecond > 0) {
        const dist = settings.windSpeedMetresPerSecond * dt;
        const eW = Math.sin(lowHeadingRad);
        const nW = Math.cos(lowHeadingRad);
        this._driftMetresX += (camera.east[0] * eW + camera.north[0] * nW) * dist;
        this._driftMetresY += (camera.east[1] * eW + camera.north[1] * nW) * dist;
        this._driftMetresZ += (camera.east[2] * eW + camera.north[2] * nW) * dist;

        // Plan C: slow convective vertical boiling decoupled from horizontal advection (zero GPU cost).
        // Advances strictly along local WGS84 radial up only for convective regimes; stratiform overcast stays 0.
        const baseUpdraftMps =
          settings.lowCloudRegime === 'cumulusCongestus'
            ? 2.4
            : settings.lowCloudRegime === 'cumulusMediocris'
              ? 1.8
              : settings.lowCloudRegime === 'cumulusRadiatus'
                ? 1.4
                : settings.lowCloudRegime === 'cumulusHumilis'
                  ? 1.2
                  : settings.lowCloudRegime === 'stratocumulus'
                    ? 0.45
                    : 0.0;
        if (baseUpdraftMps > 0) {
          const updraftSpeed =
            baseUpdraftMps * Math.min(1.5, Math.max(0.35, settings.windSpeedMetresPerSecond / 12.0));
          const upDist = updraftSpeed * dt;
          this._updraftMetresX += camera.unitUp[0] * upDist;
          this._updraftMetresY += camera.unitUp[1] * upDist;
          this._updraftMetresZ += camera.unitUp[2] * upDist;
        }
      }
      if (settings.highWindSpeedMetresPerSecond > 0) {
        const mDist = settings.highWindSpeedMetresPerSecond * 0.62 * dt;
        const meW = Math.sin(midHeadingRad);
        const mnW = Math.cos(midHeadingRad);
        this._midDriftX += (camera.east[0] * meW + camera.north[0] * mnW) * mDist;
        this._midDriftY += (camera.east[1] * meW + camera.north[1] * mnW) * mDist;
        this._midDriftZ += (camera.east[2] * meW + camera.north[2] * mnW) * mDist;

        const hDist = settings.highWindSpeedMetresPerSecond * dt;
        const heW = Math.sin(highHeadingRad);
        const hnW = Math.cos(highHeadingRad);
        this._highDriftX += (camera.east[0] * heW + camera.north[0] * hnW) * hDist;
        this._highDriftY += (camera.east[1] * heW + camera.north[1] * hnW) * hDist;
        this._highDriftZ += (camera.east[2] * heW + camera.north[2] * hnW) * hDist;
      }
    }
    this._lastTimestampMs = timestampMs;

    // Automatic daytime secondary-light culling: skip negligible moonlight when sunlit.
    const sunDotUp =
      camera.unitUp[0] * light.sunDirectionMapped[0] +
      camera.unitUp[1] * light.sunDirectionMapped[1] +
      camera.unitUp[2] * light.sunDirectionMapped[2];
    const sunElevDeg = (Math.asin(Math.max(-1, Math.min(1, sunDotUp))) * 180) / Math.PI;
    // Geometric Earth-limb dip angle expands the visible illuminated hemisphere at stratospheric/orbital altitude.
    const camHeightClamped = Math.max(0.0, camera.heightMetres);
    const horizonDipDeg =
      (Math.acos(Math.min(1.0, this.bottomRadiusMetres / (this.bottomRadiusMetres + camHeightClamped))) *
        180.0) /
      Math.PI;
    const orbExpT = Math.max(0.0, Math.min(1.0, (camHeightClamped - 8000.0) / 82000.0));
    const orbExpWeight = orbExpT * orbExpT * (3.0 - 2.0 * orbExpT);
    const invV = camera.inverseViewRotation;
    const fwdX = -(invV[8] ?? 0) * camera.mapScale[0];
    const fwdY = -(invV[9] ?? 0) * camera.mapScale[1];
    const fwdZ = -(invV[10] ?? 0) * camera.mapScale[2];
    const fwdLen = Math.hypot(fwdX, fwdY, fwdZ);
    const fwdDotSun =
      fwdLen > 1e-8
        ? (fwdX * light.sunDirectionMapped[0] +
            fwdY * light.sunDirectionMapped[1] +
            fwdZ * light.sunDirectionMapped[2]) /
          fwdLen
        : 0.0;
    const viewTowardSun = Math.max(0.0, Math.min(1.0, fwdDotSun * 0.5 + 0.5));
    const orbitalSunElevDeg = Math.min(90.0, sunElevDeg + horizonDipDeg * (0.48 + 0.44 * viewTowardSun));
    const exposureSunElevDeg = sunElevDeg + (orbitalSunElevDeg - sunElevDeg) * orbExpWeight;
    const horizonSunElevDeg = sunElevDeg + horizonDipDeg * orbExpWeight;

    const sunActive = light.sunLux > 0 && horizonSunElevDeg > -14.0;
    const effectiveSunLux = sunActive ? light.sunLux : 0;
    const secondaryMoonSkipped =
      light.moonLux > 0 &&
      effectiveSunLux > 0 &&
      exposureSunElevDeg > 1.0 &&
      light.moonLux < effectiveSunLux * UNIFIED_CLOUD_SECONDARY_LIGHT_THRESHOLD;
    const baseMoonLux = secondaryMoonSkipped ? 0 : light.moonLux;
    // Scale scene lunar irradiance smoothly when moonPhaseDeg overrides ephemeris phase so skyView/clouds
    // darken physically toward new moon while keeping a 1e-4 floor to preserve Earthshine disk rendering.
    let moonPhaseScale = 1.0;
    if (baseMoonLux > 0 && settings.moonPhaseDeg >= 0) {
      const phRad = (settings.moonPhaseDeg * Math.PI) / 180.0;
      const sinP = Math.sin(phRad);
      const cosP = Math.cos(phRad);
      const sunOnMoonZ = -cosP / Math.hypot(sinP, 0.18 * sinP, -cosP);
      const litFrac = Math.max(0.0, Math.min(1.0, 0.5 + 0.5 * sunOnMoonZ));
      const phaseEdge = Math.max(0.0, Math.min(1.0, (litFrac - 0.004) / 0.036));
      const phaseSmooth = phaseEdge * phaseEdge * (3.0 - 2.0 * phaseEdge);
      moonPhaseScale = Math.pow(litFrac, 1.25) * phaseSmooth;
    }
    const effectiveMoonLux = baseMoonLux > 0 ? baseMoonLux * Math.max(1e-4, moonPhaseScale) : 0;

    // Anchor FP16 scaling and night auto-EV to baseMoonLux so dimming phase override darkens the night naturally
    // instead of auto-exposure pumping a new moon back up to full-moon brightness.
    const twilightSunFactor = Math.max(0, Math.min(1, (exposureSunElevDeg + 9.0) / 14.0));
    const dominantLux = Math.max(effectiveSunLux * twilightSunFactor, baseMoonLux, 0.02);
    const radScale = Math.max(0.04, dominantLux * 0.65);

    // Calibrated monotonic auto-EV100 across full day -> golden hour -> sunrise disk -> dusk -> moonlit night.
    let ev100 = settings.exposureEV100;
    if (settings.exposureMode === 'auto') {
      const moonDotUp =
        camera.unitUp[0] * light.moonDirectionMapped[0] +
        camera.unitUp[1] * light.moonDirectionMapped[1] +
        camera.unitUp[2] * light.moonDirectionMapped[2];
      const moonElevDeg = (Math.asin(Math.max(-1, Math.min(1, moonDotUp))) * 180) / Math.PI;
      // Low-horizon moonrise suffers heavy atmospheric extinction; open auto-exposure smoothly like a real night camera
      // so foreground night clouds retain luminous lunar relief instead of crushing to pitch-black silhouettes.
      const lowMoonBoost =
        baseMoonLux > 0
          ? 1.35 *
            Math.max(0, Math.min(1, (18.0 - moonElevDeg) / 14.0)) *
            Math.max(0, Math.min(1, (moonElevDeg + 2.0) / 4.0))
          : 0.0;
      const nightEv = Math.log2(Math.max(0.015, baseMoonLux) / 0.2134) - 2.05 - lowMoonBoost;
      const anchors: readonly (readonly [number, number])[] = [
        [-12.0, nightEv],
        [-6.0, Math.max(nightEv + 1.5, 2.2)],
        [-2.0, 7.6],
        [1.2, 11.65],
        [6.0, 12.6],
        [18.0, 13.35],
        [45.0, 13.75],
        [90.0, 13.95],
      ];
      if (exposureSunElevDeg <= anchors[0]![0]) {
        ev100 = anchors[0]![1];
      } else if (exposureSunElevDeg >= anchors[anchors.length - 1]![0]) {
        ev100 = anchors[anchors.length - 1]![1];
      } else {
        for (let i = 0; i < anchors.length - 1; i++) {
          const [e0, v0] = anchors[i]!;
          const [e1, v1] = anchors[i + 1]!;
          if (exposureSunElevDeg >= e0 && exposureSunElevDeg <= e1) {
            const u = (exposureSunElevDeg - e0) / (e1 - e0);
            const s = u * u * (3.0 - 2.0 * u);
            ev100 = v0 + (v1 - v0) * s;
            break;
          }
        }
      }
    }
    const exposureScale =
      overrideExposureScale !== undefined ? overrideExposureScale : 1.0 / (1.2 * Math.pow(2.0, ev100));

    // Split structural history invalidation (camera/time teleport, tier/mode/regime switch, >2% radScale jump)
    // from continuous cloud parameter sliders & wind drift so temporal TAA stays ACTIVE while clouds morph or drift!
    // Reference-cached on immutable settings objects to avoid per-frame string/array allocations in steady state.
    let hardResetKey: string;
    let softParamKey: string;
    if (settings === this._cachedSettingsRef) {
      hardResetKey = this._cachedHardResetKey;
      softParamKey = this._cachedSoftParamKey;
    } else {
      hardResetKey = `${settings.enabled}|${settings.lowCloudEnabled}|${settings.lowCloudRegime}|${settings.quality}|${settings.lightingMode}`;
      softParamKey = [
        settings.coverage.toFixed(4),
        settings.densityScale.toFixed(4),
        settings.baseAltitudeMetres.toFixed(1),
        settings.topAltitudeMetres.toFixed(1),
        settings.weatherPeriodMetres.toFixed(1),
        settings.shapeErosion.toFixed(4),
        settings.detailErosion.toFixed(4),
        settings.curlStrengthMetres.toFixed(1),
        settings.curlWispiness.toFixed(3),
        settings.detailCrispness.toFixed(3),
        settings.powderStrength.toFixed(4),
        settings.multiScatterGain.toFixed(4),
        settings.skyAmbientGain.toFixed(4),
        settings.groundBounceGain.toFixed(4),
        settings.vdbBlendWeight.toFixed(4),
        settings.macroProbabilityOverride.toFixed(4),
        settings.groundAlbedo.join(','),
        settings.midCloudEnabled ? '1' : '0',
        settings.midCloudType,
        settings.midCloudAltitudeMetres.toFixed(1),
        settings.midCloudCoverage.toFixed(3),
        settings.midCloudDensity.toFixed(3),
        settings.midCloudPeriodMetres.toFixed(1),
        settings.highCloudEnabled ? '1' : '0',
        settings.highCloudType,
        settings.highCirrusAltitudeMetres.toFixed(1),
        settings.highCirrusCoverage.toFixed(3),
        settings.highCirrusDensity.toFixed(3),
        settings.highCirrusPeriodMetres.toFixed(1),
        settings.highShapeErosion.toFixed(3),
        settings.highDetailErosion.toFixed(3),
        settings.highCurlStrengthMetres.toFixed(1),
        settings.highPowderStrength.toFixed(3),
        settings.globalCloudEnabled ? '1' : '0',
        settings.globalCloudBlend.toFixed(3),
        settings.globalClimateDrive ? '1' : '0',
        settings.globalCloudLongitudeOffsetDeg.toFixed(2),
        settings.windHeadingDeg.toFixed(1),
        settings.windShearDeg.toFixed(1),
        settings.convectiveSuppression ? '1' : '0',
      ].join('|');
      this._cachedSettingsRef = settings;
      this._cachedHardResetKey = hardResetKey;
      this._cachedSoftParamKey = softParamKey;
    }

    const currLightQ = this._currLightQ;
    currLightQ[0] = quantScale(light.sunDirectionMapped[0], 1e5);
    currLightQ[1] = quantScale(light.sunDirectionMapped[1], 1e5);
    currLightQ[2] = quantScale(light.sunDirectionMapped[2], 1e5);
    currLightQ[3] = quantScale(effectiveSunLux, 1e2);
    currLightQ[4] = quantScale(light.moonDirectionMapped[0], 1e5);
    currLightQ[5] = quantScale(light.moonDirectionMapped[1], 1e5);
    currLightQ[6] = quantScale(light.moonDirectionMapped[2], 1e5);
    currLightQ[7] = quantScale(effectiveMoonLux, 1e6);

    const currTeacherDriftQ = this._currTeacherDriftQ;
    currTeacherDriftQ[0] = settings.teacherMaxBounces;
    currTeacherDriftQ[1] = quantScale(this._driftMetresX, 1e2);
    currTeacherDriftQ[2] = quantScale(this._driftMetresY, 1e2);
    currTeacherDriftQ[3] = quantScale(this._driftMetresZ, 1e2);
    currTeacherDriftQ[4] = quantScale(this._updraftMetresX, 1e2);
    currTeacherDriftQ[5] = quantScale(this._updraftMetresY, 1e2);
    currTeacherDriftQ[6] = quantScale(this._updraftMetresZ, 1e2);

    const cameraMoved =
      !this._hasPrevPose ||
      camera.cameraCut ||
      Math.abs(camera.mappedPosition[0] - this._prevMappedPos[0]) > 1e-4 ||
      Math.abs(camera.mappedPosition[1] - this._prevMappedPos[1]) > 1e-4 ||
      Math.abs(camera.mappedPosition[2] - this._prevMappedPos[2]) > 1e-4 ||
      !arraysEqual(camera.viewRotation, this._prevViewRot, 1e-6) ||
      !arraysEqual(camera.projection, this._prevProj, 1e-6);

    const radScaleChanged =
      this._lastRadScale < 0 ||
      Math.abs(radScale - this._lastRadScale) / Math.max(1e-4, this._lastRadScale) > 0.02;

    const moveDist = this._hasPrevPose
      ? Math.hypot(
          camera.mappedPosition[0] - this._prevMappedPos[0],
          camera.mappedPosition[1] - this._prevMappedPos[1],
          camera.mappedPosition[2] - this._prevMappedPos[2]
        )
      : 0;
    const jumpLimit = Math.max(15000, Math.abs(camera.heightMetres) * 0.55);
    const forwardDot = this._hasPrevPose
      ? camera.viewRotation[2]! * this._prevViewRot[2]! +
        camera.viewRotation[6]! * this._prevViewRot[6]! +
        camera.viewRotation[10]! * this._prevViewRot[10]!
      : 1;
    const poseTeleport = this._hasPrevPose && (moveDist > jumpLimit || forwardDot < 0.7);
    const hardReset =
      camera.cameraCut ||
      poseTeleport ||
      light.timeCut ||
      hardResetKey !== this._prevHardResetKey ||
      radScaleChanged;
    const softParamChanged = this._prevSoftParamKey.length > 0 && softParamKey !== this._prevSoftParamKey;
    const lightChanged = this._prevHasLightSig && !exactFloatArraysEqual(currLightQ, this._prevLightQ);
    const teacherDriftChanged =
      !this._prevHasTeacherDrift || !exactFloatArraysEqual(currTeacherDriftQ, this._prevTeacherDriftQ);

    if (hardReset) {
      this._histValid = false;
      this._teacherSamples = 0;
      this._paramMorphHold = 0;
      this._motionHoldFrames = 0;
      this._lastRadScale = radScale;
    } else {
      if (softParamChanged || teacherDriftChanged || cameraMoved || lightChanged) {
        // Keep unbiased progressive Teacher strictly reset on any parameter, light, drift, or pose edit.
        this._teacherSamples = 0;
      }
      if (cameraMoved) {
        // Hold temporal motion stabilization across one Bayer cycle so 60 Hz mouse/wheel ticks on 120-240 Hz
        // displays never flip to raw 1-SPP stationary jitter for a single idle frame between pointer events.
        this._motionHoldFrames = Math.max(
          this._motionHoldFrames,
          Math.min(8, spec.bayerStride * spec.bayerStride)
        );
      }
      if (softParamChanged || lightChanged) {
        // Hold smooth TAA morph clamping across one Bayer cycle (4f on 2x2, 8f on 4x4) without wiping history!
        this._paramMorphHold = Math.max(
          this._paramMorphHold,
          Math.min(8, spec.bayerStride * spec.bayerStride)
        );
      }
    }
    this._prevHardResetKey = hardResetKey;
    this._prevSoftParamKey = softParamKey;
    this._prevHasLightSig = true;
    this._prevLightQ.set(currLightQ);
    this._prevHasTeacherDrift = true;
    this._prevTeacherDriftQ.set(currTeacherDriftQ);

    // Atmosphere view LUTs recompute only when camera pose, light, or radScale changed (zero string allocation).
    const currAtmoQ = this._currAtmoQ;
    currAtmoQ[0] = quantScale(camera.mappedPosition[0], 10);
    currAtmoQ[1] = quantScale(camera.mappedPosition[1], 10);
    currAtmoQ[2] = quantScale(camera.mappedPosition[2], 10);
    for (let i = 0; i < 16; i++) {
      currAtmoQ[3 + i] = quantScale(camera.viewRotation[i]!, 1e5);
    }
    currAtmoQ[19] = quantScale(camera.projection[0]!, 1e5);
    currAtmoQ[20] = quantScale(camera.projection[5]!, 1e5);
    for (let i = 0; i < LIGHT_SIG_FLOATS; i++) {
      currAtmoQ[21 + i] = currLightQ[i]!;
    }
    currAtmoQ[29] = quantScale(radScale, 1e4);
    const atmoDirty = !this._prevHasAtmoSig || !exactFloatArraysEqual(currAtmoQ, this._prevAtmoQ);

    // High/low camera + wind advection delta in mapped metres for sub-millimetre temporal reprojection.
    const windDx = this._histValid ? this._driftMetresX - this._prevDriftMetresX : 0;
    const windDy = this._histValid ? this._driftMetresY - this._prevDriftMetresY : 0;
    const windDz = this._histValid ? this._driftMetresZ - this._prevDriftMetresZ : 0;
    const windMoved = Math.abs(windDx) + Math.abs(windDy) + Math.abs(windDz) > 1e-4;
    const dx = (this._histValid ? camera.mappedPosition[0] - this._prevMappedPos[0] : 0) + windDx;
    const dy = (this._histValid ? camera.mappedPosition[1] - this._prevMappedPos[1] : 0) + windDy;
    const dz = (this._histValid ? camera.mappedPosition[2] - this._prevMappedPos[2] : 0) + windDz;
    const dxH = Math.fround(dx);
    const dxL = dx - dxH;
    const dyH = Math.fround(dy);
    const dyL = dy - dyH;
    const dzH = Math.fround(dz);
    const dzL = dz - dzH;

    // Float64-modulo wrapped texture phases at observer so GPU sampling sees small [0, 1) numbers.
    const obs = camera.mappedPosition;
    const r0 = this.bottomRadiusMetres + camera.heightMetres;
    const surfScale = this.bottomRadiusMetres / r0;
    const baseSurfX = obs[0] * surfScale;
    const baseSurfY = obs[1] * surfScale;
    const sx = baseSurfX + this._driftMetresX;
    const sy = baseSurfY + this._driftMetresY;
    const sz = obs[2] * surfScale + this._driftMetresZ;
    const wx = obs[0] + this._driftMetresX;
    const wy = obs[1] + this._driftMetresY;
    const wz = obs[2] + this._driftMetresZ;

    const km = this._resolvedAtmo.km;
    const bayer = unifiedCloudBayerOffset(this._phase, spec.bayerStride);
    const tmIdx = settings.toneMapper === 'cesiumAces' ? 1 : settings.toneMapper === 'ueFilmic' ? 2 : 0;
    const d = this._uniformData;
    d.set(camera.inverseProjection, 0);
    d.set(camera.inverseViewRotation, 16);
    d.set(this._histValid ? this._prevViewRot : camera.viewRotation, 32);
    d.set(this._histValid ? this._prevProj : camera.projection, 48);

    setVec4(d, 64, width, height, targets.lowWidth, targets.lowHeight);
    setVec4(d, 68, camera.unitUp[0], camera.unitUp[1], camera.unitUp[2], camera.heightMetres);
    setVec4(
      d,
      72,
      this.bottomRadiusMetres,
      this.bottomRadiusMetres + this.atmosphereHeightMetres,
      this._resolvedAtmo.parameters.rayleighScaleHeight,
      this._resolvedAtmo.parameters.mieScaleHeight
    );
    setVec4(d, 76, camera.mapScale[0], camera.mapScale[1], camera.mapScale[2], camera.radiansPerPixel);
    const paramMorph = this._paramMorphHold > 0;
    const cameraOrParamMotion = cameraMoved || paramMorph || this._motionHoldFrames > 0;
    const dynamicMotionLevel = cameraOrParamMotion ? 2 : windMoved ? 1 : 0;
    setVec4(d, 80, dxH, dyH, dzH, paramMorph ? 1 : 0);
    setVec4(d, 84, dxL, dyL, dzL, dynamicMotionLevel);
    setVec4(
      d,
      88,
      light.sunDirectionMapped[0],
      light.sunDirectionMapped[1],
      light.sunDirectionMapped[2],
      effectiveSunLux
    );
    setVec4(d, 92, light.sunColor[0], light.sunColor[1], light.sunColor[2], horizonSunElevDeg > 0 ? 1 : 0);
    setVec4(
      d,
      96,
      light.moonDirectionMapped[0],
      light.moonDirectionMapped[1],
      light.moonDirectionMapped[2],
      effectiveMoonLux
    );
    setVec4(
      d,
      100,
      light.moonColor[0],
      light.moonColor[1],
      light.moonColor[2],
      (effectiveSunLux > 0 ? 1 : 0) | (effectiveMoonLux > 0 ? 2 : 0)
    );
    setVec4(
      d,
      104,
      km.rayleighScattering[0],
      km.rayleighScattering[1],
      km.rayleighScattering[2],
      km.mieAnisotropy
    );
    setVec4(d, 108, km.mieScattering[0], km.mieScattering[1], km.mieScattering[2], AP_MAX_DIST_KM);
    setVec4(d, 112, km.mieExtinction[0], km.mieExtinction[1], km.mieExtinction[2], radScale);
    setVec4(
      d,
      116,
      km.absorptionExtinction[0],
      km.absorptionExtinction[1],
      km.absorptionExtinction[2],
      exposureScale
    );
    setVec4(d, 120, km.ozoneLowerHeight, km.ozonePeakHeight, km.ozoneUpperHeight, tmIdx);
    setVec4(
      d,
      124,
      settings.groundAlbedo[0],
      settings.groundAlbedo[1],
      settings.groundAlbedo[2],
      settings.enabled ? 1 : 0
    );
    const camHorizM = Math.sqrt(
      Math.max(0.0, 2.0 * this.bottomRadiusMetres * Math.max(0.0, camera.heightMetres))
    );
    const effCovHint =
      settings.macroProbabilityOverride >= 0 ? settings.macroProbabilityOverride : settings.coverage;
    const overcastT = Math.max(0.0, Math.min(1.0, (effCovHint - 0.76) / 0.18));
    const lowMaxRayDistM = MAX_RAY_DIST_M + 100000.0 * overcastT;
    const dynamicMaxRayDistM =
      camera.heightMetres <= 10000.0
        ? lowMaxRayDistM
        : Math.min(1400000.0, Math.max(lowMaxRayDistM, camera.heightMetres * 2.5 + camHorizM * 0.65));
    setVec4(
      d,
      128,
      settings.baseAltitudeMetres,
      settings.topAltitudeMetres,
      settings.weatherPeriodMetres,
      dynamicMaxRayDistM
    );
    setVec4(d, 132, settings.coverage, settings.densityScale, settings.shapeErosion, settings.detailErosion);
    setVec4(
      d,
      136,
      settings.curlStrengthMetres,
      settings.powderStrength,
      settings.multiScatterGain,
      settings.skyAmbientGain
    );
    const effectiveVdbBlendWeight =
      settings.lightingMode !== 'teacher' && (settings.quality === 'low' || camera.heightMetres > 16000)
        ? 0.0
        : settings.vdbBlendWeight;
    setVec4(
      d,
      140,
      settings.groundBounceGain,
      effectiveVdbBlendWeight,
      settings.macroProbabilityOverride,
      settings.teacherMaxBounces
    );
    // Advance noise sweep once per full Bayer cycle (stride^2 frames) so every pixel visits all 64
    // consecutive R1/R2 QMC samples instead of aliasing modulo gcd(stride^2, 64) (16 on 2x2, 4 on 4x4!).
    const sweepShift = spec.bayerStride === 4 ? 4 : spec.bayerStride === 2 ? 2 : 0;
    const sampleSweep = (this._phase >> sweepShift) & 63;
    setVec4(d, 144, bayer[0], bayer[1], spec.bayerStride, sampleSweep);
    setVec4(
      d,
      148,
      this._histValid && spec.usesTemporalHistory ? 1 : 0,
      this._frameIndex,
      this._teacherSamples,
      spec.skyProbeEnabled ? 1 : 0
    );
    setVec4(d, 152, spec.maxMarchSteps, spec.minStepMetres, spec.maxStepMetres, spec.stepGrowth);
    setVec4(
      d,
      156,
      spec.coarseMultiplier,
      spec.shadowTaps,
      spec.fineShadowTaps,
      spec.detailMaxFootprintMetres
    );
    const wp = settings.weatherPeriodMetres;
    const lowRegimeId =
      settings.lowCloudRegime === 'cumulusHumilis'
        ? 0
        : settings.lowCloudRegime === 'cumulusMediocris'
          ? 1
          : settings.lowCloudRegime === 'cumulusCongestus'
            ? 2
            : settings.lowCloudRegime === 'stratocumulus'
              ? 3
              : settings.lowCloudRegime === 'cumulusRadiatus'
                ? 4
                : 5;
    const lowMacroCoherence =
      lowRegimeId === 0
        ? 0.28
        : lowRegimeId === 1
          ? 0.36
          : lowRegimeId === 2
            ? 0.48
            : lowRegimeId === 3
              ? 0.9
              : lowRegimeId === 4
                ? 0.92
                : 0.96;
    const lowSolidCore =
      lowRegimeId === 0
        ? 0.0
        : lowRegimeId === 1
          ? 0.1
          : lowRegimeId === 2
            ? 0.12
            : lowRegimeId === 3
              ? 0.52
              : lowRegimeId === 4
                ? 0.44
                : 0.56;
    const lowShapeScale =
      lowRegimeId === 0
        ? 0.88
        : lowRegimeId === 1
          ? 1.0
          : lowRegimeId === 2
            ? 1.08
            : lowRegimeId === 3
              ? 1.14
              : lowRegimeId === 4
                ? 1.24
                : 1.62;
    const lowMacroPeriodM =
      lowRegimeId === 3
        ? wp * 1.08
        : lowRegimeId === 4
          ? wp * 1.2
          : lowRegimeId === 5
            ? wp * 1.25
            : wp * 1.15;
    const shapePeriodM = SHAPE_PERIOD_M * lowShapeScale;
    setVec4(d, 160, posFract64(sx / wp), posFract64(sy / wp), posFract64(sz / wp), 1.0 / wp);
    setVec4(
      d,
      164,
      posFract64(sx / WARP_PERIOD_M),
      posFract64(sy / WARP_PERIOD_M),
      posFract64(sz / WARP_PERIOD_M),
      1.0 / WARP_PERIOD_M
    );
    // Subtract local radial updraft from 3D volume phases so convective cauliflower turrets boil upward
    // while 2D macro weather positions (sx, sy, sz) remain anchored to horizontal synoptic advection.
    const bx = wx - this._updraftMetresX;
    const by = wy - this._updraftMetresY;
    const bz = wz - this._updraftMetresZ;
    const detX = wx - this._updraftMetresX * 1.35;
    const detY = wy - this._updraftMetresY * 1.35;
    const detZ = wz - this._updraftMetresZ * 1.35;
    setVec4(
      d,
      168,
      posFract64(bx / shapePeriodM),
      posFract64(by / shapePeriodM),
      posFract64(bz / shapePeriodM),
      1.0 / shapePeriodM
    );
    setVec4(
      d,
      172,
      posFract64(bx / CURL_PERIOD_M),
      posFract64(by / CURL_PERIOD_M),
      posFract64(bz / CURL_PERIOD_M),
      1.0 / CURL_PERIOD_M
    );
    setVec4(
      d,
      176,
      posFract64(detX / DETAIL_PERIOD_M),
      posFract64(detY / DETAIL_PERIOD_M),
      posFract64(detZ / DETAIL_PERIOD_M),
      1.0 / DETAIL_PERIOD_M
    );
    const obsR = Math.hypot(obs[0], obs[1], obs[2]);
    const obsSinLat = Math.max(-0.999999, Math.min(0.999999, obs[2] / Math.max(1.0, obsR)));
    const obsLat = Math.asin(obsSinLat);
    const obsCosLat = Math.max(0.12, Math.cos(obsLat));
    const obsSecLat = 1.0 / obsCosLat;
    const clampedTanLat = Math.max(-3.0, Math.min(3.0, Math.tan(obsLat)));
    const obsTanLatOverR = clampedTanLat / Math.max(1.0, this.bottomRadiusMetres);
    const teacherPipeline = settings.lightingMode === 'teacher' ? this._ensureTeacherPipeline() : undefined;
    const isTeacher = teacherPipeline !== undefined;
    setVec4(d, 180, camera.east[0], camera.east[1], camera.east[2], isTeacher ? 1 : 0);
    setVec4(d, 184, camera.north[0], camera.north[1], camera.north[2], obsTanLatOverR);

    // Exact Float64-wrapped phases for rotated & scaled octaves so world-space noise never swims or jumps on wrap.
    const invWp = 1.0 / wp;
    const invWp2 = 0.43 * invWp;
    setVec4(
      d,
      188,
      posFract64((sy * 0.9238795325112867 - sz * 0.3826834323650898) * invWp),
      posFract64((sy * 0.3826834323650898 + sz * 0.9238795325112867) * invWp),
      posFract64((sy * 0.8 + sz * 0.6) * invWp2 + 0.13),
      posFract64((sy * -0.6 + sz * 0.8) * invWp2 + 0.42)
    );
    setVec4(
      d,
      192,
      posFract64((sz * 0.7071067811865476 + sx * 0.7071067811865476) * invWp + 0.31),
      posFract64((sz * -0.7071067811865476 + sx * 0.7071067811865476) * invWp + 0.57),
      posFract64((sz * -0.6 - sx * 0.8) * invWp2 + 0.51),
      posFract64((sz * 0.8 - sx * 0.6) * invWp2 + 0.22)
    );
    setVec4(
      d,
      196,
      posFract64((sx * 0.3826834323650898 - sy * 0.9238795325112867) * invWp + 0.67),
      posFract64((sx * 0.9238795325112867 + sy * 0.3826834323650898) * invWp + 0.19),
      posFract64((sx * 0.6 - sy * 0.8) * invWp2 + 0.29),
      posFract64((sx * 0.8 + sy * 0.6) * invWp2 + 0.77)
    );

    // Exact Pythagorean orthonormal 3D rotation for secondary cauliflower octave (2.08 / shapePeriodM).
    const s2Scale = 2.08 / shapePeriodM;
    setVec4(
      d,
      200,
      posFract64((bx * 0.8 - bz * 0.6) * s2Scale + 0.19),
      posFract64((bx * 0.36 + by * 0.8 + bz * 0.48) * s2Scale + 0.47),
      posFract64((bx * 0.48 - by * 0.6 + bz * 0.64) * s2Scale + 0.63),
      s2Scale
    );
    // Pre-mapped single-knob detailCrispness in [0, 1] with exact identity (1, 1, 1, 1) at default 0.5:
    //   x = outward lobe protrusion scale (0 -> 1 -> 2.10)
    //   y = carve depth & 2x lobe mix     (0.58 -> 1 -> 1.32)
    //   z = sunlit relief & sky coupling  (0 -> 1 -> 1.85)
    //   w = edge slope & CAS contrast     (0 -> 1 -> 1.75)
    const crisp = settings.detailCrispness;
    const crispLo = Math.min(1.0, crisp * 2.0);
    const crispHi = Math.max(0.0, crisp * 2.0 - 1.0);
    setVec4(
      d,
      204,
      crispLo + 1.1 * crispHi,
      0.58 + 0.42 * crispLo + 0.32 * crispHi,
      crispLo + 0.85 * crispHi,
      crispLo + 0.75 * crispHi
    );

    // Exact Float64-split world-locked cell origin for M2 hero VDB atlas (zero swim on camera translation/wrap).
    const invVdbCell = 1.0 / VDB_CELL_M;
    const vcx = sx * invVdbCell;
    const vcy = sy * invVdbCell;
    const vcz = sz * invVdbCell;
    const vix = Math.floor(vcx);
    const viy = Math.floor(vcy);
    const viz = Math.floor(vcz);
    setVec4(d, 208, vcx - vix, vcy - viy, vcz - viz, invVdbCell);
    setVec4(
      d,
      212,
      ((vix % VDB_WRAP_CELLS) + VDB_WRAP_CELLS) % VDB_WRAP_CELLS,
      ((viy % VDB_WRAP_CELLS) + VDB_WRAP_CELLS) % VDB_WRAP_CELLS,
      ((viz % VDB_WRAP_CELLS) + VDB_WRAP_CELLS) % VDB_WRAP_CELLS,
      this._hasVdbAtlas ? 1.0 : 0.0
    );

    // Extensible stratified curved-shell layers: slot 0 = mid (CM, binding 12), slot 1 = high (CH, binding 14).
    // Skip volumetric low-cloud March + full-res Resolve strictly above 65 km when orbital global clouds take over
    // (ucLowOrbitalFade() is identically 0.0 above 64 km), while keeping uc.highFlags.x = lowFlagOn for orbital rendering!
    const lowFlagOn = settings.enabled && settings.lowCloudEnabled;
    const globalCloudActiveNow = settings.globalCloudEnabled && this._hasGlobalCloudMap;
    const lowOrbitalCulled =
      globalCloudActiveNow && settings.globalCloudBlend > 0.01 && camera.heightMetres > 65000 && !isTeacher;
    const lowActive = lowFlagOn && !lowOrbitalCulled;
    if (lowOrbitalCulled) {
      this._histValid = false;
    }
    const midSpec = midCloudSpecies[settings.midCloudType];
    const highSpec = highCloudSpecies[settings.highCloudType];
    const midAtlasId: CloudShellAtlasId | undefined = this._highPackTextures.has(midSpec.atlasId)
      ? midSpec.atlasId
      : undefined;
    const highAtlasId: CloudShellAtlasId | undefined = this._highPackTextures.has(highSpec.atlasId)
      ? highSpec.atlasId
      : undefined;
    const midEnabled = settings.enabled && settings.midCloudEnabled;
    const highEnabled = settings.enabled && settings.highCloudEnabled;
    const wantAnyShell = midEnabled || highEnabled;
    const matchesStartupComposite = this._matchesStartupComposite(
      wantAnyShell,
      camera.heightMetres,
      midEnabled ? settings.midCloudAltitudeMetres : undefined,
      highEnabled ? settings.highCirrusAltitudeMetres : undefined
    );
    const activeCompositePipeline = this._sceneIntegration
      ? undefined
      : matchesStartupComposite
        ? this._compositeStartupPipeline
        : (this._compositeFullPipeline ?? this._compositeStartupPipeline);
    const pipelineReadyForShells =
      this._sceneIntegration ||
      !isTeacher ||
      matchesStartupComposite ||
      this._compositeFullPipeline !== undefined;
    const midMeta =
      midEnabled && pipelineReadyForShells && midAtlasId ? this._highPackMeta.get(midAtlasId) : undefined;
    const highMeta =
      highEnabled && pipelineReadyForShells && highAtlasId ? this._highPackMeta.get(highAtlasId) : undefined;
    const anyShellReady = midMeta !== undefined || highMeta !== undefined;
    const runSkyShell =
      !isTeacher &&
      anyShellReady &&
      camera.heightMetres < 76000 &&
      !(globalCloudActiveNow && settings.globalCloudBlend > 0.01 && camera.heightMetres >= 66500);
    const nearSlabActive =
      (midMeta !== undefined &&
        Math.abs(camera.heightMetres - settings.midCloudAltitudeMetres) < HIGH_SLAB_FADE_METRES) ||
      (highMeta !== undefined &&
        Math.abs(camera.heightMetres - settings.highCirrusAltitudeMetres) < HIGH_SLAB_FADE_METRES);
    setVec4(
      d,
      216,
      lowFlagOn ? 1.0 : 0.0,
      wantAnyShell ? 1.0 : 0.0,
      CLOUD_SHELL_SLOT_COUNT,
      anyShellReady ? 1.0 : 0.0
    );

    const obsLon = Math.atan2(obs[1], obs[0]);
    const mercE = this.bottomRadiusMetres * obsLon;
    const mercS = -this.bottomRadiusMetres * Math.asinh(Math.tan(obsLat));

    // WMO low-cloud physical regime + exact Float64-wrapped conformal Mercator mesoscale phase (220..239).
    // Branchless integer-harmonic wave tables keep ucSampleMacroWeather compact with zero register spill.
    const lowDriftE =
      this._driftMetresX * camera.east[0] +
      this._driftMetresY * camera.east[1] +
      this._driftMetresZ * camera.east[2];
    const lowDriftS = -(
      this._driftMetresX * camera.north[0] +
      this._driftMetresY * camera.north[1] +
      this._driftMetresZ * camera.north[2]
    );
    // Vertical stagger span between primary and secondary low-cloud tiers (metres):
    //   positive (small convective Cu) = elevated secondary CL=8 detrained shelf above main base;
    //   negative (large Sc/Radiatus/Stratus decks) = main luminous canopy lifted higher while seamlessly
    //   attached lower 3D hanging billows protrude smoothly below it (zero detached air-gap pancakes!).
    const lowTierStepM =
      lowRegimeId === 0
        ? 440
        : lowRegimeId === 1
          ? 640
          : lowRegimeId === 2
            ? 840
            : lowRegimeId === 3
              ? -340
              : lowRegimeId === 4
                ? -310
                : -380;
    // Relative pattern rotation anchored at default (67.4 deg heading, 36 deg shear) so baseline framing stays unchanged.
    const lowYawRad = -(settings.windHeadingDeg - 67.4) * degToRad;
    const cosLowYaw = Math.cos(lowYawRad);
    const sinLowYaw = Math.sin(lowYawRad);
    const shearDeltaDeg = hemiSign * (settings.windShearDeg - 36.0);
    const midYawRad = lowYawRad - shearDeltaDeg * 0.55 * degToRad;
    const highYawRad = lowYawRad - shearDeltaDeg * degToRad;
    const rawLowMercE = mercE + lowDriftE * obsSecLat;
    const rawLowMercS = mercS + lowDriftS * obsSecLat;
    const rotLowMercU = rawLowMercE * cosLowYaw - rawLowMercS * sinLowYaw;
    const rotLowMercV = rawLowMercE * sinLowYaw + rawLowMercS * cosLowYaw;
    setVec4(d, 220, lowRegimeId, lowMacroCoherence, lowSolidCore, lowTierStepM);
    setVec4(
      d,
      224,
      posFract64(rotLowMercU / lowMacroPeriodM),
      posFract64(rotLowMercV / lowMacroPeriodM),
      obsSecLat,
      1.0 / lowMacroPeriodM
    );
    // Integer lattice wave parameters per regime (zero temporary array allocation):
    //   lowWaveA = (k0x, k0y, k1x, k1y), lowWaveB = (k2x, k2y, phase0, phase1), lowWaveC = (w0/slab, w1/street, w2, warp)
    if (lowRegimeId === 3) {
      setVec4(d, 228, 1, 0, 0, 1);
      setVec4(d, 232, 1, 1, 0.28, 0.22);
      setVec4(d, 236, -0.52, 0.28, 0.2, 0.11);
    } else if (lowRegimeId === 4) {
      setVec4(d, 228, -1, 2, 0, 1);
      setVec4(d, 232, 2, 1, 0.2, 0.31);
      setVec4(d, 236, 0.64, -0.22, 0.14, 0.0);
    } else if (lowRegimeId === 5) {
      setVec4(d, 228, 0, 1, 1, 0);
      setVec4(d, 232, 2, -1, 0.82, 0.19);
      setVec4(d, 236, 0.68, 0.24, 0.08, 0.09);
    } else {
      setVec4(d, 228, 2, 0, 0, 2);
      setVec4(d, 232, 1, -1, 0.14, 0.63);
      setVec4(d, 236, 0.4, 0.36, 0.24, 0.11);
    }
    setVec4(
      d,
      240,
      settings.sunAngularScale,
      settings.sunCoronaScale,
      settings.sunCoronaIntensity,
      settings.sunBloomIntensity
    );
    setVec4(d, 244, settings.sunHazeBias, settings.sunWarmth, cosLowYaw, sinLowYaw);
    setVec4(
      d,
      248,
      settings.moonAngularScale,
      settings.moonPhaseDeg,
      settings.moonDetailContrast,
      settings.moonCoronaScale
    );
    const globalReady = settings.globalCloudEnabled && this._hasGlobalCloudMap;
    let regionVisibility = 0.0;
    if (globalReady && this._globalRegionMeta[0] > 0.5) {
      // Advance ready-fade using the pre-update frame timestamp (p.prevLastTimestampMs) so 0.75 s mount duration
      // is true wall-clock time independent of 30..144 Hz refresh rates, paired with trilinear focus-mip sharpening.
      const prevTs = p.prevLastTimestampMs;
      const fadeDt =
        prevTs !== undefined ? Math.max(0.0, Math.min(0.1, (timestampMs - prevTs) * 0.001)) : 0.0;
      this._regionFadeProgress = Math.min(1.0, this._regionFadeProgress + fadeDt / 0.75);
      const rf = this._regionFadeProgress;
      const readySmooth = rf * rf * (3.0 - 2.0 * rf);
      const maxAlt = this._regionMaxAltMetres;
      const altLo = maxAlt * 0.52;
      const altT = Math.max(
        0.0,
        Math.min(1.0, (camera.heightMetres - altLo) / Math.max(1.0, maxAlt - altLo))
      );
      const altSmooth = 1.0 - altT * altT * (3.0 - 2.0 * altT);
      regionVisibility = readySmooth * altSmooth;
    }
    setVec4(
      d,
      252,
      settings.moonCoronaIntensity,
      regionVisibility,
      settings.moonTintWarmth,
      globalReady && this._hasGlobalWeatherLayer1 ? 1.0 : 0.0
    );
    const lonOffsetRad = (settings.globalCloudLongitudeOffsetDeg * Math.PI) / 180.0;
    setVec4(
      d,
      256,
      globalReady ? 1.0 : 0.0,
      settings.globalCloudBlend,
      settings.globalClimateDrive ? 1.0 : 0.0,
      lonOffsetRad
    );
    // Daytime thermal convective suppression strength (applies solely to convective cumulus regimes 0..2).
    const daySuppT = Math.max(0.0, Math.min(1.0, (sunElevDeg - 4.0) / 14.0));
    const daySuppSmooth = daySuppT * daySuppT * (3.0 - 2.0 * daySuppT);
    const regimeSupp = lowRegimeId === 0 ? 0.72 : lowRegimeId === 1 ? 0.52 : lowRegimeId === 2 ? 0.26 : 0.0;
    const convSuppStrength =
      settings.convectiveSuppression && anyShellReady && settings.macroProbabilityOverride < 0
        ? regimeSupp * daySuppSmooth
        : 0.0;
    const rotLowPolarU = sx * cosLowYaw - sy * sinLowYaw;
    const rotLowPolarV = sx * sinLowYaw + sy * cosLowYaw;
    // Exact Float64-wrapped isometric polar-cap macro phase for low clouds (xy), convective suppression (z), and curl wispiness (w).
    setVec4(
      d,
      260,
      posFract64(rotLowPolarU / lowMacroPeriodM),
      posFract64(rotLowPolarV / lowMacroPeriodM),
      convSuppStrength,
      settings.curlWispiness
    );

    // Pack independent mid-level (CM, slot 0) and high-level (CH, slot 1) curved-shell descriptors (264..423).
    const mDriftE =
      this._midDriftX * camera.east[0] + this._midDriftY * camera.east[1] + this._midDriftZ * camera.east[2];
    const mDriftS = -(
      this._midDriftX * camera.north[0] +
      this._midDriftY * camera.north[1] +
      this._midDriftZ * camera.north[2]
    );
    const hDriftE =
      this._highDriftX * camera.east[0] +
      this._highDriftY * camera.east[1] +
      this._highDriftZ * camera.east[2];
    const hDriftS = -(
      this._highDriftX * camera.north[0] +
      this._highDriftY * camera.north[1] +
      this._highDriftZ * camera.north[2]
    );
    packCloudShellUniform(d, UNIFORM_SHELLS_OFFSET, {
      enabled: midEnabled,
      spec: midSpec,
      meta: midMeta,
      texSlot: 0,
      altitudeMetres: settings.midCloudAltitudeMetres,
      coverage: settings.midCloudCoverage,
      density: settings.midCloudDensity,
      periodMetres: settings.midCloudPeriodMetres,
      shapeErosion: settings.highShapeErosion,
      detailErosion: settings.highDetailErosion,
      curlStrengthMetres: settings.highCurlStrengthMetres,
      powderStrength: settings.highPowderStrength,
      multiScatterGain: settings.highMultiScatterGain,
      skyAmbientGain: settings.highSkyAmbientGain,
      groundBounceGain: settings.highGroundBounceGain,
      mercE,
      mercS,
      obsSecLat,
      baseSurfX,
      baseSurfY,
      driftE: mDriftE,
      driftS: mDriftS,
      driftX: this._midDriftX,
      driftY: this._midDriftY,
      cosYaw: Math.cos(midYawRad),
      sinYaw: Math.sin(midYawRad),
      companionPeriodMetres: settings.highCirrusPeriodMetres,
    });
    packCloudShellUniform(d, UNIFORM_SHELLS_OFFSET + CLOUD_SHELL_UNIFORM_FLOATS, {
      enabled: highEnabled,
      spec: highSpec,
      meta: highMeta,
      texSlot: 1,
      altitudeMetres: settings.highCirrusAltitudeMetres,
      coverage: settings.highCirrusCoverage,
      density: settings.highCirrusDensity,
      periodMetres: settings.highCirrusPeriodMetres,
      shapeErosion: settings.highShapeErosion,
      detailErosion: settings.highDetailErosion,
      curlStrengthMetres: settings.highCurlStrengthMetres,
      powderStrength: settings.highPowderStrength,
      multiScatterGain: settings.highMultiScatterGain,
      skyAmbientGain: settings.highSkyAmbientGain,
      groundBounceGain: settings.highGroundBounceGain,
      mercE,
      mercS,
      obsSecLat,
      baseSurfX,
      baseSurfY,
      driftE: hDriftE,
      driftS: hDriftS,
      driftX: this._highDriftX,
      driftY: this._highDriftY,
      cosYaw: Math.cos(highYawRad),
      sinYaw: Math.sin(highYawRad),
      companionPeriodMetres: settings.midCloudPeriodMetres,
    });

    d.set(this._globalRegionBounds, UNIFORM_REGION_OFFSET);
    if (globalReady) {
      d.set(this._globalRegionMeta, UNIFORM_REGION_OFFSET + 4);
    } else {
      setVec4(d, UNIFORM_REGION_OFFSET + 4, 0, 0, 0, 0);
    }
    this.device.queue.writeBuffer(this._uniformBuffer, 0, d);

    const writeHist: 0 | 1 = this._histIndex === 0 ? 1 : 0;
    const writeTeacher: 0 | 1 = this._teacherIndex === 0 ? 1 : 0;
    p.active = true;
    p.nextAtmoQ.set(currAtmoQ);
    p.mappedPosX = camera.mappedPosition[0];
    p.mappedPosY = camera.mappedPosition[1];
    p.mappedPosZ = camera.mappedPosition[2];
    p.viewRot.set(camera.viewRotation);
    p.proj.set(camera.projection);
    p.lowActive = lowActive;
    p.isTeacher = isTeacher;
    p.writeHist = writeHist;
    p.writeTeacher = writeTeacher;
    p.secondaryMoonSkipped = secondaryMoonSkipped;

    const localPannusPossible =
      settings.globalClimateDrive &&
      globalReady &&
      camera.heightMetres <= 11500.0 &&
      this._hasLocalPannusNear(obsLon + lonOffsetRad, obsLat);

    const out = this._preparedFrameScratch;
    if (out !== undefined) {
      out.targets = targets;
      out.atmoDirty = atmoDirty;
      out.lowActive = lowActive;
      out.localPannusPossible = localPannusPossible;
      out.runSkyShell = runSkyShell;
      out.nearSlabActive = nearSlabActive;
      out.teacherPipeline = teacherPipeline;
      out.isTeacher = isTeacher;
      out.midAtlasId = midAtlasId;
      out.highAtlasId = highAtlasId;
      out.writeHist = writeHist;
      out.writeTeacher = writeTeacher;
      out.activeCompositePipeline = activeCompositePipeline;
      return out;
    }
    const created: PreparedFrameEncode = {
      targets,
      atmoDirty,
      lowActive,
      localPannusPossible,
      runSkyShell,
      nearSlabActive,
      teacherPipeline,
      isTeacher,
      midAtlasId,
      highAtlasId,
      writeHist,
      writeTeacher,
      activeCompositePipeline,
    };
    this._preparedFrameScratch = created;
    return created;
  }

  /**
   * O(1) conservative spatial query checking whether any Layer 1 cell within ~72 km + 1 coarse cell
   * of the observer could trigger evaporative sub-cloud pannus (max shader visibility is 14.5 km).
   */
  private _hasLocalPannusNear(rawLonRad: number, obsLatRad: number): boolean {
    const radToDeg = 180 / Math.PI;
    const latDeg = obsLatRad * radToDeg;
    const uNorm = posFract64(rawLonRad / (2 * Math.PI) + 0.5);
    const lonDeg = (uNorm - 0.5) * 360;
    const dLatDeg = 0.65;
    const dLonDeg = Math.min(180, dLatDeg / Math.max(0.08, Math.cos(obsLatRad)));

    if (this._hasGlobalWeatherLayer1) {
      const gMask = this._globalPannusMask;
      if (gMask === null) {
        return true;
      }
      if (gMask !== undefined) {
        const vMin = Math.max(0, 0.5 - (latDeg + dLatDeg) / 180);
        const vMax = Math.min(1, 0.5 - (latDeg - dLatDeg) / 180);
        const gy0 = Math.max(0, Math.floor(vMin * PANNUS_GLOBAL_GRID_H) - 1);
        const gy1 = Math.min(PANNUS_GLOBAL_GRID_H - 1, Math.floor(vMax * PANNUS_GLOBAL_GRID_H) + 1);
        const halfLonCells = Math.ceil((dLonDeg / 360) * PANNUS_GLOBAL_GRID_W) + 1;
        const centerGx = Math.floor(uNorm * PANNUS_GLOBAL_GRID_W);
        const spanX = Math.min(PANNUS_GLOBAL_GRID_W, halfLonCells * 2 + 1);
        for (let gy = gy0; gy <= gy1; gy++) {
          const row = gy * PANNUS_GLOBAL_GRID_W;
          for (let dx = -halfLonCells; dx < -halfLonCells + spanX; dx++) {
            const gx =
              (((centerGx + dx) % PANNUS_GLOBAL_GRID_W) + PANNUS_GLOBAL_GRID_W) % PANNUS_GLOBAL_GRID_W;
            if (gMask[row + gx] !== 0) {
              return true;
            }
          }
        }
      }
    }

    if (this._globalRegionMeta[0] > 0.5 && this._globalRegionMeta[1] > 0.5 && this._regionPannusBoundsDeg) {
      const [westDeg, southDeg, eastDeg, northDeg] = this._regionPannusBoundsDeg;
      if (
        lonDeg + dLonDeg >= westDeg &&
        lonDeg - dLonDeg <= eastDeg &&
        latDeg + dLatDeg >= southDeg &&
        latDeg - dLatDeg <= northDeg
      ) {
        const rMask = this._regionPannusMask;
        if (rMask === null) {
          return true;
        }
        if (rMask !== undefined) {
          const invLon = 1 / Math.max(1e-6, eastDeg - westDeg);
          const invLat = 1 / Math.max(1e-6, northDeg - southDeg);
          const ru0 = Math.max(0, (lonDeg - dLonDeg - westDeg) * invLon);
          const ru1 = Math.min(1, (lonDeg + dLonDeg - westDeg) * invLon);
          const rv0 = Math.max(0, 1 - (latDeg + dLatDeg - southDeg) * invLat);
          const rv1 = Math.min(1, 1 - (latDeg - dLatDeg - southDeg) * invLat);
          const gx0 = Math.max(0, Math.floor(ru0 * PANNUS_REGION_GRID_W) - 1);
          const gx1 = Math.min(PANNUS_REGION_GRID_W - 1, Math.floor(ru1 * PANNUS_REGION_GRID_W) + 1);
          const gy0 = Math.max(0, Math.floor(rv0 * PANNUS_REGION_GRID_H) - 1);
          const gy1 = Math.min(PANNUS_REGION_GRID_H - 1, Math.floor(rv1 * PANNUS_REGION_GRID_H) + 1);
          for (let gy = gy0; gy <= gy1; gy++) {
            const row = gy * PANNUS_REGION_GRID_W;
            for (let gx = gx0; gx <= gx1; gx++) {
              if (rMask[row + gx] !== 0) {
                return true;
              }
            }
          }
        }
      }
    }

    return false;
  }

  private _encodeCoreCloudPasses(
    enc: GPUCommandEncoder,
    prepared: PreparedFrameEncode,
    tsSlot: TimestampRingSlot | undefined
  ): void {
    const {
      targets,
      atmoDirty,
      lowActive,
      teacherPipeline,
      midAtlasId,
      highAtlasId,
      writeHist,
      writeTeacher,
    } = prepared;

    // 1. Standard Atmosphere View LUTs (skyView + aerialPerspective; skipped when stationary).
    if (atmoDirty) {
      const desc: GPUComputePassDescriptor = {
        label: 'Standard atmosphere view',
        ...(tsSlot
          ? {
              timestampWrites: {
                querySet: tsSlot.querySet,
                beginningOfPassWriteIndex: 0,
                endOfPassWriteIndex: 1,
              },
            }
          : {}),
      };
      const pass = enc.beginComputePass(desc);
      pass.setBindGroup(0, this._sharedGroup);
      pass.setBindGroup(1, this._atmoComputeMaterialGroup);
      pass.setBindGroup(2, this._atmoComputeOutGroup);
      pass.setPipeline(this._skyViewPipeline);
      pass.dispatchWorkgroups(Math.ceil(SKY_VIEW_WIDTH / 8), Math.ceil(SKY_VIEW_HEIGHT / 8));
      pass.setPipeline(this._aerialPipeline);
      pass.dispatchWorkgroups(Math.ceil(AP_WIDTH / 8), Math.ceil(AP_HEIGHT / 8));
      pass.end();
      if (tsSlot) {
        tsSlot.mask |= 1 << 0;
      }
    }

    const activeMaterialGroup = this._getMaterialBindGroup(midAtlasId, highAtlasId, false);

    if (lowActive && teacherPipeline) {
      this._ensureTeacherTargets(targets);
      // 2T. UNTIMED Physical Teacher Monte Carlo accumulation pass.
      const pass = enc.beginRenderPass({
        label: 'Unified cloud teacher (untimed)',
        colorAttachments: [
          {
            view: targets.teacherAccumView![writeTeacher],
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: [0, 0, 0, 0],
          },
        ],
        ...(tsSlot
          ? {
              timestampWrites: {
                querySet: tsSlot.querySet,
                beginningOfPassWriteIndex: 6,
                endOfPassWriteIndex: 7,
              },
            }
          : {}),
      });
      pass.setPipeline(teacherPipeline);
      pass.setBindGroup(0, this._sharedGroup);
      pass.setBindGroup(1, activeMaterialGroup);
      pass.setBindGroup(2, targets.teacherGroups![this._teacherIndex]);
      pass.draw(3);
      pass.end();
      if (tsSlot) {
        tsSlot.mask |= 1 << 3;
      }
    } else if (lowActive) {
      // 2A. Realtime Nubis coarse-to-fine ray march pass.
      {
        const pass = enc.beginRenderPass({
          label: 'Unified cloud march',
          colorAttachments: [
            { view: targets.marchColorView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
            { view: targets.marchFrontView, loadOp: 'clear', storeOp: 'store', clearValue: [-1, 0, 0, 0] },
          ],
          ...(tsSlot
            ? {
                timestampWrites: {
                  querySet: tsSlot.querySet,
                  beginningOfPassWriteIndex: 2,
                  endOfPassWriteIndex: 3,
                },
              }
            : {}),
        });
        const useVdbPipeline = this._hasVdbAtlas && this._uniformData[141]! > 0.001;
        const sunActive = this._uniformData[91]! > 0.0;
        const lunarActive = this._uniformData[99]! > 0.0;
        const isLowTier = this._uniformData[159]! < 16.0;
        const fineShadowActive = this._uniformData[158]! > 0.5;
        const anyHighSunShell = this._uniformData[217]! > 0.5 && this._uniformData[219]! > 0.5;
        const globalDriveActive =
          this._uniformData[256]! > 0.5 && (this._uniformData[257]! > 0.005 || this._uniformData[258]! > 0.5);
        const drivenDeck =
          this._uniformData[256]! > 0.5 && this._uniformData[258]! > 0.5 && this._uniformData[220]! >= 2.5;
        const lowAltMarch = this._uniformData[71]! < 6000.0;
        const drivenDeckLow = drivenDeck && lowAltMarch;
        const highAltGlobalMarch =
          this._uniformData[256]! > 0.5 &&
          this._uniformData[257]! > 0.01 &&
          this._uniformData[71]! >= 24000.0 &&
          this._uniformData[71]! > this._uniformData[129]! + 200.0;
        const pannusPossible = prepared.localPannusPossible;
        const humilisLow = this._uniformData[220]! < 0.5 && lowAltMarch && !pannusPossible;
        let marchPipeline: GPURenderPipeline;
        if (useVdbPipeline) {
          marchPipeline =
            !lunarActive && !fineShadowActive && !pannusPossible && lowAltMarch
              ? !anyHighSunShell
                ? (this._marchDayVdbNoHighPipeline ??
                  this._marchDayVdbPipeline ??
                  this._marchPipeline ??
                  this._marchPipelineNoVdb!)
                : (this._marchDayVdbPipeline ?? this._marchPipeline ?? this._marchPipelineNoVdb!)
              : (this._marchPipeline ?? this._marchPipelineNoVdb!);
        } else if (fineShadowActive) {
          marchPipeline = this._marchPipelineNoVdb ?? this._marchPipeline!;
        } else if (!lunarActive && isLowTier) {
          marchPipeline = drivenDeckLow
            ? (this._marchLowDrivenDeckPipeline ??
              this._marchLowGlobalPipeline ??
              this._marchDayGlobalNoPannusPipeline ??
              this._marchPipelineNoVdb ??
              this._marchPipeline!)
            : globalDriveActive
              ? (this._marchLowGlobalPipeline ??
                this._marchDayGlobalNoPannusPipeline ??
                this._marchPipelineNoVdb ??
                this._marchPipeline!)
              : (this._marchLowAnalyticPipeline ??
                this._marchDayAnalyticPipeline ??
                this._marchPipelineNoVdb ??
                this._marchPipeline!);
        } else if (!lunarActive) {
          if (drivenDeckLow) {
            if (pannusPossible) {
              marchPipeline = anyHighSunShell
                ? (this._marchDayDrivenDeckPipeline ??
                  this._marchDayGlobalPipeline ??
                  this._marchPipelineNoVdb ??
                  this._marchPipeline!)
                : (this._marchDayDrivenDeckNoHighPipeline ??
                  this._marchDayDrivenDeckPipeline ??
                  this._marchDayGlobalPipeline ??
                  this._marchPipelineNoVdb ??
                  this._marchPipeline!);
            } else {
              marchPipeline = anyHighSunShell
                ? (this._marchDayDrivenDeckNoPannusPipeline ??
                  this._marchDayGlobalNoPannusPipeline ??
                  this._marchDayGlobalPipeline ??
                  this._marchPipelineNoVdb ??
                  this._marchPipeline!)
                : (this._marchDayDrivenDeckNoPannusNoHighPipeline ??
                  this._marchDayDrivenDeckNoPannusPipeline ??
                  this._marchDayGlobalNoPannusPipeline ??
                  this._marchDayGlobalPipeline ??
                  this._marchPipelineNoVdb ??
                  this._marchPipeline!);
            }
          } else if (highAltGlobalMarch && globalDriveActive) {
            marchPipeline = drivenDeck
              ? (this._marchDayHighAltDrivenDeckPipeline ??
                this._marchDayHighAltGlobalPipeline ??
                this._marchDayGlobalNoPannusPipeline ??
                this._marchDayGlobalPipeline ??
                this._marchPipelineNoVdb ??
                this._marchPipeline!)
              : (this._marchDayHighAltGlobalPipeline ??
                this._marchDayGlobalNoPannusPipeline ??
                this._marchDayGlobalPipeline ??
                this._marchPipelineNoVdb ??
                this._marchPipeline!);
          } else if (humilisLow) {
            marchPipeline = globalDriveActive
              ? (this._marchDayHumilisGlobalPipeline ??
                this._marchDayGlobalNoPannusPipeline ??
                this._marchDayGlobalPipeline ??
                this._marchPipelineNoVdb ??
                this._marchPipeline!)
              : !anyHighSunShell
                ? (this._marchDayHumilisAnalyticNoHighPipeline ??
                  this._marchDayAnalyticPipeline ??
                  this._marchPipelineNoVdb ??
                  this._marchPipeline!)
                : (this._marchDayAnalyticPipeline ?? this._marchPipelineNoVdb ?? this._marchPipeline!);
          } else {
            marchPipeline = globalDriveActive
              ? pannusPossible
                ? (this._marchDayGlobalPipeline ?? this._marchPipelineNoVdb ?? this._marchPipeline!)
                : (this._marchDayGlobalNoPannusPipeline ??
                  this._marchDayGlobalPipeline ??
                  this._marchPipelineNoVdb ??
                  this._marchPipeline!)
              : (this._marchDayAnalyticPipeline ?? this._marchPipelineNoVdb ?? this._marchPipeline!);
          }
        } else if (!sunActive && isLowTier) {
          marchPipeline =
            this._marchLowNightPipeline ??
            this._marchNightPipeline ??
            this._marchPipelineNoVdb ??
            this._marchPipeline!;
        } else if (!sunActive) {
          marchPipeline = this._marchNightPipeline ?? this._marchPipelineNoVdb ?? this._marchPipeline!;
        } else {
          marchPipeline = this._marchPipelineNoVdb ?? this._marchPipeline!;
        }
        pass.setPipeline(marchPipeline);
        pass.setBindGroup(0, this._sharedGroup);
        pass.setBindGroup(1, activeMaterialGroup);
        pass.draw(3);
        pass.end();
        if (tsSlot) {
          tsSlot.mask |= 1 << 1;
          tsSlot.marchPipelineLabel = marchPipeline.label;
        }
      }
      // 3A. Temporal reconstruction & upsample pass (per-tap valid history weighting).
      {
        const pass = enc.beginRenderPass({
          label: 'Unified cloud resolve',
          colorAttachments: [
            {
              view: targets.histColorView[writeHist],
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: [0, 0, 0, 0],
            },
            {
              view: targets.histFrontView[writeHist],
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: [-1, 0, 0, 0],
            },
            {
              view: targets.histMetaView[writeHist],
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: [0, 0, 0, 0],
            },
          ],
          ...(tsSlot
            ? {
                timestampWrites: {
                  querySet: tsSlot.querySet,
                  beginningOfPassWriteIndex: 4,
                  endOfPassWriteIndex: 5,
                },
              }
            : {}),
        });
        const resolveStride = Math.round(this._uniformData[146]!);
        const resolveHistValid = this._uniformData[148]! > 0.5;
        const resolveMoved = this._uniformData[87]! > 0.5;
        const resolvePipe =
          resolveStride === 1
            ? this._resolvePipeline
            : resolveHistValid && !resolveMoved
              ? (this._resolveStationaryPipeline ?? this._resolvePipeline)
              : (this._resolveMovingPipeline ?? this._resolvePipeline);
        pass.setPipeline(resolvePipe);
        pass.setBindGroup(0, this._sharedGroup);
        pass.setBindGroup(1, this._emptyGroup);
        pass.setBindGroup(2, targets.resolveGroups[this._histIndex]);
        pass.draw(3);
        pass.end();
        if (tsSlot) {
          tsSlot.mask |= 1 << 2;
        }
      }
    }
  }

  private _commitPendingFrame(): void {
    const p = this._pendingCommit;
    p.active = false;
    const now = performance.now();
    if (this._prevSubmitTime > 0) {
      const dtMs = Math.max(0.1, now - this._prevSubmitTime);
      const instFps = 1000 / dtMs;
      this._fpsEma = this._fpsEma === 0 ? instFps : this._fpsEma * 0.9 + instFps * 0.1;
    }
    this._prevSubmitTime = now;
    this._prevHasAtmoSig = true;
    this._prevAtmoQ.set(p.nextAtmoQ);
    this._prevMappedPos[0] = p.mappedPosX;
    this._prevMappedPos[1] = p.mappedPosY;
    this._prevMappedPos[2] = p.mappedPosZ;
    this._prevDriftMetresX = this._driftMetresX;
    this._prevDriftMetresY = this._driftMetresY;
    this._prevDriftMetresZ = this._driftMetresZ;
    this._prevViewRot.set(p.viewRot);
    this._prevProj.set(p.proj);
    this._hasPrevPose = true;
    if (p.lowActive) {
      if (p.isTeacher) {
        this._teacherIndex = p.writeTeacher;
        this._teacherSamples += 1;
      } else {
        this._histIndex = p.writeHist;
        this._histValid = true;
        this._phase = (this._phase + 1) & 1023;
        if (this._paramMorphHold > 0) {
          this._paramMorphHold -= 1;
        }
        if (this._motionHoldFrames > 0) {
          this._motionHoldFrames -= 1;
        }
      }
    }
    this._frameIndex += 1;
  }

  private _rollbackPendingFrame(): void {
    const p = this._pendingCommit;
    p.active = false;
    this._lastTimestampMs = p.prevLastTimestampMs;
    this._driftMetresX = p.prevDriftX;
    this._driftMetresY = p.prevDriftY;
    this._driftMetresZ = p.prevDriftZ;
    this._updraftMetresX = p.prevUpdraftX;
    this._updraftMetresY = p.prevUpdraftY;
    this._updraftMetresZ = p.prevUpdraftZ;
    this._midDriftX = p.prevMidDriftX;
    this._midDriftY = p.prevMidDriftY;
    this._midDriftZ = p.prevMidDriftZ;
    this._highDriftX = p.prevHighDriftX;
    this._highDriftY = p.prevHighDriftY;
    this._highDriftZ = p.prevHighDriftZ;
    this._histValid = p.prevHistValid;
    this._teacherSamples = p.prevTeacherSamples;
    this._paramMorphHold = p.prevParamMorphHold;
    this._motionHoldFrames = p.prevMotionHoldFrames;
    this._lastRadScale = p.prevLastRadScale;
    this._prevHardResetKey = p.prevHardResetKey;
    this._prevSoftParamKey = p.prevSoftParamKey;
    this._prevHasLightSig = p.prevHasLightSig;
    this._prevLightQ.set(p.prevLightQ);
    this._prevHasTeacherDrift = p.prevHasTeacherDrift;
    this._prevTeacherDriftQ.set(p.prevTeacherDriftQ);
    this._prevHasAtmoSig = p.prevHasAtmoSig;
    this._regionFadeProgress = p.prevRegionFadeProgress;
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._pendingCommit.active = false;
    this._pendingSceneTsSlot = undefined;
    this._cachedSettingsRef = undefined;
    this._preparedFrameScratch = undefined;
    this._clearSceneBindGroups();
    this._sceneCompositePipeline = undefined;
    this._sceneSkyShellPipeline = undefined;
    this._sceneSkyShellNoSlabPipeline = undefined;
    this._sceneSkyShellDayNoSlabPipeline = undefined;
    this._sceneCompositePrepassPipeline = undefined;
    this._sceneCompositePrepassLowAltPipeline = undefined;
    this._sceneCompositePrepassOrbitOnlyPipeline = undefined;
    this._sceneOverPipeline = undefined;
    this._marchPipeline = undefined;
    this._marchPipelineNoVdb = undefined;
    this._marchDayVdbPipeline = undefined;
    this._marchDayVdbNoHighPipeline = undefined;
    this._marchDayAnalyticPipeline = undefined;
    this._marchDayGlobalPipeline = undefined;
    this._marchDayGlobalNoPannusPipeline = undefined;
    this._marchDayDrivenDeckPipeline = undefined;
    this._marchDayDrivenDeckNoPannusPipeline = undefined;
    this._marchDayDrivenDeckNoHighPipeline = undefined;
    this._marchDayDrivenDeckNoPannusNoHighPipeline = undefined;
    this._marchDayHighAltGlobalPipeline = undefined;
    this._marchDayHighAltDrivenDeckPipeline = undefined;
    this._marchDayHumilisGlobalPipeline = undefined;
    this._marchDayHumilisAnalyticNoHighPipeline = undefined;
    this._marchLowAnalyticPipeline = undefined;
    this._globalPannusMask = undefined;
    this._regionPannusMask = undefined;
    this._regionPannusBoundsDeg = undefined;
    this._marchLowGlobalPipeline = undefined;
    this._marchLowDrivenDeckPipeline = undefined;
    this._marchNightPipeline = undefined;
    this._marchLowNightPipeline = undefined;
    this._resolveStationaryPipeline = undefined;
    this._resolveMovingPipeline = undefined;
    this._marchWarmupPromise = undefined;
    this._compositeFullWarmupPromise = undefined;
    this._teacherPipeline = undefined;
    this._teacherCompilePromise = undefined;
    this._clearMaterialPairGroups();
    this._highPackViews.clear();
    this._highPackTextures.clear();
    this._highPackMeta.clear();
    this._baseMaterialEntries = [];
    this._compositeBaseMaterialEntries = [];
    this._compositePrepassBaseMaterialEntries = [];
    this._timingListeners.length = 0;
    this._releaseSizeTargets();
    for (const slot of this._tsRing) {
      if (this._querySets.delete(slot.querySet)) {
        slot.querySet.destroy();
      }
      this._releaseBuffer(slot.resolveBuffer);
      this._releaseBuffer(slot.readBuffer);
    }
    this._tsRing.length = 0;
    for (const tex of [...this._textures]) {
      this._releaseTexture(tex);
    }
    for (const buf of [...this._buffers]) {
      this._releaseBuffer(buf);
    }
    for (const qs of [...this._querySets]) {
      qs.destroy();
      this._querySets.delete(qs);
    }
  }
}
