import { Cartesian3, Matrix3, Matrix4 } from '@cesium/core';
import type {
  ModelExplodeMode,
  NormalizedModelExplodeOptions,
  NormalizedModelFeatureTransform,
} from '../../../../shared/protocol/ModelStyleProtocol.js';
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { GpuBufferManager, ManagedBufferBacking } from '../../../gpu/buffers/GpuBufferManager.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import type { NaniteFeatureStylePool } from './NaniteFeatureStylePool.js';
import type { NanitePagePool, ResidentPageHandle } from './NanitePagePool.js';
import boundsReduceCode from './shaders/naniteFeatureBoundsReduce.wgsl';
import featureStyleCode from './shaders/naniteFeatureStyle.wgsl';
import transformComputeCode from './shaders/naniteFeatureTransformCompute.wgsl';

const STAGE_COMPUTE = 4;
const UNIFORM_STRIDE = 256;
const INITIAL_COMPUTE_SLICE_CAPACITY = 128;
const INITIAL_REDUCE_SLICE_CAPACITY = 256;
const BOUNDS_WORDS_PER_FEATURE = 8;
const COMP_FRAME_FLOATS = 32;
const MANUAL_RECORD_WORDS = 16;

interface PendingReduceEntry {
  readonly clusterSlot: number;
  readonly compIndex: number;
  readonly ownerHandle?: ResidentPageHandle | undefined;
}

interface PendingTransformCommit {
  readonly reduceCommits: {
    readonly tile: TileGpuTransformState;
    readonly didInit: boolean;
    readonly consumedCount: number;
  }[];
  readonly computeCommits: {
    readonly tile: TileGpuTransformState;
    readonly nextWriteParity: 0 | 1;
    readonly nextHasWrittenOnce: boolean;
    readonly nextForceBothParities: boolean;
    readonly nextNeedsStreamingRefresh: boolean;
    readonly nextNeedsCompute: boolean;
    readonly nextStalePrev: boolean;
  }[];
}

export interface NaniteComponentFrameInput {
  readonly component: number;
  readonly modelMatrix: Matrix4;
}

export interface NaniteTileTransformRegistration {
  readonly key?: number | string | undefined;
  readonly modelId: number;
  readonly localCount: number;
  readonly headerWordOffset: number;
  readonly transformTableWordOffset: number;
  readonly components: readonly NaniteComponentFrameInput[];
}

interface TileGpuTransformState {
  readonly key: string;
  readonly modelId: number;
  readonly localCount: number;
  headerWordOffset: number;
  transformTableWordOffset: number;
  readonly components: readonly NaniteComponentFrameInput[];
  readonly maxComponentIndex: number;
  readonly boundsBacking: ManagedBufferBacking;
  readonly compFramesBacking: ManagedBufferBacking;
  manualBacking: ManagedBufferBacking;
  hasManualOverrides: boolean;
  boundsInitialized: boolean;
  boundsLockedPrecomputed: boolean;
  readonly pendingReduce: PendingReduceEntry[];
  writeParity: 0 | 1;
  hasWrittenOnce: boolean;
  needsCompute: boolean;
  needsStreamingRefresh: boolean;
  stalePrev: boolean;
  forceBothParities: boolean;
  compFramesUploaded: boolean;
  lastOriginX: number;
  lastOriginY: number;
  lastOriginZ: number;
  lastUpX: number;
  lastUpY: number;
  lastUpZ: number;
  computeBindGroup?: GPUBindGroup | undefined;
  cachedPoolBuffer?: GPUBuffer | undefined;
  cachedManualBuffer?: GPUBuffer | undefined;
  cachedUniformBuffer?: GPUBuffer | undefined;
}

function explodeModeIndex(mode: ModelExplodeMode): number {
  return mode === 'layered' ? 1 : mode === 'spiral' ? 2 : 0;
}

/**
 * Pure-GPU compute pass that reduces per-feature local AABBs/centroids and computes double-buffered
 * 3x4 affine matrices (explode + manual overrides) directly into NaniteFeatureStylePool.
 */
export class NaniteFeatureTransformPass {
  private readonly _manager: GpuBufferManager;
  private readonly _modules: ShaderModuleHandle[] = [];
  private readonly _pipelines: PipelineHandle<GPUComputePipeline>[] = [];
  private _reduceLayout!: BindGroupLayoutRecord;
  private _computeLayout!: BindGroupLayoutRecord;
  private _initBoundsPipeline!: PipelineHandle<GPUComputePipeline>;
  private _reduceBoundsPipeline!: PipelineHandle<GPUComputePipeline>;
  private _lockBoundsPipeline!: PipelineHandle<GPUComputePipeline>;
  private _computeTransformsPipeline!: PipelineHandle<GPUComputePipeline>;

  private _reduceUniformBacking!: ManagedBufferBacking;
  private _computeUniformBacking!: ManagedBufferBacking;
  private _clusterListBacking!: ManagedBufferBacking;
  private _reduceUniformCapacity = INITIAL_REDUCE_SLICE_CAPACITY;
  private _computeUniformCapacity = INITIAL_COMPUTE_SLICE_CAPACITY;
  private _clusterListCapacity = 4096;

  private _reduceUniformWords = new Uint32Array((INITIAL_REDUCE_SLICE_CAPACITY * UNIFORM_STRIDE) / 4);
  private _computeUniformWords = new Uint32Array((INITIAL_COMPUTE_SLICE_CAPACITY * UNIFORM_STRIDE) / 4);
  private _computeUniformFloats = new Float32Array(this._computeUniformWords.buffer);
  private readonly _pendingRelease: ManagedBufferBacking[] = [];
  private _pendingCommit: PendingTransformCommit | undefined;

  private readonly _tiles = new Map<string, TileGpuTransformState>();
  private _lastPoolGrowRev = -1;
  private _hasExplodeSnapshot = false;
  private _lastExplodeEnabled = false;
  private _lastExplodeMode = '';
  private _lastExplodeProgress = 0;
  private _lastExplodeRadius = 0;
  private _lastExplodeSpin = 0;
  private _lastExplodeScale = 1;
  private _lastLayerScale = 0;
  private _lastExplodeOriginX = 0;
  private _lastExplodeOriginY = 0;
  private _lastExplodeOriginZ = 0;
  private _lastExplodeModelIds: readonly number[] | undefined;
  private _destroyed = false;

  private readonly _tmpMat3 = new Matrix3();
  private readonly _tmpInvMat3 = new Matrix3();
  private readonly _tmpDelta = new Cartesian3();
  private readonly _tmpOrigin = new Cartesian3();
  private readonly _tmpAnchor = new Cartesian3();

  private constructor(private readonly _backend: WebGPUBackend) {
    const manager = _backend.buffers;
    if (manager === undefined) {
      throw new Error('NaniteFeatureTransformPass requires an initialized Backend buffer manager.');
    }
    this._manager = manager;
  }

  static async create(backend: WebGPUBackend): Promise<NaniteFeatureTransformPass> {
    const pass = new NaniteFeatureTransformPass(backend);
    try {
      await pass._prepare();
      return pass;
    } catch (error) {
      pass.destroy();
      throw error;
    }
  }

  get activeTileCount(): number {
    return this._tiles.size;
  }

  hasTile(tileKey: number | string): boolean {
    return this._tiles.has(String(tileKey));
  }

  private async _prepare(): Promise<void> {
    const b = this._backend;
    const layout = (entries: GPUBindGroupLayoutEntry[]) => b.bindGroupLayouts.getOrCreate({ entries });
    const empty = await layout([]);

    this._reduceLayout = await layout([
      {
        binding: 0,
        visibility: STAGE_COMPUTE,
        buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 16 },
      },
      { binding: 1, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 5, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
    ]);

    this._computeLayout = await layout([
      {
        binding: 0,
        visibility: STAGE_COMPUTE,
        buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 64 },
      },
      { binding: 1, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
    ]);

    const reducePl = await b.pipelineLayouts.getOrCreate([this._reduceLayout, empty, empty, empty]);
    const computePl = await b.pipelineLayouts.getOrCreate([this._computeLayout, empty, empty, empty]);

    const reduceMod = await b.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'naniteFeatureTransform.boundsReduce',
        stage: 'compute',
        entryPoints: ['initFeatureBounds', 'reduceFeatureBounds', 'lockFeatureBounds'],
        code: featureStyleCode + boundsReduceCode,
      }),
    });
    this._modules.push(reduceMod);

    const computeMod = await b.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'naniteFeatureTransform.compute',
        stage: 'compute',
        entryPoints: ['computeFeatureTransforms'],
        code: transformComputeCode,
      }),
    });
    this._modules.push(computeMod);

    this._initBoundsPipeline = await b.pipelineCompiler.acquireCompute({
      layout: reducePl,
      compute: { module: reduceMod, entryPoint: 'initFeatureBounds' },
    });
    this._pipelines.push(this._initBoundsPipeline);

    this._reduceBoundsPipeline = await b.pipelineCompiler.acquireCompute({
      layout: reducePl,
      compute: { module: reduceMod, entryPoint: 'reduceFeatureBounds' },
    });
    this._pipelines.push(this._reduceBoundsPipeline);

    this._lockBoundsPipeline = await b.pipelineCompiler.acquireCompute({
      layout: reducePl,
      compute: { module: reduceMod, entryPoint: 'lockFeatureBounds' },
    });
    this._pipelines.push(this._lockBoundsPipeline);

    this._computeTransformsPipeline = await b.pipelineCompiler.acquireCompute({
      layout: computePl,
      compute: { module: computeMod, entryPoint: 'computeFeatureTransforms' },
    });
    this._pipelines.push(this._computeTransformsPipeline);

    this._reduceUniformBacking = this._alloc(
      'nanite feature reduce uniforms',
      this._reduceUniformCapacity * UNIFORM_STRIDE,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
    this._computeUniformBacking = this._alloc(
      'nanite feature transform uniforms',
      this._computeUniformCapacity * UNIFORM_STRIDE,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
    this._clusterListBacking = this._alloc(
      'nanite feature reduce cluster list',
      this._clusterListCapacity * 16,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
  }

  /** Register or update a tile's GPU bounds/frame/manual state when feature transforms activate on it. */
  ensureTile(reg: NaniteTileTransformRegistration): void {
    if (this._destroyed) {
      return;
    }
    const tileKey = String(reg.key ?? reg.modelId);
    const existing = this._tiles.get(tileKey);
    if (existing !== undefined && existing.localCount === reg.localCount) {
      existing.headerWordOffset = reg.headerWordOffset;
      existing.transformTableWordOffset = reg.transformTableWordOffset;
      existing.needsCompute = true;
      return;
    }
    const localCount = Math.max(1, reg.localCount);
    let maxComp = 0;
    for (const c of reg.components) {
      if (c.component > maxComp) {
        maxComp = c.component;
      }
    }
    const compSlots = Math.max(1, maxComp + 1);
    const created: ManagedBufferBacking[] = [];
    let boundsBacking: ManagedBufferBacking;
    let compFramesBacking: ManagedBufferBacking;
    let manualBacking: ManagedBufferBacking;
    try {
      boundsBacking = this._alloc(
        `nanite feature bounds m${tileKey}`,
        localCount * BOUNDS_WORDS_PER_FEATURE * 4,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      );
      created.push(boundsBacking);
      compFramesBacking = this._alloc(
        `nanite feature comp frames m${tileKey}`,
        compSlots * COMP_FRAME_FLOATS * 4,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      );
      created.push(compFramesBacking);
      manualBacking = this._alloc(
        `nanite feature manual empty m${tileKey}`,
        16,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      );
      created.push(manualBacking);
    } catch (error) {
      for (let i = created.length - 1; i >= 0; i--) {
        this._manager.releaseBacking(created[i]!);
      }
      throw error;
    }
    if (existing !== undefined) {
      this.removeTile(tileKey);
    }
    this._tiles.set(tileKey, {
      key: tileKey,
      modelId: reg.modelId,
      localCount,
      headerWordOffset: reg.headerWordOffset,
      transformTableWordOffset: reg.transformTableWordOffset,
      components: reg.components,
      maxComponentIndex: maxComp,
      boundsBacking,
      compFramesBacking,
      manualBacking,
      hasManualOverrides: false,
      boundsInitialized: false,
      boundsLockedPrecomputed: false,
      pendingReduce: [],
      writeParity: 0,
      hasWrittenOnce: false,
      needsCompute: true,
      needsStreamingRefresh: false,
      stalePrev: false,
      forceBothParities: true,
      compFramesUploaded: false,
      lastOriginX: 0,
      lastOriginY: 0,
      lastOriginZ: 0,
      lastUpX: 0,
      lastUpY: 0,
      lastUpZ: 1,
    });
  }

  removeTile(tileKey: number | string): void {
    const k = String(tileKey);
    const tile = this._tiles.get(k);
    if (tile === undefined) {
      return;
    }
    this._tiles.delete(k);
    this._pendingRelease.push(tile.boundsBacking, tile.compFramesBacking, tile.manualBacking);
  }

  /**
   * Upload precomputed MZFT v3 feature AABBs (already encoded as ordered u32 with validFlag=2)
   * directly into GPU boundsBacking, completely bypassing GPU vertex reduction dispatches.
   */
  setPrecomputedFeatureBounds(
    tileKey: number | string,
    boundsWords: Uint32Array,
    overrideCompIndex?: number
  ): void {
    const tile = this._tiles.get(String(tileKey));
    if (tile === undefined || this._destroyed) {
      return;
    }
    const targetWords = tile.localCount * BOUNDS_WORDS_PER_FEATURE;
    const copyWords = Math.min(boundsWords.length, targetWords);
    let upload: Uint32Array;
    if (overrideCompIndex !== undefined || copyWords < targetWords) {
      upload = new Uint32Array(targetWords);
      for (let i = 0; i < tile.localCount; i++) {
        const dst = i * BOUNDS_WORDS_PER_FEATURE;
        if (dst + BOUNDS_WORDS_PER_FEATURE <= copyWords) {
          upload[dst] = boundsWords[dst]!;
          upload[dst + 1] = boundsWords[dst + 1]!;
          upload[dst + 2] = boundsWords[dst + 2]!;
          upload[dst + 3] = boundsWords[dst + 3]!;
          upload[dst + 4] = boundsWords[dst + 4]!;
          upload[dst + 5] = boundsWords[dst + 5]!;
          const validFlag = boundsWords[dst + 7]!;
          upload[dst + 6] =
            overrideCompIndex !== undefined && validFlag !== 0
              ? overrideCompIndex >>> 0
              : boundsWords[dst + 6]!;
          upload[dst + 7] = validFlag;
        } else {
          upload[dst] = 0xffffffff;
          upload[dst + 1] = 0xffffffff;
          upload[dst + 2] = 0xffffffff;
          upload[dst + 3] = 0;
          upload[dst + 4] = 0;
          upload[dst + 5] = 0;
          upload[dst + 6] = 0xffffffff;
          upload[dst + 7] = 0;
        }
      }
    } else {
      upload = boundsWords.subarray(0, targetWords);
    }
    this._backend.device.queue.writeBuffer(
      tile.boundsBacking.resource.resource!,
      0,
      upload.buffer,
      upload.byteOffset,
      targetWords * 4
    );
    tile.boundsInitialized = true;
    tile.boundsLockedPrecomputed = true;
    tile.pendingReduce.length = 0;
    tile.needsCompute = true;
    tile.forceBothParities = true;
  }

  /** Queue newly bound resident clusters for GPU AABB/centroid reduction (runs once per page bind). */
  enqueueBoundClusters(tileKey: number | string, clusters: readonly PendingReduceEntry[]): void {
    const tile = this._tiles.get(String(tileKey));
    if (tile === undefined || tile.boundsLockedPrecomputed || clusters.length === 0) {
      return;
    }
    for (let i = 0; i < clusters.length; i++) {
      tile.pendingReduce.push(clusters[i]!);
    }
    if (!tile.hasWrittenOnce) {
      tile.needsCompute = true;
    } else {
      tile.needsStreamingRefresh = true;
    }
  }

  /** Upload sparse manual per-feature transform overrides (matrix or TRS) for one tile. */
  setManualOverrides(
    tileKey: number | string,
    overrides: ReadonlyMap<number, NormalizedModelFeatureTransform>
  ): void {
    const k = String(tileKey);
    const tile = this._tiles.get(k);
    if (tile === undefined) {
      return;
    }
    if (overrides.size === 0) {
      if (tile.hasManualOverrides) {
        const nextManual = this._alloc(
          `nanite feature manual empty m${k}`,
          16,
          GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
        );
        this._pendingRelease.push(tile.manualBacking);
        tile.manualBacking = nextManual;
        tile.hasManualOverrides = false;
        tile.needsCompute = true;
      }
      return;
    }
    const localCount = tile.localCount;
    const totalWords = localCount + overrides.size * MANUAL_RECORD_WORDS;
    const words = new Uint32Array(totalWords);
    const floats = new Float32Array(words.buffer);
    let cursor = localCount;
    for (const [localId, tr] of overrides) {
      if (localId < 0 || localId >= localCount) {
        continue;
      }
      words[localId] = cursor >>> 0;
      if (tr.kind === 'matrix') {
        words[cursor] = 0;
        words[cursor + 1] = 0;
        for (let i = 0; i < 12; i++) {
          floats[cursor + 4 + i] = tr.rows[i]!;
        }
      } else {
        words[cursor] = 1;
        words[cursor + 1] = tr.pivot !== undefined ? 1 : 0;
        floats[cursor + 4] = tr.translation[0];
        floats[cursor + 5] = tr.translation[1];
        floats[cursor + 6] = tr.translation[2];
        floats[cursor + 7] = tr.rotation[0];
        floats[cursor + 8] = tr.rotation[1];
        floats[cursor + 9] = tr.rotation[2];
        floats[cursor + 10] = tr.scale[0];
        floats[cursor + 11] = tr.scale[1];
        floats[cursor + 12] = tr.scale[2];
        if (tr.pivot !== undefined) {
          floats[cursor + 13] = tr.pivot[0];
          floats[cursor + 14] = tr.pivot[1];
          floats[cursor + 15] = tr.pivot[2];
        }
      }
      cursor += MANUAL_RECORD_WORDS;
    }
    const nextManual = this._alloc(
      `nanite feature manual m${k}`,
      totalWords * 4,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    this._backend.device.queue.writeBuffer(nextManual.resource.resource!, 0, words);
    this._pendingRelease.push(tile.manualBacking);
    tile.manualBacking = nextManual;
    tile.hasManualOverrides = true;
    tile.needsCompute = true;
  }

  /** Mark all active tiles dirty (e.g. when explode parameters change). */
  markAllDirty(): void {
    for (const tile of this._tiles.values()) {
      tile.needsCompute = true;
    }
  }

  /**
   * Encode GPU bounds reduction (on-demand) and GPU per-feature matrix calculation into `pool.buffer`.
   * Returns true if any matrix changed this frame (so callers invalidate static visibility reuse).
   */
  encode(
    encoder: GPUCommandEncoder,
    pool: NaniteFeatureStylePool,
    pagePool: NanitePagePool,
    explode: NormalizedModelExplodeOptions | undefined,
    explodeOriginEcef: readonly [number, number, number],
    explodeUpEcef: readonly [number, number, number],
    layerHeightScale = 180.0
  ): boolean {
    if (this._destroyed || this._tiles.size === 0) {
      return false;
    }
    const device = this._backend.device;
    const banks = pagePool.banks;
    if (banks.length === 0) {
      return false;
    }

    const poolGrew = pool.growRevision !== this._lastPoolGrowRev;
    if (poolGrew) {
      this._lastPoolGrowRev = pool.growRevision;
      for (const tile of this._tiles.values()) {
        tile.needsCompute = true;
        tile.forceBothParities = true;
      }
    }

    const safeLayerScale = Math.max(0.5, layerHeightScale);
    const explodeEnabled = explode !== undefined && explode.enabled;
    const explodeMode = explodeEnabled ? explode.mode : '';
    const explodeProgress = explodeEnabled ? explode.progress : 0;
    const explodeRadius = explodeEnabled ? explode.radius : 0;
    const explodeSpin = explodeEnabled ? explode.spin : 0;
    const explodeScale = explodeEnabled ? explode.scale : 1;
    const explodeIds = explodeEnabled ? explode.modelIds : undefined;
    let explodeChanged =
      !this._hasExplodeSnapshot ||
      explodeEnabled !== this._lastExplodeEnabled ||
      explodeMode !== this._lastExplodeMode ||
      explodeProgress !== this._lastExplodeProgress ||
      explodeRadius !== this._lastExplodeRadius ||
      explodeSpin !== this._lastExplodeSpin ||
      explodeScale !== this._lastExplodeScale ||
      safeLayerScale !== this._lastLayerScale ||
      explodeOriginEcef[0] !== this._lastExplodeOriginX ||
      explodeOriginEcef[1] !== this._lastExplodeOriginY ||
      explodeOriginEcef[2] !== this._lastExplodeOriginZ;
    if (!explodeChanged && explodeIds !== this._lastExplodeModelIds) {
      if (
        explodeIds === undefined ||
        this._lastExplodeModelIds === undefined ||
        explodeIds.length !== this._lastExplodeModelIds.length
      ) {
        explodeChanged = true;
      } else {
        for (let i = 0; i < explodeIds.length; i++) {
          if (explodeIds[i] !== this._lastExplodeModelIds[i]) {
            explodeChanged = true;
            break;
          }
        }
      }
    }
    if (explodeChanged) {
      this._hasExplodeSnapshot = true;
      this._lastExplodeEnabled = explodeEnabled;
      this._lastExplodeMode = explodeMode;
      this._lastExplodeProgress = explodeProgress;
      this._lastExplodeRadius = explodeRadius;
      this._lastExplodeSpin = explodeSpin;
      this._lastExplodeScale = explodeScale;
      this._lastLayerScale = safeLayerScale;
      this._lastExplodeOriginX = explodeOriginEcef[0];
      this._lastExplodeOriginY = explodeOriginEcef[1];
      this._lastExplodeOriginZ = explodeOriginEcef[2];
      this._lastExplodeModelIds = explodeIds === undefined ? undefined : explodeIds.slice();
      for (const tile of this._tiles.values()) {
        tile.needsCompute = true;
      }
    }

    // 1. Update component frames if explode origin or up vector changed (exact numeric check, zero strings).
    for (const tile of this._tiles.values()) {
      if (
        !tile.compFramesUploaded ||
        tile.lastOriginX !== explodeOriginEcef[0] ||
        tile.lastOriginY !== explodeOriginEcef[1] ||
        tile.lastOriginZ !== explodeOriginEcef[2] ||
        tile.lastUpX !== explodeUpEcef[0] ||
        tile.lastUpY !== explodeUpEcef[1] ||
        tile.lastUpZ !== explodeUpEcef[2]
      ) {
        this._uploadComponentFrames(tile, explodeOriginEcef, explodeUpEcef);
        tile.compFramesUploaded = true;
        tile.lastOriginX = explodeOriginEcef[0];
        tile.lastOriginY = explodeOriginEcef[1];
        tile.lastOriginZ = explodeOriginEcef[2];
        tile.lastUpX = explodeUpEcef[0];
        tile.lastUpY = explodeUpEcef[1];
        tile.lastUpZ = explodeUpEcef[2];
        tile.needsCompute = true;
      }
    }

    const reduceCommits: PendingTransformCommit['reduceCommits'] = [];
    const computeCommits: PendingTransformCommit['computeCommits'] = [];

    // 2. On-demand GPU bounds init & reduction for newly bound live MZFT clusters (transactional, unbounded slices).
    const reduceJobs: {
      tile: TileGpuTransformState;
      didInit: boolean;
      rawCount: number;
      clusters: PendingReduceEntry[];
    }[] = [];
    let totalClusters = 0;
    for (const tile of this._tiles.values()) {
      if (!tile.boundsInitialized || tile.pendingReduce.length > 0) {
        const rawCount = tile.pendingReduce.length;
        const liveClusters: PendingReduceEntry[] = [];
        for (let i = 0; i < rawCount; i++) {
          const c = tile.pendingReduce[i]!;
          if (c.ownerHandle === undefined || pagePool.isPageAlive(c.ownerHandle)) {
            liveClusters.push(c);
          }
        }
        reduceJobs.push({
          tile,
          didInit: !tile.boundsInitialized,
          rawCount,
          clusters: liveClusters,
        });
        totalClusters += liveClusters.length;
      }
    }

    if (reduceJobs.length > 0) {
      if (totalClusters > this._clusterListCapacity) {
        let nextCap = this._clusterListCapacity;
        while (nextCap < totalClusters) {
          nextCap *= 2;
        }
        const nextListBacking = this._alloc(
          'nanite feature reduce cluster list',
          nextCap * 16,
          GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
        );
        this._pendingRelease.push(this._clusterListBacking);
        this._clusterListBacking = nextListBacking;
        this._clusterListCapacity = nextCap;
      }

      const listWords = new Uint32Array(Math.max(4, totalClusters * 4));
      let listCursor = 0;
      const sliceMeta: {
        tile: TileGpuTransformState;
        op: 'init' | 'reduce' | 'lock';
        bankIndex: number;
        itemStart: number;
        itemCount: number;
      }[] = [];

      for (const job of reduceJobs) {
        if (job.didInit) {
          sliceMeta.push({
            tile: job.tile,
            op: 'init',
            bankIndex: 0,
            itemStart: 0,
            itemCount: 0,
          });
        }
        if (job.clusters.length > 0) {
          const itemStart = listCursor;
          const bankUsed = new Uint8Array(banks.length);
          let unknownBank = false;
          let lastHandle: ResidentPageHandle | undefined;
          let lastHandleHasAll = false;
          for (const c of job.clusters) {
            listWords[listCursor * 4] = c.clusterSlot >>> 0;
            listWords[listCursor * 4 + 1] = c.compIndex >>> 0;
            listCursor++;
            if (!unknownBank) {
              const h = c.ownerHandle;
              if (h === undefined) {
                unknownBank = true;
              } else if (h !== lastHandle) {
                lastHandle = h;
                lastHandleHasAll = h.clusters.length === 0;
                if (lastHandleHasAll) {
                  unknownBank = true;
                } else {
                  for (let k = 0; k < h.clusters.length; k++) {
                    const bk = h.clusters[k]!.bank;
                    if (bk >= 0 && bk < banks.length) {
                      bankUsed[bk] = 1;
                    }
                  }
                }
              }
            }
          }
          for (let b = 0; b < banks.length; b++) {
            if (!unknownBank && bankUsed[b] === 0) {
              continue;
            }
            sliceMeta.push({
              tile: job.tile,
              op: 'reduce',
              bankIndex: b,
              itemStart,
              itemCount: job.clusters.length,
            });
          }
          sliceMeta.push({
            tile: job.tile,
            op: 'lock',
            bankIndex: 0,
            itemStart: 0,
            itemCount: 0,
          });
        }
        reduceCommits.push({
          tile: job.tile,
          didInit: job.didInit,
          consumedCount: job.rawCount,
        });
      }

      if (sliceMeta.length > this._reduceUniformCapacity) {
        let nextCap = this._reduceUniformCapacity;
        while (nextCap < sliceMeta.length) {
          nextCap *= 2;
        }
        const nextUniformBacking = this._alloc(
          'nanite feature reduce uniforms',
          nextCap * UNIFORM_STRIDE,
          GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        );
        this._pendingRelease.push(this._reduceUniformBacking);
        this._reduceUniformBacking = nextUniformBacking;
        this._reduceUniformCapacity = nextCap;
        this._reduceUniformWords = new Uint32Array((nextCap * UNIFORM_STRIDE) / 4);
      }

      if (totalClusters > 0) {
        device.queue.writeBuffer(this._clusterListBacking.resource.resource!, 0, listWords, 0, listCursor * 4);
      }

      const strideWords = UNIFORM_STRIDE / 4;
      for (let i = 0; i < sliceMeta.length; i++) {
        const s = sliceMeta[i]!;
        const w = i * strideWords;
        this._reduceUniformWords[w] = s.op === 'reduce' ? s.itemCount >>> 0 : 0;
        this._reduceUniformWords[w + 1] = s.tile.localCount >>> 0;
        this._reduceUniformWords[w + 2] = s.bankIndex >>> 0;
        this._reduceUniformWords[w + 3] = s.op === 'reduce' ? s.itemStart >>> 0 : 0;
      }
      if (sliceMeta.length > 0) {
        device.queue.writeBuffer(
          this._reduceUniformBacking.resource.resource!,
          0,
          this._reduceUniformWords,
          0,
          sliceMeta.length * strideWords
        );
        const pass = encoder.beginComputePass({ label: 'nanite.featureBoundsReduce' });
        for (let i = 0; i < sliceMeta.length; i++) {
          const s = sliceMeta[i]!;
          const bg = device.createBindGroup({
            layout: this._reduceLayout.layout,
            entries: [
              {
                binding: 0,
                resource: { buffer: this._reduceUniformBacking.resource.resource!, offset: 0, size: 16 },
              },
              { binding: 1, resource: { buffer: pagePool.clusterDirectoryBuffer } },
              { binding: 2, resource: { buffer: banks[s.bankIndex]!.buffer } },
              { binding: 3, resource: { buffer: pool.buffer } },
              { binding: 4, resource: { buffer: this._clusterListBacking.resource.resource! } },
              { binding: 5, resource: { buffer: s.tile.boundsBacking.resource.resource! } },
            ],
          });
          pass.setPipeline(
            s.op === 'init'
              ? this._initBoundsPipeline.pipeline!
              : s.op === 'lock'
                ? this._lockBoundsPipeline.pipeline!
                : this._reduceBoundsPipeline.pipeline!
          );
          pass.setBindGroup(0, bg, [i * UNIFORM_STRIDE]);
          if (s.op === 'init' || s.op === 'lock') {
            pass.dispatchWorkgroups(Math.ceil(s.tile.localCount / 64), 1, 1);
          } else if (s.itemCount > 0) {
            pass.dispatchWorkgroups(Math.ceil(s.itemCount / 64), 1, 1);
          }
        }
        pass.end();
      }
    }

    // 3. Encode GPU per-feature matrix compute pass for ALL dirty/streaming/settling tiles (unbounded, transactional).
    const computeTiles: { tile: TileGpuTransformState; kind: 'change' | 'stream' | 'settle' }[] = [];
    for (const tile of this._tiles.values()) {
      if (tile.needsCompute) {
        computeTiles.push({ tile, kind: 'change' });
      } else if (tile.needsStreamingRefresh) {
        computeTiles.push({ tile, kind: 'stream' });
      } else if (tile.stalePrev) {
        computeTiles.push({ tile, kind: 'settle' });
      }
    }
    if (computeTiles.length === 0) {
      this._pendingCommit = reduceCommits.length > 0 ? { reduceCommits, computeCommits } : undefined;
      return false;
    }

    if (computeTiles.length > this._computeUniformCapacity) {
      let nextCap = this._computeUniformCapacity;
      while (nextCap < computeTiles.length) {
        nextCap *= 2;
      }
      const nextUniformBacking = this._alloc(
        'nanite feature transform uniforms',
        nextCap * UNIFORM_STRIDE,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      this._pendingRelease.push(this._computeUniformBacking);
      this._computeUniformBacking = nextUniformBacking;
      this._computeUniformCapacity = nextCap;
      this._computeUniformWords = new Uint32Array((nextCap * UNIFORM_STRIDE) / 4);
      this._computeUniformFloats = new Float32Array(this._computeUniformWords.buffer);
    }

    const strideWords = UNIFORM_STRIDE / 4;
    const explodeActive = explode !== undefined && explode.enabled;
    const modeIdx = explodeActive ? explodeModeIndex(explode.mode) : 0;
    const progress = explodeActive ? explode.progress : 0;
    const radius = explodeActive ? explode.radius : 0;
    const spin = explodeActive ? explode.spin : 0;
    const targetScale = explodeActive ? explode.scale : 1;

    let anyVisualChange = poolGrew;
    for (let i = 0; i < computeTiles.length; i++) {
      const { tile, kind } = computeTiles[i]!;
      const tileExplodes =
        explodeActive && (explode.modelIds === undefined || explode.modelIds.includes(tile.modelId));
      const writeBoth = tile.forceBothParities || !tile.hasWrittenOnce || kind !== 'change';
      const writeParity: 0 | 1 = writeBoth ? 0 : tile.writeParity === 0 ? 1 : 0;
      const prevValid = writeBoth ? 1 : tile.hasWrittenOnce ? 1 : 0;
      const boundsReady = tile.boundsInitialized || reduceCommits.some((r) => r.tile === tile && r.didInit);

      const flags =
        (writeParity & 1) |
        ((prevValid & 1) << 1) |
        (writeBoth ? 4 : 0) |
        (tileExplodes ? 8 : 0) |
        ((modeIdx & 3) << 4);

      const w = i * strideWords;
      this._computeUniformWords[w] = tile.localCount >>> 0;
      this._computeUniformWords[w + 1] = tile.headerWordOffset >>> 0;
      this._computeUniformWords[w + 2] = tile.transformTableWordOffset >>> 0;
      this._computeUniformWords[w + 3] = flags >>> 0;
      this._computeUniformFloats[w + 4] = tileExplodes ? progress : 0;
      this._computeUniformFloats[w + 5] = tileExplodes ? radius : 0;
      this._computeUniformFloats[w + 6] = tileExplodes ? spin : 0;
      this._computeUniformFloats[w + 7] = tileExplodes ? targetScale : 1;
      this._computeUniformWords[w + 8] = tile.modelId >>> 0;
      this._computeUniformWords[w + 9] = tile.hasManualOverrides ? 1 : 0;
      this._computeUniformWords[w + 10] = (tile.maxComponentIndex + 1) >>> 0;
      this._computeUniformWords[w + 11] = boundsReady ? 1 : 0;
      this._computeUniformFloats[w + 12] = 0;
      this._computeUniformFloats[w + 13] = 0;
      this._computeUniformFloats[w + 14] = 0;
      this._computeUniformFloats[w + 15] = safeLayerScale;

      if (kind === 'change') {
        anyVisualChange = true;
      }
      computeCommits.push({
        tile,
        nextWriteParity: writeParity,
        nextHasWrittenOnce: true,
        nextForceBothParities: false,
        nextNeedsStreamingRefresh: false,
        nextNeedsCompute: kind === 'change' ? false : tile.needsCompute,
        nextStalePrev: kind === 'change' ? !writeBoth : false,
      });
    }

    const computeUniformBuf = this._computeUniformBacking.resource.resource!;
    device.queue.writeBuffer(
      computeUniformBuf,
      0,
      this._computeUniformWords,
      0,
      computeTiles.length * strideWords
    );

    const pass = encoder.beginComputePass({ label: 'nanite.featureTransformCompute' });
    pass.setPipeline(this._computeTransformsPipeline.pipeline!);
    const poolBuf = pool.buffer;
    for (let i = 0; i < computeTiles.length; i++) {
      const { tile } = computeTiles[i]!;
      const manualBuf = tile.manualBacking.resource.resource!;
      if (
        tile.computeBindGroup === undefined ||
        tile.cachedPoolBuffer !== poolBuf ||
        tile.cachedManualBuffer !== manualBuf ||
        tile.cachedUniformBuffer !== computeUniformBuf
      ) {
        tile.computeBindGroup = device.createBindGroup({
          layout: this._computeLayout.layout,
          entries: [
            {
              binding: 0,
              resource: { buffer: computeUniformBuf, offset: 0, size: 64 },
            },
            { binding: 1, resource: { buffer: tile.boundsBacking.resource.resource! } },
            { binding: 2, resource: { buffer: tile.compFramesBacking.resource.resource! } },
            { binding: 3, resource: { buffer: manualBuf } },
            { binding: 4, resource: { buffer: poolBuf } },
          ],
        });
        tile.cachedPoolBuffer = poolBuf;
        tile.cachedManualBuffer = manualBuf;
        tile.cachedUniformBuffer = computeUniformBuf;
      }
      pass.setBindGroup(0, tile.computeBindGroup, [i * UNIFORM_STRIDE]);
      pass.dispatchWorkgroups(Math.ceil(tile.localCount / 64), 1, 1);
    }
    pass.end();
    this._pendingCommit = { reduceCommits, computeCommits };
    return anyVisualChange;
  }

  /** Commit or roll back encoded parity/reduction state once frame submission settles. */
  settle(submitted = true): void {
    const commit = this._pendingCommit;
    this._pendingCommit = undefined;
    if (submitted && commit !== undefined) {
      for (const r of commit.reduceCommits) {
        if (r.didInit) {
          r.tile.boundsInitialized = true;
        }
        if (r.consumedCount > 0) {
          r.tile.pendingReduce.splice(0, Math.min(r.consumedCount, r.tile.pendingReduce.length));
        }
      }
      for (const c of commit.computeCommits) {
        c.tile.writeParity = c.nextWriteParity;
        c.tile.hasWrittenOnce = c.nextHasWrittenOnce;
        c.tile.forceBothParities = c.nextForceBothParities;
        c.tile.needsStreamingRefresh = c.nextNeedsStreamingRefresh;
        c.tile.needsCompute = c.nextNeedsCompute;
        c.tile.stalePrev = c.nextStalePrev;
      }
    }
    if ((submitted || this._destroyed) && this._pendingRelease.length > 0) {
      for (const backing of this._pendingRelease) {
        this._manager.releaseBacking(backing);
      }
      this._pendingRelease.length = 0;
    }
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (const tile of this._tiles.values()) {
      this._pendingRelease.push(tile.boundsBacking, tile.compFramesBacking, tile.manualBacking);
    }
    this._tiles.clear();
    if (this._reduceUniformBacking !== undefined) {
      this._pendingRelease.push(this._reduceUniformBacking);
    }
    if (this._computeUniformBacking !== undefined) {
      this._pendingRelease.push(this._computeUniformBacking);
    }
    if (this._clusterListBacking !== undefined) {
      this._pendingRelease.push(this._clusterListBacking);
    }
    this.settle();
    for (const p of this._pipelines) {
      this._backend.pipelineCompiler.release(p);
    }
    this._pipelines.length = 0;
    for (const m of this._modules) {
      this._backend.shaderCompiler.release(m);
    }
    this._modules.length = 0;
  }

  private _uploadComponentFrames(
    tile: TileGpuTransformState,
    originEcef: readonly [number, number, number],
    upEcef: readonly [number, number, number]
  ): void {
    const slots = Math.max(1, tile.maxComponentIndex + 1);
    const data = new Float32Array(slots * COMP_FRAME_FLOATS);
    const origin = Cartesian3.fromElements(originEcef[0], originEcef[1], originEcef[2], this._tmpOrigin);
    const upLenRaw = Math.hypot(upEcef[0], upEcef[1], upEcef[2]);
    const ux = upLenRaw > 1e-9 ? upEcef[0] / upLenRaw : 0;
    const uy = upLenRaw > 1e-9 ? upEcef[1] / upLenRaw : 0;
    const uz = upLenRaw > 1e-9 ? upEcef[2] / upLenRaw : 1;

    // Default all slots to identity M, identity invM, and normalized world up vector.
    for (let i = 0; i < slots; i++) {
      const b = i * COMP_FRAME_FLOATS;
      data[b + 4] = ux;
      data[b + 5] = uy;
      data[b + 6] = uz;
      // M = I (columns 0,1,2)
      data[b + 8] = 1;
      data[b + 13] = 1;
      data[b + 18] = 1;
      // invM = I (rows 0,1,2)
      data[b + 20] = 1;
      data[b + 25] = 1;
      data[b + 30] = 1;
    }
    for (const c of tile.components) {
      const m = c.modelMatrix;
      Matrix4.getTranslation(m, this._tmpAnchor);
      Matrix4.getMatrix3(m, this._tmpMat3);
      Cartesian3.subtract(this._tmpAnchor, origin, this._tmpDelta);
      let invOk = true;
      try {
        Matrix3.inverse(this._tmpMat3, this._tmpInvMat3);
      } catch {
        invOk = false;
      }
      const base = c.component * COMP_FRAME_FLOATS;
      // vec4f[0]: anchor - explodeOrigin in world meters (computed in Float64 before narrowing to f32).
      data[base] = this._tmpDelta.x;
      data[base + 1] = this._tmpDelta.y;
      data[base + 2] = this._tmpDelta.z;
      data[base + 3] = 0;
      // vec4f[1]: unit upWorld.
      data[base + 4] = ux;
      data[base + 5] = uy;
      data[base + 6] = uz;
      data[base + 7] = 0;
      if (invOk) {
        // Cesium Matrix3 is column-major: col0=[0,1,2], col1=[3,4,5], col2=[6,7,8].
        data[base + 8] = this._tmpMat3[0]!;
        data[base + 9] = this._tmpMat3[1]!;
        data[base + 10] = this._tmpMat3[2]!;
        data[base + 11] = 0;
        data[base + 12] = this._tmpMat3[3]!;
        data[base + 13] = this._tmpMat3[4]!;
        data[base + 14] = this._tmpMat3[5]!;
        data[base + 15] = 0;
        data[base + 16] = this._tmpMat3[6]!;
        data[base + 17] = this._tmpMat3[7]!;
        data[base + 18] = this._tmpMat3[8]!;
        data[base + 19] = 0;
        // invM stored row-major: row0=[0,3,6], row1=[1,4,7], row2=[2,5,8].
        data[base + 20] = this._tmpInvMat3[0]!;
        data[base + 21] = this._tmpInvMat3[3]!;
        data[base + 22] = this._tmpInvMat3[6]!;
        data[base + 23] = 0;
        data[base + 24] = this._tmpInvMat3[1]!;
        data[base + 25] = this._tmpInvMat3[4]!;
        data[base + 26] = this._tmpInvMat3[7]!;
        data[base + 27] = 0;
        data[base + 28] = this._tmpInvMat3[2]!;
        data[base + 29] = this._tmpInvMat3[5]!;
        data[base + 30] = this._tmpInvMat3[8]!;
        data[base + 31] = 0;
      }
    }
    this._backend.device.queue.writeBuffer(tile.compFramesBacking.resource.resource!, 0, data);
  }

  private _alloc(label: string, size: number, usage: GPUBufferUsageFlags): ManagedBufferBacking {
    const res = this._manager.tryCreateBacking({ label, size: Math.max(16, size), usage });
    if ('reason' in res) {
      throw new RangeError(`NaniteFeatureTransformPass backing rejected (${label}): ${res.reason}`, {
        cause: res,
      });
    }
    return res;
  }
}
