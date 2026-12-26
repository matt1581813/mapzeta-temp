import {
  SVT_ATLAS_DIM,
  SVT_FB_HIST_OFF,
  SVT_FB_STRIDE,
  SVT_FB_VIS_OFF,
  SVT_INVALID_PT_ENTRY,
  SVT_MAX_MATERIALS,
  SVT_MAX_SLOTS,
  SVT_MAX_VIRTUAL_DIM,
  SVT_PT_GRID_DIM,
  SVT_PT_MIP_LEVELS,
  SVT_SHRINK_HYSTERESIS_MS,
  SVT_SLOTS_PER_ROW,
  SVT_TILE_PHYS,
  SVT_UNIFORM_SLOTS,
  packSvtTileKey,
  pickSvtPoolSideForSlots,
  pickSvtShrinkTargetSide,
  svtMaxPtMipForTail,
  svtTailMipCount,
  type SvtMaterialPageTableSnapshot,
  type SvtPoolFormat,
  type SvtTailDimension,
} from '../../../../shared/textures/SvtTypes.js';
import type { TextureGpuFormat } from '../../../../shared/textures/TextureFormat.js';
import type { WebGPUBackend } from '../../WebGPUBackend.js';
import type { CacheBinding } from '../../../resources/CacheByteClient.js';
import type { ResourceClient } from '../../../resources/ResourceClient.js';

export const SVT_MATERIAL_RECORD_WORDS = 16; // 64 bytes
export const SVT_UNIFORM_HEADER_WORDS = 8; // 32 bytes (debugFlags + vtParams)
export const SVT_UNIFORM_BYTES =
  (SVT_UNIFORM_HEADER_WORDS + SVT_UNIFORM_SLOTS * SVT_MATERIAL_RECORD_WORDS) * 4;
export const SVT_FB_BYTES = SVT_MAX_MATERIALS * SVT_FB_STRIDE * 4;
export const SVT_DUMMY_DIM = 4;

// UE 5.9 GlobalVirtualTextureMipBias base = 0.0 (IGN stochastic mip noise provides the 0.5 center).
export const SVT_BASE_MIP_BIAS = 0.0;
// 4x anisotropic mip selection (log2(4) = 2.0), safe inside the 4px wrapped neighbor border.
export const SVT_MAX_ANISO_LOG2 = 2.0;
export const SVT_ACTIVE_LOCK_FRAMES = 32;
export const SVT_MAX_CONCURRENT_TILE_FETCHES = 12;
export const SVT_MAX_TILE_UPLOADS_PER_FRAME = 24;
export const SVT_READBACK_INTERVAL_FRAMES = 8;
export const SVT_PT_FLAG_FRESH = 0x00100000;

export const SVT_FLAG_READY = 1;
export const SVT_FLAG_HAS_SVT = 2;
export const SVT_FLAG_BC5_NORMAL = 8;
export const SVT_FLAG_DOUBLE_SIDED = 16;

export interface SvtPoolChannelFormats {
  readonly albedo: TextureGpuFormat;
  readonly arm: TextureGpuFormat;
  readonly normal: TextureGpuFormat;
  readonly isTwoChannelNormal: boolean;
  readonly compressed: boolean;
  readonly blockSize: number;
  readonly bytesPerBlock: number;
}

/** Describe WebGPU channel formats and block geometry for a physical SVT pool format. */
export function describeSvtPoolFormats(poolFormat: SvtPoolFormat): SvtPoolChannelFormats {
  switch (poolFormat) {
    case 'bc7-bc5':
      return {
        albedo: 'bc7-rgba-unorm-srgb',
        arm: 'bc7-rgba-unorm',
        normal: 'bc5-rg-unorm',
        isTwoChannelNormal: true,
        compressed: true,
        blockSize: 4,
        bytesPerBlock: 16,
      };
    case 'astc':
      return {
        albedo: 'astc-4x4-unorm-srgb',
        arm: 'astc-4x4-unorm',
        normal: 'astc-4x4-unorm',
        isTwoChannelNormal: false,
        compressed: true,
        blockSize: 4,
        bytesPerBlock: 16,
      };
    case 'etc2':
      return {
        albedo: 'etc2-rgba8unorm-srgb',
        arm: 'etc2-rgba8unorm',
        normal: 'eac-rg11unorm',
        isTwoChannelNormal: true,
        compressed: true,
        blockSize: 4,
        bytesPerBlock: 16,
      };
    case 'rgba8':
      return {
        albedo: 'rgba8unorm-srgb',
        arm: 'rgba8unorm',
        normal: 'rgba8unorm',
        isTwoChannelNormal: false,
        compressed: false,
        blockSize: 1,
        bytesPerBlock: 4,
      };
  }
}

export interface SvtSlotRecord {
  readonly slotIndex: number;
  readonly slotX: number;
  readonly slotY: number;
  key: number | undefined;
  svtIdx: number;
  mip: number;
  tx: number;
  ty: number;
  lastUsedFrame: number;
}

export interface SvtWantedTile {
  readonly svtIdx: number;
  readonly mip: number;
  readonly tx: number;
  readonly ty: number;
  readonly key: number;
  readonly weight: number;
}

export interface SvtMaterialEntryBase {
  readonly slot: number;
  readonly svtIdx: number;
  readonly name: string;
  readonly virtualDimension: 4096 | 8192;
  /** Unified 8K-anchored minimum page-table mip: 0 for 8K (64x64), 1 for 4K (32x32). */
  readonly minPtMip: 0 | 1;
  readonly baseColorFactor: readonly [number, number, number, number];
  readonly roughnessFactor: number;
  readonly metallicFactor: number;
  readonly doubleSided: boolean;
  readonly uvScaleOffset: readonly [number, number, number, number];
  readonly tileUrlTemplate: string | undefined;
  readonly cacheBinding: CacheBinding | undefined;
  readonly controller: AbortController;
  readonly residentTiles: Map<number, number>;
  readonly visibleMask64: Uint32Array;
  readonly ptMip0: Uint32Array;
  readonly ptMip1: Uint32Array;
  readonly ptMip2: Uint32Array;
  readonly ptMip3: Uint32Array;
  readonly ptMip4: Uint32Array;
  readonly ptMip5: Uint32Array;
  /** Coarsest dirty page-table mip to rebuild & cascade down to `minPtMip` (`-1` = clean). */
  ptDirtyMaxMip: number;
  gpuVisible: boolean;
  gpuDemandedDimension: number;
  gpuRequiredTexels: number;
  ready: boolean;
  alive: boolean;
}

export interface SvtPoolBaseGpuResources {
  readonly uniformBuffer: GPUBuffer;
  readonly tailSampler: GPUSampler;
  readonly physSampler: GPUSampler;
  readonly pageTableTex: GPUTexture;
  readonly physAlbedoTex: GPUTexture;
  readonly physArmTex: GPUTexture;
  readonly physNormalTex: GPUTexture;
  readonly tailAlbedoTex: GPUTexture;
  readonly tailArmTex: GPUTexture;
  readonly tailNormalTex: GPUTexture;
  readonly feedbackBuffer: GPUBuffer;
  readonly readbackBuffers: readonly [GPUBuffer, GPUBuffer];
}

export interface SvtBaseResourceCreateOptions {
  readonly labelPrefix: string;
  readonly pageTableLabel: string;
  readonly readbackLabelPrefix: string;
  readonly physMaxAnisotropy: number;
}

export interface SvtMaterialDiagnosticsSummary {
  readonly usedSlots: number;
  readonly maxVirtualDim: number;
  readonly total8k: number;
  readonly total4k: number;
  readonly total2k: number;
  readonly total1k: number;
  readonly total512: number;
  readonly total256: number;
  readonly materials: SvtMaterialPageTableSnapshot[];
}

/** Allocate the canonical SVT GPU resources shared by glTF forward SVT and Nanite deferred SVT. */
export function createSvtPoolBaseResources(
  device: GPUDevice,
  poolFormat: SvtPoolFormat,
  options: SvtBaseResourceCreateOptions
): SvtPoolBaseGpuResources {
  const formats = describeSvtPoolFormats(poolFormat);
  const p = options.labelPrefix;

  const uniformBuffer = device.createBuffer({
    label: `${p}.uniforms`,
    size: SVT_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const tailSampler = device.createSampler({
    label: `${p}.tailSampler`,
    addressModeU: 'repeat',
    addressModeV: 'repeat',
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    maxAnisotropy: 8,
  });
  const physSampler = device.createSampler({
    label: `${p}.physSampler`,
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    maxAnisotropy: options.physMaxAnisotropy,
  });

  const pageTableTex = device.createTexture({
    label: options.pageTableLabel,
    size: { width: SVT_PT_GRID_DIM, height: SVT_PT_GRID_DIM, depthOrArrayLayers: SVT_MAX_MATERIALS },
    mipLevelCount: SVT_PT_MIP_LEVELS,
    format: 'r32uint',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const emptyDims = [64, 32, 16, 8, 4, 2] as const;
  const emptyPlanes = emptyDims.map((d) => new Uint32Array(d * d).fill(SVT_INVALID_PT_ENTRY));
  for (let layer = 0; layer < SVT_MAX_MATERIALS; layer++) {
    for (let m = 0; m < emptyDims.length; m++) {
      const d = emptyDims[m]!;
      device.queue.writeTexture(
        { texture: pageTableTex, mipLevel: m, origin: { x: 0, y: 0, z: layer } },
        emptyPlanes[m]!,
        { bytesPerRow: d * 4, rowsPerImage: d },
        { width: d, height: d, depthOrArrayLayers: 1 }
      );
    }
  }

  const texUsage =
    GPUTextureUsage.TEXTURE_BINDING |
    GPUTextureUsage.COPY_DST |
    GPUTextureUsage.COPY_SRC |
    (formats.compressed ? 0 : GPUTextureUsage.RENDER_ATTACHMENT);

  const physAlbedoTex = device.createTexture({
    label: `${p}.phys.albedo standby (${poolFormat})`,
    size: { width: SVT_DUMMY_DIM, height: SVT_DUMMY_DIM, depthOrArrayLayers: 1 },
    format: formats.albedo as GPUTextureFormat,
    usage: texUsage,
  });
  const physArmTex = device.createTexture({
    label: `${p}.phys.arm standby (${poolFormat})`,
    size: { width: SVT_DUMMY_DIM, height: SVT_DUMMY_DIM, depthOrArrayLayers: 1 },
    format: formats.arm as GPUTextureFormat,
    usage: texUsage,
  });
  const physNormalTex = device.createTexture({
    label: `${p}.phys.normal standby (${poolFormat})`,
    size: { width: SVT_DUMMY_DIM, height: SVT_DUMMY_DIM, depthOrArrayLayers: 1 },
    format: formats.normal as GPUTextureFormat,
    usage: texUsage,
  });

  const tailAlbedoTex = device.createTexture({
    label: `${p}.tail.albedo standby (${poolFormat})`,
    size: { width: SVT_DUMMY_DIM, height: SVT_DUMMY_DIM, depthOrArrayLayers: 1 },
    mipLevelCount: 1,
    format: formats.albedo as GPUTextureFormat,
    usage: texUsage,
  });
  const tailArmTex = device.createTexture({
    label: `${p}.tail.arm standby (${poolFormat})`,
    size: { width: SVT_DUMMY_DIM, height: SVT_DUMMY_DIM, depthOrArrayLayers: 1 },
    mipLevelCount: 1,
    format: formats.arm as GPUTextureFormat,
    usage: texUsage,
  });
  const tailNormalTex = device.createTexture({
    label: `${p}.tail.normal standby (${poolFormat})`,
    size: { width: SVT_DUMMY_DIM, height: SVT_DUMMY_DIM, depthOrArrayLayers: 1 },
    mipLevelCount: 1,
    format: formats.normal as GPUTextureFormat,
    usage: texUsage,
  });

  const feedbackBuffer = device.createBuffer({
    label: `${p}.feedback`,
    size: SVT_FB_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
  });
  const readback0 = device.createBuffer({
    label: `${options.readbackLabelPrefix}0`,
    size: SVT_FB_BYTES,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const readback1 = device.createBuffer({
    label: `${options.readbackLabelPrefix}1`,
    size: SVT_FB_BYTES,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });

  return {
    uniformBuffer,
    tailSampler,
    physSampler,
    pageTableTex,
    physAlbedoTex,
    physArmTex,
    physNormalTex,
    tailAlbedoTex,
    tailArmTex,
    tailNormalTex,
    feedbackBuffer,
    readbackBuffers: [readback0, readback1],
  };
}

/**
 * Shared Streaming Virtual Texture (SVT) core owning dynamic tiered physical pools (`0/8/12/16/24`),
 * resident tail arrays (`256px` / `128px`), 6-level 64x64..2x2 page tables with incremental cascade,
 * active-lock LRU eviction, 1-frame fresh-tile tracking, async feedback decoding with adaptive MIP bias,
 * split dirty uniform uploads, and unified GPU VRAM accounting.
 */
export abstract class SvtPoolBankBase<
  TMaterial extends SvtMaterialEntryBase,
  TPoolFormat extends SvtPoolFormat = SvtPoolFormat,
> {
  protected _poolFormat: TPoolFormat;
  protected _formats: SvtPoolChannelFormats;
  protected _tailTargetDim: SvtTailDimension;
  protected _tailTargetMips: number;
  protected _maxPtMip: 4 | 5;
  protected readonly _labelPrefix: string;

  protected readonly _uniformBuffer: GPUBuffer;
  protected readonly _uniformBytes = new ArrayBuffer(SVT_UNIFORM_BYTES);
  protected readonly _uniformU32 = new Uint32Array(this._uniformBytes);
  protected readonly _uniformF32 = new Float32Array(this._uniformBytes);
  protected _headerDirty = true;
  protected _dirtyMatMinSlot = 0;
  protected _dirtyMatMaxSlot = SVT_UNIFORM_SLOTS - 1;

  protected readonly _tailSampler: GPUSampler;
  protected readonly _physSampler: GPUSampler;
  protected readonly _pageTableTex: GPUTexture;

  protected _physAlbedoTex: GPUTexture;
  protected _physArmTex: GPUTexture;
  protected _physNormalTex: GPUTexture;

  protected _tailAlbedoTex: GPUTexture;
  protected _tailArmTex: GPUTexture;
  protected _tailNormalTex: GPUTexture;
  protected _tailDim = SVT_DUMMY_DIM;
  protected _tailMipCount = 1;
  protected _tailLayers = 1;

  protected readonly _feedbackBuffer: GPUBuffer;
  protected readonly _readbackBuffers: readonly [GPUBuffer, GPUBuffer];
  protected readonly _readbackMapped: [boolean, boolean] = [false, false];
  protected readonly _readbackActiveCount: [number, number] = [0, 0];
  protected _clearFeedbackHighWater = 0;
  protected _readbackWriteIdx = 0;
  protected _encodedReadbackIdx = -1;
  protected _feedbackEncodedThisFrame = false;
  protected _lastFeedbackEncodedMs = 0;
  protected _poolResetFreshFrame = -1;

  protected readonly _m0CoveredOfM1 = new Uint8Array(32 * 32);
  protected readonly _m1CoveredOfM2 = new Uint8Array(16 * 16);
  protected readonly _m2CoveredOfM3 = new Uint8Array(8 * 8);
  protected readonly _m3CoveredOfM4 = new Uint8Array(4 * 4);
  protected readonly _m4CoveredOfM5 = new Uint8Array(2 * 2);

  protected readonly _materialsBySlot = new Map<number, TMaterial>();
  protected readonly _materialsBySvtIdx: (TMaterial | undefined)[] = new Array(SVT_MAX_MATERIALS);
  protected _poolSlots: SvtSlotRecord[] = [];
  protected _poolSlotsPerRow = 0;
  protected _poolAtlasDim = SVT_DUMMY_DIM;
  protected _hotLockedSlots = 0;
  protected _lastWantedCount = 0;
  protected _shrinkEligibleSinceMs: number | undefined;
  protected _poolGrowCount = 0;
  protected _poolShrinkCount = 0;

  protected readonly _inFlightKeys = new Set<number>();
  protected readonly _freshSlotFrames = new Map<
    number,
    { readonly svtIdx: number; readonly mip: number; readonly frame: number }
  >();
  protected _activeFetches = 0;

  protected _frameCounter = 0;
  protected _vtMipBias = SVT_BASE_MIP_BIAS;
  protected _lowPressureTicks = 0;
  protected _biasSettleSkipReadbacks = 0;
  protected _heatmapOverlay: boolean;
  protected _paused = false;
  protected _tileRequestCount = 0;
  protected _destroyed = false;

  protected constructor(
    protected readonly _backend: WebGPUBackend,
    protected readonly _resources: ResourceClient,
    poolFormat: TPoolFormat,
    tailDim: SvtTailDimension,
    labelPrefix: string,
    initialHeatmapOverlay: boolean,
    gpu: SvtPoolBaseGpuResources
  ) {
    this._poolFormat = poolFormat;
    this._formats = describeSvtPoolFormats(poolFormat);
    this._tailTargetDim = tailDim;
    this._tailTargetMips = svtTailMipCount(tailDim);
    this._maxPtMip = svtMaxPtMipForTail(tailDim);
    this._labelPrefix = labelPrefix;
    this._heatmapOverlay = initialHeatmapOverlay;
    this._uniformBuffer = gpu.uniformBuffer;
    this._tailSampler = gpu.tailSampler;
    this._physSampler = gpu.physSampler;
    this._pageTableTex = gpu.pageTableTex;
    this._physAlbedoTex = gpu.physAlbedoTex;
    this._physArmTex = gpu.physArmTex;
    this._physNormalTex = gpu.physNormalTex;
    this._tailAlbedoTex = gpu.tailAlbedoTex;
    this._tailArmTex = gpu.tailArmTex;
    this._tailNormalTex = gpu.tailNormalTex;
    this._feedbackBuffer = gpu.feedbackBuffer;
    this._readbackBuffers = gpu.readbackBuffers;
  }

  get poolFormat(): TPoolFormat {
    return this._poolFormat;
  }

  get tailDimension(): SvtTailDimension {
    return this._tailTargetDim;
  }

  get hasActiveMaterials(): boolean {
    return this._materialsBySlot.size > 0;
  }

  /** Total GPU memory in bytes (physical pool + tail arrays + 6-mip page tables + feedback/readback + uniforms). */
  get gpuBytes(): number {
    if (this._materialsBySlot.size === 0 && this._poolSlotsPerRow === 0 && this._tailDim <= SVT_DUMMY_DIM) {
      return 0;
    }
    return this._computePoolBytes() + this._computeTailBytes() + this._computeMetaBytes();
  }

  /** Flush only dirty uniform bytes (32 B header-only steady state; material range only on change). */
  flushUniforms(): void {
    if (this._destroyed) {
      return;
    }
    const queue = this._backend.device.queue;
    const headerBytes = SVT_UNIFORM_HEADER_WORDS * 4;
    const hasMatDirty = this._dirtyMatMaxSlot >= this._dirtyMatMinSlot;
    if (hasMatDirty) {
      if (this._headerDirty && this._dirtyMatMinSlot === 0) {
        const endBytes = headerBytes + (this._dirtyMatMaxSlot + 1) * SVT_MATERIAL_RECORD_WORDS * 4;
        queue.writeBuffer(this._uniformBuffer, 0, this._uniformBytes, 0, endBytes);
      } else {
        if (this._headerDirty) {
          queue.writeBuffer(this._uniformBuffer, 0, this._uniformBytes, 0, headerBytes);
        }
        const matStart = headerBytes + this._dirtyMatMinSlot * SVT_MATERIAL_RECORD_WORDS * 4;
        const matLen = (this._dirtyMatMaxSlot - this._dirtyMatMinSlot + 1) * SVT_MATERIAL_RECORD_WORDS * 4;
        queue.writeBuffer(this._uniformBuffer, matStart, this._uniformBytes, matStart, matLen);
      }
      this._headerDirty = false;
      this._dirtyMatMinSlot = SVT_UNIFORM_SLOTS;
      this._dirtyMatMaxSlot = -1;
    } else if (this._headerDirty) {
      queue.writeBuffer(this._uniformBuffer, 0, this._uniformBytes, 0, headerBytes);
      this._headerDirty = false;
    }
  }

  protected abstract _onPoolOrTailTexturesRecreated(): void;
  protected abstract _hasPendingWorkBlockingShrink(): boolean;
  protected abstract _onFeedbackDataReady(data: Uint32Array, activeMaterialLimit: number): void;

  protected _getExcludedPoolSlots(): ReadonlySet<number> | undefined {
    return undefined;
  }

  protected _canShrinkPhysicalPoolNow(): boolean {
    return true;
  }

  protected _allocateSvtIndex(slot: number, bankName: string): number {
    if (!Number.isInteger(slot) || slot < 0 || slot >= SVT_UNIFORM_SLOTS) {
      throw new RangeError(`${bankName} material slot ${slot} out of range 0..${SVT_UNIFORM_SLOTS - 1}.`);
    }
    for (let i = 0; i < SVT_MAX_MATERIALS; i++) {
      if (this._materialsBySvtIdx[i] === undefined) {
        return i;
      }
    }
    throw new RangeError(`${bankName} exceeded ${SVT_MAX_MATERIALS} concurrent SVT materials.`);
  }

  protected _createBaseMaterialFields(params: {
    readonly slot: number;
    readonly svtIdx: number;
    readonly name: string;
    readonly virtualDimension?: 4096 | 8192;
    readonly baseColorFactor: readonly [number, number, number, number];
    readonly roughnessFactor: number;
    readonly metallicFactor: number;
    readonly doubleSided: boolean;
    readonly uvScaleOffset?: readonly [number, number, number, number];
    readonly tileUrlTemplate?: string | undefined;
    readonly cacheBinding?: CacheBinding | undefined;
  }): SvtMaterialEntryBase {
    const virtualDimension: 4096 | 8192 = params.virtualDimension === 8192 ? 8192 : 4096;
    const minPtMip: 0 | 1 = virtualDimension >= 8192 ? 0 : 1;
    return {
      slot: params.slot,
      svtIdx: params.svtIdx,
      name: params.name,
      virtualDimension,
      minPtMip,
      baseColorFactor: params.baseColorFactor,
      roughnessFactor: params.roughnessFactor,
      metallicFactor: params.metallicFactor,
      doubleSided: params.doubleSided,
      uvScaleOffset: params.uvScaleOffset ?? [1, 1, 0, 0],
      tileUrlTemplate: params.tileUrlTemplate,
      cacheBinding: params.cacheBinding,
      controller: new AbortController(),
      residentTiles: new Map(),
      visibleMask64: new Uint32Array(128),
      ptMip0: new Uint32Array(64 * 64).fill(SVT_INVALID_PT_ENTRY),
      ptMip1: new Uint32Array(32 * 32).fill(SVT_INVALID_PT_ENTRY),
      ptMip2: new Uint32Array(16 * 16).fill(SVT_INVALID_PT_ENTRY),
      ptMip3: new Uint32Array(8 * 8).fill(SVT_INVALID_PT_ENTRY),
      ptMip4: new Uint32Array(4 * 4).fill(SVT_INVALID_PT_ENTRY),
      ptMip5: new Uint32Array(2 * 2).fill(SVT_INVALID_PT_ENTRY),
      ptDirtyMaxMip: this._maxPtMip,
      gpuVisible: false,
      gpuDemandedDimension: this._tailTargetDim,
      gpuRequiredTexels: 0,
      ready: false,
      alive: true,
    };
  }

  protected _ensureTailCapacityForSvtIdx(svtIdx: number): void {
    const reqLayers = Math.max(this._tailDim === this._tailTargetDim ? this._tailLayers : 0, svtIdx + 1);
    if (this._tailDim !== this._tailTargetDim || reqLayers > this._tailLayers) {
      this._resizeTailArrays(this._tailTargetDim, reqLayers);
    }
  }

  protected _unregisterMaterialBase(
    slot: number,
    shrinkTailOnPartialRelease: boolean,
    onEmptyReset?: () => void
  ): TMaterial | undefined {
    const entry = this._materialsBySlot.get(slot);
    if (entry === undefined) {
      return undefined;
    }
    entry.alive = false;
    entry.controller.abort();
    this._materialsBySlot.delete(slot);
    this._materialsBySvtIdx[entry.svtIdx] = undefined;

    for (const s of this._poolSlots) {
      if (s.svtIdx === entry.svtIdx) {
        this._freshSlotFrames.delete(s.slotIndex);
        s.key = undefined;
        s.svtIdx = -1;
        s.mip = -1;
        s.lastUsedFrame = -1;
      }
    }
    entry.residentTiles.clear();
    if (entry.svtIdx + 1 > this._clearFeedbackHighWater) {
      this._clearFeedbackHighWater = entry.svtIdx + 1;
    }
    if (slot >= 0 && slot < SVT_UNIFORM_SLOTS) {
      const base = SVT_UNIFORM_HEADER_WORDS + slot * SVT_MATERIAL_RECORD_WORDS;
      this._uniformU32.fill(0, base, base + SVT_MATERIAL_RECORD_WORDS);
      this._markMaterialSlotDirty(slot);
    }

    if (this._materialsBySlot.size === 0) {
      this._freshSlotFrames.clear();
      this._vtMipBias = SVT_BASE_MIP_BIAS;
      this._lowPressureTicks = 0;
      this._biasSettleSkipReadbacks = 0;
      this._lastWantedCount = 0;
      this._hotLockedSlots = 0;
      this._tileRequestCount = 0;
      this._shrinkEligibleSinceMs = undefined;
      onEmptyReset?.();
      if (this._poolSlotsPerRow > 0 && this._canShrinkPhysicalPoolNow()) {
        this._shrinkPhysicalPool(0);
      }
      if (this._tailDim !== SVT_DUMMY_DIM || this._tailLayers !== 1) {
        this._resizeTailArrays(SVT_DUMMY_DIM, 1);
      }
    } else if (shrinkTailOnPartialRelease) {
      let maxAliveIdx = -1;
      for (let i = 0; i < SVT_MAX_MATERIALS; i++) {
        if (this._materialsBySvtIdx[i] !== undefined) {
          maxAliveIdx = i;
        }
      }
      const nextLayers = Math.max(1, maxAliveIdx + 1);
      if (nextLayers < this._tailLayers) {
        this._resizeTailArrays(this._tailTargetDim, nextLayers);
      }
    }

    this._writeHeaderUniform();
    this.flushUniforms();
    return entry;
  }

  protected _expireFreshSlotFrames(): boolean {
    let clearedFresh = false;
    if (this._freshSlotFrames.size > 0) {
      for (const [slotIdx, meta] of this._freshSlotFrames) {
        if (this._frameCounter > meta.frame) {
          this._freshSlotFrames.delete(slotIdx);
          const entry = this._materialsBySvtIdx[meta.svtIdx];
          if (entry !== undefined && entry.alive) {
            if (meta.mip > entry.ptDirtyMaxMip) {
              entry.ptDirtyMaxMip = meta.mip;
            }
            clearedFresh = true;
          }
        }
      }
    }
    return clearedFresh;
  }

  protected _clearPhysicalPoolBase(onExtraReset?: () => void): void {
    onExtraReset?.();
    this._inFlightKeys.clear();
    this._freshSlotFrames.clear();
    this._poolResetFreshFrame = this._frameCounter + 1;
    this._vtMipBias = SVT_BASE_MIP_BIAS;
    this._hotLockedSlots = 0;
    this._lastWantedCount = 0;
    this._shrinkEligibleSinceMs = undefined;
    this._biasSettleSkipReadbacks = 0;
    this._lowPressureTicks = 0;
    if (this._poolSlotsPerRow > 0) {
      this._shrinkPhysicalPool(0);
    } else {
      for (const entry of this._materialsBySlot.values()) {
        entry.residentTiles.clear();
        entry.ptDirtyMaxMip = this._maxPtMip;
      }
      this._rebuildDirtyPageTables();
      this._writeHeaderUniform();
      this.flushUniforms();
    }
  }

  protected _encodeFeedbackReadbackCopy(encoder: GPUCommandEncoder): void {
    if (this._frameCounter % SVT_READBACK_INTERVAL_FRAMES === 0 && this._encodedReadbackIdx === -1) {
      const rbIdx = this._readbackWriteIdx;
      if (!this._readbackMapped[rbIdx]) {
        const activeCount = this._activeFeedbackMaterialCount();
        const clearCount = Math.max(activeCount, this._clearFeedbackHighWater);
        if (activeCount > 0) {
          const rbBuf = this._readbackBuffers[rbIdx]!;
          const copyBytes = activeCount * SVT_FB_STRIDE * 4;
          encoder.copyBufferToBuffer(this._feedbackBuffer, 0, rbBuf, 0, copyBytes);
          this._readbackActiveCount[rbIdx] = activeCount;
          this._encodedReadbackIdx = rbIdx;
        }
        if (clearCount > 0) {
          encoder.clearBuffer(this._feedbackBuffer, 0, clearCount * SVT_FB_STRIDE * 4);
          this._clearFeedbackHighWater = 0;
        }
      }
    }
  }

  protected _settleFeedbackReadback(submitted: boolean): void {
    if (this._encodedReadbackIdx !== -1) {
      const rbIdx = this._encodedReadbackIdx;
      this._encodedReadbackIdx = -1;
      if (submitted && !this._destroyed && !this._readbackMapped[rbIdx]) {
        const rbBuf = this._readbackBuffers[rbIdx]!;
        this._readbackMapped[rbIdx] = true;
        this._readbackWriteIdx = 1 - rbIdx;
        void this._consumeReadbackAsync(rbIdx, rbBuf);
      }
    }
  }

  protected async _consumeReadbackAsync(rbIdx: number, rbBuf: GPUBuffer): Promise<void> {
    try {
      await rbBuf.mapAsync(1 /* GPUMapMode.READ */);
      try {
        if (!this._destroyed) {
          const activeCount = this._readbackActiveCount[rbIdx] ?? 0;
          const byteLen = activeCount > 0 ? activeCount * SVT_FB_STRIDE * 4 : SVT_FB_BYTES;
          const view = new Uint32Array(rbBuf.getMappedRange(0, byteLen));
          this._onFeedbackDataReady(view, activeCount > 0 ? activeCount : SVT_MAX_MATERIALS);
        }
      } finally {
        rbBuf.unmap();
      }
    } catch {
      // Ignore device-lost or teardown aborts.
    } finally {
      this._readbackMapped[rbIdx] = false;
    }
  }

  /**
   * Decode per-material 64x64 visibility bitsets, 16-bin p98 texel histograms, and 6-level hierarchical
   * tile demand with grazing-edge suppression, pin resident hot tiles, and update adaptive `vtMipBias`.
   */
  protected _decodeFeedbackAndUpdateBias(
    data: Uint32Array,
    activeMaterialLimit: number,
    options: {
      readonly skipMaterialDemand?: (entry: TMaterial) => boolean;
      readonly isTilePendingOrQueued: (key: number) => boolean;
      readonly flushBiasImmediately: boolean;
    }
  ): { readonly missing: SvtWantedTile[]; readonly biasJustBumped: boolean } | undefined {
    if (this._destroyed) {
      return undefined;
    }
    if (this._biasSettleSkipReadbacks > 0) {
      this._biasSettleSkipReadbacks--;
      return undefined;
    }

    const frame = this._frameCounter;
    const wanted: SvtWantedTile[] = [];
    const m0CoveredOfM1 = this._m0CoveredOfM1;
    const m1CoveredOfM2 = this._m1CoveredOfM2;
    const m2CoveredOfM3 = this._m2CoveredOfM3;
    const m3CoveredOfM4 = this._m3CoveredOfM4;
    const m4CoveredOfM5 = this._m4CoveredOfM5;
    const limit = Math.min(SVT_MAX_MATERIALS, activeMaterialLimit);

    for (let svtIdx = 0; svtIdx < limit; svtIdx++) {
      const entry = this._materialsBySvtIdx[svtIdx];
      if (entry === undefined || !entry.alive || !entry.ready) {
        continue;
      }
      const base = svtIdx * SVT_FB_STRIDE;

      let anyVisible = false;
      for (let w = 0; w < 128; w++) {
        const mask = data[base + SVT_FB_VIS_OFF + w]!;
        entry.visibleMask64[w] = mask;
        if (mask !== 0) {
          anyVisible = true;
        }
      }
      entry.gpuVisible = anyVisible;

      // Decode true 98th-percentile GPU screen-space texel demand from the 16-bin log2 histogram (64px..16384px).
      let totalSamples = 0;
      for (let b = 0; b < 16; b++) {
        totalSamples += data[base + SVT_FB_HIST_OFF + b]!;
      }
      if (totalSamples > 0) {
        const target98 = Math.max(1, Math.ceil(totalSamples * 0.98));
        let acc = 0;
        let p98Bin = 0;
        for (let b = 0; b < 16; b++) {
          acc += data[base + SVT_FB_HIST_OFF + b]!;
          if (acc >= target98) {
            p98Bin = b;
            break;
          }
        }
        entry.gpuRequiredTexels = Math.round(Math.pow(2, 6.25 + p98Bin * 0.5));
      } else {
        entry.gpuRequiredTexels = 0;
      }

      if (options.skipMaterialDemand?.(entry) === true) {
        entry.gpuDemandedDimension = this._tailTargetDim;
        continue;
      }

      m0CoveredOfM1.fill(0);
      m1CoveredOfM2.fill(0);
      m2CoveredOfM3.fill(0);
      m3CoveredOfM4.fill(0);
      m4CoveredOfM5.fill(0);
      let minDemandedPtMip = this._maxPtMip + 1;

      // ptMip 0 (8K: 64x64) — active only for native 8K materials (minPtMip === 0).
      if (entry.minPtMip === 0) {
        for (let i = 0; i < 4096; i++) {
          const w0 = data[base + i]!;
          if (w0 === 0) {
            continue;
          }
          const tx = i & 63;
          const ty = i >>> 6;
          const p1Idx = (ty >>> 1) * 32 + (tx >>> 1);
          const w1 = data[base + 4096 + p1Idx]!;
          if (w0 <= 2 && w1 >= 16) {
            continue;
          }
          m0CoveredOfM1[p1Idx] = m0CoveredOfM1[p1Idx]! + 1;
          if (minDemandedPtMip > 0) {
            minDemandedPtMip = 0;
          }
          wanted.push({ svtIdx, mip: 0, tx, ty, key: packSvtTileKey(svtIdx, 0, tx, ty), weight: w0 });
        }
      }

      // ptMip 1 (4K: 32x32) — skip when all 4 child 8K tiles are already demanded.
      for (let i = 0; i < 1024; i++) {
        const w1 = data[base + 4096 + i]!;
        if (w1 === 0) {
          continue;
        }
        const tx = i & 31;
        const ty = i >>> 5;
        const p2Idx = (ty >>> 1) * 16 + (tx >>> 1);
        if (m0CoveredOfM1[i] === 4) {
          m1CoveredOfM2[p2Idx] = m1CoveredOfM2[p2Idx]! + 1;
          continue;
        }
        const w2 = data[base + 5120 + p2Idx]!;
        if (w1 <= 2 && w2 >= 16) {
          continue;
        }
        m1CoveredOfM2[p2Idx] = m1CoveredOfM2[p2Idx]! + 1;
        if (minDemandedPtMip > 1) {
          minDemandedPtMip = 1;
        }
        wanted.push({ svtIdx, mip: 1, tx, ty, key: packSvtTileKey(svtIdx, 1, tx, ty), weight: w1 });
      }

      // ptMip 2 (2K: 16x16) — skip when all 4 child 4K tiles are already covered.
      for (let i = 0; i < 256; i++) {
        const w2 = data[base + 5120 + i]!;
        if (w2 === 0) {
          continue;
        }
        const tx = i & 15;
        const ty = i >>> 4;
        const p3Idx = (ty >>> 1) * 8 + (tx >>> 1);
        if (m1CoveredOfM2[i] === 4) {
          m2CoveredOfM3[p3Idx] = m2CoveredOfM3[p3Idx]! + 1;
          continue;
        }
        const w3 = data[base + 5376 + p3Idx]!;
        if (w2 <= 2 && w3 >= 16) {
          continue;
        }
        m2CoveredOfM3[p3Idx] = m2CoveredOfM3[p3Idx]! + 1;
        if (minDemandedPtMip > 2) {
          minDemandedPtMip = 2;
        }
        wanted.push({ svtIdx, mip: 2, tx, ty, key: packSvtTileKey(svtIdx, 2, tx, ty), weight: w2 });
      }

      // ptMip 3 (1K: 8x8) — skip when all 4 child 2K regions are already covered.
      for (let i = 0; i < 64; i++) {
        const w3 = data[base + 5376 + i]!;
        if (w3 === 0) {
          continue;
        }
        const tx = i & 7;
        const ty = i >>> 3;
        const p4Idx = (ty >>> 1) * 4 + (tx >>> 1);
        if (m2CoveredOfM3[i] === 4) {
          m3CoveredOfM4[p4Idx] = m3CoveredOfM4[p4Idx]! + 1;
          continue;
        }
        const w4 = data[base + 5440 + p4Idx]!;
        if (w3 <= 2 && w4 >= 16) {
          continue;
        }
        m3CoveredOfM4[p4Idx] = m3CoveredOfM4[p4Idx]! + 1;
        if (minDemandedPtMip > 3) {
          minDemandedPtMip = 3;
        }
        wanted.push({ svtIdx, mip: 3, tx, ty, key: packSvtTileKey(svtIdx, 3, tx, ty), weight: w3 });
      }

      // ptMip 4 (512: 4x4) — skip when all 4 child 1K regions are already covered.
      for (let i = 0; i < 16; i++) {
        const w4 = data[base + 5440 + i]!;
        if (w4 === 0) {
          continue;
        }
        const tx = i & 3;
        const ty = i >>> 2;
        const p5Idx = (ty >>> 1) * 2 + (tx >>> 1);
        if (m3CoveredOfM4[i] === 4) {
          m4CoveredOfM5[p5Idx] = m4CoveredOfM5[p5Idx]! + 1;
          continue;
        }
        if (this._maxPtMip >= 5) {
          const w5 = data[base + 5456 + p5Idx]!;
          if (w4 <= 2 && w5 >= 16) {
            continue;
          }
        }
        m4CoveredOfM5[p5Idx] = m4CoveredOfM5[p5Idx]! + 1;
        if (minDemandedPtMip > 4) {
          minDemandedPtMip = 4;
        }
        wanted.push({ svtIdx, mip: 4, tx, ty, key: packSvtTileKey(svtIdx, 4, tx, ty), weight: w4 });
      }

      // ptMip 5 (256: 2x2) — active only when tailDimension === 128 (_maxPtMip === 5).
      if (this._maxPtMip >= 5) {
        for (let i = 0; i < 4; i++) {
          const w5 = data[base + 5456 + i]!;
          if (w5 === 0 || m4CoveredOfM5[i] === 4) {
            continue;
          }
          const tx = i & 1;
          const ty = i >>> 1;
          if (minDemandedPtMip > 5) {
            minDemandedPtMip = 5;
          }
          wanted.push({ svtIdx, mip: 5, tx, ty, key: packSvtTileKey(svtIdx, 5, tx, ty), weight: w5 });
        }
      }

      entry.gpuDemandedDimension = anyVisible
        ? Math.min(entry.virtualDimension, Math.max(this._tailTargetDim, 8192 >>> minDemandedPtMip))
        : this._tailTargetDim;
    }

    // Pin all visible resident tiles first so LRU active-lock never evicts on-screen tiles.
    const missing: SvtWantedTile[] = [];
    for (const w of wanted) {
      const entry = this._materialsBySvtIdx[w.svtIdx]!;
      const existingSlot = entry.residentTiles.get(w.key);
      if (existingSlot !== undefined) {
        const slotRec = this._poolSlots[existingSlot];
        if (slotRec !== undefined) {
          slotRec.lastUsedFrame = frame;
        }
      } else if (!this._paused && !options.isTilePendingOrQueued(w.key)) {
        missing.push(w);
      }
    }

    // Count hot-locked slots & apply UE5 adaptive pool oversubscription guard (80% / 42%).
    const lockCutoff = frame - SVT_ACTIVE_LOCK_FRAMES;
    let hotCount = 0;
    for (const s of this._poolSlots) {
      if (s.key !== undefined && s.lastUsedFrame >= lockCutoff) {
        hotCount++;
      }
    }
    this._hotLockedSlots = hotCount;
    this._lastWantedCount = wanted.length;
    if (pickSvtShrinkTargetSide(Math.max(hotCount, wanted.length)) >= this._poolSlotsPerRow) {
      this._shrinkEligibleSinceMs = undefined;
    }

    const highWater = Math.floor(SVT_MAX_SLOTS * 0.8);
    const lowWater = Math.floor(SVT_MAX_SLOTS * 0.42);
    const prevBias = this._vtMipBias;
    let biasJustBumped = false;
    if (wanted.length > highWater) {
      if (this._vtMipBias < 2.5) {
        this._vtMipBias = Number(Math.min(2.5, this._vtMipBias + 0.25).toFixed(2));
        this._lowPressureTicks = 0;
        this._biasSettleSkipReadbacks = 1;
        biasJustBumped = true;
      }
    } else if (wanted.length < lowWater && this._vtMipBias > SVT_BASE_MIP_BIAS) {
      this._lowPressureTicks++;
      if (this._lowPressureTicks >= 2) {
        const dropStep = wanted.length < Math.floor(lowWater * 0.6) ? 0.5 : 0.25;
        this._vtMipBias = Number(Math.max(SVT_BASE_MIP_BIAS, this._vtMipBias - dropStep).toFixed(2));
        this._lowPressureTicks = 0;
        this._biasSettleSkipReadbacks = 1;
      }
    } else {
      this._lowPressureTicks = 0;
    }
    if (Math.abs(this._vtMipBias - prevBias) > 1e-4) {
      this._writeHeaderUniform();
      if (options.flushBiasImmediately) {
        this.flushUniforms();
      }
    }

    return { missing, biasJustBumped };
  }

  protected _allocatePoolSlot(excludedSlots?: ReadonlySet<number>): SvtSlotRecord | undefined {
    // 1. Prefer an empty slot.
    for (const s of this._poolSlots) {
      if (s.key === undefined && (excludedSlots === undefined || !excludedSlots.has(s.slotIndex))) {
        return s;
      }
    }
    // 2. Evict oldest non-hot-locked LRU slot (UE5 Active-Lock Pin Guard).
    let victim: SvtSlotRecord | undefined;
    let oldest = Number.POSITIVE_INFINITY;
    const lockCutoff = this._frameCounter - SVT_ACTIVE_LOCK_FRAMES;
    for (const s of this._poolSlots) {
      if (
        (excludedSlots === undefined || !excludedSlots.has(s.slotIndex)) &&
        s.lastUsedFrame < lockCutoff &&
        s.lastUsedFrame < oldest
      ) {
        oldest = s.lastUsedFrame;
        victim = s;
      }
    }
    return victim;
  }

  protected _rebuildDirtyPageTables(excludedSlotIndices?: ReadonlySet<number>): void {
    const queue = this._backend.device.queue;
    for (let svtIdx = 0; svtIdx < SVT_MAX_MATERIALS; svtIdx++) {
      const entry = this._materialsBySvtIdx[svtIdx];
      if (entry === undefined || !entry.alive || entry.ptDirtyMaxMip < 0) {
        continue;
      }
      const dirtyMax = Math.min(entry.ptDirtyMaxMip, this._maxPtMip);
      entry.ptDirtyMaxMip = -1;
      if (dirtyMax < entry.minPtMip) {
        continue;
      }

      // Clear only dirty active mip levels (4K skips ptMip0 = -75%, tail=256 skips ptMip5).
      if (dirtyMax >= 5) {
        entry.ptMip5.fill(SVT_INVALID_PT_ENTRY);
      }
      if (dirtyMax >= 4) {
        entry.ptMip4.fill(SVT_INVALID_PT_ENTRY);
      }
      if (dirtyMax >= 3) {
        entry.ptMip3.fill(SVT_INVALID_PT_ENTRY);
      }
      if (dirtyMax >= 2) {
        entry.ptMip2.fill(SVT_INVALID_PT_ENTRY);
      }
      if (dirtyMax >= 1) {
        entry.ptMip1.fill(SVT_INVALID_PT_ENTRY);
      }
      if (entry.minPtMip === 0) {
        entry.ptMip0.fill(SVT_INVALID_PT_ENTRY);
      }

      // Direct write resident tiles for rebuilt levels only.
      for (const poolIdx of entry.residentTiles.values()) {
        if (excludedSlotIndices !== undefined && excludedSlotIndices.has(poolIdx)) {
          continue;
        }
        const s = this._poolSlots[poolIdx];
        if (s === undefined || s.svtIdx !== entry.svtIdx || s.mip > dirtyMax || s.mip < entry.minPtMip) {
          continue;
        }
        const freshBit = this._freshSlotFrames.has(poolIdx) ? SVT_PT_FLAG_FRESH : 0;
        const packed = ((s.mip & 0xf) << 16) | ((s.slotY & 0xff) << 8) | (s.slotX & 0xff) | freshBit;
        if (s.mip === 5) {
          entry.ptMip5[s.ty * 2 + s.tx] = packed;
        } else if (s.mip === 4) {
          entry.ptMip4[s.ty * 4 + s.tx] = packed;
        } else if (s.mip === 3) {
          entry.ptMip3[s.ty * 8 + s.tx] = packed;
        } else if (s.mip === 2) {
          entry.ptMip2[s.ty * 16 + s.tx] = packed;
        } else if (s.mip === 1) {
          entry.ptMip1[s.ty * 32 + s.tx] = packed;
        } else if (s.mip === 0) {
          entry.ptMip0[s.ty * 64 + s.tx] = packed;
        }
      }

      // Cascade fallback only across rebuilt levels (inheriting resident coarser ancestor when dirtyMax < maxPtMip).
      if (dirtyMax >= 4 && this._maxPtMip >= 5) {
        for (let y = 0; y < 4; y++) {
          for (let x = 0; x < 4; x++) {
            const idx = y * 4 + x;
            if (entry.ptMip4[idx] === SVT_INVALID_PT_ENTRY) {
              entry.ptMip4[idx] = entry.ptMip5[(y >>> 1) * 2 + (x >>> 1)]!;
            }
          }
        }
      }
      if (dirtyMax >= 3) {
        for (let y = 0; y < 8; y++) {
          for (let x = 0; x < 8; x++) {
            const idx = y * 8 + x;
            if (entry.ptMip3[idx] === SVT_INVALID_PT_ENTRY) {
              entry.ptMip3[idx] = entry.ptMip4[(y >>> 1) * 4 + (x >>> 1)]!;
            }
          }
        }
      }
      if (dirtyMax >= 2) {
        for (let y = 0; y < 16; y++) {
          for (let x = 0; x < 16; x++) {
            const idx = y * 16 + x;
            if (entry.ptMip2[idx] === SVT_INVALID_PT_ENTRY) {
              entry.ptMip2[idx] = entry.ptMip3[(y >>> 1) * 8 + (x >>> 1)]!;
            }
          }
        }
      }
      if (dirtyMax >= 1) {
        for (let y = 0; y < 32; y++) {
          for (let x = 0; x < 32; x++) {
            const idx = y * 32 + x;
            if (entry.ptMip1[idx] === SVT_INVALID_PT_ENTRY) {
              entry.ptMip1[idx] = entry.ptMip2[(y >>> 1) * 16 + (x >>> 1)]!;
            }
          }
        }
      }
      if (entry.minPtMip === 0) {
        for (let y = 0; y < 64; y++) {
          for (let x = 0; x < 64; x++) {
            const idx = y * 64 + x;
            if (entry.ptMip0[idx] === SVT_INVALID_PT_ENTRY) {
              entry.ptMip0[idx] = entry.ptMip1[(y >>> 1) * 32 + (x >>> 1)]!;
            }
          }
        }
      }

      if (entry.minPtMip === 0) {
        queue.writeTexture(
          { texture: this._pageTableTex, mipLevel: 0, origin: { x: 0, y: 0, z: svtIdx } },
          entry.ptMip0 as unknown as GPUAllowSharedBufferSource,
          { bytesPerRow: 64 * 4, rowsPerImage: 64 },
          { width: 64, height: 64, depthOrArrayLayers: 1 }
        );
      }
      if (dirtyMax >= 1) {
        queue.writeTexture(
          { texture: this._pageTableTex, mipLevel: 1, origin: { x: 0, y: 0, z: svtIdx } },
          entry.ptMip1 as unknown as GPUAllowSharedBufferSource,
          { bytesPerRow: 32 * 4, rowsPerImage: 32 },
          { width: 32, height: 32, depthOrArrayLayers: 1 }
        );
      }
      if (dirtyMax >= 2) {
        queue.writeTexture(
          { texture: this._pageTableTex, mipLevel: 2, origin: { x: 0, y: 0, z: svtIdx } },
          entry.ptMip2 as unknown as GPUAllowSharedBufferSource,
          { bytesPerRow: 16 * 4, rowsPerImage: 16 },
          { width: 16, height: 16, depthOrArrayLayers: 1 }
        );
      }
      if (dirtyMax >= 3) {
        queue.writeTexture(
          { texture: this._pageTableTex, mipLevel: 3, origin: { x: 0, y: 0, z: svtIdx } },
          entry.ptMip3 as unknown as GPUAllowSharedBufferSource,
          { bytesPerRow: 8 * 4, rowsPerImage: 8 },
          { width: 8, height: 8, depthOrArrayLayers: 1 }
        );
      }
      if (dirtyMax >= 4) {
        queue.writeTexture(
          { texture: this._pageTableTex, mipLevel: 4, origin: { x: 0, y: 0, z: svtIdx } },
          entry.ptMip4 as unknown as GPUAllowSharedBufferSource,
          { bytesPerRow: 4 * 4, rowsPerImage: 4 },
          { width: 4, height: 4, depthOrArrayLayers: 1 }
        );
      }
      if (dirtyMax >= 5) {
        queue.writeTexture(
          { texture: this._pageTableTex, mipLevel: 5, origin: { x: 0, y: 0, z: svtIdx } },
          entry.ptMip5 as unknown as GPUAllowSharedBufferSource,
          { bytesPerRow: 2 * 4, rowsPerImage: 2 },
          { width: 2, height: 2, depthOrArrayLayers: 1 }
        );
      }
    }
  }

  protected _createPhysTextures(dim: number): {
    readonly albedo: GPUTexture;
    readonly arm: GPUTexture;
    readonly normal: GPUTexture;
  } {
    const device = this._backend.device;
    const usage =
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_DST |
      GPUTextureUsage.COPY_SRC |
      (this._formats.compressed ? 0 : GPUTextureUsage.RENDER_ATTACHMENT);
    const size = { width: dim, height: dim, depthOrArrayLayers: 1 };
    const p = this._labelPrefix;
    return {
      albedo: device.createTexture({
        label: `${p}.phys.albedo ${dim} (${this._poolFormat})`,
        size,
        format: this._formats.albedo as GPUTextureFormat,
        usage,
      }),
      arm: device.createTexture({
        label: `${p}.phys.arm ${dim} (${this._poolFormat})`,
        size,
        format: this._formats.arm as GPUTextureFormat,
        usage,
      }),
      normal: device.createTexture({
        label: `${p}.phys.normal ${dim} (${this._poolFormat})`,
        size,
        format: this._formats.normal as GPUTextureFormat,
        usage,
      }),
    };
  }

  protected _createTailTextures(
    dim: number,
    mipCount: number,
    layers: number
  ): { readonly albedo: GPUTexture; readonly arm: GPUTexture; readonly normal: GPUTexture } {
    const device = this._backend.device;
    const usage =
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_DST |
      GPUTextureUsage.COPY_SRC |
      (this._formats.compressed ? 0 : GPUTextureUsage.RENDER_ATTACHMENT);
    const size = { width: dim, height: dim, depthOrArrayLayers: layers };
    const p = this._labelPrefix;
    return {
      albedo: device.createTexture({
        label: `${p}.tail.albedo ${dim}x${layers} (${this._poolFormat})`,
        size,
        mipLevelCount: mipCount,
        format: this._formats.albedo as GPUTextureFormat,
        usage,
      }),
      arm: device.createTexture({
        label: `${p}.tail.arm ${dim}x${layers} (${this._poolFormat})`,
        size,
        mipLevelCount: mipCount,
        format: this._formats.arm as GPUTextureFormat,
        usage,
      }),
      normal: device.createTexture({
        label: `${p}.tail.normal ${dim}x${layers} (${this._poolFormat})`,
        size,
        mipLevelCount: mipCount,
        format: this._formats.normal as GPUTextureFormat,
        usage,
      }),
    };
  }

  protected _resizeTailArrays(nextDim: number, nextLayers: number): void {
    const clampedLayers = Math.max(1, Math.min(SVT_MAX_MATERIALS, nextLayers));
    const nextMipCount = nextDim >= this._tailTargetDim ? this._tailTargetMips : 1;
    if (
      nextDim === this._tailDim &&
      clampedLayers === this._tailLayers &&
      nextMipCount === this._tailMipCount
    ) {
      return;
    }
    const next = this._createTailTextures(nextDim, nextMipCount, clampedLayers);
    const oldAlbedo = this._tailAlbedoTex;
    const oldArm = this._tailArmTex;
    const oldNormal = this._tailNormalTex;
    const copyLayers = Math.min(this._tailLayers, clampedLayers);

    if (this._tailDim === nextDim && nextDim >= this._tailTargetDim && copyLayers > 0) {
      const enc = this._backend.device.createCommandEncoder({
        label: `${this._labelPrefix}.tail.resize ${this._tailLayers}->${clampedLayers}`,
      });
      const copyMips = Math.min(this._tailMipCount, nextMipCount);
      for (let m = 0; m < copyMips; m++) {
        const d = Math.max(4, nextDim >>> m);
        const extent: GPUExtent3DStrict = { width: d, height: d, depthOrArrayLayers: copyLayers };
        enc.copyTextureToTexture(
          { texture: oldAlbedo, mipLevel: m, origin: { x: 0, y: 0, z: 0 } },
          { texture: next.albedo, mipLevel: m, origin: { x: 0, y: 0, z: 0 } },
          extent
        );
        enc.copyTextureToTexture(
          { texture: oldArm, mipLevel: m, origin: { x: 0, y: 0, z: 0 } },
          { texture: next.arm, mipLevel: m, origin: { x: 0, y: 0, z: 0 } },
          extent
        );
        enc.copyTextureToTexture(
          { texture: oldNormal, mipLevel: m, origin: { x: 0, y: 0, z: 0 } },
          { texture: next.normal, mipLevel: m, origin: { x: 0, y: 0, z: 0 } },
          extent
        );
      }
      this._backend.device.queue.submit([enc.finish()]);
    }

    this._tailAlbedoTex = next.albedo;
    this._tailArmTex = next.arm;
    this._tailNormalTex = next.normal;
    this._tailDim = nextDim;
    this._tailMipCount = nextMipCount;
    this._tailLayers = clampedLayers;
    this._onPoolOrTailTexturesRecreated();

    oldAlbedo.destroy();
    oldArm.destroy();
    oldNormal.destroy();
  }

  protected _ensureCapacityForIncoming(incomingCount: number): void {
    if (incomingCount <= 0 || this._poolSlotsPerRow >= SVT_SLOTS_PER_ROW) {
      return;
    }
    const excluded = this._getExcludedPoolSlots();
    const lockCutoff = this._frameCounter - SVT_ACTIVE_LOCK_FRAMES;
    let freeSlots = 0;
    let evictableSlots = 0;
    for (const s of this._poolSlots) {
      if (excluded !== undefined && excluded.has(s.slotIndex)) {
        continue;
      }
      if (s.key === undefined) {
        freeSlots++;
      } else if (s.lastUsedFrame < lockCutoff) {
        evictableSlots++;
      }
    }
    if (freeSlots + evictableSlots >= incomingCount) {
      return;
    }
    const hotCount = this._poolSlots.length - freeSlots - evictableSlots;
    // Grow lazily by actual hot-resident + incoming demand so small views stay at 8x8 (64 slots) instead of jumping to 24x24.
    const neededSlots = Math.min(SVT_MAX_SLOTS, hotCount + incomingCount);
    const targetSide = pickSvtPoolSideForSlots(neededSlots);
    if (targetSide > this._poolSlotsPerRow) {
      this._growPhysicalPool(targetSide);
    }
  }

  protected _growPhysicalPool(nextSide: number): void {
    const clampedSide = Math.min(SVT_SLOTS_PER_ROW, nextSide);
    if (clampedSide <= this._poolSlotsPerRow) {
      return;
    }
    const oldSide = this._poolSlotsPerRow;
    const oldAtlasDim = this._poolAtlasDim;
    const nextAtlasDim = clampedSide * SVT_TILE_PHYS;
    const nextTex = this._createPhysTextures(nextAtlasDim);
    const oldAlbedo = this._physAlbedoTex;
    const oldArm = this._physArmTex;
    const oldNormal = this._physNormalTex;

    if (oldSide > 0) {
      // Existing slots keep identical (slotX, slotY) inside the top-left oldAtlasDim^2 sub-rect — 3 single copies.
      const enc = this._backend.device.createCommandEncoder({
        label: `${this._labelPrefix}.pool.grow ${oldAtlasDim}->${nextAtlasDim}`,
      });
      const copyExtent: GPUExtent3DStrict = {
        width: oldAtlasDim,
        height: oldAtlasDim,
        depthOrArrayLayers: 1,
      };
      enc.copyTextureToTexture(
        { texture: oldAlbedo, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
        { texture: nextTex.albedo, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
        copyExtent
      );
      enc.copyTextureToTexture(
        { texture: oldArm, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
        { texture: nextTex.arm, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
        copyExtent
      );
      enc.copyTextureToTexture(
        { texture: oldNormal, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
        { texture: nextTex.normal, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
        copyExtent
      );
      this._backend.device.queue.submit([enc.finish()]);
    }

    // Append only the L-shaped expansion slots so existing slotIndex/slotX/slotY/pageTables remain unchanged.
    for (let y = 0; y < clampedSide; y++) {
      for (let x = 0; x < clampedSide; x++) {
        if (x < oldSide && y < oldSide) {
          continue;
        }
        this._poolSlots.push({
          slotIndex: this._poolSlots.length,
          slotX: x,
          slotY: y,
          key: undefined,
          svtIdx: -1,
          mip: -1,
          tx: 0,
          ty: 0,
          lastUsedFrame: -1,
        });
      }
    }

    this._physAlbedoTex = nextTex.albedo;
    this._physArmTex = nextTex.arm;
    this._physNormalTex = nextTex.normal;
    this._poolSlotsPerRow = clampedSide;
    this._poolAtlasDim = nextAtlasDim;
    this._shrinkEligibleSinceMs = undefined;
    this._poolGrowCount++;
    this._onPoolOrTailTexturesRecreated();
    this._writeHeaderUniform();
    this.flushUniforms();

    oldAlbedo.destroy();
    oldArm.destroy();
    oldNormal.destroy();
  }

  protected _maybeShrinkPhysicalPool(nowMs: number): void {
    if (this._poolSlotsPerRow === 0 || this._activeFetches > 0 || this._hasPendingWorkBlockingShrink()) {
      this._shrinkEligibleSinceMs = undefined;
      return;
    }
    const lockCutoff = this._frameCounter - SVT_ACTIVE_LOCK_FRAMES;
    let hotCount = 0;
    for (const s of this._poolSlots) {
      if (s.key !== undefined && s.lastUsedFrame >= lockCutoff) {
        hotCount++;
      }
    }
    this._hotLockedSlots = hotCount;
    const feedbackStale = this._lastFeedbackEncodedMs > 0 && nowMs - this._lastFeedbackEncodedMs > 1000;
    const activeDemand = feedbackStale ? 0 : Math.max(hotCount, this._lastWantedCount);
    const targetSide = pickSvtShrinkTargetSide(activeDemand);
    if (targetSide >= this._poolSlotsPerRow) {
      this._shrinkEligibleSinceMs = undefined;
      return;
    }
    if (this._shrinkEligibleSinceMs === undefined) {
      this._shrinkEligibleSinceMs = nowMs;
      return;
    }
    if (nowMs - this._shrinkEligibleSinceMs >= SVT_SHRINK_HYSTERESIS_MS) {
      this._shrinkEligibleSinceMs = undefined;
      this._shrinkPhysicalPool(targetSide);
    }
  }

  protected _shrinkPhysicalPool(nextSide: number): void {
    if (nextSide >= this._poolSlotsPerRow || !this._canShrinkPhysicalPoolNow()) {
      return;
    }
    const oldAlbedo = this._physAlbedoTex;
    const oldArm = this._physArmTex;
    const oldNormal = this._physNormalTex;

    if (nextSide <= 0) {
      this._freshSlotFrames.clear();
      for (const entry of this._materialsBySlot.values()) {
        if (entry.residentTiles.size > 0) {
          entry.residentTiles.clear();
          entry.ptDirtyMaxMip = this._maxPtMip;
        }
      }
      const nextTex = this._createPhysTextures(SVT_DUMMY_DIM);
      this._physAlbedoTex = nextTex.albedo;
      this._physArmTex = nextTex.arm;
      this._physNormalTex = nextTex.normal;
      this._poolSlots = [];
      this._poolSlotsPerRow = 0;
      this._poolAtlasDim = SVT_DUMMY_DIM;
      this._hotLockedSlots = 0;
      this._poolShrinkCount++;
      this._onPoolOrTailTexturesRecreated();
      this._rebuildDirtyPageTables();
      this._writeHeaderUniform();
      this.flushUniforms();
      oldAlbedo.destroy();
      oldArm.destroy();
      oldNormal.destroy();
      return;
    }

    const nextCap = nextSide * nextSide;
    const occupied: SvtSlotRecord[] = [];
    for (const s of this._poolSlots) {
      if (s.key !== undefined) {
        occupied.push(s);
      }
    }
    occupied.sort((a, b) => b.lastUsedFrame - a.lastUsedFrame);
    const kept = occupied.slice(0, nextCap);
    for (let i = nextCap; i < occupied.length; i++) {
      const evicted = occupied[i]!;
      const mat = this._materialsBySvtIdx[evicted.svtIdx];
      if (mat !== undefined && evicted.key !== undefined) {
        mat.residentTiles.delete(evicted.key);
        if (evicted.mip > mat.ptDirtyMaxMip) {
          mat.ptDirtyMaxMip = evicted.mip;
        }
      }
    }

    const nextAtlasDim = nextSide * SVT_TILE_PHYS;
    const nextTex = this._createPhysTextures(nextAtlasDim);
    const nextSlots: SvtSlotRecord[] = new Array(nextCap);
    for (let i = 0; i < nextCap; i++) {
      nextSlots[i] = {
        slotIndex: i,
        slotX: i % nextSide,
        slotY: Math.floor(i / nextSide),
        key: undefined,
        svtIdx: -1,
        mip: -1,
        tx: 0,
        ty: 0,
        lastUsedFrame: -1,
      };
    }

    if (kept.length > 0) {
      const enc = this._backend.device.createCommandEncoder({
        label: `${this._labelPrefix}.pool.shrink ${this._poolAtlasDim}->${nextAtlasDim}`,
      });
      const tileExt: GPUExtent3DStrict = {
        width: SVT_TILE_PHYS,
        height: SVT_TILE_PHYS,
        depthOrArrayLayers: 1,
      };
      for (let i = 0; i < kept.length; i++) {
        const src = kept[i]!;
        const dst = nextSlots[i]!;
        const srcOrg = { x: src.slotX * SVT_TILE_PHYS, y: src.slotY * SVT_TILE_PHYS, z: 0 };
        const dstOrg = { x: dst.slotX * SVT_TILE_PHYS, y: dst.slotY * SVT_TILE_PHYS, z: 0 };
        enc.copyTextureToTexture(
          { texture: oldAlbedo, mipLevel: 0, origin: srcOrg },
          { texture: nextTex.albedo, mipLevel: 0, origin: dstOrg },
          tileExt
        );
        enc.copyTextureToTexture(
          { texture: oldArm, mipLevel: 0, origin: srcOrg },
          { texture: nextTex.arm, mipLevel: 0, origin: dstOrg },
          tileExt
        );
        enc.copyTextureToTexture(
          { texture: oldNormal, mipLevel: 0, origin: srcOrg },
          { texture: nextTex.normal, mipLevel: 0, origin: dstOrg },
          tileExt
        );
        dst.key = src.key;
        dst.svtIdx = src.svtIdx;
        dst.mip = src.mip;
        dst.tx = src.tx;
        dst.ty = src.ty;
        dst.lastUsedFrame = src.lastUsedFrame;
        const mat = this._materialsBySvtIdx[dst.svtIdx];
        if (mat !== undefined && dst.key !== undefined) {
          mat.residentTiles.set(dst.key, dst.slotIndex);
          mat.ptDirtyMaxMip = this._maxPtMip;
        }
      }
      this._backend.device.queue.submit([enc.finish()]);
    }

    this._physAlbedoTex = nextTex.albedo;
    this._physArmTex = nextTex.arm;
    this._physNormalTex = nextTex.normal;
    this._poolSlots = nextSlots;
    this._freshSlotFrames.clear();
    this._poolSlotsPerRow = nextSide;
    this._poolAtlasDim = nextAtlasDim;
    this._poolShrinkCount++;
    this._onPoolOrTailTexturesRecreated();
    this._rebuildDirtyPageTables();
    this._writeHeaderUniform();
    this.flushUniforms();

    oldAlbedo.destroy();
    oldArm.destroy();
    oldNormal.destroy();
  }

  protected _computePoolBytes(): number {
    if (this._poolSlotsPerRow <= 0) {
      return 0;
    }
    const dim = this._poolAtlasDim;
    const blocksPerSide = dim / this._formats.blockSize;
    return blocksPerSide * blocksPerSide * this._formats.bytesPerBlock * 3;
  }

  protected _computeTailBytes(): number {
    if (this._tailDim < this._tailTargetDim) {
      return 0;
    }
    let singleChannel = 0;
    for (let m = 0; m < this._tailMipCount; m++) {
      const d = Math.max(4, this._tailDim >>> m);
      const blocks = Math.max(1, Math.ceil(d / this._formats.blockSize));
      singleChannel += blocks * blocks * this._formats.bytesPerBlock;
    }
    return singleChannel * 3 * this._tailLayers;
  }

  protected _computeMetaBytes(): number {
    const pageTableBytes = (64 * 64 + 32 * 32 + 16 * 16 + 8 * 8 + 4 * 4 + 2 * 2) * 4 * SVT_MAX_MATERIALS;
    return pageTableBytes + SVT_FB_BYTES * 3 + SVT_UNIFORM_BYTES;
  }

  protected _activeFeedbackMaterialCount(): number {
    for (let i = SVT_MAX_MATERIALS - 1; i >= 0; i--) {
      const entry = this._materialsBySvtIdx[i];
      if (entry !== undefined && entry.alive) {
        return i + 1;
      }
    }
    return 0;
  }

  protected _markMaterialSlotDirty(slot: number): void {
    if (slot < this._dirtyMatMinSlot) {
      this._dirtyMatMinSlot = slot;
    }
    if (slot > this._dirtyMatMaxSlot) {
      this._dirtyMatMaxSlot = slot;
    }
  }

  protected _writeHeaderUniform(): void {
    const poolResetBit = this._poolResetFreshFrame === this._frameCounter ? 2 : 0;
    this._uniformU32[0] = (this._heatmapOverlay ? 1 : 0) | poolResetBit;
    this._uniformU32[1] = this._frameCounter >>> 0;
    this._uniformU32[2] = this._materialsBySlot.size >>> 0;
    this._uniformU32[3] = this._maxPtMip >>> 0;
    this._uniformF32[4] = this._vtMipBias;
    this._uniformF32[5] = this._poolAtlasDim > SVT_DUMMY_DIM ? this._poolAtlasDim : SVT_ATLAS_DIM;
    this._uniformF32[6] = SVT_MAX_VIRTUAL_DIM;
    this._uniformF32[7] = SVT_MAX_ANISO_LOG2;
    this._headerDirty = true;
  }

  protected _collectMaterialSnapshots(): SvtMaterialDiagnosticsSummary {
    let usedSlots = 0;
    for (const s of this._poolSlots) {
      if (s.key !== undefined) {
        usedSlots++;
      }
    }

    let total8k = 0;
    let total4k = 0;
    let total2k = 0;
    let total1k = 0;
    let total512 = 0;
    let total256 = 0;
    let maxVirtualDim = 4096;
    const materials: SvtMaterialPageTableSnapshot[] = [];

    for (let i = 0; i < SVT_MAX_MATERIALS; i++) {
      const entry = this._materialsBySvtIdx[i];
      if (entry === undefined || !entry.alive) {
        continue;
      }
      if (entry.virtualDimension > maxVirtualDim) {
        maxVirtualDim = entry.virtualDimension;
      }
      let m8k = 0;
      let m4k = 0;
      let m2k = 0;
      let m1k = 0;
      let m512 = 0;
      let m256 = 0;
      for (const poolIdx of entry.residentTiles.values()) {
        const s = this._poolSlots[poolIdx];
        if (s === undefined) {
          continue;
        }
        if (s.mip === 0) {
          m8k++;
        } else if (s.mip === 1) {
          m4k++;
        } else if (s.mip === 2) {
          m2k++;
        } else if (s.mip === 3) {
          m1k++;
        } else if (s.mip === 4) {
          m512++;
        } else if (s.mip === 5) {
          m256++;
        }
      }
      total8k += m8k;
      total4k += m4k;
      total2k += m2k;
      total1k += m1k;
      total512 += m512;
      total256 += m256;

      // Unified tier encoding (0=tail, 1=256, 2=512, 3=1K, 4=2K, 5=4K, 6=8K) + bit3(8)=visible.
      const chars32 = new Array<string>(1024);
      for (let y32 = 0; y32 < 32; y32++) {
        for (let x32 = 0; x32 < 32; x32++) {
          const idx32 = y32 * 32 + x32;
          const pt = entry.ptMip1[idx32]!;
          const resPtMip = (pt >>> 16) & 0xf;
          const tier = resPtMip <= this._maxPtMip ? Math.min(5, 6 - resPtMip) : 0;
          let vis = 0;
          for (let dy = 0; dy < 2 && vis === 0; dy++) {
            const rowBase = (y32 * 2 + dy) * 64;
            for (let dx = 0; dx < 2; dx++) {
              const c64 = rowBase + x32 * 2 + dx;
              if ((entry.visibleMask64[c64 >>> 5]! & (1 << (c64 & 31))) !== 0) {
                vis = 8;
                break;
              }
            }
          }
          chars32[idx32] = String.fromCharCode(48 + (tier | vis));
        }
      }

      let grid64: string | undefined;
      if (entry.virtualDimension >= 8192) {
        const chars64 = new Array<string>(4096);
        for (let idx = 0; idx < 4096; idx++) {
          const pt = entry.ptMip0[idx]!;
          const resPtMip = (pt >>> 16) & 0xf;
          const tier = resPtMip <= this._maxPtMip ? 6 - resPtMip : 0;
          const vis = (entry.visibleMask64[idx >>> 5]! & (1 << (idx & 31))) !== 0 ? 8 : 0;
          chars64[idx] = String.fromCharCode(48 + (tier | vis));
        }
        grid64 = chars64.join('');
      }

      materials.push({
        name: entry.name,
        slot: entry.slot,
        virtualDimension: entry.virtualDimension,
        tiles8k: m8k,
        tiles4k: m4k,
        tiles2k: m2k,
        tiles1k: m1k,
        tiles512: m512,
        ...(this._maxPtMip >= 5 ? { tiles256: m256 } : {}),
        gpuVisible: entry.gpuVisible,
        gpuDemandedDimension: entry.gpuDemandedDimension,
        gpuRequiredTexels: entry.gpuRequiredTexels,
        grid32: chars32.join(''),
        ...(grid64 === undefined ? {} : { grid64 }),
      });
    }

    return {
      usedSlots,
      maxVirtualDim,
      total8k,
      total4k,
      total2k,
      total1k,
      total512,
      total256,
      materials,
    };
  }

  protected _destroyBaseResources(): void {
    for (const entry of this._materialsBySlot.values()) {
      entry.alive = false;
      entry.controller.abort();
    }
    this._materialsBySlot.clear();
    this._materialsBySvtIdx.fill(undefined);
    this._inFlightKeys.clear();
    this._freshSlotFrames.clear();
    this._encodedReadbackIdx = -1;
    this._feedbackEncodedThisFrame = false;
    this._uniformBuffer.destroy();
    this._pageTableTex.destroy();
    this._physAlbedoTex.destroy();
    this._physArmTex.destroy();
    this._physNormalTex.destroy();
    this._tailAlbedoTex.destroy();
    this._tailArmTex.destroy();
    this._tailNormalTex.destroy();
    this._feedbackBuffer.destroy();
    this._readbackBuffers[0].destroy();
    this._readbackBuffers[1].destroy();
  }
}
