import { Matrix4 } from '@cesium/core';
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { ManagedBufferBacking } from '../../../gpu/buffers/GpuBufferManager.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import type { ModelViewUniforms } from '../../model/ModelViewUniforms.js';
import type { PickDraws, ResolvePick } from '../../picking/PickPass.js';
import type { TemporalGeometry } from '../../temporalReconstruction/TemporalGeometry.js';
import highLowCode from '../../../gpu/shaderLibrary/translateHighLowRelativeToEye.wgsl';
import nativeGlassOitInsertCode from '../../../gpu/shaderLibrary/nativeGlassOitInsert.wgsl';
import glassCollectCode from '../shaders/nativeGlassCollect.wgsl';
import featureStyleCode from './shaders/naniteFeatureStyle.wgsl';
import clusterAbiCode from './shaders/common/naniteClusterAbi.wgsl';
import clusterDecodeCode from './shaders/common/naniteClusterDecode.wgsl';
import archLightingCode from './shaders/common/naniteArchLighting.wgsl';
import pickCode from './shaders/naniteClusterPick.wgsl';
import rasterCode from './shaders/naniteClusterRaster.wgsl';
import type { NanitePagePool } from './NanitePagePool.js';
import {
  NANITE_BANDS_PER_MODE,
  NANITE_BINS_PER_BANK,
  NANITE_INDIRECT_RECORD_BYTES,
  NANITE_MODES_PER_BANK,
  NANITE_PHASE_COUNT,
} from './NaniteLimits.js';

export interface NaniteRasterSceneBindings {
  readonly binnedRefs: GPUBuffer;
  readonly binWords: GPUBuffer;
  readonly indirectArgs: GPUBuffer;
  readonly instances: GPUBuffer;
  readonly transforms: GPUBuffer;
  readonly featureStyleArena: GPUBuffer;
  readonly view: ModelViewUniforms;
  readonly totalBins: number;
  readonly transformStride: number;
}

const SURFACE_MODES = [
  { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'back' },
  { topology: 'triangle-list', frontFace: 'cw', cullMode: 'back' },
  { topology: 'triangle-list', cullMode: 'none' },
] as const;

/**
 * Unified cluster rasterizer consuming compact NanitePagePool banks via pre-recorded RenderBundles.
 * Supports non-temporal UNORM/HDR and 3-MRT temporal motion/surface outputs.
 */
export class NaniteRasterPass {
  private readonly _surfaceFormats: readonly GPUTextureFormat[][];
  private readonly _rasterBytes = new ArrayBuffer(128);
  private readonly _rasterFloats = new Float32Array(this._rasterBytes);
  private readonly _rasterWords = new Uint32Array(this._rasterBytes);
  private _rasterDirty = true;

  private _boundBankRevision = -1;
  private _boundDirRevision = -1;
  private _boundKey: NaniteRasterSceneBindings | undefined;
  private _boundViewGroup: GPUBindGroup | undefined;
  private _boundCollectGroup: GPUBindGroup | undefined;
  private _rasterFrameGroup: GPUBindGroup | undefined;
  private _boundStyleBuffer: GPUBuffer | undefined;
  private _bankGroups: GPUBindGroup[] = [];
  private _mainBundles: GPURenderBundle[] = [];
  private _postBundles: GPURenderBundle[] = [];
  private _glassBundles: (GPURenderBundle | undefined)[] = [undefined, undefined];
  private _glassBasePreparing:
    | Promise<{
        readonly layout: Awaited<ReturnType<WebGPUBackend['pipelineLayouts']['getOrCreate']>>;
        readonly module: ShaderModuleHandle;
      }>
    | undefined;
  private _glassFormatPreparing: (Promise<void> | undefined)[] = [undefined, undefined];
  private _glassPipelines: (PipelineHandle<GPURenderPipeline> | undefined)[] = new Array(6);
  private _glassModule: ShaderModuleHandle | undefined;
  private _pickGpuPipelines: GPURenderPipeline[] = [];
  private _destroyed = false;

  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _pool: NanitePagePool,
    surfaceFormats: readonly GPUTextureFormat[][],
    private readonly _bankLayoutRecord: BindGroupLayoutRecord,
    private readonly _viewLayoutRecord: BindGroupLayoutRecord,
    private readonly _rasterFrameLayoutRecord: BindGroupLayoutRecord,
    private readonly _vertexModule: ShaderModuleHandle,
    private readonly _rasterUniformBacking: ManagedBufferBacking,
    private readonly _modules: readonly ShaderModuleHandle[],
    private readonly _pipelines: readonly PipelineHandle<GPURenderPipeline>[]
  ) {
    this._surfaceFormats = surfaceFormats;
    this._rasterFloats[26] = 1;
  }

  static async create(
    backend: WebGPUBackend,
    pool: NanitePagePool,
    options?: { readonly compileOpaqueFallback?: boolean }
  ): Promise<NaniteRasterPass> {
    const compileOpaqueFallback = options?.compileOpaqueFallback !== false;
    const manager = backend.buffers;
    if (manager === undefined) {
      throw new Error('NaniteRasterPass requires an initialized Backend buffer manager.');
    }
    const modules: ShaderModuleHandle[] = [];
    const pipelines: PipelineHandle<GPURenderPipeline>[] = [];
    let rasterUniformBacking: ManagedBufferBacking | undefined;

    try {
      const bankLayout = await backend.bindGroupLayouts.getOrCreate({
        entries: Array.from({ length: 6 }, (_, binding) => ({
          binding,
          visibility: 1,
          buffer: { type: 'read-only-storage' as const },
        })),
      });
      const viewLayout = await backend.bindGroupLayouts.getOrCreate({
        entries: [
          {
            binding: 0,
            visibility: 1,
            buffer: { type: 'uniform', minBindingSize: 96 },
          },
        ],
      });
      const rasterFrameLayout = await backend.bindGroupLayouts.getOrCreate({
        entries: [
          {
            binding: 0,
            visibility: 1 | 2,
            buffer: { type: 'uniform', minBindingSize: 128 },
          },
          {
            binding: 1,
            visibility: 1,
            buffer: { type: 'read-only-storage' as const },
          },
        ],
      });
      const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
      const pipelineLayout = await backend.pipelineLayouts.getOrCreate([
        bankLayout,
        viewLayout,
        rasterFrameLayout,
        empty,
      ]);

      const assembledRasterCode =
        `${highLowCode}\n${clusterAbiCode}\n${clusterDecodeCode}\n${archLightingCode}\n` +
        `${featureStyleCode}\n${rasterCode}`;
      const modJobs: Promise<ShaderModuleHandle>[] = [
        createShaderSource({
          id: 'naniteUnified.raster.vertex',
          stage: 'vertex',
          entryPoints: ['drawCluster', 'drawTemporalCluster'],
          code: assembledRasterCode,
        }).then((source) => backend.shaderCompiler.acquireModule({ source })),
      ];
      if (compileOpaqueFallback) {
        modJobs.push(
          createShaderSource({
            id: 'naniteUnified.raster.fragment',
            stage: 'fragment',
            entryPoints: ['shadeCluster', 'shadeTemporalCluster'],
            code: assembledRasterCode,
          }).then((source) => backend.shaderCompiler.acquireModule({ source }))
        );
      }
      const modSettled = await Promise.allSettled(modJobs);
      for (const s of modSettled) {
        if (s.status === 'fulfilled') {
          modules.push(s.value);
        }
      }
      const modErr = modSettled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
      if (modErr !== undefined) {
        throw modErr.reason;
      }
      const vertex = (modSettled[0] as PromiseFulfilledResult<ShaderModuleHandle>).value;
      const fragment = compileOpaqueFallback
        ? (modSettled[1] as PromiseFulfilledResult<ShaderModuleHandle>).value
        : undefined;

      const surfaceFormats: GPUTextureFormat[][] = [
        [backend.format],
        ['rgba16float'],
        ['rgba16float', 'rg16float', 'rg32float'],
      ];
      if (fragment !== undefined) {
        const pipePromises: Promise<PipelineHandle<GPURenderPipeline>>[] = [];
        for (const formats of surfaceFormats) {
          const temporal = formats.length === 3;
          for (const primitive of SURFACE_MODES) {
            pipePromises.push(
              backend.pipelineCompiler.acquireRender({
                layout: pipelineLayout,
                vertex: {
                  module: vertex,
                  entryPoint: temporal ? 'drawTemporalCluster' : 'drawCluster',
                },
                fragment: {
                  module: fragment,
                  entryPoint: temporal ? 'shadeTemporalCluster' : 'shadeCluster',
                  targets: formats.map((format) => ({ format })),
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
        }
        const pipeSettled = await Promise.allSettled(pipePromises);
        for (const s of pipeSettled) {
          if (s.status === 'fulfilled') {
            pipelines.push(s.value);
          }
        }
        const pipeErr = pipeSettled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
        if (pipeErr !== undefined) {
          throw pipeErr.reason;
        }
      }

      const uniformRes = manager.tryCreateBacking({
        label: 'nanite unified raster frame uniform',
        size: 128,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      if ('reason' in uniformRes) {
        throw new RangeError('Raster frame uniform rejected: ' + uniformRes.reason, { cause: uniformRes });
      }
      rasterUniformBacking = uniformRes;

      return new NaniteRasterPass(
        backend,
        pool,
        surfaceFormats,
        bankLayout,
        viewLayout,
        rasterFrameLayout,
        vertex,
        uniformRes,
        modules,
        pipelines
      );
    } catch (error) {
      for (const pipeline of pipelines) {
        backend.pipelineCompiler.release(pipeline);
      }
      for (const mod of modules) {
        backend.shaderCompiler.release(mod);
      }
      if (rasterUniformBacking !== undefined) {
        manager.releaseBacking(rasterUniformBacking);
      }
      throw error;
    }
  }

  /**
   * Ensure bind groups and pre-recorded RenderBundles match current pool banks and scene buffers.
   * Re-records only when pool banks, cluster directory backing, or scene buffer identities change.
   */
  bindScene(bindings: NaniteRasterSceneBindings): void {
    if (this._destroyed) {
      throw new Error('NaniteRasterPass is destroyed.');
    }
    const prev = this._boundKey;
    const viewGroup = bindings.view.command.record.bindGroup;
    const sameBuffers =
      prev !== undefined &&
      prev.binnedRefs === bindings.binnedRefs &&
      prev.binWords === bindings.binWords &&
      prev.indirectArgs === bindings.indirectArgs &&
      prev.instances === bindings.instances &&
      prev.transforms === bindings.transforms &&
      prev.featureStyleArena === bindings.featureStyleArena &&
      prev.view === bindings.view &&
      prev.totalBins === bindings.totalBins &&
      this._boundViewGroup === viewGroup &&
      this._boundStyleBuffer === bindings.featureStyleArena;
    if (
      sameBuffers &&
      this._boundBankRevision === this._pool.bankRevision &&
      this._boundDirRevision === this._pool.directoryBackingRevision
    ) {
      return;
    }

    const device = this._backend.device;
    if (this._rasterFrameGroup === undefined || this._boundStyleBuffer !== bindings.featureStyleArena) {
      this._rasterFrameGroup = device.createBindGroup({
        label: 'nanite unified raster frame',
        layout: this._rasterFrameLayoutRecord.layout,
        entries: [
          { binding: 0, resource: { buffer: this._rasterUniformBacking.resource.resource! } },
          { binding: 1, resource: { buffer: bindings.featureStyleArena } },
        ],
      });
      this._boundStyleBuffer = bindings.featureStyleArena;
    }
    const banks = this._pool.banks;
    const directoryBuffer = this._pool.clusterDirectoryBuffer;
    const groups: GPUBindGroup[] = [];
    for (let b = 0; b < banks.length; b++) {
      groups.push(
        device.createBindGroup({
          label: 'nanite unified raster bank ' + b,
          layout: this._bankLayoutRecord.layout,
          entries: [
            { binding: 0, resource: { buffer: banks[b]!.buffer } },
            { binding: 1, resource: { buffer: directoryBuffer } },
            { binding: 2, resource: { buffer: bindings.binnedRefs } },
            { binding: 3, resource: { buffer: bindings.binWords } },
            { binding: 4, resource: { buffer: bindings.instances } },
            { binding: 5, resource: { buffer: bindings.transforms } },
          ],
        })
      );
    }

    const recordBundles = (isPost: boolean): GPURenderBundle[] => {
      const result: GPURenderBundle[] = [];
      const phaseOffsetBytes = isPost ? bindings.totalBins * NANITE_INDIRECT_RECORD_BYTES : 0;
      const postFlag = isPost ? 0x80000000 : 0;
      for (let variant = 0; variant < this._surfaceFormats.length; variant++) {
        const encoder = device.createRenderBundleEncoder({
          label: isPost ? 'nanite unified post' : 'nanite unified main',
          colorFormats: this._surfaceFormats[variant]!,
          depthStencilFormat: 'depth32float',
        });
        encoder.setBindGroup(1, viewGroup!);
        encoder.setBindGroup(2, this._rasterFrameGroup!);
        for (let b = 0; b < groups.length; b++) {
          encoder.setBindGroup(0, groups[b]!);
          for (let mode = 0; mode < NANITE_MODES_PER_BANK; mode++) {
            encoder.setPipeline(this._pipelines[variant * NANITE_MODES_PER_BANK + mode]!.pipeline!);
            const firstBin = b * NANITE_BINS_PER_BANK + mode * NANITE_BANDS_PER_MODE;
            for (let band = 0; band < NANITE_BANDS_PER_MODE; band++) {
              const bin = firstBin + band;
              encoder.drawIndirect(
                bindings.indirectArgs,
                phaseOffsetBytes + bin * NANITE_INDIRECT_RECORD_BYTES
              );
            }
            void postFlag;
          }
        }
        result.push(encoder.finish());
      }
      return result;
    };

    this._bankGroups = groups;
    this._mainBundles = this._pipelines.length > 0 ? recordBundles(false) : [];
    this._postBundles = this._pipelines.length > 0 ? recordBundles(true) : [];
    this._glassBundles.length = 0;
    this._boundCollectGroup = undefined;
    this._boundKey = bindings;
    this._boundViewGroup = viewGroup;
    this._boundBankRevision = this._pool.bankRevision;
    this._boundDirRevision = this._pool.directoryBackingRevision;
  }

  /** Lazily compile unified glass OIT fragment-collection pipelines matching NativeGlassOit layout. */
  async prepareGlass(targetFormat?: GPUTextureFormat): Promise<void> {
    if (this._destroyed) {
      throw new Error('NaniteRasterPass is destroyed.');
    }
    const formatIndices: readonly (0 | 1)[] =
      targetFormat === undefined ? [0, 1] : [targetFormat === 'rgba16float' ? 1 : 0];
    if (formatIndices.every((fi) => this._glassPipelines[fi * NANITE_MODES_PER_BANK] !== undefined)) {
      return;
    }
    const base = await (this._glassBasePreparing ??= this._prepareGlassBase().catch((error) => {
      this._glassBasePreparing = undefined;
      throw error;
    }));
    if (this._destroyed) {
      return;
    }
    await Promise.all(formatIndices.map((fi) => this._ensureGlassFormatSlot(fi, base.layout, base.module)));
  }

  private async _prepareGlassBase(): Promise<{
    readonly layout: Awaited<ReturnType<WebGPUBackend['pipelineLayouts']['getOrCreate']>>;
    readonly module: ShaderModuleHandle;
  }> {
    const b = this._backend;
    const [collectLayout, glassModule] = await Promise.all([
      b.bindGroupLayouts.getOrCreate({
        entries: [
          ...[0, 1, 2, 3].map((binding) => ({
            binding,
            visibility: 2,
            buffer: { type: 'storage' as const },
          })),
          { binding: 4, visibility: 2, texture: { sampleType: 'depth' as const } },
        ],
      }),
      createShaderSource({
        id: 'naniteUnified.glassCollect',
        stage: 'fragment',
        entryPoints: ['collectNaniteCluster'],
        code: `${nativeGlassOitInsertCode}\n${glassCollectCode}`,
      }).then((source) => b.shaderCompiler.acquireModule({ source })),
    ]);
    if (this._destroyed) {
      b.shaderCompiler.release(glassModule);
      throw new Error('NaniteRasterPass is destroyed.');
    }
    this._glassModule = glassModule;
    const layout = await b.pipelineLayouts.getOrCreate([
      this._bankLayoutRecord,
      this._viewLayoutRecord,
      this._rasterFrameLayoutRecord,
      collectLayout,
    ]);
    return { layout, module: glassModule };
  }

  private _ensureGlassFormatSlot(
    fi: 0 | 1,
    pipelineLayout: Awaited<ReturnType<WebGPUBackend['pipelineLayouts']['getOrCreate']>>,
    glassModule: ShaderModuleHandle
  ): Promise<void> {
    if (this._glassPipelines[fi * NANITE_MODES_PER_BANK] !== undefined) {
      return Promise.resolve();
    }
    const existing = this._glassFormatPreparing[fi];
    if (existing !== undefined) {
      return existing;
    }
    const b = this._backend;
    const format: GPUTextureFormat = fi === 1 ? 'rgba16float' : b.format;
    const job = (async () => {
      const settled = await Promise.allSettled(
        SURFACE_MODES.map((primitive) =>
          b.pipelineCompiler.acquireRender({
            layout: pipelineLayout,
            vertex: { module: this._vertexModule, entryPoint: 'drawCluster' },
            fragment: {
              module: glassModule,
              entryPoint: 'collectNaniteCluster',
              targets: [{ format, writeMask: 0 }],
            },
            primitive,
          })
        )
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
          b.pipelineCompiler.release(p);
        }
        if (err !== undefined) {
          throw err.reason;
        }
        return;
      }
      for (let m = 0; m < NANITE_MODES_PER_BANK; m++) {
        this._glassPipelines[fi * NANITE_MODES_PER_BANK + m] = created[m]!;
      }
      this._glassBundles[fi] = undefined;
    })().catch((error) => {
      this._glassFormatPreparing[fi] = undefined;
      throw error;
    });
    this._glassFormatPreparing[fi] = job;
    return job;
  }

  /**
   * Upload frame uniform values prior to beginRenderPass.
   * Writes only when temporal is active or static parameters (HDR scale / strides) changed.
   */
  writeFrameUniform(
    temporal: TemporalGeometry | undefined,
    colorScale: number,
    cutRebuilt: boolean,
    historyValid: boolean,
    transformStride: number,
    totalBins: number,
    frameSerial = 0
  ): void {
    const f = this._rasterFloats;
    const w = this._rasterWords;
    if (
      f[26] !== colorScale ||
      w[28] !== transformStride ||
      w[29] !== totalBins ||
      w[30] !== frameSerial >>> 0
    ) {
      f[26] = colorScale;
      w[28] = transformStride;
      w[29] = totalBins;
      w[30] = frameSerial >>> 0;
      this._rasterDirty = true;
    }
    if (temporal !== undefined) {
      const history = temporal.history;
      const valid = historyValid && history.valid;
      if (valid) {
        const previous: Matrix4 = history.previousRelativeViewProjection;
        f.set(previous, 0);
        f.set(history.previousCameraHigh, 16);
        f.set(history.previousCameraLow, 20);
      }
      f[24] = history.currentJitter[0]!;
      f[25] = history.currentJitter[1]!;
      f[27] = valid ? (cutRebuilt ? 2 : 1) : 0;
      this._rasterDirty = true;
    } else if (f[27] !== 0 || f[24] !== 0 || f[25] !== 0) {
      f[24] = 0;
      f[25] = 0;
      f[27] = 0;
      this._rasterDirty = true;
    }
    if (this._rasterDirty) {
      this._backend.device.queue.writeBuffer(
        this._rasterUniformBacking.resource.resource!,
        0,
        this._rasterBytes
      );
      this._rasterDirty = false;
    }
  }

  /** Execute the pre-recorded RenderBundle inside the caller's active render pass. */
  encodeOpaque(
    pass: GPURenderPassEncoder,
    colorFormat: GPUTextureFormat,
    temporal: boolean,
    phase: 'main' | 'post' = 'main'
  ): void {
    const bundles = phase === 'post' ? this._postBundles : this._mainBundles;
    if (bundles.length === 0) {
      return;
    }
    const variant = temporal ? 2 : colorFormat === 'rgba16float' ? 1 : 0;
    pass.executeBundles([bundles[variant]!]);
  }

  /** Execute the pre-recorded glass OIT collection RenderBundle inside the active glass pass. */
  encodeGlass(pass: GPURenderPassEncoder, colorFormat: GPUTextureFormat, collectGroup: GPUBindGroup): void {
    const bindings = this._boundKey;
    if (this._bankGroups.length === 0 || bindings === undefined) {
      return;
    }
    const variant: 0 | 1 = colorFormat === 'rgba16float' ? 1 : 0;
    if (this._glassPipelines[variant * NANITE_MODES_PER_BANK] === undefined) {
      void this.prepareGlass(colorFormat).catch(() => undefined);
      return;
    }
    if (this._boundCollectGroup !== collectGroup) {
      this._glassBundles[0] = undefined;
      this._glassBundles[1] = undefined;
      this._boundCollectGroup = collectGroup;
    }
    let bundle = this._glassBundles[variant];
    if (bundle === undefined) {
      const device = this._backend.device;
      const format: GPUTextureFormat = variant === 1 ? 'rgba16float' : this._backend.format;
      const phaseOffsetBytes = 2 * bindings.totalBins * NANITE_INDIRECT_RECORD_BYTES;
      const encoder = device.createRenderBundleEncoder({
        label: 'nanite unified glass',
        colorFormats: [format],
      });
      encoder.setBindGroup(1, this._boundViewGroup!);
      encoder.setBindGroup(2, this._rasterFrameGroup!);
      encoder.setBindGroup(3, collectGroup);
      for (let b = 0; b < this._bankGroups.length; b++) {
        encoder.setBindGroup(0, this._bankGroups[b]!);
        for (let mode = 0; mode < NANITE_MODES_PER_BANK; mode++) {
          encoder.setPipeline(this._glassPipelines[variant * NANITE_MODES_PER_BANK + mode]!.pipeline!);
          const firstBin = b * NANITE_BINS_PER_BANK + mode * NANITE_BANDS_PER_MODE;
          for (let band = 0; band < NANITE_BANDS_PER_MODE; band++) {
            const bin = firstBin + band;
            encoder.drawIndirect(
              bindings.indirectArgs,
              phaseOffsetBytes + bin * NANITE_INDIRECT_RECORD_BYTES
            );
          }
        }
      }
      bundle = encoder.finish();
      this._glassBundles[variant] = bundle;
    }
    pass.executeBundles([bundle]);
  }

  /** Draw all 3 visibility phases into the PickPass rgba32uint attachment on user click. */
  encodePick(pick: PickDraws, resolve: ResolvePick, startPhase = 0): void {
    const bindings = this._boundKey;
    if (this._bankGroups.length === 0 || bindings === undefined) {
      return;
    }
    if (this._pickGpuPipelines.length === 0) {
      this._createPickPipelines(pick.owner.tokenLayout);
    }
    pick.clusterToken(resolve);
    const pass = pick.pass;
    pass.setBindGroup(1, this._boundViewGroup!);
    pass.setBindGroup(2, this._rasterFrameGroup!);
    for (let b = 0; b < this._bankGroups.length; b++) {
      pass.setBindGroup(0, this._bankGroups[b]!);
      for (let mode = 0; mode < NANITE_MODES_PER_BANK; mode++) {
        pass.setPipeline(this._pickGpuPipelines[mode]!);
        const firstBin = b * NANITE_BINS_PER_BANK + mode * NANITE_BANDS_PER_MODE;
        for (let phase = startPhase; phase < NANITE_PHASE_COUNT; phase++) {
          const phaseOffsetBytes = phase * bindings.totalBins * NANITE_INDIRECT_RECORD_BYTES;
          for (let band = 0; band < NANITE_BANDS_PER_MODE; band++) {
            const bin = firstBin + band;
            pass.drawIndirect(bindings.indirectArgs, phaseOffsetBytes + bin * NANITE_INDIRECT_RECORD_BYTES);
          }
        }
      }
    }
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._bankGroups.length = 0;
    this._mainBundles.length = 0;
    this._postBundles.length = 0;
    this._glassBundles[0] = undefined;
    this._glassBundles[1] = undefined;
    this._pickGpuPipelines.length = 0;
    this._boundKey = undefined;
    this._boundViewGroup = undefined;
    this._boundCollectGroup = undefined;
    this._rasterFrameGroup = undefined;
    this._boundStyleBuffer = undefined;
    this._backend.buffers!.releaseBacking(this._rasterUniformBacking);
    for (const pipeline of this._pipelines) {
      this._backend.pipelineCompiler.release(pipeline);
    }
    for (let i = 0; i < this._glassPipelines.length; i++) {
      const pipeline = this._glassPipelines[i];
      if (pipeline !== undefined) {
        this._backend.pipelineCompiler.release(pipeline);
        this._glassPipelines[i] = undefined;
      }
    }
    for (const mod of this._modules) {
      this._backend.shaderCompiler.release(mod);
    }
    if (this._glassModule !== undefined) {
      this._backend.shaderCompiler.release(this._glassModule);
    }
  }

  private _createPickPipelines(tokenLayout: GPUBindGroupLayout): void {
    const device = this._backend.device;
    const layout = device.createPipelineLayout({
      bindGroupLayouts: [
        this._bankLayoutRecord.layout,
        this._viewLayoutRecord.layout,
        this._rasterFrameLayoutRecord.layout,
        tokenLayout,
      ],
    });
    const module = device.createShaderModule({
      label: 'nanite unified cluster pick',
      code:
        `${highLowCode}\n${clusterAbiCode}\n${clusterDecodeCode}\n${archLightingCode}\n` +
        `${featureStyleCode}\n${rasterCode}\n${pickCode}`,
    });
    for (const primitive of SURFACE_MODES) {
      this._pickGpuPipelines.push(
        device.createRenderPipeline({
          label:
            'nanite unified pick ' +
            primitive.cullMode +
            ('frontFace' in primitive ? primitive.frontFace : ''),
          layout,
          vertex: { module, entryPoint: 'pickUnifiedCluster' },
          fragment: {
            module,
            entryPoint: 'pickUnifiedFragment',
            targets: [{ format: 'rgba32uint' }],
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
  }
}
