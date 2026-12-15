import { Cartesian3, Matrix3, Matrix4 } from '@cesium/core';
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
import transformComputeCode from '../virtualGeometry/unified/shaders/naniteFeatureTransformCompute.wgsl';
import boundsReduceCode from './shaders/gltfFeatureBoundsReduce.wgsl';
import vertexTransformCode from './shaders/gltfFeatureVertexTransform.wgsl';

const STAGE_COMPUTE = 4;
const UNIFORM_STRIDE = 256;
const MAX_MODELS_PER_PASS = 64;
const MAX_DRAWS_PER_PASS = 256;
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
  };
  readonly geometry: {
    readonly positions: GPUBuffer;
    readonly vertexCount: number;
    readonly featureIds?: Uint32Array<ArrayBuffer> | undefined;
  };
  readonly world: Matrix4;
  readonly command: IndexedDraw;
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
  compFramesKey: string;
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
  private _vertexLayout!: BindGroupLayoutRecord;
  private _initBoundsPipeline!: PipelineHandle<GPUComputePipeline>;
  private _reduceBoundsPipeline!: PipelineHandle<GPUComputePipeline>;
  private _computeTransformsPipeline!: PipelineHandle<GPUComputePipeline>;
  private _transformVerticesPipeline!: PipelineHandle<GPUComputePipeline>;

  private _reduceUniformBuffer!: GPUBuffer;
  private _computeUniformBuffer!: GPUBuffer;
  private _vertexUniformBuffer!: GPUBuffer;
  private _dummyU32Buffer!: GPUBuffer;

  private readonly _reduceUniformWords = new Uint32Array((MAX_DRAWS_PER_PASS * UNIFORM_STRIDE) / 4);
  private readonly _computeUniformWords = new Uint32Array((MAX_MODELS_PER_PASS * UNIFORM_STRIDE) / 4);
  private readonly _computeUniformFloats = new Float32Array(this._computeUniformWords.buffer);
  private readonly _vertexUniformWords = new Uint32Array((MAX_DRAWS_PER_PASS * UNIFORM_STRIDE) / 4);

  private readonly _models = new Map<number, ModelGpuTransformState>();
  private readonly _pendingRelease: GPUBuffer[] = [];
  private _lastExplodeKey = '';
  private _destroyed = false;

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
        code: transformComputeCode,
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
      size: MAX_DRAWS_PER_PASS * UNIFORM_STRIDE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._computeUniformBuffer = b.createBufferResource({
      label: 'gltf feature transform compute uniforms',
      size: MAX_MODELS_PER_PASS * UNIFORM_STRIDE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._vertexUniformBuffer = b.createBufferResource({
      label: 'gltf feature vertex transform uniforms',
      size: MAX_DRAWS_PER_PASS * UNIFORM_STRIDE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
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
      compFramesKey: '',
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
  }

  /** Invalidate model placement frames when configure({ modelMatrix, scale }) updates a glTF model. */
  invalidateModelPlacement(modelId: number): void {
    const state = this._models.get(modelId);
    if (state !== undefined) {
      state.compFramesKey = '';
      state.needsCompute = true;
    }
  }

  /** Encode GPU bounds reduce, matrix compute, and vertex transform passes for dirty glTF models. */
  encode(
    encoder: GPUCommandEncoder,
    explode: NormalizedModelExplodeOptions | undefined,
    originEcef: readonly [number, number, number],
    upEcef: readonly [number, number, number],
    layerHeightScale: number
  ): boolean {
    if (this._destroyed || this._models.size === 0) {
      return false;
    }
    const device = this._backend.device;
    const safeLayerScale = Math.max(0.5, layerHeightScale);
    const explodeKey =
      explode === undefined || !explode.enabled
        ? 'off'
        : `${explode.mode}:${explode.progress}:${explode.radius}:${explode.spin}:${explode.scale}:${safeLayerScale.toFixed(2)}:${originEcef[0].toFixed(2)},${originEcef[1].toFixed(2)},${originEcef[2].toFixed(2)}:${explode.modelIds?.join(',') ?? '*'}`;
    if (explodeKey !== this._lastExplodeKey) {
      this._lastExplodeKey = explodeKey;
      for (const state of this._models.values()) {
        state.needsCompute = true;
      }
    }

    const originKey = `${originEcef[0].toFixed(2)},${originEcef[1].toFixed(2)},${originEcef[2].toFixed(2)}|${upEcef[0].toFixed(4)},${upEcef[1].toFixed(4)},${upEcef[2].toFixed(4)}`;
    const toReduce: ModelGpuTransformState[] = [];
    const toCompute: ModelGpuTransformState[] = [];

    for (const state of this._models.values()) {
      if (state.compFramesKey !== originKey) {
        this._uploadDrawFrames(state, originEcef, upEcef);
        state.compFramesKey = originKey;
        state.needsCompute = true;
      }
      if (!state.boundsReduced) {
        toReduce.push(state);
        state.needsCompute = true;
      }
      if (state.needsCompute) {
        toCompute.push(state);
      }
    }

    // 1. One-time GPU per-feature bounds/centroid reduction per newly active glTF model.
    if (toReduce.length > 0) {
      const strideWords = UNIFORM_STRIDE / 4;
      const dispatches: {
        state: ModelGpuTransformState;
        isInit: boolean;
        db?: DrawGpuBinding;
      }[] = [];
      for (const state of toReduce) {
        dispatches.push({ state, isInit: true });
        for (const db of state.draws) {
          dispatches.push({ state, isInit: false, db });
        }
        state.boundsReduced = true;
      }
      const limit = Math.min(MAX_DRAWS_PER_PASS, dispatches.length);
      for (let i = 0; i < limit; i++) {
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
      device.queue.writeBuffer(this._reduceUniformBuffer, 0, this._reduceUniformWords, 0, limit * strideWords);
      const pass = encoder.beginComputePass({ label: 'gltf.featureBoundsReduce' });
      for (let i = 0; i < limit; i++) {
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
        pass.setPipeline(d.isInit ? this._initBoundsPipeline.pipeline! : this._reduceBoundsPipeline.pipeline!);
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
    }

    if (toCompute.length === 0) {
      return false;
    }

    // 2. Compute per-feature 3x4 affine matrices on GPU (same compute shader as Unified Nanite!).
    const strideWords = UNIFORM_STRIDE / 4;
    const modelLimit = Math.min(MAX_MODELS_PER_PASS, toCompute.length);
    const explodeActive = explode !== undefined && explode.enabled;
    const modeIdx = explodeActive ? explodeModeIndex(explode.mode) : 0;
    const progress = explodeActive ? explode.progress : 0;
    const radius = explodeActive ? explode.radius : 0;
    const spin = explodeActive ? explode.spin : 0;
    const targetScale = explodeActive ? explode.scale : 1;

    for (let i = 0; i < modelLimit; i++) {
      const state = toCompute[i]!;
      const modelExplodes =
        explodeActive && (explode.modelIds === undefined || explode.modelIds.includes(state.modelId));
      const writeBoth = !state.hasWrittenOnce;
      const writeParity: 0 | 1 = writeBoth ? 0 : state.writeParity === 0 ? 1 : 0;
      const flags =
        (writeParity & 1) |
        (1 << 1) |
        (writeBoth ? 4 : 0) |
        (modelExplodes ? 8 : 0) |
        ((modeIdx & 3) << 4);

      const w = i * strideWords;
      this._computeUniformWords[w] = state.localCount >>> 0;
      this._computeUniformWords[w + 1] = 0;
      this._computeUniformWords[w + 2] = 0; // transformTableBuffer starts at word 0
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

      state.writeParity = writeParity;
      state.hasWrittenOnce = true;
      state.needsCompute = false;
    }
    device.queue.writeBuffer(
      this._computeUniformBuffer,
      0,
      this._computeUniformWords,
      0,
      modelLimit * strideWords
    );

    const matPass = encoder.beginComputePass({ label: 'gltf.featureTransformCompute' });
    matPass.setPipeline(this._computeTransformsPipeline.pipeline!);
    for (let i = 0; i < modelLimit; i++) {
      const state = toCompute[i]!;
      const bg = device.createBindGroup({
        layout: this._computeLayout.layout,
        entries: [
          { binding: 0, resource: { buffer: this._computeUniformBuffer, offset: 0, size: 64 } },
          { binding: 1, resource: { buffer: state.boundsBuffer } },
          { binding: 2, resource: { buffer: state.compFramesBuffer } },
          { binding: 3, resource: { buffer: state.manualBuffer } },
          { binding: 4, resource: { buffer: state.transformTableBuffer } },
        ],
      });
      matPass.setBindGroup(0, bg, [i * UNIFORM_STRIDE]);
      matPass.dispatchWorkgroups(Math.ceil(state.localCount / 64), 1, 1);
    }
    matPass.end();

    // 3. Transform glTF vertex positions on GPU into per-draw storage+vertex buffers.
    const drawJobs: { state: ModelGpuTransformState; db: DrawGpuBinding }[] = [];
    for (let i = 0; i < modelLimit; i++) {
      const state = toCompute[i]!;
      for (const db of state.draws) {
        drawJobs.push({ state, db });
      }
    }
    const drawLimit = Math.min(MAX_DRAWS_PER_PASS, drawJobs.length);
    for (let i = 0; i < drawLimit; i++) {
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
      drawLimit * strideWords
    );

    const vtxPass = encoder.beginComputePass({ label: 'gltf.featureVertexTransform' });
    vtxPass.setPipeline(this._transformVerticesPipeline.pipeline!);
    for (let i = 0; i < drawLimit; i++) {
      const { state, db } = drawJobs[i]!;
      const bg = device.createBindGroup({
        layout: this._vertexLayout.layout,
        entries: [
          { binding: 0, resource: { buffer: this._vertexUniformBuffer, offset: 0, size: 32 } },
          { binding: 1, resource: { buffer: db.draw.geometry.positions } },
          { binding: 2, resource: { buffer: db.vertexLocalIdsBuffer ?? this._dummyU32Buffer } },
          { binding: 3, resource: { buffer: state.transformTableBuffer } },
          { binding: 4, resource: { buffer: db.dstPositions } },
        ],
      });
      vtxPass.setBindGroup(0, bg, [i * UNIFORM_STRIDE]);
      const vc = db.draw.geometry.vertexCount;
      if (vc > 0) {
        vtxPass.dispatchWorkgroups(Math.ceil(vc / 64), 1, 1);
      }
    }
    vtxPass.end();
    return true;
  }

  settle(): void {
    if (this._pendingRelease.length === 0) {
      return;
    }
    for (const buf of this._pendingRelease) {
      this._backend.releaseBufferResource(buf);
    }
    this._pendingRelease.length = 0;
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (const id of Array.from(this._models.keys())) {
      this.removeModel(id);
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
      const m = state.draws[i]!.draw.world;
      Matrix4.getTranslation(m, this._tmpAnchor);
      Matrix4.getMatrix3(m, this._tmpMat3);
      Cartesian3.subtract(this._tmpAnchor, origin, this._tmpDelta);
      let invOk = true;
      try {
        Matrix3.inverse(this._tmpMat3, this._tmpInvMat3);
      } catch {
        invOk = false;
      }
      const base = i * COMP_FRAME_FLOATS;
      data[base] = this._tmpDelta.x;
      data[base + 1] = this._tmpDelta.y;
      data[base + 2] = this._tmpDelta.z;
      data[base + 3] = 0;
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
