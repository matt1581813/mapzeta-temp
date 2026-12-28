import { Ellipsoid, Matrix4, OrthographicFrustum } from '@cesium/core';
import type { CullingVolume } from '@cesium/core';
import type {
  WebGPUBackend,
  TerrainHzbFrameContext,
  TerrainSurfacePassPhase,
  TerrainSurfaceWork,
} from '../../gpu/WebGPUBackend.js';
import type { FrameView } from '../../pipeline/contracts/FrameView.js';
import type { SurfaceColorFormat } from '../../pipeline/contracts/SurfaceColor.js';
import type { Camera } from '../../scene/Camera.js';
import type { GlobeLightingUniforms } from '../environment/lighting/GlobeLightingUniforms.js';
import type { TemporalGeometry } from '../temporalReconstruction/TemporalGeometry.js';
import { createShaderSource } from '../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../gpu/shaders/PipelineHandle.js';
import type { BindGroupLayoutRecord } from '../../gpu/shaders/BindGroupLayoutCache.js';
import type { PipelineLayoutRecord } from '../../gpu/shaders/PipelineLayoutCache.js';
import { createTerrainGridIndices } from '../../../shared/tiling/createTerrainGridIndices.js';
import { createTerrainWireframeIndices } from '../../../shared/tiling/createTerrainWireframeIndices.js';
import {
  TERRAIN_NANITE_DEBUG_MODE_IDS,
  type TerrainNaniteConfiguration,
  type TerrainNaniteDebugMode,
  type TerrainNaniteStatistics,
} from '../../../shared/terrain/TerrainNaniteContract.js';
import type { TerrainHeightfieldPool } from './TerrainHeightfieldPool.js';
import { TerrainImageryAtlas } from './TerrainImageryAtlas.js';
import { TerrainModificationMap } from './TerrainModificationMap.js';
import highLowCode from '../../gpu/shaderLibrary/translateHighLowRelativeToEye.wgsl';
import hzbSampleCode from '../virtualGeometry/unified/shaders/naniteHzbSample.wgsl';
import modifiersCommonCode from './shaders/terrainModifiersCommon.wgsl';
import commonCode from './shaders/terrainNaniteCommon.wgsl';
import seedCode from './shaders/terrainNaniteSeed.wgsl';
import subdivideCode from './shaders/terrainNaniteSubdivide.wgsl';
import surfaceVertexCode from './shaders/terrainNaniteSurfaceVertex.wgsl';
import surfaceFragmentCode from './shaders/terrainNaniteSurfaceFragment.wgsl';
import wireframeVertexCode from './shaders/terrainNaniteWireframeVertex.wgsl';
import wireframeFragmentCode from './shaders/terrainNaniteWireframeFragment.wgsl';

export const TERRAIN_NANITE_UNIFORM_BYTES = 384;
const UNIFORM_SLOT_STRIDE = 512;
const UNIFORM_BUFFER_BYTES = UNIFORM_SLOT_STRIDE * 2;
export const TERRAIN_NANITE_MAX_QUEUE_CAPACITY = 16384;
export const TERRAIN_NANITE_MAX_VISIBLE_CLUSTERS = 16384;
const PATCH_NODE_BYTES = 16;
const DISPATCH_ARGS_BYTES = 16;
const INDIRECT_STATS_BYTES = 192;
const MAIN_WIRE_INDIRECT_OFFSET = 32;
const POST_DRAW_INDIRECT_OFFSET = 64;
const POST_WIRE_INDIRECT_OFFSET = 96;
const POST_DISPATCH_OFFSET = 128;
const STATS_OFFSET = 144;
const STATS_BYTES = 48;
const STATS_READBACK_INTERVAL_FRAMES = 15;

export interface TerrainNaniteUnitPatchGeometry {
  readonly patchGridSize: 9 | 17;
  readonly vertices: Float32Array;
  readonly indices: Uint16Array;
  readonly wireframeIndices: Uint16Array;
  readonly surfaceIndexCount: number;
  readonly totalIndexCount: number;
  readonly surfaceTriangles: number;
  readonly skirtTriangles: number;
}

export interface TerrainNaniteUniformPackInput {
  readonly relativeViewProjection: Matrix4;
  readonly cameraHigh: readonly number[];
  readonly cameraLow: readonly number[];
  readonly cameraPositionWC: { readonly x: number; readonly y: number; readonly z: number };
  readonly baseColor: readonly [number, number, number, number];
  readonly cullingVolume: CullingVolume;
  readonly ellipsoid: Ellipsoid;
  readonly errorScalePx: number;
  readonly targetTriangleEdgePixels: number;
  readonly patchSegments: number;
  readonly maxSubdivisionDepth: number;
  readonly seedCount: number;
  readonly debugMode: TerrainNaniteDebugMode;
  readonly surfaceIndexCount: number;
  readonly wireframeIndexCount: number;
  readonly orthographic: boolean;
  readonly hzbEnabled?: boolean;
  readonly hasImagery?: boolean;
  /** Positive inward radius shrink in metres for bathymetric/exaggerated horizon culling (0 = ellipsoid). */
  readonly horizonShrinkMeters?: number;
  /** Bypass spherical horizon culling (e.g. when penetrating clip cutouts are active). */
  readonly disableHorizonCulling?: boolean;
  readonly passPhase?: 0 | 1;
  readonly prevRelativeViewProjection?: Matrix4;
  readonly prevCameraHigh?: readonly number[];
  readonly prevCameraLow?: readonly number[];
}

/**
 * Map Terrain Nanite debug view names to shader integer mode IDs.
 */
export function terrainNaniteDebugModeToId(mode: TerrainNaniteDebugMode): number {
  return TERRAIN_NANITE_DEBUG_MODE_IDS[mode];
}

/**
 * Build the reusable unit-patch vertex, triangle-index, and deduplicated wireframe-index arrays.
 * Vertex layout matches `createTerrainGridIndices(patchGridSize)` 1-to-1: surface grid followed by 4 skirts.
 */
export function buildTerrainNaniteUnitPatchGeometry(
  patchGridSize: 9 | 17
): TerrainNaniteUnitPatchGeometry {
  const last = patchGridSize - 1;
  const gridCount = patchGridSize * patchGridSize;
  const totalVertices = gridCount + 4 * patchGridSize;
  const vertices = new Float32Array(totalVertices * 4);
  let vOut = 0;

  // Surface vertices: row 0..last (north -> south, v = 1 -> 0), col 0..last (west -> east, u = 0 -> 1).
  for (let row = 0; row < patchGridSize; row++) {
    const v = 1 - row / last;
    for (let col = 0; col < patchGridSize; col++) {
      const u = col / last;
      vertices[vOut++] = u;
      vertices[vOut++] = v;
      vertices[vOut++] = 0;
      vertices[vOut++] = 0;
    }
  }

  // Skirt vertices matching createTerrainGridIndices edge order:
  // edge 0: west (south -> north), edge 1: south (east -> west),
  // edge 2: east (north -> south), edge 3: north (west -> east).
  for (let i = 0; i < patchGridSize; i++) {
    vertices[vOut++] = 0;
    vertices[vOut++] = i / last;
    vertices[vOut++] = 1;
    vertices[vOut++] = 0;
  }
  for (let i = 0; i < patchGridSize; i++) {
    vertices[vOut++] = 1 - i / last;
    vertices[vOut++] = 0;
    vertices[vOut++] = 1;
    vertices[vOut++] = 0;
  }
  for (let i = 0; i < patchGridSize; i++) {
    vertices[vOut++] = 1;
    vertices[vOut++] = 1 - i / last;
    vertices[vOut++] = 1;
    vertices[vOut++] = 0;
  }
  for (let i = 0; i < patchGridSize; i++) {
    vertices[vOut++] = i / last;
    vertices[vOut++] = 1;
    vertices[vOut++] = 1;
    vertices[vOut++] = 0;
  }

  const indices = createTerrainGridIndices(patchGridSize);
  const surfaceIndexCount = last * last * 6;
  const wireframeIndices = createTerrainWireframeIndices(indices, surfaceIndexCount) as Uint16Array;
  const surfaceTriangles = last * last * 2;
  const skirtTriangles = last * 8;

  return {
    patchGridSize,
    vertices,
    indices,
    wireframeIndices,
    surfaceIndexCount,
    totalIndexCount: indices.length,
    surfaceTriangles,
    skirtTriangles,
  };
}

/**
 * Pack the 272-byte `TerrainNaniteUniforms` block using Float64 eye-relative frustum plane offsets.
 */
export function packTerrainNaniteUniforms(
  outF32: Float32Array,
  outU32: Uint32Array,
  input: TerrainNaniteUniformPackInput
): void {
  const m = input.relativeViewProjection;
  for (let i = 0; i < 16; i++) {
    outF32[i] = m[i]!;
  }
  outF32[16] = input.cameraHigh[0]!;
  outF32[17] = input.cameraHigh[1]!;
  outF32[18] = input.cameraHigh[2]!;
  outF32[19] = 0;

  outF32[20] = input.cameraLow[0]!;
  outF32[21] = input.cameraLow[1]!;
  outF32[22] = input.cameraLow[2]!;
  outF32[23] = 0;

  outF32[24] = input.baseColor[0];
  outF32[25] = input.baseColor[1];
  outF32[26] = input.baseColor[2];
  outF32[27] = input.baseColor[3];

  const cam = input.cameraPositionWC;
  const planes = input.cullingVolume.planes;
  for (let p = 0; p < 6; p++) {
    const plane = planes[p];
    const base = 28 + p * 4;
    if (plane !== undefined) {
      // Shift world-space plane distance into eye-relative space in Float64 before f32 rounding.
      const dRte = plane.w + plane.x * cam.x + plane.y * cam.y + plane.z * cam.z;
      outF32[base] = plane.x;
      outF32[base + 1] = plane.y;
      outF32[base + 2] = plane.z;
      outF32[base + 3] = dRte;
    } else {
      outF32[base] = 0;
      outF32[base + 1] = 0;
      outF32[base + 2] = 0;
      outF32[base + 3] = 1e20;
    }
  }

  const shrink = Math.max(0, input.horizonShrinkMeters ?? 0);
  const rx = Math.max(1, input.ellipsoid.radii.x - shrink);
  const ry = Math.max(1, input.ellipsoid.radii.y - shrink);
  const rz = Math.max(1, input.ellipsoid.radii.z - shrink);
  const invX = 1 / rx;
  const invY = 1 / ry;
  const invZ = 1 / rz;
  const vcx = cam.x * invX;
  const vcy = cam.y * invY;
  const vcz = cam.z * invZ;
  const vcMagSqMinus1 =
    input.orthographic || input.disableHorizonCulling
      ? 0
      : Math.max(0, vcx * vcx + vcy * vcy + vcz * vcz - 1);
  outF32[52] = vcx;
  outF32[53] = vcy;
  outF32[54] = vcz;
  outF32[55] = vcMagSqMinus1;

  outF32[56] = invX;
  outF32[57] = invY;
  outF32[58] = invZ;
  outF32[59] = 0;

  outF32[60] = input.errorScalePx;
  outF32[61] = input.targetTriangleEdgePixels;
  outF32[62] = input.patchSegments;
  outF32[63] = input.maxSubdivisionDepth;

  outU32[64] = input.seedCount >>> 0;
  outU32[65] = terrainNaniteDebugModeToId(input.debugMode) >>> 0;
  outU32[66] = input.surfaceIndexCount >>> 0;
  outU32[67] = input.wireframeIndexCount >>> 0;

  const pm = input.prevRelativeViewProjection ?? m;
  for (let i = 0; i < 16; i++) {
    outF32[68 + i] = pm[i]!;
  }
  const pHigh = input.prevCameraHigh ?? input.cameraHigh;
  const pLow = input.prevCameraLow ?? input.cameraLow;
  outF32[84] = pHigh[0]!;
  outF32[85] = pHigh[1]!;
  outF32[86] = pHigh[2]!;
  outF32[87] = 0;
  outF32[88] = pLow[0]!;
  outF32[89] = pLow[1]!;
  outF32[90] = pLow[2]!;
  outF32[91] = 0;

  outU32[92] = input.hzbEnabled ? 1 : 0;
  outU32[93] = (input.passPhase ?? 0) >>> 0;
  outU32[94] = input.orthographic ? 1 : 0;
  outU32[95] = input.hasImagery ? 1 : 0;
}

/**
 * GPU-driven Terrain Nanite compute subdivision + indirect rendering pipeline.
 * Runs inside the existing WebGPU frame encoder with zero extra `queue.submit` calls.
 */
export class TerrainNanitePipeline implements TerrainSurfaceWork {
  private readonly _backend: WebGPUBackend;
  private readonly _pool: TerrainHeightfieldPool;
  private readonly _ellipsoid: Ellipsoid;
  private readonly _patch: TerrainNaniteUnitPatchGeometry;
  private _imageryAtlas: TerrainImageryAtlas | undefined;
  private _ownsImageryAtlas = false;
  private _modMap: TerrainModificationMap | undefined;
  private _ownsModMap = false;
  private _renderModGen = -1;
  private _subdivideMainModGen = -1;
  private _subdividePostModGen = -1;
  private _emptyBindGroup!: GPUBindGroup;

  private readonly _uniformRaw = new ArrayBuffer(UNIFORM_BUFFER_BYTES);
  private readonly _uniformMainF32 = new Float32Array(this._uniformRaw, 0, TERRAIN_NANITE_UNIFORM_BYTES / 4);
  private readonly _uniformMainU32 = new Uint32Array(this._uniformRaw, 0, TERRAIN_NANITE_UNIFORM_BYTES / 4);
  private readonly _uniformPostF32 = new Float32Array(
    this._uniformRaw,
    UNIFORM_SLOT_STRIDE,
    TERRAIN_NANITE_UNIFORM_BYTES / 4
  );
  private readonly _uniformPostU32 = new Uint32Array(
    this._uniformRaw,
    UNIFORM_SLOT_STRIDE,
    TERRAIN_NANITE_UNIFORM_BYTES / 4
  );
  private readonly _seedScratch: Uint32Array;

  private _uniformBuffer!: GPUBuffer;
  private _seedSlotsBuffer!: GPUBuffer;
  private _queueABuffer!: GPUBuffer;
  private _queueBBuffer!: GPUBuffer;
  private _dispatchABuffer!: GPUBuffer;
  private _dispatchBBuffer!: GPUBuffer;
  private _visiblePatchesBuffer!: GPUBuffer;
  private _postVisiblePatchesBuffer!: GPUBuffer;
  private _occludedPatchesBuffer!: GPUBuffer;
  private _indirectStatsBuffer!: GPUBuffer;
  private _statsReadbackBuffer!: GPUBuffer;
  private _patchVertexBuffer!: GPUBuffer;
  private _patchIndexBuffer!: GPUBuffer;
  private _patchWireframeIndexBuffer!: GPUBuffer;
  private _fallbackHzbTexture!: GPUTexture;
  private _fallbackHzbView!: GPUTextureView;

  private _emptyGroupLayout!: BindGroupLayoutRecord;
  private _subdivideGroupLayout!: BindGroupLayoutRecord;
  private _renderGroupLayout!: BindGroupLayoutRecord;
  private _renderMainBindGroup!: GPUBindGroup;
  private _renderPostBindGroup!: GPUBindGroup;
  private _seedBindGroup!: GPUBindGroup;
  private _subdivideMainBindGroupAB: GPUBindGroup | undefined;
  private _subdivideMainBindGroupBA: GPUBindGroup | undefined;
  private _subdivideMainHzbView: GPUTextureView | undefined;
  private _subdividePostBindGroupAB: GPUBindGroup | undefined;
  private _subdividePostBindGroupBA: GPUBindGroup | undefined;
  private _subdividePostHzbView: GPUTextureView | undefined;

  private _seedPipeline!: PipelineHandle<GPUComputePipeline>;
  private _resetNextPipeline!: PipelineHandle<GPUComputePipeline>;
  private _subdividePipeline!: PipelineHandle<GPUComputePipeline>;

  private _surfaceVertexModule!: ShaderModuleHandle;
  private _wireframeVertexModule!: ShaderModuleHandle;
  private readonly _modules: ShaderModuleHandle[] = [];
  private readonly _surfacePipelines = new Map<string, PipelineHandle<GPURenderPipeline>>();
  private readonly _surfacePreparing = new Map<string, Promise<void>>();
  private readonly _wireframePipelines = new Map<string, PipelineHandle<GPURenderPipeline>>();
  private readonly _wireframePreparing = new Map<string, Promise<void>>();

  private _seedCount = 0;
  private _maxSubdivisionDepth = 4;
  private _hzbRequested = true;
  private _postPassActive = false;
  private _activeSurfaceKey = 'presentation.0';
  private _activeWireframeKey = 'presentation.0';
  private _activeLighting: GlobeLightingUniforms | undefined;
  private _wireframeEnabled = false;
  private _frameCounter = 0;
  private _statsCopyQueued = false;
  private _statsMapPending = false;
  private _destroyed = false;

  private _gpuVisibleClusters = 0;
  private _gpuCulledFrustum = 0;
  private _gpuCulledHorizon = 0;
  private _gpuCulledOcclusion = 0;
  private _gpuRecoveredOcclusion = 0;
  private _gpuMaxDepthUsed = 0;
  private _gpuQueueOverflow = false;

  private constructor(
    backend: WebGPUBackend,
    pool: TerrainHeightfieldPool,
    ellipsoid: Ellipsoid,
    patchGridSize: 9 | 17,
    imageryAtlas?: TerrainImageryAtlas,
    modMap?: TerrainModificationMap
  ) {
    this._backend = backend;
    this._pool = pool;
    this._ellipsoid = ellipsoid;
    this._patch = buildTerrainNaniteUnitPatchGeometry(patchGridSize);
    this._seedScratch = new Uint32Array(pool.maxSlots);
    this._imageryAtlas = imageryAtlas;
    this._modMap = modMap;
  }

  /**
   * Create GPU buffers, bind groups, compute subdivision pipelines, and initial render pipeline.
   */
  static async create(
    backend: WebGPUBackend,
    pool: TerrainHeightfieldPool,
    ellipsoid: Ellipsoid,
    patchGridSize: 9 | 17,
    initialFormat: SurfaceColorFormat,
    initialLighting?: GlobeLightingUniforms,
    initialWireframe = false,
    initialTemporal = false,
    imageryAtlas?: TerrainImageryAtlas,
    modMap?: TerrainModificationMap
  ): Promise<TerrainNanitePipeline> {
    const pipeline = new TerrainNanitePipeline(
      backend,
      pool,
      ellipsoid,
      patchGridSize,
      imageryAtlas,
      modMap
    );
    try {
      await pipeline._initialize(initialFormat, initialLighting, initialWireframe, initialTemporal);
      return pipeline;
    } catch (error) {
      pipeline.destroy();
      throw error;
    }
  }

  get patchGridSize(): 9 | 17 {
    return this._patch.patchGridSize;
  }

  get active(): boolean {
    return !this._destroyed && this._seedCount > 0;
  }

  get wantsHzb(): boolean {
    return this.active && this._hzbRequested;
  }

  get wantsPostPass(): boolean {
    return this.active && this._postPassActive;
  }

  /**
   * True when the compiled render pipeline for the requested color/lighting/temporal variant is ready.
   */
  isVariantReady(
    format: SurfaceColorFormat,
    lighting: GlobeLightingUniforms | undefined,
    temporal: boolean
  ): boolean {
    return !this._destroyed && this._surfacePipelines.has(_variantKey(format, lighting, temporal));
  }

  /**
   * Asynchronously prepare solid (and optional wireframe) render pipelines for a color/lighting/temporal combination.
   */
  async prepareVariant(
    format: SurfaceColorFormat,
    lighting: GlobeLightingUniforms | undefined,
    wireframe: boolean,
    temporal: boolean
  ): Promise<void> {
    if (this._destroyed) {
      return;
    }
    const key = _variantKey(format, lighting, temporal);
    let surfaceWork = this._surfacePreparing.get(key);
    if (surfaceWork === undefined) {
      surfaceWork = this._compileSurfacePipeline(key, format, lighting, temporal);
      this._surfacePreparing.set(key, surfaceWork);
    }
    await surfaceWork;
    if (wireframe && !this._destroyed) {
      let wireWork = this._wireframePreparing.get(key);
      if (wireWork === undefined) {
        wireWork = this._compileWireframePipeline(key, format, lighting, temporal);
        this._wireframePreparing.set(key, wireWork);
      }
      await wireWork;
    }
  }

  /**
   * Upload current-frame view uniforms and active resident tile slots before `WebGPUBackend.draw()`.
   */
  updateFrame(params: {
    readonly view: FrameView;
    readonly camera: Camera;
    readonly cullingVolume: CullingVolume;
    readonly pixelRatio: number;
    readonly seedSlots: readonly number[];
    readonly configuration: TerrainNaniteConfiguration;
    readonly baseColor: readonly [number, number, number, number];
    readonly wireframe: boolean;
    readonly colorFormat: SurfaceColorFormat;
    readonly lighting: GlobeLightingUniforms | undefined;
    readonly temporal: TemporalGeometry | undefined;
    readonly hasImagery?: boolean;
    readonly horizonShrinkMeters?: number;
    readonly disableHorizonCulling?: boolean;
  }): void {
    if (this._destroyed) {
      this._seedCount = 0;
      return;
    }
    const count = Math.min(params.seedSlots.length, this._pool.maxSlots);
    this._seedCount = count;
    this._maxSubdivisionDepth = params.configuration.maxSubdivisionDepth;
    this._hzbRequested = params.configuration.enableHzbOcclusion;
    this._postPassActive = false;
    this._wireframeEnabled = params.wireframe;
    this._activeLighting = params.colorFormat === 'physical' ? params.lighting : undefined;

    const isTemporal = params.temporal !== undefined;
    const key = _variantKey(params.colorFormat, params.lighting, isTemporal);
    this._activeSurfaceKey = key;
    this._activeWireframeKey = key;

    if (!this._surfacePipelines.has(key) && !this._surfacePreparing.has(key)) {
      void this.prepareVariant(params.colorFormat, params.lighting, params.wireframe, isTemporal).catch(() => {});
    } else if (params.wireframe && !this._wireframePipelines.has(key) && !this._wireframePreparing.has(key)) {
      void this.prepareVariant(params.colorFormat, params.lighting, true, isTemporal).catch(() => {});
    }

    if (count === 0) {
      return;
    }

    for (let i = 0; i < count; i++) {
      this._seedScratch[i] = params.seedSlots[i]! >>> 0;
    }
    this._backend.device.queue.writeBuffer(
      this._seedSlotsBuffer,
      0,
      this._seedScratch.buffer,
      this._seedScratch.byteOffset,
      count * 4
    );

    const frustum = params.camera.frustum;
    const orthographic = frustum instanceof OrthographicFrustum;
    const width = this._backend.width;
    const height = this._backend.height;
    const errorScalePx = orthographic
      ? Math.max(width, height) /
        Math.max(frustum.width!, frustum.width! / frustum.aspectRatio!) /
        params.pixelRatio
      : height / frustum.sseDenominator / params.pixelRatio;

    packTerrainNaniteUniforms(this._uniformMainF32, this._uniformMainU32, {
      relativeViewProjection: params.view.relativeViewProjection,
      cameraHigh: params.view.positionHigh,
      cameraLow: params.view.positionLow,
      cameraPositionWC: params.camera.positionWC,
      baseColor: params.baseColor,
      cullingVolume: params.cullingVolume,
      ellipsoid: this._ellipsoid,
      errorScalePx,
      targetTriangleEdgePixels: params.configuration.targetPixelsPerEdge,
      patchSegments: this._patch.patchGridSize - 1,
      maxSubdivisionDepth: params.configuration.maxSubdivisionDepth,
      seedCount: count,
      debugMode: params.configuration.debugMode,
      surfaceIndexCount: this._patch.totalIndexCount,
      wireframeIndexCount: this._patch.surfaceTriangles * 6,
      orthographic,
      hzbEnabled: false,
      hasImagery: params.hasImagery === true,
      horizonShrinkMeters: params.horizonShrinkMeters,
      disableHorizonCulling: params.disableHorizonCulling,
      passPhase: 0,
    });
  }

  /**
   * Encode GPU quadtree seeding, ping-pong subdivision, frustum/horizon/HZB culling, and indirect compaction.
   */
  encodeCompute(encoder: GPUCommandEncoder, hzb?: TerrainHzbFrameContext): void {
    this._statsCopyQueued = false;
    this._postPassActive = false;
    if (this._destroyed || this._seedCount === 0) {
      return;
    }
    const useHzb = Boolean(this._hzbRequested && hzb?.historyValid && hzb.historyHzbView !== undefined);
    this._postPassActive = useHzb;

    this._uniformMainU32[92] = useHzb ? 1 : 0;
    this._uniformMainU32[93] = 0;
    if (useHzb && hzb !== undefined) {
      const pm = hzb.prevRelativeViewProjection;
      for (let i = 0; i < 16; i++) {
        this._uniformMainF32[68 + i] = pm[i]!;
      }
      this._uniformMainF32[84] = hzb.prevCameraHigh[0];
      this._uniformMainF32[85] = hzb.prevCameraHigh[1];
      this._uniformMainF32[86] = hzb.prevCameraHigh[2];
      this._uniformMainF32[87] = 0;
      this._uniformMainF32[88] = hzb.prevCameraLow[0];
      this._uniformMainF32[89] = hzb.prevCameraLow[1];
      this._uniformMainF32[90] = hzb.prevCameraLow[2];
      this._uniformMainF32[91] = 0;
    }
    this._uniformPostU32.set(this._uniformMainU32);
    this._uniformPostU32[92] = useHzb ? 1 : 0;
    this._uniformPostU32[93] = 1;
    this._backend.device.queue.writeBuffer(this._uniformBuffer, 0, this._uniformRaw);

    const hzbView = useHzb && hzb !== undefined ? hzb.historyHzbView : this._fallbackHzbView;
    const [bgAB, bgBA] = this._getMainSubdivideBindGroups(hzbView);

    const pass = encoder.beginComputePass({ label: 'terrainNanite.subdivideMain' });
    pass.setPipeline(this._seedPipeline.pipeline!);
    pass.setBindGroup(0, this._seedBindGroup);
    pass.dispatchWorkgroups(Math.max(1, Math.ceil(this._seedCount / 64)));

    const maxDepth = this._maxSubdivisionDepth;
    for (let iter = 0; iter <= maxDepth; iter++) {
      const aToB = (iter & 1) === 0;
      const bindGroup = aToB ? bgAB : bgBA;
      const srcDispatch = aToB ? this._dispatchABuffer : this._dispatchBBuffer;
      if (iter < maxDepth) {
        pass.setPipeline(this._resetNextPipeline.pipeline!);
        pass.setBindGroup(0, bindGroup);
        pass.dispatchWorkgroups(1);
      }
      pass.setPipeline(this._subdividePipeline.pipeline!);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroupsIndirect(srcDispatch, 0);
    }
    pass.end();

    if (!useHzb) {
      this._maybeCopyStats(encoder);
    }
  }

  /**
   * Encode Pass 2 recovery: re-evaluate tentatively occluded nodes against Current HZB and subdivide disoccluded subtrees.
   */
  encodePostCompute(encoder: GPUCommandEncoder, currentHzbView: GPUTextureView): void {
    if (this._destroyed || this._seedCount === 0 || !this._postPassActive) {
      return;
    }
    const queueBytes = TERRAIN_NANITE_MAX_QUEUE_CAPACITY * PATCH_NODE_BYTES;
    encoder.copyBufferToBuffer(this._indirectStatsBuffer, POST_DISPATCH_OFFSET, this._dispatchABuffer, 0, DISPATCH_ARGS_BYTES);
    encoder.copyBufferToBuffer(this._occludedPatchesBuffer, 0, this._queueABuffer, 0, queueBytes);

    const [bgAB, bgBA] = this._getPostSubdivideBindGroups(currentHzbView);
    const pass = encoder.beginComputePass({ label: 'terrainNanite.subdividePost' });
    const maxDepth = this._maxSubdivisionDepth;
    for (let iter = 0; iter <= maxDepth; iter++) {
      const aToB = (iter & 1) === 0;
      const bindGroup = aToB ? bgAB : bgBA;
      const srcDispatch = aToB ? this._dispatchABuffer : this._dispatchBBuffer;
      if (iter < maxDepth) {
        pass.setPipeline(this._resetNextPipeline.pipeline!);
        pass.setBindGroup(0, bindGroup);
        pass.dispatchWorkgroups(1);
      }
      pass.setPipeline(this._subdividePipeline.pipeline!);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroupsIndirect(srcDispatch, 0);
    }
    pass.end();
    this._maybeCopyStats(encoder);
  }

  /**
   * Encode the single `drawIndexedIndirect` terrain surface draw (plus optional indirect wireframe pass).
   */
  encodeSurface(
    pass: GPURenderPassEncoder,
    _colorFormat: GPUTextureFormat,
    temporal: TemporalGeometry | undefined,
    phase: TerrainSurfacePassPhase = 'all'
  ): void {
    if (this._destroyed || this._seedCount === 0) {
      return;
    }
    const isPost = phase === 'post';
    if (isPost && !this._postPassActive) {
      return;
    }
    const isTemporal = temporal !== undefined;
    const expectedSuffix = isTemporal ? '.1' : '.0';
    if (!this._activeSurfaceKey.endsWith(expectedSuffix)) {
      return;
    }
    const surfaceHandle = this._surfacePipelines.get(this._activeSurfaceKey);
    if (surfaceHandle?.pipeline === undefined) {
      return;
    }

    this._ensureRenderBindGroups();
    const renderBg = isPost ? this._renderPostBindGroup : this._renderMainBindGroup;
    const drawOffset = isPost ? POST_DRAW_INDIRECT_OFFSET : 0;
    const wireOffset = isPost ? POST_WIRE_INDIRECT_OFFSET : MAIN_WIRE_INDIRECT_OFFSET;

    pass.setPipeline(surfaceHandle.pipeline);
    pass.setBindGroup(0, renderBg);
    if (this._activeLighting !== undefined) {
      const lightCmd = this._activeLighting.command;
      pass.setBindGroup(1, lightCmd.record.bindGroup, lightCmd.dynamicOffsets);
    } else {
      pass.setBindGroup(1, this._emptyBindGroup);
    }
    pass.setBindGroup(2, this._imageryAtlas!.bindGroup);
    pass.setVertexBuffer(0, this._patchVertexBuffer);
    pass.setIndexBuffer(this._patchIndexBuffer, 'uint16');
    pass.drawIndexedIndirect(this._indirectStatsBuffer, drawOffset);

    if (this._wireframeEnabled) {
      const wireHandle = this._wireframePipelines.get(this._activeWireframeKey);
      if (wireHandle?.pipeline !== undefined) {
        pass.setPipeline(wireHandle.pipeline);
        pass.setBindGroup(0, renderBg);
        if (this._activeLighting !== undefined) {
          const lightCmd = this._activeLighting.command;
          pass.setBindGroup(1, lightCmd.record.bindGroup, lightCmd.dynamicOffsets);
        }
        pass.drawIndirect(this._indirectStatsBuffer, wireOffset);
      }
    }
  }

  private _maybeCopyStats(encoder: GPUCommandEncoder): void {
    this._frameCounter++;
    if (!this._statsMapPending && this._frameCounter % STATS_READBACK_INTERVAL_FRAMES === 0) {
      encoder.copyBufferToBuffer(
        this._indirectStatsBuffer,
        STATS_OFFSET,
        this._statsReadbackBuffer,
        0,
        STATS_BYTES
      );
      this._statsCopyQueued = true;
    }
  }

  private _getMainSubdivideBindGroups(hzbView: GPUTextureView): readonly [GPUBindGroup, GPUBindGroup] {
    const modGen = this._modMap!.resourceGeneration;
    if (
      this._subdivideMainBindGroupAB !== undefined &&
      this._subdivideMainBindGroupBA !== undefined &&
      this._subdivideMainHzbView === hzbView &&
      this._subdivideMainModGen === modGen
    ) {
      return [this._subdivideMainBindGroupAB, this._subdivideMainBindGroupBA];
    }
    this._subdivideMainHzbView = hzbView;
    this._subdivideMainModGen = modGen;
    const layout = this._subdivideGroupLayout.layout;
    this._subdivideMainBindGroupAB = this._createSubdivideBindGroup(
      layout,
      'terrainNanite.subdivideMainAB',
      0,
      this._queueABuffer,
      this._dispatchABuffer,
      this._queueBBuffer,
      this._dispatchBBuffer,
      this._visiblePatchesBuffer,
      hzbView
    );
    this._subdivideMainBindGroupBA = this._createSubdivideBindGroup(
      layout,
      'terrainNanite.subdivideMainBA',
      0,
      this._queueBBuffer,
      this._dispatchBBuffer,
      this._queueABuffer,
      this._dispatchABuffer,
      this._visiblePatchesBuffer,
      hzbView
    );
    return [this._subdivideMainBindGroupAB, this._subdivideMainBindGroupBA];
  }

  private _getPostSubdivideBindGroups(hzbView: GPUTextureView): readonly [GPUBindGroup, GPUBindGroup] {
    const modGen = this._modMap!.resourceGeneration;
    if (
      this._subdividePostBindGroupAB !== undefined &&
      this._subdividePostBindGroupBA !== undefined &&
      this._subdividePostHzbView === hzbView &&
      this._subdividePostModGen === modGen
    ) {
      return [this._subdividePostBindGroupAB, this._subdividePostBindGroupBA];
    }
    this._subdividePostHzbView = hzbView;
    this._subdividePostModGen = modGen;
    const layout = this._subdivideGroupLayout.layout;
    this._subdividePostBindGroupAB = this._createSubdivideBindGroup(
      layout,
      'terrainNanite.subdividePostAB',
      UNIFORM_SLOT_STRIDE,
      this._queueABuffer,
      this._dispatchABuffer,
      this._queueBBuffer,
      this._dispatchBBuffer,
      this._postVisiblePatchesBuffer,
      hzbView
    );
    this._subdividePostBindGroupBA = this._createSubdivideBindGroup(
      layout,
      'terrainNanite.subdividePostBA',
      UNIFORM_SLOT_STRIDE,
      this._queueBBuffer,
      this._dispatchBBuffer,
      this._queueABuffer,
      this._dispatchABuffer,
      this._postVisiblePatchesBuffer,
      hzbView
    );
    return [this._subdividePostBindGroupAB, this._subdividePostBindGroupBA];
  }

  /**
   * Trigger non-blocking GPU statistics readback after the frame command buffer settles.
   */
  settle(submitted: boolean): void {
    if (!submitted || !this._statsCopyQueued || this._statsMapPending || this._destroyed) {
      this._statsCopyQueued = false;
      return;
    }
    this._statsCopyQueued = false;
    this._statsMapPending = true;
    const buffer = this._statsReadbackBuffer;
    void buffer
      .mapAsync(GPUMapMode.READ)
      .then(() => {
        if (this._destroyed) {
          try {
            buffer.unmap();
          } catch {
            /* Ignore unmap after device/buffer teardown. */
          }
          return;
        }
        const view = new Uint32Array(buffer.getMappedRange(0, STATS_BYTES));
        const visMain = Math.min(view[0]!, TERRAIN_NANITE_MAX_VISIBLE_CLUSTERS);
        const visPost = Math.min(view[1]!, TERRAIN_NANITE_MAX_VISIBLE_CLUSTERS);
        this._gpuVisibleClusters = visMain + visPost;
        this._gpuRecoveredOcclusion = visPost;
        this._gpuCulledFrustum = view[2]!;
        this._gpuCulledHorizon = view[3]!;
        this._gpuCulledOcclusion = view[4]!;
        this._gpuMaxDepthUsed = view[5]!;
        this._gpuQueueOverflow = view[6]! > 0;
        buffer.unmap();
      })
      .catch(() => {
        /* Ignore cancelled/device-lost readback errors; counters remain stale-safe. */
      })
      .finally(() => {
        this._statsMapPending = false;
      });
  }

  /**
   * Snapshot latest non-blocking GPU diagnostics + resident heightfield pool footprint.
   */
  getStatistics(enabled = true): TerrainNaniteStatistics {
    const running = enabled && this._seedCount > 0;
    const visibleClusters = running ? this._gpuVisibleClusters : 0;
    const trisPerCluster = this._patch.surfaceTriangles + this._patch.skirtTriangles;
    return {
      enabled,
      mode: enabled ? 'heightfield' : 'off',
      residentAtlasTiles: this._pool.residentCount,
      atlasCapacity: this._pool.maxSlots,
      atlasTextureSize: this._pool.atlasTextureSize,
      atlasGpuBytes: this._pool.gpuBytes,
      tinClusterCount: 0,
      tinBankGpuBytes: 0,
      activeSeedTiles: running ? this._seedCount : 0,
      visibleClusters,
      culledFrustumClusters: running ? this._gpuCulledFrustum : 0,
      culledHorizonClusters: running ? this._gpuCulledHorizon : 0,
      culledBackfaceClusters: 0,
      culledOcclusionClusters: running ? this._gpuCulledOcclusion : 0,
      recoveredOcclusionClusters: running ? this._gpuRecoveredOcclusion : 0,
      renderedTriangles: visibleClusters * trisPerCluster,
      maxDepthUsed: running ? this._gpuMaxDepthUsed : 0,
    };
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._seedCount = 0;
    const b = this._backend;
    for (const handle of this._surfacePipelines.values()) {
      b.pipelineCompiler.release(handle);
    }
    this._surfacePipelines.clear();
    this._surfacePreparing.clear();
    for (const handle of this._wireframePipelines.values()) {
      b.pipelineCompiler.release(handle);
    }
    this._wireframePipelines.clear();
    this._wireframePreparing.clear();
    if (this._seedPipeline !== undefined) {
      b.pipelineCompiler.release(this._seedPipeline);
    }
    if (this._resetNextPipeline !== undefined) {
      b.pipelineCompiler.release(this._resetNextPipeline);
    }
    if (this._subdividePipeline !== undefined) {
      b.pipelineCompiler.release(this._subdividePipeline);
    }
    for (const mod of this._modules) {
      b.shaderCompiler.release(mod);
    }
    this._modules.length = 0;

    for (const buf of [
      this._uniformBuffer,
      this._seedSlotsBuffer,
      this._queueABuffer,
      this._queueBBuffer,
      this._dispatchABuffer,
      this._dispatchBBuffer,
      this._visiblePatchesBuffer,
      this._postVisiblePatchesBuffer,
      this._occludedPatchesBuffer,
      this._indirectStatsBuffer,
      this._statsReadbackBuffer,
      this._patchVertexBuffer,
      this._patchIndexBuffer,
      this._patchWireframeIndexBuffer,
    ]) {
      if (buf !== undefined) {
        b.releaseBufferResource(buf);
      }
    }
    if (this._fallbackHzbTexture !== undefined) {
      b.releaseTextureResource(this._fallbackHzbTexture);
    }
    if (this._ownsImageryAtlas && this._imageryAtlas !== undefined) {
      this._imageryAtlas.destroy();
    }
    this._imageryAtlas = undefined;
    if (this._ownsModMap && this._modMap !== undefined) {
      this._modMap.destroy();
    }
    this._modMap = undefined;
    this._subdivideMainBindGroupAB = undefined;
    this._subdivideMainBindGroupBA = undefined;
    this._subdivideMainHzbView = undefined;
    this._subdividePostBindGroupAB = undefined;
    this._subdividePostBindGroupBA = undefined;
    this._subdividePostHzbView = undefined;
  }

  private async _initialize(
    initialFormat: SurfaceColorFormat,
    initialLighting: GlobeLightingUniforms | undefined,
    initialWireframe: boolean,
    initialTemporal: boolean
  ): Promise<void> {
    const b = this._backend;

    // 1. Allocate GPU buffers.
    this._uniformBuffer = b.createBufferResource({
      size: UNIFORM_BUFFER_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      label: 'terrainNanite.uniforms',
    });
    this._seedSlotsBuffer = b.createBufferResource({
      size: Math.max(16, this._pool.maxSlots * 4),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      label: 'terrainNanite.seedSlots',
    });
    const queueBytes = TERRAIN_NANITE_MAX_QUEUE_CAPACITY * PATCH_NODE_BYTES;
    this._queueABuffer = b.createBufferResource({
      size: queueBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      label: 'terrainNanite.queueA',
    });
    this._queueBBuffer = b.createBufferResource({
      size: queueBytes,
      usage: GPUBufferUsage.STORAGE,
      label: 'terrainNanite.queueB',
    });
    this._dispatchABuffer = b.createBufferResource({
      size: DISPATCH_ARGS_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST,
      label: 'terrainNanite.dispatchA',
    });
    this._dispatchBBuffer = b.createBufferResource({
      size: DISPATCH_ARGS_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT,
      label: 'terrainNanite.dispatchB',
    });
    this._visiblePatchesBuffer = b.createBufferResource({
      size: TERRAIN_NANITE_MAX_VISIBLE_CLUSTERS * PATCH_NODE_BYTES,
      usage: GPUBufferUsage.STORAGE,
      label: 'terrainNanite.visiblePatches',
    });
    this._postVisiblePatchesBuffer = b.createBufferResource({
      size: TERRAIN_NANITE_MAX_VISIBLE_CLUSTERS * PATCH_NODE_BYTES,
      usage: GPUBufferUsage.STORAGE,
      label: 'terrainNanite.postVisiblePatches',
    });
    this._occludedPatchesBuffer = b.createBufferResource({
      size: queueBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
      label: 'terrainNanite.occludedPatches',
    });
    this._indirectStatsBuffer = b.createBufferResource({
      size: INDIRECT_STATS_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC,
      label: 'terrainNanite.indirectAndStats',
    });
    this._statsReadbackBuffer = b.createBufferResource({
      size: STATS_BYTES,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      label: 'terrainNanite.statsReadback',
    });
    this._fallbackHzbTexture = b.createTextureResource({
      label: 'terrainNanite.fallbackHzb',
      size: [1, 1],
      mipLevelCount: 1,
      format: 'r32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    b.device.queue.writeTexture(
      { texture: this._fallbackHzbTexture },
      new Float32Array([0]),
      { bytesPerRow: 4 },
      { width: 1, height: 1 }
    );
    this._fallbackHzbView = b.createTextureView(this._fallbackHzbTexture);

    this._patchVertexBuffer = _createStaticBuffer(b, this._patch.vertices, GPUBufferUsage.VERTEX, 'terrainNanite.patchVerts');
    this._patchIndexBuffer = _createStaticBuffer(b, this._patch.indices, GPUBufferUsage.INDEX, 'terrainNanite.patchIndices');
    this._patchWireframeIndexBuffer = _createStaticBuffer(
      b,
      this._patch.wireframeIndices,
      GPUBufferUsage.INDEX,
      'terrainNanite.patchWireIndices'
    );

    // 2. Bind group layouts & compute bind groups.
    if (this._imageryAtlas === undefined) {
      this._imageryAtlas = await TerrainImageryAtlas.create(b, this._pool.maxSlots);
      this._ownsImageryAtlas = true;
    }
    if (this._modMap === undefined) {
      this._modMap = await TerrainModificationMap.create(b, this._ellipsoid);
      this._ownsModMap = true;
    }
    this._emptyGroupLayout = await b.bindGroupLayouts.getOrCreate({ entries: [] });
    this._emptyBindGroup = b.device.createBindGroup({
      label: 'terrainNanite.emptyBG',
      layout: this._emptyGroupLayout.layout,
      entries: [],
    });
    const seedGroupLayout = await b.bindGroupLayouts.getOrCreate({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      ],
    });
    this._subdivideGroupLayout = await b.bindGroupLayouts.getOrCreate({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 9, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
        { binding: 10, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        {
          binding: 11,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' },
        },
      ],
    });
    this._renderGroupLayout = await b.bindGroupLayouts.getOrCreate({
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        {
          binding: 3,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' },
        },
        { binding: 4, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        {
          binding: 5,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' },
        },
        {
          binding: 6,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' },
        },
      ],
    });

    this._seedBindGroup = b.device.createBindGroup({
      label: 'terrainNanite.seedBG',
      layout: seedGroupLayout.layout,
      entries: [
        { binding: 0, resource: { buffer: this._uniformBuffer, offset: 0, size: TERRAIN_NANITE_UNIFORM_BYTES } },
        { binding: 1, resource: { buffer: this._seedSlotsBuffer } },
        { binding: 2, resource: { buffer: this._queueABuffer } },
        { binding: 3, resource: { buffer: this._dispatchABuffer } },
        { binding: 4, resource: { buffer: this._dispatchBBuffer } },
        { binding: 5, resource: { buffer: this._indirectStatsBuffer } },
      ],
    });
    this._ensureRenderBindGroups();

    // 3. Compile compute pipelines & shared vertex shader modules.
    const seedMod = await this._acquireModule('terrainNanite.seed', 'compute', ['main'], seedCode);
    const subdivideMod = await this._acquireModule(
      'terrainNanite.subdivide',
      'compute',
      ['resetNextQueue', 'main'],
      highLowCode + hzbSampleCode + modifiersCommonCode + commonCode + subdivideCode
    );
    this._surfaceVertexModule = await this._acquireModule(
      'terrainNanite.surface.vertex',
      'vertex',
      ['main'],
      highLowCode + modifiersCommonCode + commonCode + surfaceVertexCode
    );
    this._wireframeVertexModule = await this._acquireModule(
      'terrainNanite.wireframe.vertex',
      'vertex',
      ['main'],
      highLowCode + modifiersCommonCode + commonCode + wireframeVertexCode
    );

    const empty = this._emptyGroupLayout;
    const seedPipeLayout = await b.pipelineLayouts.getOrCreate([seedGroupLayout, empty, empty, empty]);
    const subdividePipeLayout = await b.pipelineLayouts.getOrCreate([
      this._subdivideGroupLayout,
      empty,
      empty,
      empty,
    ]);

    this._seedPipeline = await b.pipelineCompiler.acquireCompute({
      layout: seedPipeLayout,
      compute: { module: seedMod, entryPoint: 'main' },
    });
    this._resetNextPipeline = await b.pipelineCompiler.acquireCompute({
      layout: subdividePipeLayout,
      compute: { module: subdivideMod, entryPoint: 'resetNextQueue' },
    });
    this._subdividePipeline = await b.pipelineCompiler.acquireCompute({
      layout: subdividePipeLayout,
      compute: { module: subdivideMod, entryPoint: 'main' },
    });

    // 4. Prepare initial active render pipeline variant.
    await this.prepareVariant(initialFormat, initialLighting, initialWireframe, initialTemporal);
  }

  private _createSubdivideBindGroup(
    layout: GPUBindGroupLayout,
    label: string,
    uniformOffset: number,
    srcQueue: GPUBuffer,
    srcDispatch: GPUBuffer,
    dstQueue: GPUBuffer,
    dstDispatch: GPUBuffer,
    visiblePatches: GPUBuffer,
    hzbView: GPUTextureView
  ): GPUBindGroup {
    return this._backend.device.createBindGroup({
      label,
      layout,
      entries: [
        {
          binding: 0,
          resource: { buffer: this._uniformBuffer, offset: uniformOffset, size: TERRAIN_NANITE_UNIFORM_BYTES },
        },
        { binding: 1, resource: { buffer: this._pool.tileMetaBuffer } },
        { binding: 2, resource: { buffer: srcQueue } },
        { binding: 3, resource: { buffer: srcDispatch } },
        { binding: 4, resource: { buffer: dstQueue } },
        { binding: 5, resource: { buffer: dstDispatch } },
        { binding: 6, resource: { buffer: visiblePatches } },
        { binding: 7, resource: { buffer: this._indirectStatsBuffer } },
        { binding: 8, resource: { buffer: this._occludedPatchesBuffer } },
        { binding: 9, resource: hzbView },
        { binding: 10, resource: { buffer: this._modMap!.uniformBuffer } },
        { binding: 11, resource: this._modMap!.boundsArrayView },
      ],
    });
  }

  private _ensureRenderBindGroups(): void {
    const modGen = this._modMap!.resourceGeneration;
    if (this._renderModGen === modGen) {
      return;
    }
    this._renderModGen = modGen;
    const b = this._backend;
    this._renderMainBindGroup = b.device.createBindGroup({
      label: 'terrainNanite.renderMainBG',
      layout: this._renderGroupLayout.layout,
      entries: [
        { binding: 0, resource: { buffer: this._uniformBuffer, offset: 0, size: TERRAIN_NANITE_UNIFORM_BYTES } },
        { binding: 1, resource: { buffer: this._pool.tileMetaBuffer } },
        { binding: 2, resource: { buffer: this._visiblePatchesBuffer } },
        { binding: 3, resource: this._pool.atlasView },
        { binding: 4, resource: { buffer: this._modMap!.uniformBuffer } },
        { binding: 5, resource: this._modMap!.operatorArrayView },
        { binding: 6, resource: this._modMap!.controlArrayView },
      ],
    });
    this._renderPostBindGroup = b.device.createBindGroup({
      label: 'terrainNanite.renderPostBG',
      layout: this._renderGroupLayout.layout,
      entries: [
        { binding: 0, resource: { buffer: this._uniformBuffer, offset: 0, size: TERRAIN_NANITE_UNIFORM_BYTES } },
        { binding: 1, resource: { buffer: this._pool.tileMetaBuffer } },
        { binding: 2, resource: { buffer: this._postVisiblePatchesBuffer } },
        { binding: 3, resource: this._pool.atlasView },
        { binding: 4, resource: { buffer: this._modMap!.uniformBuffer } },
        { binding: 5, resource: this._modMap!.operatorArrayView },
        { binding: 6, resource: this._modMap!.controlArrayView },
      ],
    });
  }

  private async _acquireModule(
    id: string,
    stage: 'compute' | 'vertex' | 'fragment',
    entryPoints: readonly string[],
    code: string
  ): Promise<ShaderModuleHandle> {
    const source = await createShaderSource({ id, stage, entryPoints, code });
    const mod = await this._backend.shaderCompiler.acquireModule({ source });
    if (this._destroyed) {
      this._backend.shaderCompiler.release(mod);
      throw new Error('TerrainNanitePipeline destroyed during shader compilation.');
    }
    this._modules.push(mod);
    return mod;
  }

  private async _compileSurfacePipeline(
    key: string,
    format: SurfaceColorFormat,
    lighting: GlobeLightingUniforms | undefined,
    temporal: boolean
  ): Promise<void> {
    const physical = format === 'physical' && lighting !== undefined;
    const prefix = (physical ? lighting.shaderCode : '') + highLowCode + modifiersCommonCode + commonCode;
    const fragCode = _assembleSurfaceFragment(prefix + surfaceFragmentCode, format, lighting, temporal);
    const fragMod = await this._acquireModule(
      `terrainNanite.surface.fragment.${key}`,
      'fragment',
      ['main'],
      fragCode
    );
    const empty = this._emptyGroupLayout;
    const layout: PipelineLayoutRecord = await this._backend.pipelineLayouts.getOrCreate([
      this._renderGroupLayout,
      physical ? lighting.layout : empty,
      this._imageryAtlas!.groupLayout,
      empty,
    ]);
    const colorTarget: GPUColorTargetState = {
      format: format === 'presentation' ? this._backend.format : 'rgba16float',
    };
    const targets: GPUColorTargetState[] = temporal
      ? [colorTarget, { format: 'rg16float' }, { format: 'rg32float' }]
      : [colorTarget];

    const handle = await this._backend.pipelineCompiler.acquireRender({
      layout,
      vertex: {
        module: this._surfaceVertexModule,
        entryPoint: 'main',
        buffers: [{ arrayStride: 16, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x4' }] }],
      },
      fragment: { module: fragMod, entryPoint: 'main', targets },
      primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'back' },
      depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
    });
    if (this._destroyed) {
      this._backend.pipelineCompiler.release(handle);
      throw new Error('TerrainNanitePipeline destroyed during surface pipeline compilation.');
    }
    this._surfacePipelines.set(key, handle);
  }

  private async _compileWireframePipeline(
    key: string,
    format: SurfaceColorFormat,
    lighting: GlobeLightingUniforms | undefined,
    temporal: boolean
  ): Promise<void> {
    const physical = format === 'physical' && lighting !== undefined;
    const prefix = (physical ? lighting.shaderCode : '') + highLowCode + modifiersCommonCode + commonCode;
    const fragCode = _assembleWireframeFragment(prefix + wireframeFragmentCode, physical, temporal);
    const fragMod = await this._acquireModule(
      `terrainNanite.wireframe.fragment.${key}`,
      'fragment',
      ['main'],
      fragCode
    );
    const empty = this._emptyGroupLayout;
    const layout: PipelineLayoutRecord = await this._backend.pipelineLayouts.getOrCreate([
      this._renderGroupLayout,
      physical ? lighting.layout : empty,
      this._imageryAtlas!.groupLayout,
      empty,
    ]);
    const colorTarget: GPUColorTargetState = {
      format: format === 'presentation' ? this._backend.format : 'rgba16float',
    };
    const targets: GPUColorTargetState[] = temporal
      ? [colorTarget, { format: 'rg16float' }, { format: 'rg32float', writeMask: 0 }]
      : [colorTarget];

    const handle = await this._backend.pipelineCompiler.acquireRender({
      layout,
      vertex: {
        module: this._wireframeVertexModule,
        entryPoint: 'main',
        buffers: [],
      },
      fragment: { module: fragMod, entryPoint: 'main', targets },
      primitive: { topology: 'line-list', cullMode: 'none' },
      depthStencil: { format: 'depth32float', depthWriteEnabled: false, depthCompare: 'greater-equal' },
    });
    if (this._destroyed) {
      this._backend.pipelineCompiler.release(handle);
      throw new Error('TerrainNanitePipeline destroyed during wireframe pipeline compilation.');
    }
    this._wireframePipelines.set(key, handle);
  }
}

function _variantKey(
  format: SurfaceColorFormat,
  lighting: GlobeLightingUniforms | undefined,
  temporal: boolean
): string {
  const base = format === 'physical' && lighting !== undefined ? 'physical.' + lighting.variantKey : format;
  return base + (temporal ? '.1' : '.0');
}

function _assembleSurfaceFragment(
  template: string,
  format: SurfaceColorFormat,
  lighting: GlobeLightingUniforms | undefined,
  temporal: boolean
): string {
  const physical = format === 'physical' && lighting !== undefined;
  const debugScaleExpr = physical
    ? 'max(0.25, (naturalLighting.sunDirectionLux.w + naturalLighting.moonPositionLux.w) * (naturalLighting.normalScale.w / (65536.0 * 3.141592653589793)))'
    : '1.0';
  const shadeExpr = physical
    ? `applyNaturalLighting(vec4<f32>(surfRgbLinear, compAlpha), normalWC, input.positionWC${lighting.shaderArguments})`
    : format === 'presentation'
      ? 'vec4<f32>(surfRgbSrgb, compAlpha)'
      : 'vec4<f32>(surfRgbLinear, compAlpha)';
  const isPresExpr = format === 'presentation' ? 'true' : 'false';
  const outStruct = temporal
    ? 'struct TerrainNaniteFragOut { @location(0) color: vec4<f32>, @location(1) motion: vec2<f32>, @location(2) surface: vec2<f32> }'
    : '';
  const returnType = temporal ? 'TerrainNaniteFragOut' : '@location(0) vec4<f32>';
  const returnStmt = temporal
    ? 'return TerrainNaniteFragOut(outColor, vec2<f32>(0.0, 0.0), vec2<f32>(input.clipPos.z, -1.0));'
    : 'return outColor;';
  return template
    .replace('/*TERRAIN_NANITE_OUTPUT_STRUCT*/', outStruct)
    .replace('/*TERRAIN_NANITE_RETURN_TYPE*/', returnType)
    .replace('/*TERRAIN_NANITE_DEBUG_SCALE*/', debugScaleExpr)
    .replace('/*TERRAIN_NANITE_IS_PRESENTATION*/', isPresExpr)
    .replace('/*TERRAIN_NANITE_SHADE_COLOR*/', shadeExpr)
    .replace('/*TERRAIN_NANITE_RETURN_STMT*/', returnStmt);
}

function _assembleWireframeFragment(template: string, physical: boolean, temporal: boolean): string {
  const wireScaleExpr = physical
    ? 'max(0.25, (naturalLighting.sunDirectionLux.w + naturalLighting.moonPositionLux.w) * (naturalLighting.normalScale.w / (65536.0 * 3.141592653589793)))'
    : '1.0';
  const outStruct = temporal
    ? 'struct TerrainNaniteWireOut { @location(0) color: vec4<f32>, @location(1) motion: vec2<f32> }'
    : '';
  const returnType = temporal ? 'TerrainNaniteWireOut' : '@location(0) vec4<f32>';
  const returnStmt = temporal
    ? 'return TerrainNaniteWireOut(outColor, vec2<f32>(3.0, 0.0));'
    : 'return outColor;';
  return template
    .replace('/*TERRAIN_NANITE_OUTPUT_STRUCT*/', outStruct)
    .replace('/*TERRAIN_NANITE_RETURN_TYPE*/', returnType)
    .replace('/*TERRAIN_NANITE_DEBUG_SCALE*/', wireScaleExpr)
    .replace('/*TERRAIN_NANITE_RETURN_STMT*/', returnStmt);
}

function _createStaticBuffer(
  backend: WebGPUBackend,
  data: Float32Array | Uint16Array,
  usage: GPUBufferUsageFlags,
  label: string
): GPUBuffer {
  const size = Math.max(4, Math.ceil(data.byteLength / 4) * 4);
  const buffer = backend.createBufferResource({
    size,
    usage,
    mappedAtCreation: true,
    label,
  });
  const mapped = buffer.getMappedRange();
  if (data instanceof Float32Array) {
    new Float32Array(mapped, 0, data.length).set(data);
  } else {
    new Uint16Array(mapped, 0, data.length).set(data);
  }
  buffer.unmap();
  return buffer;
}
