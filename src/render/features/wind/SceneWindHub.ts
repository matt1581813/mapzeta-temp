/**
 * Scene-Worker authoritative engine-level wind channel (`SceneWindHub`).
 *
 * Hard architecture invariants:
 * - Sole GPU owner for scene wind resources inside Scene Worker (zero main-thread / Resource-Worker WebGPU).
 * - Frozen `@group(1)` 4-binding ABI: 288B UBO + filtering sampler + dual homogeneous published RGBA16F 3D textures (V0/V1),
 *   strictly 0 storage buffers (preserves 6/8 storage buffer headroom on FeatureTransform S3 & GpuShatterPass).
 * - Stage-separated explicit GPUBindGroupLayouts (never `layout: 'auto'`).
 * - Homogeneous publication contract: V0 & V1 participating in temporal interpolation MUST share mode, spatial origin,
 *   extents, Atlas split, and obstacle topology. Mode switches / grid snaps atomically publish `V0 = V1 = Candidate`.
 * - Display-time lag: when dual time endpoints `t1 > t0` are active, display time lags by one publish interval
 *   so temporal interpolation alpha smoothly sweeps [0, 1] instead of pinning at 1.0.
 * - `macroWindView` is strictly isolated from local 2D/3D CFD Atlases (protects sibling Cloud v2 Phase 3).
 * - Per-consumer 3-slot BindGroup pair cache (`AB/BC/CA/AA/BB/CC`) + reused frame state: zero steady-frame allocations.
 * - Transactional `beginFrame()` / `settle(submitted)` publication aligned with `FrameTransaction`.
 */

import { encodePositionHighLow } from '../../gpu/coordinates/encodePositionHighLow.js';
import {
  DEFAULT_AIR_DENSITY_KG_M3,
  normalizeWindFieldConfiguration,
  SCENE_WIND_FLAG_ACTIVE_VOLUME,
  SCENE_WIND_FLAG_ANALYTICAL_GUST,
  SCENE_WIND_FLAG_DEGRADED,
  SCENE_WIND_FLAG_LOCAL_VORTEX,
  SCENE_WIND_FLAG_MODE_CLIPMAP_3D,
  SCENE_WIND_FLAG_MODE_URBAN_2D,
  SCENE_WIND_SOURCE_BIT_CYCLONE,
  SCENE_WIND_SOURCE_BIT_GPU_CFD,
  SCENE_WIND_SOURCE_BIT_PROCEDURAL,
  SCENE_WIND_SOURCE_BIT_REAL_CFD,
  SCENE_WIND_SOURCE_BIT_REAL_NWP,
  SCENE_WIND_SOURCE_BIT_VORTEX,
  SCENE_WIND_UNIFORM_BYTES,
} from '../../../shared/wind/WindFieldProtocol.js';
import type {
  NormalizedWindFieldConfiguration,
  SceneWindRuntimeSnapshot,
  Vec3Tuple,
  WindCloudBridgeSyncState,
  WindFieldConfiguration,
  WindFieldSnapshot,
  WindProvenanceInfo,
  WindPublicationMode,
  WindSampleCpuResult,
} from '../../../shared/wind/WindFieldProtocol.js';
import {
  buildInitialTangentBasis,
  computeAirDensityKgM3,
  computeParallelTransportBasis,
  evaluateAnalyticalWindAtEcef,
} from '../../../shared/wind/WindMath.js';
import type { MzwxWindLayerInput, WindTangentBasis } from '../../../shared/wind/WindMath.js';
import type { WeatherExchangeEndpoint } from '../../../shared/wind/WeatherExchangeProtocol.js';
import { UrbanWind2DSolver } from './cfd/UrbanWind2DSolver.js';
import { ClipmapWind3DSolver } from './cfd/ClipmapWind3DSolver.js';

export interface SceneWindHubOptions {
  /** Automatically instantiate and retire `UrbanWind2DSolver` / `ClipmapWind3DSolver` on tier switches. */
  readonly autoManageSolvers?: boolean | undefined;
}

/** Minimal GPU backend surface satisfied natively by `WebGPUBackend` and lightweight unit-test mocks. */
export interface SceneWindGpuBackend {
  readonly device: GPUDevice;
  createBufferResource(descriptor: GPUBufferDescriptor): GPUBuffer;
  releaseBufferResource(buffer: GPUBuffer): void;
  createTextureResource(descriptor: GPUTextureDescriptor): GPUTexture;
  createTextureView(texture: GPUTexture, descriptor?: GPUTextureViewDescriptor): GPUTextureView;
  releaseTextureResource(texture: GPUTexture): void;
  createSamplerResource(descriptor?: GPUSamplerDescriptor): GPUSampler;
  releaseSamplerResource(sampler: GPUSampler): void;
}

/** Explicit stage visibility key for stage-separated `@group(1)` bind group layouts. */
export type SceneWindBindStage = 'compute' | 'vertex' | 'fragment' | 'vertex-fragment' | 'all';

/** Consumer local-to-ECEF frame description (origin in Float64 ECEF, basis axes in unit ECEF). */
export interface SceneWindConsumerTransform {
  /** Consumer local origin in WGS84 ECEF (m, Float64). */
  readonly originEcef: Vec3Tuple;
  /** Consumer local X axis expressed in ECEF (default [1, 0, 0]). */
  readonly axisX?: Vec3Tuple | undefined;
  /** Consumer local Y axis expressed in ECEF (default [0, 1, 0]). */
  readonly axisY?: Vec3Tuple | undefined;
  /** Consumer local Z axis expressed in ECEF (default [0, 0, 1]). */
  readonly axisZ?: Vec3Tuple | undefined;
}

/** Persistent per-consumer GPU handle holding a reusable 288 B UBO and cached `@group(1)` BindGroup. */
export interface SceneWindConsumerBinding {
  readonly consumerId: string;
  readonly stage: SceneWindBindStage;
  readonly uniformBuffer: GPUBuffer;
  readonly bindGroup: GPUBindGroup;
  readonly bindGroupLayout: GPUBindGroupLayout;
  readonly topologyGeneration: number;
}

/**
 * Indivisible homogeneous wind volume publication produced by a 2D or 3D CFD solver (or external real-cfd loader).
 * V0 and V1 are guaranteed to share identical mode, spatial bounds, Atlas split, and obstacle topology.
 */
export interface SceneWindVolumeEndpoints {
  readonly mode: 'urban-2d' | 'disaster-clipmap-3d' | 'generic-3d';
  readonly view0: GPUTextureView;
  readonly view1: GPUTextureView;
  readonly cellSizeM: number;
  readonly outerMinEnuM: Vec3Tuple;
  readonly outerExtentM: Vec3Tuple;
  readonly innerMinEnuM?: Vec3Tuple | undefined;
  readonly innerExtentM?: Vec3Tuple | undefined;
  readonly atlasSplitNz0?: number | undefined;
  readonly atlasTotalNz?: number | undefined;
  readonly featherHorizM?: number | undefined;
  readonly featherTopM?: number | undefined;
  readonly modeBlend?: number | undefined;
  readonly t0Seconds: number;
  readonly t1Seconds: number;
  readonly topologyGeneration: number;
  readonly sleeping?: boolean | undefined;
  readonly sourceKind: 'gpu-cfd' | 'real-cfd';
}

/** Plug-in solver interface driven transactionally by `SceneWindHub.beginFrame()` / `settle()`. */
export interface SceneWindSolver {
  readonly mode: 'urban-2d' | 'disaster-clipmap-3d';
  readonly ready?: boolean;
  readonly sleeping: boolean;
  readonly lastFrameDispatches: number;
  readonly currentSliceIndex?: number;
  readonly innerOriginEnu?: Vec3Tuple;
  readonly publication: SceneWindVolumeEndpoints | undefined;
  prepare?(): Promise<void>;
  beginFrame(
    encoder: GPUCommandEncoder | undefined,
    requestedTimeSeconds: number,
    config: NormalizedWindFieldConfiguration,
    basis: WindTangentBasis,
    parentWindEcef: Vec3Tuple
  ): void;
  settle(submitted: boolean): void;
  destroy(): void;
}

interface MutableWindState {
  active: boolean;
  activeGeneration: number;
  topologyGeneration: number;
  mode: WindPublicationMode;
  solverSleeping: boolean;
  requestedTimeSeconds: number;
  simulationTimeSeconds: number;
  availableTimeSeconds: number;
  displayTimeSeconds: number;
  t0Seconds: number;
  t1Seconds: number;
  parentWind0Ecef: [number, number, number];
  parentWind1Ecef: [number, number, number];
  flags: number;
  sourceMask: number;
  degradedReason: string | undefined;
  provenance: WindProvenanceInfo;
  volumeActive: boolean;
  volumeCellSizeM: number;
  outerMinEnu: [number, number, number];
  outerExtent: [number, number, number];
  innerMinEnu: [number, number, number];
  innerExtent: [number, number, number];
  atlasSplitNz0: number;
  atlasTotalNz: number;
  featherHorizM: number;
  featherTopM: number;
  modeBlend: number;
  view0: GPUTextureView | undefined;
  view1: GPUTextureView | undefined;
  consumedConfigRevision: number;
  consumedWeatherRevision: number;
}

interface ConsumerBindingRecord {
  readonly consumerId: string;
  readonly stage: SceneWindBindStage;
  readonly uniformBuffer: GPUBuffer;
  readonly layout: GPUBindGroupLayout;
  /** Small LRU/pair cache keyed by (view0, view1) identities -> 0 BindGroup allocations across 3-slot rotations. */
  readonly pairCache: Array<{ view0: GPUTextureView; view1: GPUTextureView; bindGroup: GPUBindGroup }>;
  /** Reusable returned binding snapshot (mutated in place to avoid per-frame object allocation). */
  readonly handle: {
    consumerId: string;
    stage: SceneWindBindStage;
    uniformBuffer: GPUBuffer;
    bindGroup: GPUBindGroup;
    bindGroupLayout: GPUBindGroupLayout;
    topologyGeneration: number;
  };
}

export interface PackSceneWindFrameInput {
  readonly anchorEcef: Vec3Tuple;
  readonly basis: WindTangentBasis;
  readonly config: NormalizedWindFieldConfiguration;
  readonly cellSizeM: number;
  readonly outerMinEnuM?: Vec3Tuple | undefined;
  readonly outerExtentM?: Vec3Tuple | undefined;
  readonly innerMinEnuM?: Vec3Tuple | undefined;
  readonly innerExtentM?: Vec3Tuple | undefined;
  readonly atlasSplitNz0?: number | undefined;
  readonly atlasTotalNz?: number | undefined;
  readonly featherHorizM?: number | undefined;
  readonly featherTopM?: number | undefined;
  readonly modeBlend?: number | undefined;
  readonly localAirDensityKgM3: number;
  readonly t0Seconds: number;
  readonly t1Seconds: number;
  readonly displayTimeSeconds: number;
  readonly flags: number;
  readonly sourceMask: number;
  readonly activeGeneration: number;
  readonly topologyGeneration: number;
  readonly parentWind0Ecef: Vec3Tuple;
  readonly parentWind1Ecef: Vec3Tuple;
  readonly consumerTransform?: SceneWindConsumerTransform | undefined;
}

const DEFAULT_AXIS_X: Vec3Tuple = [1, 0, 0];
const DEFAULT_AXIS_Y: Vec3Tuple = [0, 1, 0];
const DEFAULT_AXIS_Z: Vec3Tuple = [0, 0, 1];
const MAX_PAIR_CACHE_SIZE = 12;

const DEFAULT_OFF_PROVENANCE: WindProvenanceInfo = Object.freeze({
  sourceKind: 'procedural',
  derivation: 'analytical',
  validity: 'valid-clear',
  heightReference: 'agl',
  verticalExtrapolated: false,
  quantizationStepMps: 0,
  effectiveCalmThresholdMps: 0,
  datasetId: undefined,
  regionId: undefined,
});

const DEFAULT_CLOUD_BRIDGE_STATE: WindCloudBridgeSyncState = Object.freeze({
  enabled: false,
  cloudActiveGeneration: 0,
  windActiveGeneration: 0,
  synchronized: true,
  lastError: undefined,
});

function stageToVisibility(stage: SceneWindBindStage): GPUShaderStageFlags {
  switch (stage) {
    case 'compute':
      return GPUShaderStage.COMPUTE;
    case 'vertex':
      return GPUShaderStage.VERTEX;
    case 'fragment':
      return GPUShaderStage.FRAGMENT;
    case 'vertex-fragment':
      return GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
    case 'all':
      return GPUShaderStage.COMPUTE | GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
  }
}

function createMutableWindState(
  topologyGeneration: number,
  extent: Vec3Tuple,
  groundOffsetM: number
): MutableWindState {
  return {
    active: false,
    activeGeneration: 0,
    topologyGeneration,
    mode: 'off',
    solverSleeping: true,
    requestedTimeSeconds: 0,
    simulationTimeSeconds: 0,
    availableTimeSeconds: 0,
    displayTimeSeconds: 0,
    t0Seconds: 0,
    t1Seconds: 0,
    parentWind0Ecef: [0, 0, 0],
    parentWind1Ecef: [0, 0, 0],
    flags: 0,
    sourceMask: 0,
    degradedReason: undefined,
    provenance: DEFAULT_OFF_PROVENANCE,
    volumeActive: false,
    volumeCellSizeM: 8.0,
    outerMinEnu: [-0.5 * extent[0], -0.5 * extent[1], groundOffsetM],
    outerExtent: [extent[0], extent[1], extent[2]],
    innerMinEnu: [-128, -128, groundOffsetM],
    innerExtent: [256, 256, 640],
    atlasSplitNz0: 80,
    atlasTotalNz: 128,
    featherHorizM: 24,
    featherTopM: 32,
    modeBlend: 1.0,
    view0: undefined,
    view1: undefined,
    consumedConfigRevision: -1,
    consumedWeatherRevision: -1,
  };
}

/**
 * Pack the frozen 288-byte `SceneWindFrame` uniform layout (18 x vec4) into caller-owned typed views.
 * Zero heap allocation on the hot path; byte offsets match `src/render/gpu/shaderLibrary/sceneWindSample.wgsl` 1:1.
 */
export function packSceneWindFrameUniform(
  input: PackSceneWindFrameInput,
  f32: Float32Array,
  u32: Uint32Array,
  highScratch: number[],
  lowScratch: number[]
): void {
  const { anchorEcef, basis, config } = input;
  encodePositionHighLow(anchorEcef[0], anchorEcef[1], anchorEcef[2], highScratch, lowScratch);

  // 0x00: anchorHigh (xyz) + groundOffsetM (w)
  f32[0] = highScratch[0]!;
  f32[1] = highScratch[1]!;
  f32[2] = highScratch[2]!;
  f32[3] = config.groundOffsetM;

  // 0x10: anchorLow (xyz) + sea-level reference air density (w)
  f32[4] = lowScratch[0]!;
  f32[5] = lowScratch[1]!;
  f32[6] = lowScratch[2]!;
  f32[7] = config.airDensityKgM3;

  // 0x20: east (xyz) + gust amplitude (w)
  const gustActive = (input.flags & SCENE_WIND_FLAG_ANALYTICAL_GUST) !== 0;
  f32[8] = basis.east[0];
  f32[9] = basis.east[1];
  f32[10] = basis.east[2];
  f32[11] = gustActive ? config.customWind.gustAmplitudeMps : 0.0;

  // 0x30: north (xyz) + gust inverse wavelength (w)
  f32[12] = basis.north[0];
  f32[13] = basis.north[1];
  f32[14] = basis.north[2];
  f32[15] =
    gustActive && config.customWind.gustWavelengthM > 1e-3 ? 1.0 / config.customWind.gustWavelengthM : 0.0;

  // 0x40: up (xyz) + ABL power-law alpha (w)
  f32[16] = basis.up[0];
  f32[17] = basis.up[1];
  f32[18] = basis.up[2];
  f32[19] = config.customWind.ablPowerAlpha;

  // 0x50: outer (L1 / urban-2d) grid min corner in Hub ENU (xyz) + reference cell size h (w)
  const outerExt = input.outerExtentM ?? config.domainExtentM;
  const lx = Math.max(1e-3, outerExt[0]);
  const ly = Math.max(1e-3, outerExt[1]);
  const lz = Math.max(1e-3, outerExt[2]);
  const outerMin = input.outerMinEnuM;
  f32[20] = outerMin === undefined ? -0.5 * lx : outerMin[0];
  f32[21] = outerMin === undefined ? -0.5 * ly : outerMin[1];
  f32[22] = outerMin === undefined ? config.groundOffsetM : outerMin[2];
  f32[23] = input.cellSizeM;

  // 0x60: outer inverse physical extent (1/Lx, 1/Ly, 1/Lz) + local air density (w)
  f32[24] = 1.0 / lx;
  f32[25] = 1.0 / ly;
  f32[26] = 1.0 / lz;
  f32[27] = input.localAirDensityKgM3;

  // 0x70: sampleTime (t0, t1, displayTime, alpha)
  const dt = input.t1Seconds - input.t0Seconds;
  const alpha =
    dt > 1e-6 ? Math.min(1.0, Math.max(0.0, (input.displayTimeSeconds - input.t0Seconds) / dt)) : 1.0;
  f32[28] = input.t0Seconds;
  f32[29] = input.t1Seconds;
  f32[30] = input.displayTimeSeconds;
  f32[31] = alpha;

  // 0x80: windMeta (vec4u: flags, sourceMask, activeGeneration, topologyGeneration)
  u32[32] = input.flags >>> 0;
  u32[33] = input.sourceMask >>> 0;
  u32[34] = input.activeGeneration >>> 0;
  u32[35] = input.topologyGeneration >>> 0;

  // 0x90: sourceOriginDelta = Float64(consumerOriginEcef - anchorEcef) + referenceHeightM (w)
  const ct = input.consumerTransform;
  const origin = ct?.originEcef ?? anchorEcef;
  const axisX = ct?.axisX ?? DEFAULT_AXIS_X;
  const axisY = ct?.axisY ?? DEFAULT_AXIS_Y;
  const axisZ = ct?.axisZ ?? DEFAULT_AXIS_Z;
  f32[36] = origin[0] - anchorEcef[0];
  f32[37] = origin[1] - anchorEcef[1];
  f32[38] = origin[2] - anchorEcef[2];
  f32[39] = config.customWind.referenceHeightM;

  // 0xA0..0xC0: consumer local axes in ECEF + feather widths + atlas total Z depth
  f32[40] = axisX[0];
  f32[41] = axisX[1];
  f32[42] = axisX[2];
  f32[43] = input.featherHorizM ?? 24.0;

  f32[44] = axisY[0];
  f32[45] = axisY[1];
  f32[46] = axisY[2];
  f32[47] = input.featherTopM ?? 32.0;

  f32[48] = axisZ[0];
  f32[49] = axisZ[1];
  f32[50] = axisZ[2];
  f32[51] = input.atlasTotalNz ?? 128.0;

  // 0xD0: parentWind0 (xyz) + speed0 (w)
  const p0 = input.parentWind0Ecef;
  f32[52] = p0[0];
  f32[53] = p0[1];
  f32[54] = p0[2];
  f32[55] = Math.hypot(p0[0], p0[1], p0[2]);

  // 0xE0: parentWind1 (xyz) + speed1 (w)
  const p1 = input.parentWind1Ecef;
  f32[56] = p1[0];
  f32[57] = p1[1];
  f32[58] = p1[2];
  f32[59] = Math.hypot(p1[0], p1[1], p1[2]);

  // 0xF0: profile (groundAltM, refHeightM, ablAlpha, boundaryLayerTopM)
  f32[60] = config.groundOffsetM;
  f32[61] = config.customWind.referenceHeightM;
  f32[62] = config.customWind.ablPowerAlpha;
  f32[63] = Math.max(1200.0, outerExt[2]);

  // 0x100: innerMinBlend (L0 inner min corner ENU + modeBlend [0..1])
  const innerMin = input.innerMinEnuM;
  f32[64] = innerMin === undefined ? -128.0 : innerMin[0];
  f32[65] = innerMin === undefined ? -128.0 : innerMin[1];
  f32[66] = innerMin === undefined ? config.groundOffsetM : innerMin[2];
  f32[67] = input.modeBlend ?? 1.0;

  // 0x110: innerInvExtentNz (L0 inner inverse extents + Atlas L0 split count Nz0)
  const innerExt = input.innerExtentM;
  const ilx = Math.max(1e-3, innerExt === undefined ? 256.0 : innerExt[0]);
  const ily = Math.max(1e-3, innerExt === undefined ? 256.0 : innerExt[1]);
  const ilz = Math.max(1e-3, innerExt === undefined ? 640.0 : innerExt[2]);
  f32[68] = 1.0 / ilx;
  f32[69] = 1.0 / ily;
  f32[70] = 1.0 / ilz;
  f32[71] = input.atlasSplitNz0 ?? 80.0;
}

/**
 * Engine-level Scene Worker Wind Hub managing authoritative wind state, GPU bindings,
 * analytical B-tier evaluation, dual-mode 2D/3D CFD solvers, MZWX ingestion, and `FrameTransaction` publication.
 */
export class SceneWindHub {
  private readonly _backend: SceneWindGpuBackend | undefined;
  private _config: NormalizedWindFieldConfiguration;
  private _basis: WindTangentBasis;
  private _configRevision = 0;
  private _weatherRevision = 0;
  private _publishedConfigRevision = -1;
  private _publishedWeatherRevision = -1;
  private _topologyGeneration = 1;
  private _hasExplicitAnchor = false;
  private _destroyed = false;

  private _globalMzwx: MzwxWindLayerInput | undefined;
  private _regionMzwx: MzwxWindLayerInput | undefined;
  private _cloudBridgeState: WindCloudBridgeSyncState = DEFAULT_CLOUD_BRIDGE_STATE;
  private _externalVolume: SceneWindVolumeEndpoints | undefined;
  private _externalTopologySeen = -1;

  // Optional pluggable CFD solvers (urban-2d and disaster-clipmap-3d).
  private readonly _autoManageSolvers: boolean;
  private _urban2DSolver: SceneWindSolver | undefined;
  private _clipmap3DSolver: SceneWindSolver | undefined;
  private _activeSolver: SceneWindSolver | undefined;

  // Lazy-created shared GPU resources (zero allocation in constructor).
  private _dummyVolumeTexture: GPUTexture | undefined;
  private _dummyVolumeView: GPUTextureView | undefined;
  private _macroWindViewOverride: GPUTextureView | undefined;
  private _sampler: GPUSampler | undefined;
  private readonly _layouts = new Map<SceneWindBindStage, GPUBindGroupLayout>();
  private readonly _consumers = new Map<string, ConsumerBindingRecord>();

  // Transactional published vs reused in-flight frame state (zero per-frame heap allocation).
  private readonly _published: MutableWindState;
  private readonly _pending: MutableWindState;
  private _lastFrameComputeDispatches = 0;
  private _bindGroupCreates = 0;

  // Reusable zero-allocation packing workspace.
  private readonly _uniformRaw = new ArrayBuffer(SCENE_WIND_UNIFORM_BYTES);
  private readonly _uniformF32 = new Float32Array(this._uniformRaw);
  private readonly _uniformU32 = new Uint32Array(this._uniformRaw);
  private readonly _highScratch = [0, 0, 0];
  private readonly _lowScratch = [0, 0, 0];
  private readonly _refOriginScratch: [number, number, number] = [0, 0, 0];
  private readonly _packInputScratch: {
    anchorEcef: Vec3Tuple;
    basis: WindTangentBasis;
    config: NormalizedWindFieldConfiguration;
    cellSizeM: number;
    outerMinEnuM: Vec3Tuple;
    outerExtentM: Vec3Tuple;
    innerMinEnuM: Vec3Tuple;
    innerExtentM: Vec3Tuple;
    atlasSplitNz0: number;
    atlasTotalNz: number;
    featherHorizM: number;
    featherTopM: number;
    modeBlend: number;
    localAirDensityKgM3: number;
    t0Seconds: number;
    t1Seconds: number;
    displayTimeSeconds: number;
    flags: number;
    sourceMask: number;
    activeGeneration: number;
    topologyGeneration: number;
    parentWind0Ecef: Vec3Tuple;
    parentWind1Ecef: Vec3Tuple;
    consumerTransform: SceneWindConsumerTransform | undefined;
  };

  constructor(
    backend?: SceneWindGpuBackend,
    initialConfig?: WindFieldConfiguration,
    options?: SceneWindHubOptions
  ) {
    this._backend = backend;
    this._autoManageSolvers = options?.autoManageSolvers ?? false;
    this._config = normalizeWindFieldConfiguration(initialConfig);
    this._basis = buildInitialTangentBasis(this._config.anchorEcef);
    this._published = createMutableWindState(
      this._topologyGeneration,
      this._config.domainExtentM,
      this._config.groundOffsetM
    );
    this._pending = createMutableWindState(
      this._topologyGeneration,
      this._config.domainExtentM,
      this._config.groundOffsetM
    );
    this._packInputScratch = {
      anchorEcef: this._config.anchorEcef,
      basis: this._basis,
      config: this._config,
      cellSizeM: 8.0,
      outerMinEnuM: this._published.outerMinEnu,
      outerExtentM: this._published.outerExtent,
      innerMinEnuM: this._published.innerMinEnu,
      innerExtentM: this._published.innerExtent,
      atlasSplitNz0: 80,
      atlasTotalNz: 128,
      featherHorizM: 24,
      featherTopM: 32,
      modeBlend: 1,
      localAirDensityKgM3: DEFAULT_AIR_DENSITY_KG_M3,
      t0Seconds: 0,
      t1Seconds: 0,
      displayTimeSeconds: 0,
      flags: 0,
      sourceMask: 0,
      activeGeneration: 0,
      topologyGeneration: this._topologyGeneration,
      parentWind0Ecef: this._published.parentWind0Ecef,
      parentWind1Ecef: this._published.parentWind1Ecef,
      consumerTransform: undefined,
    };
  }

  /** Whether this hub has been permanently destroyed. */
  get destroyed(): boolean {
    return this._destroyed;
  }

  /** Current normalized immutable configuration. */
  get configuration(): NormalizedWindFieldConfiguration {
    return this._config;
  }

  /** Current Rodrigues parallel-transported orthonormal ENU basis at `configuration.anchorEcef`. */
  get basis(): WindTangentBasis {
    return this._basis;
  }

  /** Compute dispatches executed during the most recent `beginFrame()` call (guaranteed 0 when Off or sleeping). */
  get lastFrameComputeDispatches(): number {
    return this._lastFrameComputeDispatches;
  }

  /**
   * Read-only macro wind texture view strictly isolated for sibling Volumetric Clouds v2 Phase 3 (1 sampled texture slot).
   * NEVER exposes local 2D/3D CFD Atlases (returns dedicated macro view or persistent `1x1x1` zero dummy 3D view).
   */
  get macroWindView(): GPUTextureView | undefined {
    if (this._destroyed || this._backend === undefined) {
      return undefined;
    }
    this._ensureBaseGpuResources();
    return this._macroWindViewOverride ?? this._dummyVolumeView;
  }

  /** Attach or clear a dedicated planetary/macro 3D wind texture view (isolated from local CFD Atlases). */
  setMacroWindView(view: GPUTextureView | undefined): void {
    this._macroWindViewOverride = view;
  }

  /** Register or replace pluggable 2D / 3D CFD solvers owned or coordinated by this hub. */
  attachSolvers(solvers: {
    readonly urban2D?: SceneWindSolver | undefined;
    readonly clipmap3D?: SceneWindSolver | undefined;
  }): void {
    if (this._destroyed) {
      return;
    }
    if ('urban2D' in solvers) {
      this._urban2DSolver = solvers.urban2D;
    }
    if ('clipmap3D' in solvers) {
      this._clipmap3DSolver = solvers.clipmap3D;
    }
    this._configRevision += 1;
  }

  /**
   * Replace wind configuration at the Scene Worker boundary.
   * Anchor motion automatically uses Rodrigues minimal-rotation parallel transport (pole-safe).
   */
  configure(value: unknown): WindFieldSnapshot {
    if (this._destroyed) {
      throw new Error('SceneWindHub is destroyed.');
    }
    const next = normalizeWindFieldConfiguration(value, this._config);
    const anchorChanged =
      next.anchorEcef[0] !== this._config.anchorEcef[0] ||
      next.anchorEcef[1] !== this._config.anchorEcef[1] ||
      next.anchorEcef[2] !== this._config.anchorEcef[2];
    const extentChanged =
      next.domainExtentM[0] !== this._config.domainExtentM[0] ||
      next.domainExtentM[1] !== this._config.domainExtentM[1] ||
      next.domainExtentM[2] !== this._config.domainExtentM[2];

    if (anchorChanged) {
      const distM = Math.hypot(
        next.anchorEcef[0] - this._config.anchorEcef[0],
        next.anchorEcef[1] - this._config.anchorEcef[1],
        next.anchorEcef[2] - this._config.anchorEcef[2]
      );
      // Use Rodrigues parallel transport for continuous tracking / polar transit;
      // re-align geographic ENU cleanly on first explicit anchor or long-range (>500km) continent teleport.
      if (!this._hasExplicitAnchor || distM > 500_000) {
        this._basis = buildInitialTangentBasis(next.anchorEcef);
      } else {
        this._basis = computeParallelTransportBasis(this._basis, next.anchorEcef);
      }
    }
    if (
      typeof value === 'object' &&
      value !== null &&
      'anchorEcef' in value &&
      (value as WindFieldConfiguration).anchorEcef !== undefined
    ) {
      this._hasExplicitAnchor = true;
    }
    if (anchorChanged || extentChanged || next.qualityTier !== this._config.qualityTier) {
      this._topologyGeneration += 1;
    }
    this._config = next;
    this._configRevision += 1;
    this._reconcileManagedSolvers();
    return this.getSnapshot();
  }

  /** Await asynchronous pipeline/buffer preparation of whichever CFD solver matches the active quality tier. */
  async prepareActiveSolver(): Promise<void> {
    if (this._destroyed || !this._config.enabled) {
      return;
    }
    const tier = this._config.qualityTier;
    if (tier === 'urban-2d') {
      await this._urban2DSolver?.prepare?.();
    } else if (tier === 'disaster-clipmap-3d' || tier === 'cfd-a0-64' || tier === 'cfd-a1-96') {
      await this._clipmap3DSolver?.prepare?.();
    }
  }

  /** Lazily instantiate active tier solver and immediately reclaim ~45 MiB 3D VRAM when leaving disaster mode. */
  private _reconcileManagedSolvers(): void {
    if (!this._autoManageSolvers || this._backend === undefined || this._destroyed) {
      return;
    }
    const tier = this._config.enabled ? this._config.qualityTier : 'off';
    const wants2D = tier === 'urban-2d';
    const wants3D = tier === 'disaster-clipmap-3d' || tier === 'cfd-a0-64' || tier === 'cfd-a1-96';

    if (!wants3D && this._clipmap3DSolver !== undefined) {
      if (this._activeSolver === this._clipmap3DSolver) {
        this._activeSolver = undefined;
      }
      this._clipmap3DSolver.destroy();
      this._clipmap3DSolver = undefined;
    }
    if (!wants2D && !wants3D && this._urban2DSolver !== undefined) {
      if (this._activeSolver === this._urban2DSolver) {
        this._activeSolver = undefined;
      }
      this._urban2DSolver.destroy();
      this._urban2DSolver = undefined;
    }

    if (wants2D && this._urban2DSolver === undefined) {
      const solver = new UrbanWind2DSolver(this._backend);
      this._urban2DSolver = solver;
      void solver.prepare();
    }
    if (wants3D && this._clipmap3DSolver === undefined) {
      const solver = new ClipmapWind3DSolver(this._backend);
      this._clipmap3DSolver = solver;
      void solver.prepare();
    }
  }

  /**
   * Ingest one Resource-Worker decoded `MZWX v1` weather endpoint into the authoritative wind channel.
   * Regional endpoints (`regionId` or `boundsDeg` present) nest cleanly atop the global base layer.
   * @returns New monotonic weather data revision.
   */
  ingestWeatherEndpoint(endpoint: WeatherExchangeEndpoint): number {
    if (this._destroyed) {
      throw new Error('SceneWindHub is destroyed.');
    }
    if (endpoint.kind !== 'decoded' || endpoint.layer1 === undefined) {
      return this._weatherRevision;
    }
    const layerInput: MzwxWindLayerInput = Object.freeze({
      layer1: endpoint.layer1,
      windAbsMaxMps: endpoint.windAbsMaxMps,
      quantizationStepMps: endpoint.quantizationStepMps,
      effectiveCalmThresholdMps: endpoint.effectiveCalmThresholdMps,
      boundsDeg: endpoint.boundsDeg,
      featherDeg: endpoint.featherDeg,
      datasetId: endpoint.datasetId,
      regionId: endpoint.regionId,
    });
    if (endpoint.regionId !== undefined || endpoint.boundsDeg !== undefined) {
      this._regionMzwx = layerInput;
    } else {
      this._globalMzwx = layerInput;
    }
    this._weatherRevision += 1;
    return this._weatherRevision;
  }

  /** Clear mounted MZWX weather wind layers. */
  clearWeatherEndpoints(scope: 'all' | 'global' | 'region' = 'all'): void {
    let changed = false;
    if ((scope === 'all' || scope === 'global') && this._globalMzwx !== undefined) {
      this._globalMzwx = undefined;
      changed = true;
    }
    if ((scope === 'all' || scope === 'region') && this._regionMzwx !== undefined) {
      this._regionMzwx = undefined;
      changed = true;
    }
    if (changed) {
      this._weatherRevision += 1;
    }
  }

  /**
   * Attach or clear an external homogeneous volume endpoint pair (V0/V1) published into `@group(1)`.
   * Routine 3-slot time-step swaps with the same `topologyGeneration` do NOT increment hub `topologyGeneration`.
   */
  setExternalVolumeEndpoints(endpoints: SceneWindVolumeEndpoints | undefined): void {
    if (this._destroyed) {
      return;
    }
    const prev = this._externalVolume;
    this._externalVolume = endpoints;
    const topoChanged =
      (prev === undefined) !== (endpoints === undefined) ||
      (endpoints !== undefined && endpoints.topologyGeneration !== this._externalTopologySeen);
    if (topoChanged) {
      this._externalTopologySeen = endpoints?.topologyGeneration ?? -1;
      this._topologyGeneration += 1;
      this._configRevision += 1;
    }
  }

  /** Update honest synchronization diagnostics reported by `UnifiedCloudWeatherBridge`. */
  setCloudBridgeState(state: WindCloudBridgeSyncState): void {
    this._cloudBridgeState = Object.freeze({ ...state });
  }

  /** Get or lazily create the explicit stage-separated `@group(1)` BindGroupLayout. */
  getBindGroupLayout(stage: SceneWindBindStage): GPUBindGroupLayout {
    if (this._destroyed || this._backend === undefined) {
      throw new Error('SceneWindHub GPU backend is unavailable.');
    }
    const existing = this._layouts.get(stage);
    if (existing !== undefined) {
      return existing;
    }
    const visibility = stageToVisibility(stage);
    const layout = this._backend.device.createBindGroupLayout({
      label: `SceneWindHub.group1.${stage}`,
      entries: [
        {
          binding: 0,
          visibility,
          buffer: { type: 'uniform', minBindingSize: SCENE_WIND_UNIFORM_BYTES },
        },
        {
          binding: 1,
          visibility,
          sampler: { type: 'filtering' },
        },
        {
          binding: 2,
          visibility,
          texture: { sampleType: 'float', viewDimension: '3d' },
        },
        {
          binding: 3,
          visibility,
          texture: { sampleType: 'float', viewDimension: '3d' },
        },
      ],
    });
    this._layouts.set(stage, layout);
    return layout;
  }

  /**
   * Acquire or reuse a persistent per-consumer `@group(1)` binding handle (288 B UBO + cached GPUBindGroup).
   * Caches `(view0, view1)` pairs across 3-slot rotations -> 0 BindGroup creations and 0 heap allocations in steady state.
   */
  acquireConsumerBinding(consumerId: string, stage: SceneWindBindStage): SceneWindConsumerBinding {
    if (this._destroyed || this._backend === undefined) {
      throw new Error('SceneWindHub GPU backend is unavailable.');
    }
    this._ensureBaseGpuResources();
    const activeView0 = this._getActiveView0();
    const activeView1 = this._getActiveView1();

    let record = this._consumers.get(consumerId);
    if (record === undefined) {
      const layout = this.getBindGroupLayout(stage);
      const uniformBuffer = this._backend.createBufferResource({
        label: `SceneWindHub.ubo.${consumerId}`,
        size: SCENE_WIND_UNIFORM_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      const bindGroup = this._createConsumerBindGroup(
        consumerId,
        layout,
        uniformBuffer,
        activeView0,
        activeView1
      );
      record = {
        consumerId,
        stage,
        uniformBuffer,
        layout,
        pairCache: [{ view0: activeView0, view1: activeView1, bindGroup }],
        handle: {
          consumerId,
          stage,
          uniformBuffer,
          bindGroup,
          bindGroupLayout: layout,
          topologyGeneration: this._topologyGeneration,
        },
      };
      this._consumers.set(consumerId, record);
      return record.handle;
    }

    if (record.stage !== stage) {
      throw new TypeError(
        `SceneWindHub consumer "${consumerId}" already bound for stage "${record.stage}", cannot rebind as "${stage}".`
      );
    }

    // Look up cached BindGroup for this (view0, view1) pair (hits 100% across 3-slot rotations AB/BC/CA/AA/BB/CC).
    let bindGroup: GPUBindGroup | undefined;
    for (let i = 0; i < record.pairCache.length; i++) {
      const entry = record.pairCache[i]!;
      if (entry.view0 === activeView0 && entry.view1 === activeView1) {
        bindGroup = entry.bindGroup;
        break;
      }
    }
    if (bindGroup === undefined) {
      bindGroup = this._createConsumerBindGroup(
        consumerId,
        record.layout,
        record.uniformBuffer,
        activeView0,
        activeView1
      );
      if (record.pairCache.length >= MAX_PAIR_CACHE_SIZE) {
        record.pairCache.shift();
      }
      record.pairCache.push({ view0: activeView0, view1: activeView1, bindGroup });
    }

    record.handle.bindGroup = bindGroup;
    record.handle.topologyGeneration = this._topologyGeneration;
    return record.handle;
  }

  /** Release a consumer's dedicated uniform buffer and cached BindGroups when that consumer is destroyed. */
  releaseConsumerBinding(consumerId: string): void {
    const record = this._consumers.get(consumerId);
    if (record === undefined) {
      return;
    }
    this._consumers.delete(consumerId);
    this._backend?.releaseBufferResource(record.uniformBuffer);
  }

  /**
   * Upload the latest published (or in-flight frame) 288-byte `SceneWindFrame` uniform for one consumer.
   * Uses Float64 `sourceOriginDelta = consumerOrigin - anchorEcef` and zero per-frame allocations.
   */
  writeConsumerUniform(
    consumerId: string,
    stage: SceneWindBindStage,
    transform?: SceneWindConsumerTransform
  ): SceneWindConsumerBinding {
    const binding = this.acquireConsumerBinding(consumerId, stage);
    const state = this._pending.active ? this._pending : this._published;
    const localAirDensity = computeAirDensityKgM3(
      Math.max(0, this._basis.heightEllipsoidM + this._config.groundOffsetM),
      this._config.airDensityKgM3
    );

    const p = this._packInputScratch;
    p.anchorEcef = this._config.anchorEcef;
    p.basis = this._basis;
    p.config = this._config;
    p.cellSizeM = state.volumeCellSizeM;
    p.outerMinEnuM = state.outerMinEnu;
    p.outerExtentM = state.outerExtent;
    p.innerMinEnuM = state.innerMinEnu;
    p.innerExtentM = state.innerExtent;
    p.atlasSplitNz0 = state.atlasSplitNz0;
    p.atlasTotalNz = state.atlasTotalNz;
    p.featherHorizM = state.featherHorizM;
    p.featherTopM = state.featherTopM;
    p.modeBlend = state.modeBlend;
    p.localAirDensityKgM3 = localAirDensity;
    p.t0Seconds = state.t0Seconds;
    p.t1Seconds = state.t1Seconds;
    p.displayTimeSeconds = state.displayTimeSeconds;
    p.flags = state.flags;
    p.sourceMask = state.sourceMask;
    p.activeGeneration = state.activeGeneration;
    p.topologyGeneration = state.topologyGeneration;
    p.parentWind0Ecef = state.parentWind0Ecef;
    p.parentWind1Ecef = state.parentWind1Ecef;
    p.consumerTransform = transform;

    packSceneWindFrameUniform(p, this._uniformF32, this._uniformU32, this._highScratch, this._lowScratch);
    this._backend!.device.queue.writeBuffer(binding.uniformBuffer, 0, this._uniformRaw);
    return binding;
  }

  /**
   * Begin one transactional frame update inside the Scene Worker's active `FrameTransaction`.
   * Reuses `_pending` in place (zero per-frame heap allocation) and NEVER mutates `_published` until `settle(true)`.
   */
  beginFrame(requestedTimeSeconds: number, encoder?: GPUCommandEncoder): void {
    if (this._destroyed) {
      return;
    }
    this._lastFrameComputeDispatches = 0;
    this._activeSolver = undefined;
    const reqTime = Number.isFinite(requestedTimeSeconds) ? requestedTimeSeconds : 0;
    const pending = this._pending;
    pending.active = true;

    if (!this._config.enabled || this._config.qualityTier === 'off') {
      const changed =
        this._published.flags !== 0 ||
        this._published.sourceMask !== 0 ||
        this._published.mode !== 'off' ||
        this._publishedConfigRevision !== this._configRevision;
      pending.activeGeneration = changed
        ? this._published.activeGeneration + 1
        : this._published.activeGeneration;
      pending.topologyGeneration = this._topologyGeneration;
      pending.mode = 'off';
      pending.solverSleeping = true;
      pending.requestedTimeSeconds = reqTime;
      pending.simulationTimeSeconds = reqTime;
      pending.availableTimeSeconds = reqTime;
      pending.displayTimeSeconds = reqTime;
      pending.t0Seconds = reqTime;
      pending.t1Seconds = reqTime;
      pending.parentWind0Ecef[0] = 0;
      pending.parentWind0Ecef[1] = 0;
      pending.parentWind0Ecef[2] = 0;
      pending.parentWind1Ecef[0] = 0;
      pending.parentWind1Ecef[1] = 0;
      pending.parentWind1Ecef[2] = 0;
      pending.flags = 0;
      pending.sourceMask = 0;
      pending.degradedReason = undefined;
      pending.provenance = DEFAULT_OFF_PROVENANCE;
      pending.volumeActive = false;
      pending.volumeCellSizeM = 8.0;
      pending.view0 = this._dummyVolumeView;
      pending.view1 = this._dummyVolumeView;
      pending.consumedConfigRevision = this._configRevision;
      pending.consumedWeatherRevision = this._weatherRevision;
      return;
    }

    // Evaluate authoritative parent reference wind at anchor reference height.
    const refHeight = this._config.groundOffsetM + this._config.customWind.referenceHeightM;
    this._refOriginScratch[0] = this._config.anchorEcef[0] + this._basis.up[0] * refHeight;
    this._refOriginScratch[1] = this._config.anchorEcef[1] + this._basis.up[1] * refHeight;
    this._refOriginScratch[2] = this._config.anchorEcef[2] + this._basis.up[2] * refHeight;

    const sample = evaluateAnalyticalWindAtEcef(
      this._refOriginScratch,
      this._basis,
      this._config,
      this._globalMzwx,
      this._regionMzwx
    );

    let flags = 0;
    let sourceMask = 0;
    let degradedReason: string | undefined;

    if (this._globalMzwx !== undefined || this._regionMzwx !== undefined) {
      sourceMask |= SCENE_WIND_SOURCE_BIT_REAL_NWP;
    } else if (this._config.customWind.enabled) {
      sourceMask |= SCENE_WIND_SOURCE_BIT_PROCEDURAL;
    }
    if (this._config.cyclones.some((c) => c.enabled)) {
      sourceMask |= SCENE_WIND_SOURCE_BIT_CYCLONE;
    }
    if (this._config.localVortex.enabled) {
      flags |= SCENE_WIND_FLAG_LOCAL_VORTEX;
      sourceMask |= SCENE_WIND_SOURCE_BIT_VORTEX;
    }
    if (this._config.customWind.gustAmplitudeMps > 1e-4) {
      flags |= SCENE_WIND_FLAG_ANALYTICAL_GUST;
    }

    const tier = this._config.qualityTier;
    const wantsUrban2D = tier === 'urban-2d';
    const wantsClipmap3D = tier === 'disaster-clipmap-3d' || tier === 'cfd-a0-64' || tier === 'cfd-a1-96';

    let activePublication: SceneWindVolumeEndpoints | undefined;
    let solverSleeping = true;
    if (wantsUrban2D && this._urban2DSolver !== undefined) {
      this._activeSolver = this._urban2DSolver;
      this._urban2DSolver.beginFrame(encoder, reqTime, this._config, this._basis, sample.velocityEcefMps);
      this._lastFrameComputeDispatches = this._urban2DSolver.lastFrameDispatches;
      solverSleeping = this._urban2DSolver.sleeping;
      activePublication = this._urban2DSolver.publication;
    } else if (wantsClipmap3D && this._clipmap3DSolver !== undefined) {
      this._activeSolver = this._clipmap3DSolver;
      this._clipmap3DSolver.beginFrame(encoder, reqTime, this._config, this._basis, sample.velocityEcefMps);
      this._lastFrameComputeDispatches = this._clipmap3DSolver.lastFrameDispatches;
      solverSleeping = this._clipmap3DSolver.sleeping;
      activePublication = this._clipmap3DSolver.publication;
    } else if ((wantsUrban2D || wantsClipmap3D) && this._externalVolume !== undefined) {
      activePublication = this._externalVolume;
      solverSleeping = this._externalVolume.sleeping ?? false;
    }

    let mode: WindPublicationMode = 'analytical';
    let volumeActive = false;
    let volumeCellSizeM = 8.0;
    let view0 = this._dummyVolumeView;
    let view1 = this._dummyVolumeView;
    let t0Seconds = this._published.t1Seconds;
    let t1Seconds = reqTime;
    let simulationTimeSeconds = reqTime;
    let displayTimeSeconds = reqTime;

    pending.outerMinEnu[0] = -0.5 * this._config.domainExtentM[0];
    pending.outerMinEnu[1] = -0.5 * this._config.domainExtentM[1];
    pending.outerMinEnu[2] = this._config.groundOffsetM;
    pending.outerExtent[0] = this._config.domainExtentM[0];
    pending.outerExtent[1] = this._config.domainExtentM[1];
    pending.outerExtent[2] = this._config.domainExtentM[2];
    pending.innerMinEnu[0] = -128;
    pending.innerMinEnu[1] = -128;
    pending.innerMinEnu[2] = this._config.groundOffsetM;
    pending.innerExtent[0] = 256;
    pending.innerExtent[1] = 256;
    pending.innerExtent[2] = 640;
    pending.atlasSplitNz0 = 80;
    pending.atlasTotalNz = 128;
    pending.featherHorizM = 24;
    pending.featherTopM = 32;
    pending.modeBlend = 1.0;

    if (activePublication !== undefined) {
      volumeActive = true;
      flags |= SCENE_WIND_FLAG_ACTIVE_VOLUME;
      if (activePublication.mode === 'urban-2d') {
        mode = 'urban-2d';
        flags |= SCENE_WIND_FLAG_MODE_URBAN_2D;
      } else if (activePublication.mode === 'disaster-clipmap-3d') {
        mode = 'disaster-clipmap-3d';
        flags |= SCENE_WIND_FLAG_MODE_CLIPMAP_3D;
      } else {
        mode = 'disaster-clipmap-3d';
      }
      sourceMask |=
        activePublication.sourceKind === 'real-cfd'
          ? SCENE_WIND_SOURCE_BIT_REAL_CFD
          : SCENE_WIND_SOURCE_BIT_GPU_CFD;
      volumeCellSizeM = activePublication.cellSizeM;
      view0 = activePublication.view0;
      view1 = activePublication.view1;
      t0Seconds = activePublication.t0Seconds;
      t1Seconds = activePublication.t1Seconds;
      simulationTimeSeconds = t1Seconds;

      // Independent 1-publish-interval display lag so temporal alpha sweeps [0, 1] smoothly between t0 and t1.
      const interval = t1Seconds - t0Seconds;
      if (interval > 1e-6) {
        const lagged = reqTime - interval;
        displayTimeSeconds = Math.min(t1Seconds, Math.max(t0Seconds, lagged));
      } else {
        displayTimeSeconds = t1Seconds;
      }

      pending.outerMinEnu[0] = activePublication.outerMinEnuM[0];
      pending.outerMinEnu[1] = activePublication.outerMinEnuM[1];
      pending.outerMinEnu[2] = activePublication.outerMinEnuM[2];
      pending.outerExtent[0] = activePublication.outerExtentM[0];
      pending.outerExtent[1] = activePublication.outerExtentM[1];
      pending.outerExtent[2] = activePublication.outerExtentM[2];
      if (activePublication.innerMinEnuM !== undefined) {
        pending.innerMinEnu[0] = activePublication.innerMinEnuM[0];
        pending.innerMinEnu[1] = activePublication.innerMinEnuM[1];
        pending.innerMinEnu[2] = activePublication.innerMinEnuM[2];
      }
      if (activePublication.innerExtentM !== undefined) {
        pending.innerExtent[0] = activePublication.innerExtentM[0];
        pending.innerExtent[1] = activePublication.innerExtentM[1];
        pending.innerExtent[2] = activePublication.innerExtentM[2];
      }
      pending.atlasSplitNz0 = activePublication.atlasSplitNz0 ?? (mode === 'urban-2d' ? 1 : 80);
      pending.atlasTotalNz = activePublication.atlasTotalNz ?? (mode === 'urban-2d' ? 1 : 128);
      pending.featherHorizM = activePublication.featherHorizM ?? 24;
      pending.featherTopM = activePublication.featherTopM ?? 32;
      pending.modeBlend = activePublication.modeBlend ?? 1.0;
    } else if (wantsUrban2D || wantsClipmap3D) {
      // Honest degradation tag when CFD tier is requested before a solver or external volume is attached.
      flags |= SCENE_WIND_FLAG_DEGRADED;
      degradedReason = 'cfd-volume-unattached-fallback-analytical';
    }

    const endpointsChanged = this._published.view0 !== view0 || this._published.view1 !== view1;
    const contentChanged =
      this._publishedConfigRevision !== this._configRevision ||
      this._publishedWeatherRevision !== this._weatherRevision ||
      this._published.flags !== flags ||
      this._published.sourceMask !== sourceMask ||
      this._published.mode !== mode ||
      endpointsChanged ||
      this._published.activeGeneration === 0;

    pending.activeGeneration = contentChanged
      ? this._published.activeGeneration + 1
      : this._published.activeGeneration;
    pending.topologyGeneration = this._topologyGeneration;
    pending.mode = mode;
    pending.solverSleeping = solverSleeping;
    pending.requestedTimeSeconds = reqTime;
    pending.simulationTimeSeconds = simulationTimeSeconds;
    pending.availableTimeSeconds = t1Seconds;
    pending.displayTimeSeconds = displayTimeSeconds;
    pending.t0Seconds = t0Seconds <= t1Seconds ? t0Seconds : t1Seconds;
    pending.t1Seconds = t1Seconds;

    if (contentChanged) {
      pending.parentWind0Ecef[0] = sample.velocityEcefMps[0];
      pending.parentWind0Ecef[1] = sample.velocityEcefMps[1];
      pending.parentWind0Ecef[2] = sample.velocityEcefMps[2];
    } else {
      pending.parentWind0Ecef[0] = this._published.parentWind1Ecef[0];
      pending.parentWind0Ecef[1] = this._published.parentWind1Ecef[1];
      pending.parentWind0Ecef[2] = this._published.parentWind1Ecef[2];
    }
    pending.parentWind1Ecef[0] = sample.velocityEcefMps[0];
    pending.parentWind1Ecef[1] = sample.velocityEcefMps[1];
    pending.parentWind1Ecef[2] = sample.velocityEcefMps[2];

    pending.flags = flags;
    pending.sourceMask = sourceMask;
    pending.degradedReason = degradedReason;
    pending.provenance = sample.provenance;
    pending.volumeActive = volumeActive;
    pending.volumeCellSizeM = volumeCellSizeM;
    pending.view0 = view0;
    pending.view1 = view1;
    pending.consumedConfigRevision = this._configRevision;
    pending.consumedWeatherRevision = this._weatherRevision;
  }

  /**
   * Commit or roll back the pending frame publication after `queue.submit()` returns.
   * When `submitted === false`, no published generation, timestamp, solver progress, or endpoint changes.
   */
  settle(submitted: boolean): void {
    const solver = this._activeSolver;
    this._activeSolver = undefined;
    solver?.settle(submitted);

    const pending = this._pending;
    if (!pending.active) {
      return;
    }
    pending.active = false;
    if (!submitted || this._destroyed) {
      return;
    }

    const pub = this._published;
    pub.activeGeneration = pending.activeGeneration;
    pub.topologyGeneration = pending.topologyGeneration;
    pub.mode = pending.mode;
    pub.solverSleeping = pending.solverSleeping;
    pub.requestedTimeSeconds = pending.requestedTimeSeconds;
    pub.simulationTimeSeconds = pending.simulationTimeSeconds;
    pub.availableTimeSeconds = pending.availableTimeSeconds;
    pub.displayTimeSeconds = pending.displayTimeSeconds;
    pub.t0Seconds = pending.t0Seconds;
    pub.t1Seconds = pending.t1Seconds;
    pub.parentWind0Ecef[0] = pending.parentWind0Ecef[0];
    pub.parentWind0Ecef[1] = pending.parentWind0Ecef[1];
    pub.parentWind0Ecef[2] = pending.parentWind0Ecef[2];
    pub.parentWind1Ecef[0] = pending.parentWind1Ecef[0];
    pub.parentWind1Ecef[1] = pending.parentWind1Ecef[1];
    pub.parentWind1Ecef[2] = pending.parentWind1Ecef[2];
    pub.flags = pending.flags;
    pub.sourceMask = pending.sourceMask;
    pub.degradedReason = pending.degradedReason;
    pub.provenance = pending.provenance;
    pub.volumeActive = pending.volumeActive;
    pub.volumeCellSizeM = pending.volumeCellSizeM;
    pub.outerMinEnu[0] = pending.outerMinEnu[0];
    pub.outerMinEnu[1] = pending.outerMinEnu[1];
    pub.outerMinEnu[2] = pending.outerMinEnu[2];
    pub.outerExtent[0] = pending.outerExtent[0];
    pub.outerExtent[1] = pending.outerExtent[1];
    pub.outerExtent[2] = pending.outerExtent[2];
    pub.innerMinEnu[0] = pending.innerMinEnu[0];
    pub.innerMinEnu[1] = pending.innerMinEnu[1];
    pub.innerMinEnu[2] = pending.innerMinEnu[2];
    pub.innerExtent[0] = pending.innerExtent[0];
    pub.innerExtent[1] = pending.innerExtent[1];
    pub.innerExtent[2] = pending.innerExtent[2];
    pub.atlasSplitNz0 = pending.atlasSplitNz0;
    pub.atlasTotalNz = pending.atlasTotalNz;
    pub.featherHorizM = pending.featherHorizM;
    pub.featherTopM = pending.featherTopM;
    pub.modeBlend = pending.modeBlend;
    pub.view0 = pending.view0;
    pub.view1 = pending.view1;
    this._publishedConfigRevision = pending.consumedConfigRevision;
    this._publishedWeatherRevision = pending.consumedWeatherRevision;
  }

  /**
   * Authoritative CPU wind evaluation at any WGS84 ECEF position (m).
   * Shared by CPU physics (Rapier), UI probes, and unit tests.
   */
  queryWindAt(posEcef: Vec3Tuple): WindSampleCpuResult {
    if (!this._config.enabled || this._config.qualityTier === 'off') {
      const airDensity = this._config.airDensityKgM3 || DEFAULT_AIR_DENSITY_KG_M3;
      return {
        velocityEcefMps: [0, 0, 0],
        velocityEnuMps: [0, 0, 0],
        speedMps: 0,
        dynamicPressurePa: 0,
        vortexPressureDropPa: 0,
        airDensityKgM3: airDensity,
        fluidWeight: 1.0,
        provenance: DEFAULT_OFF_PROVENANCE,
      };
    }
    return evaluateAnalyticalWindAtEcef(
      posEcef,
      this._basis,
      this._config,
      this._globalMzwx,
      this._regionMzwx
    );
  }

  /** Return a detached immutable diagnostics snapshot (low-frequency inspection only). */
  getSnapshot(): WindFieldSnapshot {
    const p = this._published;
    const refSpeed = Math.hypot(p.parentWind1Ecef[0], p.parentWind1Ecef[1], p.parentWind1Ecef[2]);
    const simAge = Math.max(0, p.requestedTimeSeconds - p.simulationTimeSeconds);
    return Object.freeze({
      enabled: this._config.enabled,
      qualityTier: this._config.qualityTier,
      activeMode: p.mode,
      solverSleeping: p.solverSleeping,
      degradedReason: p.degradedReason,
      activeGeneration: p.activeGeneration,
      topologyGeneration: this._topologyGeneration,
      anchorEcef: this._config.anchorEcef,
      domainExtentM: this._config.domainExtentM,
      requestedTimeSeconds: p.requestedTimeSeconds,
      simulationTimeSeconds: p.simulationTimeSeconds,
      availableTimeSeconds: p.availableTimeSeconds,
      displayTimeSeconds: p.displayTimeSeconds,
      simulationAgeSeconds: simAge,
      referenceWindEcefMps: Object.freeze([
        p.parentWind1Ecef[0],
        p.parentWind1Ecef[1],
        p.parentWind1Ecef[2],
      ] as Vec3Tuple),
      referenceWindSpeedMps: refSpeed,
      provenance: p.provenance,
      cloudBridge: this._cloudBridgeState,
    });
  }

  /** Explicit read-only runtime snapshot for main-thread inspection (never called per frame). */
  inspectSnapshot(): SceneWindRuntimeSnapshot {
    const activeMode: WindPublicationMode = this._config.enabled ? this._published.mode : 'off';
    const tier = this._config.qualityTier;
    const solver =
      tier === 'urban-2d'
        ? (this._urban2DSolver ?? this._activeSolver)
        : tier === 'disaster-clipmap-3d' || tier === 'cfd-a0-64' || tier === 'cfd-a1-96'
          ? (this._clipmap3DSolver ?? this._activeSolver)
          : undefined;
    const inner = solver?.innerOriginEnu ?? this._published.innerMinEnu;
    const expectsSolver =
      tier === 'urban-2d' || tier === 'disaster-clipmap-3d' || tier === 'cfd-a0-64' || tier === 'cfd-a1-96';
    return Object.freeze({
      enabled: this._config.enabled,
      qualityTier: tier,
      activeMode,
      solverReady: solver === undefined ? !expectsSolver : (solver.ready ?? true),
      solverSleeping: solver?.sleeping ?? this._published.solverSleeping,
      lastFrameDispatches: this._lastFrameComputeDispatches,
      clipmapSliceIndex: solver?.currentSliceIndex ?? 0,
      topologyGeneration: this._topologyGeneration,
      obstacleCount: this._config.obstacles.length,
      bindGroupCreates: this._bindGroupCreates,
      innerOriginEnuM: Object.freeze([inner[0], inner[1], inner[2]] as const),
      configuration: this._config,
    });
  }

  /** Release every GPU buffer, texture, sampler, and attached solver cleanly (zero resource leak). */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._pending.active = false;
    this._activeSolver = undefined;
    this._urban2DSolver?.destroy();
    this._urban2DSolver = undefined;
    this._clipmap3DSolver?.destroy();
    this._clipmap3DSolver = undefined;
    this._globalMzwx = undefined;
    this._regionMzwx = undefined;
    this._externalVolume = undefined;
    this._macroWindViewOverride = undefined;

    for (const record of this._consumers.values()) {
      this._backend?.releaseBufferResource(record.uniformBuffer);
    }
    this._consumers.clear();
    this._layouts.clear();

    if (this._dummyVolumeTexture !== undefined) {
      this._backend?.releaseTextureResource(this._dummyVolumeTexture);
      this._dummyVolumeTexture = undefined;
      this._dummyVolumeView = undefined;
    }
    if (this._sampler !== undefined) {
      this._backend?.releaseSamplerResource(this._sampler);
      this._sampler = undefined;
    }
  }

  private _ensureBaseGpuResources(): void {
    if (this._backend === undefined || this._dummyVolumeTexture !== undefined) {
      return;
    }
    this._dummyVolumeTexture = this._backend.createTextureResource({
      label: 'SceneWindHub.dummy1x1x1',
      dimension: '3d',
      size: { width: 1, height: 1, depthOrArrayLayers: 1 },
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const zeroVoxel = new Uint16Array(4);
    this._backend.device.queue.writeTexture(
      { texture: this._dummyVolumeTexture },
      zeroVoxel,
      { bytesPerRow: 8, rowsPerImage: 1 },
      { width: 1, height: 1, depthOrArrayLayers: 1 }
    );
    this._dummyVolumeView = this._backend.createTextureView(this._dummyVolumeTexture, {
      dimension: '3d',
    });
    this._sampler = this._backend.createSamplerResource({
      label: 'SceneWindHub.linearClamp',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      addressModeW: 'clamp-to-edge',
    });
  }

  private _getActiveView0(): GPUTextureView {
    const active = this._pending.active ? this._pending : this._published;
    if (active.volumeActive && active.view0 !== undefined) {
      return active.view0;
    }
    return this._dummyVolumeView!;
  }

  private _getActiveView1(): GPUTextureView {
    const active = this._pending.active ? this._pending : this._published;
    if (active.volumeActive && active.view1 !== undefined) {
      return active.view1;
    }
    return this._dummyVolumeView!;
  }

  private _createConsumerBindGroup(
    consumerId: string,
    layout: GPUBindGroupLayout,
    uniformBuffer: GPUBuffer,
    view0: GPUTextureView,
    view1: GPUTextureView
  ): GPUBindGroup {
    this._bindGroupCreates += 1;
    return this._backend!.device.createBindGroup({
      label: `SceneWindHub.bg.${consumerId}`,
      layout,
      entries: [
        { binding: 0, resource: { buffer: uniformBuffer } },
        { binding: 1, resource: this._sampler! },
        { binding: 2, resource: view0 },
        { binding: 3, resource: view1 },
      ],
    });
  }
}
