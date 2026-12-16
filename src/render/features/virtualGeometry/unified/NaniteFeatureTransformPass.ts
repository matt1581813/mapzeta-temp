import { Cartesian3, Matrix3, Matrix4 } from '@cesium/core';
import type {
  FeatureTransformProgramMode,
  FeatureTransformProgramPatch,
  FeatureTransformProgramRuntimeSnapshot,
  FeatureTransformSleepState,
  NormalizedFeatureBoundsPolicy,
  NormalizedFeatureTransformProgramOptions,
  NormalizedFeatureUniformLayout,
} from '../../../../shared/protocol/FeatureTransformProgramProtocol.js';
import type {
  ModelExplodeMode,
  NormalizedModelExplodeOptions,
  NormalizedModelFeatureTransform,
} from '../../../../shared/protocol/ModelStyleProtocol.js';
import type { NativeLodDirectory } from '../../../../shared/nanite/NativeLodDirectory.js';
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { GpuBufferManager, ManagedBufferBacking } from '../../../gpu/buffers/GpuBufferManager.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import {
  compileFeatureTransformProgram,
  type CompiledFeatureTransformProgram,
} from './FeatureTransformShaderCompiler.js';
import type { NaniteFeatureStylePool } from './NaniteFeatureStylePool.js';
import { NANITE_NODE_CHILD_WORDS } from './NaniteLimits.js';
import type { NanitePagePool, ResidentPageHandle } from './NanitePagePool.js';
import type { NaniteSceneTable } from './NaniteSceneTable.js';
import pcgHashCode from '../../../gpu/shaderLibrary/pcgHash.wgsl';
import boundsReduceCode from './shaders/naniteFeatureBoundsReduce.wgsl';
import featureStyleCode from './shaders/naniteFeatureStyle.wgsl';
import transformComputeCode from './shaders/naniteFeatureTransformCompute.wgsl';
import nodeBoundsRefitCode from './shaders/naniteNodeBoundsRefit.wgsl';

const STAGE_COMPUTE = 4;
const UNIFORM_STRIDE = 256;
const INITIAL_COMPUTE_SLICE_CAPACITY = 128;
const INITIAL_REDUCE_SLICE_CAPACITY = 256;
const INITIAL_REFIT_SLICE_CAPACITY = 128;
const BOUNDS_WORDS_PER_FEATURE = 8;
const COMP_FRAME_FLOATS = 32;
const MANUAL_RECORD_WORDS = 16;

export interface NaniteRefitResourceRegistration {
  readonly resourceSlot: number;
  readonly dynSlotBase: number;
  readonly nodeBaseWord: number;
  readonly leafMetaWords: Uint32Array;
  readonly firstEdge: number;
  readonly directory: NativeLodDirectory;
  readonly rootsWordRel?: number | undefined;
  readonly rootCount?: number | undefined;
}

interface StoredRefitResource {
  readonly resourceSlot: number;
  readonly dynSlotBase: number;
  readonly leafJobs: Uint32Array;
  readonly internalByHeight: readonly Uint32Array[];
  readonly rootJob?: readonly [number, number, number, number] | undefined;
}

interface ActiveCustomTransformProgram {
  readonly id: string;
  readonly mode: FeatureTransformProgramMode;
  readonly compiled: CompiledFeatureTransformProgram;
  readonly uniformBacking: ManagedBufferBacking;
  readonly uniformLayout: NormalizedFeatureUniformLayout;
  readonly stateVec4s: number;
  readonly fixedStepSeconds: number;
  readonly maxSubSteps: number;
  readonly maxDeltaSeconds: number;
  readonly autoSleep: boolean;
  readonly wakeOnUniformChange: boolean;
  uniformBytes: Uint8Array;
  uniformDirty: boolean;
  enabled: boolean;
  paused: boolean;
  originEcef: readonly [number, number, number] | undefined;
  boundsPolicy: NormalizedFeatureBoundsPolicy;
  readonly modelIds: readonly number[] | undefined;
  timeSeconds: number;
  accumulatorSeconds: number;
  lastEncodeTimeMs: number;
  simulationTick: number;
  wakeRevision: number;
  sleepState: FeatureTransformSleepState;
  activeCount: number;
  dispatchCount: number;
  refitCount: number;
  framesSinceReadback: number;
}

interface SleepReadbackSlot {
  backing: ManagedBufferBacking | undefined;
  capacityTiles: number;
  state: 'idle' | 'encoded' | 'mapping';
  tileCount: number;
  pendingWakeRevision: number;
  pendingTick: number;
  programRef: ActiveCustomTransformProgram | undefined;
  deferredRelease: boolean;
}

interface PendingStatefulProgramCommit {
  readonly program: ActiveCustomTransformProgram;
  readonly nextAccumulatorSeconds: number;
  readonly nextLastEncodeTimeMs: number;
  readonly nextTimeSeconds: number;
  readonly nextSimulationTick: number;
  readonly nextSleepState: FeatureTransformSleepState;
  readonly nextFramesSinceReadback: number;
  readonly dispatchDelta: number;
}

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

function _buildRefitResourceTopology(reg: NaniteRefitResourceRegistration): StoredRefitResource {
  const hWords =
    reg.directory.hierarchy instanceof Uint32Array
      ? reg.directory.hierarchy
      : new Uint32Array(reg.directory.hierarchy);
  const nodeCount = Math.floor(hWords.length / 60);
  const childCount = nodeCount * 4;
  const coveredLeaves = new Uint8Array(childCount);

  const metaCount = reg.leafMetaWords.length;
  const extraFallbackSlots: number[] = [];
  for (let i = 0; i < metaCount; i++) {
    const slot = reg.leafMetaWords[i]! & 0xfffff;
    if (slot < childCount) {
      coveredLeaves[slot] = 1;
    }
  }
  for (let n = 0; n < nodeCount; n++) {
    const base = n * 60;
    for (let ch = 0; ch < 4; ch++) {
      const rangeVal = hWords[base + 48 + ch * 3]!;
      if (rangeVal === 0xffffffff) {
        continue;
      }
      const countVal = (hWords[base + 48 + ch * 3 + 1]! >>> 16) & 0x1ff;
      if (rangeVal !== 0 || countVal !== 0) {
        const slot = n * 4 + ch;
        if (coveredLeaves[slot] === 0) {
          extraFallbackSlots.push(slot);
        }
      }
    }
  }

  const leafJobs = new Uint32Array((metaCount + extraFallbackSlots.length) * 4);
  let edgeCursor = reg.firstEdge;
  for (let i = 0; i < metaCount; i++) {
    const packed = reg.leafMetaWords[i]!;
    const slot = packed & 0xfffff;
    const edgeCount = (packed >>> 20) & 0xfff;
    const base = i * 4;
    leafJobs[base] = (reg.dynSlotBase + slot) >>> 0;
    leafJobs[base + 1] = (reg.nodeBaseWord + slot * NANITE_NODE_CHILD_WORDS) >>> 0;
    leafJobs[base + 2] = edgeCursor >>> 0;
    leafJobs[base + 3] = edgeCount >>> 0;
    edgeCursor += edgeCount;
  }
  for (let i = 0; i < extraFallbackSlots.length; i++) {
    const slot = extraFallbackSlots[i]!;
    const base = (metaCount + i) * 4;
    leafJobs[base] = (reg.dynSlotBase + slot) >>> 0;
    leafJobs[base + 1] = (reg.nodeBaseWord + slot * NANITE_NODE_CHILD_WORDS) >>> 0;
    leafJobs[base + 2] = 0;
    leafJobs[base + 3] = 0;
  }

  // Compute strict bottom-up topological height per internal node so parents always run after children.
  const nodeHeight = new Int16Array(nodeCount).fill(-1);
  const slotHeight = (nodeId: number): number => {
    if (nodeId >= nodeCount) {
      return 0;
    }
    if (nodeHeight[nodeId]! >= 0) {
      return nodeHeight[nodeId]!;
    }
    nodeHeight[nodeId] = 0; // cycle guard
    let maxH = 0;
    const base = nodeId * 60;
    for (let ch = 0; ch < 4; ch++) {
      if (hWords[base + 48 + ch * 3] === 0xffffffff) {
        const childNode = hWords[base + 35 + ch * 4]!;
        const chH = 1 + slotHeight(childNode);
        if (chH > maxH) {
          maxH = chH;
        }
      }
    }
    nodeHeight[nodeId] = maxH;
    return maxH;
  };
  const buckets: number[][] = [];
  for (let n = 0; n < nodeCount; n++) {
    const base = n * 60;
    for (let ch = 0; ch < 4; ch++) {
      if (hWords[base + 48 + ch * 3] === 0xffffffff) {
        const childNode = hWords[base + 35 + ch * 4]!;
        if (childNode < nodeCount) {
          const cBase = childNode * 60;
          let validMask = 0;
          for (let gch = 0; gch < 4; gch++) {
            const cRange = hWords[cBase + 48 + gch * 3]!;
            const cCount = (hWords[cBase + 48 + gch * 3 + 1]! >>> 16) & 0x1ff;
            if (cRange === 0xffffffff || cRange !== 0 || cCount !== 0) {
              validMask |= 1 << gch;
            }
          }
          const h = slotHeight(childNode); // 0 = child has only leaves -> run in height pass 0
          while (buckets.length <= h) {
            buckets.push([]);
          }
          const packedChildBase =
            (((reg.dynSlotBase + childNode * 4) & 0x0fffffff) | ((validMask & 0xf) << 28)) >>> 0;
          buckets[h]!.push((reg.dynSlotBase + n * 4 + ch) >>> 0, packedChildBase);
        }
      }
    }
  }
  const internalByHeight = buckets.map((b) => Uint32Array.from(b));
  const rootCount = reg.rootCount ?? 0;
  const rootJob: readonly [number, number, number, number] | undefined =
    rootCount > 0 && reg.rootsWordRel !== undefined
      ? [
          (reg.dynSlotBase + nodeCount * 4) >>> 0,
          reg.dynSlotBase >>> 0,
          reg.rootsWordRel >>> 0,
          rootCount >>> 0,
        ]
      : undefined;
  return {
    resourceSlot: reg.resourceSlot,
    dynSlotBase: reg.dynSlotBase,
    leafJobs,
    internalByHeight,
    rootJob,
  };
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
  private _customComputeLayout!: BindGroupLayoutRecord;
  private _customStatefulLayout!: BindGroupLayoutRecord;
  private _refitLayout!: BindGroupLayoutRecord;
  private _initBoundsPipeline!: PipelineHandle<GPUComputePipeline>;
  private _reduceBoundsPipeline!: PipelineHandle<GPUComputePipeline>;
  private _lockBoundsPipeline!: PipelineHandle<GPUComputePipeline>;
  private _computeTransformsPipeline!: PipelineHandle<GPUComputePipeline>;
  private _refitLeafPipeline!: PipelineHandle<GPUComputePipeline>;
  private _refitInternalPipeline!: PipelineHandle<GPUComputePipeline>;
  private _refitRootPipeline!: PipelineHandle<GPUComputePipeline>;
  private _customProgram: ActiveCustomTransformProgram | undefined;

  private _reduceUniformBacking!: ManagedBufferBacking;
  private _computeUniformBacking!: ManagedBufferBacking;
  private _refitUniformBacking!: ManagedBufferBacking;
  private _clusterListBacking!: ManagedBufferBacking;
  private _dummySpawnBacking!: ManagedBufferBacking;
  private _shatterSpawnBuffer: GPUBuffer | undefined;
  private _lastStatefulSubSteps = 0;
  private _lastStatefulStepTime = 0;
  private _lastStatefulDidStep = false;
  private _reduceUniformCapacity = INITIAL_REDUCE_SLICE_CAPACITY;
  private _computeUniformCapacity = INITIAL_COMPUTE_SLICE_CAPACITY;
  private _refitUniformCapacity = INITIAL_REFIT_SLICE_CAPACITY;
  private _clusterListCapacity = 4096;

  private _reduceUniformWords = new Uint32Array((INITIAL_REDUCE_SLICE_CAPACITY * UNIFORM_STRIDE) / 4);
  private _computeUniformWords = new Uint32Array((INITIAL_COMPUTE_SLICE_CAPACITY * UNIFORM_STRIDE) / 4);
  private _computeUniformFloats = new Float32Array(this._computeUniformWords.buffer);
  private _refitUniformWords = new Uint32Array((INITIAL_REFIT_SLICE_CAPACITY * UNIFORM_STRIDE) / 4);
  private readonly _pendingRelease: ManagedBufferBacking[] = [];
  private readonly _pendingReduceCommits: PendingReduceCommit[] = [];
  private readonly _pendingComputeCommits: PendingComputeCommit[] = [];
  private readonly _pendingStatefulTileCommits: PendingStatefulTileCommit[] = [];
  private _pendingStatefulProgramCommit: PendingStatefulProgramCommit | undefined;
  private _pendingStatelessDispatchCount = 0;
  private _pendingRefitDispatchCount = 0;
  private readonly _pendingRefitCommits: TileGpuTransformState[] = [];
  private readonly _readbackSlots: [SleepReadbackSlot, SleepReadbackSlot] = [
    {
      backing: undefined,
      capacityTiles: 0,
      state: 'idle',
      tileCount: 0,
      pendingWakeRevision: 0,
      pendingTick: 0,
      programRef: undefined,
      deferredRelease: false,
    },
    {
      backing: undefined,
      capacityTiles: 0,
      state: 'idle',
      tileCount: 0,
      pendingWakeRevision: 0,
      pendingTick: 0,
      programRef: undefined,
      deferredRelease: false,
    },
  ];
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
  private _scratchLeafSliceIdx = new Uint32Array(16);
  private _scratchRootSliceIdx = new Uint32Array(16);
  private readonly _scratchInternalDispatches: {
    tile: TileGpuTransformState;
    slice: number;
    count: number;
  }[] = [];

  private readonly _tiles = new Map<string, TileGpuTransformState>();
  private _lastPoolGrowRev = -1;
  private _lastDynBoundsRev = -1;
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

  get hasActiveCustomProgram(): boolean {
    return this._customProgram !== undefined && this._customProgram.enabled;
  }

  get customProgramBoundsPolicy(): NormalizedFeatureBoundsPolicy | undefined {
    return this._customProgram !== undefined && this._customProgram.enabled
      ? this._customProgram.boundsPolicy
      : undefined;
  }

  get customProgramOriginEcef(): readonly [number, number, number] | undefined {
    return this._customProgram !== undefined && this._customProgram.enabled
      ? this._customProgram.originEcef
      : undefined;
  }

  doesCustomProgramCoverModel(modelId: number): boolean {
    const p = this._customProgram;
    if (p === undefined || !p.enabled) {
      return false;
    }
    return p.modelIds === undefined || p.modelIds.includes(modelId);
  }

  /** Inspect live runtime state (sleep state, ticks, wakeRevision, active count, dispatch/refit counters). */
  inspectCustomProgram(programId = 0): FeatureTransformProgramRuntimeSnapshot | null {
    const p = this._customProgram;
    if (this._destroyed || p === undefined) {
      return null;
    }
    return Object.freeze({
      id: programId,
      label: p.id,
      mode: p.mode,
      enabled: p.enabled,
      paused: p.paused,
      sleepState: p.sleepState,
      simulationTick: p.simulationTick,
      wakeRevision: p.wakeRevision,
      activeCount: p.activeCount,
      dispatchCount: p.dispatchCount,
      refitCount: p.refitCount,
    });
  }

  /**
   * Compile and activate a stateless or stateful custom WGSL FeatureTransformProgram atomically.
   * On validation or WGSL compilation error, throws FeatureTransformCompilationError while keeping any prior program intact.
   */
  async setCustomProgram(options: NormalizedFeatureTransformProgramOptions): Promise<void> {
    if (this._destroyed) {
      throw new Error('NaniteFeatureTransformPass is destroyed.');
    }
    const targetLayout = options.mode === 'stateful' ? this._customStatefulLayout : this._customComputeLayout;
    const compiled = await compileFeatureTransformProgram(this._backend, targetLayout, options);
    if (this._destroyed) {
      return;
    }
    const uniformBacking = this._alloc(
      `nanite custom feature uniforms ${options.id}`,
      options.uniformLayout.byteLength,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
    const uniformBytes = new Uint8Array(options.initialUniformBytes);
    this._backend.device.queue.writeBuffer(
      uniformBacking.resource.resource!,
      0,
      uniformBytes.buffer,
      uniformBytes.byteOffset,
      uniformBytes.byteLength
    );
    if (this._customProgram !== undefined) {
      this._pendingRelease.push(this._customProgram.uniformBacking);
    }
    this._customProgram = {
      id: options.id,
      mode: options.mode,
      compiled,
      uniformBacking,
      uniformLayout: options.uniformLayout,
      stateVec4s: options.stateVec4s,
      fixedStepSeconds: options.fixedStepSeconds,
      maxSubSteps: options.maxSubSteps,
      maxDeltaSeconds: options.maxDeltaSeconds,
      autoSleep: options.autoSleep,
      wakeOnUniformChange: options.wakeOnUniformChange,
      uniformBytes,
      uniformDirty: false,
      enabled: options.enabled,
      paused: options.paused,
      originEcef: options.originEcef,
      boundsPolicy: options.boundsPolicy,
      modelIds: options.modelIds,
      timeSeconds: 0,
      accumulatorSeconds: 0,
      lastEncodeTimeMs: -1,
      simulationTick: 0,
      wakeRevision: 1,
      sleepState: options.mode === 'stateful' ? 'preparing' : 'active',
      activeCount: 0,
      dispatchCount: 0,
      refitCount: 0,
      framesSinceReadback: 0,
    };
    for (const tile of this._tiles.values()) {
      if (options.mode !== 'stateful' && tile.stateBacking !== undefined) {
        this._pendingRelease.push(tile.stateBacking);
        tile.stateBacking = undefined;
        tile.stateVec4s = 0;
      }
      tile.stateInitialized = false;
      tile.stateReadSlot = 0;
      tile.needsStatefulRepair = false;
      tile.customComputeBindGroup = undefined;
      tile.cachedCustomStateBuffer = undefined;
      tile.needsCompute = true;
    }
  }

  /** Patch active custom program uniforms, Float64 origin anchor, boundsPolicy, enabled/paused/wake/resetState without recompiling WGSL. */
  updateCustomProgram(patch: FeatureTransformProgramPatch): boolean {
    const p = this._customProgram;
    if (this._destroyed || p === undefined) {
      return false;
    }
    let changed = false;
    let shouldWake = false;
    if (patch.uniformBytes !== undefined) {
      if (patch.uniformBytes.byteLength !== p.uniformLayout.byteLength) {
        throw new RangeError(
          `Custom program "${p.id}" uniform buffer byteLength mismatch (${patch.uniformBytes.byteLength} !== ${p.uniformLayout.byteLength}).`
        );
      }
      p.uniformBytes.set(patch.uniformBytes);
      p.uniformDirty = true;
      changed = true;
      if (p.mode === 'stateful' && p.wakeOnUniformChange) {
        shouldWake = true;
      }
    }
    if (patch.enabled !== undefined && patch.enabled !== p.enabled) {
      p.enabled = patch.enabled;
      changed = true;
      if (p.mode === 'stateful') {
        if (p.enabled) {
          shouldWake = true;
        } else {
          for (const tile of this._tiles.values()) {
            tile.needsCompute = true;
            tile.forceBothParities = true;
          }
        }
      }
    }
    if (patch.originEcef !== undefined) {
      const nextOrigin = patch.originEcef === null ? undefined : patch.originEcef;
      const sameOrigin =
        nextOrigin === p.originEcef ||
        (nextOrigin !== undefined &&
          p.originEcef !== undefined &&
          nextOrigin[0] === p.originEcef[0] &&
          nextOrigin[1] === p.originEcef[1] &&
          nextOrigin[2] === p.originEcef[2]);
      if (!sameOrigin) {
        p.originEcef = nextOrigin;
        changed = true;
        if (p.mode === 'stateful' && p.wakeOnUniformChange) {
          shouldWake = true;
        }
      }
    }
    if (patch.boundsPolicy !== undefined) {
      p.boundsPolicy = patch.boundsPolicy;
      changed = true;
    }
    if (patch.paused !== undefined && patch.paused !== p.paused) {
      p.paused = patch.paused;
      changed = true;
      if (p.mode === 'stateful') {
        if (p.paused) {
          for (const tile of this._tiles.values()) {
            if ((p.modelIds === undefined || p.modelIds.includes(tile.modelId)) && tile.stalePrev) {
              tile.needsStatefulRepair = true;
            }
          }
        } else {
          p.lastEncodeTimeMs = -1;
        }
      }
    }
    if (patch.wake === true && p.mode === 'stateful') {
      shouldWake = true;
      changed = true;
    }
    if (patch.resetState === true && p.mode === 'stateful') {
      p.wakeRevision++;
      p.simulationTick = 0;
      p.timeSeconds = 0;
      p.accumulatorSeconds = 0;
      p.lastEncodeTimeMs = -1;
      p.sleepState = 'preparing';
      p.activeCount = 0;
      p.framesSinceReadback = 0;
      for (const tile of this._tiles.values()) {
        if (p.modelIds === undefined || p.modelIds.includes(tile.modelId)) {
          tile.stateInitialized = false;
          tile.stateReadSlot = 0;
          tile.needsStatefulRepair = false;
          tile.forceBothParities = true;
          tile.needsCompute = true;
        }
      }
      changed = true;
      shouldWake = false;
    }
    if (shouldWake && p.mode === 'stateful') {
      p.wakeRevision++;
      if (p.sleepState === 'sleeping' || p.sleepState === 'sleepPending') {
        p.sleepState = 'active';
      }
      p.framesSinceReadback = 0;
      p.lastEncodeTimeMs = -1;
    }
    if (changed && p.mode === 'stateless') {
      for (const tile of this._tiles.values()) {
        if (p.modelIds === undefined || p.modelIds.includes(tile.modelId)) {
          tile.needsCompute = true;
        }
      }
    }
    return changed;
  }

  /** Clear any active custom FeatureTransformProgram and restore identity / explode / manual matrices. */
  clearCustomProgram(): boolean {
    if (this._customProgram === undefined) {
      return false;
    }
    this._pendingRelease.push(this._customProgram.uniformBacking);
    this._customProgram = undefined;
    for (const tile of this._tiles.values()) {
      if (tile.stateBacking !== undefined) {
        this._pendingRelease.push(tile.stateBacking);
        tile.stateBacking = undefined;
        tile.stateVec4s = 0;
      }
      tile.stateInitialized = false;
      tile.stateReadSlot = 0;
      tile.needsStatefulRepair = false;
      tile.customComputeBindGroup = undefined;
      tile.cachedCustomStateBuffer = undefined;
      tile.needsCompute = true;
      tile.forceBothParities = true;
    }
    return true;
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

    this._customComputeLayout = await layout([
      {
        binding: 0,
        visibility: STAGE_COMPUTE,
        buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 80 },
      },
      { binding: 1, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
      { binding: 5, visibility: STAGE_COMPUTE, buffer: { type: 'uniform' } },
    ]);

    this._customStatefulLayout = await layout([
      {
        binding: 0,
        visibility: STAGE_COMPUTE,
        buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 80 },
      },
      { binding: 1, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
      { binding: 5, visibility: STAGE_COMPUTE, buffer: { type: 'uniform' } },
      { binding: 6, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
      { binding: 7, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
    ]);

    this._refitLayout = await layout([
      {
        binding: 0,
        visibility: STAGE_COMPUTE,
        buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 32 },
      },
      { binding: 1, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 5, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 6, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
    ]);

    const reducePl = await b.pipelineLayouts.getOrCreate([this._reduceLayout, empty, empty, empty]);
    const computePl = await b.pipelineLayouts.getOrCreate([this._computeLayout, empty, empty, empty]);
    const refitPl = await b.pipelineLayouts.getOrCreate([this._refitLayout, empty, empty, empty]);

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
        code: `${pcgHashCode}\n${transformComputeCode}`,
      }),
    });
    this._modules.push(computeMod);

    const refitMod = await b.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'naniteFeatureTransform.nodeBoundsRefit',
        stage: 'compute',
        entryPoints: ['refitLeafNodeBounds', 'refitInternalNodeBounds', 'refitResourceRootBounds'],
        code: nodeBoundsRefitCode,
      }),
    });
    this._modules.push(refitMod);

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

    this._refitLeafPipeline = await b.pipelineCompiler.acquireCompute({
      layout: refitPl,
      compute: { module: refitMod, entryPoint: 'refitLeafNodeBounds' },
    });
    this._pipelines.push(this._refitLeafPipeline);

    this._refitInternalPipeline = await b.pipelineCompiler.acquireCompute({
      layout: refitPl,
      compute: { module: refitMod, entryPoint: 'refitInternalNodeBounds' },
    });
    this._pipelines.push(this._refitInternalPipeline);

    this._refitRootPipeline = await b.pipelineCompiler.acquireCompute({
      layout: refitPl,
      compute: { module: refitMod, entryPoint: 'refitResourceRootBounds' },
    });
    this._pipelines.push(this._refitRootPipeline);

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
    this._refitUniformBacking = this._alloc(
      'nanite feature refit uniforms',
      this._refitUniformCapacity * UNIFORM_STRIDE,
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
    const p = this._customProgram;
    if (p === undefined || p.mode !== 'stateful' || !p.enabled) {
      return undefined;
    }
    return {
      programLabel: p.id,
      uniformBuffer: p.uniformBacking.resource.resource!,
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
    if (tile.refitEdgesBacking !== undefined) {
      this._pendingRelease.push(tile.refitEdgesBacking);
    }
    if (tile.refitLeafJobsBacking !== undefined) {
      this._pendingRelease.push(tile.refitLeafJobsBacking);
    }
    if (tile.refitInternalJobsBacking !== undefined) {
      this._pendingRelease.push(tile.refitInternalJobsBacking);
    }
    if (tile.refitRootJobsBacking !== undefined) {
      this._pendingRelease.push(tile.refitRootJobsBacking);
    }
    tile.refitResources.clear();
  }

  /** Upload a tile's packed leaf->feature refit edge table once (zero per-frame uploads). */
  setTileRefitEdges(tileKey: number | string, edgeWords: Uint32Array, edgeWidthBytes: 2 | 4): void {
    const k = String(tileKey);
    const tile = this._tiles.get(k);
    if (tile === undefined || this._destroyed || edgeWords.length === 0) {
      return;
    }
    if (tile.refitEdgesBacking !== undefined) {
      this._pendingRelease.push(tile.refitEdgesBacking);
    }
    const backing = this._alloc(
      `nanite refit edges m${k}`,
      edgeWords.byteLength,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    this._backend.device.queue.writeBuffer(
      backing.resource.resource!,
      0,
      edgeWords.buffer,
      edgeWords.byteOffset,
      edgeWords.byteLength
    );
    tile.refitEdgesBacking = backing;
    tile.refitEdgeWidthBytes = edgeWidthBytes;
    if (tile.refitResources.size > 0) {
      tile.needsRefit = true;
    }
  }

  /** Register a fine resource for GPU bottom-up dynamic node AABB refit. */
  registerTileRefitResource(tileKey: number | string, reg: NaniteRefitResourceRegistration): void {
    const tile = this._tiles.get(String(tileKey));
    if (tile === undefined || this._destroyed) {
      return;
    }
    tile.refitResources.set(reg.resourceSlot, _buildRefitResourceTopology(reg));
    tile.refitTopologyDirty = true;
    tile.needsRefit = true;
  }

  /** Remove a retired fine resource from a tile's GPU dynamic node AABB refit set. */
  unregisterTileRefitResource(tileKey: number | string, resourceSlot: number): void {
    const tile = this._tiles.get(String(tileKey));
    if (tile === undefined) {
      return;
    }
    if (tile.refitResources.delete(resourceSlot)) {
      tile.refitTopologyDirty = true;
    }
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

    const activeCustom =
      this._customProgram !== undefined && this._customProgram.enabled ? this._customProgram : undefined;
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
    this._pendingRefitDispatchCount = 0;
    this._pendingRefitCommits.length = 0;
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
      this._encodeNodeBoundsRefit(encoder, pool, scene, computeTiles, statefulJobs);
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

    if (activeCustom !== undefined && activeCustom.uniformDirty) {
      device.queue.writeBuffer(
        activeCustom.uniformBacking.resource.resource!,
        0,
        activeCustom.uniformBytes.buffer,
        activeCustom.uniformBytes.byteOffset,
        activeCustom.uniformBytes.byteLength
      );
      activeCustom.uniformDirty = false;
    }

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
          const customUserBuf = activeCustom!.uniformBacking.resource.resource!;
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
      const customUserBuf = p.uniformBacking.resource.resource!;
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
        const slot = this._readbackSlots.find((s) => s.state === 'idle');
        if (slot !== undefined) {
          const tileCount = statefulStepTiles.length;
          if (slot.backing === undefined || slot.capacityTiles < tileCount) {
            if (slot.backing !== undefined) {
              this._pendingRelease.push(slot.backing);
            }
            const nextCap = Math.max(4, tileCount);
            slot.backing = this._alloc(
              'nanite stateful activeCount readback',
              nextCap * 16,
              GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
            );
            slot.capacityTiles = nextCap;
          }
          const dstBuf = slot.backing.resource.resource!;
          for (let k = 0; k < tileCount; k++) {
            encoder.copyBufferToBuffer(
              statefulStepTiles[k]!.stateBacking!.resource.resource!,
              0,
              dstBuf,
              k * 16,
              16
            );
          }
          slot.state = 'encoded';
          slot.tileCount = tileCount;
          slot.pendingWakeRevision = p.wakeRevision;
          slot.pendingTick = statefulStepTargetTick;
          slot.programRef = p;
          encodedReadback = true;
        }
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

    this._encodeNodeBoundsRefit(encoder, pool, scene, computeTiles, statefulJobs);
    computeTiles.length = 0;
    statefulJobs.length = 0;
    statefulStepTiles.length = 0;
    return anyVisualChange;
  }

  private _encodeNodeBoundsRefit(
    encoder: GPUCommandEncoder,
    pool: NaniteFeatureStylePool,
    scene: NaniteSceneTable | undefined,
    computeTiles: readonly {
      readonly tile: TileGpuTransformState;
      readonly kind: 'change' | 'stream' | 'settle';
    }[],
    statefulJobs: readonly { readonly tile: TileGpuTransformState; readonly op: 'init' | 'step' | 'repair' }[]
  ): void {
    if (scene === undefined) {
      return;
    }
    if (scene.dynNodeBoundsRevision !== this._lastDynBoundsRev) {
      this._lastDynBoundsRev = scene.dynNodeBoundsRevision;
      for (const tile of this._tiles.values()) {
        if (tile.refitResources.size > 0) {
          tile.needsRefit = true;
        }
      }
    }
    for (let i = 0; i < computeTiles.length; i++) {
      const ct = computeTiles[i]!;
      if ((ct.kind === 'change' || ct.kind === 'stream') && ct.tile.refitResources.size > 0) {
        ct.tile.needsRefit = true;
      }
    }
    for (let i = 0; i < statefulJobs.length; i++) {
      const sj = statefulJobs[i]!;
      if ((sj.op === 'init' || sj.op === 'step') && sj.tile.refitResources.size > 0) {
        sj.tile.needsRefit = true;
      }
    }

    const refitTiles = this._pendingRefitCommits;
    for (const tile of this._tiles.values()) {
      if (tile.needsRefit && tile.refitResources.size > 0 && tile.refitEdgesBacking !== undefined) {
        if (tile.refitTopologyDirty) {
          this._rebuildTileRefitBuffers(tile);
          tile.refitTopologyDirty = false;
        }
        if (tile.refitLeafJobCount > 0 && tile.refitLeafJobsBacking !== undefined) {
          refitTiles.push(tile);
        }
      }
    }
    if (refitTiles.length === 0) {
      return;
    }
    this._pendingRefitDispatchCount = refitTiles.length;

    let maxHeightPasses = 0;
    let totalSlices = 0;
    let anyRootJobs = false;
    for (let i = 0; i < refitTiles.length; i++) {
      const t = refitTiles[i]!;
      totalSlices += 1; // leaf pass
      if (t.refitInternalHeightSpans.length > maxHeightPasses) {
        maxHeightPasses = t.refitInternalHeightSpans.length;
      }
      for (let h = 0; h < t.refitInternalHeightSpans.length; h++) {
        if (t.refitInternalHeightSpans[h]!.count > 0) {
          totalSlices++;
        }
      }
      if (t.refitRootJobCount > 0 && t.refitRootJobsBacking !== undefined) {
        totalSlices++;
        anyRootJobs = true;
      }
    }
    if (totalSlices > this._refitUniformCapacity) {
      let nextCap = this._refitUniformCapacity;
      while (nextCap < totalSlices) {
        nextCap *= 2;
      }
      const nextU = this._alloc(
        'nanite feature refit uniforms',
        nextCap * UNIFORM_STRIDE,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      this._pendingRelease.push(this._refitUniformBacking);
      this._refitUniformBacking = nextU;
      this._refitUniformCapacity = nextCap;
      this._refitUniformWords = new Uint32Array((nextCap * UNIFORM_STRIDE) / 4);
    }

    const device = this._backend.device;
    const strideWords = UNIFORM_STRIDE / 4;
    const hierarchyBase = scene.hierarchyBaseWord >>> 0;
    let sliceIdx = 0;
    if (this._scratchLeafSliceIdx.length < refitTiles.length) {
      let nextLen = this._scratchLeafSliceIdx.length;
      while (nextLen < refitTiles.length) {
        nextLen *= 2;
      }
      this._scratchLeafSliceIdx = new Uint32Array(nextLen);
      this._scratchRootSliceIdx = new Uint32Array(nextLen);
    }
    const leafSliceIdx = this._scratchLeafSliceIdx;
    const rootSliceIdx = this._scratchRootSliceIdx;
    const internalDispatches = this._scratchInternalDispatches;
    internalDispatches.length = 0;

    for (let i = 0; i < refitTiles.length; i++) {
      const tile = refitTiles[i]!;
      const w = sliceIdx * strideWords;
      this._refitUniformWords[w] = tile.refitLeafJobCount >>> 0;
      this._refitUniformWords[w + 1] = 0;
      this._refitUniformWords[w + 2] = tile.transformTableWordOffset >>> 0;
      this._refitUniformWords[w + 3] = tile.refitEdgeWidthBytes === 2 ? 1 : 0;
      this._refitUniformWords[w + 4] = hierarchyBase;
      this._refitUniformWords[w + 5] = tile.localCount >>> 0;
      this._refitUniformWords[w + 6] = 0;
      this._refitUniformWords[w + 7] = 0;
      leafSliceIdx[i] = sliceIdx++;
    }
    for (let h = 0; h < maxHeightPasses; h++) {
      for (let i = 0; i < refitTiles.length; i++) {
        const tile = refitTiles[i]!;
        const span = tile.refitInternalHeightSpans[h];
        if (span === undefined || span.count === 0) {
          continue;
        }
        const w = sliceIdx * strideWords;
        this._refitUniformWords[w] = span.count >>> 0;
        this._refitUniformWords[w + 1] = span.start >>> 0;
        this._refitUniformWords[w + 2] = tile.transformTableWordOffset >>> 0;
        this._refitUniformWords[w + 3] = 0;
        this._refitUniformWords[w + 4] = hierarchyBase;
        this._refitUniformWords[w + 5] = tile.localCount >>> 0;
        this._refitUniformWords[w + 6] = 0;
        this._refitUniformWords[w + 7] = 0;
        internalDispatches.push({ tile, slice: sliceIdx++, count: span.count });
      }
    }
    if (anyRootJobs) {
      for (let i = 0; i < refitTiles.length; i++) {
        const tile = refitTiles[i]!;
        if (tile.refitRootJobCount > 0 && tile.refitRootJobsBacking !== undefined) {
          const w = sliceIdx * strideWords;
          this._refitUniformWords[w] = tile.refitRootJobCount >>> 0;
          this._refitUniformWords[w + 1] = 0;
          this._refitUniformWords[w + 2] = tile.transformTableWordOffset >>> 0;
          this._refitUniformWords[w + 3] = 0;
          this._refitUniformWords[w + 4] = hierarchyBase;
          this._refitUniformWords[w + 5] = tile.localCount >>> 0;
          this._refitUniformWords[w + 6] = 0;
          this._refitUniformWords[w + 7] = 0;
          rootSliceIdx[i] = sliceIdx++;
        } else {
          rootSliceIdx[i] = 0xffffffff;
        }
      }
    }

    const refitUniformBuf = this._refitUniformBacking.resource.resource!;
    device.queue.writeBuffer(refitUniformBuf, 0, this._refitUniformWords, 0, sliceIdx * strideWords);

    const staticBuf = scene.staticSceneBuffer;
    const poolBuf = pool.buffer;
    const dynBuf = scene.dynNodeBoundsBuffer;

    const pass = encoder.beginComputePass({ label: 'nanite.nodeBoundsRefit' });
    pass.setPipeline(this._refitLeafPipeline.pipeline!);
    for (let i = 0; i < refitTiles.length; i++) {
      const tile = refitTiles[i]!;
      const leafJobsBuf = tile.refitLeafJobsBacking!.resource.resource!;
      const edgesBuf = tile.refitEdgesBacking!.resource.resource!;
      if (
        tile.refitLeafBindGroup === undefined ||
        tile.cachedRefitLeafUniformBuf !== refitUniformBuf ||
        tile.cachedRefitLeafStaticBuf !== staticBuf ||
        tile.cachedRefitLeafPoolBuf !== poolBuf ||
        tile.cachedRefitLeafJobsBuf !== leafJobsBuf ||
        tile.cachedRefitLeafEdgesBuf !== edgesBuf ||
        tile.cachedRefitLeafDynBuf !== dynBuf
      ) {
        tile.refitLeafBindGroup = device.createBindGroup({
          layout: this._refitLayout.layout,
          entries: [
            { binding: 0, resource: { buffer: refitUniformBuf, offset: 0, size: 32 } },
            { binding: 1, resource: { buffer: staticBuf } },
            { binding: 2, resource: { buffer: tile.boundsBacking.resource.resource! } },
            { binding: 3, resource: { buffer: poolBuf } },
            { binding: 4, resource: { buffer: leafJobsBuf } },
            { binding: 5, resource: { buffer: edgesBuf } },
            { binding: 6, resource: { buffer: dynBuf } },
          ],
        });
        tile.cachedRefitLeafUniformBuf = refitUniformBuf;
        tile.cachedRefitLeafStaticBuf = staticBuf;
        tile.cachedRefitLeafPoolBuf = poolBuf;
        tile.cachedRefitLeafJobsBuf = leafJobsBuf;
        tile.cachedRefitLeafEdgesBuf = edgesBuf;
        tile.cachedRefitLeafDynBuf = dynBuf;
      }
      pass.setBindGroup(0, tile.refitLeafBindGroup, [leafSliceIdx[i]! * UNIFORM_STRIDE]);
      pass.dispatchWorkgroups(Math.ceil(tile.refitLeafJobCount / 64), 1, 1);
    }

    if (internalDispatches.length > 0) {
      pass.setPipeline(this._refitInternalPipeline.pipeline!);
      for (let i = 0; i < internalDispatches.length; i++) {
        const d = internalDispatches[i]!;
        const tile = d.tile;
        const intJobsBuf = tile.refitInternalJobsBacking!.resource.resource!;
        const edgesBuf = tile.refitEdgesBacking!.resource.resource!;
        if (
          tile.refitInternalBindGroup === undefined ||
          tile.cachedRefitIntUniformBuf !== refitUniformBuf ||
          tile.cachedRefitIntStaticBuf !== staticBuf ||
          tile.cachedRefitIntPoolBuf !== poolBuf ||
          tile.cachedRefitIntJobsBuf !== intJobsBuf ||
          tile.cachedRefitIntEdgesBuf !== edgesBuf ||
          tile.cachedRefitIntDynBuf !== dynBuf
        ) {
          tile.refitInternalBindGroup = device.createBindGroup({
            layout: this._refitLayout.layout,
            entries: [
              { binding: 0, resource: { buffer: refitUniformBuf, offset: 0, size: 32 } },
              { binding: 1, resource: { buffer: staticBuf } },
              { binding: 2, resource: { buffer: tile.boundsBacking.resource.resource! } },
              { binding: 3, resource: { buffer: poolBuf } },
              { binding: 4, resource: { buffer: intJobsBuf } },
              { binding: 5, resource: { buffer: edgesBuf } },
              { binding: 6, resource: { buffer: dynBuf } },
            ],
          });
          tile.cachedRefitIntUniformBuf = refitUniformBuf;
          tile.cachedRefitIntStaticBuf = staticBuf;
          tile.cachedRefitIntPoolBuf = poolBuf;
          tile.cachedRefitIntJobsBuf = intJobsBuf;
          tile.cachedRefitIntEdgesBuf = edgesBuf;
          tile.cachedRefitIntDynBuf = dynBuf;
        }
        pass.setBindGroup(0, tile.refitInternalBindGroup, [d.slice * UNIFORM_STRIDE]);
        pass.dispatchWorkgroups(Math.ceil(d.count / 64), 1, 1);
      }
      internalDispatches.length = 0;
    }

    if (anyRootJobs) {
      pass.setPipeline(this._refitRootPipeline.pipeline!);
      for (let i = 0; i < refitTiles.length; i++) {
        const slice = rootSliceIdx[i]!;
        if (slice === 0xffffffff) {
          continue;
        }
        const tile = refitTiles[i]!;
        const rootJobsBuf = tile.refitRootJobsBacking!.resource.resource!;
        const edgesBuf = tile.refitEdgesBacking!.resource.resource!;
        if (
          tile.refitRootBindGroup === undefined ||
          tile.cachedRefitRootUniformBuf !== refitUniformBuf ||
          tile.cachedRefitRootStaticBuf !== staticBuf ||
          tile.cachedRefitRootPoolBuf !== poolBuf ||
          tile.cachedRefitRootJobsBuf !== rootJobsBuf ||
          tile.cachedRefitRootEdgesBuf !== edgesBuf ||
          tile.cachedRefitRootDynBuf !== dynBuf
        ) {
          tile.refitRootBindGroup = device.createBindGroup({
            layout: this._refitLayout.layout,
            entries: [
              { binding: 0, resource: { buffer: refitUniformBuf, offset: 0, size: 32 } },
              { binding: 1, resource: { buffer: staticBuf } },
              { binding: 2, resource: { buffer: tile.boundsBacking.resource.resource! } },
              { binding: 3, resource: { buffer: poolBuf } },
              { binding: 4, resource: { buffer: rootJobsBuf } },
              { binding: 5, resource: { buffer: edgesBuf } },
              { binding: 6, resource: { buffer: dynBuf } },
            ],
          });
          tile.cachedRefitRootUniformBuf = refitUniformBuf;
          tile.cachedRefitRootStaticBuf = staticBuf;
          tile.cachedRefitRootPoolBuf = poolBuf;
          tile.cachedRefitRootJobsBuf = rootJobsBuf;
          tile.cachedRefitRootEdgesBuf = edgesBuf;
          tile.cachedRefitRootDynBuf = dynBuf;
        }
        pass.setBindGroup(0, tile.refitRootBindGroup, [slice * UNIFORM_STRIDE]);
        pass.dispatchWorkgroups(Math.ceil(tile.refitRootJobCount / 64), 1, 1);
      }
    }
    pass.end();
  }

  private _rebuildTileRefitBuffers(tile: TileGpuTransformState): void {
    let totalLeafWords = 0;
    let maxHeights = 0;
    for (const res of tile.refitResources.values()) {
      totalLeafWords += res.leafJobs.length;
      if (res.internalByHeight.length > maxHeights) {
        maxHeights = res.internalByHeight.length;
      }
    }
    tile.refitLeafJobCount = totalLeafWords >>> 2;
    if (totalLeafWords > 0) {
      const mergedLeaf = new Uint32Array(totalLeafWords);
      let cursor = 0;
      for (const res of tile.refitResources.values()) {
        mergedLeaf.set(res.leafJobs, cursor);
        cursor += res.leafJobs.length;
      }
      if (tile.refitLeafJobsBacking === undefined || totalLeafWords > tile.refitLeafJobsCapWords) {
        let cap = Math.max(256, tile.refitLeafJobsCapWords);
        while (cap < totalLeafWords) {
          cap *= 2;
        }
        if (tile.refitLeafJobsBacking !== undefined) {
          this._pendingRelease.push(tile.refitLeafJobsBacking);
        }
        tile.refitLeafJobsBacking = this._alloc(
          `nanite refit leafJobs m${tile.key}`,
          cap * 4,
          GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
        );
        tile.refitLeafJobsCapWords = cap;
      }
      this._backend.device.queue.writeBuffer(tile.refitLeafJobsBacking.resource.resource!, 0, mergedLeaf);
    }

    const heightWordCounts = new Uint32Array(maxHeights);
    let totalInternalWords = 0;
    for (const res of tile.refitResources.values()) {
      for (let h = 0; h < res.internalByHeight.length; h++) {
        const len = res.internalByHeight[h]!.length;
        heightWordCounts[h] = heightWordCounts[h]! + len;
        totalInternalWords += len;
      }
    }
    const spans: { readonly start: number; readonly count: number }[] = [];
    if (totalInternalWords > 0) {
      const mergedInt = new Uint32Array(totalInternalWords);
      let cursor = 0;
      for (let h = 0; h < maxHeights; h++) {
        const startJob = cursor >>> 1;
        for (const res of tile.refitResources.values()) {
          const arr = res.internalByHeight[h];
          if (arr !== undefined && arr.length > 0) {
            mergedInt.set(arr, cursor);
            cursor += arr.length;
          }
        }
        spans.push({ start: startJob, count: (cursor >>> 1) - startJob });
      }
      if (
        tile.refitInternalJobsBacking === undefined ||
        totalInternalWords > tile.refitInternalJobsCapWords
      ) {
        let cap = Math.max(128, tile.refitInternalJobsCapWords);
        while (cap < totalInternalWords) {
          cap *= 2;
        }
        if (tile.refitInternalJobsBacking !== undefined) {
          this._pendingRelease.push(tile.refitInternalJobsBacking);
        }
        tile.refitInternalJobsBacking = this._alloc(
          `nanite refit intJobs m${tile.key}`,
          cap * 4,
          GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
        );
        tile.refitInternalJobsCapWords = cap;
      }
      this._backend.device.queue.writeBuffer(tile.refitInternalJobsBacking.resource.resource!, 0, mergedInt);
    }
    tile.refitInternalHeightSpans = spans;

    let rootJobCount = 0;
    for (const res of tile.refitResources.values()) {
      if (res.rootJob !== undefined) {
        rootJobCount++;
      }
    }
    tile.refitRootJobCount = rootJobCount;
    if (rootJobCount > 0) {
      const totalRootWords = rootJobCount * 4;
      const mergedRoot = new Uint32Array(totalRootWords);
      let rCursor = 0;
      for (const res of tile.refitResources.values()) {
        const rj = res.rootJob;
        if (rj !== undefined) {
          mergedRoot[rCursor++] = rj[0];
          mergedRoot[rCursor++] = rj[1];
          mergedRoot[rCursor++] = rj[2];
          mergedRoot[rCursor++] = rj[3];
        }
      }
      if (tile.refitRootJobsBacking === undefined || totalRootWords > tile.refitRootJobsCapWords) {
        let cap = Math.max(64, tile.refitRootJobsCapWords);
        while (cap < totalRootWords) {
          cap *= 2;
        }
        if (tile.refitRootJobsBacking !== undefined) {
          this._pendingRelease.push(tile.refitRootJobsBacking);
        }
        tile.refitRootJobsBacking = this._alloc(
          `nanite refit rootJobs m${tile.key}`,
          cap * 4,
          GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
        );
        tile.refitRootJobsCapWords = cap;
      }
      this._backend.device.queue.writeBuffer(tile.refitRootJobsBacking.resource.resource!, 0, mergedRoot);
    }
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
      const sp = this._pendingStatefulProgramCommit;
      if (sp !== undefined && this._customProgram === sp.program) {
        sp.program.accumulatorSeconds = sp.nextAccumulatorSeconds;
        sp.program.lastEncodeTimeMs = sp.nextLastEncodeTimeMs;
        sp.program.timeSeconds = sp.nextTimeSeconds;
        sp.program.simulationTick = sp.nextSimulationTick;
        sp.program.sleepState = sp.nextSleepState;
        sp.program.framesSinceReadback = sp.nextFramesSinceReadback;
        sp.program.dispatchCount += sp.dispatchDelta;
      }
      if (this._customProgram !== undefined && this._pendingStatelessDispatchCount > 0) {
        this._customProgram.dispatchCount += this._pendingStatelessDispatchCount;
      }
      if (this._customProgram !== undefined && this._pendingRefitDispatchCount > 0) {
        this._customProgram.refitCount += this._pendingRefitDispatchCount;
      }
      for (let i = 0; i < this._pendingRefitCommits.length; i++) {
        this._pendingRefitCommits[i]!.needsRefit = false;
      }
      // Only start async activeCount mapAsync AFTER submission is confirmed (P0-5).
      for (let i = 0; i < this._readbackSlots.length; i++) {
        const slot = this._readbackSlots[i]!;
        if (slot.state === 'encoded' && slot.backing !== undefined) {
          this._startSleepReadback(slot);
        }
      }
    } else {
      // Roll back encoded readback slots without initiating mapAsync on cancelled frames.
      for (let i = 0; i < this._readbackSlots.length; i++) {
        const slot = this._readbackSlots[i]!;
        if (slot.state === 'encoded') {
          slot.state = 'idle';
          slot.programRef = undefined;
        }
      }
    }
    this._pendingReduceCommits.length = 0;
    this._pendingComputeCommits.length = 0;
    this._pendingStatefulTileCommits.length = 0;
    this._pendingStatefulProgramCommit = undefined;
    this._pendingStatelessDispatchCount = 0;
    this._pendingRefitDispatchCount = 0;
    this._pendingRefitCommits.length = 0;
    this._lastStatefulDidStep = false;
    this._lastStatefulSubSteps = 0;
    this._lastStatefulStepTime = this._customProgram?.timeSeconds ?? 0;
    if ((submitted || this._destroyed) && this._pendingRelease.length > 0) {
      for (const backing of this._pendingRelease) {
        this._manager.releaseBacking(backing);
      }
      this._pendingRelease.length = 0;
    }
  }

  private _startSleepReadback(slot: SleepReadbackSlot): void {
    const backing = slot.backing!;
    const buffer = backing.resource.resource!;
    const tileCount = slot.tileCount;
    const expectedWakeRev = slot.pendingWakeRevision;
    const progRef = slot.programRef;
    slot.state = 'mapping';
    const byteLen = tileCount * 16;
    void buffer
      .mapAsync(1 /* GPUMapMode.READ */, 0, byteLen)
      .then(
        () => {
          let totalActive = 0;
          try {
            const words = new Uint32Array(buffer.getMappedRange(0, byteLen));
            for (let k = 0; k < tileCount; k++) {
              totalActive += words[k * 4]!;
            }
          } finally {
            buffer.unmap();
          }
          if (
            this._destroyed ||
            progRef === undefined ||
            this._customProgram !== progRef ||
            progRef.mode !== 'stateful' ||
            !progRef.enabled ||
            progRef.paused ||
            !progRef.autoSleep
          ) {
            return;
          }
          // Version guard (P0-5): discard any delayed out-of-order readback from an older wakeRevision.
          if (expectedWakeRev !== progRef.wakeRevision) {
            return;
          }
          progRef.activeCount = totalActive;
          let anyUninit = false;
          for (const tile of this._tiles.values()) {
            if (
              (progRef.modelIds === undefined || progRef.modelIds.includes(tile.modelId)) &&
              !tile.stateInitialized
            ) {
              anyUninit = true;
              break;
            }
          }
          if (totalActive === 0 && !anyUninit) {
            if (progRef.sleepState === 'active') {
              progRef.sleepState = 'sleepPending';
            } else if (progRef.sleepState === 'sleepPending') {
              progRef.sleepState = 'sleeping';
              for (const tile of this._tiles.values()) {
                if (
                  (progRef.modelIds === undefined || progRef.modelIds.includes(tile.modelId)) &&
                  tile.stalePrev
                ) {
                  tile.needsStatefulRepair = true;
                }
              }
            }
          } else if (progRef.sleepState === 'sleepPending') {
            progRef.sleepState = 'active';
          }
        },
        () => {}
      )
      .finally(() => {
        slot.state = 'idle';
        slot.programRef = undefined;
        if (slot.deferredRelease) {
          slot.deferredRelease = false;
          if (slot.backing === backing) {
            slot.backing = undefined;
            slot.capacityTiles = 0;
          }
          this._manager.releaseBacking(backing);
        }
      });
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
      if (tile.refitEdgesBacking !== undefined) {
        this._pendingRelease.push(tile.refitEdgesBacking);
      }
      if (tile.refitLeafJobsBacking !== undefined) {
        this._pendingRelease.push(tile.refitLeafJobsBacking);
      }
      if (tile.refitInternalJobsBacking !== undefined) {
        this._pendingRelease.push(tile.refitInternalJobsBacking);
      }
      if (tile.refitRootJobsBacking !== undefined) {
        this._pendingRelease.push(tile.refitRootJobsBacking);
      }
    }
    this._tiles.clear();
    for (let i = 0; i < this._readbackSlots.length; i++) {
      const slot = this._readbackSlots[i]!;
      if (slot.backing !== undefined) {
        if (slot.state === 'mapping') {
          slot.deferredRelease = true;
        } else {
          this._pendingRelease.push(slot.backing);
          slot.backing = undefined;
          slot.capacityTiles = 0;
        }
      }
      slot.programRef = undefined;
    }
    if (this._customProgram !== undefined) {
      this._pendingRelease.push(this._customProgram.uniformBacking);
      this._customProgram = undefined;
    }
    if (this._reduceUniformBacking !== undefined) {
      this._pendingRelease.push(this._reduceUniformBacking);
    }
    if (this._computeUniformBacking !== undefined) {
      this._pendingRelease.push(this._computeUniformBacking);
    }
    if (this._refitUniformBacking !== undefined) {
      this._pendingRelease.push(this._refitUniformBacking);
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
    const slots = Math.max(1, tile.maxComponentIndex + 1);
    const data = new Float32Array(slots * COMP_FRAME_FLOATS);
    const dataU32 = new Uint32Array(data.buffer);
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
      // vec4f[0]: anchor - explodeOrigin in world meters (computed in Float64 before narrowing to f32),
      // w carries bitcast FeatureMaterialClass (P0-8: zero extra bytes).
      data[base] = this._tmpDelta.x;
      data[base + 1] = this._tmpDelta.y;
      data[base + 2] = this._tmpDelta.z;
      dataU32[base + 3] = (c.materialClass ?? 0) >>> 0;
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
