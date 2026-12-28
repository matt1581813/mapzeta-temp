import type { Matrix4 } from '@cesium/core';
import type {
  FeatureTransformProgramPatch,
  FeatureTransformProgramRuntimeSnapshot,
  FeatureTransformSleepState,
  NormalizedFeatureBoundsPolicy,
  NormalizedFeatureTransformProgramOptions,
} from '../../../../shared/protocol/FeatureTransformProgramProtocol.js';
import type {
  NormalizedModelExplodeOptions,
  NormalizedModelFeatureTransform,
} from '../../../../shared/protocol/ModelStyleProtocol.js';
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { GpuBufferManager, ManagedBufferBacking } from '../../../gpu/buffers/GpuBufferManager.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import {
  ComponentFramePacker,
  createCustomComputeBindGroupLayout,
  createCustomStatefulBindGroupLayout,
  CustomTransformProgramController,
  explodeModeIndex,
  ExplodeSnapshotTracker,
  packManualFeatureOverrides,
  type PendingStatefulProgramCommit,
} from '../../featureTransform/CustomTransformProgramController.js';
import type { NaniteFeatureStylePool } from './NaniteFeatureStylePool.js';
import {
  NaniteNodeBoundsRefitPass,
  type NaniteRefitResourceRegistration,
  type StoredRefitResource,
  type TileRefitHostState,
} from './NaniteNodeBoundsRefitPass.js';
import type { NanitePagePool, ResidentPageHandle } from './NanitePagePool.js';
import type { NaniteSceneTable } from './NaniteSceneTable.js';
import featureTransformMathCode from '../../../gpu/shaderLibrary/featureTransformMath.wgsl';
import pcgHashCode from '../../../gpu/shaderLibrary/pcgHash.wgsl';
import clusterAbiCode from './shaders/common/naniteClusterAbi.wgsl';
import clusterDecodeCode from './shaders/common/naniteClusterDecode.wgsl';
import boundsReduceCode from './shaders/naniteFeatureBoundsReduce.wgsl';
import featureStyleCode from './shaders/naniteFeatureStyle.wgsl';
import transformComputeCode from './shaders/naniteFeatureTransformCompute.wgsl';

export type { NaniteRefitResourceRegistration } from './NaniteNodeBoundsRefitPass.js';

const STAGE_COMPUTE = 4;
const UNIFORM_STRIDE = 256;
const INITIAL_COMPUTE_SLICE_CAPACITY = 128;
const INITIAL_REDUCE_SLICE_CAPACITY = 256;
const BOUNDS_WORDS_PER_FEATURE = 8;
const COMP_FRAME_FLOATS = 32;

interface PendingStatefulTileCommit {
  readonly tile: TileGpuTransformState;
  readonly nextStateInitialized: boolean;
  readonly nextStateReadSlot: 0 | 1;
  readonly nextWriteParity: 0 | 1;
  readonly nextHasWrittenOnce: boolean;
  readonly nextForceBothParities: boolean;
  readonly nextStalePrev: boolean;
  readonly nextNeedsStatefulRepair: boolean;
  readonly nextNeedsCompute: boolean;
  readonly nextNeedsStreamingRefresh: boolean;
}

interface PendingReduceEntry {
  readonly clusterSlot: number;
  readonly compIndex: number;
  readonly ownerHandle?: ResidentPageHandle | undefined;
}

interface PendingReduceCommit {
  readonly tile: TileGpuTransformState;
  readonly didInit: boolean;
  readonly consumedCount: number;
}

interface PendingComputeCommit {
  readonly tile: TileGpuTransformState;
  readonly nextWriteParity: 0 | 1;
  readonly nextHasWrittenOnce: boolean;
  readonly nextForceBothParities: boolean;
  readonly nextNeedsStreamingRefresh: boolean;
  readonly nextNeedsCompute: boolean;
  readonly nextStalePrev: boolean;
}

export interface NaniteComponentFrameInput {
  readonly component: number;
  readonly modelMatrix: Matrix4;
  readonly materialClass?: number | undefined;
}

export interface NaniteTileTransformRegistration {
  readonly key?: number | string | undefined;
  readonly modelId: number;
  readonly localCount: number;
  readonly headerWordOffset: number;
  readonly transformTableWordOffset: number;
  readonly components: readonly NaniteComponentFrameInput[];
}

interface TileGpuTransformState extends TileRefitHostState {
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
  customComputeBindGroup?: GPUBindGroup | undefined;
  cachedCustomPoolBuffer?: GPUBuffer | undefined;
  cachedCustomManualBuffer?: GPUBuffer | undefined;
  cachedCustomUniformBuffer?: GPUBuffer | undefined;
  cachedCustomUserUniformBuffer?: GPUBuffer | undefined;
  cachedCustomPipeline?: GPUComputePipeline | undefined;
  // Stateful per-feature persistent State A/B double-buffer + 16B atomic header
  stateBacking?: ManagedBufferBacking | undefined;
  stateVec4s: number;
  stateInitialized: boolean;
  stateReadSlot: 0 | 1;
  needsStatefulRepair: boolean;
  cachedCustomStateBuffer?: GPUBuffer | undefined;
  cachedCustomSpawnBuffer?: GPUBuffer | undefined;
  // Optional GPU dynamic node bounds refit state (allocated only for MZFT v3 refit tiles)
  refitEdgeWidthBytes: 2 | 4;
  refitEdgesBacking?: ManagedBufferBacking | undefined;
  readonly refitResources: Map<number, StoredRefitResource>;
  refitLeafJobsBacking?: ManagedBufferBacking | undefined;
  refitLeafJobsCapWords: number;
  refitLeafJobCount: number;
  refitInternalJobsBacking?: ManagedBufferBacking | undefined;
  refitInternalJobsCapWords: number;
  refitInternalHeightSpans: { readonly start: number; readonly count: number }[];
  refitRootJobsBacking?: ManagedBufferBacking | undefined;
  refitRootJobsCapWords: number;
  refitRootJobCount: number;
  refitTopologyDirty: boolean;
  needsRefit: boolean;
  refitCurrParity: 0 | 1;
  refitHasCommitted: boolean;
  refitLeafBindGroup?: GPUBindGroup | undefined;
  cachedRefitLeafUniformBuf?: GPUBuffer | undefined;
  cachedRefitLeafStaticBuf?: GPUBuffer | undefined;
  cachedRefitLeafPoolBuf?: GPUBuffer | undefined;
  cachedRefitLeafJobsBuf?: GPUBuffer | undefined;
  cachedRefitLeafEdgesBuf?: GPUBuffer | undefined;
  cachedRefitLeafDynBuf?: GPUBuffer | undefined;
  refitInternalBindGroup?: GPUBindGroup | undefined;
  cachedRefitIntUniformBuf?: GPUBuffer | undefined;
  cachedRefitIntStaticBuf?: GPUBuffer | undefined;
  cachedRefitIntPoolBuf?: GPUBuffer | undefined;
  cachedRefitIntJobsBuf?: GPUBuffer | undefined;
  cachedRefitIntEdgesBuf?: GPUBuffer | undefined;
  cachedRefitIntDynBuf?: GPUBuffer | undefined;
  refitRootBindGroup?: GPUBindGroup | undefined;
  cachedRefitRootUniformBuf?: GPUBuffer | undefined;
  cachedRefitRootStaticBuf?: GPUBuffer | undefined;
  cachedRefitRootPoolBuf?: GPUBuffer | undefined;
  cachedRefitRootJobsBuf?: GPUBuffer | undefined;
  cachedRefitRootEdgesBuf?: GPUBuffer | undefined;
  cachedRefitRootDynBuf?: GPUBuffer | undefined;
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
  private _customComputeLayout!: BindGroupLayoutRecord;
  private _customStatefulLayout!: BindGroupLayoutRecord;
  private _initBoundsPipeline!: PipelineHandle<GPUComputePipeline>;
  private _reduceBoundsPipeline!: PipelineHandle<GPUComputePipeline>;
  private _lockBoundsPipeline!: PipelineHandle<GPUComputePipeline>;
  private _computeTransformsPipeline!: PipelineHandle<GPUComputePipeline>;
  private readonly _custom: CustomTransformProgramController<ManagedBufferBacking, TileGpuTransformState>;
  private readonly _refitPass: NaniteNodeBoundsRefitPass;
  private readonly _explodeTracker = new ExplodeSnapshotTracker();
  private readonly _framePacker = new ComponentFramePacker();

  private _reduceUniformBacking!: ManagedBufferBacking;
  private _computeUniformBacking!: ManagedBufferBacking;
  private _clusterListBacking!: ManagedBufferBacking;
  private _dummySpawnBacking!: ManagedBufferBacking;
  private _shatterSpawnBuffer: GPUBuffer | undefined;
  private _lastStatefulSubSteps = 0;
  private _lastStatefulStepTime = 0;
  private _lastStatefulDidStep = false;
  private _reduceUniformCapacity = INITIAL_REDUCE_SLICE_CAPACITY;
  private _computeUniformCapacity = INITIAL_COMPUTE_SLICE_CAPACITY;
  private _clusterListCapacity = 4096;

  private _reduceUniformWords = new Uint32Array((INITIAL_REDUCE_SLICE_CAPACITY * UNIFORM_STRIDE) / 4);
  private _computeUniformWords = new Uint32Array((INITIAL_COMPUTE_SLICE_CAPACITY * UNIFORM_STRIDE) / 4);
  private _computeUniformFloats = new Float32Array(this._computeUniformWords.buffer);
  private readonly _pendingRelease: ManagedBufferBacking[] = [];
  private readonly _pendingReduceCommits: PendingReduceCommit[] = [];
  private readonly _pendingComputeCommits: PendingComputeCommit[] = [];
  private readonly _pendingStatefulTileCommits: PendingStatefulTileCommit[] = [];
  private _pendingStatefulProgramCommit: PendingStatefulProgramCommit<ManagedBufferBacking> | undefined;
  private _pendingStatelessDispatchCount = 0;
  private readonly _scratchStatefulJobs: {
    tile: TileGpuTransformState;
    op: 'init' | 'step' | 'repair';
  }[] = [];
  private readonly _scratchStatefulStepTiles: TileGpuTransformState[] = [];
  private readonly _scratchReduceJobs: {
    tile: TileGpuTransformState;
    didInit: boolean;
    rawCount: number;
    clusters: PendingReduceEntry[];
  }[] = [];
  private readonly _scratchComputeTiles: {
    tile: TileGpuTransformState;
    kind: 'change' | 'stream' | 'settle';
  }[] = [];

  private readonly _tiles = new Map<string, TileGpuTransformState>();
  private _lastPoolGrowRev = -1;
  private _destroyed = false;

  private constructor(private readonly _backend: WebGPUBackend) {
    const manager = _backend.buffers;
    if (manager === undefined) {
      throw new Error('NaniteFeatureTransformPass requires an initialized Backend buffer manager.');
    }
    this._manager = manager;
    this._custom = new CustomTransformProgramController(
      _backend,
      {
        labelPrefix: 'nanite',
        createBuffer: (label, size, usage) => this._alloc(label, size, usage),
        unwrapBuffer: (backing) => backing.resource.resource!,
        queueRelease: (backing) => {
          this._pendingRelease.push(backing);
        },
        releaseImmediate: (backing) => {
          this._manager.releaseBacking(backing);
        },
      },
      'NaniteFeatureTransformPass'
    );
    this._refitPass = new NaniteNodeBoundsRefitPass(
      _backend,
      (label, size, usage) => this._alloc(label, size, usage),
      (backing) => {
        this._pendingRelease.push(backing);
      }
    );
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

  get hasActiveCustomProgram(): boolean {
    return this._custom.hasActiveProgram;
  }

  get customProgramBoundsPolicy(): NormalizedFeatureBoundsPolicy | undefined {
    return this._custom.boundsPolicy;
  }

  get customProgramOriginEcef(): readonly [number, number, number] | undefined {
    return this._custom.originEcef;
  }

  doesCustomProgramCoverModel(modelId: number): boolean {
    return this._custom.doesCoverModel(modelId);
  }

  /** Inspect live runtime state (sleep state, ticks, wakeRevision, active count, dispatch/refit counters). */
  inspectCustomProgram(programId = 0): FeatureTransformProgramRuntimeSnapshot | null {
    return this._custom.inspect(programId);
  }

  /**
   * Compile and activate a stateless or stateful custom WGSL FeatureTransformProgram atomically.
   * On validation or WGSL compilation error, throws FeatureTransformCompilationError while keeping any prior program intact.
   */
  async setCustomProgram(options: NormalizedFeatureTransformProgramOptions): Promise<void> {
    await this._custom.setProgram(
      this._customComputeLayout,
      this._customStatefulLayout,
      options,
      this._tiles,
      (tile, isStatefulMode) => {
        if (!isStatefulMode && tile.stateBacking !== undefined) {
          this._pendingRelease.push(tile.stateBacking);
          tile.stateBacking = undefined;
          tile.stateVec4s = 0;
        }
      }
    );
  }

  /** Patch active custom program uniforms, Float64 origin anchor, boundsPolicy, enabled/paused/wake/resetState without recompiling WGSL. */
  updateCustomProgram(patch: FeatureTransformProgramPatch): boolean {
    return this._custom.updateProgram(patch, this._tiles, {
      onDisableStatefulUnit: (tile) => {
        tile.forceBothParities = true;
      },
      onResetStatefulUnit: (tile) => {
        tile.forceBothParities = true;
      },
    });
  }

  /** Clear any active custom FeatureTransformProgram and restore identity / explode / manual matrices. */
  clearCustomProgram(): boolean {
    return this._custom.clearProgram(this._tiles, (tile) => {
      if (tile.stateBacking !== undefined) {
        this._pendingRelease.push(tile.stateBacking);
        tile.stateBacking = undefined;
        tile.stateVec4s = 0;
      }
      tile.forceBothParities = true;
    });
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

    this._customComputeLayout = await createCustomComputeBindGroupLayout(b);
    this._customStatefulLayout = await createCustomStatefulBindGroupLayout(b);

    const reducePl = await b.pipelineLayouts.getOrCreate([this._reduceLayout, empty, empty, empty]);
    const computePl = await b.pipelineLayouts.getOrCreate([this._computeLayout, empty, empty, empty]);

    const reduceMod = await b.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'naniteFeatureTransform.boundsReduce',
        stage: 'compute',
        entryPoints: ['initFeatureBounds', 'reduceFeatureBounds', 'lockFeatureBounds'],
        code: `${featureTransformMathCode}\n${clusterAbiCode}\n${clusterDecodeCode}\n${featureStyleCode}\n${boundsReduceCode}`,
      }),
    });
    this._modules.push(reduceMod);

    const computeMod = await b.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'naniteFeatureTransform.compute',
        stage: 'compute',
        entryPoints: ['computeFeatureTransforms'],
        code: `${pcgHashCode}\n${featureTransformMathCode}\n${transformComputeCode}`,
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

    await this._refitPass.prepare(empty);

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
    // 80B zero-capacity dummy shatter spawn queue (16B header + 64B slot) used when no GpuShatterPass is bound.
    this._dummySpawnBacking = this._alloc(
      'nanite feature shatter spawn dummy',
      80,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    this._backend.device.queue.writeBuffer(
      this._dummySpawnBacking.resource.resource!,
      0,
      new Uint32Array(20)
    );
  }

  /** Attach or detach an external GPU shatter spawn queue buffer written by stateful FeatureTransformPrograms. */
  setShatterSpawnBuffer(buffer: GPUBuffer | undefined): void {
    this._shatterSpawnBuffer = buffer;
  }

  /** Return live stateful GPU uniform buffer & stepping metadata for zero-copy GpuShatterPass synchronization. */
  getStatefulSimulationFrame():
    | {
        readonly programLabel: string;
        readonly uniformBuffer: GPUBuffer;
        readonly uniformByteLength: number;
        readonly timeSeconds: number;
        readonly fixedStepSeconds: number;
        readonly lastSubSteps: number;
        readonly didStepThisFrame: boolean;
        readonly originEcef: readonly [number, number, number] | undefined;
        readonly paused: boolean;
        readonly sleeping: boolean;
      }
    | undefined {
    const p = this._custom.program;
    if (p === undefined || p.mode !== 'stateful' || !p.enabled) {
      return undefined;
    }
    return {
      programLabel: p.id,
      uniformBuffer: p.uniformBuffer,
      uniformByteLength: p.uniformLayout.byteLength,
      timeSeconds: this._lastStatefulStepTime,
      fixedStepSeconds: p.fixedStepSeconds,
      lastSubSteps: this._lastStatefulSubSteps,
      didStepThisFrame: this._lastStatefulDidStep,
      originEcef: p.originEcef,
      paused: p.paused,
      sleeping: p.sleepState === 'sleeping',
    };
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
      // Double-capacity buffer: [0..localCount*8-1] = locked PivotBounds, [localCount*8..2*localCount*8-1] = unlocked CullBounds.
      boundsBacking = this._alloc(
        `nanite feature bounds m${tileKey}`,
        localCount * BOUNDS_WORDS_PER_FEATURE * 2 * 4,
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
      stateVec4s: 0,
      stateInitialized: false,
      stateReadSlot: 0,
      needsStatefulRepair: false,
      refitEdgeWidthBytes: 2,
      refitResources: new Map(),
      refitLeafJobsCapWords: 0,
      refitLeafJobCount: 0,
      refitInternalJobsCapWords: 0,
      refitInternalHeightSpans: [],
      refitRootJobsCapWords: 0,
      refitRootJobCount: 0,
      refitTopologyDirty: false,
      needsRefit: false,
      refitCurrParity: 0,
      refitHasCommitted: false,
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
    if (tile.stateBacking !== undefined) {
      this._pendingRelease.push(tile.stateBacking);
    }
    this._refitPass.queueTileRefitBuffersRelease(tile);
  }

  /** Upload a tile's packed leaf->feature refit edge table once (zero per-frame uploads). */
  setTileRefitEdges(tileKey: number | string, edgeWords: Uint32Array, edgeWidthBytes: 2 | 4): void {
    const tile = this._tiles.get(String(tileKey));
    if (tile === undefined || this._destroyed) {
      return;
    }
    this._refitPass.setTileRefitEdges(tile, edgeWords, edgeWidthBytes);
  }

  /** Register a fine resource for GPU bottom-up dynamic node AABB refit. */
  registerTileRefitResource(tileKey: number | string, reg: NaniteRefitResourceRegistration): void {
    const tile = this._tiles.get(String(tileKey));
    if (tile === undefined || this._destroyed) {
      return;
    }
    this._refitPass.registerTileRefitResource(tile, reg);
  }

  /** Remove a retired fine resource from a tile's GPU dynamic node AABB refit set. */
  unregisterTileRefitResource(tileKey: number | string, resourceSlot: number): void {
    const tile = this._tiles.get(String(tileKey));
    if (tile === undefined) {
      return;
    }
    this._refitPass.unregisterTileRefitResource(tile, resourceSlot);
  }

  /**
   * Upload precomputed MZFT v3 feature AABBs (already encoded as ordered u32 with validFlag=2)
   * directly into GPU boundsBacking, completely bypassing GPU vertex reduction dispatches.
   */
  setPrecomputedFeatureBounds(
    tileKey: number | string,
    boundsWords: Uint32Array,
    overrideCompIndex?: number,
    virtualAliases?: readonly {
      readonly sourceLocalId: number;
      readonly virtualLocalId: number;
      readonly compIndex: number;
    }[]
  ): void {
    const tile = this._tiles.get(String(tileKey));
    if (tile === undefined || this._destroyed) {
      return;
    }
    const targetWords = tile.localCount * BOUNDS_WORDS_PER_FEATURE;
    const copyWords = Math.min(boundsWords.length, targetWords);
    const hasAliases = virtualAliases !== undefined && virtualAliases.length > 0;
    let upload: Uint32Array;
    if (overrideCompIndex !== undefined || copyWords < targetWords || hasAliases) {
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
      if (hasAliases) {
        for (let a = 0; a < virtualAliases.length; a++) {
          const alias = virtualAliases[a]!;
          const src = alias.sourceLocalId * BOUNDS_WORDS_PER_FEATURE;
          const dst = alias.virtualLocalId * BOUNDS_WORDS_PER_FEATURE;
          if (
            src + BOUNDS_WORDS_PER_FEATURE <= boundsWords.length &&
            dst + BOUNDS_WORDS_PER_FEATURE <= targetWords
          ) {
            upload[dst] = boundsWords[src]!;
            upload[dst + 1] = boundsWords[src + 1]!;
            upload[dst + 2] = boundsWords[src + 2]!;
            upload[dst + 3] = boundsWords[src + 3]!;
            upload[dst + 4] = boundsWords[src + 4]!;
            upload[dst + 5] = boundsWords[src + 5]!;
            const validFlag = boundsWords[src + 7]!;
            upload[dst + 6] = validFlag !== 0 ? alias.compIndex >>> 0 : 0xffffffff;
            upload[dst + 7] = validFlag;
          }
        }
      }
    } else {
      upload = boundsWords.subarray(0, targetWords);
    }
    const boundsBuf = tile.boundsBacking.resource.resource!;
    const halfBytes = targetWords * 4;
    // Populate both PivotBounds (first half) and CullBounds (second half) from full-detail precomputed MZFB v1 AABBs.
    this._backend.device.queue.writeBuffer(
      boundsBuf,
      0,
      upload.buffer,
      upload.byteOffset,
      halfBytes
    );
    this._backend.device.queue.writeBuffer(
      boundsBuf,
      halfBytes,
      upload.buffer,
      upload.byteOffset,
      halfBytes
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
    const words = packManualFeatureOverrides(tile.localCount, overrides);
    const nextManual = this._alloc(
      `nanite feature manual m${k}`,
      words.byteLength,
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
    layerHeightScale = 180.0,
    scene?: NaniteSceneTable,
    nowMs = performance.now()
  ): boolean {
    if (this._destroyed || this._tiles.size === 0) {
      return false;
    }
    const device = this._backend.device;
    const banks = pagePool.banks;
    if (banks.length === 0) {
      return false;
    }

    const customProg = this._custom.program;
    const activeCustom = customProg !== undefined && customProg.enabled ? customProg : undefined;
    const activeStateful =
      activeCustom !== undefined && activeCustom.mode === 'stateful' ? activeCustom : undefined;
    const isTileStateful = (tile: TileGpuTransformState): boolean =>
      activeStateful !== undefined &&
      (activeStateful.modelIds === undefined || activeStateful.modelIds.includes(tile.modelId));

    const poolGrew = pool.growRevision !== this._lastPoolGrowRev;
    if (poolGrew) {
      this._lastPoolGrowRev = pool.growRevision;
      for (const tile of this._tiles.values()) {
        // Stateful tiles preserve both curr/prev GPU matrices across arena growth via NaniteFeatureStylePool GPU copy
        // and must NEVER re-run physics integration or clobber prev matrices (P0-6).
        if (!isTileStateful(tile)) {
          tile.needsCompute = true;
          tile.forceBothParities = true;
        }
      }
    }

    const safeLayerScale = Math.max(0.5, layerHeightScale);
    if (this._explodeTracker.update(explode, explodeOriginEcef, safeLayerScale)) {
      for (const tile of this._tiles.values()) {
        if (!isTileStateful(tile)) {
          tile.needsCompute = true;
        }
      }
    }

    // 1. Update component frames if active world origin or up vector changed (Float64 difference on CPU, zero strings).
    const effectiveOriginEcef = activeCustom?.originEcef ?? explodeOriginEcef;
    for (const tile of this._tiles.values()) {
      if (
        !tile.compFramesUploaded ||
        tile.lastOriginX !== effectiveOriginEcef[0] ||
        tile.lastOriginY !== effectiveOriginEcef[1] ||
        tile.lastOriginZ !== effectiveOriginEcef[2] ||
        tile.lastUpX !== explodeUpEcef[0] ||
        tile.lastUpY !== explodeUpEcef[1] ||
        tile.lastUpZ !== explodeUpEcef[2]
      ) {
        this._uploadComponentFrames(tile, effectiveOriginEcef, explodeUpEcef);
        tile.compFramesUploaded = true;
        tile.lastOriginX = effectiveOriginEcef[0];
        tile.lastOriginY = effectiveOriginEcef[1];
        tile.lastOriginZ = effectiveOriginEcef[2];
        tile.lastUpX = explodeUpEcef[0];
        tile.lastUpY = explodeUpEcef[1];
        tile.lastUpZ = explodeUpEcef[2];
        if (!isTileStateful(tile)) {
          tile.needsCompute = true;
        }
      }
    }

    this._pendingReduceCommits.length = 0;
    this._pendingComputeCommits.length = 0;
    this._pendingStatefulTileCommits.length = 0;
    this._pendingStatefulProgramCommit = undefined;
    this._pendingStatelessDispatchCount = 0;
    this._refitPass.resetFramePending();
    this._lastStatefulDidStep = false;
    this._lastStatefulSubSteps = 0;
    this._lastStatefulStepTime = activeStateful !== undefined ? activeStateful.timeSeconds : 0;

    // 2. On-demand GPU bounds init & reduction for newly bound live MZFT clusters (transactional, unbounded slices).
    const reduceJobs = this._scratchReduceJobs;
    reduceJobs.length = 0;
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
        this._pendingReduceCommits.push({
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
        device.queue.writeBuffer(
          this._clusterListBacking.resource.resource!,
          0,
          listWords,
          0,
          listCursor * 4
        );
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
      reduceJobs.length = 0;
    }

    // 3. Collect stateless / explode compute jobs AND isolated stateful Simulate / Init / Repair jobs.
    const computeTiles = this._scratchComputeTiles;
    computeTiles.length = 0;
    const statefulJobs = this._scratchStatefulJobs;
    statefulJobs.length = 0;
    const statefulStepTiles = this._scratchStatefulStepTiles;
    statefulStepTiles.length = 0;

    let statefulSubSteps = 0;
    let nextStatefulAccum = 0;
    let nextStatefulTime = 0;
    let nextStatefulTick = 0;
    let nextStatefulLastMs = -1;
    let nextStatefulSleep: FeatureTransformSleepState = 'active';
    let nextStatefulFramesSinceRb = 0;
    let anyStatefulTileUninitialized = false;
    let hasInitializedStatefulTile = false;
    let hasAnyStatefulTile = false;

    if (activeStateful !== undefined) {
      nextStatefulAccum = activeStateful.accumulatorSeconds;
      nextStatefulTime = activeStateful.timeSeconds;
      nextStatefulTick = activeStateful.simulationTick;
      nextStatefulLastMs = activeStateful.lastEncodeTimeMs;
      nextStatefulSleep = activeStateful.sleepState;
      nextStatefulFramesSinceRb = activeStateful.framesSinceReadback;

      for (const tile of this._tiles.values()) {
        if (!isTileStateful(tile)) {
          continue;
        }
        hasAnyStatefulTile = true;
        const requiredBytes = 16 + 2 * tile.localCount * activeStateful.stateVec4s * 16;
        if (tile.stateBacking === undefined || tile.stateVec4s !== activeStateful.stateVec4s) {
          if (tile.stateBacking !== undefined) {
            this._pendingRelease.push(tile.stateBacking);
          }
          tile.stateBacking = this._alloc(
            `nanite stateful feature state m${tile.key}`,
            requiredBytes,
            GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
          );
          tile.stateVec4s = activeStateful.stateVec4s;
          tile.stateInitialized = false;
          tile.stateReadSlot = 0;
          tile.customComputeBindGroup = undefined;
          tile.cachedCustomStateBuffer = undefined;
        }
        if (!tile.stateInitialized) {
          anyStatefulTileUninitialized = true;
        } else {
          hasInitializedStatefulTile = true;
        }
      }

      if (hasInitializedStatefulTile && !activeStateful.paused && activeStateful.sleepState !== 'sleeping') {
        const rawDt =
          activeStateful.lastEncodeTimeMs < 0
            ? activeStateful.fixedStepSeconds
            : Math.min(
                activeStateful.maxDeltaSeconds,
                Math.max(0, (nowMs - activeStateful.lastEncodeTimeMs) / 1000)
              );
        nextStatefulAccum = activeStateful.accumulatorSeconds + rawDt;
        const rawSteps = Math.floor(nextStatefulAccum / activeStateful.fixedStepSeconds);
        statefulSubSteps = Math.min(activeStateful.maxSubSteps, Math.max(0, rawSteps));
        nextStatefulLastMs = nowMs;
      }
    }

    const isBoundsReady = (tile: TileGpuTransformState): boolean => {
      if (tile.boundsInitialized) {
        return true;
      }
      for (let r = 0; r < this._pendingReduceCommits.length; r++) {
        const rc = this._pendingReduceCommits[r]!;
        if (rc.tile === tile && rc.didInit) {
          return true;
        }
      }
      return false;
    };

    for (const tile of this._tiles.values()) {
      if (isTileStateful(tile)) {
        const p = activeStateful!;
        if (!tile.stateInitialized) {
          if (isBoundsReady(tile)) {
            statefulJobs.push({ tile, op: 'init' });
          }
        } else if (!p.paused && p.sleepState !== 'sleeping' && statefulSubSteps > 0) {
          statefulJobs.push({ tile, op: 'step' });
          statefulStepTiles.push(tile);
        } else if (tile.stalePrev || tile.needsStatefulRepair) {
          statefulJobs.push({ tile, op: 'repair' });
        }
        continue;
      }
      if (tile.needsCompute) {
        computeTiles.push({ tile, kind: 'change' });
      } else if (tile.needsStreamingRefresh) {
        computeTiles.push({ tile, kind: 'stream' });
      } else if (tile.stalePrev) {
        computeTiles.push({ tile, kind: 'settle' });
      }
    }

    const totalDispatchSlices = computeTiles.length + statefulJobs.length;
    if (totalDispatchSlices === 0) {
      if (
        activeStateful !== undefined &&
        hasAnyStatefulTile &&
        !activeStateful.paused &&
        activeStateful.sleepState !== 'sleeping'
      ) {
        // Persist fractional fixed-step accumulator even on subSteps === 0 frames so high-Hz displays accumulate cleanly.
        this._pendingStatefulProgramCommit = {
          program: activeStateful,
          nextAccumulatorSeconds: nextStatefulAccum,
          nextLastEncodeTimeMs: nextStatefulLastMs,
          nextTimeSeconds: nextStatefulTime,
          nextSimulationTick: nextStatefulTick,
          nextSleepState: nextStatefulSleep,
          nextFramesSinceReadback: nextStatefulFramesSinceRb,
          dispatchDelta: 0,
        };
      }
      this._refitPass.encode(encoder, pool, scene, this._tiles, computeTiles, statefulJobs);
      return false;
    }

    if (totalDispatchSlices > this._computeUniformCapacity) {
      let nextCap = this._computeUniformCapacity;
      while (nextCap < totalDispatchSlices) {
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

    let anyVisualChange = poolGrew && computeTiles.length > 0;
    for (let i = 0; i < computeTiles.length; i++) {
      const { tile, kind } = computeTiles[i]!;
      const tileCustom =
        activeCustom !== undefined &&
        activeCustom.mode === 'stateless' &&
        (activeCustom.modelIds === undefined || activeCustom.modelIds.includes(tile.modelId));
      const tileExplodes =
        !tileCustom &&
        explodeActive &&
        (explode.modelIds === undefined || explode.modelIds.includes(tile.modelId));
      const writeBoth = tile.forceBothParities || !tile.hasWrittenOnce || kind !== 'change';
      const writeParity: 0 | 1 = writeBoth ? 0 : tile.writeParity === 0 ? 1 : 0;
      const prevValid = writeBoth ? 1 : tile.hasWrittenOnce ? 1 : 0;
      const boundsReady = isBoundsReady(tile);

      const w = i * strideWords;
      this._computeUniformWords[w] = tile.localCount >>> 0;
      this._computeUniformWords[w + 1] = tile.headerWordOffset >>> 0;
      this._computeUniformWords[w + 2] = tile.transformTableWordOffset >>> 0;
      if (tileCustom) {
        const flags = (writeParity & 1) | ((prevValid & 1) << 1) | (writeBoth ? 4 : 0) | 8;
        this._computeUniformWords[w + 3] = flags >>> 0;
        this._computeUniformFloats[w + 4] = activeCustom!.timeSeconds;
        this._computeUniformFloats[w + 5] = 0;
        this._computeUniformFloats[w + 6] = safeLayerScale;
        this._computeUniformFloats[w + 7] = 0;
        this._computeUniformWords[w + 8] = tile.modelId >>> 0;
        this._computeUniformWords[w + 9] = tile.hasManualOverrides ? 1 : 0;
        this._computeUniformWords[w + 10] = (tile.maxComponentIndex + 1) >>> 0;
        this._computeUniformWords[w + 11] = boundsReady ? 1 : 0;
        this._computeUniformFloats[w + 12] = 0;
        this._computeUniformFloats[w + 13] = 0;
        this._computeUniformFloats[w + 14] = 0;
        this._computeUniformWords[w + 15] = 0;
        this._computeUniformWords[w + 16] = 0;
        this._computeUniformWords[w + 17] = 0;
        this._computeUniformWords[w + 18] = 0;
        this._computeUniformWords[w + 19] = 0;
        this._pendingStatelessDispatchCount++;
      } else {
        const flags =
          (writeParity & 1) |
          ((prevValid & 1) << 1) |
          (writeBoth ? 4 : 0) |
          (tileExplodes ? 8 : 0) |
          ((modeIdx & 3) << 4);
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
      }

      if (kind === 'change') {
        anyVisualChange = true;
      }
      this._pendingComputeCommits.push({
        tile,
        nextWriteParity: writeParity,
        nextHasWrittenOnce: true,
        nextForceBothParities: false,
        nextNeedsStreamingRefresh: false,
        nextNeedsCompute: kind === 'change' ? false : tile.needsCompute,
        nextStalePrev: kind === 'change' ? !writeBoth : false,
      });
    }

    let didStatefulStep = false;
    let didStatefulInit = false;
    let statefulStepTargetTick = activeStateful !== undefined ? activeStateful.simulationTick : 0;
    if (activeStateful !== undefined && statefulStepTiles.length > 0 && statefulSubSteps > 0) {
      didStatefulStep = true;
      statefulStepTargetTick = activeStateful.simulationTick + statefulSubSteps;
    }

    for (let j = 0; j < statefulJobs.length; j++) {
      const job = statefulJobs[j]!;
      const tile = job.tile;
      const p = activeStateful!;
      const sliceIdx = computeTiles.length + j;
      const w = sliceIdx * strideWords;
      const boundsReady = isBoundsReady(tile);

      this._computeUniformWords[w] = tile.localCount >>> 0;
      this._computeUniformWords[w + 1] = tile.headerWordOffset >>> 0;
      this._computeUniformWords[w + 2] = tile.transformTableWordOffset >>> 0;
      this._computeUniformWords[w + 8] = tile.modelId >>> 0;
      this._computeUniformWords[w + 9] = tile.hasManualOverrides ? 1 : 0;
      this._computeUniformWords[w + 10] = (tile.maxComponentIndex + 1) >>> 0;
      this._computeUniformWords[w + 11] = boundsReady ? 1 : 0;
      this._computeUniformFloats[w + 12] = 0;
      this._computeUniformFloats[w + 13] = 0;
      this._computeUniformFloats[w + 14] = 0;
      this._computeUniformWords[w + 15] = 0;

      if (job.op === 'init') {
        didStatefulInit = true;
        anyVisualChange = true;
        this._computeUniformWords[w + 3] = (0 | 2 | 4 | 8) >>> 0;
        this._computeUniformFloats[w + 4] = 0;
        this._computeUniformFloats[w + 5] = 0;
        this._computeUniformFloats[w + 6] = safeLayerScale;
        this._computeUniformFloats[w + 7] = 0;
        this._computeUniformWords[w + 16] = 0;
        this._computeUniformWords[w + 17] = 0;
        this._computeUniformWords[w + 18] = p.wakeRevision >>> 0;
        this._computeUniformWords[w + 19] = 0;
        this._pendingStatefulTileCommits.push({
          tile,
          nextStateInitialized: true,
          nextStateReadSlot: 0,
          nextWriteParity: 0,
          nextHasWrittenOnce: true,
          nextForceBothParities: false,
          nextStalePrev: false,
          nextNeedsStatefulRepair: false,
          nextNeedsCompute: false,
          nextNeedsStreamingRefresh: false,
        });
      } else if (job.op === 'step') {
        anyVisualChange = true;
        const writeBoth = tile.forceBothParities || !tile.hasWrittenOnce;
        const writeParity: 0 | 1 = writeBoth ? 0 : tile.writeParity === 0 ? 1 : 0;
        const prevValid = 1;
        const readSlot = tile.stateReadSlot;
        const nextReadSlot: 0 | 1 = readSlot === 0 ? 1 : 0;
        const flags = (writeParity & 1) | ((prevValid & 1) << 1) | (writeBoth ? 4 : 0) | 8;
        this._computeUniformWords[w + 3] = flags >>> 0;
        this._computeUniformFloats[w + 4] = p.timeSeconds;
        this._computeUniformFloats[w + 5] = p.fixedStepSeconds;
        this._computeUniformFloats[w + 6] = safeLayerScale;
        this._computeUniformFloats[w + 7] = 0;
        this._computeUniformWords[w + 16] = readSlot >>> 0;
        this._computeUniformWords[w + 17] = statefulSubSteps >>> 0;
        this._computeUniformWords[w + 18] = p.wakeRevision >>> 0;
        this._computeUniformWords[w + 19] = statefulStepTargetTick >>> 0;
        this._pendingStatefulTileCommits.push({
          tile,
          nextStateInitialized: true,
          nextStateReadSlot: nextReadSlot,
          nextWriteParity: writeParity,
          nextHasWrittenOnce: true,
          nextForceBothParities: false,
          nextStalePrev: !writeBoth,
          nextNeedsStatefulRepair: false,
          nextNeedsCompute: false,
          nextNeedsStreamingRefresh: false,
        });
      } else {
        // 'repair': copy activeParity matrix -> 1 - activeParity without invoking user stepFeature or modifying State A/B.
        const activeParity = tile.writeParity;
        this._computeUniformWords[w + 3] = (activeParity | 2 | 4) >>> 0;
        this._computeUniformFloats[w + 4] = p.timeSeconds;
        this._computeUniformFloats[w + 5] = 0;
        this._computeUniformFloats[w + 6] = safeLayerScale;
        this._computeUniformFloats[w + 7] = 0;
        this._computeUniformWords[w + 16] = tile.stateReadSlot >>> 0;
        this._computeUniformWords[w + 17] = 0;
        this._computeUniformWords[w + 18] = p.wakeRevision >>> 0;
        this._computeUniformWords[w + 19] = p.simulationTick >>> 0;
        this._pendingStatefulTileCommits.push({
          tile,
          nextStateInitialized: true,
          nextStateReadSlot: tile.stateReadSlot,
          nextWriteParity: activeParity,
          nextHasWrittenOnce: true,
          nextForceBothParities: false,
          nextStalePrev: false,
          nextNeedsStatefulRepair: false,
          nextNeedsCompute: false,
          nextNeedsStreamingRefresh: false,
        });
      }
    }

    this._custom.flushDirtyUniforms(device);

    const computeUniformBuf = this._computeUniformBacking.resource.resource!;
    device.queue.writeBuffer(
      computeUniformBuf,
      0,
      this._computeUniformWords,
      0,
      totalDispatchSlices * strideWords
    );

    const poolBuf = pool.buffer;
    if (computeTiles.length > 0) {
      const pass = encoder.beginComputePass({ label: 'nanite.featureTransformCompute' });
      let boundPipeline: GPUComputePipeline | undefined;
      for (let i = 0; i < computeTiles.length; i++) {
        const { tile } = computeTiles[i]!;
        const manualBuf = tile.manualBacking.resource.resource!;
        const tileCustom =
          activeCustom !== undefined &&
          activeCustom.mode === 'stateless' &&
          (activeCustom.modelIds === undefined || activeCustom.modelIds.includes(tile.modelId));
        if (tileCustom) {
          const customPipe = activeCustom!.compiled.pipeline;
          if (boundPipeline !== customPipe) {
            pass.setPipeline(customPipe);
            boundPipeline = customPipe;
          }
          const customUserBuf = activeCustom!.uniformBuffer;
          if (
            tile.customComputeBindGroup === undefined ||
            tile.cachedCustomPoolBuffer !== poolBuf ||
            tile.cachedCustomManualBuffer !== manualBuf ||
            tile.cachedCustomUniformBuffer !== computeUniformBuf ||
            tile.cachedCustomUserUniformBuffer !== customUserBuf ||
            tile.cachedCustomPipeline !== customPipe
          ) {
            tile.customComputeBindGroup = device.createBindGroup({
              layout: this._customComputeLayout.layout,
              entries: [
                {
                  binding: 0,
                  resource: { buffer: computeUniformBuf, offset: 0, size: 80 },
                },
                { binding: 1, resource: { buffer: tile.boundsBacking.resource.resource! } },
                { binding: 2, resource: { buffer: tile.compFramesBacking.resource.resource! } },
                { binding: 3, resource: { buffer: manualBuf } },
                { binding: 4, resource: { buffer: poolBuf } },
                {
                  binding: 5,
                  resource: {
                    buffer: customUserBuf,
                    offset: 0,
                    size: activeCustom!.uniformLayout.byteLength,
                  },
                },
              ],
            });
            tile.cachedCustomPoolBuffer = poolBuf;
            tile.cachedCustomManualBuffer = manualBuf;
            tile.cachedCustomUniformBuffer = computeUniformBuf;
            tile.cachedCustomUserUniformBuffer = customUserBuf;
            tile.cachedCustomPipeline = customPipe;
          }
          pass.setBindGroup(0, tile.customComputeBindGroup, [i * UNIFORM_STRIDE]);
          pass.dispatchWorkgroups(Math.ceil(tile.localCount / 64), 1, 1);
        } else {
          const builtinPipe = this._computeTransformsPipeline.pipeline!;
          if (boundPipeline !== builtinPipe) {
            pass.setPipeline(builtinPipe);
            boundPipeline = builtinPipe;
          }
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
      }
      pass.end();
    }

    if (activeStateful !== undefined && statefulJobs.length > 0) {
      const p = activeStateful;
      const customUserBuf = p.uniformBuffer;
      const activeSpawnBuf = this._shatterSpawnBuffer ?? this._dummySpawnBacking.resource.resource!;
      const getStatefulBindGroup = (tile: TileGpuTransformState): GPUBindGroup => {
        const manualBuf = tile.manualBacking.resource.resource!;
        const stateBuf = tile.stateBacking!.resource.resource!;
        if (
          tile.customComputeBindGroup === undefined ||
          tile.cachedCustomPoolBuffer !== poolBuf ||
          tile.cachedCustomManualBuffer !== manualBuf ||
          tile.cachedCustomUniformBuffer !== computeUniformBuf ||
          tile.cachedCustomUserUniformBuffer !== customUserBuf ||
          tile.cachedCustomStateBuffer !== stateBuf ||
          tile.cachedCustomSpawnBuffer !== activeSpawnBuf ||
          tile.cachedCustomPipeline !== p.compiled.pipeline
        ) {
          tile.customComputeBindGroup = device.createBindGroup({
            layout: this._customStatefulLayout.layout,
            entries: [
              { binding: 0, resource: { buffer: computeUniformBuf, offset: 0, size: 80 } },
              { binding: 1, resource: { buffer: tile.boundsBacking.resource.resource! } },
              { binding: 2, resource: { buffer: tile.compFramesBacking.resource.resource! } },
              { binding: 3, resource: { buffer: manualBuf } },
              { binding: 4, resource: { buffer: poolBuf } },
              {
                binding: 5,
                resource: { buffer: customUserBuf, offset: 0, size: p.uniformLayout.byteLength },
              },
              { binding: 6, resource: { buffer: stateBuf } },
              { binding: 7, resource: { buffer: activeSpawnBuf } },
            ],
          });
          tile.cachedCustomPoolBuffer = poolBuf;
          tile.cachedCustomManualBuffer = manualBuf;
          tile.cachedCustomUniformBuffer = computeUniformBuf;
          tile.cachedCustomUserUniformBuffer = customUserBuf;
          tile.cachedCustomStateBuffer = stateBuf;
          tile.cachedCustomSpawnBuffer = activeSpawnBuf;
          tile.cachedCustomPipeline = p.compiled.pipeline;
        }
        return tile.customComputeBindGroup;
      };

      // Clear atomic activeCount headers strictly via CommandEncoder before step dispatch (zero workgroup race, P0-5).
      for (let j = 0; j < statefulStepTiles.length; j++) {
        encoder.clearBuffer(statefulStepTiles[j]!.stateBacking!.resource.resource!, 0, 4);
      }
      if (didStatefulStep && this._shatterSpawnBuffer !== undefined) {
        encoder.clearBuffer(this._shatterSpawnBuffer, 0, 4);
      }
      this._lastStatefulDidStep = didStatefulStep;
      this._lastStatefulSubSteps = didStatefulStep ? statefulSubSteps : 0;
      this._lastStatefulStepTime = p.timeSeconds;

      if (didStatefulInit) {
        const initPass = encoder.beginComputePass({ label: 'nanite.statefulFeatureInit' });
        initPass.setPipeline(p.compiled.initPipeline!);
        for (let j = 0; j < statefulJobs.length; j++) {
          const job = statefulJobs[j]!;
          if (job.op !== 'init') {
            continue;
          }
          initPass.setBindGroup(0, getStatefulBindGroup(job.tile), [
            (computeTiles.length + j) * UNIFORM_STRIDE,
          ]);
          initPass.dispatchWorkgroups(Math.ceil(job.tile.localCount / 64), 1, 1);
        }
        initPass.end();
      }

      if (didStatefulStep) {
        const stepPass = encoder.beginComputePass({ label: 'nanite.statefulFeatureStep' });
        stepPass.setPipeline(p.compiled.pipeline);
        for (let j = 0; j < statefulJobs.length; j++) {
          const job = statefulJobs[j]!;
          if (job.op !== 'step') {
            continue;
          }
          stepPass.setBindGroup(0, getStatefulBindGroup(job.tile), [
            (computeTiles.length + j) * UNIFORM_STRIDE,
          ]);
          stepPass.dispatchWorkgroups(Math.ceil(job.tile.localCount / 64), 1, 1);
        }
        stepPass.end();
      }

      let hasRepair = false;
      for (let j = 0; j < statefulJobs.length; j++) {
        if (statefulJobs[j]!.op === 'repair') {
          hasRepair = true;
          break;
        }
      }
      if (hasRepair) {
        const repairPass = encoder.beginComputePass({ label: 'nanite.statefulFeatureRepair' });
        repairPass.setPipeline(p.compiled.repairPipeline!);
        for (let j = 0; j < statefulJobs.length; j++) {
          const job = statefulJobs[j]!;
          if (job.op !== 'repair') {
            continue;
          }
          repairPass.setBindGroup(0, getStatefulBindGroup(job.tile), [
            (computeTiles.length + j) * UNIFORM_STRIDE,
          ]);
          repairPass.dispatchWorkgroups(Math.ceil(job.tile.localCount / 64), 1, 1);
        }
        repairPass.end();
      }

      // Encode versioned async activeCount readback only after genuine step dispatches (P0-5).
      let encodedReadback = false;
      if (
        didStatefulStep &&
        p.autoSleep &&
        !anyStatefulTileUninitialized &&
        (p.framesSinceReadback >= 1 || p.sleepState === 'sleepPending')
      ) {
        encodedReadback = this._custom.encodeSleepReadback(
          encoder,
          p,
          statefulStepTiles,
          (t) => t.stateBacking!.resource.resource!,
          statefulStepTargetTick
        );
      }

      const nextSleep: FeatureTransformSleepState =
        p.sleepState === 'preparing' && (didStatefulInit || didStatefulStep) ? 'active' : p.sleepState;
      this._pendingStatefulProgramCommit = {
        program: p,
        nextAccumulatorSeconds: didStatefulStep
          ? Math.max(0, nextStatefulAccum - statefulSubSteps * p.fixedStepSeconds)
          : nextStatefulAccum,
        nextLastEncodeTimeMs:
          !p.paused && p.sleepState !== 'sleeping' ? nextStatefulLastMs : p.lastEncodeTimeMs,
        nextTimeSeconds: didStatefulStep
          ? p.timeSeconds + statefulSubSteps * p.fixedStepSeconds
          : p.timeSeconds,
        nextSimulationTick: didStatefulStep ? statefulStepTargetTick : p.simulationTick,
        nextSleepState: nextSleep,
        nextFramesSinceReadback: encodedReadback
          ? 0
          : didStatefulStep
            ? p.framesSinceReadback + 1
            : p.framesSinceReadback,
        dispatchDelta: statefulJobs.length,
      };
    }

    this._refitPass.encode(encoder, pool, scene, this._tiles, computeTiles, statefulJobs);
    computeTiles.length = 0;
    statefulJobs.length = 0;
    statefulStepTiles.length = 0;
    return anyVisualChange;
  }

  /** Commit or roll back encoded parity, reduction, stateful simulation ticks, and versioned sleep readbacks. */
  settle(submitted = true): void {
    if (submitted) {
      for (let i = 0; i < this._pendingReduceCommits.length; i++) {
        const r = this._pendingReduceCommits[i]!;
        if (r.didInit) {
          r.tile.boundsInitialized = true;
        }
        if (r.consumedCount > 0) {
          r.tile.pendingReduce.splice(0, Math.min(r.consumedCount, r.tile.pendingReduce.length));
        }
      }
      for (let i = 0; i < this._pendingComputeCommits.length; i++) {
        const c = this._pendingComputeCommits[i]!;
        c.tile.writeParity = c.nextWriteParity;
        c.tile.hasWrittenOnce = c.nextHasWrittenOnce;
        c.tile.forceBothParities = c.nextForceBothParities;
        c.tile.needsStreamingRefresh = c.nextNeedsStreamingRefresh;
        c.tile.needsCompute = c.nextNeedsCompute;
        c.tile.stalePrev = c.nextStalePrev;
      }
      for (let i = 0; i < this._pendingStatefulTileCommits.length; i++) {
        const s = this._pendingStatefulTileCommits[i]!;
        s.tile.stateInitialized = s.nextStateInitialized;
        s.tile.stateReadSlot = s.nextStateReadSlot;
        s.tile.writeParity = s.nextWriteParity;
        s.tile.hasWrittenOnce = s.nextHasWrittenOnce;
        s.tile.forceBothParities = s.nextForceBothParities;
        s.tile.stalePrev = s.nextStalePrev;
        s.tile.needsStatefulRepair = s.nextNeedsStatefulRepair;
        s.tile.needsCompute = s.nextNeedsCompute;
        s.tile.needsStreamingRefresh = s.nextNeedsStreamingRefresh;
      }
    }
    this._custom.settle(
      submitted,
      this._tiles,
      this._pendingStatefulProgramCommit,
      this._pendingStatelessDispatchCount,
      this._refitPass.pendingDispatchCount
    );
    this._refitPass.settle(submitted);
    this._pendingReduceCommits.length = 0;
    this._pendingComputeCommits.length = 0;
    this._pendingStatefulTileCommits.length = 0;
    this._pendingStatefulProgramCommit = undefined;
    this._pendingStatelessDispatchCount = 0;
    this._lastStatefulDidStep = false;
    this._lastStatefulSubSteps = 0;
    this._lastStatefulStepTime = this._custom.program?.timeSeconds ?? 0;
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
      if (tile.stateBacking !== undefined) {
        this._pendingRelease.push(tile.stateBacking);
      }
      this._refitPass.queueTileRefitBuffersRelease(tile);
    }
    this._tiles.clear();
    this._custom.destroy();
    this._refitPass.destroy();
    if (this._reduceUniformBacking !== undefined) {
      this._pendingRelease.push(this._reduceUniformBacking);
    }
    if (this._computeUniformBacking !== undefined) {
      this._pendingRelease.push(this._computeUniformBacking);
    }
    if (this._clusterListBacking !== undefined) {
      this._pendingRelease.push(this._clusterListBacking);
    }
    if (this._dummySpawnBacking !== undefined) {
      this._pendingRelease.push(this._dummySpawnBacking);
    }
    this._shatterSpawnBuffer = undefined;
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
    const { data, dataU32, origin, ux, uy, uz } = this._framePacker.allocateDefaultBuffer(
      tile.maxComponentIndex + 1,
      originEcef,
      upEcef
    );
    for (const c of tile.components) {
      this._framePacker.writeSlot(
        data,
        dataU32,
        c.component,
        c.modelMatrix,
        origin,
        ux,
        uy,
        uz,
        c.materialClass ?? 0
      );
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
