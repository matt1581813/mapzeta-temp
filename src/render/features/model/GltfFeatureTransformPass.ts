import { Cartesian3, Matrix3, Matrix4 } from '@cesium/core';
import {
  FEATURE_MATERIAL_OPAQUE,
  FEATURE_MATERIAL_TRANSLUCENT,
  type FeatureTransformProgramMode,
  type FeatureTransformProgramPatch,
  type FeatureTransformProgramRuntimeSnapshot,
  type FeatureTransformSleepState,
  type NormalizedFeatureBoundsPolicy,
  type NormalizedFeatureTransformProgramOptions,
  type NormalizedFeatureUniformLayout,
} from '../../../shared/protocol/FeatureTransformProgramProtocol.js';
import type {
  ModelExplodeMode,
  NormalizedModelExplodeOptions,
  NormalizedModelFeatureTransform,
} from '../../../shared/protocol/ModelStyleProtocol.js';
import type { IndexedDraw } from '../../gpu/IndexedDraw.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { BindGroupLayoutRecord } from '../../gpu/shaders/BindGroupLayoutCache.js';
import type { PipelineHandle } from '../../gpu/shaders/PipelineHandle.js';
import type { ShaderModuleHandle } from '../../gpu/shaders/ShaderModuleHandle.js';
import { createShaderSource } from '../../gpu/shaders/ShaderSource.js';
import {
  compileFeatureTransformProgram,
  type CompiledFeatureTransformProgram,
} from '../virtualGeometry/unified/FeatureTransformShaderCompiler.js';
import pcgHashCode from '../../gpu/shaderLibrary/pcgHash.wgsl';
import transformComputeCode from '../virtualGeometry/unified/shaders/naniteFeatureTransformCompute.wgsl';
import boundsReduceCode from './shaders/gltfFeatureBoundsReduce.wgsl';
import vertexTransformCode from './shaders/gltfFeatureVertexTransform.wgsl';

const STAGE_COMPUTE = 4;
const UNIFORM_STRIDE = 256;
const INITIAL_MODELS_CAPACITY = 64;
const INITIAL_DRAWS_CAPACITY = 256;
const BOUNDS_WORDS_PER_FEATURE = 8;
const COMP_FRAME_FLOATS = 32;
const MANUAL_RECORD_WORDS = 16;
const TRANSFORM_STRIDE_WORDS = 24;

export interface GltfTransformDrawHost {
  readonly data: {
    readonly geometry: number;
    readonly sourceNode?: number | undefined;
    readonly sourceMesh?: number | undefined;
    readonly sourcePrimitive?: number | undefined;
    readonly nullFeatureId?: number | undefined;
    readonly color?: readonly [number, number, number, number] | undefined;
  };
  readonly geometry: {
    readonly positions: GPUBuffer;
    readonly vertexCount: number;
    readonly featureIds?: Uint32Array<ArrayBuffer> | undefined;
  };
  readonly world: Matrix4;
  readonly command: IndexedDraw;
  readonly styleTranslucent?: boolean | undefined;
  readonly styledSubDraws?: readonly { readonly command: IndexedDraw }[] | undefined;
}

interface DrawGpuBinding {
  readonly drawIndex: number;
  readonly draw: GltfTransformDrawHost;
  readonly hasVertexLocalIds: boolean;
  readonly constLocalId: number;
  readonly vertexLocalIdsBuffer: GPUBuffer | undefined;
  readonly dstPositions: GPUBuffer;
  /** FeatureId -> localId mapping for EXT_mesh_features draws. */
  readonly featureIdToLocal: Map<number, number> | undefined;
  vertexBindGroup?: GPUBindGroup | undefined;
  cachedVertexUniformBuffer?: GPUBuffer | undefined;
}

interface ModelGpuTransformState {
  readonly modelId: number;
  readonly localCount: number;
  readonly draws: readonly DrawGpuBinding[];
  readonly boundsBuffer: GPUBuffer;
  readonly compFramesBuffer: GPUBuffer;
  readonly transformTableBuffer: GPUBuffer;
  manualBuffer: GPUBuffer;
  hasManualOverrides: boolean;
  boundsReduced: boolean;
  writeParity: 0 | 1;
  hasWrittenOnce: boolean;
  needsCompute: boolean;
  compFramesUploaded: boolean;
  lastOriginX: number;
  lastOriginY: number;
  lastOriginZ: number;
  lastUpX: number;
  lastUpY: number;
  lastUpZ: number;
  computeBindGroup?: GPUBindGroup | undefined;
  cachedManualBuffer?: GPUBuffer | undefined;
  cachedComputeUniformBuffer?: GPUBuffer | undefined;
  customComputeBindGroup?: GPUBindGroup | undefined;
  cachedCustomManualBuffer?: GPUBuffer | undefined;
  cachedCustomUniformBuffer?: GPUBuffer | undefined;
  cachedCustomUserUniformBuffer?: GPUBuffer | undefined;
  cachedCustomPipeline?: GPUComputePipeline | undefined;
  stateBuffer?: GPUBuffer | undefined;
  stateVec4s: number;
  stateInitialized: boolean;
  stateReadSlot: 0 | 1;
  stalePrev: boolean;
  needsStatefulRepair: boolean;
  cachedCustomStateBuffer?: GPUBuffer | undefined;
}

interface ActiveGltfCustomProgram {
  readonly id: string;
  readonly mode: FeatureTransformProgramMode;
  readonly compiled: CompiledFeatureTransformProgram;
  readonly uniformBuffer: GPUBuffer;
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
  framesSinceReadback: number;
}

interface GltfSleepReadbackSlot {
  buffer: GPUBuffer | undefined;
  capacityModels: number;
  state: 'idle' | 'encoded' | 'mapping';
  modelCount: number;
  pendingWakeRevision: number;
  programRef: ActiveGltfCustomProgram | undefined;
  deferredRelease: boolean;
}

interface PendingGltfStatefulModelCommit {
  readonly state: ModelGpuTransformState;
  readonly nextStateInitialized: boolean;
  readonly nextStateReadSlot: 0 | 1;
  readonly nextWriteParity: 0 | 1;
  readonly nextStalePrev: boolean;
  readonly nextNeedsStatefulRepair: boolean;
}

interface PendingGltfStatefulProgramCommit {
  readonly program: ActiveGltfCustomProgram;
  readonly nextAccumulatorSeconds: number;
  readonly nextLastEncodeTimeMs: number;
  readonly nextTimeSeconds: number;
  readonly nextSimulationTick: number;
  readonly nextSleepState: FeatureTransformSleepState;
  readonly nextFramesSinceReadback: number;
  readonly dispatchDelta: number;
}

interface PendingGltfTransformCommit {
  readonly reduceCommits: readonly ModelGpuTransformState[];
  readonly computeCommits: readonly {
    readonly state: ModelGpuTransformState;
    readonly nextWriteParity: 0 | 1;
  }[];
  readonly statelessDispatchDelta: number;
  readonly statefulModelCommits: readonly PendingGltfStatefulModelCommit[];
  readonly statefulProgramCommit?: PendingGltfStatefulProgramCommit | undefined;
}

function explodeModeIndex(mode: ModelExplodeMode): number {
  return mode === 'layered' ? 1 : mode === 'spiral' ? 2 : 0;
}

/**
 * Pure-GPU compute pass for static glTF models: reduces per-feature/per-primitive local centroids,
 * computes explode + manual 3x4 affine matrices (reusing the unified Nanite compute kernel), and
 * writes transformed vertex positions into per-draw storage+vertex buffers so opaque, OIT glass,
 * GPU picking, and selection outlines all follow exploded/transformed geometry automatically.
 */
export class GltfFeatureTransformPass {
  private readonly _modules: ShaderModuleHandle[] = [];
  private readonly _pipelines: PipelineHandle<GPUComputePipeline>[] = [];
  private _reduceLayout!: BindGroupLayoutRecord;
  private _computeLayout!: BindGroupLayoutRecord;
  private _customComputeLayout!: BindGroupLayoutRecord;
  private _customStatefulLayout!: BindGroupLayoutRecord;
  private _vertexLayout!: BindGroupLayoutRecord;
  private _initBoundsPipeline!: PipelineHandle<GPUComputePipeline>;
  private _reduceBoundsPipeline!: PipelineHandle<GPUComputePipeline>;
  private _computeTransformsPipeline!: PipelineHandle<GPUComputePipeline>;
  private _transformVerticesPipeline!: PipelineHandle<GPUComputePipeline>;
  private _customProgram: ActiveGltfCustomProgram | undefined;

  private _reduceUniformBuffer!: GPUBuffer;
  private _computeUniformBuffer!: GPUBuffer;
  private _vertexUniformBuffer!: GPUBuffer;
  private _dummyU32Buffer!: GPUBuffer;
  private _dummySpawnBuffer!: GPUBuffer;

  private _reduceUniformCapacity = INITIAL_DRAWS_CAPACITY;
  private _computeUniformCapacity = INITIAL_MODELS_CAPACITY;
  private _vertexUniformCapacity = INITIAL_DRAWS_CAPACITY;
  private _reduceUniformWords = new Uint32Array((INITIAL_DRAWS_CAPACITY * UNIFORM_STRIDE) / 4);
  private _computeUniformWords = new Uint32Array((INITIAL_MODELS_CAPACITY * UNIFORM_STRIDE) / 4);
  private _computeUniformFloats = new Float32Array(this._computeUniformWords.buffer);
  private _vertexUniformWords = new Uint32Array((INITIAL_DRAWS_CAPACITY * UNIFORM_STRIDE) / 4);

  private readonly _models = new Map<number, ModelGpuTransformState>();
  private readonly _pendingRelease: GPUBuffer[] = [];
  private _pendingCommit: PendingGltfTransformCommit | undefined;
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

  private readonly _scratchToReduce: ModelGpuTransformState[] = [];
  private readonly _scratchToCompute: ModelGpuTransformState[] = [];
  private readonly _scratchStatefulJobs: { state: ModelGpuTransformState; op: 'init' | 'step' | 'repair' }[] =
    [];
  private readonly _scratchStatefulStepModels: ModelGpuTransformState[] = [];
  private readonly _readbackSlots: [GltfSleepReadbackSlot, GltfSleepReadbackSlot] = [
    {
      buffer: undefined,
      capacityModels: 0,
      state: 'idle',
      modelCount: 0,
      pendingWakeRevision: 0,
      programRef: undefined,
      deferredRelease: false,
    },
    {
      buffer: undefined,
      capacityModels: 0,
      state: 'idle',
      modelCount: 0,
      pendingWakeRevision: 0,
      programRef: undefined,
      deferredRelease: false,
    },
  ];
  private readonly _scratchReduceDispatches: {
    state: ModelGpuTransformState;
    isInit: boolean;
    db?: DrawGpuBinding | undefined;
  }[] = [];
  private readonly _scratchDrawJobs: { state: ModelGpuTransformState; db: DrawGpuBinding }[] = [];

  private readonly _tmpMat3 = new Matrix3();
  private readonly _tmpInvMat3 = new Matrix3();
  private readonly _tmpDelta = new Cartesian3();
  private readonly _tmpOrigin = new Cartesian3();
  private readonly _tmpAnchor = new Cartesian3();

  private constructor(private readonly _backend: WebGPUBackend) {}

  static async create(backend: WebGPUBackend): Promise<GltfFeatureTransformPass> {
    const pass = new GltfFeatureTransformPass(backend);
    try {
      await pass._prepare();
      return pass;
    } catch (error) {
      pass.destroy();
      throw error;
    }
  }

  get activeModelCount(): number {
    return this._models.size;
  }

  hasModel(modelId: number): boolean {
    return this._models.has(modelId);
  }

  get hasActiveCustomProgram(): boolean {
    return this._customProgram !== undefined && this._customProgram.enabled;
  }

  doesCustomProgramCoverModel(modelId: number): boolean {
    const p = this._customProgram;
    if (p === undefined || !p.enabled) {
      return false;
    }
    return p.modelIds === undefined || p.modelIds.includes(modelId);
  }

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
      refitCount: 0,
    });
  }

  /** Compile and activate a stateless or stateful custom WGSL FeatureTransformProgram for glTF models atomically. */
  async setCustomProgram(options: NormalizedFeatureTransformProgramOptions): Promise<void> {
    if (this._destroyed) {
      throw new Error('GltfFeatureTransformPass is destroyed.');
    }
    const targetLayout = options.mode === 'stateful' ? this._customStatefulLayout : this._customComputeLayout;
    const compiled = await compileFeatureTransformProgram(this._backend, targetLayout, options);
    if (this._destroyed) {
      return;
    }
    const uniformBuffer = this._backend.createBufferResource({
      label: `gltf custom feature uniforms ${options.id}`,
      size: options.uniformLayout.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const uniformBytes = new Uint8Array(options.initialUniformBytes);
    this._backend.device.queue.writeBuffer(
      uniformBuffer,
      0,
      uniformBytes.buffer,
      uniformBytes.byteOffset,
      uniformBytes.byteLength
    );
    if (this._customProgram !== undefined) {
      this._pendingRelease.push(this._customProgram.uniformBuffer);
    }
    this._customProgram = {
      id: options.id,
      mode: options.mode,
      compiled,
      uniformBuffer,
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
      framesSinceReadback: 0,
    };
    for (const state of this._models.values()) {
      if (options.mode !== 'stateful' && state.stateBuffer !== undefined) {
        this._pendingRelease.push(state.stateBuffer);
        state.stateBuffer = undefined;
        state.stateVec4s = 0;
      }
      state.stateInitialized = false;
      state.stateReadSlot = 0;
      state.stalePrev = false;
      state.needsStatefulRepair = false;
      state.customComputeBindGroup = undefined;
      state.cachedCustomStateBuffer = undefined;
      state.needsCompute = true;
    }
  }

  /** Update active custom program uniforms, origin anchor, boundsPolicy, or stateful controls without WGSL recompilation. */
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
          `Custom glTF program "${p.id}" uniform byteLength mismatch (${patch.uniformBytes.byteLength} !== ${p.uniformLayout.byteLength}).`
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
          for (const state of this._models.values()) {
            state.needsCompute = true;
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
          for (const state of this._models.values()) {
            if ((p.modelIds === undefined || p.modelIds.includes(state.modelId)) && state.stalePrev) {
              state.needsStatefulRepair = true;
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
      for (const state of this._models.values()) {
        if (p.modelIds === undefined || p.modelIds.includes(state.modelId)) {
          state.stateInitialized = false;
          state.stateReadSlot = 0;
          state.stalePrev = false;
          state.needsStatefulRepair = false;
          state.needsCompute = true;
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
      for (const state of this._models.values()) {
        if (p.modelIds === undefined || p.modelIds.includes(state.modelId)) {
          state.needsCompute = true;
        }
      }
    }
    return changed;
  }

  clearCustomProgram(): boolean {
    if (this._customProgram === undefined) {
      return false;
    }
    this._pendingRelease.push(this._customProgram.uniformBuffer);
    this._customProgram = undefined;
    for (const state of this._models.values()) {
      if (state.stateBuffer !== undefined) {
        this._pendingRelease.push(state.stateBuffer);
        state.stateBuffer = undefined;
        state.stateVec4s = 0;
      }
      state.stateInitialized = false;
      state.stateReadSlot = 0;
      state.stalePrev = false;
      state.needsStatefulRepair = false;
      state.customComputeBindGroup = undefined;
      state.cachedCustomStateBuffer = undefined;
      state.needsCompute = true;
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
        buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 32 },
      },
      { binding: 1, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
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

    this._vertexLayout = await layout([
      {
        binding: 0,
        visibility: STAGE_COMPUTE,
        buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 32 },
      },
      { binding: 1, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
    ]);

    const reducePl = await b.pipelineLayouts.getOrCreate([this._reduceLayout, empty, empty, empty]);
    const computePl = await b.pipelineLayouts.getOrCreate([this._computeLayout, empty, empty, empty]);
    const vertexPl = await b.pipelineLayouts.getOrCreate([this._vertexLayout, empty, empty, empty]);

    const computeMod = await b.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'gltfFeatureTransform.compute',
        stage: 'compute',
        entryPoints: ['computeFeatureTransforms'],
        code: `${pcgHashCode}\n${transformComputeCode}`,
      }),
    });
    this._modules.push(computeMod);

    const reduceMod = await b.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'gltfFeatureTransform.boundsReduce',
        stage: 'compute',
        entryPoints: ['initGltfFeatureBounds', 'reduceGltfFeatureBounds'],
        code: boundsReduceCode,
      }),
    });
    this._modules.push(reduceMod);

    const vertexMod = await b.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'gltfFeatureTransform.vertex',
        stage: 'compute',
        entryPoints: ['transformGltfVertices'],
        code: vertexTransformCode,
      }),
    });
    this._modules.push(vertexMod);

    this._initBoundsPipeline = await b.pipelineCompiler.acquireCompute({
      layout: reducePl,
      compute: { module: reduceMod, entryPoint: 'initGltfFeatureBounds' },
    });
    this._pipelines.push(this._initBoundsPipeline);

    this._reduceBoundsPipeline = await b.pipelineCompiler.acquireCompute({
      layout: reducePl,
      compute: { module: reduceMod, entryPoint: 'reduceGltfFeatureBounds' },
    });
    this._pipelines.push(this._reduceBoundsPipeline);

    this._computeTransformsPipeline = await b.pipelineCompiler.acquireCompute({
      layout: computePl,
      compute: { module: computeMod, entryPoint: 'computeFeatureTransforms' },
    });
    this._pipelines.push(this._computeTransformsPipeline);

    this._transformVerticesPipeline = await b.pipelineCompiler.acquireCompute({
      layout: vertexPl,
      compute: { module: vertexMod, entryPoint: 'transformGltfVertices' },
    });
    this._pipelines.push(this._transformVerticesPipeline);

    this._reduceUniformBuffer = b.createBufferResource({
      label: 'gltf feature bounds reduce uniforms',
      size: this._reduceUniformCapacity * UNIFORM_STRIDE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._computeUniformBuffer = b.createBufferResource({
      label: 'gltf feature transform compute uniforms',
      size: this._computeUniformCapacity * UNIFORM_STRIDE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._vertexUniformBuffer = b.createBufferResource({
      label: 'gltf feature vertex transform uniforms',
      size: this._vertexUniformCapacity * UNIFORM_STRIDE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._dummySpawnBuffer = b.createBufferResource({
      label: 'gltf feature shatter spawn dummy',
      size: 80,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    b.device.queue.writeBuffer(this._dummySpawnBuffer, 0, new Uint32Array(20));
    this._dummyU32Buffer = b.createBufferResource({
      label: 'gltf feature transform dummy u32',
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
  }

  /** Activate or refresh GPU transform buffers for one static glTF model. */
  ensureModel(modelId: number, draws: readonly GltfTransformDrawHost[]): void {
    if (this._destroyed || draws.length === 0) {
      return;
    }
    const existing = this._models.get(modelId);
    if (existing !== undefined && existing.draws.length === draws.length) {
      let same = true;
      for (let i = 0; i < draws.length; i++) {
        if (existing.draws[i]!.draw !== draws[i]) {
          same = false;
          break;
        }
      }
      if (same) {
        this.syncDrawPositions(modelId);
        return;
      }
    }
    if (existing !== undefined) {
      this.removeModel(modelId);
    }

    let nextLocalId = 0;
    const drawBindings: DrawGpuBinding[] = [];
    for (let i = 0; i < draws.length; i++) {
      const draw = draws[i]!;
      const vertexCount = Math.max(1, draw.geometry.vertexCount);
      const byteSize = Math.max(16, Math.ceil((vertexCount * 12) / 4) * 4);
      const dstPositions = this._backend.createBufferResource({
        label: `gltf transformed positions m${modelId} d${i}`,
        size: byteSize,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });

      const fids = draw.geometry.featureIds;
      if (fids !== undefined && fids.length >= draw.geometry.vertexCount && draw.geometry.vertexCount > 0) {
        const fidToLocal = new Map<number, number>();
        const nullId = draw.data.nullFeatureId;
        const vertLocals = new Uint32Array(draw.geometry.vertexCount);
        for (let v = 0; v < draw.geometry.vertexCount; v++) {
          const fid = fids[v]!;
          if (fid === nullId) {
            vertLocals[v] = 0xffffffff;
            continue;
          }
          let lid = fidToLocal.get(fid);
          if (lid === undefined) {
            lid = nextLocalId++;
            fidToLocal.set(fid, lid);
          }
          vertLocals[v] = lid;
        }
        const vertIdsBuf = this._backend.createBufferResource({
          label: `gltf vertex localIds m${modelId} d${i}`,
          size: Math.max(16, vertLocals.byteLength),
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
        this._backend.device.queue.writeBuffer(vertIdsBuf, 0, vertLocals);
        drawBindings.push({
          drawIndex: i,
          draw,
          hasVertexLocalIds: true,
          constLocalId: 0,
          vertexLocalIdsBuffer: vertIdsBuf,
          dstPositions,
          featureIdToLocal: fidToLocal,
        });
      } else {
        const lid = nextLocalId++;
        drawBindings.push({
          drawIndex: i,
          draw,
          hasVertexLocalIds: false,
          constLocalId: lid,
          vertexLocalIdsBuffer: undefined,
          dstPositions,
          featureIdToLocal: undefined,
        });
      }
    }

    const localCount = Math.max(1, nextLocalId);
    const boundsBuffer = this._backend.createBufferResource({
      label: `gltf feature bounds m${modelId}`,
      size: localCount * BOUNDS_WORDS_PER_FEATURE * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const compFramesBuffer = this._backend.createBufferResource({
      label: `gltf comp frames m${modelId}`,
      size: Math.max(1, draws.length) * COMP_FRAME_FLOATS * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const transformTableBuffer = this._backend.createBufferResource({
      label: `gltf feature transform table m${modelId}`,
      size: (4 + localCount * TRANSFORM_STRIDE_WORDS) * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const manualBuffer = this._backend.createBufferResource({
      label: `gltf feature manual empty m${modelId}`,
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });

    const state: ModelGpuTransformState = {
      modelId,
      localCount,
      draws: drawBindings,
      boundsBuffer,
      compFramesBuffer,
      transformTableBuffer,
      manualBuffer,
      hasManualOverrides: false,
      boundsReduced: false,
      writeParity: 0,
      hasWrittenOnce: false,
      needsCompute: true,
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
      stalePrev: false,
      needsStatefulRepair: false,
    };
    this._models.set(modelId, state);
    this.syncDrawPositions(modelId);
  }

  /** Re-bind draw.command.positions and styledSubDraws positions to GPU transformed vertex buffers. */
  syncDrawPositions(modelId: number): void {
    const state = this._models.get(modelId);
    if (state === undefined) {
      return;
    }
    for (const db of state.draws) {
      db.draw.command.positions = db.dstPositions;
      db.draw.command.indirect = undefined;
      if (db.draw.styledSubDraws !== undefined) {
        for (const sub of db.draw.styledSubDraws) {
          sub.command.positions = db.dstPositions;
          sub.command.indirect = undefined;
        }
      }
    }
  }

  /** Upload per-draw / per-feature manual transform overrides resolved from GltfStyleController. */
  setManualOverrides(
    modelId: number,
    resolveOverride: (
      drawIndex: number,
      draw: GltfTransformDrawHost,
      featureId: number | undefined
    ) => NormalizedModelFeatureTransform | undefined
  ): void {
    const state = this._models.get(modelId);
    if (state === undefined) {
      return;
    }
    const overrides = new Map<number, NormalizedModelFeatureTransform>();
    for (const db of state.draws) {
      if (db.featureIdToLocal !== undefined) {
        for (const [fid, lid] of db.featureIdToLocal) {
          const tr = resolveOverride(db.drawIndex, db.draw, fid);
          if (tr !== undefined) {
            overrides.set(lid, tr);
          }
        }
      } else {
        const tr = resolveOverride(db.drawIndex, db.draw, undefined);
        if (tr !== undefined) {
          overrides.set(db.constLocalId, tr);
        }
      }
    }

    if (overrides.size === 0) {
      if (state.hasManualOverrides) {
        this._pendingRelease.push(state.manualBuffer);
        state.manualBuffer = this._backend.createBufferResource({
          label: `gltf feature manual empty m${modelId}`,
          size: 16,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
        state.hasManualOverrides = false;
        state.needsCompute = true;
      }
      return;
    }

    const totalWords = state.localCount + overrides.size * MANUAL_RECORD_WORDS;
    const words = new Uint32Array(totalWords);
    const floats = new Float32Array(words.buffer);
    let cursor = state.localCount;
    for (const [lid, tr] of overrides) {
      words[lid] = cursor >>> 0;
      if (tr.kind === 'matrix') {
        words[cursor] = 0;
        words[cursor + 1] = 0;
        for (let k = 0; k < 12; k++) {
          floats[cursor + 4 + k] = tr.rows[k]!;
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
    this._pendingRelease.push(state.manualBuffer);
    state.manualBuffer = this._backend.createBufferResource({
      label: `gltf feature manual m${modelId}`,
      size: totalWords * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this._backend.device.queue.writeBuffer(state.manualBuffer, 0, words);
    state.hasManualOverrides = true;
    state.needsCompute = true;
  }

  /** Restore original geometry vertex buffers and release all GPU transform buffers for one glTF model. */
  removeModel(modelId: number): void {
    const state = this._models.get(modelId);
    if (state === undefined) {
      return;
    }
    this._models.delete(modelId);
    for (const db of state.draws) {
      db.draw.command.positions = db.draw.geometry.positions;
      if (db.draw.styledSubDraws !== undefined) {
        for (const sub of db.draw.styledSubDraws) {
          sub.command.positions = db.draw.geometry.positions;
        }
      }
      this._backend.releaseBufferResource(db.dstPositions);
      if (db.vertexLocalIdsBuffer !== undefined) {
        this._backend.releaseBufferResource(db.vertexLocalIdsBuffer);
      }
    }
    this._backend.releaseBufferResource(state.boundsBuffer);
    this._backend.releaseBufferResource(state.compFramesBuffer);
    this._backend.releaseBufferResource(state.transformTableBuffer);
    this._backend.releaseBufferResource(state.manualBuffer);
    if (state.stateBuffer !== undefined) {
      this._backend.releaseBufferResource(state.stateBuffer);
    }
  }

  /** Invalidate model placement frames when configure({ modelMatrix, scale }) updates a glTF model. */
  invalidateModelPlacement(modelId: number): void {
    const state = this._models.get(modelId);
    if (state !== undefined) {
      state.compFramesUploaded = false;
      state.needsCompute = true;
    }
  }

  /** Encode GPU bounds reduce, matrix compute, and vertex transform passes for dirty glTF models. */
  encode(
    encoder: GPUCommandEncoder,
    explode: NormalizedModelExplodeOptions | undefined,
    originEcef: readonly [number, number, number],
    upEcef: readonly [number, number, number],
    layerHeightScale: number,
    nowMs = performance.now()
  ): boolean {
    if (this._destroyed || this._models.size === 0) {
      return false;
    }
    const device = this._backend.device;
    const safeLayerScale = Math.max(0.5, layerHeightScale);
    const activeCustom =
      this._customProgram !== undefined && this._customProgram.enabled ? this._customProgram : undefined;
    const activeStateful =
      activeCustom !== undefined && activeCustom.mode === 'stateful' ? activeCustom : undefined;
    const isModelStateful = (state: ModelGpuTransformState): boolean =>
      activeStateful !== undefined &&
      (activeStateful.modelIds === undefined || activeStateful.modelIds.includes(state.modelId));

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
      originEcef[0] !== this._lastExplodeOriginX ||
      originEcef[1] !== this._lastExplodeOriginY ||
      originEcef[2] !== this._lastExplodeOriginZ;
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
      this._lastExplodeOriginX = originEcef[0];
      this._lastExplodeOriginY = originEcef[1];
      this._lastExplodeOriginZ = originEcef[2];
      this._lastExplodeModelIds = explodeIds === undefined ? undefined : explodeIds.slice();
      for (const state of this._models.values()) {
        if (!isModelStateful(state)) {
          state.needsCompute = true;
        }
      }
    }

    const effectiveOriginEcef = activeCustom?.originEcef ?? originEcef;

    const toReduce = this._scratchToReduce;
    const toCompute = this._scratchToCompute;
    const statefulJobs = this._scratchStatefulJobs;
    const statefulStepModels = this._scratchStatefulStepModels;
    toReduce.length = 0;
    toCompute.length = 0;
    statefulJobs.length = 0;
    statefulStepModels.length = 0;

    let statefulSubSteps = 0;
    let nextStatefulAccum = 0;
    let nextStatefulTime = 0;
    let nextStatefulTick = 0;
    let nextStatefulLastMs = -1;
    let nextStatefulSleep: FeatureTransformSleepState = 'active';
    let nextStatefulFramesSinceRb = 0;
    let anyStatefulUninit = false;
    let hasInitializedStatefulModel = false;
    let hasAnyStatefulModel = false;

    if (activeStateful !== undefined) {
      nextStatefulAccum = activeStateful.accumulatorSeconds;
      nextStatefulTime = activeStateful.timeSeconds;
      nextStatefulTick = activeStateful.simulationTick;
      nextStatefulLastMs = activeStateful.lastEncodeTimeMs;
      nextStatefulSleep = activeStateful.sleepState;
      nextStatefulFramesSinceRb = activeStateful.framesSinceReadback;
      for (const state of this._models.values()) {
        if (!isModelStateful(state)) {
          continue;
        }
        hasAnyStatefulModel = true;
        const requiredBytes = 16 + 2 * state.localCount * activeStateful.stateVec4s * 16;
        if (state.stateBuffer === undefined || state.stateVec4s !== activeStateful.stateVec4s) {
          if (state.stateBuffer !== undefined) {
            this._pendingRelease.push(state.stateBuffer);
          }
          state.stateBuffer = this._backend.createBufferResource({
            label: `gltf stateful feature state m${state.modelId}`,
            size: requiredBytes,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
          });
          state.stateVec4s = activeStateful.stateVec4s;
          state.stateInitialized = false;
          state.stateReadSlot = 0;
          state.customComputeBindGroup = undefined;
          state.cachedCustomStateBuffer = undefined;
        }
        if (!state.stateInitialized) {
          anyStatefulUninit = true;
        } else {
          hasInitializedStatefulModel = true;
        }
      }
      if (hasInitializedStatefulModel && !activeStateful.paused && activeStateful.sleepState !== 'sleeping') {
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

    for (const state of this._models.values()) {
      if (
        !state.compFramesUploaded ||
        state.lastOriginX !== effectiveOriginEcef[0] ||
        state.lastOriginY !== effectiveOriginEcef[1] ||
        state.lastOriginZ !== effectiveOriginEcef[2] ||
        state.lastUpX !== upEcef[0] ||
        state.lastUpY !== upEcef[1] ||
        state.lastUpZ !== upEcef[2]
      ) {
        this._uploadDrawFrames(state, effectiveOriginEcef, upEcef);
        state.compFramesUploaded = true;
        state.lastOriginX = effectiveOriginEcef[0];
        state.lastOriginY = effectiveOriginEcef[1];
        state.lastOriginZ = effectiveOriginEcef[2];
        state.lastUpX = upEcef[0];
        state.lastUpY = upEcef[1];
        state.lastUpZ = upEcef[2];
        if (!isModelStateful(state)) {
          state.needsCompute = true;
        }
      }
      if (!state.boundsReduced) {
        toReduce.push(state);
      }
      if (isModelStateful(state)) {
        const p = activeStateful!;
        if (!state.stateInitialized) {
          statefulJobs.push({ state, op: 'init' });
        } else if (!p.paused && p.sleepState !== 'sleeping' && statefulSubSteps > 0) {
          statefulJobs.push({ state, op: 'step' });
          statefulStepModels.push(state);
        } else if (state.stalePrev || state.needsStatefulRepair) {
          statefulJobs.push({ state, op: 'repair' });
        }
      } else if (!state.boundsReduced || state.needsCompute) {
        toCompute.push(state);
      }
    }

    const reduceCommits: ModelGpuTransformState[] = [];
    const computeCommits: { state: ModelGpuTransformState; nextWriteParity: 0 | 1 }[] = [];
    const statefulModelCommits: PendingGltfStatefulModelCommit[] = [];
    let statefulProgramCommit: PendingGltfStatefulProgramCommit | undefined;
    let statelessDispatchDelta = 0;

    // 1. One-time GPU per-feature bounds/centroid reduction per newly active glTF model (unbounded, transactional).
    if (toReduce.length > 0) {
      const strideWords = UNIFORM_STRIDE / 4;
      const dispatches = this._scratchReduceDispatches;
      dispatches.length = 0;
      for (let i = 0; i < toReduce.length; i++) {
        const state = toReduce[i]!;
        dispatches.push({ state, isInit: true });
        for (let d = 0; d < state.draws.length; d++) {
          dispatches.push({ state, isInit: false, db: state.draws[d]! });
        }
        reduceCommits.push(state);
      }
      this._ensureReduceUniformCapacity(dispatches.length);
      for (let i = 0; i < dispatches.length; i++) {
        const d = dispatches[i]!;
        const w = i * strideWords;
        if (d.isInit) {
          this._reduceUniformWords[w] = 0;
          this._reduceUniformWords[w + 1] = d.state.localCount >>> 0;
          this._reduceUniformWords[w + 2] = 0;
          this._reduceUniformWords[w + 3] = 0;
          this._reduceUniformWords[w + 4] = 0;
        } else {
          const db = d.db!;
          this._reduceUniformWords[w] = db.draw.geometry.vertexCount >>> 0;
          this._reduceUniformWords[w + 1] = d.state.localCount >>> 0;
          this._reduceUniformWords[w + 2] = db.drawIndex >>> 0;
          this._reduceUniformWords[w + 3] = db.hasVertexLocalIds ? 1 : 0;
          this._reduceUniformWords[w + 4] = db.constLocalId >>> 0;
        }
      }
      device.queue.writeBuffer(
        this._reduceUniformBuffer,
        0,
        this._reduceUniformWords,
        0,
        dispatches.length * strideWords
      );
      const pass = encoder.beginComputePass({ label: 'gltf.featureBoundsReduce' });
      for (let i = 0; i < dispatches.length; i++) {
        const d = dispatches[i]!;
        const srcPos = d.isInit ? d.state.draws[0]!.draw.geometry.positions : d.db!.draw.geometry.positions;
        const vertIds = d.isInit
          ? this._dummyU32Buffer
          : (d.db!.vertexLocalIdsBuffer ?? this._dummyU32Buffer);
        const bg = device.createBindGroup({
          layout: this._reduceLayout.layout,
          entries: [
            { binding: 0, resource: { buffer: this._reduceUniformBuffer, offset: 0, size: 32 } },
            { binding: 1, resource: { buffer: srcPos } },
            { binding: 2, resource: { buffer: vertIds } },
            { binding: 3, resource: { buffer: d.state.boundsBuffer } },
          ],
        });
        pass.setPipeline(
          d.isInit ? this._initBoundsPipeline.pipeline! : this._reduceBoundsPipeline.pipeline!
        );
        pass.setBindGroup(0, bg, [i * UNIFORM_STRIDE]);
        if (d.isInit) {
          pass.dispatchWorkgroups(Math.ceil(d.state.localCount / 64), 1, 1);
        } else {
          const vc = d.db!.draw.geometry.vertexCount;
          if (vc > 0) {
            pass.dispatchWorkgroups(Math.ceil(vc / 64), 1, 1);
          }
        }
      }
      pass.end();
      dispatches.length = 0;
    }

    const totalComputeSlices = toCompute.length + statefulJobs.length;
    if (totalComputeSlices === 0) {
      if (
        activeStateful !== undefined &&
        hasAnyStatefulModel &&
        !activeStateful.paused &&
        activeStateful.sleepState !== 'sleeping'
      ) {
        statefulProgramCommit = {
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
      this._pendingCommit =
        reduceCommits.length > 0 || statefulProgramCommit !== undefined
          ? {
              reduceCommits,
              computeCommits,
              statelessDispatchDelta: 0,
              statefulModelCommits,
              statefulProgramCommit,
            }
          : undefined;
      toReduce.length = 0;
      return false;
    }

    // 2. Compute per-feature 3x4 affine matrices on GPU (unbounded, transactional; reuses Nanite compute kernel).
    const strideWords = UNIFORM_STRIDE / 4;
    this._ensureComputeUniformCapacity(totalComputeSlices);
    const explodeActive = explode !== undefined && explode.enabled;
    const modeIdx = explodeActive ? explodeModeIndex(explode.mode) : 0;
    const progress = explodeActive ? explode.progress : 0;
    const radius = explodeActive ? explode.radius : 0;
    const spin = explodeActive ? explode.spin : 0;
    const targetScale = explodeActive ? explode.scale : 1;

    for (let i = 0; i < toCompute.length; i++) {
      const state = toCompute[i]!;
      const modelCustom =
        activeCustom !== undefined &&
        activeCustom.mode === 'stateless' &&
        (activeCustom.modelIds === undefined || activeCustom.modelIds.includes(state.modelId));
      const modelExplodes =
        !modelCustom &&
        explodeActive &&
        (explode.modelIds === undefined || explode.modelIds.includes(state.modelId));
      const writeBoth = !state.hasWrittenOnce;
      const writeParity: 0 | 1 = writeBoth ? 0 : state.writeParity === 0 ? 1 : 0;

      const w = i * strideWords;
      this._computeUniformWords[w] = state.localCount >>> 0;
      this._computeUniformWords[w + 1] = 0;
      this._computeUniformWords[w + 2] = 0; // transformTableBuffer starts at word 0
      if (modelCustom) {
        const flags = (writeParity & 1) | (1 << 1) | (writeBoth ? 4 : 0) | 8;
        this._computeUniformWords[w + 3] = flags >>> 0;
        this._computeUniformFloats[w + 4] = activeCustom!.timeSeconds;
        this._computeUniformFloats[w + 5] = 0;
        this._computeUniformFloats[w + 6] = safeLayerScale;
        this._computeUniformFloats[w + 7] = 0;
        this._computeUniformWords[w + 8] = state.modelId >>> 0;
        this._computeUniformWords[w + 9] = state.hasManualOverrides ? 1 : 0;
        this._computeUniformWords[w + 10] = state.draws.length >>> 0;
        this._computeUniformWords[w + 11] = 1; // hasBounds
        this._computeUniformFloats[w + 12] = 0;
        this._computeUniformFloats[w + 13] = 0;
        this._computeUniformFloats[w + 14] = 0;
        this._computeUniformWords[w + 15] = 0;
        this._computeUniformWords[w + 16] = 0;
        this._computeUniformWords[w + 17] = 0;
        this._computeUniformWords[w + 18] = 0;
        this._computeUniformWords[w + 19] = 0;
        statelessDispatchDelta++;
      } else {
        const flags =
          (writeParity & 1) | (1 << 1) | (writeBoth ? 4 : 0) | (modelExplodes ? 8 : 0) | ((modeIdx & 3) << 4);
        this._computeUniformWords[w + 3] = flags >>> 0;
        this._computeUniformFloats[w + 4] = modelExplodes ? progress : 0;
        this._computeUniformFloats[w + 5] = modelExplodes ? radius : 0;
        this._computeUniformFloats[w + 6] = modelExplodes ? spin : 0;
        this._computeUniformFloats[w + 7] = modelExplodes ? targetScale : 1;
        this._computeUniformWords[w + 8] = state.modelId >>> 0;
        this._computeUniformWords[w + 9] = state.hasManualOverrides ? 1 : 0;
        this._computeUniformWords[w + 10] = state.draws.length >>> 0;
        this._computeUniformWords[w + 11] = 1; // hasBounds
        this._computeUniformFloats[w + 12] = 0;
        this._computeUniformFloats[w + 13] = 0;
        this._computeUniformFloats[w + 14] = 0;
        this._computeUniformFloats[w + 15] = safeLayerScale;
      }

      computeCommits.push({ state, nextWriteParity: writeParity });
    }

    let didStatefulInit = false;
    let didStatefulStep = false;
    let statefulStepTargetTick = activeStateful !== undefined ? activeStateful.simulationTick : 0;
    if (activeStateful !== undefined && statefulStepModels.length > 0 && statefulSubSteps > 0) {
      didStatefulStep = true;
      statefulStepTargetTick = activeStateful.simulationTick + statefulSubSteps;
    }

    for (let j = 0; j < statefulJobs.length; j++) {
      const job = statefulJobs[j]!;
      const state = job.state;
      const p = activeStateful!;
      const w = (toCompute.length + j) * strideWords;
      this._computeUniformWords[w] = state.localCount >>> 0;
      this._computeUniformWords[w + 1] = 0;
      this._computeUniformWords[w + 2] = 0;
      this._computeUniformWords[w + 8] = state.modelId >>> 0;
      this._computeUniformWords[w + 9] = state.hasManualOverrides ? 1 : 0;
      this._computeUniformWords[w + 10] = state.draws.length >>> 0;
      this._computeUniformWords[w + 11] = 1;
      this._computeUniformFloats[w + 12] = 0;
      this._computeUniformFloats[w + 13] = 0;
      this._computeUniformFloats[w + 14] = 0;
      this._computeUniformWords[w + 15] = 0;

      if (job.op === 'init') {
        didStatefulInit = true;
        this._computeUniformWords[w + 3] = (0 | 2 | 4 | 8) >>> 0;
        this._computeUniformFloats[w + 4] = 0;
        this._computeUniformFloats[w + 5] = 0;
        this._computeUniformFloats[w + 6] = safeLayerScale;
        this._computeUniformFloats[w + 7] = 0;
        this._computeUniformWords[w + 16] = 0;
        this._computeUniformWords[w + 17] = 0;
        this._computeUniformWords[w + 18] = p.wakeRevision >>> 0;
        this._computeUniformWords[w + 19] = 0;
        statefulModelCommits.push({
          state,
          nextStateInitialized: true,
          nextStateReadSlot: 0,
          nextWriteParity: 0,
          nextStalePrev: false,
          nextNeedsStatefulRepair: false,
        });
      } else if (job.op === 'step') {
        const writeBoth = !state.hasWrittenOnce;
        const writeParity: 0 | 1 = writeBoth ? 0 : state.writeParity === 0 ? 1 : 0;
        const readSlot = state.stateReadSlot;
        const nextReadSlot: 0 | 1 = readSlot === 0 ? 1 : 0;
        this._computeUniformWords[w + 3] = ((writeParity & 1) | 2 | (writeBoth ? 4 : 0) | 8) >>> 0;
        this._computeUniformFloats[w + 4] = p.timeSeconds;
        this._computeUniformFloats[w + 5] = p.fixedStepSeconds;
        this._computeUniformFloats[w + 6] = safeLayerScale;
        this._computeUniformFloats[w + 7] = 0;
        this._computeUniformWords[w + 16] = readSlot >>> 0;
        this._computeUniformWords[w + 17] = statefulSubSteps >>> 0;
        this._computeUniformWords[w + 18] = p.wakeRevision >>> 0;
        this._computeUniformWords[w + 19] = statefulStepTargetTick >>> 0;
        statefulModelCommits.push({
          state,
          nextStateInitialized: true,
          nextStateReadSlot: nextReadSlot,
          nextWriteParity: writeParity,
          nextStalePrev: !writeBoth,
          nextNeedsStatefulRepair: false,
        });
      } else {
        const activeParity = state.writeParity;
        this._computeUniformWords[w + 3] = (activeParity | 2 | 4) >>> 0;
        this._computeUniformFloats[w + 4] = p.timeSeconds;
        this._computeUniformFloats[w + 5] = 0;
        this._computeUniformFloats[w + 6] = safeLayerScale;
        this._computeUniformFloats[w + 7] = 0;
        this._computeUniformWords[w + 16] = state.stateReadSlot >>> 0;
        this._computeUniformWords[w + 17] = 0;
        this._computeUniformWords[w + 18] = p.wakeRevision >>> 0;
        this._computeUniformWords[w + 19] = p.simulationTick >>> 0;
        statefulModelCommits.push({
          state,
          nextStateInitialized: true,
          nextStateReadSlot: state.stateReadSlot,
          nextWriteParity: activeParity,
          nextStalePrev: false,
          nextNeedsStatefulRepair: false,
        });
      }
    }

    if (activeCustom !== undefined && activeCustom.uniformDirty) {
      device.queue.writeBuffer(
        activeCustom.uniformBuffer,
        0,
        activeCustom.uniformBytes.buffer,
        activeCustom.uniformBytes.byteOffset,
        activeCustom.uniformBytes.byteLength
      );
      activeCustom.uniformDirty = false;
    }
    device.queue.writeBuffer(
      this._computeUniformBuffer,
      0,
      this._computeUniformWords,
      0,
      totalComputeSlices * strideWords
    );

    if (toCompute.length > 0) {
      const matPass = encoder.beginComputePass({ label: 'gltf.featureTransformCompute' });
      let boundMatPipe: GPUComputePipeline | undefined;
      for (let i = 0; i < toCompute.length; i++) {
        const state = toCompute[i]!;
        const modelCustom =
          activeCustom !== undefined &&
          activeCustom.mode === 'stateless' &&
          (activeCustom.modelIds === undefined || activeCustom.modelIds.includes(state.modelId));
        if (modelCustom) {
          const customPipe = activeCustom!.compiled.pipeline;
          if (boundMatPipe !== customPipe) {
            matPass.setPipeline(customPipe);
            boundMatPipe = customPipe;
          }
          if (
            state.customComputeBindGroup === undefined ||
            state.cachedCustomManualBuffer !== state.manualBuffer ||
            state.cachedCustomUniformBuffer !== this._computeUniformBuffer ||
            state.cachedCustomUserUniformBuffer !== activeCustom!.uniformBuffer ||
            state.cachedCustomPipeline !== customPipe
          ) {
            state.customComputeBindGroup = device.createBindGroup({
              layout: this._customComputeLayout.layout,
              entries: [
                { binding: 0, resource: { buffer: this._computeUniformBuffer, offset: 0, size: 80 } },
                { binding: 1, resource: { buffer: state.boundsBuffer } },
                { binding: 2, resource: { buffer: state.compFramesBuffer } },
                { binding: 3, resource: { buffer: state.manualBuffer } },
                { binding: 4, resource: { buffer: state.transformTableBuffer } },
                {
                  binding: 5,
                  resource: {
                    buffer: activeCustom!.uniformBuffer,
                    offset: 0,
                    size: activeCustom!.uniformLayout.byteLength,
                  },
                },
              ],
            });
            state.cachedCustomManualBuffer = state.manualBuffer;
            state.cachedCustomUniformBuffer = this._computeUniformBuffer;
            state.cachedCustomUserUniformBuffer = activeCustom!.uniformBuffer;
            state.cachedCustomPipeline = customPipe;
          }
          matPass.setBindGroup(0, state.customComputeBindGroup, [i * UNIFORM_STRIDE]);
          matPass.dispatchWorkgroups(Math.ceil(state.localCount / 64), 1, 1);
        } else {
          const builtinPipe = this._computeTransformsPipeline.pipeline!;
          if (boundMatPipe !== builtinPipe) {
            matPass.setPipeline(builtinPipe);
            boundMatPipe = builtinPipe;
          }
          if (
            state.computeBindGroup === undefined ||
            state.cachedManualBuffer !== state.manualBuffer ||
            state.cachedComputeUniformBuffer !== this._computeUniformBuffer
          ) {
            state.computeBindGroup = device.createBindGroup({
              layout: this._computeLayout.layout,
              entries: [
                { binding: 0, resource: { buffer: this._computeUniformBuffer, offset: 0, size: 64 } },
                { binding: 1, resource: { buffer: state.boundsBuffer } },
                { binding: 2, resource: { buffer: state.compFramesBuffer } },
                { binding: 3, resource: { buffer: state.manualBuffer } },
                { binding: 4, resource: { buffer: state.transformTableBuffer } },
              ],
            });
            state.cachedManualBuffer = state.manualBuffer;
            state.cachedComputeUniformBuffer = this._computeUniformBuffer;
          }
          matPass.setBindGroup(0, state.computeBindGroup, [i * UNIFORM_STRIDE]);
          matPass.dispatchWorkgroups(Math.ceil(state.localCount / 64), 1, 1);
        }
      }
      matPass.end();
    }

    if (activeStateful !== undefined && statefulJobs.length > 0) {
      const p = activeStateful;
      const getStatefulBindGroup = (state: ModelGpuTransformState): GPUBindGroup => {
        const stateBuf = state.stateBuffer!;
        if (
          state.customComputeBindGroup === undefined ||
          state.cachedCustomManualBuffer !== state.manualBuffer ||
          state.cachedCustomUniformBuffer !== this._computeUniformBuffer ||
          state.cachedCustomUserUniformBuffer !== p.uniformBuffer ||
          state.cachedCustomStateBuffer !== stateBuf ||
          state.cachedCustomPipeline !== p.compiled.pipeline
        ) {
          state.customComputeBindGroup = device.createBindGroup({
            layout: this._customStatefulLayout.layout,
            entries: [
              { binding: 0, resource: { buffer: this._computeUniformBuffer, offset: 0, size: 80 } },
              { binding: 1, resource: { buffer: state.boundsBuffer } },
              { binding: 2, resource: { buffer: state.compFramesBuffer } },
              { binding: 3, resource: { buffer: state.manualBuffer } },
              { binding: 4, resource: { buffer: state.transformTableBuffer } },
              {
                binding: 5,
                resource: { buffer: p.uniformBuffer, offset: 0, size: p.uniformLayout.byteLength },
              },
              { binding: 6, resource: { buffer: stateBuf } },
              { binding: 7, resource: { buffer: this._dummySpawnBuffer } },
            ],
          });
          state.cachedCustomManualBuffer = state.manualBuffer;
          state.cachedCustomUniformBuffer = this._computeUniformBuffer;
          state.cachedCustomUserUniformBuffer = p.uniformBuffer;
          state.cachedCustomStateBuffer = stateBuf;
          state.cachedCustomPipeline = p.compiled.pipeline;
        }
        return state.customComputeBindGroup;
      };

      for (let j = 0; j < statefulStepModels.length; j++) {
        encoder.clearBuffer(statefulStepModels[j]!.stateBuffer!, 0, 4);
      }

      if (didStatefulInit) {
        const initPass = encoder.beginComputePass({ label: 'gltf.statefulFeatureInit' });
        initPass.setPipeline(p.compiled.initPipeline!);
        for (let j = 0; j < statefulJobs.length; j++) {
          const job = statefulJobs[j]!;
          if (job.op !== 'init') {
            continue;
          }
          initPass.setBindGroup(0, getStatefulBindGroup(job.state), [
            (toCompute.length + j) * UNIFORM_STRIDE,
          ]);
          initPass.dispatchWorkgroups(Math.ceil(job.state.localCount / 64), 1, 1);
        }
        initPass.end();
      }

      if (didStatefulStep) {
        const stepPass = encoder.beginComputePass({ label: 'gltf.statefulFeatureStep' });
        stepPass.setPipeline(p.compiled.pipeline);
        for (let j = 0; j < statefulJobs.length; j++) {
          const job = statefulJobs[j]!;
          if (job.op !== 'step') {
            continue;
          }
          stepPass.setBindGroup(0, getStatefulBindGroup(job.state), [
            (toCompute.length + j) * UNIFORM_STRIDE,
          ]);
          stepPass.dispatchWorkgroups(Math.ceil(job.state.localCount / 64), 1, 1);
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
        const repairPass = encoder.beginComputePass({ label: 'gltf.statefulFeatureRepair' });
        repairPass.setPipeline(p.compiled.repairPipeline!);
        for (let j = 0; j < statefulJobs.length; j++) {
          const job = statefulJobs[j]!;
          if (job.op !== 'repair') {
            continue;
          }
          repairPass.setBindGroup(0, getStatefulBindGroup(job.state), [
            (toCompute.length + j) * UNIFORM_STRIDE,
          ]);
          repairPass.dispatchWorkgroups(Math.ceil(job.state.localCount / 64), 1, 1);
        }
        repairPass.end();
      }

      let encodedReadback = false;
      if (
        didStatefulStep &&
        p.autoSleep &&
        !anyStatefulUninit &&
        (p.framesSinceReadback >= 1 || p.sleepState === 'sleepPending')
      ) {
        const slot = this._readbackSlots.find((s) => s.state === 'idle');
        if (slot !== undefined) {
          const modelCount = statefulStepModels.length;
          if (slot.buffer === undefined || slot.capacityModels < modelCount) {
            if (slot.buffer !== undefined) {
              this._pendingRelease.push(slot.buffer);
            }
            const nextCap = Math.max(4, modelCount);
            slot.buffer = this._backend.createBufferResource({
              label: 'gltf stateful activeCount readback',
              size: nextCap * 16,
              usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
            });
            slot.capacityModels = nextCap;
          }
          for (let k = 0; k < modelCount; k++) {
            encoder.copyBufferToBuffer(statefulStepModels[k]!.stateBuffer!, 0, slot.buffer, k * 16, 16);
          }
          slot.state = 'encoded';
          slot.modelCount = modelCount;
          slot.pendingWakeRevision = p.wakeRevision;
          slot.programRef = p;
          encodedReadback = true;
        }
      }

      const nextSleep: FeatureTransformSleepState =
        p.sleepState === 'preparing' && (didStatefulInit || didStatefulStep) ? 'active' : p.sleepState;
      statefulProgramCommit = {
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

    // 3. Transform glTF vertex positions on GPU only for models whose current matrix updated (skip pure 'repair').
    const drawJobs = this._scratchDrawJobs;
    drawJobs.length = 0;
    for (let i = 0; i < toCompute.length; i++) {
      const state = toCompute[i]!;
      for (let d = 0; d < state.draws.length; d++) {
        drawJobs.push({ state, db: state.draws[d]! });
      }
    }
    for (let j = 0; j < statefulJobs.length; j++) {
      const job = statefulJobs[j]!;
      if (job.op === 'init' || job.op === 'step') {
        for (let d = 0; d < job.state.draws.length; d++) {
          drawJobs.push({ state: job.state, db: job.state.draws[d]! });
        }
      }
    }
    if (drawJobs.length > 0) {
      this._ensureVertexUniformCapacity(drawJobs.length);
      for (let i = 0; i < drawJobs.length; i++) {
        const { state, db } = drawJobs[i]!;
        const w = i * strideWords;
        this._vertexUniformWords[w] = db.draw.geometry.vertexCount >>> 0;
        this._vertexUniformWords[w + 1] = state.localCount >>> 0;
        this._vertexUniformWords[w + 2] = db.drawIndex >>> 0;
        this._vertexUniformWords[w + 3] = db.hasVertexLocalIds ? 1 : 0;
        this._vertexUniformWords[w + 4] = db.constLocalId >>> 0;
        this._vertexUniformWords[w + 5] = 0; // matBase = 0 in transformTableBuffer
        this._vertexUniformWords[w + 6] = 0;
        this._vertexUniformWords[w + 7] = 0;
      }
      device.queue.writeBuffer(
        this._vertexUniformBuffer,
        0,
        this._vertexUniformWords,
        0,
        drawJobs.length * strideWords
      );

      const vtxPass = encoder.beginComputePass({ label: 'gltf.featureVertexTransform' });
      vtxPass.setPipeline(this._transformVerticesPipeline.pipeline!);
      for (let i = 0; i < drawJobs.length; i++) {
        const { state, db } = drawJobs[i]!;
        if (db.vertexBindGroup === undefined || db.cachedVertexUniformBuffer !== this._vertexUniformBuffer) {
          db.vertexBindGroup = device.createBindGroup({
            layout: this._vertexLayout.layout,
            entries: [
              { binding: 0, resource: { buffer: this._vertexUniformBuffer, offset: 0, size: 32 } },
              { binding: 1, resource: { buffer: db.draw.geometry.positions } },
              { binding: 2, resource: { buffer: db.vertexLocalIdsBuffer ?? this._dummyU32Buffer } },
              { binding: 3, resource: { buffer: state.transformTableBuffer } },
              { binding: 4, resource: { buffer: db.dstPositions } },
            ],
          });
          db.cachedVertexUniformBuffer = this._vertexUniformBuffer;
        }
        vtxPass.setBindGroup(0, db.vertexBindGroup, [i * UNIFORM_STRIDE]);
        const vc = db.draw.geometry.vertexCount;
        if (vc > 0) {
          vtxPass.dispatchWorkgroups(Math.ceil(vc / 64), 1, 1);
        }
      }
      vtxPass.end();
    }

    const anyMoved = drawJobs.length > 0;
    this._pendingCommit = {
      reduceCommits,
      computeCommits,
      statelessDispatchDelta,
      statefulModelCommits,
      statefulProgramCommit,
    };
    drawJobs.length = 0;
    toReduce.length = 0;
    toCompute.length = 0;
    statefulJobs.length = 0;
    statefulStepModels.length = 0;
    return anyMoved;
  }

  /** Commit or roll back encoded glTF reduction/parity/stateful simulation state once frame submission settles. */
  settle(submitted = true): void {
    const commit = this._pendingCommit;
    this._pendingCommit = undefined;
    if (submitted && commit !== undefined) {
      for (let i = 0; i < commit.reduceCommits.length; i++) {
        commit.reduceCommits[i]!.boundsReduced = true;
      }
      for (let i = 0; i < commit.computeCommits.length; i++) {
        const c = commit.computeCommits[i]!;
        c.state.writeParity = c.nextWriteParity;
        c.state.hasWrittenOnce = true;
        c.state.needsCompute = false;
      }
      for (let i = 0; i < commit.statefulModelCommits.length; i++) {
        const s = commit.statefulModelCommits[i]!;
        s.state.stateInitialized = s.nextStateInitialized;
        s.state.stateReadSlot = s.nextStateReadSlot;
        s.state.writeParity = s.nextWriteParity;
        s.state.hasWrittenOnce = true;
        s.state.stalePrev = s.nextStalePrev;
        s.state.needsStatefulRepair = s.nextNeedsStatefulRepair;
        s.state.needsCompute = false;
      }
      if (this._customProgram !== undefined && commit.statelessDispatchDelta > 0) {
        this._customProgram.dispatchCount += commit.statelessDispatchDelta;
      }
      const sp = commit.statefulProgramCommit;
      if (sp !== undefined && this._customProgram === sp.program) {
        sp.program.accumulatorSeconds = sp.nextAccumulatorSeconds;
        sp.program.lastEncodeTimeMs = sp.nextLastEncodeTimeMs;
        sp.program.timeSeconds = sp.nextTimeSeconds;
        sp.program.simulationTick = sp.nextSimulationTick;
        sp.program.sleepState = sp.nextSleepState;
        sp.program.framesSinceReadback = sp.nextFramesSinceReadback;
        sp.program.dispatchCount += sp.dispatchDelta;
      }
      for (let i = 0; i < this._readbackSlots.length; i++) {
        const slot = this._readbackSlots[i]!;
        if (slot.state === 'encoded' && slot.buffer !== undefined) {
          this._startSleepReadback(slot);
        }
      }
    } else if (!submitted) {
      for (let i = 0; i < this._readbackSlots.length; i++) {
        const slot = this._readbackSlots[i]!;
        if (slot.state === 'encoded') {
          slot.state = 'idle';
          slot.programRef = undefined;
        }
      }
    }
    if ((submitted || this._destroyed) && this._pendingRelease.length > 0) {
      for (const buf of this._pendingRelease) {
        this._backend.releaseBufferResource(buf);
      }
      this._pendingRelease.length = 0;
    }
  }

  private _startSleepReadback(slot: GltfSleepReadbackSlot): void {
    const buffer = slot.buffer!;
    const modelCount = slot.modelCount;
    const expectedWakeRev = slot.pendingWakeRevision;
    const progRef = slot.programRef;
    slot.state = 'mapping';
    const byteLen = modelCount * 16;
    void buffer
      .mapAsync(1 /* GPUMapMode.READ */, 0, byteLen)
      .then(
        () => {
          let totalActive = 0;
          try {
            const words = new Uint32Array(buffer.getMappedRange(0, byteLen));
            for (let k = 0; k < modelCount; k++) {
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
          if (expectedWakeRev !== progRef.wakeRevision) {
            return;
          }
          progRef.activeCount = totalActive;
          let anyUninit = false;
          for (const state of this._models.values()) {
            if (
              (progRef.modelIds === undefined || progRef.modelIds.includes(state.modelId)) &&
              !state.stateInitialized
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
              for (const state of this._models.values()) {
                if (
                  (progRef.modelIds === undefined || progRef.modelIds.includes(state.modelId)) &&
                  state.stalePrev
                ) {
                  state.needsStatefulRepair = true;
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
          if (slot.buffer === buffer) {
            slot.buffer = undefined;
            slot.capacityModels = 0;
          }
          this._backend.releaseBufferResource(buffer);
        }
      });
  }

  private _ensureReduceUniformCapacity(required: number): void {
    if (required <= this._reduceUniformCapacity) {
      return;
    }
    let nextCap = this._reduceUniformCapacity;
    while (nextCap < required) {
      nextCap *= 2;
    }
    const nextBuf = this._backend.createBufferResource({
      label: 'gltf feature bounds reduce uniforms',
      size: nextCap * UNIFORM_STRIDE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._pendingRelease.push(this._reduceUniformBuffer);
    this._reduceUniformBuffer = nextBuf;
    this._reduceUniformCapacity = nextCap;
    this._reduceUniformWords = new Uint32Array((nextCap * UNIFORM_STRIDE) / 4);
  }

  private _ensureComputeUniformCapacity(required: number): void {
    if (required <= this._computeUniformCapacity) {
      return;
    }
    let nextCap = this._computeUniformCapacity;
    while (nextCap < required) {
      nextCap *= 2;
    }
    const nextBuf = this._backend.createBufferResource({
      label: 'gltf feature transform compute uniforms',
      size: nextCap * UNIFORM_STRIDE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._pendingRelease.push(this._computeUniformBuffer);
    this._computeUniformBuffer = nextBuf;
    this._computeUniformCapacity = nextCap;
    this._computeUniformWords = new Uint32Array((nextCap * UNIFORM_STRIDE) / 4);
    this._computeUniformFloats = new Float32Array(this._computeUniformWords.buffer);
  }

  private _ensureVertexUniformCapacity(required: number): void {
    if (required <= this._vertexUniformCapacity) {
      return;
    }
    let nextCap = this._vertexUniformCapacity;
    while (nextCap < required) {
      nextCap *= 2;
    }
    const nextBuf = this._backend.createBufferResource({
      label: 'gltf feature vertex transform uniforms',
      size: nextCap * UNIFORM_STRIDE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._pendingRelease.push(this._vertexUniformBuffer);
    this._vertexUniformBuffer = nextBuf;
    this._vertexUniformCapacity = nextCap;
    this._vertexUniformWords = new Uint32Array((nextCap * UNIFORM_STRIDE) / 4);
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (const id of Array.from(this._models.keys())) {
      this.removeModel(id);
    }
    for (let i = 0; i < this._readbackSlots.length; i++) {
      const slot = this._readbackSlots[i]!;
      if (slot.buffer !== undefined) {
        if (slot.state === 'mapping') {
          slot.deferredRelease = true;
        } else {
          this._pendingRelease.push(slot.buffer);
          slot.buffer = undefined;
          slot.capacityModels = 0;
        }
      }
      slot.programRef = undefined;
    }
    if (this._customProgram !== undefined) {
      this._pendingRelease.push(this._customProgram.uniformBuffer);
      this._customProgram = undefined;
    }
    this.settle();
    if (this._reduceUniformBuffer !== undefined) {
      this._backend.releaseBufferResource(this._reduceUniformBuffer);
    }
    if (this._computeUniformBuffer !== undefined) {
      this._backend.releaseBufferResource(this._computeUniformBuffer);
    }
    if (this._vertexUniformBuffer !== undefined) {
      this._backend.releaseBufferResource(this._vertexUniformBuffer);
    }
    if (this._dummyU32Buffer !== undefined) {
      this._backend.releaseBufferResource(this._dummyU32Buffer);
    }
    if (this._dummySpawnBuffer !== undefined) {
      this._backend.releaseBufferResource(this._dummySpawnBuffer);
    }
    for (const p of this._pipelines) {
      this._backend.pipelineCompiler.release(p);
    }
    this._pipelines.length = 0;
    for (const m of this._modules) {
      this._backend.shaderCompiler.release(m);
    }
    this._modules.length = 0;
  }

  private _uploadDrawFrames(
    state: ModelGpuTransformState,
    originEcef: readonly [number, number, number],
    upEcef: readonly [number, number, number]
  ): void {
    const slots = Math.max(1, state.draws.length);
    const data = new Float32Array(slots * COMP_FRAME_FLOATS);
    const dataU32 = new Uint32Array(data.buffer);
    const origin = Cartesian3.fromElements(originEcef[0], originEcef[1], originEcef[2], this._tmpOrigin);
    const upLenRaw = Math.hypot(upEcef[0], upEcef[1], upEcef[2]);
    const ux = upLenRaw > 1e-9 ? upEcef[0] / upLenRaw : 0;
    const uy = upLenRaw > 1e-9 ? upEcef[1] / upLenRaw : 0;
    const uz = upLenRaw > 1e-9 ? upEcef[2] / upLenRaw : 1;

    for (let i = 0; i < slots; i++) {
      const b = i * COMP_FRAME_FLOATS;
      data[b + 4] = ux;
      data[b + 5] = uy;
      data[b + 6] = uz;
      data[b + 8] = 1;
      data[b + 13] = 1;
      data[b + 18] = 1;
      data[b + 20] = 1;
      data[b + 25] = 1;
      data[b + 30] = 1;
    }

    for (let i = 0; i < state.draws.length; i++) {
      const drawHost = state.draws[i]!.draw;
      const m = drawHost.world;
      Matrix4.getTranslation(m, this._tmpAnchor);
      Matrix4.getMatrix3(m, this._tmpMat3);
      Cartesian3.subtract(this._tmpAnchor, origin, this._tmpDelta);
      let invOk = true;
      try {
        Matrix3.inverse(this._tmpMat3, this._tmpInvMat3);
      } catch {
        invOk = false;
      }
      const isTranslucent =
        drawHost.styleTranslucent === true ||
        (drawHost.data.color !== undefined && drawHost.data.color[3] < 0.999);
      const base = i * COMP_FRAME_FLOATS;
      data[base] = this._tmpDelta.x;
      data[base + 1] = this._tmpDelta.y;
      data[base + 2] = this._tmpDelta.z;
      dataU32[base + 3] = (isTranslucent ? FEATURE_MATERIAL_TRANSLUCENT : FEATURE_MATERIAL_OPAQUE) >>> 0;
      data[base + 4] = ux;
      data[base + 5] = uy;
      data[base + 6] = uz;
      data[base + 7] = 0;
      if (invOk) {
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
    this._backend.device.queue.writeBuffer(state.compFramesBuffer, 0, data);
  }
}
