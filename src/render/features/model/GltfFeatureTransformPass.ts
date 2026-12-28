import type { Matrix4 } from '@cesium/core';
import {
  FEATURE_MATERIAL_OPAQUE,
  FEATURE_MATERIAL_TRANSLUCENT,
  type FeatureTransformProgramPatch,
  type FeatureTransformProgramRuntimeSnapshot,
  type FeatureTransformSleepState,
  type NormalizedFeatureTransformProgramOptions,
} from '../../../shared/protocol/FeatureTransformProgramProtocol.js';
import type {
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
  ComponentFramePacker,
  createCustomComputeBindGroupLayout,
  createCustomStatefulBindGroupLayout,
  CustomTransformProgramController,
  explodeModeIndex,
  ExplodeSnapshotTracker,
  packManualFeatureOverrides,
  type PendingStatefulProgramCommit,
} from '../featureTransform/CustomTransformProgramController.js';
import featureTransformMathCode from '../../gpu/shaderLibrary/featureTransformMath.wgsl';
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
  readonly drawBoundsBuffer: GPUBuffer;
  readonly compFramesBuffer: GPUBuffer;
  readonly transformTableBuffer: GPUBuffer;
  manualBuffer: GPUBuffer;
  hasManualOverrides: boolean;
  boundsReduced: boolean;
  boundsHasWritten: boolean;
  boundsCurrBank: 0 | 1;
  boundsPrevBank: -1 | 0 | 1;
  frameCurrBank: 0 | 1;
  framePrevBank: -1 | 0 | 1;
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

interface PendingGltfStatefulModelCommit {
  readonly state: ModelGpuTransformState;
  readonly nextStateInitialized: boolean;
  readonly nextStateReadSlot: 0 | 1;
  readonly nextWriteParity: 0 | 1;
  readonly nextStalePrev: boolean;
  readonly nextNeedsStatefulRepair: boolean;
}

interface PendingGltfTransformCommit {
  readonly reduceCommits: readonly ModelGpuTransformState[];
  readonly computeCommits: readonly {
    readonly state: ModelGpuTransformState;
    readonly nextWriteParity: 0 | 1;
  }[];
  readonly boundsCommits: readonly {
    readonly state: ModelGpuTransformState;
    readonly nextCurrBank: 0 | 1;
    readonly nextPrevBank: -1 | 0 | 1;
  }[];
  readonly statelessDispatchDelta: number;
  readonly statefulModelCommits: readonly PendingGltfStatefulModelCommit[];
  readonly statefulProgramCommit?: PendingStatefulProgramCommit<GPUBuffer> | undefined;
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
  private _initDrawBoundsPipeline!: PipelineHandle<GPUComputePipeline>;
  private _transformVerticesPipeline!: PipelineHandle<GPUComputePipeline>;
  private readonly _custom: CustomTransformProgramController<GPUBuffer, ModelGpuTransformState>;
  private readonly _explodeTracker = new ExplodeSnapshotTracker();
  private readonly _framePacker = new ComponentFramePacker();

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
  private _destroyed = false;

  private readonly _scratchToReduce: ModelGpuTransformState[] = [];
  private readonly _scratchToCompute: ModelGpuTransformState[] = [];
  private readonly _scratchStatefulJobs: { state: ModelGpuTransformState; op: 'init' | 'step' | 'repair' }[] =
    [];
  private readonly _scratchStatefulStepModels: ModelGpuTransformState[] = [];
  private readonly _scratchReduceDispatches: {
    state: ModelGpuTransformState;
    isInit: boolean;
    db?: DrawGpuBinding | undefined;
  }[] = [];
  private readonly _scratchDrawJobs: { state: ModelGpuTransformState; db: DrawGpuBinding }[] = [];

  private constructor(private readonly _backend: WebGPUBackend) {
    this._custom = new CustomTransformProgramController(
      _backend,
      {
        labelPrefix: 'gltf',
        createBuffer: (label, size, usage) => _backend.createBufferResource({ label, size, usage }),
        unwrapBuffer: (buf) => buf,
        queueRelease: (buf) => {
          this._pendingRelease.push(buf);
        },
        releaseImmediate: (buf) => {
          _backend.releaseBufferResource(buf);
        },
      },
      'GltfFeatureTransformPass'
    );
  }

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

  /** Return GPU-reduced double-buffered per-draw local AABB banks for OcclusionPass. */
  getModelDynamicBounds(modelId: number):
    | {
        readonly buffer: GPUBuffer;
        readonly currBank: 0 | 1;
        readonly prevBank: -1 | 0 | 1;
        readonly ready: boolean;
      }
    | undefined {
    const state = this._models.get(modelId);
    if (state === undefined) {
      return undefined;
    }
    return {
      buffer: state.drawBoundsBuffer,
      currBank: state.frameCurrBank,
      prevBank: state.framePrevBank,
      ready: state.boundsHasWritten || state.frameCurrBank === 0,
    };
  }

  get hasActiveCustomProgram(): boolean {
    return this._custom.hasActiveProgram;
  }

  doesCustomProgramCoverModel(modelId: number): boolean {
    return this._custom.doesCoverModel(modelId);
  }

  inspectCustomProgram(programId = 0): FeatureTransformProgramRuntimeSnapshot | null {
    return this._custom.inspect(programId);
  }

  /** Compile and activate a stateless or stateful custom WGSL FeatureTransformProgram for glTF models atomically. */
  async setCustomProgram(options: NormalizedFeatureTransformProgramOptions): Promise<void> {
    await this._custom.setProgram(
      this._customComputeLayout,
      this._customStatefulLayout,
      options,
      this._models,
      (state, isStatefulMode) => {
        if (!isStatefulMode && state.stateBuffer !== undefined) {
          this._pendingRelease.push(state.stateBuffer);
          state.stateBuffer = undefined;
          state.stateVec4s = 0;
        }
        state.stalePrev = false;
      }
    );
  }

  /** Update active custom program uniforms, origin anchor, boundsPolicy, or stateful controls without WGSL recompilation. */
  updateCustomProgram(patch: FeatureTransformProgramPatch): boolean {
    return this._custom.updateProgram(patch, this._models, {
      onResetStatefulUnit: (state) => {
        state.stalePrev = false;
      },
    });
  }

  clearCustomProgram(): boolean {
    return this._custom.clearProgram(this._models, (state) => {
      if (state.stateBuffer !== undefined) {
        this._pendingRelease.push(state.stateBuffer);
        state.stateBuffer = undefined;
        state.stateVec4s = 0;
      }
      state.stalePrev = false;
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

    this._customComputeLayout = await createCustomComputeBindGroupLayout(b);
    this._customStatefulLayout = await createCustomStatefulBindGroupLayout(b);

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
      { binding: 5, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
    ]);

    const reducePl = await b.pipelineLayouts.getOrCreate([this._reduceLayout, empty, empty, empty]);
    const computePl = await b.pipelineLayouts.getOrCreate([this._computeLayout, empty, empty, empty]);
    const vertexPl = await b.pipelineLayouts.getOrCreate([this._vertexLayout, empty, empty, empty]);

    const computeMod = await b.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'gltfFeatureTransform.compute',
        stage: 'compute',
        entryPoints: ['computeFeatureTransforms'],
        code: `${pcgHashCode}\n${featureTransformMathCode}\n${transformComputeCode}`,
      }),
    });
    this._modules.push(computeMod);

    const reduceMod = await b.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'gltfFeatureTransform.boundsReduce',
        stage: 'compute',
        entryPoints: ['initGltfFeatureBounds', 'reduceGltfFeatureBounds'],
        code: `${featureTransformMathCode}\n${boundsReduceCode}`,
      }),
    });
    this._modules.push(reduceMod);

    const vertexMod = await b.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'gltfFeatureTransform.vertex',
        stage: 'compute',
        entryPoints: ['initGltfDrawBounds', 'transformGltfVertices'],
        code: `${featureTransformMathCode}\n${vertexTransformCode}`,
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

    this._initDrawBoundsPipeline = await b.pipelineCompiler.acquireCompute({
      layout: vertexPl,
      compute: { module: vertexMod, entryPoint: 'initGltfDrawBounds' },
    });
    this._pipelines.push(this._initDrawBoundsPipeline);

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
    const drawBoundsBuffer = this._backend.createBufferResource({
      label: `gltf draw dynamic bounds m${modelId}`,
      size: Math.max(1, draws.length) * 16 * 4,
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
      drawBoundsBuffer,
      compFramesBuffer,
      transformTableBuffer,
      manualBuffer,
      hasManualOverrides: false,
      boundsReduced: false,
      boundsHasWritten: false,
      boundsCurrBank: 0,
      boundsPrevBank: -1,
      frameCurrBank: 0,
      framePrevBank: -1,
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
      if (db.draw.styledSubDraws !== undefined) {
        db.draw.command.indirect = undefined;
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

    const words = packManualFeatureOverrides(state.localCount, overrides);
    this._pendingRelease.push(state.manualBuffer);
    state.manualBuffer = this._backend.createBufferResource({
      label: `gltf feature manual m${modelId}`,
      size: words.byteLength,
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
    this._backend.releaseBufferResource(state.drawBoundsBuffer);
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
    const customProg = this._custom.program;
    const activeCustom = customProg !== undefined && customProg.enabled ? customProg : undefined;
    const activeStateful =
      activeCustom !== undefined && activeCustom.mode === 'stateful' ? activeCustom : undefined;
    const isModelStateful = (state: ModelGpuTransformState): boolean =>
      activeStateful !== undefined &&
      (activeStateful.modelIds === undefined || activeStateful.modelIds.includes(state.modelId));

    if (this._explodeTracker.update(explode, originEcef, safeLayerScale)) {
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
    const boundsCommits: {
      state: ModelGpuTransformState;
      nextCurrBank: 0 | 1;
      nextPrevBank: -1 | 0 | 1;
    }[] = [];
    const statefulModelCommits: PendingGltfStatefulModelCommit[] = [];
    let statefulProgramCommit: PendingStatefulProgramCommit<GPUBuffer> | undefined;
    let statelessDispatchDelta = 0;

    // Default stationary bank alignment: if a model does not transform vertices this frame,
    // its previous-frame HZB bank matches its current committed bank with 0 compute dispatches.
    for (const state of this._models.values()) {
      state.frameCurrBank = state.boundsCurrBank;
      state.framePrevBank = state.boundsHasWritten ? state.boundsCurrBank : -1;
    }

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
              boundsCommits,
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

    this._custom.flushDirtyUniforms(device);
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
        encodedReadback = this._custom.encodeSleepReadback(
          encoder,
          p,
          statefulStepModels,
          (s) => s.stateBuffer!,
          statefulStepTargetTick
        );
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

    // 3. Transform glTF vertex positions & reduce double-buffered per-draw local AABBs on GPU (skip pure 'repair').
    const drawJobs = this._scratchDrawJobs;
    drawJobs.length = 0;
    const initModels: { state: ModelGpuTransformState; writeBank: 0 | 1 }[] = [];
    const registerUpdatedModel = (state: ModelGpuTransformState): void => {
      const writeBank: 0 | 1 = state.boundsHasWritten ? ((state.boundsCurrBank ^ 1) as 0 | 1) : 0;
      const prevBank: -1 | 0 | 1 = state.boundsHasWritten ? state.boundsCurrBank : -1;
      state.frameCurrBank = writeBank;
      state.framePrevBank = prevBank;
      initModels.push({ state, writeBank });
      boundsCommits.push({ state, nextCurrBank: writeBank, nextPrevBank: prevBank });
      for (let d = 0; d < state.draws.length; d++) {
        drawJobs.push({ state, db: state.draws[d]! });
      }
    };
    for (let i = 0; i < toCompute.length; i++) {
      registerUpdatedModel(toCompute[i]!);
    }
    for (let j = 0; j < statefulJobs.length; j++) {
      const job = statefulJobs[j]!;
      if (job.op === 'init' || job.op === 'step') {
        registerUpdatedModel(job.state);
      }
    }
    if (drawJobs.length > 0) {
      const totalVtxSlices = initModels.length + drawJobs.length;
      this._ensureVertexUniformCapacity(totalVtxSlices);
      for (let m = 0; m < initModels.length; m++) {
        const { state, writeBank } = initModels[m]!;
        const w = m * strideWords;
        this._vertexUniformWords[w] = state.draws.length >>> 0;
        this._vertexUniformWords[w + 1] = state.localCount >>> 0;
        this._vertexUniformWords[w + 2] = 0;
        this._vertexUniformWords[w + 3] = 0;
        this._vertexUniformWords[w + 4] = 0;
        this._vertexUniformWords[w + 5] = 0;
        this._vertexUniformWords[w + 6] = writeBank >>> 0;
        this._vertexUniformWords[w + 7] = 0;
      }
      for (let i = 0; i < drawJobs.length; i++) {
        const { state, db } = drawJobs[i]!;
        const w = (initModels.length + i) * strideWords;
        this._vertexUniformWords[w] = db.draw.geometry.vertexCount >>> 0;
        this._vertexUniformWords[w + 1] = state.localCount >>> 0;
        this._vertexUniformWords[w + 2] = db.drawIndex >>> 0;
        this._vertexUniformWords[w + 3] = db.hasVertexLocalIds ? 1 : 0;
        this._vertexUniformWords[w + 4] = db.constLocalId >>> 0;
        this._vertexUniformWords[w + 5] = 0; // matBase = 0 in transformTableBuffer
        this._vertexUniformWords[w + 6] = state.frameCurrBank >>> 0;
        this._vertexUniformWords[w + 7] = 0;
      }
      device.queue.writeBuffer(
        this._vertexUniformBuffer,
        0,
        this._vertexUniformWords,
        0,
        totalVtxSlices * strideWords
      );

      const getDrawVertexBindGroup = (state: ModelGpuTransformState, db: DrawGpuBinding): GPUBindGroup => {
        if (db.vertexBindGroup === undefined || db.cachedVertexUniformBuffer !== this._vertexUniformBuffer) {
          db.vertexBindGroup = device.createBindGroup({
            layout: this._vertexLayout.layout,
            entries: [
              { binding: 0, resource: { buffer: this._vertexUniformBuffer, offset: 0, size: 32 } },
              { binding: 1, resource: { buffer: db.draw.geometry.positions } },
              { binding: 2, resource: { buffer: db.vertexLocalIdsBuffer ?? this._dummyU32Buffer } },
              { binding: 3, resource: { buffer: state.transformTableBuffer } },
              { binding: 4, resource: { buffer: db.dstPositions } },
              { binding: 5, resource: { buffer: state.drawBoundsBuffer } },
            ],
          });
          db.cachedVertexUniformBuffer = this._vertexUniformBuffer;
        }
        return db.vertexBindGroup;
      };

      const vtxPass = encoder.beginComputePass({ label: 'gltf.featureVertexTransform' });
      vtxPass.setPipeline(this._initDrawBoundsPipeline.pipeline!);
      for (let m = 0; m < initModels.length; m++) {
        const { state } = initModels[m]!;
        if (state.draws.length > 0) {
          vtxPass.setBindGroup(0, getDrawVertexBindGroup(state, state.draws[0]!), [m * UNIFORM_STRIDE]);
          vtxPass.dispatchWorkgroups(Math.ceil(state.draws.length / 64), 1, 1);
        }
      }
      vtxPass.setPipeline(this._transformVerticesPipeline.pipeline!);
      for (let i = 0; i < drawJobs.length; i++) {
        const { state, db } = drawJobs[i]!;
        vtxPass.setBindGroup(0, getDrawVertexBindGroup(state, db), [(initModels.length + i) * UNIFORM_STRIDE]);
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
      boundsCommits,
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
      for (let i = 0; i < commit.boundsCommits.length; i++) {
        const b = commit.boundsCommits[i]!;
        b.state.boundsHasWritten = true;
        b.state.boundsCurrBank = b.nextCurrBank;
        b.state.boundsPrevBank = b.nextPrevBank;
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
    }
    this._custom.settle(
      submitted,
      this._models,
      commit?.statefulProgramCommit,
      commit?.statelessDispatchDelta ?? 0
    );
    if ((submitted || this._destroyed) && this._pendingRelease.length > 0) {
      for (const buf of this._pendingRelease) {
        this._backend.releaseBufferResource(buf);
      }
      this._pendingRelease.length = 0;
    }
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
    this._custom.destroy();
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
    const { data, dataU32, origin, ux, uy, uz } = this._framePacker.allocateDefaultBuffer(
      state.draws.length,
      originEcef,
      upEcef
    );
    for (let i = 0; i < state.draws.length; i++) {
      const drawHost = state.draws[i]!.draw;
      const isTranslucent =
        drawHost.styleTranslucent === true ||
        (drawHost.data.color !== undefined && drawHost.data.color[3] < 0.999);
      this._framePacker.writeSlot(
        data,
        dataU32,
        i,
        drawHost.world,
        origin,
        ux,
        uy,
        uz,
        isTranslucent ? FEATURE_MATERIAL_TRANSLUCENT : FEATURE_MATERIAL_OPAQUE
      );
    }
    this._backend.device.queue.writeBuffer(state.compFramesBuffer, 0, data);
  }
}
