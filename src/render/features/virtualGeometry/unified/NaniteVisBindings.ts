import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { ManagedBufferBacking } from '../../../gpu/buffers/GpuBufferManager.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { SceneDepthSnapshot } from '../../../pipeline/contracts/SceneDepth.js';
import type { ModelViewUniforms } from '../../model/ModelViewUniforms.js';
import {
  NANITE_BANDS_PER_MODE,
  NANITE_BINS_PER_BANK,
  NANITE_INDIRECT_RECORD_BYTES,
  NANITE_MODES_PER_BANK,
} from './NaniteLimits.js';
import type { NaniteCullPipeline } from './NaniteCullPipeline.js';
import type { NanitePagePool } from './NanitePagePool.js';
import type { NaniteSceneTable } from './NaniteSceneTable.js';
import {
  NANITE_VIS_CLASSIFY_SLICE_BYTES,
  NANITE_VIS_RESOLVE_SLICE_BYTES,
} from './NaniteVisPipelinesBuilder.js';

export const NANITE_VIS_MAX_BANKS_PER_BATCH = 3;
export const NANITE_VIS_MAX_BATCH_GROUPS = 8;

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
  readonly useMaskedRaster: boolean;
  readonly textureBindGroup: GPUBindGroup | undefined;
}

export interface NaniteVisBindingsInit {
  readonly backend: WebGPUBackend;
  readonly pool: NanitePagePool;
  readonly initialBatchCount: number;
  readonly rasterBankLayout: BindGroupLayoutRecord;
  readonly resolveBankLayout: BindGroupLayoutRecord;
  readonly classifyLayout: BindGroupLayoutRecord;
  readonly visResolveLayout: BindGroupLayoutRecord;
  readonly visPickDataLayout: BindGroupLayoutRecord;
  readonly featureStyleLayout: BindGroupLayoutRecord;
  readonly classifyUniformBuffer: GPUBuffer;
  readonly visResolveUniformBuffer: GPUBuffer;
  readonly tileIndirectBuffer: GPUBuffer;
}

/**
 * Owns the r32uint Visibility Buffer texture, per-batch non-empty tile list storage backing,
 * raster/resolve/classify/pick/style bind groups, and pre-recorded main/post RenderBundles.
 */
export class NaniteVisBindings {
  private readonly _backend: WebGPUBackend;
  private readonly _pool: NanitePagePool;
  private readonly _rasterBankLayout: BindGroupLayoutRecord;
  private readonly _resolveBankLayout: BindGroupLayoutRecord;
  private readonly _classifyLayout: BindGroupLayoutRecord;
  private readonly _visResolveLayout: BindGroupLayoutRecord;
  private readonly _visPickDataLayout: BindGroupLayoutRecord;
  private readonly _featureStyleLayout: BindGroupLayoutRecord;
  private readonly _classifyUniformBuffer: GPUBuffer;
  private readonly _visResolveUniformBuffer: GPUBuffer;
  private readonly _tileIndirectBuffer: GPUBuffer;

  private _nonEmptyTilesBacking: ManagedBufferBacking | undefined;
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

  constructor(init: NaniteVisBindingsInit) {
    this._backend = init.backend;
    this._pool = init.pool;
    this._allocatedBatchCount = init.initialBatchCount;
    this._activeBatchCount = init.initialBatchCount;
    this._rasterBankLayout = init.rasterBankLayout;
    this._resolveBankLayout = init.resolveBankLayout;
    this._classifyLayout = init.classifyLayout;
    this._visResolveLayout = init.visResolveLayout;
    this._visPickDataLayout = init.visPickDataLayout;
    this._featureStyleLayout = init.featureStyleLayout;
    this._classifyUniformBuffer = init.classifyUniformBuffer;
    this._visResolveUniformBuffer = init.visResolveUniformBuffer;
    this._tileIndirectBuffer = init.tileIndirectBuffer;
  }

  get visBufferView(): GPUTextureView | undefined {
    return this._visBufferView;
  }

  get visWidth(): number {
    return this._visWidth;
  }

  get visHeight(): number {
    return this._visHeight;
  }

  get maxTilesPerBatch(): number {
    return this._maxTilesPerBatch;
  }

  get activeBatchCount(): number {
    return this._activeBatchCount;
  }

  get visMainBundle(): GPURenderBundle | undefined {
    return this._visMainBundle;
  }

  get visPostBundle(): GPURenderBundle | undefined {
    return this._visPostBundle;
  }

  get classifyGroup(): GPUBindGroup | undefined {
    return this._classifyGroup;
  }

  get visResolveGroup(): GPUBindGroup | undefined {
    return this._visResolveGroup;
  }

  get visPickGroup(): GPUBindGroup | undefined {
    return this._visPickGroup;
  }

  get featureStyleGroup(): GPUBindGroup | undefined {
    return this._featureStyleGroup;
  }

  get resolveBankGroups(): readonly GPUBindGroup[] {
    return this._resolveBankGroups;
  }

  get cachedCull(): NaniteCullPipeline | undefined {
    return this._cachedCull;
  }

  get cachedScene(): NaniteSceneTable | undefined {
    return this._cachedScene;
  }

  get cachedStyleBuffer(): GPUBuffer | undefined {
    return this._cachedStyleBuffer;
  }

  /** Ensure the r32uint VisBuffer and per-batch non-empty tile list match depth dimensions. */
  ensureForDepth(depth: SceneDepthSnapshot): boolean {
    const width = Math.max(1, depth.width);
    const height = Math.max(1, depth.height);
    const neededBatches = Math.min(
      NANITE_VIS_MAX_BATCH_GROUPS,
      Math.max(1, Math.ceil(this._pool.banks.length / NANITE_VIS_MAX_BANKS_PER_BATCH))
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

  ensureFeatureStyleGroup(styleBuffer: GPUBuffer): void {
    if (this._featureStyleGroup !== undefined && this._cachedStyleBuffer === styleBuffer) {
      return;
    }
    this._featureStyleGroup = this._backend.device.createBindGroup({
      label: 'nanite vis feature style arena',
      layout: this._featureStyleLayout.layout,
      entries: [{ binding: 0, resource: { buffer: styleBuffer } }],
    });
    this._cachedStyleBuffer = styleBuffer;
  }

  ensureBundles(
    cull: NaniteCullPipeline,
    scene: NaniteSceneTable,
    view: ModelViewUniforms,
    styleBuffer: GPUBuffer,
    useMaskedRaster: boolean,
    textureBindGroup: GPUBindGroup | undefined,
    rasterPipelines: readonly PipelineHandle<GPURenderPipeline>[]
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
      prev.styleBuffer === styleBuffer &&
      prev.useMaskedRaster === useMaskedRaster &&
      prev.textureBindGroup === textureBindGroup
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
          layout: this._rasterBankLayout.layout,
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
      if (useMaskedRaster && textureBindGroup !== undefined) {
        enc.setBindGroup(3, textureBindGroup);
      }
      for (let b = 0; b < groups.length; b++) {
        enc.setBindGroup(0, groups[b]!);
        for (let mode = 0; mode < NANITE_MODES_PER_BANK; mode++) {
          enc.setPipeline(rasterPipelines[mode]!.pipeline!);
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
      useMaskedRaster,
      textureBindGroup,
    };
  }

  refreshResolveBindGroups(cull: NaniteCullPipeline, scene: NaniteSceneTable): void {
    const device = this._backend.device;
    const banks = this._pool.banks;
    if (
      this._cachedBankRev !== this._pool.bankRevision ||
      this._resolveBankGroups.length < this._activeBatchCount
    ) {
      const groups: GPUBindGroup[] = [];
      for (let bg = 0; bg < this._activeBatchCount; bg++) {
        const base = bg * NANITE_VIS_MAX_BANKS_PER_BATCH;
        const b0 = banks[base]!.buffer;
        const b1 = (banks[base + 1] ?? banks[base])!.buffer;
        const b2 = (banks[base + 2] ?? banks[base])!.buffer;
        groups.push(
          device.createBindGroup({
            label: `nanite vis resolve bank batch ${bg}`,
            layout: this._resolveBankLayout.layout,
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
        layout: this._classifyLayout.layout,
        entries: [
          {
            binding: 0,
            resource: {
              buffer: this._classifyUniformBuffer,
              offset: 0,
              size: NANITE_VIS_CLASSIFY_SLICE_BYTES,
            },
          },
          { binding: 1, resource: this._visBufferView },
          { binding: 2, resource: { buffer: this._tileIndirectBuffer } },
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
        layout: this._visResolveLayout.layout,
        entries: [
          {
            binding: 0,
            resource: {
              buffer: this._visResolveUniformBuffer,
              offset: 0,
              size: NANITE_VIS_RESOLVE_SLICE_BYTES,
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
        layout: this._visPickDataLayout.layout,
        entries: [
          { binding: 0, resource: this._visBufferView },
          { binding: 1, resource: { buffer: cull.binnedRefsBuffer } },
          { binding: 2, resource: { buffer: this._pool.clusterDirectoryBuffer } },
        ],
      });
    }
  }

  destroy(): void {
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
    if (this._nonEmptyTilesBacking !== undefined) {
      this._backend.buffers!.releaseBacking(this._nonEmptyTilesBacking);
      this._nonEmptyTilesBacking = undefined;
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
}
