import type { DecodedTexturePayload } from '../../../../shared/textures/DecodedTexturePayload.js';
import {
  SVT_MAX_MATERIALS,
  SVT_MAX_SLOTS,
  SVT_PT_MIP_LEVELS,
  SVT_TAIL_DIM,
  SVT_TILE_BC_CHANNEL_BYTES,
  SVT_TILE_BC_PACKET_BYTES,
  SVT_TILE_PHYS,
  resolveSvtTileUrl,
  svtMaxPtMipForTail,
  svtTailMipCount,
  type SvtControlOptions,
  type SvtDiagnostics,
  type SvtPoolFormat,
  type SvtTailDimension,
  type SvtTileCodec,
} from '../../../../shared/textures/SvtTypes.js';
import { computeTextureMipLayout } from '../../../../shared/textures/TextureFormat.js';
import type { WebGPUBackend } from '../../WebGPUBackend.js';
import type { BindGroupLayoutRecord } from '../../shaders/BindGroupLayoutCache.js';
import type { CacheBinding } from '../../../resources/CacheByteClient.js';
import { fetchCachedBytes, fetchCachedImageBitmap } from '../../../resources/fetchCachedBytes.js';
import type { ResourceClient } from '../../../resources/ResourceClient.js';
import { TextureMipmapGenerator } from '../TextureMipmapGenerator.js';
import {
  SVT_DUMMY_DIM,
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
  describeSvtPoolFormats,
  type SvtMaterialEntryBase,
  type SvtPoolBaseGpuResources,
  type SvtSlotRecord,
  type SvtWantedTile,
} from './SvtPoolBankBase.js';

export { SVT_UNIFORM_BYTES } from './SvtPoolBankBase.js';

const STAGE_FRAGMENT = 2;

type SvtPendingUpload =
  | {
      readonly kind: 'packedBc';
      readonly svtIdx: number;
      readonly mip: number;
      readonly tx: number;
      readonly ty: number;
      readonly key: number;
      readonly data: Uint8Array;
    }
  | {
      readonly kind: 'decodedChannels';
      readonly svtIdx: number;
      readonly mip: number;
      readonly tx: number;
      readonly ty: number;
      readonly key: number;
      readonly albedo: DecodedTexturePayload;
      readonly arm: DecodedTexturePayload;
      readonly normal: DecodedTexturePayload;
    }
  | {
      readonly kind: 'bitmaps';
      readonly svtIdx: number;
      readonly mip: number;
      readonly tx: number;
      readonly ty: number;
      readonly key: number;
      readonly diff: ImageBitmap;
      readonly arm: ImageBitmap;
      readonly nor: ImageBitmap;
    };

export interface RegisterSvtMaterialParams {
  readonly slot: number;
  readonly name: string;
  readonly tileCodec: SvtTileCodec;
  readonly virtualDimension?: 4096 | 8192;
  readonly baseColorFactor: readonly [number, number, number, number];
  readonly roughnessFactor: number;
  readonly metallicFactor: number;
  readonly doubleSided: boolean;
  readonly uvScaleOffset?: readonly [number, number, number, number];
  readonly tileUrlTemplate?: string | undefined;
  readonly cacheBinding?: CacheBinding | undefined;
}

interface SvtMaterialEntry extends SvtMaterialEntryBase {
  readonly tileCodec: SvtTileCodec;
}

/**
 * Forward-rendering Streaming Virtual Texture (SVT) bank for glTF PBR models.
 * Extends `SvtPoolBankBase` with multi-codec tile decoding (`image`, `dds`, `dds-zstd`, `ktx2-raw`, `ktx2-basisu`),
 * runtime pool-format/tail-dimension switching, and the forward PBR fragment bind group.
 */
export class SvtTextureBank extends SvtPoolBankBase<SvtMaterialEntry, SvtPoolFormat> {
  readonly forwardLayout: BindGroupLayoutRecord;

  private readonly _mipmapGenerator: TextureMipmapGenerator;
  private _forwardBindGroup: GPUBindGroup;
  private _framePreparedThisFrame = false;

  private readonly _pendingUploads: SvtPendingUpload[] = [];
  private _pendingFetchQueue: SvtWantedTile[] = [];
  private _tileUploadCount = 0;
  private _tileEvictionCount = 0;

  private constructor(
    backend: WebGPUBackend,
    resources: ResourceClient,
    poolFormat: SvtPoolFormat,
    tailDim: SvtTailDimension,
    forwardLayout: BindGroupLayoutRecord,
    mipmapGenerator: TextureMipmapGenerator,
    gpu: SvtPoolBaseGpuResources
  ) {
    super(backend, resources, poolFormat, tailDim, 'svt', false, gpu);
    this.forwardLayout = forwardLayout;
    this._mipmapGenerator = mipmapGenerator;
    this._forwardBindGroup = this._buildForwardBindGroup();
    this._writeHeaderUniform();
    this.flushUniforms();
  }

  static async create(
    backend: WebGPUBackend,
    resources: ResourceClient,
    poolFormat: SvtPoolFormat = 'bc7-bc5',
    tailDim: SvtTailDimension = SVT_TAIL_DIM
  ): Promise<SvtTextureBank> {
    const mipmapGenerator = new TextureMipmapGenerator(backend);
    const forwardLayout = await backend.bindGroupLayouts.getOrCreate({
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
        { binding: 10, visibility: STAGE_FRAGMENT, buffer: { type: 'storage' } },
      ],
    });

    const gpu = createSvtPoolBaseResources(backend.device, poolFormat, {
      labelPrefix: 'svt',
      pageTableLabel: 'svt.pageTable 64x64x16',
      readbackLabelPrefix: 'svt.readback.',
      physMaxAnisotropy: 4,
    });

    return new SvtTextureBank(backend, resources, poolFormat, tailDim, forwardLayout, mipmapGenerator, gpu);
  }

  setTailDimension(nextTailDim: SvtTailDimension): void {
    if (this._destroyed || nextTailDim === this._tailTargetDim) {
      return;
    }
    this._tailTargetDim = nextTailDim;
    this._tailTargetMips = svtTailMipCount(nextTailDim);
    this._maxPtMip = svtMaxPtMipForTail(nextTailDim);
    if (this._materialsBySlot.size === 0 && (this._tailDim !== SVT_DUMMY_DIM || this._tailLayers !== 1)) {
      this._resizeTailArrays(SVT_DUMMY_DIM, 1);
    }
    this._writeHeaderUniform();
    this.flushUniforms();
  }

  get forwardBindGroup(): GPUBindGroup {
    return this._forwardBindGroup;
  }

  /** Switch the physical pool & tail GPU format when switching between hardware-compressed and RGBA8 modes. */
  setPoolFormat(nextFormat: SvtPoolFormat): void {
    if (this._destroyed || nextFormat === this._poolFormat) {
      return;
    }
    this._clearPendingUploads();
    this._pendingFetchQueue.length = 0;
    this._inFlightKeys.clear();
    this._freshSlotFrames.clear();
    this._poolFormat = nextFormat;
    this._formats = describeSvtPoolFormats(nextFormat);

    const oldPhys = [this._physAlbedoTex, this._physArmTex, this._physNormalTex];
    const oldTail = [this._tailAlbedoTex, this._tailArmTex, this._tailNormalTex];
    const phys = this._createPhysTextures(SVT_DUMMY_DIM);
    this._physAlbedoTex = phys.albedo;
    this._physArmTex = phys.arm;
    this._physNormalTex = phys.normal;
    this._poolSlots = [];
    this._poolSlotsPerRow = 0;
    this._poolAtlasDim = SVT_DUMMY_DIM;

    const tail = this._createTailTextures(SVT_DUMMY_DIM, 1, 1);
    this._tailAlbedoTex = tail.albedo;
    this._tailArmTex = tail.arm;
    this._tailNormalTex = tail.normal;
    this._tailDim = SVT_DUMMY_DIM;
    this._tailMipCount = 1;
    this._tailLayers = 1;

    for (const entry of this._materialsBySlot.values()) {
      entry.residentTiles.clear();
      entry.ptDirtyMaxMip = this._maxPtMip;
      entry.ready = false;
      this._writeMaterialUniform(entry);
    }
    this._rebuildDirtyPageTables();
    this._forwardBindGroup = this._buildForwardBindGroup();
    this._writeHeaderUniform();
    this.flushUniforms();

    for (const t of [...oldPhys, ...oldTail]) {
      t.destroy();
    }
  }

  configure(options: SvtControlOptions): void {
    if (this._destroyed) {
      return;
    }
    if (options.heatmapOverlay !== undefined) {
      this._heatmapOverlay = options.heatmapOverlay;
      this._writeHeaderUniform();
      this.flushUniforms();
    }
    if (options.paused !== undefined) {
      this._paused = options.paused;
      if (this._paused) {
        this._pendingFetchQueue.length = 0;
      }
    }
    if (options.clearPool === true) {
      this.clearPhysicalPool();
    }
  }

  clearPhysicalPool(): void {
    this._clearPhysicalPoolBase(() => {
      this._clearPendingUploads();
      this._pendingFetchQueue.length = 0;
    });
  }

  registerMaterial(params: RegisterSvtMaterialParams): number {
    const svtIdx = this._allocateSvtIndex(params.slot, 'SvtTextureBank');
    const entry: SvtMaterialEntry = {
      ...this._createBaseMaterialFields({ ...params, svtIdx }),
      tileCodec: params.tileCodec,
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

  unregisterMaterial(slot: number): void {
    this._unregisterMaterialBase(slot, false, () => {
      this._tileUploadCount = 0;
      this._tileEvictionCount = 0;
    });
  }

  /**
   * Upload the guaranteed resident tail for a registered SVT material, routing DDS / `.dds.zst` /
   * KTX2 Raw / KTX2 BasisU through Resource Worker `decodeTexture` and WebP / JPEG / PNG through
   * `createImageBitmap` + GPU `TextureMipmapGenerator`.
   */
  async loadMaterialTail(params: {
    readonly slot: number;
    readonly albedoUrl: string;
    readonly armUrl: string;
    readonly normalUrl: string;
    readonly signal: AbortSignal;
  }): Promise<void> {
    const entry = this._materialsBySlot.get(params.slot);
    if (entry === undefined || !entry.alive || this._destroyed) {
      return;
    }
    const signal = params.signal;
    signal.throwIfAborted();

    if (entry.tileCodec === 'image') {
      if (this._poolFormat !== 'rgba8') {
        throw new Error(
          `SVT image material "${entry.name}" requires rgba8 pool format, but bank is "${this._poolFormat}".`
        );
      }
      const [diffBmp, armBmp, norBmp] = await Promise.all([
        this._fetchImageBitmap(params.albedoUrl, entry.cacheBinding, signal),
        this._fetchImageBitmap(params.armUrl, entry.cacheBinding, signal),
        this._fetchImageBitmap(params.normalUrl, entry.cacheBinding, signal),
      ]);
      try {
        signal.throwIfAborted();
        if (!entry.alive || this._destroyed) {
          return;
        }
        await this._uploadBitmapTailChannel(diffBmp, 'albedo', entry, true, signal);
        await this._uploadBitmapTailChannel(armBmp, 'arm', entry, false, signal);
        await this._uploadBitmapTailChannel(norBmp, 'normal', entry, false, signal);
      } finally {
        diffBmp.close();
        armBmp.close();
        norBmp.close();
      }
    } else {
      const caps = this._deviceCapsForPool();
      const [albedoP, armP, normalP] = await Promise.all([
        this._decodeTextureUrl(params.albedoUrl, caps, 'color', true, entry.cacheBinding, signal),
        this._decodeTextureUrl(params.armUrl, caps, 'linear', false, entry.cacheBinding, signal),
        this._decodeTextureUrl(params.normalUrl, caps, 'normal', false, entry.cacheBinding, signal),
      ]);
      signal.throwIfAborted();
      if (!entry.alive || this._destroyed) {
        return;
      }
      this._uploadDecodedTailChannel(albedoP, this._tailAlbedoTex, entry.svtIdx);
      this._uploadDecodedTailChannel(armP, this._tailArmTex, entry.svtIdx);
      this._uploadDecodedTailChannel(normalP, this._tailNormalTex, entry.svtIdx);
    }

    entry.ready = true;
    this._writeMaterialUniform(entry);
    this.flushUniforms();
  }

  /** Advance frame serial, expire 1-frame fresh tile flags, flush pending tile uploads, and check shrink hysteresis. */
  prepareFrame(): void {
    if (this._destroyed || this._materialsBySlot.size === 0) {
      return;
    }
    this._frameCounter++;
    this._framePreparedThisFrame = true;
    const clearedFresh = this._expireFreshSlotFrames();
    const uploaded = this._drainPendingUploads();
    if (clearedFresh && uploaded === 0) {
      this._rebuildDirtyPageTables();
    }
    this._maybeShrinkPhysicalPool(performance.now());
    this._writeHeaderUniform();
    this.flushUniforms();
  }

  /** Schedule periodic ping-pong async feedback readback every 8 frames (full 2x4 staggered coverage). */
  encodeFeedbackReadback(encoder: GPUCommandEncoder): void {
    if (this._destroyed || this._materialsBySlot.size === 0) {
      return;
    }
    this._feedbackEncodedThisFrame = true;
    this._lastFeedbackEncodedMs = performance.now();
    this._encodeFeedbackReadbackCopy(encoder);
  }

  settle(submitted: boolean): void {
    this._feedbackEncodedThisFrame = false;
    if (this._framePreparedThisFrame) {
      this._framePreparedThisFrame = false;
      if (!submitted && this._frameCounter > 0) {
        this._frameCounter--;
      }
    }
    this._settleFeedbackReadback(submitted);
  }

  inspectDiagnostics(): SvtDiagnostics {
    const summary = this._collectMaterialSnapshots();
    let tileCodec: SvtTileCodec = this._poolFormat === 'rgba8' ? 'image' : 'dds-zstd';
    for (let i = 0; i < SVT_MAX_MATERIALS; i++) {
      const entry = this._materialsBySvtIdx[i];
      if (entry !== undefined && entry.alive) {
        tileCodec = entry.tileCodec;
      }
    }

    const poolBytes = this._computePoolBytes();
    const tailBytes = this._computeTailBytes();
    const totalGpuBytes = this.gpuBytes;
    return {
      heatmapOverlay: this._heatmapOverlay,
      paused: this._paused,
      poolFormat: this._poolFormat,
      tileCodec,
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
      tileRequests: this._tileRequestCount,
      tileUploads: this._tileUploadCount,
      tileEvictions: this._tileEvictionCount,
      poolGrowCount: this._poolGrowCount,
      poolShrinkCount: this._poolShrinkCount,
      poolBytes,
      tailBytes,
      totalGpuBytes,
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
    this._mipmapGenerator.destroy();
    this._destroyBaseResources();
  }

  // --- Shared base hooks ---

  protected override _onPoolOrTailTexturesRecreated(): void {
    this._forwardBindGroup = this._buildForwardBindGroup();
  }

  protected override _hasPendingWorkBlockingShrink(): boolean {
    return this._pendingUploads.length > 0;
  }

  protected override _onFeedbackDataReady(data: Uint32Array, activeMaterialLimit: number): void {
    this._processFeedbackData(data, activeMaterialLimit);
  }

  // --- glTF-specific codec, tail, fetch & upload helpers ---

  private _deviceCapsForPool(): { readonly bc: boolean; readonly astc: boolean; readonly etc2: boolean } {
    return {
      bc: this._poolFormat === 'bc7-bc5',
      astc: this._poolFormat === 'astc',
      etc2: this._poolFormat === 'etc2',
    };
  }

  private async _decodeTextureUrl(
    url: string,
    caps: { readonly bc: boolean; readonly astc: boolean; readonly etc2: boolean },
    usage: 'color' | 'linear' | 'normal',
    srgbHint: boolean,
    cacheBinding: CacheBinding | undefined,
    signal: AbortSignal
  ): Promise<DecodedTexturePayload> {
    if (cacheBinding !== undefined) {
      const { buffer: bytes } = await fetchCachedBytes({
        resources: this._resources,
        cacheBinding,
        url,
        signal,
        priority: 15,
      });
      signal.throwIfAborted();
      const decOp = this._resources.decodeTexture({ bytes, caps, usage, srgbHint }, signal, 15);
      return await decOp.promise;
    }
    const decOp = this._resources.decodeTexture({ url, caps, usage, srgbHint }, signal, 15);
    return await decOp.promise;
  }

  private async _fetchImageBitmap(
    url: string,
    cacheBinding: CacheBinding | undefined,
    signal: AbortSignal
  ): Promise<ImageBitmap> {
    const { bitmap } = await fetchCachedImageBitmap({
      resources: this._resources,
      cacheBinding,
      url,
      signal,
      priority: 15,
    });
    return bitmap;
  }

  private async _fetchArrayBuffer(
    url: string,
    cacheBinding: CacheBinding | undefined,
    signal: AbortSignal
  ): Promise<ArrayBuffer> {
    const { buffer } = await fetchCachedBytes({
      resources: this._resources,
      cacheBinding,
      url,
      signal,
      priority: 15,
    });
    return buffer;
  }

  private async _uploadBitmapTailChannel(
    bitmap: ImageBitmap,
    channel: 'albedo' | 'arm' | 'normal',
    entry: SvtMaterialEntry,
    srgb: boolean,
    signal: AbortSignal
  ): Promise<void> {
    const srcDim = Math.max(4, bitmap.width | 0);
    const tailDim = this._tailTargetDim;
    const srcMipCount = Math.floor(Math.log2(srcDim)) + 1;
    const format: GPUTextureFormat = srgb ? 'rgba8unorm-srgb' : 'rgba8unorm';
    const layer = entry.svtIdx;
    const tmp = this._backend.createTextureResource({
      label: `svt.tail.tmp.${layer}`,
      size: { width: srcDim, height: srcDim, depthOrArrayLayers: 1 },
      mipLevelCount: srcMipCount,
      format,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });
    try {
      this._backend.device.queue.copyExternalImageToTexture(
        { source: bitmap },
        { texture: tmp, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
        { width: srcDim, height: srcDim }
      );
      if (srcMipCount > 1) {
        const prepared = await this._mipmapGenerator.prepare({ texture: tmp, signal });
        try {
          if (
            this._destroyed ||
            !entry.alive ||
            signal.aborted ||
            layer >= this._tailLayers ||
            this._tailDim < tailDim
          ) {
            return;
          }
          const dstTex =
            channel === 'albedo'
              ? this._tailAlbedoTex
              : channel === 'arm'
                ? this._tailArmTex
                : this._tailNormalTex;
          const enc = this._backend.device.createCommandEncoder({ label: `svt.tail.mips.${layer}` });
          this._mipmapGenerator.encode(prepared, enc);
          const startSrcMip = srcDim > tailDim ? Math.round(Math.log2(srcDim / tailDim)) : 0;
          const startDstMip = srcDim < tailDim ? Math.round(Math.log2(tailDim / srcDim)) : 0;
          const copyCount = Math.min(srcMipCount - startSrcMip, this._tailMipCount - startDstMip);
          for (let i = 0; i < copyCount; i++) {
            const d = Math.max(1, srcDim >>> (startSrcMip + i));
            enc.copyTextureToTexture(
              { texture: tmp, mipLevel: startSrcMip + i, origin: { x: 0, y: 0, z: 0 } },
              { texture: dstTex, mipLevel: startDstMip + i, origin: { x: 0, y: 0, z: layer } },
              { width: d, height: d, depthOrArrayLayers: 1 }
            );
          }
          this._backend.device.queue.submit([enc.finish()]);
        } finally {
          this._mipmapGenerator.release(prepared);
        }
      }
    } finally {
      try {
        this._backend.releaseTextureResource(tmp);
      } catch {
        tmp.destroy();
      }
    }
  }

  private _uploadDecodedTailChannel(payload: DecodedTexturePayload, dstTex: GPUTexture, layer: number): void {
    const queue = this._backend.device.queue;
    const tailDim = this._tailTargetDim;
    let uploaded = 0;
    for (const lv of payload.levels) {
      if (lv.width > tailDim || lv.height > tailDim) {
        continue;
      }
      const dstMip = Math.round(Math.log2(tailDim / Math.max(1, lv.width)));
      if (dstMip < 0 || dstMip >= this._tailMipCount) {
        continue;
      }
      const expectedDim = Math.max(4, tailDim >>> dstMip);
      const layout = computeTextureMipLayout(payload.format, expectedDim, expectedDim);
      queue.writeTexture(
        { texture: dstTex, mipLevel: dstMip, origin: { x: 0, y: 0, z: layer } },
        lv.data,
        { bytesPerRow: lv.bytesPerRow, rowsPerImage: lv.rowsPerImage },
        { width: layout.physicalWidth, height: layout.physicalHeight, depthOrArrayLayers: 1 }
      );
      uploaded++;
    }
    if (uploaded === 0 && payload.levels.length > 0) {
      const smallest = payload.levels[payload.levels.length - 1]!;
      if (
        (payload.format === 'rgba8unorm' || payload.format === 'rgba8unorm-srgb') &&
        smallest.width >= tailDim &&
        smallest.height >= tailDim
      ) {
        let curW = smallest.width;
        let curH = smallest.height;
        let curData = smallest.data;
        let curRowBytes = smallest.bytesPerRow;
        while (curW > tailDim || curH > tailDim) {
          const nextW = Math.max(1, curW >>> 1);
          const nextH = Math.max(1, curH >>> 1);
          curData = _boxDownsampleRgba8(curData, curW, curH, curRowBytes, nextW, nextH);
          curW = nextW;
          curH = nextH;
          curRowBytes = nextW * 4;
        }
        for (let dstMip = 0; dstMip < this._tailMipCount; dstMip++) {
          queue.writeTexture(
            { texture: dstTex, mipLevel: dstMip, origin: { x: 0, y: 0, z: layer } },
            curData,
            { bytesPerRow: curRowBytes, rowsPerImage: curH },
            { width: curW, height: curH, depthOrArrayLayers: 1 }
          );
          if (curW <= 4 && curH <= 4) {
            break;
          }
          const nextW = Math.max(4, curW >>> 1);
          const nextH = Math.max(4, curH >>> 1);
          curData = _boxDownsampleRgba8(curData, curW, curH, curRowBytes, nextW, nextH);
          curW = nextW;
          curH = nextH;
          curRowBytes = nextW * 4;
        }
      } else {
        console.warn(
          `[SvtTextureBank] Decoded tail (${payload.format}, smallest ${smallest.width}x${smallest.height}) has no mip <= ${tailDim}px; tail layer ${layer} skipped.`
        );
      }
    }
  }

  private _processFeedbackData(data: Uint32Array, activeMaterialLimit = SVT_MAX_MATERIALS): void {
    const res = this._decodeFeedbackAndUpdateBias(data, activeMaterialLimit, {
      skipMaterialDemand: (entry) => entry.tileUrlTemplate === undefined,
      isTilePendingOrQueued: (key) => this._inFlightKeys.has(key),
      flushBiasImmediately: true,
    });
    if (res === undefined) {
      return;
    }
    if (this._paused || res.biasJustBumped || res.missing.length === 0) {
      this._pendingFetchQueue.length = 0;
      return;
    }
    res.missing.sort((a, b) => b.weight - a.weight);
    this._pendingFetchQueue = res.missing;
    this._pumpFetchQueue();
  }

  private _pumpFetchQueue(): void {
    if (this._destroyed || this._paused) {
      return;
    }
    while (this._activeFetches < SVT_MAX_CONCURRENT_TILE_FETCHES && this._pendingFetchQueue.length > 0) {
      const w = this._pendingFetchQueue.shift()!;
      const entry = this._materialsBySvtIdx[w.svtIdx];
      if (
        entry === undefined ||
        !entry.alive ||
        entry.tileUrlTemplate === undefined ||
        entry.residentTiles.has(w.key) ||
        this._inFlightKeys.has(w.key)
      ) {
        continue;
      }
      this._inFlightKeys.add(w.key);
      this._activeFetches++;
      this._tileRequestCount++;
      void this._fetchTile(entry, w);
    }
  }

  private async _fetchTile(entry: SvtMaterialEntry, w: SvtWantedTile): Promise<void> {
    const signal = entry.controller.signal;
    const tmpl = entry.tileUrlTemplate!;
    const hasRole = /\{role\}|%7[bB]role%7[dD]/.test(tmpl);
    const srcMip = Math.max(0, w.mip - entry.minPtMip);
    try {
      if (entry.tileCodec === 'image') {
        if (this._poolFormat !== 'rgba8') {
          return;
        }
        if (hasRole) {
          const [diff, arm, nor] = await Promise.all([
            this._fetchImageBitmap(
              resolveSvtTileUrl(tmpl, srcMip, w.tx, w.ty, 'diff'),
              entry.cacheBinding,
              signal
            ),
            this._fetchImageBitmap(
              resolveSvtTileUrl(tmpl, srcMip, w.tx, w.ty, 'arm'),
              entry.cacheBinding,
              signal
            ),
            this._fetchImageBitmap(
              resolveSvtTileUrl(tmpl, srcMip, w.tx, w.ty, 'nor'),
              entry.cacheBinding,
              signal
            ),
          ]);
          if (this._destroyed || !entry.alive) {
            diff.close();
            arm.close();
            nor.close();
            return;
          }
          this._pendingUploads.push({
            kind: 'bitmaps',
            svtIdx: w.svtIdx,
            mip: w.mip,
            tx: w.tx,
            ty: w.ty,
            key: w.key,
            diff,
            arm,
            nor,
          });
        } else {
          const buf = await this._fetchArrayBuffer(
            resolveSvtTileUrl(tmpl, srcMip, w.tx, w.ty),
            entry.cacheBinding,
            signal
          );
          if (this._destroyed || !entry.alive || buf.byteLength < 12) {
            return;
          }
          const dv = new DataView(buf);
          const lenD = dv.getUint32(0, true);
          const lenA = dv.getUint32(4, true);
          const lenN = dv.getUint32(8, true);
          if (12 + lenD + lenA + lenN > buf.byteLength) {
            return;
          }
          const [diff, arm, nor] = await Promise.all([
            createImageBitmap(new Blob([new Uint8Array(buf, 12, lenD)], { type: 'image/webp' })),
            createImageBitmap(new Blob([new Uint8Array(buf, 12 + lenD, lenA)], { type: 'image/webp' })),
            createImageBitmap(
              new Blob([new Uint8Array(buf, 12 + lenD + lenA, lenN)], { type: 'image/webp' })
            ),
          ]);
          if (this._destroyed || !entry.alive) {
            diff.close();
            arm.close();
            nor.close();
            return;
          }
          this._pendingUploads.push({
            kind: 'bitmaps',
            svtIdx: w.svtIdx,
            mip: w.mip,
            tx: w.tx,
            ty: w.ty,
            key: w.key,
            diff,
            arm,
            nor,
          });
        }
      } else if (hasRole) {
        const caps = this._deviceCapsForPool();
        const [albedo, arm, normal] = await Promise.all([
          this._decodeTextureUrl(
            resolveSvtTileUrl(tmpl, srcMip, w.tx, w.ty, 'diff'),
            caps,
            'color',
            true,
            entry.cacheBinding,
            signal
          ),
          this._decodeTextureUrl(
            resolveSvtTileUrl(tmpl, srcMip, w.tx, w.ty, 'arm'),
            caps,
            'linear',
            false,
            entry.cacheBinding,
            signal
          ),
          this._decodeTextureUrl(
            resolveSvtTileUrl(tmpl, srcMip, w.tx, w.ty, 'nor'),
            caps,
            'normal',
            false,
            entry.cacheBinding,
            signal
          ),
        ]);
        if (this._destroyed || !entry.alive) {
          return;
        }
        this._pendingUploads.push({
          kind: 'decodedChannels',
          svtIdx: w.svtIdx,
          mip: w.mip,
          tx: w.tx,
          ty: w.ty,
          key: w.key,
          albedo,
          arm,
          normal,
        });
      } else {
        const buf = await this._fetchArrayBuffer(
          resolveSvtTileUrl(tmpl, srcMip, w.tx, w.ty),
          entry.cacheBinding,
          signal
        );
        if (this._destroyed || !entry.alive || buf.byteLength < SVT_TILE_BC_PACKET_BYTES) {
          return;
        }
        this._pendingUploads.push({
          kind: 'packedBc',
          svtIdx: w.svtIdx,
          mip: w.mip,
          tx: w.tx,
          ty: w.ty,
          key: w.key,
          data: new Uint8Array(buf, 0, SVT_TILE_BC_PACKET_BYTES),
        });
      }
    } catch {
      // Transient fetch/abort failure; tile remains on tail fallback and retries if still visible.
    } finally {
      this._inFlightKeys.delete(w.key);
      this._activeFetches = Math.max(0, this._activeFetches - 1);
      this._pumpFetchQueue();
    }
  }

  private _drainPendingUploads(): number {
    if (this._pendingUploads.length === 0) {
      return 0;
    }
    const batchCount = Math.min(SVT_MAX_TILE_UPLOADS_PER_FRAME, this._pendingUploads.length);
    this._ensureCapacityForIncoming(batchCount);

    const queue = this._backend.device.queue;
    let uploaded = 0;

    for (let i = 0; i < batchCount; i++) {
      const job = this._pendingUploads.shift()!;
      const entry = this._materialsBySvtIdx[job.svtIdx];
      if (entry === undefined || !entry.alive || entry.residentTiles.has(job.key)) {
        if (job.kind === 'bitmaps') {
          job.diff.close();
          job.arm.close();
          job.nor.close();
        }
        continue;
      }

      const slot = this._allocateSlot();
      if (slot === undefined) {
        if (job.kind === 'bitmaps') {
          job.diff.close();
          job.arm.close();
          job.nor.close();
        }
        continue;
      }

      const ox = slot.slotX * SVT_TILE_PHYS;
      const oy = slot.slotY * SVT_TILE_PHYS;

      if (job.kind === 'packedBc') {
        const bpr = (SVT_TILE_PHYS / 4) * 16;
        const rows = SVT_TILE_PHYS / 4;
        queue.writeTexture(
          { texture: this._physAlbedoTex, mipLevel: 0, origin: { x: ox, y: oy, z: 0 } },
          job.data.subarray(0, SVT_TILE_BC_CHANNEL_BYTES),
          { bytesPerRow: bpr, rowsPerImage: rows },
          { width: SVT_TILE_PHYS, height: SVT_TILE_PHYS, depthOrArrayLayers: 1 }
        );
        queue.writeTexture(
          { texture: this._physArmTex, mipLevel: 0, origin: { x: ox, y: oy, z: 0 } },
          job.data.subarray(SVT_TILE_BC_CHANNEL_BYTES, SVT_TILE_BC_CHANNEL_BYTES * 2),
          { bytesPerRow: bpr, rowsPerImage: rows },
          { width: SVT_TILE_PHYS, height: SVT_TILE_PHYS, depthOrArrayLayers: 1 }
        );
        queue.writeTexture(
          { texture: this._physNormalTex, mipLevel: 0, origin: { x: ox, y: oy, z: 0 } },
          job.data.subarray(SVT_TILE_BC_CHANNEL_BYTES * 2, SVT_TILE_BC_PACKET_BYTES),
          { bytesPerRow: bpr, rowsPerImage: rows },
          { width: SVT_TILE_PHYS, height: SVT_TILE_PHYS, depthOrArrayLayers: 1 }
        );
      } else if (job.kind === 'decodedChannels') {
        const writeDecoded = (tex: GPUTexture, p: DecodedTexturePayload): void => {
          const lv = p.levels[0]!;
          const layout = computeTextureMipLayout(p.format, SVT_TILE_PHYS, SVT_TILE_PHYS);
          queue.writeTexture(
            { texture: tex, mipLevel: 0, origin: { x: ox, y: oy, z: 0 } },
            lv.data,
            { bytesPerRow: lv.bytesPerRow, rowsPerImage: lv.rowsPerImage },
            { width: layout.physicalWidth, height: layout.physicalHeight, depthOrArrayLayers: 1 }
          );
        };
        writeDecoded(this._physAlbedoTex, job.albedo);
        writeDecoded(this._physArmTex, job.arm);
        writeDecoded(this._physNormalTex, job.normal);
      } else {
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
        job.diff.close();
        job.arm.close();
        job.nor.close();
      }

      if (slot.key !== undefined) {
        this._freshSlotFrames.delete(slot.slotIndex);
        const prev = this._materialsBySvtIdx[slot.svtIdx];
        if (prev !== undefined) {
          prev.residentTiles.delete(slot.key);
          if (slot.mip > prev.ptDirtyMaxMip) {
            prev.ptDirtyMaxMip = slot.mip;
          }
        }
        this._tileEvictionCount++;
      }

      slot.key = job.key;
      slot.svtIdx = job.svtIdx;
      slot.mip = job.mip;
      slot.tx = job.tx;
      slot.ty = job.ty;
      slot.lastUsedFrame = this._frameCounter;
      entry.residentTiles.set(job.key, slot.slotIndex);
      this._freshSlotFrames.set(slot.slotIndex, {
        svtIdx: job.svtIdx,
        mip: job.mip,
        frame: this._frameCounter,
      });
      if (job.mip > entry.ptDirtyMaxMip) {
        entry.ptDirtyMaxMip = job.mip;
      }
      this._tileUploadCount++;
      uploaded++;
    }

    if (uploaded > 0) {
      this._rebuildDirtyPageTables();
    }
    return uploaded;
  }

  private _allocateSlot(): SvtSlotRecord | undefined {
    return this._allocatePoolSlot();
  }

  private _clearPendingUploads(): void {
    for (const u of this._pendingUploads) {
      if (u.kind === 'bitmaps') {
        u.diff.close();
        u.arm.close();
        u.nor.close();
      }
    }
    this._pendingUploads.length = 0;
  }

  private _writeMaterialUniform(entry: SvtMaterialEntry): void {
    const base = SVT_UNIFORM_HEADER_WORDS + entry.slot * SVT_MATERIAL_RECORD_WORDS;
    this._uniformF32[base + 0] = entry.baseColorFactor[0];
    this._uniformF32[base + 1] = entry.baseColorFactor[1];
    this._uniformF32[base + 2] = entry.baseColorFactor[2];
    this._uniformF32[base + 3] = entry.baseColorFactor[3];
    this._uniformF32[base + 4] = entry.roughnessFactor;
    this._uniformF32[base + 5] = entry.metallicFactor;
    this._uniformF32[base + 6] = 0;
    this._uniformF32[base + 7] = 0;
    this._uniformF32[base + 8] = entry.uvScaleOffset[0];
    this._uniformF32[base + 9] = entry.uvScaleOffset[1];
    this._uniformF32[base + 10] = entry.uvScaleOffset[2];
    this._uniformF32[base + 11] = entry.uvScaleOffset[3];

    let flags = 0;
    if (entry.ready) {
      flags |= SVT_FLAG_READY;
    }
    if (entry.tileUrlTemplate !== undefined) {
      flags |= SVT_FLAG_HAS_SVT;
    }
    if (this._formats.isTwoChannelNormal) {
      flags |= SVT_FLAG_BC5_NORMAL;
    }
    if (entry.doubleSided) {
      flags |= SVT_FLAG_DOUBLE_SIDED;
    }
    this._uniformU32[base + 12] = entry.svtIdx >>> 0;
    this._uniformU32[base + 13] = entry.svtIdx >>> 0;
    this._uniformU32[base + 14] = flags >>> 0;
    this._uniformU32[base + 15] = entry.virtualDimension >>> 0;
    this._markMaterialSlotDirty(entry.slot);
  }

  private _buildForwardBindGroup(): GPUBindGroup {
    const device = this._backend.device;
    return device.createBindGroup({
      label: `svt.forward.bg (${this._poolFormat}, ${this._poolAtlasDim})`,
      layout: this.forwardLayout.layout,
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
            arrayLayerCount: SVT_MAX_MATERIALS,
          }),
        },
        { binding: 4, resource: this._physAlbedoTex.createView({ dimension: '2d' }) },
        { binding: 5, resource: this._physArmTex.createView({ dimension: '2d' }) },
        { binding: 6, resource: this._physNormalTex.createView({ dimension: '2d' }) },
        {
          binding: 7,
          resource: this._tailAlbedoTex.createView({
            dimension: '2d-array',
            baseArrayLayer: 0,
            arrayLayerCount: this._tailLayers,
          }),
        },
        {
          binding: 8,
          resource: this._tailArmTex.createView({
            dimension: '2d-array',
            baseArrayLayer: 0,
            arrayLayerCount: this._tailLayers,
          }),
        },
        {
          binding: 9,
          resource: this._tailNormalTex.createView({
            dimension: '2d-array',
            baseArrayLayer: 0,
            arrayLayerCount: this._tailLayers,
          }),
        },
        { binding: 10, resource: { buffer: this._feedbackBuffer } },
      ],
    });
  }
}

function _boxDownsampleRgba8(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  srcRowBytes: number,
  dstW: number,
  dstH: number
): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(dstW * dstH * 4);
  for (let y = 0; y < dstH; y++) {
    const sy0 = Math.min(srcH - 1, y * 2) * srcRowBytes;
    const sy1 = Math.min(srcH - 1, y * 2 + 1) * srcRowBytes;
    const dstRow = y * dstW * 4;
    for (let x = 0; x < dstW; x++) {
      const sx0 = Math.min(srcW - 1, x * 2) * 4;
      const sx1 = Math.min(srcW - 1, x * 2 + 1) * 4;
      const d = dstRow + x * 4;
      for (let c = 0; c < 4; c++) {
        out[d + c] =
          (src[sy0 + sx0 + c]! + src[sy0 + sx1 + c]! + src[sy1 + sx0 + c]! + src[sy1 + sx1 + c]! + 2) >>> 2;
      }
    }
  }
  return out;
}
