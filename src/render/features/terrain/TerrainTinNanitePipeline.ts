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
import {
  TERRAIN_NANITE_DEBUG_MODE_IDS,
  type TerrainNaniteConfiguration,
  type TerrainNaniteDebugMode,
  type TerrainNaniteStatistics,
} from '../../../shared/terrain/TerrainNaniteContract.js';
import type { TerrainTinClusterPool } from './TerrainTinClusterPool.js';
import { TerrainImageryAtlas } from './TerrainImageryAtlas.js';
import { TerrainModificationMap } from './TerrainModificationMap.js';
import highLowCode from '../../gpu/shaderLibrary/translateHighLowRelativeToEye.wgsl';
import hzbSampleCode from '../virtualGeometry/unified/shaders/naniteHzbSample.wgsl';
import modifiersCommonCode from './shaders/terrainModifiersCommon.wgsl';
import tinCullCode from './shaders/terrainTinCull.wgsl';
import tinSurfaceVertexCode from './shaders/terrainTinSurfaceVertex.wgsl';
import tinSurfaceFragmentCode from './shaders/terrainTinSurfaceFragment.wgsl';
import tinWireframeVertexCode from './shaders/terrainTinWireframeVertex.wgsl';
import wireframeFragmentCode from './shaders/terrainTinWireframeFragment.wgsl';

export const TERRAIN_TIN_UNIFORM_BYTES = 352;
export const TERRAIN_TIN_MAX_VISIBLE_CLUSTERS = 65536;
const INDIRECT_STATS_BYTES = 192;
const MAIN_WIRE_INDIRECT_OFFSET = 32;
const POST_SOLID_INDIRECT_OFFSET = 64;
const POST_WIRE_INDIRECT_OFFSET = 96;
const POST_DISPATCH_OFFSET = 128;
const STATS_OFFSET = 144;
const STATS_BYTES = 48;
const STATS_READBACK_INTERVAL_FRAMES = 15;

export interface TerrainTinUniformPackInput {
  readonly relativeViewProjection: Matrix4;
  readonly cameraHigh: readonly number[];
  readonly cameraLow: readonly number[];
  readonly cameraPositionWC: { readonly x: number; readonly y: number; readonly z: number };
  readonly cameraDirectionWC?: { readonly x: number; readonly y: number; readonly z: number } | undefined;
  readonly baseColor: readonly [number, number, number, number];
  readonly cullingVolume: CullingVolume;
  readonly ellipsoid: Ellipsoid;
  readonly candidateCount: number;
  readonly debugMode: TerrainNaniteDebugMode;
  readonly orthographic: boolean;
  readonly hzbEnabled?: boolean;
  readonly hasImagery?: boolean;
  readonly horizonShrinkMeters?: number;
  readonly disableHorizonCulling?: boolean;
  readonly prevRelativeViewProjection?: Matrix4;
  readonly prevCameraHigh?: readonly number[];
  readonly prevCameraLow?: readonly number[];
}

/** Pack the 352-byte `TerrainTinUniforms` block with Float64 eye-relative frustum planes and HZB reprojection. */
export function packTerrainTinUniforms(
  outF32: Float32Array,
  outU32: Uint32Array,
  input: TerrainTinUniformPackInput
): void {
  const m = input.relativeViewProjection;
  for (let i = 0; i < 16; i++) {
    outF32[i] = m[i]!;
  }
  const fwd = input.cameraDirectionWC;
  outF32[16] = input.cameraHigh[0]!;
  outF32[17] = input.cameraHigh[1]!;
  outF32[18] = input.cameraHigh[2]!;
  outF32[19] = fwd !== undefined ? fwd.x : 0;

  outF32[20] = input.cameraLow[0]!;
  outF32[21] = input.cameraLow[1]!;
  outF32[22] = input.cameraLow[2]!;
  outF32[23] = fwd !== undefined ? fwd.y : 0;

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
  outF32[59] = fwd !== undefined ? fwd.z : 0;

  outU32[60] = input.candidateCount >>> 0;
  outU32[61] = TERRAIN_NANITE_DEBUG_MODE_IDS[input.debugMode] >>> 0;
  outU32[62] = input.hzbEnabled ? 1 : 0;
  outU32[63] = input.orthographic ? 1 : 0;

  const pm = input.prevRelativeViewProjection ?? m;
  for (let i = 0; i < 16; i++) {
    outF32[64 + i] = pm[i]!;
  }
  const pHigh = input.prevCameraHigh ?? input.cameraHigh;
  const pLow = input.prevCameraLow ?? input.cameraLow;
  outF32[80] = pHigh[0]!;
  outF32[81] = pHigh[1]!;
  outF32[82] = pHigh[2]!;
  outF32[83] = 0;
  outF32[84] = pLow[0]!;
  outF32[85] = pLow[1]!;
  outF32[86] = pLow[2]!;
  outF32[87] = input.hasImagery ? 1 : 0;
}

/**
 * Route B: GPU-driven Native Irregular TIN Meshlet Culling + Programmable Vertex-Pulling Single `drawIndirect` Pipeline.
 * Preserves 100% original Quantized-Mesh 1.0 irregular triangles, sharp ridge lines, and oct/computed vertex normals.
 */
export class TerrainTinNanitePipeline implements TerrainSurfaceWork {
  private readonly _backend: WebGPUBackend;
  private readonly _pool: TerrainTinClusterPool;
  private readonly _ellipsoid: Ellipsoid;
  private _imageryAtlas: TerrainImageryAtlas | undefined;
  private _ownsImageryAtlas = false;
  private _modMap: TerrainModificationMap | undefined;
  private _ownsModMap = false;
  private _renderModGen = -1;
  private _cullMainModGen = -1;
  private _cullPostModGen = -1;
  private _emptyBindGroup!: GPUBindGroup;
  private _hasImagery = false;

  private readonly _uniformRaw = new ArrayBuffer(TERRAIN_TIN_UNIFORM_BYTES);
  private readonly _uniformF32 = new Float32Array(this._uniformRaw);
  private readonly _uniformU32 = new Uint32Array(this._uniformRaw);
  private readonly _candidateScratch = new Uint32Array(TERRAIN_TIN_MAX_VISIBLE_CLUSTERS);

  private _uniformBuffer!: GPUBuffer;
  private _candidateIdsBuffer!: GPUBuffer;
  private _visibleIdsBuffer!: GPUBuffer;
  private _postVisibleIdsBuffer!: GPUBuffer;
  private _occludedIdsBuffer!: GPUBuffer;
  private _postDispatchBuffer!: GPUBuffer;
  private _indirectStatsBuffer!: GPUBuffer;
  private _statsReadbackBuffer!: GPUBuffer;
  private _fallbackHzbTexture!: GPUTexture;
  private _fallbackHzbView!: GPUTextureView;

  private _emptyGroupLayout!: BindGroupLayoutRecord;
  private _cullGroupLayout!: BindGroupLayoutRecord;
  private _renderGroupLayout!: BindGroupLayoutRecord;
  private _cullMainBindGroup: GPUBindGroup | undefined;
  private _cullMainHzbView: GPUTextureView | undefined;
  private _cullPostBindGroup: GPUBindGroup | undefined;
  private _cullPostHzbView: GPUTextureView | undefined;
  private _renderMainBindGroup!: GPUBindGroup;
  private _renderPostBindGroup!: GPUBindGroup;

  private _resetPipeline!: PipelineHandle<GPUComputePipeline>;
  private _cullPipeline!: PipelineHandle<GPUComputePipeline>;
  private _cullPostPipeline!: PipelineHandle<GPUComputePipeline>;

  private _surfaceVertexModule!: ShaderModuleHandle;
  private _wireframeVertexModule!: ShaderModuleHandle;
  private readonly _modules: ShaderModuleHandle[] = [];
  private readonly _surfacePipelines = new Map<string, PipelineHandle<GPURenderPipeline>>();
  private readonly _surfacePreparing = new Map<string, Promise<void>>();
  private readonly _wireframePipelines = new Map<string, PipelineHandle<GPURenderPipeline>>();
  private readonly _wireframePreparing = new Map<string, Promise<void>>();

  private _candidateCount = 0;
  private _activeTileCount = 0;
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
  private _gpuCulledBackface = 0;
  private _gpuCulledOcclusion = 0;
  private _gpuRecoveredOcclusion = 0;
  private _gpuTotalTriangles = 0;
  private _gpuMaxLevelUsed = 0;

  private constructor(
    backend: WebGPUBackend,
    pool: TerrainTinClusterPool,
    ellipsoid: Ellipsoid,
    imageryAtlas?: TerrainImageryAtlas,
    modMap?: TerrainModificationMap
  ) {
    this._backend = backend;
    this._pool = pool;
    this._ellipsoid = ellipsoid;
    this._imageryAtlas = imageryAtlas;
    this._modMap = modMap;
  }

  static async create(
    backend: WebGPUBackend,
    pool: TerrainTinClusterPool,
    ellipsoid: Ellipsoid,
    initialFormat: SurfaceColorFormat,
    initialLighting?: GlobeLightingUniforms,
    initialWireframe = false,
    initialTemporal = false,
    imageryAtlas?: TerrainImageryAtlas,
    modMap?: TerrainModificationMap
  ): Promise<TerrainTinNanitePipeline> {
    const pipeline = new TerrainTinNanitePipeline(backend, pool, ellipsoid, imageryAtlas, modMap);
    try {
      await pipeline._initialize(initialFormat, initialLighting, initialWireframe, initialTemporal);
      return pipeline;
    } catch (error) {
      pipeline.destroy();
      throw error;
    }
  }

  get maxCandidateClusters(): number {
    return TERRAIN_TIN_MAX_VISIBLE_CLUSTERS;
  }

  get active(): boolean {
    return !this._destroyed && this._candidateCount > 0;
  }

  get wantsHzb(): boolean {
    return this.active && this._hzbRequested;
  }

  get wantsPostPass(): boolean {
    return this.active && this._postPassActive;
  }

  isVariantReady(
    format: SurfaceColorFormat,
    lighting: GlobeLightingUniforms | undefined,
    temporal: boolean
  ): boolean {
    return !this._destroyed && this._surfacePipelines.has(_variantKey(format, lighting, temporal));
  }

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

  /** Upload candidate TIN cluster IDs and frame uniforms before `WebGPUBackend.draw()`. */
  updateFrame(params: {
    readonly view: FrameView;
    readonly camera: Camera;
    readonly cullingVolume: CullingVolume;
    readonly candidateClusters: readonly number[];
    readonly activeTileCount: number;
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
      this._candidateCount = 0;
      this._activeTileCount = 0;
      return;
    }
    const count = Math.min(params.candidateClusters.length, TERRAIN_TIN_MAX_VISIBLE_CLUSTERS);
    this._candidateCount = count;
    this._activeTileCount = params.activeTileCount;
    this._hzbRequested = params.configuration.enableHzbOcclusion;
    this._postPassActive = false;
    this._wireframeEnabled = params.wireframe;
    this._activeLighting = params.colorFormat === 'physical' ? params.lighting : undefined;
    this._hasImagery = params.hasImagery === true;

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
      this._candidateScratch[i] = params.candidateClusters[i]! >>> 0;
    }
    this._backend.device.queue.writeBuffer(
      this._candidateIdsBuffer,
      0,
      this._candidateScratch.buffer,
      this._candidateScratch.byteOffset,
      count * 4
    );

    const orthographic = params.camera.frustum instanceof OrthographicFrustum;
    packTerrainTinUniforms(this._uniformF32, this._uniformU32, {
      relativeViewProjection: params.view.relativeViewProjection,
      cameraHigh: params.view.positionHigh,
      cameraLow: params.view.positionLow,
      cameraPositionWC: params.camera.positionWC,
      cameraDirectionWC: params.camera.directionWC,
      baseColor: params.baseColor,
      cullingVolume: params.cullingVolume,
      ellipsoid: this._ellipsoid,
      candidateCount: count,
      debugMode: params.configuration.debugMode,
      orthographic,
      hzbEnabled: false,
      hasImagery: this._hasImagery,
      horizonShrinkMeters: params.horizonShrinkMeters,
      disableHorizonCulling: params.disableHorizonCulling,
    });
  }

  encodeCompute(encoder: GPUCommandEncoder, hzb?: TerrainHzbFrameContext): void {
    this._statsCopyQueued = false;
    this._postPassActive = false;
    if (this._destroyed || this._candidateCount === 0) {
      return;
    }
    const useHzb = Boolean(this._hzbRequested && hzb?.historyValid && hzb.historyHzbView !== undefined);
    this._postPassActive = useHzb;
    this._uniformU32[62] = useHzb ? 1 : 0;
    if (useHzb && hzb !== undefined) {
      const pm = hzb.prevRelativeViewProjection;
      for (let i = 0; i < 16; i++) {
        this._uniformF32[64 + i] = pm[i]!;
      }
      this._uniformF32[80] = hzb.prevCameraHigh[0];
      this._uniformF32[81] = hzb.prevCameraHigh[1];
      this._uniformF32[82] = hzb.prevCameraHigh[2];
      this._uniformF32[83] = 0;
      this._uniformF32[84] = hzb.prevCameraLow[0];
      this._uniformF32[85] = hzb.prevCameraLow[1];
      this._uniformF32[86] = hzb.prevCameraLow[2];
      this._uniformF32[87] = this._hasImagery ? 1 : 0;
    }
    this._backend.device.queue.writeBuffer(this._uniformBuffer, 0, this._uniformRaw);

    const hzbView = useHzb && hzb !== undefined ? hzb.historyHzbView : this._fallbackHzbView;
    const mainBg = this._getMainCullBindGroup(hzbView);
    const pass = encoder.beginComputePass({ label: 'terrainTin.cullMain' });
    pass.setPipeline(this._resetPipeline.pipeline!);
    pass.setBindGroup(0, mainBg);
    pass.dispatchWorkgroups(1);

    pass.setPipeline(this._cullPipeline.pipeline!);
    pass.setBindGroup(0, mainBg);
    pass.dispatchWorkgroups(Math.max(1, Math.ceil(this._candidateCount / 64)));
    pass.end();

    if (!useHzb) {
      this._maybeCopyStats(encoder);
    }
  }

  encodePostCompute(encoder: GPUCommandEncoder, currentHzbView: GPUTextureView): void {
    if (this._destroyed || this._candidateCount === 0 || !this._postPassActive) {
      return;
    }
    encoder.copyBufferToBuffer(
      this._indirectStatsBuffer,
      POST_DISPATCH_OFFSET,
      this._postDispatchBuffer,
      0,
      16
    );
    const postBg = this._getPostCullBindGroup(currentHzbView);
    const pass = encoder.beginComputePass({ label: 'terrainTin.cullPost' });
    pass.setPipeline(this._cullPostPipeline.pipeline!);
    pass.setBindGroup(0, postBg);
    pass.dispatchWorkgroupsIndirect(this._postDispatchBuffer, 0);
    pass.end();
    this._maybeCopyStats(encoder);
  }

  encodeSurface(
    pass: GPURenderPassEncoder,
    _colorFormat: GPUTextureFormat,
    temporal: TemporalGeometry | undefined,
    phase: TerrainSurfacePassPhase = 'all'
  ): void {
    if (this._destroyed || this._candidateCount === 0) {
      return;
    }
    const isPost = phase === 'post';
    if (isPost && !this._postPassActive) {
      return;
    }
    const expectedSuffix = temporal !== undefined ? '.1' : '.0';
    if (!this._activeSurfaceKey.endsWith(expectedSuffix)) {
      return;
    }
    const surfaceHandle = this._surfacePipelines.get(this._activeSurfaceKey);
    if (surfaceHandle?.pipeline === undefined) {
      return;
    }

    this._ensureRenderBindGroups();
    const renderBg = isPost ? this._renderPostBindGroup : this._renderMainBindGroup;
    const solidOffset = isPost ? POST_SOLID_INDIRECT_OFFSET : 0;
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
    // Programmable Vertex Pulling: single drawIndirect(384, visibleClusters), zero vertex buffer binding!
    pass.drawIndirect(this._indirectStatsBuffer, solidOffset);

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

  private _getMainCullBindGroup(hzbView: GPUTextureView): GPUBindGroup {
    const modGen = this._modMap!.resourceGeneration;
    if (
      this._cullMainBindGroup !== undefined &&
      this._cullMainHzbView === hzbView &&
      this._cullMainModGen === modGen
    ) {
      return this._cullMainBindGroup;
    }
    this._cullMainHzbView = hzbView;
    this._cullMainModGen = modGen;
    this._cullMainBindGroup = this._backend.device.createBindGroup({
      label: 'terrainTin.cullMainBG',
      layout: this._cullGroupLayout.layout,
      entries: [
        { binding: 0, resource: { buffer: this._uniformBuffer } },
        { binding: 1, resource: { buffer: this._pool.tileAnchorBuffer } },
        { binding: 2, resource: { buffer: this._pool.clusterMetaBuffer } },
        { binding: 3, resource: { buffer: this._candidateIdsBuffer } },
        { binding: 4, resource: { buffer: this._visibleIdsBuffer } },
        { binding: 5, resource: { buffer: this._occludedIdsBuffer } },
        { binding: 6, resource: { buffer: this._indirectStatsBuffer } },
        { binding: 7, resource: hzbView },
        { binding: 8, resource: { buffer: this._modMap!.uniformBuffer } },
        { binding: 9, resource: this._modMap!.boundsArrayView },
      ],
    });
    return this._cullMainBindGroup;
  }

  private _getPostCullBindGroup(hzbView: GPUTextureView): GPUBindGroup {
    const modGen = this._modMap!.resourceGeneration;
    if (
      this._cullPostBindGroup !== undefined &&
      this._cullPostHzbView === hzbView &&
      this._cullPostModGen === modGen
    ) {
      return this._cullPostBindGroup;
    }
    this._cullPostHzbView = hzbView;
    this._cullPostModGen = modGen;
    this._cullPostBindGroup = this._backend.device.createBindGroup({
      label: 'terrainTin.cullPostBG',
      layout: this._cullGroupLayout.layout,
      entries: [
        { binding: 0, resource: { buffer: this._uniformBuffer } },
        { binding: 1, resource: { buffer: this._pool.tileAnchorBuffer } },
        { binding: 2, resource: { buffer: this._pool.clusterMetaBuffer } },
        { binding: 3, resource: { buffer: this._candidateIdsBuffer } },
        { binding: 4, resource: { buffer: this._postVisibleIdsBuffer } },
        { binding: 5, resource: { buffer: this._occludedIdsBuffer } },
        { binding: 6, resource: { buffer: this._indirectStatsBuffer } },
        { binding: 7, resource: hzbView },
        { binding: 8, resource: { buffer: this._modMap!.uniformBuffer } },
        { binding: 9, resource: this._modMap!.boundsArrayView },
      ],
    });
    return this._cullPostBindGroup;
  }

  private _ensureRenderBindGroups(): void {
    const modGen = this._modMap!.resourceGeneration;
    if (this._renderModGen === modGen) {
      return;
    }
    this._renderModGen = modGen;
    const b = this._backend;
    this._renderMainBindGroup = b.device.createBindGroup({
      label: 'terrainTin.renderMainBG',
      layout: this._renderGroupLayout.layout,
      entries: [
        { binding: 0, resource: { buffer: this._uniformBuffer } },
        { binding: 1, resource: { buffer: this._pool.tileAnchorBuffer } },
        { binding: 2, resource: { buffer: this._pool.clusterMetaBuffer } },
        { binding: 3, resource: { buffer: this._visibleIdsBuffer } },
        { binding: 4, resource: { buffer: this._pool.vertexBankBuffer } },
        { binding: 5, resource: { buffer: this._pool.indexBankBuffer } },
        { binding: 6, resource: { buffer: this._modMap!.uniformBuffer } },
        { binding: 7, resource: this._modMap!.operatorArrayView },
        { binding: 8, resource: this._modMap!.controlArrayView },
      ],
    });
    this._renderPostBindGroup = b.device.createBindGroup({
      label: 'terrainTin.renderPostBG',
      layout: this._renderGroupLayout.layout,
      entries: [
        { binding: 0, resource: { buffer: this._uniformBuffer } },
        { binding: 1, resource: { buffer: this._pool.tileAnchorBuffer } },
        { binding: 2, resource: { buffer: this._pool.clusterMetaBuffer } },
        { binding: 3, resource: { buffer: this._postVisibleIdsBuffer } },
        { binding: 4, resource: { buffer: this._pool.vertexBankBuffer } },
        { binding: 5, resource: { buffer: this._pool.indexBankBuffer } },
        { binding: 6, resource: { buffer: this._modMap!.uniformBuffer } },
        { binding: 7, resource: this._modMap!.operatorArrayView },
        { binding: 8, resource: this._modMap!.controlArrayView },
      ],
    });
  }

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
            /* Ignore unmap after teardown. */
          }
          return;
        }
        const view = new Uint32Array(buffer.getMappedRange(0, STATS_BYTES));
        const visMain = Math.min(view[0]!, TERRAIN_TIN_MAX_VISIBLE_CLUSTERS);
        const visPost = Math.min(view[1]!, TERRAIN_TIN_MAX_VISIBLE_CLUSTERS);
        this._gpuVisibleClusters = visMain + visPost;
        this._gpuRecoveredOcclusion = visPost;
        this._gpuCulledFrustum = view[2]!;
        this._gpuCulledHorizon = view[3]!;
        this._gpuCulledBackface = view[4]!;
        this._gpuCulledOcclusion = view[5]!;
        this._gpuTotalTriangles = view[6]!;
        this._gpuMaxLevelUsed = view[7]!;
        buffer.unmap();
      })
      .catch(() => {
        /* Ignore cancelled/device-lost readbacks. */
      })
      .finally(() => {
        this._statsMapPending = false;
      });
  }

  getStatistics(enabled = true): TerrainNaniteStatistics {
    const running = enabled && this._candidateCount > 0;
    return {
      enabled,
      mode: enabled ? 'nativeTin' : 'off',
      residentAtlasTiles: this._pool.residentTileCount,
      atlasCapacity: this._pool.maxTiles,
      atlasTextureSize: 0,
      atlasGpuBytes: 0,
      tinClusterCount: this._pool.residentClusterCount,
      tinBankGpuBytes: this._pool.gpuBytes,
      activeSeedTiles: running ? this._activeTileCount : 0,
      visibleClusters: running ? this._gpuVisibleClusters : 0,
      culledFrustumClusters: running ? this._gpuCulledFrustum : 0,
      culledHorizonClusters: running ? this._gpuCulledHorizon : 0,
      culledBackfaceClusters: running ? this._gpuCulledBackface : 0,
      culledOcclusionClusters: running ? this._gpuCulledOcclusion : 0,
      recoveredOcclusionClusters: running ? this._gpuRecoveredOcclusion : 0,
      renderedTriangles: running ? this._gpuTotalTriangles : 0,
      maxDepthUsed: running ? this._gpuMaxLevelUsed : 0,
    };
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._candidateCount = 0;
    const b = this._backend;
    for (const h of this._surfacePipelines.values()) {
      b.pipelineCompiler.release(h);
    }
    this._surfacePipelines.clear();
    this._surfacePreparing.clear();
    for (const h of this._wireframePipelines.values()) {
      b.pipelineCompiler.release(h);
    }
    this._wireframePipelines.clear();
    this._wireframePreparing.clear();
    if (this._resetPipeline !== undefined) {
      b.pipelineCompiler.release(this._resetPipeline);
    }
    if (this._cullPipeline !== undefined) {
      b.pipelineCompiler.release(this._cullPipeline);
    }
    if (this._cullPostPipeline !== undefined) {
      b.pipelineCompiler.release(this._cullPostPipeline);
    }
    for (const m of this._modules) {
      b.shaderCompiler.release(m);
    }
    this._modules.length = 0;
    for (const buf of [
      this._uniformBuffer,
      this._candidateIdsBuffer,
      this._visibleIdsBuffer,
      this._postVisibleIdsBuffer,
      this._occludedIdsBuffer,
      this._postDispatchBuffer,
      this._indirectStatsBuffer,
      this._statsReadbackBuffer,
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
    this._cullMainBindGroup = undefined;
    this._cullMainHzbView = undefined;
    this._cullPostBindGroup = undefined;
    this._cullPostHzbView = undefined;
  }

  private async _initialize(
    initialFormat: SurfaceColorFormat,
    initialLighting: GlobeLightingUniforms | undefined,
    initialWireframe: boolean,
    initialTemporal: boolean
  ): Promise<void> {
    const b = this._backend;
    this._uniformBuffer = b.createBufferResource({
      size: TERRAIN_TIN_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      label: 'terrainTin.uniforms',
    });
    this._candidateIdsBuffer = b.createBufferResource({
      size: TERRAIN_TIN_MAX_VISIBLE_CLUSTERS * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      label: 'terrainTin.candidateIds',
    });
    this._visibleIdsBuffer = b.createBufferResource({
      size: TERRAIN_TIN_MAX_VISIBLE_CLUSTERS * 4,
      usage: GPUBufferUsage.STORAGE,
      label: 'terrainTin.visibleIds',
    });
    this._postVisibleIdsBuffer = b.createBufferResource({
      size: TERRAIN_TIN_MAX_VISIBLE_CLUSTERS * 4,
      usage: GPUBufferUsage.STORAGE,
      label: 'terrainTin.postVisibleIds',
    });
    this._occludedIdsBuffer = b.createBufferResource({
      size: TERRAIN_TIN_MAX_VISIBLE_CLUSTERS * 4,
      usage: GPUBufferUsage.STORAGE,
      label: 'terrainTin.occludedIds',
    });
    this._postDispatchBuffer = b.createBufferResource({
      size: 16,
      usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST,
      label: 'terrainTin.postDispatch',
    });
    this._indirectStatsBuffer = b.createBufferResource({
      size: INDIRECT_STATS_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC,
      label: 'terrainTin.indirectStats',
    });
    this._statsReadbackBuffer = b.createBufferResource({
      size: STATS_BYTES,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      label: 'terrainTin.statsReadback',
    });
    this._fallbackHzbTexture = b.createTextureResource({
      label: 'terrainTin.fallbackHzb',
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

    if (this._imageryAtlas === undefined) {
      this._imageryAtlas = await TerrainImageryAtlas.create(b, this._pool.maxTiles);
      this._ownsImageryAtlas = true;
    }
    if (this._modMap === undefined) {
      this._modMap = await TerrainModificationMap.create(b, this._ellipsoid);
      this._ownsModMap = true;
    }
    this._emptyGroupLayout = await b.bindGroupLayouts.getOrCreate({ entries: [] });
    this._emptyBindGroup = b.device.createBindGroup({
      label: 'terrainTin.emptyBG',
      layout: this._emptyGroupLayout.layout,
      entries: [],
    });
    this._cullGroupLayout = await b.bindGroupLayouts.getOrCreate({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 7, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
        { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        {
          binding: 9,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' },
        },
      ],
    });
    this._renderGroupLayout = await b.bindGroupLayouts.getOrCreate({
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 4, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 5, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 6, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        {
          binding: 7,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' },
        },
        {
          binding: 8,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' },
        },
      ],
    });

    this._ensureRenderBindGroups();

    const cullMod = await this._acquireModule(
      'terrainTin.cull',
      'compute',
      ['resetIndirect', 'main', 'cullPost'],
      highLowCode + hzbSampleCode + modifiersCommonCode + tinCullCode
    );
    this._surfaceVertexModule = await this._acquireModule(
      'terrainTin.surface.vertex',
      'vertex',
      ['main'],
      highLowCode + modifiersCommonCode + tinSurfaceVertexCode
    );
    this._wireframeVertexModule = await this._acquireModule(
      'terrainTin.wireframe.vertex',
      'vertex',
      ['main'],
      highLowCode + modifiersCommonCode + tinWireframeVertexCode
    );

    const empty = this._emptyGroupLayout;
    const cullPipeLayout = await b.pipelineLayouts.getOrCreate([this._cullGroupLayout, empty, empty, empty]);
    this._resetPipeline = await b.pipelineCompiler.acquireCompute({
      layout: cullPipeLayout,
      compute: { module: cullMod, entryPoint: 'resetIndirect' },
    });
    this._cullPipeline = await b.pipelineCompiler.acquireCompute({
      layout: cullPipeLayout,
      compute: { module: cullMod, entryPoint: 'main' },
    });
    this._cullPostPipeline = await b.pipelineCompiler.acquireCompute({
      layout: cullPipeLayout,
      compute: { module: cullMod, entryPoint: 'cullPost' },
    });

    await this.prepareVariant(initialFormat, initialLighting, initialWireframe, initialTemporal);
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
      throw new Error('TerrainTinNanitePipeline destroyed during shader compilation.');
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
    const prefix = (physical ? lighting.shaderCode : '') + modifiersCommonCode;
    const fragCode = _assembleSurfaceFragment(prefix + tinSurfaceFragmentCode, format, lighting, temporal);
    const fragMod = await this._acquireModule(
      `terrainTin.surface.fragment.${key}`,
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
      vertex: { module: this._surfaceVertexModule, entryPoint: 'main', buffers: [] },
      fragment: { module: fragMod, entryPoint: 'main', targets },
      primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'back' },
      depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
    });
    if (this._destroyed) {
      this._backend.pipelineCompiler.release(handle);
      throw new Error('TerrainTinNanitePipeline destroyed during surface pipeline compilation.');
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
    const prefix = (physical ? lighting.shaderCode : '') + modifiersCommonCode;
    const fragCode = _assembleWireframeFragment(prefix + wireframeFragmentCode, physical, temporal);
    const fragMod = await this._acquireModule(
      `terrainTin.wireframe.fragment.${key}`,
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
      vertex: { module: this._wireframeVertexModule, entryPoint: 'main', buffers: [] },
      fragment: { module: fragMod, entryPoint: 'main', targets },
      primitive: { topology: 'line-list', cullMode: 'none' },
      depthStencil: { format: 'depth32float', depthWriteEnabled: false, depthCompare: 'greater-equal' },
    });
    if (this._destroyed) {
      this._backend.pipelineCompiler.release(handle);
      throw new Error('TerrainTinNanitePipeline destroyed during wireframe pipeline compilation.');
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
    ? 'struct TerrainTinFragOut { @location(0) color: vec4<f32>, @location(1) motion: vec2<f32>, @location(2) surface: vec2<f32> }'
    : '';
  const returnType = temporal ? 'TerrainTinFragOut' : '@location(0) vec4<f32>';
  const returnStmt = temporal
    ? 'return TerrainTinFragOut(outColor, vec2<f32>(0.0, 0.0), vec2<f32>(input.clipPos.z, -1.0));'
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
    ? 'struct TerrainTinWireOut { @location(0) color: vec4<f32>, @location(1) motion: vec2<f32> }'
    : '';
  const returnType = temporal ? 'TerrainTinWireOut' : '@location(0) vec4<f32>';
  const returnStmt = temporal
    ? 'return TerrainTinWireOut(outColor, vec2<f32>(3.0, 0.0));'
    : 'return outColor;';
  return template
    .replace('/*TERRAIN_NANITE_OUTPUT_STRUCT*/', outStruct)
    .replace('/*TERRAIN_NANITE_RETURN_TYPE*/', returnType)
    .replace('/*TERRAIN_NANITE_DEBUG_SCALE*/', wireScaleExpr)
    .replace('/*TERRAIN_NANITE_RETURN_STMT*/', returnStmt);
}
