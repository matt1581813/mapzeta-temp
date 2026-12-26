import { Matrix4 } from '@cesium/core';
import { encodePositionHighLow } from '../../../gpu/coordinates/encodePositionHighLow.js';
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { ManagedBufferBacking } from '../../../gpu/buffers/GpuBufferManager.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import highLowCode from '../../../gpu/shaderLibrary/translateHighLowRelativeToEye.wgsl';
import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import type { SceneDepthSnapshot } from '../../../pipeline/contracts/SceneDepth.js';
import type { PickDraws, ResolvePick } from '../../picking/PickPass.js';
import type { ModelViewUniforms } from '../../model/ModelViewUniforms.js';
import type { TemporalGeometry } from '../../temporalReconstruction/TemporalGeometry.js';
import {
  NANITE_BANDS_PER_MODE,
  NANITE_BINS_PER_BANK,
  NANITE_INDIRECT_RECORD_BYTES,
  NANITE_MODES_PER_BANK,
} from './NaniteLimits.js';
import type { NaniteCullPipeline } from './NaniteCullPipeline.js';
import type { NaniteFeatureStylePool } from './NaniteFeatureStylePool.js';
import type { NanitePagePool } from './NanitePagePool.js';
import type { NaniteSceneTable } from './NaniteSceneTable.js';
import type { NaniteTextureBank } from './textures/NaniteTextureBank.js';
import featureStyleCode from './shaders/naniteFeatureStyle.wgsl';
import clusterAbiCode from './shaders/common/naniteClusterAbi.wgsl';
import clusterDecodeCode from './shaders/common/naniteClusterDecode.wgsl';
import archLightingCode from './shaders/common/naniteArchLighting.wgsl';
import barycentricsCode from './shaders/common/naniteBarycentrics.wgsl';
import debugViewCode from './shaders/common/naniteDebugView.wgsl';
import pbrLightingCode from '../../../gpu/shaderLibrary/pbrLighting.wgsl';
import visDecodeCode from './shaders/naniteVisDecode.wgsl';
import visRasterCode from './shaders/naniteVisRaster.wgsl';
import visClassifyCode from './shaders/naniteVisClassify.wgsl';
import visResolveCode from './shaders/naniteVisResolve.wgsl';
import visResolvePbrCode from './shaders/naniteVisResolvePbr.wgsl';
import ntcInferenceCode from '../../../gpu/shaderLibrary/ntcInference.wgsl';
import svtSamplingCode from '../../../gpu/shaderLibrary/svtSampling.wgsl';
import visResolveNtcCode from './shaders/naniteVisResolveNtc.wgsl';
import visResolveSvtCode from './textures/svt/shaders/naniteVisResolveSvt.wgsl';
import visPickCode from './shaders/naniteVisPick.wgsl';

const MAX_BANKS_PER_BATCH = 3;
const MAX_BATCH_GROUPS = 8;
const STAGE_VERTEX = 1;
const STAGE_FRAGMENT = 2;
const STAGE_COMPUTE = 4;

const SURFACE_MODES = [
  { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'back' },
  { topology: 'triangle-list', frontFace: 'cw', cullMode: 'back' },
  { topology: 'triangle-list', cullMode: 'none' },
] as const;

const CLASSIFY_SLICE_BYTES = 16;
const TILE_INDIRECT_BYTES = MAX_BATCH_GROUPS * 16;
const VIS_RESOLVE_UNIFORM_STRIDE = 512;
const VIS_RESOLVE_SLICE_BYTES = 320;

interface BoundSceneKey {
  readonly binnedRefs: GPUBuffer;
  readonly binWords: GPUBuffer;
  readonly indirectArgs: GPUBuffer;
  readonly instances: GPUBuffer;
  readonly transforms: GPUBuffer;
  readonly view: ModelViewUniforms;
  readonly viewGroup: GPUBindGroup;
  readonly totalBins: number;
  readonly bankRevision: number;
  readonly dirRevision: number;
  readonly styleBuffer: GPUBuffer;
}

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
  private readonly _visResolvePipelineLayout: Awaited<
    ReturnType<WebGPUBackend['pipelineLayouts']['getOrCreate']>
  >;
  private readonly _resetTileIndirectPipeline: PipelineHandle<GPUComputePipeline>;
  private readonly _classifyTilesPipeline: PipelineHandle<GPUComputePipeline>;
  private readonly _visRasterPipelines: readonly PipelineHandle<GPURenderPipeline>[];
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
  private _nonEmptyTilesBacking: ManagedBufferBacking | undefined;

  private readonly _emptyGroup: GPUBindGroup;
  private _rasterBankGroups: GPUBindGroup[] = [];
  private _resolveBankGroups: GPUBindGroup[] = [];
  private _classifyGroup: GPUBindGroup | undefined;
  private _visResolveGroup: GPUBindGroup | undefined;
  private _visPickGroup: GPUBindGroup | undefined;
  private _featureStyleGroup: GPUBindGroup | undefined;
  private _cachedStyleBuffer: GPUBuffer | undefined;

  private _visMainBundle: GPURenderBundle | undefined;
  private _visPostBundle: GPURenderBundle | undefined;
  private _boundKey: BoundSceneKey | undefined;

  private _visTexture: GPUTexture | undefined;
  private _visBufferView: GPUTextureView | undefined;
  private _visWidth = 0;
  private _visHeight = 0;
  private _maxTilesPerBatch = 1;
  private _allocatedBatchCount: number;
  private _activeBatchCount: number;

  private _cachedCull: NaniteCullPipeline | undefined;
  private _cachedScene: NaniteSceneTable | undefined;
  private _cachedDirRev = -1;
  private _cachedSceneRev = -1;
  private _cachedCullRev = -1;
  private _cachedBankRev = -1;

  private readonly _classifyWords = new Uint32Array(CLASSIFY_SLICE_BYTES / 4);
  private readonly _visResolveBytes = new ArrayBuffer(VIS_RESOLVE_SLICE_BYTES);
  private readonly _visResolveFloats = new Float32Array(this._visResolveBytes);
  private readonly _visResolveWords = new Uint32Array(this._visResolveBytes);
  private readonly _camHigh = [0, 0, 0, 0];
  private readonly _camLow = [0, 0, 0, 0];
  private readonly _invVpScratch = new Matrix4();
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
    emptyLayout: BindGroupLayoutRecord,
    viewLayout: BindGroupLayoutRecord,
    rasterBankLayout: BindGroupLayoutRecord,
    resolveBankLayout: BindGroupLayoutRecord,
    classifyLayout: BindGroupLayoutRecord,
    visResolveLayout: BindGroupLayoutRecord,
    visPickDataLayout: BindGroupLayoutRecord,
    featureStyleLayout: BindGroupLayoutRecord,
    modules: ShaderModuleHandle[],
    visResolveVertMod: ShaderModuleHandle,
    visResolveFragMod: ShaderModuleHandle,
    visResolvePipelineLayout: Awaited<ReturnType<WebGPUBackend['pipelineLayouts']['getOrCreate']>>,
    resetTileIndirectPipeline: PipelineHandle<GPUComputePipeline>,
    classifyTilesPipeline: PipelineHandle<GPUComputePipeline>,
    visRasterPipelines: readonly PipelineHandle<GPURenderPipeline>[],
    visResolvePipelines: (PipelineHandle<GPURenderPipeline> | undefined)[],
    textureBank: NaniteTextureBank | undefined,
    classifyUniformBacking: ManagedBufferBacking,
    visResolveUniformBacking: ManagedBufferBacking,
    tileIndirectBacking: ManagedBufferBacking
  ) {
    this._allocatedBatchCount = initialBatchCount;
    this._activeBatchCount = initialBatchCount;
    this.emptyLayout = emptyLayout;
    this.viewLayout = viewLayout;
    this.rasterBankLayout = rasterBankLayout;
    this.resolveBankLayout = resolveBankLayout;
    this.classifyLayout = classifyLayout;
    this.visResolveLayout = visResolveLayout;
    this.visPickDataLayout = visPickDataLayout;
    this.featureStyleLayout = featureStyleLayout;
    this._modules = modules;
    this._visResolveVertMod = visResolveVertMod;
    this._visResolveFragMod = visResolveFragMod;
    this._visResolvePipelineLayout = visResolvePipelineLayout;
    this._resetTileIndirectPipeline = resetTileIndirectPipeline;
    this._classifyTilesPipeline = classifyTilesPipeline;
    this._visRasterPipelines = visRasterPipelines;
    this._visResolvePipelines = visResolvePipelines;
    this._textureBank = textureBank;
    this._classifyUniformBacking = classifyUniformBacking;
    this._visResolveUniformBacking = visResolveUniformBacking;
    this._tileIndirectBacking = tileIndirectBacking;
    this._emptyGroup = _backend.device.createBindGroup({
      label: 'nanite vis empty',
      layout: emptyLayout.layout,
      entries: [],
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
      MAX_BATCH_GROUPS,
      Math.max(1, Math.ceil(pool.banks.length / MAX_BANKS_PER_BATCH))
    );
    const modules: ShaderModuleHandle[] = [];
    const computePipelines: PipelineHandle<GPUComputePipeline>[] = [];
    const renderPipelines: PipelineHandle<GPURenderPipeline>[] = [];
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

    try {
      const storageEntry = (binding: number, vis: number): GPUBindGroupLayoutEntry => ({
        binding,
        visibility: vis,
        buffer: { type: 'read-only-storage' },
      });

      const emptyLayout = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
      const viewLayout = await backend.bindGroupLayouts.getOrCreate({
        entries: [{ binding: 0, visibility: STAGE_VERTEX, buffer: { type: 'uniform', minBindingSize: 96 } }],
      });
      const rasterBankLayout = await backend.bindGroupLayouts.getOrCreate({
        entries: [0, 1, 2, 3, 4, 5].map((binding) => storageEntry(binding, STAGE_VERTEX)),
      });
      const resolveBankLayout = await backend.bindGroupLayouts.getOrCreate({
        entries: [0, 1, 2].map((binding) => storageEntry(binding, STAGE_FRAGMENT)),
      });
      const classifyLayout = await backend.bindGroupLayouts.getOrCreate({
        entries: [
          {
            binding: 0,
            visibility: STAGE_COMPUTE,
            buffer: { type: 'uniform', minBindingSize: CLASSIFY_SLICE_BYTES },
          },
          { binding: 1, visibility: STAGE_COMPUTE, texture: { sampleType: 'uint' } },
          { binding: 2, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
          { binding: 3, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
        ],
      });
      const visResolveLayout = await backend.bindGroupLayouts.getOrCreate({
        entries: [
          {
            binding: 0,
            visibility: STAGE_VERTEX | STAGE_FRAGMENT,
            buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: VIS_RESOLVE_SLICE_BYTES },
          },
          { binding: 1, visibility: STAGE_FRAGMENT, texture: { sampleType: 'uint' } },
          storageEntry(2, STAGE_VERTEX),
          storageEntry(3, STAGE_FRAGMENT),
          storageEntry(4, STAGE_FRAGMENT),
          storageEntry(5, STAGE_FRAGMENT),
          storageEntry(6, STAGE_FRAGMENT),
        ],
      });
      const visPickDataLayout = await backend.bindGroupLayouts.getOrCreate({
        entries: [
          { binding: 0, visibility: STAGE_FRAGMENT, texture: { sampleType: 'uint' } },
          storageEntry(1, STAGE_FRAGMENT),
          storageEntry(2, STAGE_FRAGMENT),
        ],
      });
      const featureStyleLayout = await backend.bindGroupLayouts.getOrCreate({
        entries: [storageEntry(0, STAGE_VERTEX | STAGE_FRAGMENT)],
      });

      const assembledVisRasterCode = `${highLowCode}\n${clusterAbiCode}\n${clusterDecodeCode}\n${featureStyleCode}\n${visRasterCode}`;
      const assembledVisResolveCode =
        `${highLowCode}\n${clusterAbiCode}\n${archLightingCode}\n${debugViewCode}\n${visDecodeCode}\n` +
        `${featureStyleCode}\n${visResolveCode}`;

      const modPromises: Promise<ShaderModuleHandle>[] = [
        createShaderSource({
          id: 'naniteUnified.visClassify',
          stage: 'compute',
          entryPoints: ['resetTileIndirect', 'classifyVisTiles'],
          code: visClassifyCode,
        }).then((source) => backend.shaderCompiler.acquireModule({ source })),
        createShaderSource({
          id: 'naniteUnified.visRaster.vertex',
          stage: 'vertex',
          entryPoints: ['drawVisCluster'],
          code: assembledVisRasterCode,
        }).then((source) => backend.shaderCompiler.acquireModule({ source })),
        createShaderSource({
          id: 'naniteUnified.visRaster.fragment',
          stage: 'fragment',
          entryPoints: ['writeVisId'],
          code: assembledVisRasterCode,
        }).then((source) => backend.shaderCompiler.acquireModule({ source })),
        createShaderSource({
          id: 'naniteUnified.visResolve.vertex',
          stage: 'vertex',
          entryPoints: ['drawVisTile'],
          code: assembledVisResolveCode,
        }).then((source) => backend.shaderCompiler.acquireModule({ source })),
        createShaderSource({
          id: 'naniteUnified.visResolve.fragment',
          stage: 'fragment',
          entryPoints: ['resolveVisColor', 'resolveVisTemporal'],
          code: assembledVisResolveCode,
        }).then((source) => backend.shaderCompiler.acquireModule({ source })),
      ];

      const [modSettled, layouts] = await Promise.all([
        Promise.allSettled(modPromises),
        Promise.all([
          backend.pipelineLayouts.getOrCreate([classifyLayout, emptyLayout, emptyLayout, emptyLayout]),
          backend.pipelineLayouts.getOrCreate([
            rasterBankLayout,
            viewLayout,
            featureStyleLayout,
            emptyLayout,
          ]),
          backend.pipelineLayouts.getOrCreate([
            visResolveLayout,
            resolveBankLayout,
            featureStyleLayout,
            emptyLayout,
          ]),
        ]),
      ]);
      for (const s of modSettled) {
        if (s.status === 'fulfilled') {
          modules.push(s.value);
        }
      }
      const modErr = modSettled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
      if (modErr !== undefined) {
        throw modErr.reason;
      }
      const classifyMod = (modSettled[0] as PromiseFulfilledResult<ShaderModuleHandle>).value;
      const visRasterVertMod = (modSettled[1] as PromiseFulfilledResult<ShaderModuleHandle>).value;
      const visRasterFragMod = (modSettled[2] as PromiseFulfilledResult<ShaderModuleHandle>).value;
      const visResolveVertMod = (modSettled[3] as PromiseFulfilledResult<ShaderModuleHandle>).value;
      const visResolveFragMod = (modSettled[4] as PromiseFulfilledResult<ShaderModuleHandle>).value;
      const [classifyPl, visRasterPl, visResolvePl] = layouts;

      const resolveFormats: readonly GPUTextureFormat[][] = [
        [backend.format],
        ['rgba16float'],
        ['rgba16float', 'rg16float', 'rg32float'],
      ];
      const initialVariant = options?.initialResolveVariant;
      const resolveIndices: readonly (0 | 1 | 2)[] =
        initialVariant !== undefined ? [initialVariant] : [0, 1, 2];

      const compPromises: Promise<PipelineHandle<GPUComputePipeline>>[] = [
        backend.pipelineCompiler.acquireCompute({
          layout: classifyPl,
          compute: { module: classifyMod, entryPoint: 'resetTileIndirect' },
        }),
        backend.pipelineCompiler.acquireCompute({
          layout: classifyPl,
          compute: { module: classifyMod, entryPoint: 'classifyVisTiles' },
        }),
      ];
      const rendPromises: Promise<PipelineHandle<GPURenderPipeline>>[] = [];
      for (const primitive of SURFACE_MODES) {
        rendPromises.push(
          backend.pipelineCompiler.acquireRender({
            layout: visRasterPl,
            vertex: { module: visRasterVertMod, entryPoint: 'drawVisCluster' },
            fragment: {
              module: visRasterFragMod,
              entryPoint: 'writeVisId',
              targets: [{ format: 'r32uint' }],
            },
            primitive,
            depthStencil: {
              format: 'depth32float',
              depthWriteEnabled: true,
              depthCompare: 'greater-equal',
            },
          })
        );
      }
      for (const variantIdx of resolveIndices) {
        const formats = resolveFormats[variantIdx]!;
        const temporal = formats.length === 3;
        rendPromises.push(
          backend.pipelineCompiler.acquireRender({
            layout: visResolvePl,
            vertex: { module: visResolveVertMod, entryPoint: 'drawVisTile' },
            fragment: {
              module: visResolveFragMod,
              entryPoint: temporal ? 'resolveVisTemporal' : 'resolveVisColor',
              targets: formats.map((format) => ({ format })),
            },
            primitive: { topology: 'triangle-list', cullMode: 'none' },
            depthStencil: {
              format: 'depth32float',
              depthWriteEnabled: false,
              depthCompare: 'always',
            },
          })
        );
      }

      const [compSettled, rendSettled] = await Promise.all([
        Promise.allSettled(compPromises),
        Promise.allSettled(rendPromises),
      ]);
      for (const s of compSettled) {
        if (s.status === 'fulfilled') {
          computePipelines.push(s.value);
        }
      }
      for (const s of rendSettled) {
        if (s.status === 'fulfilled') {
          renderPipelines.push(s.value);
        }
      }
      const firstErr =
        compSettled.find((s): s is PromiseRejectedResult => s.status === 'rejected') ??
        rendSettled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
      if (firstErr !== undefined) {
        throw firstErr.reason;
      }
      const resetTileIndirectPipeline = computePipelines[0]!;
      const classifyTilesPipeline = computePipelines[1]!;
      const visRasterPipelines = renderPipelines.slice(0, SURFACE_MODES.length);
      const visResolvePipelines: (PipelineHandle<GPURenderPipeline> | undefined)[] = [
        undefined,
        undefined,
        undefined,
      ];
      for (let i = 0; i < resolveIndices.length; i++) {
        visResolvePipelines[resolveIndices[i]!] = renderPipelines[SURFACE_MODES.length + i]!;
      }

      const classifyUniformBacking = alloc(
        'nanite vis classify uniform',
        256,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      const visResolveUniformBacking = alloc(
        'nanite vis resolve uniform',
        VIS_RESOLVE_UNIFORM_STRIDE * MAX_BATCH_GROUPS,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      );
      const tileIndirectBacking = alloc(
        'nanite vis tile indirect',
        TILE_INDIRECT_BYTES,
        GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT
      );

      const vis = new NaniteVisibilityPass(
        backend,
        pool,
        initialBatches,
        emptyLayout,
        viewLayout,
        rasterBankLayout,
        resolveBankLayout,
        classifyLayout,
        visResolveLayout,
        visPickDataLayout,
        featureStyleLayout,
        modules,
        visResolveVertMod,
        visResolveFragMod,
        visResolvePl,
        resetTileIndirectPipeline,
        classifyTilesPipeline,
        visRasterPipelines,
        visResolvePipelines,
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
      for (const p of computePipelines) {
        backend.pipelineCompiler.release(p);
      }
      for (const p of renderPipelines) {
        backend.pipelineCompiler.release(p);
      }
      for (const m of modules) {
        backend.shaderCompiler.release(m);
      }
      for (const b of backings) {
        manager.releaseBacking(b);
      }
      throw error;
    }
  }

  get visBufferView(): GPUTextureView | undefined {
    return this._visBufferView;
  }

  get activeBatchCount(): number {
    return this._activeBatchCount;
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
    const width = Math.max(1, depth.width);
    const height = Math.max(1, depth.height);
    const neededBatches = Math.min(
      MAX_BATCH_GROUPS,
      Math.max(1, Math.ceil(this._pool.banks.length / MAX_BANKS_PER_BATCH))
    );
    this._activeBatchCount = neededBatches;
    if (
      this._visTexture !== undefined &&
      this._visWidth === width &&
      this._visHeight === height &&
      this._nonEmptyTilesBacking !== undefined &&
      neededBatches <= this._allocatedBatchCount
    ) {
      return false;
    }

    const allocatedBatches = Math.max(this._allocatedBatchCount, neededBatches);
    const tilesX = Math.ceil(width / 8);
    const tilesY = Math.ceil(height / 8);
    const maxTilesPerBatch = Math.max(1, tilesX * tilesY);

    if (this._visTexture === undefined || this._visWidth !== width || this._visHeight !== height) {
      this._visTexture?.destroy();
      this._visTexture = this._backend.device.createTexture({
        label: 'nanite r32uint vis buffer',
        size: { width, height },
        format: 'r32uint',
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      this._visBufferView = this._visTexture.createView();
      this._visWidth = width;
      this._visHeight = height;
    }

    this._ensureTileListBacking(allocatedBatches, maxTilesPerBatch);
    this._visResolveGroup = undefined;
    this._classifyGroup = undefined;
    this._visPickGroup = undefined;
    return true;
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
    frameSerial = 0
  ): void {
    this._requireAlive();
    this.ensureForDepth(depth);
    const hasGeo = scene.activeInstanceCount > 0 && this._pool.banks.length > 0;
    this._visRasterHasGeometry = hasGeo;
    if (hasGeo) {
      this._ensureFeatureStyleGroup(stylePool.buffer);
      this._ensureBundles(cull, scene, view, stylePool.buffer);
      this._refreshResolveBindGroups(cull, scene);
      this._writeResolveUniform(
        scene,
        rasterView,
        temporal,
        colorScale,
        cutRebuilt,
        historyValid,
        frameSerial
      );
    }

    const pass = encoder.beginRenderPass({
      label: 'nanite.visMain',
      colorAttachments: [
        {
          view: this._visBufferView!,
          clearValue: [0, 0, 0, 0],
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
      depthStencilAttachment: {
        view: depth.view,
        depthClearValue: 0,
        depthLoadOp: 'clear',
        depthStoreOp: 'store',
      },
    });
    if (hasGeo && this._visMainBundle !== undefined) {
      if (reusingVisibility && this._visPostBundle !== undefined) {
        pass.executeBundles([this._visMainBundle, this._visPostBundle]);
      } else {
        pass.executeBundles([this._visMainBundle]);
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
      this._visBufferView === undefined ||
      this._visPostBundle === undefined
    ) {
      return;
    }
    const pass = encoder.beginRenderPass({
      label: 'nanite.visPost',
      colorAttachments: [
        {
          view: this._visBufferView,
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
    pass.executeBundles([this._visPostBundle]);
    pass.end();
  }

  /**
   * Classify non-empty 8x8 VisBuffer tiles per 3-bank batch group using O(1) bitshift batch lookup.
   */
  encodeVisClassify(encoder: GPUCommandEncoder, depth: SceneDepthSnapshot): void {
    this._requireAlive();
    if (!this._visRasterHasGeometry || this._classifyGroup === undefined) {
      return;
    }
    const width = Math.max(1, depth.width);
    const height = Math.max(1, depth.height);
    const cw = this._classifyWords;
    cw[0] = width;
    cw[1] = height;
    cw[2] = this._maxTilesPerBatch;
    cw[3] = this._activeBatchCount;
    this._backend.device.queue.writeBuffer(this._classifyUniformBacking.resource.resource!, 0, cw);

    const pass = encoder.beginComputePass({ label: 'nanite.visClassify' });
    pass.setPipeline(this._resetTileIndirectPipeline.pipeline!);
    pass.setBindGroup(0, this._classifyGroup);
    pass.dispatchWorkgroups(1);

    pass.setPipeline(this._classifyTilesPipeline.pipeline!);
    pass.setBindGroup(0, this._classifyGroup);
    pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
    pass.end();

    if (
      this._textureBank !== undefined &&
      this._textureBank.hasSvtMaterials &&
      this._textureBank.svtBank !== undefined &&
      this._cachedCull !== undefined &&
      this._cachedScene !== undefined &&
      this._visBufferView !== undefined
    ) {
      this._textureBank.svtBank.encodeFeedbackPass(encoder, {
        visResolveUniformBuffer: this._visResolveUniformBacking.resource.resource!,
        visBufferView: this._visBufferView,
        binnedRefsBuffer: this._cachedCull.binnedRefsBuffer,
        clusterDirectoryBuffer: this._pool.clusterDirectoryBuffer,
        instancesBuffer: this._cachedScene.instancesBuffer,
        transformsBuffer: this._cachedScene.transformsBuffer,
        ...(this._cachedStyleBuffer === undefined ? {} : { featureStyleBuffer: this._cachedStyleBuffer }),
        bankBuffers: this._pool.banks.map((b) => b.buffer),
        activeBatchCount: this._activeBatchCount,
        visResolveUniformStride: VIS_RESOLVE_UNIFORM_STRIDE,
        width,
        height,
      });
    }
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
      const assembledVisResolveNtcCode =
        `${highLowCode}\n${clusterAbiCode}\n${archLightingCode}\n${barycentricsCode}\n${debugViewCode}\n` +
        `${pbrLightingCode}\n${ntcInferenceCode}\n${visDecodeCode}\n${featureStyleCode}\n${visResolveNtcCode}`;
      const fragMod = await backend.shaderCompiler.acquireModule({
        source: await createShaderSource({
          id: 'naniteUnified.visResolveNtc.fragment',
          stage: 'fragment',
          entryPoints: ['resolveVisNtcColor', 'resolveVisNtcTemporal'],
          code: assembledVisResolveNtcCode,
        }),
      });
      if (this._destroyed) {
        backend.shaderCompiler.release(fragMod);
        return;
      }
      this._modules.push(fragMod);

      const ntcPl = await backend.pipelineLayouts.getOrCreate([
        this.visResolveLayout,
        this.resolveBankLayout,
        this.featureStyleLayout,
        this._textureBank!.ntcBank.bindGroupLayout,
      ]);
      const resolveFormats: readonly GPUTextureFormat[][] = [
        [backend.format],
        ['rgba16float'],
        ['rgba16float', 'rg16float', 'rg32float'],
      ];
      for (const formats of resolveFormats) {
        const temporal = formats.length === 3;
        const p = await backend.pipelineCompiler.acquireRender({
          layout: ntcPl,
          vertex: { module: this._visResolveVertMod, entryPoint: 'drawVisTile' },
          fragment: {
            module: fragMod,
            entryPoint: temporal ? 'resolveVisNtcTemporal' : 'resolveVisNtcColor',
            targets: formats.map((format) => ({ format })),
          },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
          depthStencil: {
            format: 'depth32float',
            depthWriteEnabled: false,
            depthCompare: 'always',
          },
        });
        if (this._destroyed) {
          backend.pipelineCompiler.release(p);
          return;
        }
        this._visResolveNtcPipelines.push(p);
      }
    })();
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
      const assembledVisResolveSvtCode =
        `${highLowCode}\n${clusterAbiCode}\n${archLightingCode}\n${barycentricsCode}\n${debugViewCode}\n` +
        `${pbrLightingCode}\n${visDecodeCode}\n${featureStyleCode}\n${svtSamplingCode}\n${visResolveSvtCode}`;
      const fragMod = await backend.shaderCompiler.acquireModule({
        source: await createShaderSource({
          id: 'naniteUnified.visResolveSvt.fragment',
          stage: 'fragment',
          entryPoints: ['resolveVisSvtColor', 'resolveVisSvtTemporal'],
          code: assembledVisResolveSvtCode,
        }),
      });
      if (this._destroyed) {
        backend.shaderCompiler.release(fragMod);
        return;
      }
      this._modules.push(fragMod);

      const svtPl = await backend.pipelineLayouts.getOrCreate([
        this.visResolveLayout,
        this.resolveBankLayout,
        this.featureStyleLayout,
        svt.resolveBindGroupLayout,
      ]);
      const resolveFormats: readonly GPUTextureFormat[][] = [
        [backend.format],
        ['rgba16float'],
        ['rgba16float', 'rg16float', 'rg32float'],
      ];
      for (const formats of resolveFormats) {
        const temporal = formats.length === 3;
        const p = await backend.pipelineCompiler.acquireRender({
          layout: svtPl,
          vertex: { module: this._visResolveVertMod, entryPoint: 'drawVisTile' },
          fragment: {
            module: fragMod,
            entryPoint: temporal ? 'resolveVisSvtTemporal' : 'resolveVisSvtColor',
            targets: formats.map((format) => ({ format })),
          },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
          depthStencil: {
            format: 'depth32float',
            depthWriteEnabled: false,
            depthCompare: 'always',
          },
        });
        if (this._destroyed) {
          backend.pipelineCompiler.release(p);
          return;
        }
        this._visResolveSvtPipelines.push(p);
      }
    })();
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
      const assembledVisResolvePbrCode =
        `${highLowCode}\n${clusterAbiCode}\n${archLightingCode}\n${barycentricsCode}\n${debugViewCode}\n` +
        `${pbrLightingCode}\n${visDecodeCode}\n${featureStyleCode}\n${visResolvePbrCode}`;
      const [fragMod, pbrPl] = await Promise.all([
        createShaderSource({
          id: 'naniteUnified.visResolvePbr.fragment',
          stage: 'fragment',
          entryPoints: ['resolveVisPbrColor', 'resolveVisPbrTemporal'],
          code: assembledVisResolvePbrCode,
        }).then((source) => backend.shaderCompiler.acquireModule({ source })),
        backend.pipelineLayouts.getOrCreate([
          this.visResolveLayout,
          this.resolveBankLayout,
          this.featureStyleLayout,
          textureBank.bindGroupLayout,
        ]),
      ]);
      if (this._destroyed) {
        backend.shaderCompiler.release(fragMod);
        return;
      }
      this._modules.push(fragMod);
      const resolveFormats: readonly GPUTextureFormat[][] = [
        [backend.format],
        ['rgba16float'],
        ['rgba16float', 'rg16float', 'rg32float'],
      ];
      const settled = await Promise.allSettled(
        resolveFormats.map((formats) => {
          const temporal = formats.length === 3;
          return backend.pipelineCompiler.acquireRender({
            layout: pbrPl,
            vertex: { module: this._visResolveVertMod, entryPoint: 'drawVisTile' },
            fragment: {
              module: fragMod,
              entryPoint: temporal ? 'resolveVisPbrTemporal' : 'resolveVisPbrColor',
              targets: formats.map((format) => ({ format })),
            },
            primitive: { topology: 'triangle-list', cullMode: 'none' },
            depthStencil: {
              format: 'depth32float',
              depthWriteEnabled: false,
              depthCompare: 'always',
            },
          });
        })
      );
      const created: PipelineHandle<GPURenderPipeline>[] = [];
      for (const s of settled) {
        if (s.status === 'fulfilled') {
          created.push(s.value);
        }
      }
      const err = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
      if (err !== undefined || this._destroyed) {
        for (const p of created) {
          backend.pipelineCompiler.release(p);
        }
        if (err !== undefined) {
          throw err.reason;
        }
        return;
      }
      this._visResolvePbrPipelines.push(...created);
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
    const formats: readonly GPUTextureFormat[] =
      variant === 2
        ? ['rgba16float', 'rg16float', 'rg32float']
        : variant === 1
          ? ['rgba16float']
          : [this._backend.format];
    const temporal = variant === 2;
    const job = this._backend.pipelineCompiler
      .acquireRender({
        layout: this._visResolvePipelineLayout,
        vertex: { module: this._visResolveVertMod, entryPoint: 'drawVisTile' },
        fragment: {
          module: this._visResolveFragMod,
          entryPoint: temporal ? 'resolveVisTemporal' : 'resolveVisColor',
          targets: formats.map((format) => ({ format })),
        },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
        depthStencil: {
          format: 'depth32float',
          depthWriteEnabled: false,
          depthCompare: 'always',
        },
      })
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
    if (!this._visRasterHasGeometry || this._visResolveGroup === undefined) {
      return;
    }
    const variant: 0 | 1 | 2 = temporal ? 2 : colorFormat === 'rgba16float' ? 1 : 0;
    const tileBuf = this._tileIndirectBacking.resource.resource!;
    const drawBatches = (): void => {
      for (let bg = 0; bg < this._activeBatchCount; bg++) {
        pass.setBindGroup(0, this._visResolveGroup!, [bg * VIS_RESOLVE_UNIFORM_STRIDE]);
        pass.setBindGroup(1, this._resolveBankGroups[bg]!);
        pass.drawIndirect(tileBuf, bg * 16);
      }
    };

    const runPbr = this._frameRunPbr && this._visResolvePbrPipelines.length > 0;
    const runSvt = this._frameRunSvt && this._textureBank?.svtBank !== undefined;
    const runNtc = this._frameRunNtc;
    pass.setBindGroup(2, this._featureStyleGroup!);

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
      this._visBufferView === undefined ||
      this._visPickGroup === undefined
    ) {
      return false;
    }
    if (this._pickGpuPipeline === undefined) {
      this._createPickPipeline(pick.owner.tokenLayout);
    }
    pick.clusterToken(resolve);
    const pass = pick.pass;
    pass.setPipeline(this._pickGpuPipeline!);
    pass.setBindGroup(0, this._visPickGroup);
    pass.setBindGroup(2, this._emptyGroup);
    for (let bg = 0; bg < this._activeBatchCount; bg++) {
      pass.setBindGroup(1, this._resolveBankGroups[bg]!);
      pass.draw(3, 1, 0, bg);
    }
    return true;
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._visTexture?.destroy();
    this._visTexture = undefined;
    this._visBufferView = undefined;
    this._rasterBankGroups.length = 0;
    this._resolveBankGroups.length = 0;
    this._visMainBundle = undefined;
    this._visPostBundle = undefined;
    this._boundKey = undefined;
    this._classifyGroup = undefined;
    this._visResolveGroup = undefined;
    this._visPickGroup = undefined;
    this._featureStyleGroup = undefined;
    this._cachedStyleBuffer = undefined;
    this._pickGpuPipeline = undefined;

    const manager = this._backend.buffers!;
    manager.releaseBacking(this._classifyUniformBacking);
    manager.releaseBacking(this._visResolveUniformBacking);
    manager.releaseBacking(this._tileIndirectBacking);
    if (this._nonEmptyTilesBacking !== undefined) {
      manager.releaseBacking(this._nonEmptyTilesBacking);
      this._nonEmptyTilesBacking = undefined;
    }
    this._backend.pipelineCompiler.release(this._resetTileIndirectPipeline);
    this._backend.pipelineCompiler.release(this._classifyTilesPipeline);
    for (const p of this._visRasterPipelines) {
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

  private _ensureTileListBacking(batchCount: number, maxTilesPerBatch: number): void {
    const neededBytes = batchCount * maxTilesPerBatch * 4;
    if (
      this._nonEmptyTilesBacking !== undefined &&
      this._nonEmptyTilesBacking.resource.resource!.size >= neededBytes &&
      this._allocatedBatchCount >= batchCount &&
      this._maxTilesPerBatch === maxTilesPerBatch
    ) {
      return;
    }
    const next = this._backend.buffers!.tryCreateBacking({
      label: 'nanite vis non empty tiles',
      size: neededBytes,
      usage: GPUBufferUsage.STORAGE,
    });
    if ('reason' in next) {
      throw new RangeError(`Vis non-empty tiles backing rejected: ${next.reason}`, { cause: next });
    }
    if (this._nonEmptyTilesBacking !== undefined) {
      this._backend.buffers!.releaseBacking(this._nonEmptyTilesBacking);
    }
    this._nonEmptyTilesBacking = next;
    this._allocatedBatchCount = Math.max(this._allocatedBatchCount, batchCount);
    this._maxTilesPerBatch = maxTilesPerBatch;
  }

  private _ensureFeatureStyleGroup(styleBuffer: GPUBuffer): void {
    if (this._featureStyleGroup !== undefined && this._cachedStyleBuffer === styleBuffer) {
      return;
    }
    this._featureStyleGroup = this._backend.device.createBindGroup({
      label: 'nanite vis feature style arena',
      layout: this.featureStyleLayout.layout,
      entries: [{ binding: 0, resource: { buffer: styleBuffer } }],
    });
    this._cachedStyleBuffer = styleBuffer;
  }

  private _ensureBundles(
    cull: NaniteCullPipeline,
    scene: NaniteSceneTable,
    view: ModelViewUniforms,
    styleBuffer: GPUBuffer
  ): void {
    const prev = this._boundKey;
    const viewGroup = view.command.record.bindGroup;
    const bankRev = this._pool.bankRevision;
    const dirRev = this._pool.directoryBackingRevision;
    const totalBins = Math.min(cull.maxBins, this._pool.banks.length * NANITE_BINS_PER_BANK);
    if (
      prev !== undefined &&
      viewGroup !== undefined &&
      prev.binnedRefs === cull.binnedRefsBuffer &&
      prev.binWords === cull.binWordsBuffer &&
      prev.indirectArgs === cull.indirectArgsBuffer &&
      prev.instances === scene.instancesBuffer &&
      prev.transforms === scene.transformsBuffer &&
      prev.view === view &&
      prev.viewGroup === viewGroup &&
      prev.totalBins === totalBins &&
      prev.bankRevision === bankRev &&
      prev.dirRevision === dirRev &&
      prev.styleBuffer === styleBuffer
    ) {
      return;
    }

    const device = this._backend.device;
    const banks = this._pool.banks;
    const directoryBuffer = this._pool.clusterDirectoryBuffer;
    const groups: GPUBindGroup[] = [];
    for (let b = 0; b < banks.length; b++) {
      groups.push(
        device.createBindGroup({
          label: `nanite vis raster bank ${b}`,
          layout: this.rasterBankLayout.layout,
          entries: [
            { binding: 0, resource: { buffer: banks[b]!.buffer } },
            { binding: 1, resource: { buffer: directoryBuffer } },
            { binding: 2, resource: { buffer: cull.binnedRefsBuffer } },
            { binding: 3, resource: { buffer: cull.binWordsBuffer } },
            { binding: 4, resource: { buffer: scene.instancesBuffer } },
            { binding: 5, resource: { buffer: scene.transformsBuffer } },
          ],
        })
      );
    }

    const recordPhase = (isPost: boolean): GPURenderBundle => {
      const phaseOffsetBytes = isPost ? totalBins * NANITE_INDIRECT_RECORD_BYTES : 0;
      const enc = device.createRenderBundleEncoder({
        label: isPost ? 'nanite vis post bundle' : 'nanite vis main bundle',
        colorFormats: ['r32uint'],
        depthStencilFormat: 'depth32float',
      });
      enc.setBindGroup(1, viewGroup!);
      enc.setBindGroup(2, this._featureStyleGroup!);
      for (let b = 0; b < groups.length; b++) {
        enc.setBindGroup(0, groups[b]!);
        for (let mode = 0; mode < NANITE_MODES_PER_BANK; mode++) {
          enc.setPipeline(this._visRasterPipelines[mode]!.pipeline!);
          const firstBin = b * NANITE_BINS_PER_BANK + mode * NANITE_BANDS_PER_MODE;
          for (let band = 0; band < NANITE_BANDS_PER_MODE; band++) {
            const bin = firstBin + band;
            enc.drawIndirect(cull.indirectArgsBuffer, phaseOffsetBytes + bin * NANITE_INDIRECT_RECORD_BYTES);
          }
        }
      }
      return enc.finish();
    };

    this._rasterBankGroups = groups;
    this._visMainBundle = recordPhase(false);
    this._visPostBundle = recordPhase(true);
    this._boundKey = {
      binnedRefs: cull.binnedRefsBuffer,
      binWords: cull.binWordsBuffer,
      indirectArgs: cull.indirectArgsBuffer,
      instances: scene.instancesBuffer,
      transforms: scene.transformsBuffer,
      view,
      viewGroup: viewGroup!,
      totalBins,
      bankRevision: bankRev,
      dirRevision: dirRev,
      styleBuffer,
    };
  }

  private _refreshResolveBindGroups(cull: NaniteCullPipeline, scene: NaniteSceneTable): void {
    const device = this._backend.device;
    const banks = this._pool.banks;
    if (
      this._cachedBankRev !== this._pool.bankRevision ||
      this._resolveBankGroups.length < this._activeBatchCount
    ) {
      const groups: GPUBindGroup[] = [];
      for (let bg = 0; bg < this._activeBatchCount; bg++) {
        const base = bg * MAX_BANKS_PER_BATCH;
        const b0 = banks[base]!.buffer;
        const b1 = (banks[base + 1] ?? banks[base])!.buffer;
        const b2 = (banks[base + 2] ?? banks[base])!.buffer;
        groups.push(
          device.createBindGroup({
            label: `nanite vis resolve bank batch ${bg}`,
            layout: this.resolveBankLayout.layout,
            entries: [
              { binding: 0, resource: { buffer: b0 } },
              { binding: 1, resource: { buffer: b1 } },
              { binding: 2, resource: { buffer: b2 } },
            ],
          })
        );
      }
      this._resolveBankGroups = groups;
      this._cachedBankRev = this._pool.bankRevision;
    }

    const baseChanged =
      this._cachedCull !== cull ||
      this._cachedScene !== scene ||
      this._cachedDirRev !== this._pool.directoryBackingRevision ||
      this._cachedSceneRev !== scene.bindingRevision ||
      this._cachedCullRev !== cull.bindingRevision;

    if (baseChanged) {
      this._visResolveGroup = undefined;
      this._visPickGroup = undefined;
      this._cachedCull = cull;
      this._cachedScene = scene;
      this._cachedDirRev = this._pool.directoryBackingRevision;
      this._cachedSceneRev = scene.bindingRevision;
      this._cachedCullRev = cull.bindingRevision;
    }

    if (
      this._visBufferView !== undefined &&
      this._nonEmptyTilesBacking !== undefined &&
      this._classifyGroup === undefined
    ) {
      this._classifyGroup = device.createBindGroup({
        label: 'nanite vis classify',
        layout: this.classifyLayout.layout,
        entries: [
          {
            binding: 0,
            resource: {
              buffer: this._classifyUniformBacking.resource.resource!,
              offset: 0,
              size: CLASSIFY_SLICE_BYTES,
            },
          },
          { binding: 1, resource: this._visBufferView },
          { binding: 2, resource: { buffer: this._tileIndirectBacking.resource.resource! } },
          { binding: 3, resource: { buffer: this._nonEmptyTilesBacking.resource.resource! } },
        ],
      });
    }

    if (
      this._visBufferView !== undefined &&
      this._nonEmptyTilesBacking !== undefined &&
      this._visResolveGroup === undefined
    ) {
      this._visResolveGroup = device.createBindGroup({
        label: 'nanite vis resolve',
        layout: this.visResolveLayout.layout,
        entries: [
          {
            binding: 0,
            resource: {
              buffer: this._visResolveUniformBacking.resource.resource!,
              offset: 0,
              size: VIS_RESOLVE_SLICE_BYTES,
            },
          },
          { binding: 1, resource: this._visBufferView },
          { binding: 2, resource: { buffer: this._nonEmptyTilesBacking.resource.resource! } },
          { binding: 3, resource: { buffer: cull.binnedRefsBuffer } },
          { binding: 4, resource: { buffer: this._pool.clusterDirectoryBuffer } },
          { binding: 5, resource: { buffer: scene.instancesBuffer } },
          { binding: 6, resource: { buffer: scene.transformsBuffer } },
        ],
      });
    }

    if (this._visBufferView !== undefined && this._visPickGroup === undefined) {
      this._visPickGroup = device.createBindGroup({
        label: 'nanite vis pick',
        layout: this.visPickDataLayout.layout,
        entries: [
          { binding: 0, resource: this._visBufferView },
          { binding: 1, resource: { buffer: cull.binnedRefsBuffer } },
          { binding: 2, resource: { buffer: this._pool.clusterDirectoryBuffer } },
        ],
      });
    }
  }

  private _writeResolveUniform(
    scene: NaniteSceneTable,
    rasterView: FrameView,
    temporal: TemporalGeometry | undefined,
    colorScale: number,
    cutRebuilt: boolean,
    historyValid: boolean,
    frameSerial: number
  ): void {
    const validPrev = temporal !== undefined && historyValid && temporal.history.valid;
    const prevView = validPrev
      ? temporal.history.previousRelativeViewProjection
      : rasterView.relativeViewProjection;
    scene.updatePreviousViewTransformAndUpload(prevView);

    const rf = this._visResolveFloats;
    const rw = this._visResolveWords;
    rf.set(rasterView.relativeViewProjection, 0);
    encodePositionHighLow(
      rasterView.positionWC.x,
      rasterView.positionWC.y,
      rasterView.positionWC.z,
      this._camHigh,
      this._camLow
    );
    rf[16] = this._camHigh[0]!;
    rf[17] = this._camHigh[1]!;
    rf[18] = this._camHigh[2]!;
    rf[19] = 0;
    rf[20] = this._camLow[0]!;
    rf[21] = this._camLow[1]!;
    rf[22] = this._camLow[2]!;
    rf[23] = 0;

    if (validPrev) {
      rf.set(temporal.history.previousRelativeViewProjection, 24);
      rf.set(temporal.history.previousCameraHigh, 40);
      rf.set(temporal.history.previousCameraLow, 44);
    } else {
      rf.set(rasterView.relativeViewProjection, 24);
      rf[40] = this._camHigh[0]!;
      rf[41] = this._camHigh[1]!;
      rf[42] = this._camHigh[2]!;
      rf[43] = 0;
      rf[44] = this._camLow[0]!;
      rf[45] = this._camLow[1]!;
      rf[46] = this._camLow[2]!;
      rf[47] = 0;
    }

    const ju = temporal !== undefined ? temporal.jitter.uv[0]! : 0;
    const jv = temporal !== undefined ? temporal.jitter.uv[1]! : 0;
    rf[48] = ju;
    rf[49] = jv;
    rf[50] = colorScale;
    rf[51] = validPrev ? (cutRebuilt ? 2 : 1) : 0;
    const runSvt =
      this._textureBank !== undefined &&
      this._textureBank.hasSvtMaterials &&
      this._textureBank.svtBank !== undefined &&
      this._visResolveSvtPipelines.length === 3;
    const runNtc =
      this._textureBank !== undefined &&
      this._textureBank.hasNtcSampleMaterials &&
      this._visResolveNtcPipelines.length === 3;
    const runPbr =
      this._textureBank !== undefined &&
      (this._textureBank.hasStandardPbrMaterials || (!runSvt && !runNtc && this._textureBank.hasMaterials)) &&
      this._visResolvePbrPipelines.length === 3;
    this._frameRunPbr = runPbr;
    this._frameRunSvt = runSvt;
    this._frameRunNtc = runNtc;

    rf[52] = 1 / this._visWidth;
    rf[53] = 1 / this._visHeight;
    rw[54] = frameSerial >>> 0;
    rw[55] =
      ((validPrev && temporal.history.stationary ? 1 : 0) |
        (runPbr ? 2 : 0) |
        (runSvt ? 4 : 0) |
        (runNtc ? 8 : 0) |
        ((this._debugVisMode & 7) << 8) |
        (this._debugWireframe ? 1 << 11 : 0)) >>>
      0;
    rw[57] = scene.transformStride;
    rw[58] = this._maxTilesPerBatch;
    rw[59] = (this._visWidth & 0xffff) | ((this._visHeight & 0xffff) << 16);

    try {
      Matrix4.inverse(rasterView.relativeViewProjection, this._invVpScratch);
      rf.set(this._invVpScratch, 60);
    } catch {
      rf.set(Matrix4.IDENTITY, 60);
    }
    const camLen = Math.hypot(rasterView.positionWC.x, rasterView.positionWC.y, rasterView.positionWC.z);
    if (camLen > 1e-3) {
      rf[76] = rasterView.positionWC.x / camLen;
      rf[77] = rasterView.positionWC.y / camLen;
      rf[78] = rasterView.positionWC.z / camLen;
      rf[79] = 0;
    } else {
      rf[76] = 0;
      rf[77] = 0;
      rf[78] = 1;
      rf[79] = 0;
    }

    const queue = this._backend.device.queue;
    const buf = this._visResolveUniformBacking.resource.resource!;
    for (let bg = 0; bg < this._activeBatchCount; bg++) {
      rw[56] = bg;
      queue.writeBuffer(buf, bg * VIS_RESOLVE_UNIFORM_STRIDE, this._visResolveBytes);
    }
  }

  private _createPickPipeline(tokenLayout: GPUBindGroupLayout): void {
    const device = this._backend.device;
    const layout = device.createPipelineLayout({
      bindGroupLayouts: [
        this.visPickDataLayout.layout,
        this.resolveBankLayout.layout,
        this.emptyLayout.layout,
        tokenLayout,
      ],
    });
    const mod = device.createShaderModule({
      label: 'nanite vis pick',
      code: visDecodeCode + visPickCode,
    });
    this._pickGpuPipeline = device.createRenderPipeline({
      label: 'nanite vis pick',
      layout,
      vertex: { module: mod, entryPoint: 'pickVisVertex' },
      fragment: {
        module: mod,
        entryPoint: 'pickVisFragment',
        targets: [{ format: 'rgba32uint' }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: {
        format: 'depth32float',
        depthWriteEnabled: false,
        depthCompare: 'always',
      },
    });
  }

  private _requireAlive(): void {
    if (this._destroyed) {
      throw new Error('NaniteVisibilityPass is destroyed.');
    }
  }
}
