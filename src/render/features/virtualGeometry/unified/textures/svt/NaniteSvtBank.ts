import type { WebGPUBackend } from '../../../../../gpu/WebGPUBackend.js';
import type { BindGroupLayoutRecord } from '../../../../../gpu/shaders/BindGroupLayoutCache.js';
import type { PipelineHandle } from '../../../../../gpu/shaders/PipelineHandle.js';
import type { ShaderModuleHandle } from '../../../../../gpu/shaders/ShaderModuleHandle.js';
import { createShaderSource } from '../../../../../gpu/shaders/ShaderSource.js';
import highLowCode from '../../../../../gpu/shaderLibrary/translateHighLowRelativeToEye.wgsl';
import type { CacheBinding } from '../../../../../resources/CacheByteClient.js';
import { buildBoundedCacheKey, fetchCachedBytes } from '../../../../../resources/fetchCachedBytes.js';
import type { ResourceClient } from '../../../../../resources/ResourceClient.js';
import { isAbortError, isPermanentHttpFailure } from '../../../../../../shared/data/RequestRetryPolicy.js';
import {
  NANITE_PBR_MAX_MATERIALS,
  type NaniteSvtDiagnostics,
} from '../../../../../../shared/nanite/NanitePbrMaterial.js';
import clusterAbiCode from '../../shaders/common/naniteClusterAbi.wgsl';
import clusterDecodeCode from '../../shaders/common/naniteClusterDecode.wgsl';
import barycentricsCode from '../../shaders/common/naniteBarycentrics.wgsl';
import featureStyleCode from '../../shaders/naniteFeatureStyle.wgsl';
import { type ParsedDdsLevel } from '../../../../../../shared/textures/ddsReader.js';
import type { NaniteDownloadMonitor } from '../NaniteDownloadMonitor.js';
import type { NtcGpuDecoder, NtcDecodedMaterialGpu } from '../../../../../gpu/codecs/ntc/NtcGpuDecoder.js';
import {
  parseNtcTilePatchPacket,
  type ParsedNtcTilePatch,
} from '../../../../../../shared/textures/ntcReader.js';
import {
  SVT_ATLAS_DIM,
  SVT_MAX_MATERIALS,
  SVT_MAX_SLOTS,
  SVT_PT_MIP_LEVELS,
  SVT_TAIL_DIM,
  SVT_TILE_BC_CHANNEL_BYTES,
  SVT_TILE_BC_PACKET_BYTES,
  SVT_TILE_BORDER,
  SVT_TILE_LOGIC,
  SVT_TILE_PHYS,
  type SvtTailDimension,
} from '../../../../../../shared/textures/SvtTypes.js';
import {
  SVT_FLAG_BC5_NORMAL,
  SVT_FLAG_DOUBLE_SIDED,
  SVT_FLAG_HAS_SVT,
  SVT_FLAG_READY,
  SVT_MATERIAL_RECORD_WORDS,
  SVT_MAX_CONCURRENT_TILE_FETCHES,
  SVT_MAX_TILE_UPLOADS_PER_FRAME,
  SVT_UNIFORM_BYTES,
  SVT_UNIFORM_HEADER_WORDS,
  SvtPoolBankBase,
  createSvtPoolBaseResources,
  type SvtMaterialEntryBase,
  type SvtPoolBaseGpuResources,
  type SvtSlotRecord,
} from '../../../../../gpu/textures/svt/SvtPoolBankBase.js';
import svtSamplingCode from '../../../../../gpu/shaderLibrary/svtSampling.wgsl';
import svtFeedbackCode from './shaders/naniteSvtFeedback.wgsl';

const STAGE_FRAGMENT = 2;
const STAGE_COMPUTE = 4;
const SVT_MAX_FEEDBACK_BANKS = 24;
const MAX_NTC_TILES_PER_FRAME = 12;
const SVT_MAX_TILE_FAILURES = 3;
const SVT_TILE_RETRY_BACKOFF_BASE_MS = 1500;

export const NANITE_SVT_MAX_MATERIALS = SVT_MAX_MATERIALS;
export const NANITE_SVT_UNIFORM_SLOTS = NANITE_PBR_MAX_MATERIALS;
export { SVT_ATLAS_DIM, SVT_MAX_SLOTS, SVT_TILE_BORDER, SVT_TILE_LOGIC, SVT_TILE_PHYS };

const NANITE_SVT_FLAG_NTC_OWNED = 32;
const NANITE_SVT_FLAG_ALPHA_MASK = 16384;

export type NaniteSvtPoolFormat = 'bc7-bc5' | 'rgba8';
export type NaniteSvtSourceFormat = 'bc7-bc5' | 'rgba8' | 'ntc-decode';

type SvtPendingUpload =
  | {
      readonly kind: 'bc';
      readonly svtIdx: number;
      readonly mip: number;
      readonly tx: number;
      readonly ty: number;
      readonly key: number;
      readonly data: Uint8Array;
    }
  | {
      readonly kind: 'image';
      readonly svtIdx: number;
      readonly mip: number;
      readonly tx: number;
      readonly ty: number;
      readonly key: number;
      readonly diff: ImageBitmap;
      readonly arm: ImageBitmap;
      readonly nor: ImageBitmap;
    };

interface SvtPendingNtcDecode {
  readonly svtIdx: number;
  readonly mip: number;
  readonly tx: number;
  readonly ty: number;
  readonly key: number;
  readonly patch?: ParsedNtcTilePatch;
}

interface SvtStagedNtcDecode {
  readonly job: SvtPendingNtcDecode;
  readonly poolSlot: SvtSlotRecord;
}

interface NaniteSvtMaterialEntry extends SvtMaterialEntryBase {
  readonly sourceFormat: NaniteSvtSourceFormat;
  readonly alphaMask: boolean;
  readonly alphaCutoff: number;
  readonly texCoord: number;
  ntcGpu: NtcDecodedMaterialGpu | undefined;
  onNeedNtcHighRes: (() => void) | undefined;
  ntcHighResRequested: boolean;
}

export interface SvtFeedbackPassInputs {
  readonly visResolveUniformBuffer: GPUBuffer;
  readonly visBufferView: GPUTextureView;
  readonly binnedRefsBuffer: GPUBuffer;
  readonly clusterDirectoryBuffer: GPUBuffer;
  readonly instancesBuffer: GPUBuffer;
  readonly transformsBuffer: GPUBuffer;
  readonly featureStyleBuffer?: GPUBuffer;
  readonly bankBuffers: readonly GPUBuffer[];
  readonly activeBatchCount: number;
  readonly visResolveUniformStride: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Isolated UE5-style Local Tile Streaming Virtual Texture (SVT) GPU manager for MapZeta unified Nanite.
 * Extends `SvtPoolBankBase` with zero-storage-buffer VisBuffer compute feedback (`naniteSvtFeedback.wgsl`),
 * GPU Compute NTC patch tile decoding into the physical page pool, and `NaniteDownloadMonitor` telemetry.
 */
export class NaniteSvtBank extends SvtPoolBankBase<NaniteSvtMaterialEntry, NaniteSvtPoolFormat> {
  readonly resolveBindGroupLayout: BindGroupLayoutRecord;

  private readonly _queuedUploadKeys = new Set<number>();
  private readonly _pendingUploads: SvtPendingUpload[] = [];
  private _pendingFetchQueue: {
    readonly svtIdx: number;
    readonly mip: number;
    readonly tx: number;
    readonly ty: number;
    readonly key: number;
  }[] = [];
  private readonly _pendingNtcDecodes: SvtPendingNtcDecode[] = [];
  private readonly _pendingNtcKeys = new Set<number>();
  private readonly _stagedNtcDecodes: SvtStagedNtcDecode[] = [];
  private readonly _stagedNtcSlotIndices = new Set<number>();
  private readonly _tileFailureCounts = new Map<number, number>();
  private readonly _tileCooldownUntilMs = new Map<number, number>();

  private _feedbackPipeline: PipelineHandle<GPUComputePipeline> | undefined;
  private _feedbackModule: ShaderModuleHandle | undefined;
  private _feedbackGroup0Layout: BindGroupLayoutRecord | undefined;
  private _feedbackGroup1Layout: BindGroupLayoutRecord | undefined;
  private _feedbackGroup2Layout: BindGroupLayoutRecord | undefined;
  private _feedbackGroup3Layout: BindGroupLayoutRecord | undefined;
  private _feedbackBankUniformBuffer: GPUBuffer | undefined;
  private _feedbackDummyStyleBuffer: GPUBuffer | undefined;
  private _feedbackPipelinePromise: Promise<void> | undefined;

  private _feedbackGroup0: GPUBindGroup | undefined;
  private _feedbackGroup0Key:
    | {
        readonly uniform: GPUBuffer;
        readonly visView: GPUTextureView;
        readonly binnedRefs: GPUBuffer;
        readonly clusterDir: GPUBuffer;
        readonly instances: GPUBuffer;
        readonly transforms: GPUBuffer;
      }
    | undefined;
  private _feedbackGroup1s: GPUBindGroup[] = [];
  private _feedbackBankBuffers: GPUBuffer[] = [];
  private _feedbackGroup2: GPUBindGroup | undefined;
  private _feedbackGroup3: GPUBindGroup | undefined;
  private _feedbackCachedStyleBuffer: GPUBuffer | undefined;

  private _downloadedBytes = 0;
  private _cachedHits = 0;
  private _networkFetches = 0;
  private _resolveBindGroup: GPUBindGroup;

  private get _uniformUints(): Uint32Array {
    return this._uniformU32;
  }

  private constructor(
    backend: WebGPUBackend,
    resources: ResourceClient,
    poolFormat: NaniteSvtPoolFormat,
    tailDim: SvtTailDimension,
    private readonly _downloadMonitor: NaniteDownloadMonitor | undefined,
    resolveBindGroupLayout: BindGroupLayoutRecord,
    gpu: SvtPoolBaseGpuResources
  ) {
    super(backend, resources, poolFormat, tailDim, 'nanite svt', true, gpu);
    this.resolveBindGroupLayout = resolveBindGroupLayout;
    this._resolveBindGroup = this._buildResolveBindGroup();
    this._writeHeaderUniform();
    this.flushUniforms();
  }

  static async create(
    backend: WebGPUBackend,
    resources: ResourceClient,
    poolFormat: NaniteSvtPoolFormat = 'bc7-bc5',
    downloadMonitor?: NaniteDownloadMonitor,
    tailDim: SvtTailDimension = SVT_TAIL_DIM
  ): Promise<NaniteSvtBank> {
    const isBc = poolFormat === 'bc7-bc5' && backend.supportedTextureCompressions.bc;
    const resolvedFormat: NaniteSvtPoolFormat = isBc ? 'bc7-bc5' : 'rgba8';

    const resolveBindGroupLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: STAGE_FRAGMENT,
          buffer: { type: 'uniform', minBindingSize: SVT_UNIFORM_BYTES },
        },
        { binding: 1, visibility: STAGE_FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 2, visibility: STAGE_FRAGMENT, sampler: { type: 'filtering' } },
        {
          binding: 3,
          visibility: STAGE_FRAGMENT,
          texture: { sampleType: 'uint', viewDimension: '2d-array' },
        },
        { binding: 4, visibility: STAGE_FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
        { binding: 5, visibility: STAGE_FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
        { binding: 6, visibility: STAGE_FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
        {
          binding: 7,
          visibility: STAGE_FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d-array' },
        },
        {
          binding: 8,
          visibility: STAGE_FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d-array' },
        },
        {
          binding: 9,
          visibility: STAGE_FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d-array' },
        },
      ],
    });

    const gpu = createSvtPoolBaseResources(backend.device, resolvedFormat, {
      labelPrefix: 'nanite svt',
      pageTableLabel: 'nanite svt page table 64x64x16',
      readbackLabelPrefix: 'nanite svt feedback readback ',
      physMaxAnisotropy: 8,
    });

    return new NaniteSvtBank(
      backend,
      resources,
      resolvedFormat,
      tailDim,
      downloadMonitor,
      resolveBindGroupLayout,
      gpu
    );
  }

  get poolAtlasDimension(): number {
    return this._poolAtlasDim;
  }

  get poolSlotsCapacity(): number {
    return this._poolSlots.length;
  }

  get tailLayers(): number {
    return this._tailLayers;
  }

  get poolGrowCount(): number {
    return this._poolGrowCount;
  }

  get poolShrinkCount(): number {
    return this._poolShrinkCount;
  }

  get tailAlbedoTex(): GPUTexture {
    return this._tailAlbedoTex;
  }

  get tailArmTex(): GPUTexture {
    return this._tailArmTex;
  }

  get tailNormalTex(): GPUTexture {
    return this._tailNormalTex;
  }

  get resolveBindGroup(): GPUBindGroup {
    return this._resolveBindGroup;
  }

  get heatmapOverlay(): boolean {
    return this._heatmapOverlay;
  }

  get paused(): boolean {
    return this._paused;
  }

  get downloadedBytes(): number {
    return this._downloadedBytes;
  }

  get cachedHits(): number {
    return this._cachedHits;
  }

  get networkFetches(): number {
    return this._networkFetches;
  }

  get cpuBytes(): number {
    let bytes = this._uniformBytes.byteLength;
    for (const entry of this._materialsBySlot.values()) {
      bytes +=
        entry.ptMip0.byteLength +
        entry.ptMip1.byteLength +
        entry.ptMip2.byteLength +
        entry.ptMip3.byteLength +
        entry.ptMip4.byteLength +
        entry.ptMip5.byteLength +
        entry.visibleMask64.byteLength;
    }
    for (const job of this._pendingUploads) {
      bytes += job.kind === 'bc' ? job.data.byteLength : SVT_TILE_PHYS * SVT_TILE_PHYS * 4 * 3;
    }
    return bytes;
  }

  setOptions(opts: { readonly heatmapOverlay?: boolean; readonly paused?: boolean }): void {
    if (opts.heatmapOverlay !== undefined) {
      this._heatmapOverlay = opts.heatmapOverlay;
      this._writeHeaderUniform();
    }
    if (opts.paused !== undefined) {
      this._paused = opts.paused;
      if (this._paused) {
        this._pendingFetchQueue.length = 0;
      }
    }
  }

  /** Clear physical page pool tiles and shrink the pool back to standby (0 slots) while keeping resident tails. */
  clearPhysicalPool(): void {
    this._clearPhysicalPoolBase(() => {
      this._clearPendingUploads();
      this._pendingFetchQueue.length = 0;
      this._pendingNtcDecodes.length = 0;
      this._pendingNtcKeys.clear();
      this._stagedNtcDecodes.length = 0;
      this._stagedNtcSlotIndices.clear();
      this._tileFailureCounts.clear();
      this._tileCooldownUntilMs.clear();
    });
  }

  ensureFeedbackPipeline(): Promise<void> {
    if (this._feedbackPipeline !== undefined || this._destroyed) {
      return Promise.resolve();
    }
    this._feedbackPipelinePromise ??= (async () => {
      const backend = this._backend;
      const g0 = await backend.bindGroupLayouts.getOrCreate({
        entries: [
          {
            binding: 0,
            visibility: STAGE_COMPUTE,
            buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 320 },
          },
          { binding: 1, visibility: STAGE_COMPUTE, texture: { sampleType: 'uint' } },
          { binding: 2, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
          { binding: 3, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
          { binding: 4, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
          { binding: 5, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
        ],
      });
      const g1 = await backend.bindGroupLayouts.getOrCreate({
        entries: [
          { binding: 0, visibility: STAGE_COMPUTE, buffer: { type: 'uniform', minBindingSize: 16 } },
          { binding: 1, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
        ],
      });
      const g2 = await backend.bindGroupLayouts.getOrCreate({
        entries: [
          {
            binding: 0,
            visibility: STAGE_COMPUTE,
            buffer: { type: 'uniform', minBindingSize: SVT_UNIFORM_BYTES },
          },
          { binding: 1, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
        ],
      });
      const g3 = await backend.bindGroupLayouts.getOrCreate({
        entries: [{ binding: 0, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } }],
      });
      const pl = await backend.pipelineLayouts.getOrCreate([g0, g1, g2, g3]);
      const mod = await backend.shaderCompiler.acquireModule({
        source: await createShaderSource({
          id: 'naniteUnified.svtFeedback',
          stage: 'compute',
          entryPoints: ['collectSvtFeedback'],
          code:
            `${highLowCode}\n${clusterAbiCode}\n${clusterDecodeCode}\n${barycentricsCode}\n` +
            `${featureStyleCode}\n${svtSamplingCode}\n${svtFeedbackCode}`,
        }),
      });
      const pipe = await backend.pipelineCompiler.acquireCompute({
        layout: pl,
        compute: { module: mod, entryPoint: 'collectSvtFeedback' },
      });
      if (this._destroyed) {
        backend.pipelineCompiler.release(pipe);
        backend.shaderCompiler.release(mod);
        return;
      }
      const bankUniformBuf = backend.device.createBuffer({
        label: 'nanite svt feedback bank uniform',
        size: SVT_MAX_FEEDBACK_BANKS * 256,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      const bankUniformWords = new Uint32Array(SVT_MAX_FEEDBACK_BANKS * 64);
      for (let b = 0; b < SVT_MAX_FEEDBACK_BANKS; b++) {
        bankUniformWords[b * 64] = b;
      }
      backend.device.queue.writeBuffer(bankUniformBuf, 0, bankUniformWords);
      const dummyStyleBuf = backend.device.createBuffer({
        label: 'nanite svt feedback dummy style arena',
        size: 16,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      this._feedbackBankUniformBuffer = bankUniformBuf;
      this._feedbackDummyStyleBuffer = dummyStyleBuf;
      this._feedbackGroup0Layout = g0;
      this._feedbackGroup1Layout = g1;
      this._feedbackGroup2Layout = g2;
      this._feedbackGroup3Layout = g3;
      this._feedbackModule = mod;
      this._feedbackPipeline = pipe;
      this._feedbackGroup2 = backend.device.createBindGroup({
        label: 'nanite svt feedback g2',
        layout: g2.layout,
        entries: [
          { binding: 0, resource: { buffer: this._uniformBuffer, offset: 0, size: SVT_UNIFORM_BYTES } },
          { binding: 1, resource: { buffer: this._feedbackBuffer } },
        ],
      });
    })();
    return this._feedbackPipelinePromise;
  }

  registerMaterial(params: {
    readonly slot: number;
    readonly name: string;
    readonly sourceFormat: NaniteSvtSourceFormat;
    readonly virtualDimension?: 4096 | 8192;
    readonly baseColorFactor: readonly [number, number, number, number];
    readonly roughnessFactor: number;
    readonly metallicFactor: number;
    readonly doubleSided: boolean;
    readonly alphaMask?: boolean;
    readonly alphaCutoff?: number;
    readonly texCoord?: number;
    readonly uvScaleOffset: readonly [number, number, number, number];
    readonly tileUrlTemplate?: string | undefined;
    readonly cacheBinding: CacheBinding | undefined;
  }): number {
    const svtIdx = this._allocateSvtIndex(params.slot, 'NaniteSvtBank');
    const entry: NaniteSvtMaterialEntry = {
      ...this._createBaseMaterialFields({ ...params, svtIdx }),
      sourceFormat: params.sourceFormat,
      alphaMask: params.alphaMask === true,
      alphaCutoff: Math.min(1, Math.max(0, params.alphaCutoff ?? 0.5)),
      texCoord: Math.min(3, Math.max(0, Math.floor(params.texCoord ?? 0))),
      ntcGpu: undefined,
      onNeedNtcHighRes: undefined,
      ntcHighResRequested: false,
    };
    this._materialsBySlot.set(params.slot, entry);
    this._materialsBySvtIdx[svtIdx] = entry;
    this._ensureTailCapacityForSvtIdx(svtIdx);
    this._writeMaterialUniform(entry);
    this._writeHeaderUniform();
    this._rebuildDirtyPageTables();
    this.flushUniforms();
    return svtIdx;
  }

  /**
   * Mark or clear whether a non-SVT global material slot is owned by the live NTC-sample backend
   * so the SVT resolve pass yields NTC slots while still white-model-falling back unclaimed slots.
   */
  setExternalNtcOwner(slot: number, owned: boolean): void {
    if (this._destroyed || slot < 0 || slot >= NANITE_SVT_UNIFORM_SLOTS) {
      return;
    }
    if (this._materialsBySlot.has(slot)) {
      return;
    }
    const w = SVT_UNIFORM_HEADER_WORDS + slot * SVT_MATERIAL_RECORD_WORDS;
    const prev = this._uniformU32[w + 14]!;
    const next = owned ? prev | NANITE_SVT_FLAG_NTC_OWNED : prev & ~NANITE_SVT_FLAG_NTC_OWNED;
    if (next !== prev) {
      this._uniformU32[w + 14] = next >>> 0;
      this._markMaterialSlotDirty(slot);
    }
  }

  uploadTailLevels(
    slot: number,
    channel: 'albedo' | 'arm' | 'normal',
    levels: readonly ParsedDdsLevel[]
  ): void {
    const entry = this._materialsBySlot.get(slot);
    if (entry === undefined || !entry.alive || this._destroyed) {
      return;
    }
    const tex =
      channel === 'albedo' ? this._tailAlbedoTex : channel === 'arm' ? this._tailArmTex : this._tailNormalTex;
    for (const lv of levels) {
      if (lv.width > this._tailTargetDim) {
        continue;
      }
      const mip = Math.round(Math.log2(this._tailTargetDim / lv.width));
      if (mip < 0 || mip >= this._tailTargetMips) {
        continue;
      }
      this._backend.device.queue.writeTexture(
        { texture: tex, mipLevel: mip, origin: { x: 0, y: 0, z: entry.svtIdx } },
        lv.data as unknown as GPUAllowSharedBufferSource,
        { bytesPerRow: lv.bytesPerRow, rowsPerImage: lv.rowsPerImage },
        { width: lv.width, height: lv.height, depthOrArrayLayers: 1 }
      );
    }
  }

  attachNtcMaterial(slot: number, ntcGpu: NtcDecodedMaterialGpu, onNeedHighRes?: () => void): void {
    const entry = this._materialsBySlot.get(slot);
    if (entry === undefined || !entry.alive) {
      return;
    }
    entry.ntcGpu = ntcGpu;
    entry.onNeedNtcHighRes = onNeedHighRes;
    entry.ntcHighResRequested = false;
  }

  getSvtLayerIndex(slot: number): number {
    return this._materialsBySlot.get(slot)?.svtIdx ?? -1;
  }

  markMaterialTailReady(slot: number): void {
    const entry = this._materialsBySlot.get(slot);
    if (entry === undefined || !entry.alive) {
      return;
    }
    entry.ready = true;
    this._writeMaterialUniform(entry);
    this.flushUniforms();
  }

  unregisterMaterial(slot: number): void {
    const removed = this._unregisterMaterialBase(slot, true, () => {
      this._pendingFetchQueue.length = 0;
      this._tileFailureCounts.clear();
      this._tileCooldownUntilMs.clear();
      this._downloadedBytes = 0;
      this._cachedHits = 0;
      this._networkFetches = 0;
    });
    if (removed !== undefined) {
      this._clearTileFailureStateForSvtIdx(removed.svtIdx);
    }
  }

  /** Upload paced physical tiles, grow/shrink the dynamic pool on demand, and update page tables before resolve. */
  pumpPhysicalUploads(nowMs = performance.now()): void {
    if (this._destroyed) {
      return;
    }
    const clearedFresh = this._expireFreshSlotFrames();
    if (this._pendingUploads.length === 0) {
      if (clearedFresh) {
        this._rebuildDirtyPageTables();
      }
      this._maybeShrinkPhysicalPool(nowMs);
      return;
    }
    let incoming = 0;
    const scanLimit = Math.min(this._pendingUploads.length, SVT_MAX_TILE_UPLOADS_PER_FRAME);
    for (let i = 0; i < scanLimit; i++) {
      const job = this._pendingUploads[i]!;
      const entry = this._materialsBySvtIdx[job.svtIdx];
      if (entry !== undefined && entry.alive && !entry.residentTiles.has(job.key)) {
        incoming++;
      }
    }
    this._ensureCapacityForIncoming(incoming);

    let uploaded = 0;
    const queue = this._backend.device.queue;
    const bytesPerRow = 34 * 16;

    while (this._pendingUploads.length > 0 && uploaded < SVT_MAX_TILE_UPLOADS_PER_FRAME) {
      const job = this._pendingUploads.shift()!;
      this._queuedUploadKeys.delete(job.key);
      const entry = this._materialsBySvtIdx[job.svtIdx];
      if (entry === undefined || !entry.alive || entry.residentTiles.has(job.key)) {
        if (job.kind === 'image') {
          job.diff.close();
          job.arm.close();
          job.nor.close();
        }
        continue;
      }

      const poolSlot = this._allocatePoolSlot();
      if (poolSlot === undefined) {
        if (job.kind === 'image') {
          job.diff.close();
          job.arm.close();
          job.nor.close();
        }
        continue;
      }

      if (poolSlot.key !== undefined) {
        this._freshSlotFrames.delete(poolSlot.slotIndex);
        const prevMat = this._materialsBySvtIdx[poolSlot.svtIdx];
        if (prevMat !== undefined) {
          prevMat.residentTiles.delete(poolSlot.key);
          if (poolSlot.mip > prevMat.ptDirtyMaxMip) {
            prevMat.ptDirtyMaxMip = poolSlot.mip;
          }
        }
      }

      const ox = poolSlot.slotX * SVT_TILE_PHYS;
      const oy = poolSlot.slotY * SVT_TILE_PHYS;
      if (job.kind === 'bc') {
        const diffSlice = job.data.subarray(0, SVT_TILE_BC_CHANNEL_BYTES);
        const armSlice = job.data.subarray(SVT_TILE_BC_CHANNEL_BYTES, SVT_TILE_BC_CHANNEL_BYTES * 2);
        const norSlice = job.data.subarray(SVT_TILE_BC_CHANNEL_BYTES * 2, SVT_TILE_BC_PACKET_BYTES);

        queue.writeTexture(
          { texture: this._physAlbedoTex, mipLevel: 0, origin: { x: ox, y: oy, z: 0 } },
          diffSlice,
          { bytesPerRow, rowsPerImage: 34 },
          { width: SVT_TILE_PHYS, height: SVT_TILE_PHYS, depthOrArrayLayers: 1 }
        );
        queue.writeTexture(
          { texture: this._physArmTex, mipLevel: 0, origin: { x: ox, y: oy, z: 0 } },
          armSlice,
          { bytesPerRow, rowsPerImage: 34 },
          { width: SVT_TILE_PHYS, height: SVT_TILE_PHYS, depthOrArrayLayers: 1 }
        );
        queue.writeTexture(
          { texture: this._physNormalTex, mipLevel: 0, origin: { x: ox, y: oy, z: 0 } },
          norSlice,
          { bytesPerRow, rowsPerImage: 34 },
          { width: SVT_TILE_PHYS, height: SVT_TILE_PHYS, depthOrArrayLayers: 1 }
        );
      } else {
        try {
          queue.copyExternalImageToTexture(
            { source: job.diff },
            { texture: this._physAlbedoTex, mipLevel: 0, origin: { x: ox, y: oy, z: 0 } },
            { width: SVT_TILE_PHYS, height: SVT_TILE_PHYS }
          );
          queue.copyExternalImageToTexture(
            { source: job.arm },
            { texture: this._physArmTex, mipLevel: 0, origin: { x: ox, y: oy, z: 0 } },
            { width: SVT_TILE_PHYS, height: SVT_TILE_PHYS }
          );
          queue.copyExternalImageToTexture(
            { source: job.nor },
            { texture: this._physNormalTex, mipLevel: 0, origin: { x: ox, y: oy, z: 0 } },
            { width: SVT_TILE_PHYS, height: SVT_TILE_PHYS }
          );
        } finally {
          job.diff.close();
          job.arm.close();
          job.nor.close();
        }
      }

      poolSlot.key = job.key;
      poolSlot.svtIdx = job.svtIdx;
      poolSlot.mip = job.mip;
      poolSlot.tx = job.tx;
      poolSlot.ty = job.ty;
      poolSlot.lastUsedFrame = this._frameCounter;

      entry.residentTiles.set(job.key, poolSlot.slotIndex);
      this._freshSlotFrames.set(poolSlot.slotIndex, {
        svtIdx: job.svtIdx,
        mip: job.mip,
        frame: this._frameCounter,
      });
      if (job.mip > entry.ptDirtyMaxMip) {
        entry.ptDirtyMaxMip = job.mip;
      }
      uploaded++;
    }

    if (uploaded > 0 || clearedFresh) {
      this._rebuildDirtyPageTables();
    }
  }

  /**
   * Encode paced GPU Compute NTC tile decodes directly into the SVT physical page pool
   * (136x136 with exact 4px periodic wrapped neighbor border).
   */
  encodeNtcTileDecodes(encoder: GPUCommandEncoder, decoder: NtcGpuDecoder, resetCursor = true): void {
    if (this._destroyed || this._pendingNtcDecodes.length === 0) {
      return;
    }
    let incoming = 0;
    const scanLimit = Math.min(this._pendingNtcDecodes.length, MAX_NTC_TILES_PER_FRAME);
    for (let i = 0; i < scanLimit; i++) {
      const job = this._pendingNtcDecodes[i]!;
      const entry = this._materialsBySvtIdx[job.svtIdx];
      if (
        entry !== undefined &&
        entry.alive &&
        entry.ntcGpu !== undefined &&
        !entry.residentTiles.has(job.key)
      ) {
        incoming++;
      }
    }
    this._ensureCapacityForIncoming(incoming);
    if (resetCursor) {
      decoder.resetFrameCursor();
    }
    let decoded = 0;
    let evictedAny = false;
    while (this._pendingNtcDecodes.length > 0 && decoded < MAX_NTC_TILES_PER_FRAME) {
      const job = this._pendingNtcDecodes.shift()!;
      this._pendingNtcKeys.delete(job.key);
      const entry = this._materialsBySvtIdx[job.svtIdx];
      if (
        entry === undefined ||
        !entry.alive ||
        entry.ntcGpu === undefined ||
        entry.residentTiles.has(job.key)
      ) {
        continue;
      }
      const srcMip = Math.max(0, job.mip - entry.minPtMip);
      const cm = entry.ntcGpu.header.colorMips[srcMip];
      if (cm === undefined) {
        continue;
      }
      if (job.patch === undefined && cm.latentMip < entry.ntcGpu.firstResidentLatentMip) {
        continue;
      }
      const poolSlot = this._allocatePoolSlot(this._stagedNtcSlotIndices);
      if (poolSlot === undefined) {
        continue;
      }
      const ox = poolSlot.slotX * SVT_TILE_PHYS;
      const oy = poolSlot.slotY * SVT_TILE_PHYS;
      const copyTarget = {
        albedoArray: this._physAlbedoTex,
        armArray: this._physArmTex,
        normalArray: this._physNormalTex,
        arrayLayer: 0,
        dstMipLevel: 0,
        dstX: ox,
        dstY: oy,
        wrapCoords: true,
      };
      const ok =
        job.patch !== undefined
          ? decoder.encodeDecodePatchTile(
              encoder,
              entry.ntcGpu,
              srcMip,
              job.tx * SVT_TILE_LOGIC - SVT_TILE_BORDER,
              job.ty * SVT_TILE_LOGIC - SVT_TILE_BORDER,
              SVT_TILE_PHYS,
              SVT_TILE_PHYS,
              job.patch,
              copyTarget
            )
          : decoder.encodeDecodeTile(
              encoder,
              entry.ntcGpu,
              srcMip,
              job.tx * SVT_TILE_LOGIC - SVT_TILE_BORDER,
              job.ty * SVT_TILE_LOGIC - SVT_TILE_BORDER,
              SVT_TILE_PHYS,
              SVT_TILE_PHYS,
              copyTarget
            );
      if (!ok) {
        this._pendingNtcDecodes.unshift(job);
        this._pendingNtcKeys.add(job.key);
        break;
      }
      if (poolSlot.key !== undefined) {
        const prevMat = this._materialsBySvtIdx[poolSlot.svtIdx];
        if (prevMat !== undefined) {
          if (poolSlot.mip > prevMat.ptDirtyMaxMip) {
            prevMat.ptDirtyMaxMip = poolSlot.mip;
          }
          evictedAny = true;
        }
      }
      this._stagedNtcSlotIndices.add(poolSlot.slotIndex);
      this._stagedNtcDecodes.push({ job, poolSlot });
      decoded++;
    }
    if (evictedAny) {
      this._rebuildDirtyPageTables(this._stagedNtcSlotIndices);
    }
  }

  /** Encode sparse 2x4 GPU feedback compute pass directly off VisBuffer and stage async readback every 8 frames. */
  encodeFeedbackPass(encoder: GPUCommandEncoder, inputs: SvtFeedbackPassInputs): void {
    if (
      this._destroyed ||
      this._materialsBySlot.size === 0 ||
      this._feedbackPipeline === undefined ||
      this._feedbackGroup0Layout === undefined ||
      this._feedbackGroup1Layout === undefined ||
      this._feedbackGroup3Layout === undefined ||
      this._feedbackGroup2 === undefined ||
      inputs.activeBatchCount <= 0 ||
      inputs.bankBuffers.length === 0
    ) {
      return;
    }

    this._frameCounter++;
    this._feedbackEncodedThisFrame = true;
    this._lastFeedbackEncodedMs = performance.now();
    this._writeHeaderUniform();
    this.flushUniforms();
    this._ensureFeedbackBindGroups(inputs);

    const pass = encoder.beginComputePass({ label: 'nanite.svtFeedback' });
    pass.setPipeline(this._feedbackPipeline.pipeline!);
    pass.setBindGroup(2, this._feedbackGroup2);
    pass.setBindGroup(3, this._feedbackGroup3!);
    const wgX = Math.ceil(Math.ceil(inputs.width / 2) / 8);
    const wgY = Math.ceil(Math.ceil(inputs.height / 4) / 8);
    const maxBank = Math.min(inputs.bankBuffers.length, inputs.activeBatchCount * 3, SVT_MAX_FEEDBACK_BANKS);
    for (let bankIdx = 0; bankIdx < maxBank; bankIdx++) {
      const bg = Math.floor(bankIdx / 3);
      pass.setBindGroup(0, this._feedbackGroup0!, [bg * inputs.visResolveUniformStride]);
      pass.setBindGroup(1, this._feedbackGroup1s[bankIdx]!);
      pass.dispatchWorkgroups(wgX, wgY, 1);
    }
    pass.end();

    this._encodeFeedbackReadbackCopy(encoder);
  }

  /** Commit or roll back encoder-coupled NTC tile decodes and feedback readback at FrameTransaction settlement. */
  settle(submitted: boolean): void {
    if (this._stagedNtcDecodes.length > 0) {
      if (submitted && !this._destroyed) {
        let committed = 0;
        for (const { job, poolSlot } of this._stagedNtcDecodes) {
          const entry = this._materialsBySvtIdx[job.svtIdx];
          if (entry === undefined || !entry.alive || entry.residentTiles.has(job.key)) {
            continue;
          }
          if (poolSlot.key !== undefined) {
            this._freshSlotFrames.delete(poolSlot.slotIndex);
            const prevMat = this._materialsBySvtIdx[poolSlot.svtIdx];
            if (prevMat !== undefined) {
              prevMat.residentTiles.delete(poolSlot.key);
              if (poolSlot.mip > prevMat.ptDirtyMaxMip) {
                prevMat.ptDirtyMaxMip = poolSlot.mip;
              }
            }
          }
          poolSlot.key = job.key;
          poolSlot.svtIdx = job.svtIdx;
          poolSlot.mip = job.mip;
          poolSlot.tx = job.tx;
          poolSlot.ty = job.ty;
          poolSlot.lastUsedFrame = this._frameCounter;
          entry.residentTiles.set(job.key, poolSlot.slotIndex);
          this._freshSlotFrames.set(poolSlot.slotIndex, {
            svtIdx: job.svtIdx,
            mip: job.mip,
            frame: this._frameCounter,
          });
          if (job.mip > entry.ptDirtyMaxMip) {
            entry.ptDirtyMaxMip = job.mip;
          }
          this._tileRequestCount++;
          committed++;
        }
        this._stagedNtcDecodes.length = 0;
        this._stagedNtcSlotIndices.clear();
        if (committed > 0) {
          this._rebuildDirtyPageTables();
        }
      } else {
        let restoreEvicted = false;
        for (let i = this._stagedNtcDecodes.length - 1; i >= 0; i--) {
          const { job, poolSlot } = this._stagedNtcDecodes[i]!;
          if (poolSlot.key !== undefined) {
            const prevMat = this._materialsBySvtIdx[poolSlot.svtIdx];
            if (prevMat !== undefined) {
              if (poolSlot.mip > prevMat.ptDirtyMaxMip) {
                prevMat.ptDirtyMaxMip = poolSlot.mip;
              }
              restoreEvicted = true;
            }
          }
          const entry = this._materialsBySvtIdx[job.svtIdx];
          if (
            !this._destroyed &&
            entry !== undefined &&
            entry.alive &&
            !entry.residentTiles.has(job.key) &&
            !this._pendingNtcKeys.has(job.key)
          ) {
            this._pendingNtcDecodes.unshift(job);
            this._pendingNtcKeys.add(job.key);
          }
        }
        this._stagedNtcDecodes.length = 0;
        this._stagedNtcSlotIndices.clear();
        if (restoreEvicted && !this._destroyed) {
          this._rebuildDirtyPageTables();
        }
      }
    }

    if (this._feedbackEncodedThisFrame) {
      this._feedbackEncodedThisFrame = false;
      if (!submitted && this._frameCounter > 0) {
        this._frameCounter--;
      }
    }

    this._settleFeedbackReadback(submitted);
  }

  inspectDiagnostics(): NaniteSvtDiagnostics {
    const summary = this._collectMaterialSnapshots();
    let sourceFormat: NaniteSvtSourceFormat = this._poolFormat;
    for (let i = 0; i < NANITE_SVT_MAX_MATERIALS; i++) {
      const e = this._materialsBySvtIdx[i];
      if (e !== undefined && e.alive) {
        sourceFormat = e.sourceFormat;
        break;
      }
    }

    return {
      heatmapOverlay: this._heatmapOverlay,
      paused: this._paused,
      poolFormat: this._poolFormat,
      sourceFormat,
      virtualDimension: summary.maxVirtualDim,
      tailDimension: this._tailTargetDim,
      poolSlotsUsed: summary.usedSlots,
      poolSlotsAllocated: this._poolSlots.length,
      poolSlotsMax: SVT_MAX_SLOTS,
      poolAtlasDim: this._poolAtlasDim,
      tailLayers: this._tailLayers,
      hotLockedSlots: this._hotLockedSlots,
      vtMipBias: Number(this._vtMipBias.toFixed(2)),
      tiles8k: summary.total8k,
      tiles4k: summary.total4k,
      tiles2k: summary.total2k,
      tiles1k: summary.total1k,
      tiles512: summary.total512,
      ...(this._maxPtMip >= 5 ? { tiles256: summary.total256 } : {}),
      totalVirtualTiles8k: summary.materials.reduce(
        (s, m) => s + ((m.virtualDimension ?? 4096) >= 8192 ? 4096 : 0),
        0
      ),
      totalVirtualTiles4k: summary.materials.length * 1024,
      tileRequestCount: this._tileRequestCount,
      materials: summary.materials,
    };
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._clearPendingUploads();
    this._pendingFetchQueue.length = 0;
    this._pendingNtcDecodes.length = 0;
    this._pendingNtcKeys.clear();
    this._stagedNtcDecodes.length = 0;
    this._stagedNtcSlotIndices.clear();
    this._tileFailureCounts.clear();
    this._tileCooldownUntilMs.clear();
    if (this._feedbackPipeline !== undefined) {
      this._backend.pipelineCompiler.release(this._feedbackPipeline);
      this._feedbackPipeline = undefined;
    }
    if (this._feedbackModule !== undefined) {
      this._backend.shaderCompiler.release(this._feedbackModule);
      this._feedbackModule = undefined;
    }
    this._feedbackBankUniformBuffer?.destroy();
    this._feedbackBankUniformBuffer = undefined;
    this._feedbackDummyStyleBuffer?.destroy();
    this._feedbackDummyStyleBuffer = undefined;
    this._destroyBaseResources();
  }

  // --- Shared base hooks ---

  protected override _onPoolOrTailTexturesRecreated(): void {
    this._resolveBindGroup = this._buildResolveBindGroup();
  }

  protected override _hasPendingWorkBlockingShrink(): boolean {
    return (
      this._pendingUploads.length > 0 ||
      this._pendingNtcDecodes.length > 0 ||
      this._stagedNtcDecodes.length > 0
    );
  }

  protected override _getExcludedPoolSlots(): ReadonlySet<number> | undefined {
    return this._stagedNtcSlotIndices.size > 0 ? this._stagedNtcSlotIndices : undefined;
  }

  protected override _canShrinkPhysicalPoolNow(): boolean {
    return this._stagedNtcDecodes.length === 0;
  }

  protected override _onFeedbackDataReady(data: Uint32Array, activeMaterialLimit: number): void {
    this._processFeedbackCounts(data, activeMaterialLimit);
  }

  // --- Nanite-specific feedback routing, NTC / BC7 tile fetch, and bind group helpers ---

  private _processFeedbackCounts(counts: Uint32Array, activeMaterialLimit = NANITE_SVT_MAX_MATERIALS): void {
    const nowMs = performance.now();
    const res = this._decodeFeedbackAndUpdateBias(counts, activeMaterialLimit, {
      isTilePendingOrQueued: (key) =>
        this._inFlightKeys.has(key) ||
        this._queuedUploadKeys.has(key) ||
        this._pendingNtcKeys.has(key) ||
        this._isTileInCooldown(key, nowMs),
      flushBiasImmediately: false,
    });
    if (res === undefined) {
      return;
    }
    if (this._paused || res.biasJustBumped || res.missing.length === 0) {
      this._pendingFetchQueue.length = 0;
      return;
    }

    res.missing.sort((a, b) => b.weight - a.weight);
    const nextFetchQueue: {
      readonly svtIdx: number;
      readonly mip: number;
      readonly tx: number;
      readonly ty: number;
      readonly key: number;
    }[] = [];

    for (const req of res.missing) {
      const entry = this._materialsBySvtIdx[req.svtIdx];
      if (entry === undefined || !entry.alive) {
        continue;
      }
      if (entry.sourceFormat === 'ntc-decode') {
        if (entry.ntcGpu === undefined) {
          continue;
        }
        if (entry.tileUrlTemplate === undefined) {
          const srcMip = Math.max(0, req.mip - entry.minPtMip);
          const cm = entry.ntcGpu.header.colorMips[srcMip];
          if (cm === undefined) {
            continue;
          }
          if (cm.latentMip < entry.ntcGpu.firstResidentLatentMip) {
            if (!entry.ntcHighResRequested) {
              entry.ntcHighResRequested = true;
              entry.onNeedNtcHighRes?.();
            }
            continue;
          }
          if (!this._pendingNtcKeys.has(req.key)) {
            this._pendingNtcKeys.add(req.key);
            this._pendingNtcDecodes.push({
              svtIdx: req.svtIdx,
              mip: req.mip,
              tx: req.tx,
              ty: req.ty,
              key: req.key,
            });
          }
          continue;
        }
      }
      nextFetchQueue.push({
        svtIdx: req.svtIdx,
        mip: req.mip,
        tx: req.tx,
        ty: req.ty,
        key: req.key,
      });
    }
    this._pendingFetchQueue = nextFetchQueue;
    this._pumpFetchQueue();
  }

  private _pumpFetchQueue(): void {
    if (this._destroyed || this._paused) {
      return;
    }
    const nowMs = performance.now();
    while (this._activeFetches < SVT_MAX_CONCURRENT_TILE_FETCHES && this._pendingFetchQueue.length > 0) {
      const req = this._pendingFetchQueue.shift()!;
      const entry = this._materialsBySvtIdx[req.svtIdx];
      if (
        entry === undefined ||
        !entry.alive ||
        entry.tileUrlTemplate === undefined ||
        entry.residentTiles.has(req.key) ||
        this._inFlightKeys.has(req.key) ||
        this._queuedUploadKeys.has(req.key) ||
        this._pendingNtcKeys.has(req.key) ||
        this._isTileInCooldown(req.key, nowMs)
      ) {
        continue;
      }
      this._launchTileFetch(req.svtIdx, req.mip, req.tx, req.ty, req.key);
    }
  }

  private _launchTileFetch(svtIdx: number, mip: number, tx: number, ty: number, key: number): void {
    const entry = this._materialsBySvtIdx[svtIdx];
    if (entry === undefined || !entry.alive || this._destroyed || entry.tileUrlTemplate === undefined) {
      return;
    }
    const srcMip = Math.max(0, mip - entry.minPtMip);
    const url = entry.tileUrlTemplate
      .replace('{mip}', String(srcMip))
      .replace('{tx}', String(tx))
      .replace('{ty}', String(ty));

    this._inFlightKeys.add(key);
    this._activeFetches++;
    this._tileRequestCount++;

    const shortMat = entry.name.replace(/^modular_factory_facade_|^modular_fort_01_|^Camera_01_/, '');
    const tierTag =
      mip === 0 ? '8K' : mip === 1 ? '4K' : mip === 2 ? '2K' : mip === 3 ? '1K' : mip === 4 ? '512' : '256';
    const fmtTag =
      entry.sourceFormat === 'ntc-decode' ? 'NTC' : entry.sourceFormat === 'rgba8' ? 'WebP' : 'BC7';
    const expectedBytes =
      entry.sourceFormat === 'ntc-decode'
        ? srcMip <= 1
          ? 9752
          : srcMip === 2
            ? 37208
            : srcMip === 3
              ? 37208
              : 142046
        : entry.sourceFormat === 'rgba8'
          ? 18000
          : SVT_TILE_BC_PACKET_BYTES;
    const dlId = this._downloadMonitor?.begin(
      `SVT ${fmtTag} · ${shortMat} ${tierTag} [${tx},${ty}]`,
      'svt-tile',
      expectedBytes
    );
    const onProgress =
      dlId !== undefined
        ? (loadedBytes: number, totalBytes: number): void => {
            this._downloadMonitor?.progress(dlId, loadedBytes, totalBytes);
          }
        : undefined;

    void (async () => {
      let fromCache = false;
      let loadedBytes = 0;
      let ok = false;
      try {
        const signal = entry.controller.signal;
        const cacheKey =
          entry.cacheBinding === undefined
            ? undefined
            : url.length <= 256
              ? url
              : buildBoundedCacheKey(`svt:${entry.sourceFormat}:${entry.name}`, `:${mip}:${tx}:${ty}`);
        const { buffer: buf, fromCache: hit } = await fetchCachedBytes({
          resources: this._resources,
          cacheBinding: entry.cacheBinding,
          url,
          cacheKey,
          signal,
          priority: 20,
          onProgress,
        });
        if (hit) {
          this._cachedHits++;
          fromCache = true;
        } else {
          this._networkFetches++;
        }
        if (this._destroyed || !entry.alive || signal.aborted) {
          return;
        }
        loadedBytes = buf.byteLength;
        if (entry.sourceFormat === 'ntc-decode') {
          const patch = parseNtcTilePatchPacket(buf);
          ok = true;
          this._clearTileFailure(key);
          this._downloadedBytes += buf.byteLength;
          if (!this._pendingNtcKeys.has(key)) {
            this._pendingNtcKeys.add(key);
            this._pendingNtcDecodes.push({ svtIdx, mip, tx, ty, key, patch });
          }
          return;
        }
        if (entry.sourceFormat === 'rgba8') {
          if (buf.byteLength < 12) {
            this._recordTileFailure(key, true);
            return;
          }
          const hdr = new DataView(buf, 0, 12);
          const dLen = hdr.getUint32(0, true);
          const aLen = hdr.getUint32(4, true);
          const nLen = hdr.getUint32(8, true);
          if (12 + dLen + aLen + nLen > buf.byteLength) {
            this._recordTileFailure(key, true);
            return;
          }
          const dOff = 12;
          const aOff = dOff + dLen;
          const nOff = aOff + aLen;
          const [diff, arm, nor] = await Promise.all([
            createImageBitmap(new Blob([new Uint8Array(buf, dOff, dLen)], { type: 'image/webp' })),
            createImageBitmap(new Blob([new Uint8Array(buf, aOff, aLen)], { type: 'image/webp' })),
            createImageBitmap(new Blob([new Uint8Array(buf, nOff, nLen)], { type: 'image/webp' })),
          ]);
          if (this._destroyed || !entry.alive || signal.aborted) {
            diff.close();
            arm.close();
            nor.close();
            return;
          }
          ok = true;
          this._clearTileFailure(key);
          this._downloadedBytes += buf.byteLength;
          this._queuedUploadKeys.add(key);
          this._pendingUploads.push({ kind: 'image', svtIdx, mip, tx, ty, key, diff, arm, nor });
          return;
        }
        if (buf.byteLength < SVT_TILE_BC_PACKET_BYTES) {
          this._recordTileFailure(key, true);
          return;
        }
        ok = true;
        this._clearTileFailure(key);
        this._downloadedBytes += buf.byteLength;
        this._queuedUploadKeys.add(key);
        this._pendingUploads.push({
          kind: 'bc',
          svtIdx,
          mip,
          tx,
          ty,
          key,
          data: new Uint8Array(buf, 0, SVT_TILE_BC_PACKET_BYTES),
        });
      } catch (error) {
        const isCancel =
          this._destroyed || !entry.alive || entry.controller.signal.aborted || isAbortError(error);
        if (!isCancel) {
          this._recordTileFailure(key, isPermanentHttpFailure(error));
        }
      } finally {
        if (dlId !== undefined) {
          this._downloadMonitor?.finish(dlId, loadedBytes, fromCache, ok);
        }
        this._inFlightKeys.delete(key);
        this._activeFetches = Math.max(0, this._activeFetches - 1);
        this._pumpFetchQueue();
      }
    })();
  }

  private _isTileInCooldown(key: number, nowMs: number): boolean {
    const until = this._tileCooldownUntilMs.get(key);
    return until !== undefined && nowMs < until;
  }

  private _clearTileFailure(key: number): void {
    this._tileFailureCounts.delete(key);
    this._tileCooldownUntilMs.delete(key);
  }

  private _recordTileFailure(key: number, permanent: boolean): void {
    if (permanent) {
      this._tileFailureCounts.delete(key);
      this._tileCooldownUntilMs.set(key, Number.POSITIVE_INFINITY);
      return;
    }
    const fails = (this._tileFailureCounts.get(key) ?? 0) + 1;
    this._tileFailureCounts.set(key, fails);
    if (fails >= SVT_MAX_TILE_FAILURES) {
      this._tileCooldownUntilMs.set(key, Number.POSITIVE_INFINITY);
    } else {
      const backoffMs = SVT_TILE_RETRY_BACKOFF_BASE_MS * 2 ** (fails - 1);
      this._tileCooldownUntilMs.set(key, performance.now() + backoffMs);
    }
  }

  private _clearTileFailureStateForSvtIdx(svtIdx: number): void {
    for (const key of this._tileFailureCounts.keys()) {
      if (((key >>> 15) & 0xf) === svtIdx) {
        this._tileFailureCounts.delete(key);
      }
    }
    for (const key of this._tileCooldownUntilMs.keys()) {
      if (((key >>> 15) & 0xf) === svtIdx) {
        this._tileCooldownUntilMs.delete(key);
      }
    }
  }

  private _clearPendingUploads(): void {
    for (const job of this._pendingUploads) {
      if (job.kind === 'image') {
        job.diff.close();
        job.arm.close();
        job.nor.close();
      }
    }
    this._pendingUploads.length = 0;
    this._queuedUploadKeys.clear();
  }

  private _ensureFeedbackBindGroups(inputs: SvtFeedbackPassInputs): void {
    const device = this._backend.device;
    const k = this._feedbackGroup0Key;
    if (
      k === undefined ||
      k.uniform !== inputs.visResolveUniformBuffer ||
      k.visView !== inputs.visBufferView ||
      k.binnedRefs !== inputs.binnedRefsBuffer ||
      k.clusterDir !== inputs.clusterDirectoryBuffer ||
      k.instances !== inputs.instancesBuffer ||
      k.transforms !== inputs.transformsBuffer
    ) {
      this._feedbackGroup0 = device.createBindGroup({
        label: 'nanite svt feedback g0',
        layout: this._feedbackGroup0Layout!.layout,
        entries: [
          {
            binding: 0,
            resource: { buffer: inputs.visResolveUniformBuffer, offset: 0, size: 320 },
          },
          { binding: 1, resource: inputs.visBufferView },
          { binding: 2, resource: { buffer: inputs.binnedRefsBuffer } },
          { binding: 3, resource: { buffer: inputs.clusterDirectoryBuffer } },
          { binding: 4, resource: { buffer: inputs.instancesBuffer } },
          { binding: 5, resource: { buffer: inputs.transformsBuffer } },
        ],
      });
      this._feedbackGroup0Key = {
        uniform: inputs.visResolveUniformBuffer,
        visView: inputs.visBufferView,
        binnedRefs: inputs.binnedRefsBuffer,
        clusterDir: inputs.clusterDirectoryBuffer,
        instances: inputs.instancesBuffer,
        transforms: inputs.transformsBuffer,
      };
    }

    const bankCount = Math.min(inputs.bankBuffers.length, SVT_MAX_FEEDBACK_BANKS);
    let banksSame =
      this._feedbackBankBuffers.length === bankCount && this._feedbackGroup1s.length === bankCount;
    for (let i = 0; banksSame && i < bankCount; i++) {
      banksSame = this._feedbackBankBuffers[i] === inputs.bankBuffers[i];
    }
    if (!banksSame) {
      const groups: GPUBindGroup[] = [];
      const cachedBanks: GPUBuffer[] = [];
      for (let b = 0; b < bankCount; b++) {
        const bankBuf = inputs.bankBuffers[b]!;
        cachedBanks.push(bankBuf);
        groups.push(
          device.createBindGroup({
            label: `nanite svt feedback g1 bank ${b}`,
            layout: this._feedbackGroup1Layout!.layout,
            entries: [
              {
                binding: 0,
                resource: { buffer: this._feedbackBankUniformBuffer!, offset: b * 256, size: 16 },
              },
              { binding: 1, resource: { buffer: bankBuf } },
            ],
          })
        );
      }
      this._feedbackGroup1s = groups;
      this._feedbackBankBuffers = cachedBanks;
    }

    const styleBuf = inputs.featureStyleBuffer ?? this._feedbackDummyStyleBuffer!;
    if (this._feedbackGroup3 === undefined || this._feedbackCachedStyleBuffer !== styleBuf) {
      this._feedbackGroup3 = device.createBindGroup({
        label: 'nanite svt feedback g3 style',
        layout: this._feedbackGroup3Layout!.layout,
        entries: [{ binding: 0, resource: { buffer: styleBuf } }],
      });
      this._feedbackCachedStyleBuffer = styleBuf;
    }
  }

  private _buildResolveBindGroup(): GPUBindGroup {
    return this._backend.device.createBindGroup({
      label: `nanite svt resolve bind group (${this._poolAtlasDim}x${this._tailLayers})`,
      layout: this.resolveBindGroupLayout.layout,
      entries: [
        { binding: 0, resource: { buffer: this._uniformBuffer, offset: 0, size: SVT_UNIFORM_BYTES } },
        { binding: 1, resource: this._tailSampler },
        { binding: 2, resource: this._physSampler },
        {
          binding: 3,
          resource: this._pageTableTex.createView({
            dimension: '2d-array',
            baseMipLevel: 0,
            mipLevelCount: SVT_PT_MIP_LEVELS,
            baseArrayLayer: 0,
            arrayLayerCount: NANITE_SVT_MAX_MATERIALS,
          }),
        },
        { binding: 4, resource: this._physAlbedoTex.createView({ dimension: '2d' }) },
        { binding: 5, resource: this._physArmTex.createView({ dimension: '2d' }) },
        { binding: 6, resource: this._physNormalTex.createView({ dimension: '2d' }) },
        { binding: 7, resource: this._tailAlbedoTex.createView({ dimension: '2d-array' }) },
        { binding: 8, resource: this._tailArmTex.createView({ dimension: '2d-array' }) },
        { binding: 9, resource: this._tailNormalTex.createView({ dimension: '2d-array' }) },
      ],
    });
  }

  private _writeMaterialUniform(entry: NaniteSvtMaterialEntry): void {
    if (entry.slot < 0 || entry.slot >= NANITE_SVT_UNIFORM_SLOTS) {
      return;
    }
    const w = SVT_UNIFORM_HEADER_WORDS + entry.slot * SVT_MATERIAL_RECORD_WORDS;
    const f = this._uniformF32;
    const u = this._uniformU32;

    f[w + 0] = entry.baseColorFactor[0];
    f[w + 1] = entry.baseColorFactor[1];
    f[w + 2] = entry.baseColorFactor[2];
    f[w + 3] = entry.baseColorFactor[3];

    f[w + 4] = entry.roughnessFactor;
    f[w + 5] = entry.metallicFactor;
    f[w + 6] = 0;
    f[w + 7] = 0;

    f[w + 8] = entry.uvScaleOffset[0];
    f[w + 9] = entry.uvScaleOffset[1];
    f[w + 10] = entry.uvScaleOffset[2];
    f[w + 11] = entry.uvScaleOffset[3];

    let flags = SVT_FLAG_HAS_SVT;
    if (entry.ready) {
      flags |= SVT_FLAG_READY;
    }
    if (this._formats.isTwoChannelNormal) {
      flags |= SVT_FLAG_BC5_NORMAL;
    }
    if (entry.doubleSided) {
      flags |= SVT_FLAG_DOUBLE_SIDED;
    }
    flags |= (entry.texCoord & 3) << 8;
    if (entry.alphaMask) {
      flags |= NANITE_SVT_FLAG_ALPHA_MASK;
      flags |= (Math.round(entry.alphaCutoff * 255) & 0xff) << 16;
    }
    u[w + 12] = entry.svtIdx >>> 0;
    u[w + 13] = entry.svtIdx >>> 0;
    u[w + 14] = flags >>> 0;
    u[w + 15] = entry.virtualDimension >>> 0;
    this._markMaterialSlotDirty(entry.slot);
  }
}
