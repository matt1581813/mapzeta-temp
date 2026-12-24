import type { DecodedTexturePayload } from '../../../../shared/textures/DecodedTexturePayload.js';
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
  SVT_TAIL_DIM,
  SVT_TILE_BC_CHANNEL_BYTES,
  SVT_TILE_BC_PACKET_BYTES,
  SVT_TILE_PHYS,
  SVT_UNIFORM_SLOTS,
  packSvtTileKey,
  pickSvtPoolSideForSlots,
  pickSvtShrinkTargetSide,
  resolveSvtTileUrl,
  svtMaxPtMipForTail,
  svtTailMipCount,
  type SvtControlOptions,
  type SvtDiagnostics,
  type SvtMaterialPageTableSnapshot,
  type SvtPoolFormat,
  type SvtTailDimension,
  type SvtTileCodec,
} from '../../../../shared/textures/SvtTypes.js';
import { computeTextureMipLayout, type TextureGpuFormat } from '../../../../shared/textures/TextureFormat.js';
import type { WebGPUBackend } from '../../WebGPUBackend.js';
import type { BindGroupLayoutRecord } from '../../shaders/BindGroupLayoutCache.js';
import type { CacheBinding } from '../../../resources/CacheByteClient.js';
import type { ResourceClient } from '../../../resources/ResourceClient.js';
import { TextureMipmapGenerator } from '../TextureMipmapGenerator.js';

const STAGE_FRAGMENT = 2;
const SVT_MATERIAL_RECORD_WORDS = 16; // 64 bytes
const SVT_UNIFORM_HEADER_WORDS = 8; // 32 bytes (debugFlags + vtParams)
export const SVT_UNIFORM_BYTES =
  (SVT_UNIFORM_HEADER_WORDS + SVT_UNIFORM_SLOTS * SVT_MATERIAL_RECORD_WORDS) * 4;
const SVT_FB_BYTES = SVT_MAX_MATERIALS * SVT_FB_STRIDE * 4;
const SVT_DUMMY_DIM = 4;

// UE 5.9 GlobalVirtualTextureMipBias base = 0.0 (IGN stochastic mip noise provides the 0.5 center).
const BASE_MIP_BIAS = 0.0;
const SVT_MAX_ANISO_LOG2 = 2.0; // 4x anisotropic mip selection, safe inside 4px border
const ACTIVE_LOCK_FRAMES = 32;
const MAX_CONCURRENT_TILE_FETCHES = 12;
const MAX_TILE_UPLOADS_PER_FRAME = 24;
const READBACK_INTERVAL_FRAMES = 8;

const SVT_FLAG_READY = 1;
const SVT_FLAG_HAS_SVT = 2;
const SVT_FLAG_BC5_NORMAL = 8;
const SVT_FLAG_DOUBLE_SIDED = 16;
const SVT_PT_FLAG_FRESH = 0x00100000;

interface PoolChannelFormats {
  readonly albedo: TextureGpuFormat;
  readonly arm: TextureGpuFormat;
  readonly normal: TextureGpuFormat;
  readonly isTwoChannelNormal: boolean;
  readonly compressed: boolean;
  readonly blockSize: number;
  readonly bytesPerBlock: number;
}

function describePoolFormats(poolFormat: SvtPoolFormat): PoolChannelFormats {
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

interface SvtSlotRecord {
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

interface SvtMaterialEntry {
  readonly slot: number;
  readonly svtIdx: number;
  readonly name: string;
  readonly tileCodec: SvtTileCodec;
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
  readonly ptMip0: Uint32Array; // 64x64 (8K)
  readonly ptMip1: Uint32Array; // 32x32 (4K)
  readonly ptMip2: Uint32Array; // 16x16 (2K)
  readonly ptMip3: Uint32Array; // 8x8 (1K)
  readonly ptMip4: Uint32Array; // 4x4 (512)
  readonly ptMip5: Uint32Array; // 2x2 (256)
  /** Coarsest dirty page-table mip to rebuild & cascade down to `minPtMip` (`-1` = clean). */
  ptDirtyMaxMip: number;
  gpuVisible: boolean;
  gpuDemandedDimension: number;
  gpuRequiredTexels: number;
  ready: boolean;
  alive: boolean;
}

interface WantedTile {
  readonly svtIdx: number;
  readonly mip: number;
  readonly tx: number;
  readonly ty: number;
  readonly key: number;
  readonly weight: number;
}

/**
 * Unified, pipeline-agnostic Streaming Virtual Texture (SVT) engine in `render/gpu/textures/svt/`.
 * Supports dynamic tiered physical page pools (`0/8/12/16/24`), hardware-adaptive formats
 * (`bc7-bc5` / `astc` / `etc2` / `rgba8`), configurable guaranteed resident tails (`256px` default, `128px` dense),
 * 6-level 64x64..2x2 virtual page tables (`8K/4K/2K/1K/512/256`),
 * LRU active-lock eviction, and multi-codec tile decoding (`image`, `dds`, `dds-zstd`, `ktx2-raw`, `ktx2-basisu`).
 */
export class SvtTextureBank {
  readonly forwardLayout: BindGroupLayoutRecord;

  private _poolFormat: SvtPoolFormat;
  private _formats: PoolChannelFormats;
  private _tailTargetDim: SvtTailDimension;
  private _tailTargetMips: number;
  private _maxPtMip: 4 | 5;
  private readonly _mipmapGenerator: TextureMipmapGenerator;

  private readonly _uniformBuffer: GPUBuffer;
  private readonly _uniformBytes = new ArrayBuffer(SVT_UNIFORM_BYTES);
  private readonly _uniformU32 = new Uint32Array(this._uniformBytes);
  private readonly _uniformF32 = new Float32Array(this._uniformBytes);
  private _headerDirty = true;
  private _dirtyMatMinSlot = 0;
  private _dirtyMatMaxSlot = SVT_UNIFORM_SLOTS - 1;

  private readonly _tailSampler: GPUSampler;
  private readonly _physSampler: GPUSampler;
  private readonly _pageTableTex: GPUTexture;

  private _physAlbedoTex: GPUTexture;
  private _physArmTex: GPUTexture;
  private _physNormalTex: GPUTexture;

  private _tailAlbedoTex: GPUTexture;
  private _tailArmTex: GPUTexture;
  private _tailNormalTex: GPUTexture;
  private _tailDim = SVT_DUMMY_DIM;
  private _tailMipCount = 1;
  private _tailLayers = 1;

  private readonly _feedbackBuffer: GPUBuffer;
  private readonly _readbackBuffers: readonly [GPUBuffer, GPUBuffer];
  private readonly _readbackMapped: [boolean, boolean] = [false, false];
  private readonly _readbackActiveCount: [number, number] = [0, 0];
  private _clearFeedbackHighWater = 0;
  private _readbackWriteIdx = 0;
  private _encodedReadbackIdx = -1;
  private _framePreparedThisFrame = false;
  private _feedbackEncodedThisFrame = false;
  private _lastFeedbackEncodedMs = 0;
  private _poolResetFreshFrame = -1;

  private readonly _m0CoveredOfM1 = new Uint8Array(32 * 32);
  private readonly _m1CoveredOfM2 = new Uint8Array(16 * 16);
  private readonly _m2CoveredOfM3 = new Uint8Array(8 * 8);
  private readonly _m3CoveredOfM4 = new Uint8Array(4 * 4);
  private readonly _m4CoveredOfM5 = new Uint8Array(2 * 2);

  private _forwardBindGroup: GPUBindGroup;

  private readonly _materialsBySlot = new Map<number, SvtMaterialEntry>();
  private readonly _materialsBySvtIdx: (SvtMaterialEntry | undefined)[] = new Array(SVT_MAX_MATERIALS);
  private _poolSlots: SvtSlotRecord[] = [];
  private _poolSlotsPerRow = 0;
  private _poolAtlasDim = SVT_DUMMY_DIM;
  private _hotLockedSlots = 0;
  private _lastWantedCount = 0;
  private _shrinkEligibleSinceMs: number | undefined;
  private _poolGrowCount = 0;
  private _poolShrinkCount = 0;

  private readonly _pendingUploads: SvtPendingUpload[] = [];
  private _pendingFetchQueue: WantedTile[] = [];
  private readonly _inFlightKeys = new Set<number>();
  private readonly _freshSlotFrames = new Map<
    number,
    { readonly svtIdx: number; readonly mip: number; readonly frame: number }
  >();
  private _activeFetches = 0;

  private _frameCounter = 0;
  private _vtMipBias = BASE_MIP_BIAS;
  private _lowPressureTicks = 0;
  private _biasSettleSkipReadbacks = 0;
  private _heatmapOverlay = false;
  private _paused = false;
  private _tileRequestCount = 0;
  private _tileUploadCount = 0;
  private _tileEvictionCount = 0;
  private _destroyed = false;

  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _resources: ResourceClient,
    poolFormat: SvtPoolFormat,
    tailDim: SvtTailDimension,
    forwardLayout: BindGroupLayoutRecord,
    mipmapGenerator: TextureMipmapGenerator,
    uniformBuffer: GPUBuffer,
    tailSampler: GPUSampler,
    physSampler: GPUSampler,
    pageTableTex: GPUTexture,
    physAlbedoTex: GPUTexture,
    physArmTex: GPUTexture,
    physNormalTex: GPUTexture,
    tailAlbedoTex: GPUTexture,
    tailArmTex: GPUTexture,
    tailNormalTex: GPUTexture,
    feedbackBuffer: GPUBuffer,
    readbackBuffers: readonly [GPUBuffer, GPUBuffer]
  ) {
    this._poolFormat = poolFormat;
    this._formats = describePoolFormats(poolFormat);
    this._tailTargetDim = tailDim;
    this._tailTargetMips = svtTailMipCount(tailDim);
    this._maxPtMip = svtMaxPtMipForTail(tailDim);
    this.forwardLayout = forwardLayout;
    this._mipmapGenerator = mipmapGenerator;
    this._uniformBuffer = uniformBuffer;
    this._tailSampler = tailSampler;
    this._physSampler = physSampler;
    this._pageTableTex = pageTableTex;
    this._physAlbedoTex = physAlbedoTex;
    this._physArmTex = physArmTex;
    this._physNormalTex = physNormalTex;
    this._tailAlbedoTex = tailAlbedoTex;
    this._tailArmTex = tailArmTex;
    this._tailNormalTex = tailNormalTex;
    this._feedbackBuffer = feedbackBuffer;
    this._readbackBuffers = readbackBuffers;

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
    const device = backend.device;
    const formats = describePoolFormats(poolFormat);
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

    const uniformBuffer = device.createBuffer({
      label: 'svt.uniforms',
      size: SVT_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const tailSampler = device.createSampler({
      label: 'svt.tailSampler',
      addressModeU: 'repeat',
      addressModeV: 'repeat',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      maxAnisotropy: 8,
    });
    const physSampler = device.createSampler({
      label: 'svt.physSampler',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      maxAnisotropy: 4,
    });

    const pageTableTex = device.createTexture({
      label: 'svt.pageTable 64x64x16',
      size: { width: SVT_PT_GRID_DIM, height: SVT_PT_GRID_DIM, depthOrArrayLayers: SVT_MAX_MATERIALS },
      mipLevelCount: SVT_PT_MIP_LEVELS,
      format: 'r32uint',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const empty64 = new Uint32Array(64 * 64).fill(SVT_INVALID_PT_ENTRY);
    const empty32 = new Uint32Array(32 * 32).fill(SVT_INVALID_PT_ENTRY);
    const empty16 = new Uint32Array(16 * 16).fill(SVT_INVALID_PT_ENTRY);
    const empty8 = new Uint32Array(8 * 8).fill(SVT_INVALID_PT_ENTRY);
    const empty4 = new Uint32Array(4 * 4).fill(SVT_INVALID_PT_ENTRY);
    const empty2 = new Uint32Array(2 * 2).fill(SVT_INVALID_PT_ENTRY);
    for (let layer = 0; layer < SVT_MAX_MATERIALS; layer++) {
      device.queue.writeTexture(
        { texture: pageTableTex, mipLevel: 0, origin: { x: 0, y: 0, z: layer } },
        empty64,
        { bytesPerRow: 64 * 4, rowsPerImage: 64 },
        { width: 64, height: 64, depthOrArrayLayers: 1 }
      );
      device.queue.writeTexture(
        { texture: pageTableTex, mipLevel: 1, origin: { x: 0, y: 0, z: layer } },
        empty32,
        { bytesPerRow: 32 * 4, rowsPerImage: 32 },
        { width: 32, height: 32, depthOrArrayLayers: 1 }
      );
      device.queue.writeTexture(
        { texture: pageTableTex, mipLevel: 2, origin: { x: 0, y: 0, z: layer } },
        empty16,
        { bytesPerRow: 16 * 4, rowsPerImage: 16 },
        { width: 16, height: 16, depthOrArrayLayers: 1 }
      );
      device.queue.writeTexture(
        { texture: pageTableTex, mipLevel: 3, origin: { x: 0, y: 0, z: layer } },
        empty8,
        { bytesPerRow: 8 * 4, rowsPerImage: 8 },
        { width: 8, height: 8, depthOrArrayLayers: 1 }
      );
      device.queue.writeTexture(
        { texture: pageTableTex, mipLevel: 4, origin: { x: 0, y: 0, z: layer } },
        empty4,
        { bytesPerRow: 4 * 4, rowsPerImage: 4 },
        { width: 4, height: 4, depthOrArrayLayers: 1 }
      );
      device.queue.writeTexture(
        { texture: pageTableTex, mipLevel: 5, origin: { x: 0, y: 0, z: layer } },
        empty2,
        { bytesPerRow: 2 * 4, rowsPerImage: 2 },
        { width: 2, height: 2, depthOrArrayLayers: 1 }
      );
    }

    const physUsage =
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_DST |
      GPUTextureUsage.COPY_SRC |
      (formats.compressed ? 0 : GPUTextureUsage.RENDER_ATTACHMENT);
    const tailUsage = physUsage;

    const physAlbedoTex = device.createTexture({
      label: `svt.phys.albedo standby (${poolFormat})`,
      size: { width: SVT_DUMMY_DIM, height: SVT_DUMMY_DIM, depthOrArrayLayers: 1 },
      format: formats.albedo as GPUTextureFormat,
      usage: physUsage,
    });
    const physArmTex = device.createTexture({
      label: `svt.phys.arm standby (${poolFormat})`,
      size: { width: SVT_DUMMY_DIM, height: SVT_DUMMY_DIM, depthOrArrayLayers: 1 },
      format: formats.arm as GPUTextureFormat,
      usage: physUsage,
    });
    const physNormalTex = device.createTexture({
      label: `svt.phys.normal standby (${poolFormat})`,
      size: { width: SVT_DUMMY_DIM, height: SVT_DUMMY_DIM, depthOrArrayLayers: 1 },
      format: formats.normal as GPUTextureFormat,
      usage: physUsage,
    });

    const tailAlbedoTex = device.createTexture({
      label: `svt.tail.albedo standby (${poolFormat})`,
      size: { width: SVT_DUMMY_DIM, height: SVT_DUMMY_DIM, depthOrArrayLayers: 1 },
      format: formats.albedo as GPUTextureFormat,
      usage: tailUsage,
    });
    const tailArmTex = device.createTexture({
      label: `svt.tail.arm standby (${poolFormat})`,
      size: { width: SVT_DUMMY_DIM, height: SVT_DUMMY_DIM, depthOrArrayLayers: 1 },
      format: formats.arm as GPUTextureFormat,
      usage: tailUsage,
    });
    const tailNormalTex = device.createTexture({
      label: `svt.tail.normal standby (${poolFormat})`,
      size: { width: SVT_DUMMY_DIM, height: SVT_DUMMY_DIM, depthOrArrayLayers: 1 },
      format: formats.normal as GPUTextureFormat,
      usage: tailUsage,
    });

    const feedbackBuffer = device.createBuffer({
      label: 'svt.feedback',
      size: SVT_FB_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    });
    const readback0 = device.createBuffer({
      label: 'svt.readback.0',
      size: SVT_FB_BYTES,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const readback1 = device.createBuffer({
      label: 'svt.readback.1',
      size: SVT_FB_BYTES,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });

    return new SvtTextureBank(
      backend,
      resources,
      poolFormat,
      tailDim,
      forwardLayout,
      mipmapGenerator,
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
      [readback0, readback1]
    );
  }

  get poolFormat(): SvtPoolFormat {
    return this._poolFormat;
  }

  get tailDimension(): SvtTailDimension {
    return this._tailTargetDim;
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

  get hasActiveMaterials(): boolean {
    return this._materialsBySlot.size > 0;
  }

  get gpuBytes(): number {
    if (this._materialsBySlot.size === 0 && this._poolSlotsPerRow === 0 && this._tailDim <= SVT_DUMMY_DIM) {
      return 0;
    }
    return this._computePoolBytes() + this._computeTailBytes() + this._computeMetaBytes();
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
    this._formats = describePoolFormats(nextFormat);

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
    this._clearPendingUploads();
    this._pendingFetchQueue.length = 0;
    this._inFlightKeys.clear();
    this._freshSlotFrames.clear();
    this._poolResetFreshFrame = this._frameCounter + 1;
    this._vtMipBias = BASE_MIP_BIAS;
    this._hotLockedSlots = 0;
    this._lastWantedCount = 0;
    this._shrinkEligibleSinceMs = undefined;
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

  registerMaterial(params: RegisterSvtMaterialParams): number {
    if (!Number.isInteger(params.slot) || params.slot < 0 || params.slot >= SVT_UNIFORM_SLOTS) {
      throw new RangeError(`SvtTextureBank material slot ${params.slot} out of range.`);
    }
    let svtIdx = -1;
    for (let i = 0; i < SVT_MAX_MATERIALS; i++) {
      if (this._materialsBySvtIdx[i] === undefined) {
        svtIdx = i;
        break;
      }
    }
    if (svtIdx < 0) {
      throw new RangeError(`SvtTextureBank exceeded ${SVT_MAX_MATERIALS} concurrent SVT materials.`);
    }
    const virtualDimension: 4096 | 8192 = params.virtualDimension === 8192 ? 8192 : 4096;
    const minPtMip: 0 | 1 = virtualDimension >= 8192 ? 0 : 1;
    const entry: SvtMaterialEntry = {
      slot: params.slot,
      svtIdx,
      name: params.name,
      tileCodec: params.tileCodec,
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
    this._materialsBySlot.set(params.slot, entry);
    this._materialsBySvtIdx[svtIdx] = entry;

    const reqLayers = Math.max(this._tailDim === this._tailTargetDim ? this._tailLayers : 0, svtIdx + 1);
    if (this._tailDim !== this._tailTargetDim || reqLayers > this._tailLayers) {
      this._resizeTailArrays(this._tailTargetDim, reqLayers);
    }
    this._writeMaterialUniform(entry);
    this._writeHeaderUniform();
    this._rebuildDirtyPageTables();
    this.flushUniforms();
    return svtIdx;
  }

  unregisterMaterial(slot: number): void {
    const entry = this._materialsBySlot.get(slot);
    if (entry === undefined) {
      return;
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
      }
    }
    entry.residentTiles.clear();
    if (entry.svtIdx + 1 > this._clearFeedbackHighWater) {
      this._clearFeedbackHighWater = entry.svtIdx + 1;
    }
    const base = SVT_UNIFORM_HEADER_WORDS + slot * SVT_MATERIAL_RECORD_WORDS;
    this._uniformU32.fill(0, base, base + SVT_MATERIAL_RECORD_WORDS);
    this._markMaterialSlotDirty(slot);
    this._writeHeaderUniform();
    this.flushUniforms();

    if (this._materialsBySlot.size === 0) {
      this._freshSlotFrames.clear();
      this._vtMipBias = BASE_MIP_BIAS;
      this._lowPressureTicks = 0;
      this._biasSettleSkipReadbacks = 0;
      this._lastWantedCount = 0;
      this._hotLockedSlots = 0;
      this._tileRequestCount = 0;
      this._tileUploadCount = 0;
      this._tileEvictionCount = 0;
      this._shrinkEligibleSinceMs = undefined;
      if (this._poolSlotsPerRow > 0) {
        this._shrinkPhysicalPool(0);
      }
      if (this._tailDim !== SVT_DUMMY_DIM || this._tailLayers !== 1) {
        this._resizeTailArrays(SVT_DUMMY_DIM, 1);
      }
      this._writeHeaderUniform();
      this.flushUniforms();
    }
  }

  /**
   * Upload the guaranteed 512px resident tail (zero white model) for a registered SVT material,
   * automatically routing DDS / `.dds.zst` / KTX2 Raw / KTX2 BasisU through Resource Worker `decodeTexture`
   * and WebP / JPEG / PNG through `createImageBitmap` + GPU `TextureMipmapGenerator`.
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
    const uploaded = this._drainPendingUploads();
    if (clearedFresh && uploaded === 0) {
      this._rebuildDirtyPageTables();
    }
    this._maybeShrinkPhysicalPool(performance.now());
    this._writeHeaderUniform();
    this.flushUniforms();
  }

  /**
   * Schedule periodic ping-pong async feedback readback every 8 frames (full 2x4 staggered coverage).
   * Call after the forward render pass has written fragment feedback (or right before next frame starts).
   */
  encodeFeedbackReadback(encoder: GPUCommandEncoder): void {
    if (this._destroyed || this._materialsBySlot.size === 0) {
      return;
    }
    this._feedbackEncodedThisFrame = true;
    this._lastFeedbackEncodedMs = performance.now();
    if (this._frameCounter % READBACK_INTERVAL_FRAMES === 0 && this._encodedReadbackIdx === -1) {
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

  settle(submitted: boolean): void {
    this._feedbackEncodedThisFrame = false;
    if (this._framePreparedThisFrame) {
      this._framePreparedThisFrame = false;
      if (!submitted && this._frameCounter > 0) {
        this._frameCounter--;
      }
    }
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

  inspectDiagnostics(): SvtDiagnostics {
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
    let tileCodec: SvtTileCodec = this._poolFormat === 'rgba8' ? 'image' : 'dds-zstd';

    for (let i = 0; i < SVT_MAX_MATERIALS; i++) {
      const entry = this._materialsBySvtIdx[i];
      if (entry === undefined || !entry.alive) {
        continue;
      }
      tileCodec = entry.tileCodec;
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

    const poolBytes = this._computePoolBytes();
    const tailBytes = this._computeTailBytes();
    const totalGpuBytes = this.gpuBytes;
    return {
      heatmapOverlay: this._heatmapOverlay,
      paused: this._paused,
      poolFormat: this._poolFormat,
      tileCodec,
      virtualDimension: maxVirtualDim,
      tailDimension: this._tailTargetDim,
      poolSlotsUsed: usedSlots,
      poolSlotsAllocated: this._poolSlots.length,
      poolSlotsMax: SVT_MAX_SLOTS,
      poolAtlasDim: this._poolAtlasDim,
      tailLayers: this._tailLayers,
      hotLockedSlots: this._hotLockedSlots,
      vtMipBias: Number(this._vtMipBias.toFixed(2)),
      tiles8k: total8k,
      tiles4k: total4k,
      tiles2k: total2k,
      tiles1k: total1k,
      tiles512: total512,
      ...(this._maxPtMip >= 5 ? { tiles256: total256 } : {}),
      totalVirtualTiles8k: materials.reduce(
        (s, m) => s + ((m.virtualDimension ?? 4096) >= 8192 ? 4096 : 0),
        0
      ),
      totalVirtualTiles4k: materials.length * 1024,
      tileRequests: this._tileRequestCount,
      tileUploads: this._tileUploadCount,
      tileEvictions: this._tileEvictionCount,
      poolGrowCount: this._poolGrowCount,
      poolShrinkCount: this._poolShrinkCount,
      poolBytes,
      tailBytes,
      totalGpuBytes,
      materials,
    };
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (const entry of this._materialsBySlot.values()) {
      entry.alive = false;
      entry.controller.abort();
    }
    this._materialsBySlot.clear();
    this._materialsBySvtIdx.fill(undefined);
    this._clearPendingUploads();
    this._pendingFetchQueue.length = 0;
    this._inFlightKeys.clear();
    this._freshSlotFrames.clear();
    this._mipmapGenerator.destroy();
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

  // --- Internal GPU resource & streaming helpers ---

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
      const op = cacheBinding.requestOperation({ url, signal }, 15);
      const blob = await op.promise;
      let bytes: ArrayBuffer;
      try {
        bytes = await blob.arrayBuffer();
        cacheBinding.accept(blob);
      } catch (err) {
        cacheBinding.reject(blob);
        throw err;
      } finally {
        cacheBinding.release(blob);
      }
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
    if (cacheBinding !== undefined) {
      const op = cacheBinding.requestOperation({ url, signal }, 15);
      const blob = await op.promise;
      try {
        const bmp = await createImageBitmap(blob);
        cacheBinding.accept(blob);
        return bmp;
      } catch (err) {
        cacheBinding.reject(blob);
        throw err;
      } finally {
        cacheBinding.release(blob);
      }
    }
    const op = this._resources.fetch({ url, responseType: 'blob', signal }, 15);
    const res = (await op.promise) as Blob | { readonly blob: Blob };
    const blob = res instanceof Blob ? res : res.blob;
    signal.throwIfAborted();
    return await createImageBitmap(blob);
  }

  private async _fetchArrayBuffer(
    url: string,
    cacheBinding: CacheBinding | undefined,
    signal: AbortSignal
  ): Promise<ArrayBuffer> {
    if (cacheBinding !== undefined) {
      const op = cacheBinding.requestOperation({ url, signal }, 15);
      const blob = await op.promise;
      try {
        const buf = await blob.arrayBuffer();
        cacheBinding.accept(blob);
        return buf;
      } catch (err) {
        cacheBinding.reject(blob);
        throw err;
      } finally {
        cacheBinding.release(blob);
      }
    }
    const op = this._resources.fetch({ url, responseType: 'arraybuffer', signal }, 15);
    const res = (await op.promise) as ArrayBuffer | Blob | { readonly blob: Blob };
    if (res instanceof ArrayBuffer) {
      return res;
    }
    const blob = res instanceof Blob ? res : res.blob;
    return await blob.arrayBuffer();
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
      // Single-level tail larger than target tailDim (e.g. 256px mip0 without mipchain in 128px dense mode):
      // box-downsample RGBA8 on CPU; for hardware BC/ASTC/ETC2 warn explicitly instead of silently leaving black.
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
          const nextData = new Uint8Array(nextW * nextH * 4);
          for (let y = 0; y < nextH; y++) {
            const sy0 = Math.min(curH - 1, y * 2) * curRowBytes;
            const sy1 = Math.min(curH - 1, y * 2 + 1) * curRowBytes;
            const dstRow = y * nextW * 4;
            for (let x = 0; x < nextW; x++) {
              const sx0 = Math.min(curW - 1, x * 2) * 4;
              const sx1 = Math.min(curW - 1, x * 2 + 1) * 4;
              const d = dstRow + x * 4;
              for (let c = 0; c < 4; c++) {
                nextData[d + c] =
                  (curData[sy0 + sx0 + c]! +
                    curData[sy0 + sx1 + c]! +
                    curData[sy1 + sx0 + c]! +
                    curData[sy1 + sx1 + c]! +
                    2) >>>
                  2;
              }
            }
          }
          curW = nextW;
          curH = nextH;
          curData = nextData;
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
          const nextData = new Uint8Array(nextW * nextH * 4);
          for (let y = 0; y < nextH; y++) {
            const sy0 = Math.min(curH - 1, y * 2) * curRowBytes;
            const sy1 = Math.min(curH - 1, y * 2 + 1) * curRowBytes;
            const dstRow = y * nextW * 4;
            for (let x = 0; x < nextW; x++) {
              const sx0 = Math.min(curW - 1, x * 2) * 4;
              const sx1 = Math.min(curW - 1, x * 2 + 1) * 4;
              const d = dstRow + x * 4;
              for (let c = 0; c < 4; c++) {
                nextData[d + c] =
                  (curData[sy0 + sx0 + c]! +
                    curData[sy0 + sx1 + c]! +
                    curData[sy1 + sx0 + c]! +
                    curData[sy1 + sx1 + c]! +
                    2) >>>
                  2;
              }
            }
          }
          curW = nextW;
          curH = nextH;
          curData = nextData;
          curRowBytes = nextW * 4;
        }
      } else {
        console.warn(
          `[SvtTextureBank] Decoded tail (${payload.format}, smallest ${smallest.width}x${smallest.height}) has no mip <= ${tailDim}px; tail layer ${layer} skipped.`
        );
      }
    }
  }

  private async _consumeReadbackAsync(rbIdx: number, rbBuf: GPUBuffer): Promise<void> {
    try {
      await rbBuf.mapAsync(1 /* GPUMapMode.READ */);
      try {
        if (!this._destroyed) {
          const activeCount = this._readbackActiveCount[rbIdx] ?? 0;
          const byteLen = activeCount > 0 ? activeCount * SVT_FB_STRIDE * 4 : SVT_FB_BYTES;
          const view = new Uint32Array(rbBuf.getMappedRange(0, byteLen));
          this._processFeedbackData(view, activeCount > 0 ? activeCount : SVT_MAX_MATERIALS);
        }
      } finally {
        rbBuf.unmap();
      }
    } catch {
      // Ignore unmap/abort during shutdown.
    } finally {
      this._readbackMapped[rbIdx] = false;
    }
  }

  private _processFeedbackData(data: Uint32Array, activeMaterialLimit = SVT_MAX_MATERIALS): void {
    if (this._destroyed) {
      return;
    }
    if (this._biasSettleSkipReadbacks > 0) {
      this._biasSettleSkipReadbacks--;
      return;
    }

    const frame = this._frameCounter;
    const wanted: WantedTile[] = [];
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
      let anyVis = false;
      for (let w = 0; w < 128; w++) {
        const mask = data[base + SVT_FB_VIS_OFF + w]!;
        entry.visibleMask64[w] = mask;
        if (mask !== 0) {
          anyVis = true;
        }
      }
      entry.gpuVisible = anyVis;

      // Read 16-bin texel histogram for diagnostics (p98 demanded texels, covers 64px .. 16384px).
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

      if (entry.tileUrlTemplate === undefined) {
        entry.gpuDemandedDimension = this._tailTargetDim;
        continue;
      }

      m0CoveredOfM1.fill(0);
      m1CoveredOfM2.fill(0);
      m2CoveredOfM3.fill(0);
      m3CoveredOfM4.fill(0);
      m4CoveredOfM5.fill(0);
      let minDemandedPtMip = this._maxPtMip + 1; // 5=256 tail (Scheme A), 6=128 tail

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

      // ptMip 1 (4K: 32x32) — skip when all 4 child 8K tiles are already demanded!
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

      // ptMip 2 (2K: 16x16) — skip when all 4 child 4K tiles are already covered!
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

      // ptMip 3 (1K: 8x8) — skip when all 4 child 2K regions are already covered!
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

      // ptMip 4 (512: 4x4) — skip when all 4 child 1K regions are already covered!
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

      entry.gpuDemandedDimension = anyVis
        ? Math.min(entry.virtualDimension, Math.max(this._tailTargetDim, 8192 >>> minDemandedPtMip))
        : this._tailTargetDim;
    }

    // Pin all visible resident tiles first so LRU active-lock never evicts on-screen tiles.
    const missing: WantedTile[] = [];
    for (const w of wanted) {
      const entry = this._materialsBySvtIdx[w.svtIdx]!;
      const existingSlot = entry.residentTiles.get(w.key);
      if (existingSlot !== undefined) {
        const slotRec = this._poolSlots[existingSlot];
        if (slotRec !== undefined) {
          slotRec.lastUsedFrame = frame;
        }
      } else if (!this._paused && !this._inFlightKeys.has(w.key)) {
        missing.push(w);
      }
    }

    // Count hot-locked slots & apply UE5 adaptive pool oversubscription guard (80% / 42%).
    const lockCutoff = frame - ACTIVE_LOCK_FRAMES;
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
    } else if (wanted.length < lowWater && this._vtMipBias > BASE_MIP_BIAS) {
      this._lowPressureTicks++;
      if (this._lowPressureTicks >= 2) {
        const dropStep = wanted.length < Math.floor(lowWater * 0.6) ? 0.5 : 0.25;
        this._vtMipBias = Number(Math.max(BASE_MIP_BIAS, this._vtMipBias - dropStep).toFixed(2));
        this._lowPressureTicks = 0;
        this._biasSettleSkipReadbacks = 1;
      }
    } else {
      this._lowPressureTicks = 0;
    }
    if (Math.abs(this._vtMipBias - prevBias) > 1e-4) {
      this._writeHeaderUniform();
      this.flushUniforms();
    }

    if (this._paused || biasJustBumped || missing.length === 0) {
      this._pendingFetchQueue.length = 0;
      return;
    }

    // Prioritize highest screen-pixel coverage first and keep all 12 concurrent fetch lanes continuously saturated.
    missing.sort((a, b) => b.weight - a.weight);
    this._pendingFetchQueue = missing;
    this._pumpFetchQueue();
  }

  private _pumpFetchQueue(): void {
    if (this._destroyed || this._paused) {
      return;
    }
    while (this._activeFetches < MAX_CONCURRENT_TILE_FETCHES && this._pendingFetchQueue.length > 0) {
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

  private async _fetchTile(entry: SvtMaterialEntry, w: WantedTile): Promise<void> {
    const signal = entry.controller.signal;
    const tmpl = entry.tileUrlTemplate!;
    const hasRole = /\{role\}|%7[bB]role%7[dD]/.test(tmpl);
    // Convert unified 8K-anchored ptMip (0=8K, 1=4K, 2=2K, 3=1K) to material-local mip index
    // (for 8K: 0..3; for 4K: 0..2, preserving 100% compatibility with existing 4K tile URLs).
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
          // Packed 3-WebP packet: [lenD:u32, lenA:u32, lenN:u32] + webpD + webpA + webpN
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
        // Unified multi-codec per-channel hardware tile (DDS, DDS+Zstd, KTX2 Raw+Zstd, KTX2 BasisU)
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
        // Packed 55,488 B raw 3-channel BC7+BC7+BC5 packet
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
      // Transient fetch/abort failure; tile remains on 512px fallback and will retry if still visible.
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
    const batchCount = Math.min(MAX_TILE_UPLOADS_PER_FRAME, this._pendingUploads.length);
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
        const bpr = (SVT_TILE_PHYS / 4) * 16; // 34 * 16 = 544 B
        const rows = SVT_TILE_PHYS / 4; // 34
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
    // 1. Prefer an empty slot.
    for (const s of this._poolSlots) {
      if (s.key === undefined) {
        return s;
      }
    }
    // 2. Evict oldest non-hot-locked LRU slot (UE5 Active-Lock Pin Guard).
    let victim: SvtSlotRecord | undefined;
    let oldest = Number.POSITIVE_INFINITY;
    const lockCutoff = this._frameCounter - ACTIVE_LOCK_FRAMES;
    for (const s of this._poolSlots) {
      if (s.lastUsedFrame < lockCutoff && s.lastUsedFrame < oldest) {
        oldest = s.lastUsedFrame;
        victim = s;
      }
    }
    return victim;
  }

  private _rebuildDirtyPageTables(): void {
    const queue = this._backend.device.queue;
    for (let i = 0; i < SVT_MAX_MATERIALS; i++) {
      const entry = this._materialsBySvtIdx[i];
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

      // Cascade fallback only across rebuilt levels (inheriting already-resident coarser ancestor when dirtyMax < maxPtMip).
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
          { texture: this._pageTableTex, mipLevel: 0, origin: { x: 0, y: 0, z: entry.svtIdx } },
          entry.ptMip0,
          { bytesPerRow: 64 * 4, rowsPerImage: 64 },
          { width: 64, height: 64, depthOrArrayLayers: 1 }
        );
      }
      if (dirtyMax >= 1) {
        queue.writeTexture(
          { texture: this._pageTableTex, mipLevel: 1, origin: { x: 0, y: 0, z: entry.svtIdx } },
          entry.ptMip1,
          { bytesPerRow: 32 * 4, rowsPerImage: 32 },
          { width: 32, height: 32, depthOrArrayLayers: 1 }
        );
      }
      if (dirtyMax >= 2) {
        queue.writeTexture(
          { texture: this._pageTableTex, mipLevel: 2, origin: { x: 0, y: 0, z: entry.svtIdx } },
          entry.ptMip2,
          { bytesPerRow: 16 * 4, rowsPerImage: 16 },
          { width: 16, height: 16, depthOrArrayLayers: 1 }
        );
      }
      if (dirtyMax >= 3) {
        queue.writeTexture(
          { texture: this._pageTableTex, mipLevel: 3, origin: { x: 0, y: 0, z: entry.svtIdx } },
          entry.ptMip3,
          { bytesPerRow: 8 * 4, rowsPerImage: 8 },
          { width: 8, height: 8, depthOrArrayLayers: 1 }
        );
      }
      if (dirtyMax >= 4) {
        queue.writeTexture(
          { texture: this._pageTableTex, mipLevel: 4, origin: { x: 0, y: 0, z: entry.svtIdx } },
          entry.ptMip4,
          { bytesPerRow: 4 * 4, rowsPerImage: 4 },
          { width: 4, height: 4, depthOrArrayLayers: 1 }
        );
      }
      if (dirtyMax >= 5) {
        queue.writeTexture(
          { texture: this._pageTableTex, mipLevel: 5, origin: { x: 0, y: 0, z: entry.svtIdx } },
          entry.ptMip5,
          { bytesPerRow: 2 * 4, rowsPerImage: 2 },
          { width: 2, height: 2, depthOrArrayLayers: 1 }
        );
      }
    }
  }

  private _createPhysTextures(dim: number): {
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
    return {
      albedo: device.createTexture({
        label: `svt.phys.albedo ${dim} (${this._poolFormat})`,
        size,
        format: this._formats.albedo as GPUTextureFormat,
        usage,
      }),
      arm: device.createTexture({
        label: `svt.phys.arm ${dim} (${this._poolFormat})`,
        size,
        format: this._formats.arm as GPUTextureFormat,
        usage,
      }),
      normal: device.createTexture({
        label: `svt.phys.normal ${dim} (${this._poolFormat})`,
        size,
        format: this._formats.normal as GPUTextureFormat,
        usage,
      }),
    };
  }

  private _createTailTextures(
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
    return {
      albedo: device.createTexture({
        label: `svt.tail.albedo ${dim}x${layers} (${this._poolFormat})`,
        size,
        mipLevelCount: mipCount,
        format: this._formats.albedo as GPUTextureFormat,
        usage,
      }),
      arm: device.createTexture({
        label: `svt.tail.arm ${dim}x${layers} (${this._poolFormat})`,
        size,
        mipLevelCount: mipCount,
        format: this._formats.arm as GPUTextureFormat,
        usage,
      }),
      normal: device.createTexture({
        label: `svt.tail.normal ${dim}x${layers} (${this._poolFormat})`,
        size,
        mipLevelCount: mipCount,
        format: this._formats.normal as GPUTextureFormat,
        usage,
      }),
    };
  }

  private _resizeTailArrays(nextDim: number, nextLayers: number): void {
    const clampedLayers = Math.max(1, Math.min(SVT_MAX_MATERIALS, nextLayers));
    const nextMipCount = nextDim >= this._tailTargetDim ? this._tailTargetMips : 1;
    const next = this._createTailTextures(nextDim, nextMipCount, clampedLayers);
    const oldAlbedo = this._tailAlbedoTex;
    const oldArm = this._tailArmTex;
    const oldNormal = this._tailNormalTex;
    const copyLayers = Math.min(this._tailLayers, clampedLayers);

    if (this._tailDim === nextDim && nextDim >= this._tailTargetDim && copyLayers > 0) {
      const enc = this._backend.device.createCommandEncoder({
        label: `svt.tail.resize ${this._tailLayers}->${clampedLayers}`,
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
    this._forwardBindGroup = this._buildForwardBindGroup();

    oldAlbedo.destroy();
    oldArm.destroy();
    oldNormal.destroy();
  }

  private _ensureCapacityForIncoming(incomingCount: number): void {
    if (incomingCount <= 0 || this._poolSlotsPerRow >= SVT_SLOTS_PER_ROW) {
      return;
    }
    const lockCutoff = this._frameCounter - ACTIVE_LOCK_FRAMES;
    let freeSlots = 0;
    let evictableSlots = 0;
    for (const s of this._poolSlots) {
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
    // Grow lazily by actual resident + incoming demand so small views stay at 8x8 (64 slots) instead of jumping to 24x24!
    const neededSlots = Math.min(SVT_MAX_SLOTS, hotCount + incomingCount);
    const targetSide = pickSvtPoolSideForSlots(neededSlots);
    if (targetSide > this._poolSlotsPerRow) {
      this._growPhysicalPool(targetSide);
    }
  }

  private _growPhysicalPool(nextSide: number): void {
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
      const enc = this._backend.device.createCommandEncoder({
        label: `svt.pool.grow ${oldAtlasDim}->${nextAtlasDim}`,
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
    this._forwardBindGroup = this._buildForwardBindGroup();
    this._writeHeaderUniform();
    this.flushUniforms();

    oldAlbedo.destroy();
    oldArm.destroy();
    oldNormal.destroy();
  }

  private _maybeShrinkPhysicalPool(nowMs: number): void {
    if (this._poolSlotsPerRow === 0 || this._activeFetches > 0 || this._pendingUploads.length > 0) {
      this._shrinkEligibleSinceMs = undefined;
      return;
    }
    const lockCutoff = this._frameCounter - ACTIVE_LOCK_FRAMES;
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

  private _shrinkPhysicalPool(nextSide: number): void {
    if (nextSide >= this._poolSlotsPerRow) {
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
      this._forwardBindGroup = this._buildForwardBindGroup();
      this._rebuildDirtyPageTables();
      this._writeHeaderUniform();
      this.flushUniforms();
      oldAlbedo.destroy();
      oldArm.destroy();
      oldNormal.destroy();
      return;
    }

    const nextCap = nextSide * nextSide;
    const occupied = this._poolSlots.filter((s) => s.key !== undefined);
    occupied.sort((a, b) => b.lastUsedFrame - a.lastUsedFrame);
    const kept = occupied.slice(0, nextCap);
    for (let i = nextCap; i < occupied.length; i++) {
      const ev = occupied[i]!;
      const mat = this._materialsBySvtIdx[ev.svtIdx];
      if (mat !== undefined && ev.key !== undefined) {
        mat.residentTiles.delete(ev.key);
        if (ev.mip > mat.ptDirtyMaxMip) {
          mat.ptDirtyMaxMip = ev.mip;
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

    const enc = this._backend.device.createCommandEncoder({
      label: `svt.pool.shrink ${this._poolAtlasDim}->${nextAtlasDim}`,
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

    this._physAlbedoTex = nextTex.albedo;
    this._physArmTex = nextTex.arm;
    this._physNormalTex = nextTex.normal;
    this._poolSlots = nextSlots;
    this._freshSlotFrames.clear();
    this._poolSlotsPerRow = nextSide;
    this._poolAtlasDim = nextAtlasDim;
    this._poolShrinkCount++;
    this._forwardBindGroup = this._buildForwardBindGroup();
    this._rebuildDirtyPageTables();
    this._writeHeaderUniform();
    this.flushUniforms();

    oldAlbedo.destroy();
    oldArm.destroy();
    oldNormal.destroy();
  }

  private _computePoolBytes(): number {
    if (this._poolSlotsPerRow <= 0) {
      return 0;
    }
    const dim = this._poolAtlasDim;
    const blocksPerSide = dim / this._formats.blockSize;
    return blocksPerSide * blocksPerSide * this._formats.bytesPerBlock * 3;
  }

  private _computeTailBytes(): number {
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

  private _computeMetaBytes(): number {
    const pageTableBytes = (64 * 64 + 32 * 32 + 16 * 16 + 8 * 8 + 4 * 4 + 2 * 2) * 4 * SVT_MAX_MATERIALS;
    return pageTableBytes + SVT_FB_BYTES * 3;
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

  private _activeFeedbackMaterialCount(): number {
    for (let i = SVT_MAX_MATERIALS - 1; i >= 0; i--) {
      const entry = this._materialsBySvtIdx[i];
      if (entry !== undefined && entry.alive) {
        return i + 1;
      }
    }
    return 0;
  }

  private _markMaterialSlotDirty(slot: number): void {
    if (slot < this._dirtyMatMinSlot) {
      this._dirtyMatMinSlot = slot;
    }
    if (slot > this._dirtyMatMaxSlot) {
      this._dirtyMatMaxSlot = slot;
    }
  }

  private _writeHeaderUniform(): void {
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
    this._uniformU32[base + 12] = entry.svtIdx >>> 0; // tailLayer
    this._uniformU32[base + 13] = entry.svtIdx >>> 0; // svtMatIndex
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
