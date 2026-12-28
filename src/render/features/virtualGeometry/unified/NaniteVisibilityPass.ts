import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { ManagedBufferBacking } from '../../../gpu/buffers/GpuBufferManager.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { PipelineLayoutRecord } from '../../../gpu/shaders/PipelineLayoutCache.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import type { SceneDepthSnapshot } from '../../../pipeline/contracts/SceneDepth.js';
import type { PickDraws, ResolvePick } from '../../picking/PickPass.js';
import type { ModelViewUniforms } from '../../model/ModelViewUniforms.js';
import type { TemporalGeometry } from '../../temporalReconstruction/TemporalGeometry.js';
import type { NaniteCullPipeline } from './NaniteCullPipeline.js';
import type { NaniteFeatureStylePool } from './NaniteFeatureStylePool.js';
import type { NanitePagePool } from './NanitePagePool.js';
import type { NaniteSceneTable } from './NaniteSceneTable.js';
import type { NaniteTextureBank } from './textures/NaniteTextureBank.js';
import {
  NANITE_VIS_MAX_BANKS_PER_BATCH,
  NANITE_VIS_MAX_BATCH_GROUPS,
  NaniteVisBindings,
} from './NaniteVisBindings.js';
import {
  buildNaniteVisBaseResources,
  compileNaniteVisMaskedRasterPipelines,
  compileNaniteVisMaterialResolvePipelines,
  compileNaniteVisResolveVariant,
  createNaniteVisPickPipeline,
  NANITE_VIS_RESOLVE_UNIFORM_STRIDE,
  NANITE_VIS_SURFACE_MODES,
  type NaniteVisBaseCompiledResources,
} from './NaniteVisPipelinesBuilder.js';
import { NaniteVisResolveUniforms } from './NaniteVisResolveUniforms.js';

const SURFACE_MODES = NANITE_VIS_SURFACE_MODES;
const TILE_INDIRECT_BYTES = NANITE_VIS_MAX_BATCH_GROUPS * 16;
const VIS_RESOLVE_UNIFORM_STRIDE = NANITE_VIS_RESOLVE_UNIFORM_STRIDE;

/**
 * Direct hardware r32uint Visibility Buffer pass for unified Nanite opaque geometry (Opaque-2).
 * Draws opaque clusters directly from binnedRefs via pre-recorded RenderBundles into an r32uint VisBuffer,
 * classifies non-empty 8x8 tiles by bitshifted batch group, resolves inside Forward, and supports 1-pixel Pick.
 */
export class NaniteVisibilityPass {
  readonly emptyLayout: BindGroupLayoutRecord;
  readonly viewLayout: BindGroupLayoutRecord;
  readonly rasterBankLayout: BindGroupLayoutRecord;
  readonly resolveBankLayout: BindGroupLayoutRecord;
  readonly classifyLayout: BindGroupLayoutRecord;
  readonly visResolveLayout: BindGroupLayoutRecord;
  readonly visPickDataLayout: BindGroupLayoutRecord;
  readonly featureStyleLayout: BindGroupLayoutRecord;

  private readonly _modules: ShaderModuleHandle[];
  private readonly _visResolveVertMod: ShaderModuleHandle;
  private readonly _visResolveFragMod: ShaderModuleHandle;
  private readonly _visResolvePipelineLayout: PipelineLayoutRecord;
  private readonly _resetTileIndirectPipeline: PipelineHandle<GPUComputePipeline>;
  private readonly _classifyTilesPipeline: PipelineHandle<GPUComputePipeline>;
  private readonly _visRasterPipelines: readonly PipelineHandle<GPURenderPipeline>[];
  private readonly _visRasterMaskedPipelines: PipelineHandle<GPURenderPipeline>[] = [];
  private _maskedVisRasterPipelinesPromise: Promise<void> | undefined;
  private readonly _visResolvePipelines: (PipelineHandle<GPURenderPipeline> | undefined)[];
  private readonly _visResolvePreparing: (Promise<void> | undefined)[] = [undefined, undefined, undefined];
  private readonly _visResolvePbrPipelines: PipelineHandle<GPURenderPipeline>[] = [];
  private _pbrResolvePipelinesPromise: Promise<void> | undefined;
  private readonly _visResolveNtcPipelines: PipelineHandle<GPURenderPipeline>[] = [];
  private _ntcResolvePipelinesPromise: Promise<void> | undefined;
  private readonly _visResolveSvtPipelines: PipelineHandle<GPURenderPipeline>[] = [];
  private _svtResolvePipelinesPromise: Promise<void> | undefined;
  private readonly _textureBank: NaniteTextureBank | undefined;

  private _pickGpuPipeline: GPURenderPipeline | undefined;

  private readonly _classifyUniformBacking: ManagedBufferBacking;
  private readonly _visResolveUniformBacking: ManagedBufferBacking;
  private readonly _tileIndirectBacking: ManagedBufferBacking;
  private readonly _emptyGroup: GPUBindGroup;
  private readonly _bindings: NaniteVisBindings;
  private readonly _uniforms = new NaniteVisResolveUniforms();

  private _frameRunPbr = false;
  private _frameRunSvt = false;
  private _frameRunNtc = false;
  private _debugVisMode = 0;
  private _debugWireframe = false;
  private _visRasterHasGeometry = false;
  private _destroyed = false;

  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _pool: NanitePagePool,
    initialBatchCount: number,
    base: NaniteVisBaseCompiledResources,
    textureBank: NaniteTextureBank | undefined,
    classifyUniformBacking: ManagedBufferBacking,
    visResolveUniformBacking: ManagedBufferBacking,
    tileIndirectBacking: ManagedBufferBacking
  ) {
    this.emptyLayout = base.emptyLayout;
    this.viewLayout = base.viewLayout;
    this.rasterBankLayout = base.rasterBankLayout;
    this.resolveBankLayout = base.resolveBankLayout;
    this.classifyLayout = base.classifyLayout;
    this.visResolveLayout = base.visResolveLayout;
    this.visPickDataLayout = base.visPickDataLayout;
    this.featureStyleLayout = base.featureStyleLayout;
    this._modules = base.modules;
    this._visResolveVertMod = base.visResolveVertMod;
    this._visResolveFragMod = base.visResolveFragMod;
    this._visResolvePipelineLayout = base.visResolvePipelineLayout;
    this._resetTileIndirectPipeline = base.resetTileIndirectPipeline;
    this._classifyTilesPipeline = base.classifyTilesPipeline;
    this._visRasterPipelines = base.visRasterPipelines;
    this._visResolvePipelines = base.visResolvePipelines;
    this._textureBank = textureBank;
    this._classifyUniformBacking = classifyUniformBacking;
    this._visResolveUniformBacking = visResolveUniformBacking;
    this._tileIndirectBacking = tileIndirectBacking;
    this._emptyGroup = _backend.device.createBindGroup({
      label: 'nanite vis empty',
      layout: base.emptyLayout.layout,
      entries: [],
    });
    this._bindings = new NaniteVisBindings({
      backend: _backend,
      pool: _pool,
      initialBatchCount,
      rasterBankLayout: base.rasterBankLayout,
      resolveBankLayout: base.resolveBankLayout,
      classifyLayout: base.classifyLayout,
      visResolveLayout: base.visResolveLayout,
      visPickDataLayout: base.visPickDataLayout,
      featureStyleLayout: base.featureStyleLayout,
      classifyUniformBuffer: classifyUniformBacking.resource.resource!,
      visResolveUniformBuffer: visResolveUniformBacking.resource.resource!,
      tileIndirectBuffer: tileIndirectBacking.resource.resource!,
    });
  }

  static async create(
    backend: WebGPUBackend,
    pool: NanitePagePool,
    textureBank?: NaniteTextureBank,
    options?: {
      readonly deferPbrPipelines?: boolean;
      readonly initialResolveVariant?: 0 | 1 | 2;
    }
  ): Promise<NaniteVisibilityPass> {
    const manager = backend.buffers;
    if (manager === undefined) {
      throw new Error('NaniteVisibilityPass requires an initialized Backend buffer manager.');
    }
    const initialBatches = Math.min(
      NANITE_VIS_MAX_BATCH_GROUPS,
      Math.max(1, Math.ceil(pool.banks.length / NANITE_VIS_MAX_BANKS_PER_BATCH))
    );
    const backings: ManagedBufferBacking[] = [];
    const alloc = (label: string, size: number, usage: GPUBufferUsageFlags): ManagedBufferBacking => {
      const res = manager.tryCreateBacking({ label, size, usage });
      if ('reason' in res) {
        throw new RangeError(`NaniteVisibilityPass backing rejected (${label}): ${res.reason}`, {
          cause: res,
        });
      }
      backings.push(res);
      return res;
    };

    const base = await buildNaniteVisBaseResources(backend, options?.initialResolveVariant);
    let vis: NaniteVisibilityPass | undefined;
    try {
      const classifyUniformBacking = alloc(
        'nanite vis classify uniform',
        256,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      const visResolveUniformBacking = alloc(
        'nanite vis resolve uniform',
        VIS_RESOLVE_UNIFORM_STRIDE * NANITE_VIS_MAX_BATCH_GROUPS,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      const tileIndirectBacking = alloc(
        'nanite vis tile indirect',
        TILE_INDIRECT_BYTES,
        GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT
      );

      vis = new NaniteVisibilityPass(
        backend,
        pool,
        initialBatches,
        base,
        textureBank,
        classifyUniformBacking,
        visResolveUniformBacking,
        tileIndirectBacking
      );
      if (textureBank !== undefined && options?.deferPbrPipelines !== true) {
        await vis.ensurePbrResolvePipelines();
      }
      return vis;
    } catch (error) {
      if (vis !== undefined) {
        vis.destroy();
      } else {
        backend.pipelineCompiler.release(base.resetTileIndirectPipeline);
        backend.pipelineCompiler.release(base.classifyTilesPipeline);
        for (const p of base.visRasterPipelines) {
          backend.pipelineCompiler.release(p);
        }
        for (const p of base.visResolvePipelines) {
          if (p !== undefined) {
            backend.pipelineCompiler.release(p);
          }
        }
        for (const m of base.modules) {
          backend.shaderCompiler.release(m);
        }
        for (const b of backings) {
          manager.releaseBacking(b);
        }
      }
      throw error;
    }
  }

  get visBufferView(): GPUTextureView | undefined {
    return this._bindings.visBufferView;
  }

  get activeBatchCount(): number {
    return this._bindings.activeBatchCount;
  }

  get debugVisMode(): number {
    return this._debugVisMode;
  }

  get debugWireframe(): boolean {
    return this._debugWireframe;
  }

  setDebugOptions(visMode?: number, wireframe?: boolean): void {
    if (visMode !== undefined && Number.isInteger(visMode) && visMode >= 0 && visMode <= 4) {
      this._debugVisMode = visMode;
    }
    if (wireframe !== undefined) {
      this._debugWireframe = wireframe;
    }
  }

  /**
   * Ensure the r32uint VisBuffer and per-batch non-empty tile list match the depth attachment dimensions.
   */
  ensureForDepth(depth: SceneDepthSnapshot): boolean {
    this._requireAlive();
    return this._bindings.ensureForDepth(depth);
  }

  /**
   * Rasterize main-pass (or main+post when reusingVisibility) into r32uint VisBuffer + Reverse-Z depth
   * via pre-recorded RenderBundles backed directly by binnedRefs.
   */
  encodeVisMain(
    encoder: GPUCommandEncoder,
    depth: SceneDepthSnapshot,
    cull: NaniteCullPipeline,
    scene: NaniteSceneTable,
    stylePool: NaniteFeatureStylePool,
    view: ModelViewUniforms,
    rasterView: FrameView,
    temporal: TemporalGeometry | undefined,
    reusingVisibility: boolean,
    colorScale: number,
    cutRebuilt: boolean,
    historyValid: boolean,
    frameSerial = 0,
    preserveDepth = false
  ): void {
    this._requireAlive();
    this._bindings.ensureForDepth(depth);
    const hasGeo = scene.activeInstanceCount > 0 && this._pool.banks.length > 0;
    this._visRasterHasGeometry = hasGeo;
    if (hasGeo) {
      const wantMaskedRaster = this._textureBank !== undefined && this._textureBank.hasAlphaMaskMaterials;
      const useMaskedRaster =
        wantMaskedRaster && this._visRasterMaskedPipelines.length === SURFACE_MODES.length;
      if (wantMaskedRaster && !useMaskedRaster) {
        void this.ensureMaskedVisRasterPipelines().catch(() => undefined);
      }
      if (useMaskedRaster) {
        this._textureBank!.flushUniforms();
      }
      this._bindings.ensureFeatureStyleGroup(stylePool.buffer);
      this._bindings.ensureBundles(
        cull,
        scene,
        view,
        stylePool.buffer,
        useMaskedRaster,
        useMaskedRaster ? this._textureBank!.bindGroup : undefined,
        useMaskedRaster ? this._visRasterMaskedPipelines : this._visRasterPipelines
      );
      this._bindings.refreshResolveBindGroups(cull, scene);
      const flags = this._uniforms.writeResolveUniform({
        queue: this._backend.device.queue,
        buffer: this._visResolveUniformBacking.resource.resource!,
        scene,
        rasterView,
        temporal,
        textureBank: this._textureBank,
        hasPbrPipelines: this._visResolvePbrPipelines.length === 3,
        hasSvtPipelines: this._visResolveSvtPipelines.length === 3,
        hasNtcPipelines: this._visResolveNtcPipelines.length === 3,
        visWidth: this._bindings.visWidth,
        visHeight: this._bindings.visHeight,
        maxTilesPerBatch: this._bindings.maxTilesPerBatch,
        activeBatchCount: this._bindings.activeBatchCount,
        colorScale,
        cutRebuilt,
        historyValid,
        frameSerial,
        debugVisMode: this._debugVisMode,
        debugWireframe: this._debugWireframe,
      });
      this._frameRunPbr = flags.runPbr;
      this._frameRunSvt = flags.runSvt;
      this._frameRunNtc = flags.runNtc;
    }

    const pass = encoder.beginRenderPass({
      label: 'nanite.visMain',
      colorAttachments: [
        {
          view: this._bindings.visBufferView!,
          clearValue: [0, 0, 0, 0],
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
      depthStencilAttachment: {
        view: depth.view,
        depthClearValue: 0,
        depthLoadOp: preserveDepth ? 'load' : 'clear',
        depthStoreOp: 'store',
      },
    });
    if (hasGeo && this._bindings.visMainBundle !== undefined) {
      if (reusingVisibility && this._bindings.visPostBundle !== undefined) {
        pass.executeBundles([this._bindings.visMainBundle, this._bindings.visPostBundle]);
      } else {
        pass.executeBundles([this._bindings.visMainBundle]);
      }
    }
    pass.end();
  }

  /**
   * Rasterize HZB-rescued post-pass clusters into the existing r32uint VisBuffer + Reverse-Z depth.
   */
  encodeVisPost(encoder: GPUCommandEncoder, depth: SceneDepthSnapshot): void {
    this._requireAlive();
    if (
      !this._visRasterHasGeometry ||
      this._bindings.visBufferView === undefined ||
      this._bindings.visPostBundle === undefined
    ) {
      return;
    }
    const pass = encoder.beginRenderPass({
      label: 'nanite.visPost',
      colorAttachments: [
        {
          view: this._bindings.visBufferView,
          loadOp: 'load',
          storeOp: 'store',
        },
      ],
      depthStencilAttachment: {
        view: depth.view,
        depthLoadOp: 'load',
        depthStoreOp: 'store',
      },
    });
    pass.executeBundles([this._bindings.visPostBundle]);
    pass.end();
  }

  /**
   * Classify non-empty 8x8 VisBuffer tiles per 3-bank batch group using O(1) bitshift batch lookup.
   */
  encodeVisClassify(encoder: GPUCommandEncoder, depth: SceneDepthSnapshot): void {
    this._requireAlive();
    if (!this._visRasterHasGeometry || this._bindings.classifyGroup === undefined) {
      return;
    }
    const width = Math.max(1, depth.width);
    const height = Math.max(1, depth.height);
    this._uniforms.writeClassifyUniform(
      this._backend.device.queue,
      this._classifyUniformBacking.resource.resource!,
      width,
      height,
      this._bindings.maxTilesPerBatch,
      this._bindings.activeBatchCount
    );

    const pass = encoder.beginComputePass({ label: 'nanite.visClassify' });
    pass.setPipeline(this._resetTileIndirectPipeline.pipeline!);
    pass.setBindGroup(0, this._bindings.classifyGroup);
    pass.dispatchWorkgroups(1);

    pass.setPipeline(this._classifyTilesPipeline.pipeline!);
    pass.setBindGroup(0, this._bindings.classifyGroup);
    pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
    pass.end();

    if (
      this._textureBank !== undefined &&
      this._textureBank.hasSvtMaterials &&
      this._textureBank.svtBank !== undefined &&
      this._bindings.cachedCull !== undefined &&
      this._bindings.cachedScene !== undefined &&
      this._bindings.visBufferView !== undefined
    ) {
      const styleBuffer = this._bindings.cachedStyleBuffer;
      this._textureBank.svtBank.encodeFeedbackPass(encoder, {
        visResolveUniformBuffer: this._visResolveUniformBacking.resource.resource!,
        visBufferView: this._bindings.visBufferView,
        binnedRefsBuffer: this._bindings.cachedCull.binnedRefsBuffer,
        clusterDirectoryBuffer: this._pool.clusterDirectoryBuffer,
        instancesBuffer: this._bindings.cachedScene.instancesBuffer,
        transformsBuffer: this._bindings.cachedScene.transformsBuffer,
        ...(styleBuffer === undefined ? {} : { featureStyleBuffer: styleBuffer }),
        bankBuffers: this._pool.banks.map((b) => b.buffer),
        activeBatchCount: this._bindings.activeBatchCount,
        visResolveUniformStride: VIS_RESOLVE_UNIFORM_STRIDE,
        width,
        height,
      });
    }
  }

  /**
   * Lazily compile ALPHA_MASK Visibility Buffer rasterizer pipelines only when at least one
   * alpha-masked PBR material is mounted, preserving zero texture overhead on purely opaque scenes.
   */
  ensureMaskedVisRasterPipelines(): Promise<void> {
    this._requireAlive();
    if (this._visRasterMaskedPipelines.length === SURFACE_MODES.length || this._textureBank === undefined) {
      return Promise.resolve();
    }
    if (this._maskedVisRasterPipelinesPromise !== undefined) {
      return this._maskedVisRasterPipelinesPromise;
    }
    const backend = this._backend;
    const textureBank = this._textureBank;
    this._maskedVisRasterPipelinesPromise = (async () => {
      const built = await compileNaniteVisMaskedRasterPipelines(backend, {
        rasterBankLayout: this.rasterBankLayout,
        viewLayout: this.viewLayout,
        featureStyleLayout: this.featureStyleLayout,
        textureBankLayout: textureBank.bindGroupLayout,
      });
      if (this._destroyed) {
        for (const p of built.pipelines) {
          backend.pipelineCompiler.release(p);
        }
        for (const m of built.modules) {
          backend.shaderCompiler.release(m);
        }
        return;
      }
      this._modules.push(...built.modules);
      this._visRasterMaskedPipelines.push(...built.pipelines);
    })().catch((error) => {
      this._maskedVisRasterPipelinesPromise = undefined;
      throw error;
    });
    return this._maskedVisRasterPipelinesPromise;
  }

  /**
   * Lazily compile the NVIDIA RTXNTC Inference-on-Sample resolve pipelines only when an NTC-sample model is mounted,
   * avoiding any DXC compile overhead on standard BC7/BC5 or RGBA8 scenes.
   */
  ensureNtcResolvePipelines(): Promise<void> {
    if (this._visResolveNtcPipelines.length === 3 || this._textureBank === undefined || this._destroyed) {
      return Promise.resolve();
    }
    this._ntcResolvePipelinesPromise ??= (async () => {
      const backend = this._backend;
      const built = await compileNaniteVisMaterialResolvePipelines(
        backend,
        'ntc',
        {
          visResolveLayout: this.visResolveLayout,
          resolveBankLayout: this.resolveBankLayout,
          featureStyleLayout: this.featureStyleLayout,
          materialGroup3Layout: this._textureBank!.ntcBank.bindGroupLayout,
        },
        this._visResolveVertMod
      );
      if (this._destroyed) {
        for (const p of built.pipelines) {
          backend.pipelineCompiler.release(p);
        }
        backend.shaderCompiler.release(built.fragMod);
        return;
      }
      this._modules.push(built.fragMod);
      this._visResolveNtcPipelines.push(...built.pipelines);
    })().catch((error) => {
      this._ntcResolvePipelinesPromise = undefined;
      throw error;
    });
    return this._ntcResolvePipelinesPromise;
  }

  /**
   * Lazily compile UE5-style 4K Local Tile SVT resolve pipelines only when an SVT model is mounted.
   */
  ensureSvtResolvePipelines(poolFormat: 'bc7-bc5' | 'rgba8' = 'bc7-bc5', tailDim?: 128 | 256): Promise<void> {
    if (this._visResolveSvtPipelines.length === 3 || this._textureBank === undefined || this._destroyed) {
      return Promise.resolve();
    }
    this._svtResolvePipelinesPromise ??= (async () => {
      const svt = await this._textureBank!.ensureSvtBank(poolFormat, tailDim);
      if (this._destroyed) {
        return;
      }
      const backend = this._backend;
      const built = await compileNaniteVisMaterialResolvePipelines(
        backend,
        'svt',
        {
          visResolveLayout: this.visResolveLayout,
          resolveBankLayout: this.resolveBankLayout,
          featureStyleLayout: this.featureStyleLayout,
          materialGroup3Layout: svt.resolveBindGroupLayout,
        },
        this._visResolveVertMod
      );
      if (this._destroyed) {
        for (const p of built.pipelines) {
          backend.pipelineCompiler.release(p);
        }
        backend.shaderCompiler.release(built.fragMod);
        return;
      }
      this._modules.push(built.fragMod);
      this._visResolveSvtPipelines.push(...built.pipelines);
    })().catch((error) => {
      this._svtResolvePipelinesPromise = undefined;
      throw error;
    });
    return this._svtResolvePipelinesPromise;
  }

  /**
   * Lazily compile PBR VisResolve pipelines only when PBR textured materials are actually mounted
   * (saves 3 heavy fragment shader compilations on untextured architectural BIM startup).
   */
  ensurePbrResolvePipelines(): Promise<void> {
    this._requireAlive();
    if (this._visResolvePbrPipelines.length > 0 || this._textureBank === undefined) {
      return Promise.resolve();
    }
    if (this._pbrResolvePipelinesPromise !== undefined) {
      return this._pbrResolvePipelinesPromise;
    }
    const backend = this._backend;
    const textureBank = this._textureBank;
    this._pbrResolvePipelinesPromise = (async () => {
      const built = await compileNaniteVisMaterialResolvePipelines(
        backend,
        'pbr',
        {
          visResolveLayout: this.visResolveLayout,
          resolveBankLayout: this.resolveBankLayout,
          featureStyleLayout: this.featureStyleLayout,
          materialGroup3Layout: textureBank.bindGroupLayout,
        },
        this._visResolveVertMod
      );
      if (this._destroyed) {
        for (const p of built.pipelines) {
          backend.pipelineCompiler.release(p);
        }
        backend.shaderCompiler.release(built.fragMod);
        return;
      }
      this._modules.push(built.fragMod);
      this._visResolvePbrPipelines.push(...built.pipelines);
    })().catch((error) => {
      this._pbrResolvePipelinesPromise = undefined;
      throw error;
    });
    return this._pbrResolvePipelinesPromise;
  }

  /** Lazily compile an untextured VisBuffer resolve variant (0=presentation, 1=HDR, 2=HDR+TAA) on demand. */
  ensureResolveVariant(variant: 0 | 1 | 2): Promise<void> {
    if (this._destroyed) {
      throw new Error('NaniteVisibilityPass is destroyed.');
    }
    if (this._visResolvePipelines[variant] !== undefined) {
      return Promise.resolve();
    }
    const existing = this._visResolvePreparing[variant];
    if (existing !== undefined) {
      return existing;
    }
    const job = compileNaniteVisResolveVariant(
      this._backend,
      this._visResolvePipelineLayout,
      this._visResolveVertMod,
      this._visResolveFragMod,
      variant
    )
      .then((handle) => {
        if (this._destroyed) {
          this._backend.pipelineCompiler.release(handle);
          return;
        }
        this._visResolvePipelines[variant] = handle;
      })
      .catch((error) => {
        this._visResolvePreparing[variant] = undefined;
        throw error;
      });
    this._visResolvePreparing[variant] = job;
    return job;
  }

  /**
   * Deferred 8x8 tile resolve inside the active Forward opaque render pass.
   */
  encodeResolve(pass: GPURenderPassEncoder, colorFormat: GPUTextureFormat, temporal: boolean): void {
    this._requireAlive();
    if (!this._visRasterHasGeometry || this._bindings.visResolveGroup === undefined) {
      return;
    }
    const variant: 0 | 1 | 2 = temporal ? 2 : colorFormat === 'rgba16float' ? 1 : 0;
    const tileBuf = this._tileIndirectBacking.resource.resource!;
    const activeBatchCount = this._bindings.activeBatchCount;
    const resolveGroup = this._bindings.visResolveGroup;
    const resolveBankGroups = this._bindings.resolveBankGroups;
    const drawBatches = (): void => {
      for (let bg = 0; bg < activeBatchCount; bg++) {
        pass.setBindGroup(0, resolveGroup, [bg * VIS_RESOLVE_UNIFORM_STRIDE]);
        pass.setBindGroup(1, resolveBankGroups[bg]!);
        pass.drawIndirect(tileBuf, bg * 16);
      }
    };

    const runPbr = this._frameRunPbr && this._visResolvePbrPipelines.length > 0;
    const runSvt = this._frameRunSvt && this._textureBank?.svtBank !== undefined;
    const runNtc = this._frameRunNtc;
    pass.setBindGroup(2, this._bindings.featureStyleGroup!);

    if (!runPbr && !runSvt && !runNtc) {
      const pipe = this._visResolvePipelines[variant]?.pipeline;
      if (pipe === undefined) {
        void this.ensureResolveVariant(variant).catch(() => undefined);
        return;
      }
      pass.setPipeline(pipe);
      drawBatches();
      return;
    }
    if (runPbr) {
      this._textureBank!.flushUniforms();
      pass.setPipeline(this._visResolvePbrPipelines[variant]!.pipeline!);
      pass.setBindGroup(3, this._textureBank!.bindGroup);
      drawBatches();
    }
    if (runSvt) {
      this._textureBank!.svtBank!.flushUniforms();
      pass.setPipeline(this._visResolveSvtPipelines[variant]!.pipeline!);
      pass.setBindGroup(3, this._textureBank!.svtBank!.resolveBindGroup);
      drawBatches();
    }
    if (runNtc) {
      this._textureBank!.ntcBank.flushUniforms();
      pass.setPipeline(this._visResolveNtcPipelines[variant]!.pipeline!);
      pass.setBindGroup(3, this._textureBank!.ntcBank.bindGroup);
      drawBatches();
    }
  }

  /**
   * Resolve clicked opaque pixels directly from the r32uint VisBuffer + binnedRefs in 1 draw call.
   */
  encodePick(pick: PickDraws, resolve: ResolvePick): boolean {
    this._requireAlive();
    if (
      !this._visRasterHasGeometry ||
      this._bindings.visBufferView === undefined ||
      this._bindings.visPickGroup === undefined
    ) {
      return false;
    }
    if (this._pickGpuPipeline === undefined) {
      this._pickGpuPipeline = createNaniteVisPickPipeline(this._backend.device, {
        visPickDataLayout: this.visPickDataLayout,
        resolveBankLayout: this.resolveBankLayout,
        visPickDepthLayout: pick.owner.visPickDepthLayout,
        tokenLayout: pick.owner.tokenLayout,
      });
    }
    pick.clusterToken(resolve);
    const pass = pick.pass;
    const activeBatchCount = this._bindings.activeBatchCount;
    const resolveBankGroups = this._bindings.resolveBankGroups;
    pass.setPipeline(this._pickGpuPipeline);
    pass.setBindGroup(0, this._bindings.visPickGroup);
    pass.setBindGroup(2, pick.visPickDepthGroup);
    for (let bg = 0; bg < activeBatchCount; bg++) {
      pass.setBindGroup(1, resolveBankGroups[bg]!);
      pass.draw(3, 1, 0, bg);
    }
    return true;
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._bindings.destroy();
    this._pickGpuPipeline = undefined;

    const manager = this._backend.buffers!;
    manager.releaseBacking(this._classifyUniformBacking);
    manager.releaseBacking(this._visResolveUniformBacking);
    manager.releaseBacking(this._tileIndirectBacking);
    this._backend.pipelineCompiler.release(this._resetTileIndirectPipeline);
    this._backend.pipelineCompiler.release(this._classifyTilesPipeline);
    for (const p of this._visRasterPipelines) {
      this._backend.pipelineCompiler.release(p);
    }
    for (const p of this._visRasterMaskedPipelines) {
      this._backend.pipelineCompiler.release(p);
    }
    for (let i = 0; i < this._visResolvePipelines.length; i++) {
      const p = this._visResolvePipelines[i];
      if (p !== undefined) {
        this._backend.pipelineCompiler.release(p);
        this._visResolvePipelines[i] = undefined;
      }
    }
    for (const p of this._visResolvePbrPipelines) {
      this._backend.pipelineCompiler.release(p);
    }
    for (const p of this._visResolveNtcPipelines) {
      this._backend.pipelineCompiler.release(p);
    }
    for (const p of this._visResolveSvtPipelines) {
      this._backend.pipelineCompiler.release(p);
    }
    for (const m of this._modules) {
      this._backend.shaderCompiler.release(m);
    }
  }

  private _requireAlive(): void {
    if (this._destroyed) {
      throw new Error('NaniteVisibilityPass is destroyed.');
    }
  }
}
