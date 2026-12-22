import type { WebGPUBackend } from '../../../../../gpu/WebGPUBackend.js';
import type { BindGroupLayoutRecord } from '../../../../../gpu/shaders/BindGroupLayoutCache.js';
import type { PipelineHandle } from '../../../../../gpu/shaders/PipelineHandle.js';
import type { ShaderModuleHandle } from '../../../../../gpu/shaders/ShaderModuleHandle.js';
import { createShaderSource } from '../../../../../gpu/shaders/ShaderSource.js';
import highLowCode from '../../../../../gpu/shaderLibrary/translateHighLowRelativeToEye.wgsl';
import type { CacheBinding } from '../../../../../resources/CacheByteClient.js';
import type { ResourceClient } from '../../../../../resources/ResourceClient.js';
import {
  NANITE_PBR_MAX_MATERIALS,
  type NaniteSvtDiagnostics,
  type NaniteSvtMaterialPageTableSnapshot,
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
import svtFeedbackCode from './shaders/naniteSvtFeedback.wgsl';

const STAGE_FRAGMENT = 2;
const STAGE_COMPUTE = 4;
const SVT_MAX_FEEDBACK_BANKS = 24;

export const NANITE_SVT_MAX_MATERIALS = 16;
export const NANITE_SVT_UNIFORM_SLOTS = NANITE_PBR_MAX_MATERIALS;
const SVT_MATERIAL_RECORD_WORDS = 16; // 64 bytes
const SVT_UNIFORM_HEADER_WORDS = 8; // 32 bytes (debugFlags + vtParams)
const SVT_UNIFORM_BYTES =
  (SVT_UNIFORM_HEADER_WORDS + NANITE_SVT_UNIFORM_SLOTS * SVT_MATERIAL_RECORD_WORDS) * 4;

export const SVT_TILE_LOGIC = 128;
export const SVT_TILE_BORDER = 4;
export const SVT_TILE_PHYS = SVT_TILE_LOGIC + SVT_TILE_BORDER * 2; // 136 = 34 BC blocks
const SVT_SLOTS_PER_ROW = 24;
export const SVT_MAX_SLOTS = SVT_SLOTS_PER_ROW * SVT_SLOTS_PER_ROW; // 576 slots (~30.5 MiB BC7+BC7+BC5)
export const SVT_ATLAS_DIM = SVT_SLOTS_PER_ROW * SVT_TILE_PHYS; // 3264 max ceiling
const SVT_DUMMY_DIM = 4;
const SVT_POOL_SIDE_TIERS = [0, 8, 12, 16, 24] as const;
const SVT_SHRINK_HYSTERESIS_MS = 3500;
const SVT_SHRINK_HEADROOM_RATIO = 0.72;
const SVT_TILE_CHANNEL_BYTES = 34 * 34 * 16; // 18,496 B
const SVT_TILE_PACKET_BYTES = SVT_TILE_CHANNEL_BYTES * 3; // 55,488 B
const SVT_TAIL_DIM = 512;
const SVT_TAIL_MIPS = 8; // 512 -> 4px

function pickPoolSideForSlots(neededSlots: number): number {
  if (neededSlots <= 0) {
    return 0;
  }
  for (const side of SVT_POOL_SIDE_TIERS) {
    if (side * side >= neededSlots) {
      return side;
    }
  }
  return SVT_SLOTS_PER_ROW;
}

function pickShrinkTargetSide(activeDemand: number): number {
  if (activeDemand <= 0) {
    return 0;
  }
  for (const side of SVT_POOL_SIDE_TIERS) {
    if (side > 0 && activeDemand <= Math.floor(side * side * SVT_SHRINK_HEADROOM_RATIO)) {
      return side;
    }
  }
  return SVT_SLOTS_PER_ROW;
}

const SVT_FB_STRIDE = 1392; // 1024 (4K) + 256 (2K) + 64 (1K) + 32 (vis bitset) + 16 (GPU texel histogram)
const SVT_FB_BYTES = NANITE_SVT_MAX_MATERIALS * SVT_FB_STRIDE * 4;

// UE 5.9 GlobalVirtualTextureMipBias base = 0.0 (IGN stochastic mip noise provides the 0.5 center).
const BASE_MIP_BIAS = 0.0;
// 4x anisotropic mip selection (log2(4) = 2.0), staying safely inside the 4px wrapped neighbor border.
const SVT_MAX_ANISO_LOG2 = 2.0;
const ACTIVE_LOCK_FRAMES = 32;
const MAX_CONCURRENT_TILE_FETCHES = 12;
const MAX_TILE_UPLOADS_PER_FRAME = 24;
const MAX_NTC_TILES_PER_FRAME = 12;
const READBACK_INTERVAL_FRAMES = 8;
const INVALID_PT_ENTRY = 0x00ff0000;

const NANITE_SVT_FLAG_READY = 1;
const NANITE_SVT_FLAG_HAS_SVT = 2;
const NANITE_SVT_FLAG_BC5_NORMAL = 8;
const NANITE_SVT_FLAG_DOUBLE_SIDED = 16;
const NANITE_SVT_FLAG_NTC_OWNED = 32;

export type NaniteSvtPoolFormat = 'bc7-bc5' | 'rgba8';
export type NaniteSvtSourceFormat = 'bc7-bc5' | 'rgba8' | 'ntc-decode';

interface SvtSlotRecord {
  readonly slotIndex: number;
  readonly slotX: number;
  readonly slotY: number;
  key: string | undefined;
  svtIdx: number;
  mip: number;
  tx: number;
  ty: number;
  lastUsedFrame: number;
}

type SvtPendingUpload =
  | {
      readonly kind: 'bc';
      readonly svtIdx: number;
      readonly mip: number;
      readonly tx: number;
      readonly ty: number;
      readonly key: string;
      readonly data: Uint8Array;
    }
  | {
      readonly kind: 'image';
      readonly svtIdx: number;
      readonly mip: number;
      readonly tx: number;
      readonly ty: number;
      readonly key: string;
      readonly diff: ImageBitmap;
      readonly arm: ImageBitmap;
      readonly nor: ImageBitmap;
    };

interface SvtPendingNtcDecode {
  readonly svtIdx: number;
  readonly mip: number;
  readonly tx: number;
  readonly ty: number;
  readonly key: string;
  readonly patch?: ParsedNtcTilePatch;
}

interface SvtStagedNtcDecode {
  readonly job: SvtPendingNtcDecode;
  readonly poolSlot: SvtSlotRecord;
}

interface SvtMaterialEntry {
  readonly slot: number;
  readonly svtIdx: number;
  readonly name: string;
  readonly sourceFormat: NaniteSvtSourceFormat;
  readonly baseColorFactor: readonly [number, number, number, number];
  readonly roughnessFactor: number;
  readonly metallicFactor: number;
  readonly doubleSided: boolean;
  readonly uvScaleOffset: readonly [number, number, number, number];
  readonly tileUrlTemplate: string | undefined;
  readonly cacheBinding: CacheBinding | undefined;
  readonly controller: AbortController;
  readonly residentTiles: Map<string, number>; // key -> poolSlotIndex
  readonly visibleMask32: Uint32Array; // 32 words = 1024 bits (32x32)
  readonly ptMip0: Uint32Array; // 32x32
  readonly ptMip1: Uint32Array; // 16x16
  readonly ptMip2: Uint32Array; // 8x8
  ntcGpu: NtcDecodedMaterialGpu | undefined;
  onNeedNtcHighRes: (() => void) | undefined;
  ntcHighResRequested: boolean;
  ptDirty: boolean;
  gpuVisible: boolean;
  gpuDemandedDimension: number;
  gpuRequiredTexels: number;
  ready: boolean;
  alive: boolean;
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

function tileKey(svtIdx: number, mip: number, tx: number, ty: number): string {
  return `${svtIdx}:${mip}:${tx}:${ty}`;
}

/**
 * Isolated UE5-style 4K Local Tile Streaming Virtual Texture (SVT) GPU manager for MapZeta unified Nanite.
 * Uses ZERO fragment storage buffers on resolve (8/8 preserved) and collects exact per-pixel tile visibility
 * directly off MapZeta's r32uint VisBuffer via a sparse 2x4 compute feedback pass.
 */
export class NaniteSvtBank {
  readonly resolveBindGroupLayout: BindGroupLayoutRecord;

  private readonly _uniformBytes = new ArrayBuffer(SVT_UNIFORM_BYTES);
  private readonly _uniformFloats = new Float32Array(this._uniformBytes);
  private readonly _uniformUints = new Uint32Array(this._uniformBytes);

  private readonly _materialsBySlot = new Map<number, SvtMaterialEntry>();
  private readonly _materialsBySvtIdx: (SvtMaterialEntry | undefined)[] = new Array(NANITE_SVT_MAX_MATERIALS);

  private _poolSlots: SvtSlotRecord[] = [];
  private _poolSlotsPerRow = 0;
  private _poolAtlasDim = SVT_DUMMY_DIM;
  private _tailDim = SVT_DUMMY_DIM;
  private _tailMipCount = 1;
  private _tailLayers = 1;
  private _lastWantedCount = 0;
  private _lastFeedbackEncodedMs = 0;
  private _shrinkEligibleSinceMs: number | undefined;
  private _poolGrowCount = 0;
  private _poolShrinkCount = 0;
  private readonly _inFlightKeys = new Set<string>();
  private readonly _queuedUploadKeys = new Set<string>();
  private readonly _pendingUploads: SvtPendingUpload[] = [];
  private readonly _pendingNtcDecodes: SvtPendingNtcDecode[] = [];
  private readonly _pendingNtcKeys = new Set<string>();
  private readonly _stagedNtcDecodes: SvtStagedNtcDecode[] = [];
  private readonly _stagedNtcSlotIndices = new Set<number>();
  private _activeFetches = 0;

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

  private readonly _feedbackBuffer: GPUBuffer;
  private readonly _readbackBuffers: readonly GPUBuffer[];
  private readonly _readbackMapped = [false, false];
  private _readbackWriteIdx = 0;
  private _encodedReadbackIdx = -1;
  private _feedbackEncodedThisFrame = false;

  private _frameCounter = 0;
  private _heatmapOverlay = true;
  private _paused = false;
  private _vtMipBias = BASE_MIP_BIAS;
  private _hotLockedSlots = 0;
  private _biasSettleSkipReadbacks = 0;
  private _lowPressureTicks = 0;
  private _downloadedBytes = 0;
  private _cachedHits = 0;
  private _networkFetches = 0;
  private _tileRequestCount = 0;
  private _uniformDirty = true;
  private _destroyed = false;

  private _resolveBindGroup: GPUBindGroup;

  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _resources: ResourceClient,
    private readonly _poolFormat: NaniteSvtPoolFormat,
    private readonly _downloadMonitor: NaniteDownloadMonitor | undefined,
    resolveBindGroupLayout: BindGroupLayoutRecord,
    private readonly _uniformBuffer: GPUBuffer,
    private readonly _tailSampler: GPUSampler,
    private readonly _physSampler: GPUSampler,
    private readonly _pageTableTex: GPUTexture,
    private _physAlbedoTex: GPUTexture,
    private _physArmTex: GPUTexture,
    private _physNormalTex: GPUTexture,
    private _tailAlbedoTex: GPUTexture,
    private _tailArmTex: GPUTexture,
    private _tailNormalTex: GPUTexture,
    feedbackBuffer: GPUBuffer,
    readbackBuffers: readonly GPUBuffer[]
  ) {
    this.resolveBindGroupLayout = resolveBindGroupLayout;
    this._feedbackBuffer = feedbackBuffer;
    this._readbackBuffers = readbackBuffers;

    this._resolveBindGroup = this._buildResolveBindGroup();

    this._writeHeaderUniform();
    this.flushUniforms();
  }

  static async create(
    backend: WebGPUBackend,
    resources: ResourceClient,
    poolFormat: NaniteSvtPoolFormat = 'bc7-bc5',
    downloadMonitor?: NaniteDownloadMonitor
  ): Promise<NaniteSvtBank> {
    const device = backend.device;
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

    const uniformBuffer = device.createBuffer({
      label: 'nanite svt uniforms',
      size: SVT_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    const tailSampler = device.createSampler({
      label: 'nanite svt tail sampler',
      addressModeU: 'repeat',
      addressModeV: 'repeat',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      maxAnisotropy: 8,
    });

    const physSampler = device.createSampler({
      label: 'nanite svt phys sampler',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      maxAnisotropy: 8,
    });

    const pageTableTex = device.createTexture({
      label: 'nanite svt page table 32x32x16',
      size: { width: 32, height: 32, depthOrArrayLayers: NANITE_SVT_MAX_MATERIALS },
      mipLevelCount: 3,
      format: 'r32uint',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });

    const physUsage = isBc
      ? GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC
      : GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.RENDER_ATTACHMENT;
    // Start with 4x4 standby dummy pool and 4x4x1 tail placeholder (~0 MiB VRAM until tiles/materials arrive).
    const physAlbedoTex = device.createTexture({
      label: `nanite svt phys pool albedo (${resolvedFormat} standby)`,
      size: { width: SVT_DUMMY_DIM, height: SVT_DUMMY_DIM, depthOrArrayLayers: 1 },
      format: isBc ? 'bc7-rgba-unorm-srgb' : 'rgba8unorm-srgb',
      usage: physUsage,
    });
    const physArmTex = device.createTexture({
      label: `nanite svt phys pool arm (${resolvedFormat} standby)`,
      size: { width: SVT_DUMMY_DIM, height: SVT_DUMMY_DIM, depthOrArrayLayers: 1 },
      format: isBc ? 'bc7-rgba-unorm' : 'rgba8unorm',
      usage: physUsage,
    });
    const physNormalTex = device.createTexture({
      label: `nanite svt phys pool normal (${resolvedFormat} standby)`,
      size: { width: SVT_DUMMY_DIM, height: SVT_DUMMY_DIM, depthOrArrayLayers: 1 },
      format: isBc ? 'bc5-rg-unorm' : 'rgba8unorm',
      usage: physUsage,
    });

    const tailAlbedoTex = device.createTexture({
      label: `nanite svt tail albedo (${resolvedFormat} standby)`,
      size: { width: SVT_DUMMY_DIM, height: SVT_DUMMY_DIM, depthOrArrayLayers: 1 },
      mipLevelCount: 1,
      format: isBc ? 'bc7-rgba-unorm-srgb' : 'rgba8unorm-srgb',
      usage: physUsage,
    });
    const tailArmTex = device.createTexture({
      label: `nanite svt tail arm (${resolvedFormat} standby)`,
      size: { width: SVT_DUMMY_DIM, height: SVT_DUMMY_DIM, depthOrArrayLayers: 1 },
      mipLevelCount: 1,
      format: isBc ? 'bc7-rgba-unorm' : 'rgba8unorm',
      usage: physUsage,
    });
    const tailNormalTex = device.createTexture({
      label: `nanite svt tail normal (${resolvedFormat} standby)`,
      size: { width: SVT_DUMMY_DIM, height: SVT_DUMMY_DIM, depthOrArrayLayers: 1 },
      mipLevelCount: 1,
      format: isBc ? 'bc5-rg-unorm' : 'rgba8unorm',
      usage: physUsage,
    });

    const feedbackBuffer = device.createBuffer({
      label: 'nanite svt feedback buffer',
      size: SVT_FB_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    });
    const readbackBuffers = [0, 1].map((i) =>
      device.createBuffer({
        label: `nanite svt feedback readback ${i}`,
        size: SVT_FB_BYTES,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      })
    );

    return new NaniteSvtBank(
      backend,
      resources,
      resolvedFormat,
      downloadMonitor,
      resolveBindGroupLayout,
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
      readbackBuffers
    );
  }

  get poolFormat(): NaniteSvtPoolFormat {
    return this._poolFormat;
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

  get hasActiveMaterials(): boolean {
    return this._materialsBySlot.size > 0;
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
        entry.visibleMask32.byteLength;
    }
    for (const job of this._pendingUploads) {
      bytes += job.kind === 'bc' ? job.data.byteLength : SVT_TILE_PHYS * SVT_TILE_PHYS * 4 * 3;
    }
    return bytes;
  }

  get gpuBytes(): number {
    if (this._materialsBySlot.size === 0 && this._poolSlotsPerRow === 0 && this._tailDim <= SVT_DUMMY_DIM) {
      return 0;
    }
    const isBc = this._poolFormat === 'bc7-bc5';
    const physPerTex =
      this._poolSlotsPerRow > 0
        ? isBc
          ? (this._poolAtlasDim / 4) * (this._poolAtlasDim / 4) * 16
          : this._poolAtlasDim * this._poolAtlasDim * 4
        : isBc
          ? 16
          : SVT_DUMMY_DIM * SVT_DUMMY_DIM * 4;
    let tailPerLayer = 0;
    for (let m = 0; m < this._tailMipCount; m++) {
      const d = Math.max(4, this._tailDim >> m);
      tailPerLayer += isBc ? (d / 4) * (d / 4) * 16 : d * d * 4;
    }
    const pageTableBytes = (32 * 32 + 16 * 16 + 8 * 8) * 4 * NANITE_SVT_MAX_MATERIALS;
    return physPerTex * 3 + tailPerLayer * this._tailLayers * 3 + pageTableBytes;
  }

  setOptions(opts: { readonly heatmapOverlay?: boolean; readonly paused?: boolean }): void {
    if (opts.heatmapOverlay !== undefined) {
      this._heatmapOverlay = opts.heatmapOverlay;
      this._writeHeaderUniform();
    }
    if (opts.paused !== undefined) {
      this._paused = opts.paused;
    }
  }

  /** Clear physical page pool tiles and shrink the pool back to standby (0 slots) while keeping 512px tails. */
  clearPhysicalPool(): void {
    this._clearPendingUploads();
    this._pendingNtcDecodes.length = 0;
    this._pendingNtcKeys.clear();
    this._stagedNtcDecodes.length = 0;
    this._stagedNtcSlotIndices.clear();
    this._inFlightKeys.clear();
    this._vtMipBias = BASE_MIP_BIAS;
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
        entry.ptDirty = true;
      }
      this._rebuildDirtyPageTables();
      this._writeHeaderUniform();
      this.flushUniforms();
    }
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
            `${featureStyleCode}\n${svtFeedbackCode}`,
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
    readonly baseColorFactor: readonly [number, number, number, number];
    readonly roughnessFactor: number;
    readonly metallicFactor: number;
    readonly doubleSided: boolean;
    readonly uvScaleOffset: readonly [number, number, number, number];
    readonly tileUrlTemplate?: string | undefined;
    readonly cacheBinding: CacheBinding | undefined;
  }): number {
    if (!Number.isInteger(params.slot) || params.slot < 0 || params.slot >= NANITE_SVT_UNIFORM_SLOTS) {
      throw new RangeError(
        `NaniteSvtBank material slot ${params.slot} out of range 0..${NANITE_SVT_UNIFORM_SLOTS - 1}.`
      );
    }
    let svtIdx = -1;
    for (let i = 0; i < NANITE_SVT_MAX_MATERIALS; i++) {
      if (this._materialsBySvtIdx[i] === undefined) {
        svtIdx = i;
        break;
      }
    }
    if (svtIdx < 0) {
      throw new RangeError(`NaniteSvtBank exceeded ${NANITE_SVT_MAX_MATERIALS} SVT materials.`);
    }
    const entry: SvtMaterialEntry = {
      slot: params.slot,
      svtIdx,
      name: params.name,
      sourceFormat: params.sourceFormat,
      baseColorFactor: params.baseColorFactor,
      roughnessFactor: params.roughnessFactor,
      metallicFactor: params.metallicFactor,
      doubleSided: params.doubleSided,
      uvScaleOffset: params.uvScaleOffset,
      tileUrlTemplate: params.tileUrlTemplate,
      cacheBinding: params.cacheBinding,
      controller: new AbortController(),
      residentTiles: new Map(),
      visibleMask32: new Uint32Array(32),
      ptMip0: new Uint32Array(32 * 32).fill(INVALID_PT_ENTRY),
      ptMip1: new Uint32Array(16 * 16).fill(INVALID_PT_ENTRY),
      ptMip2: new Uint32Array(8 * 8).fill(INVALID_PT_ENTRY),
      ntcGpu: undefined,
      onNeedNtcHighRes: undefined,
      ntcHighResRequested: false,
      ptDirty: true,
      gpuVisible: false,
      gpuDemandedDimension: 512,
      gpuRequiredTexels: 0,
      ready: false,
      alive: true,
    };
    this._materialsBySlot.set(params.slot, entry);
    this._materialsBySvtIdx[svtIdx] = entry;
    const requiredTailLayers = Math.max(this._tailDim === SVT_TAIL_DIM ? this._tailLayers : 0, svtIdx + 1);
    if (this._tailDim !== SVT_TAIL_DIM || requiredTailLayers > this._tailLayers) {
      this._resizeTailArrays(SVT_TAIL_DIM, requiredTailLayers);
    }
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
    const prev = this._uniformUints[w + 14]!;
    const next = owned ? prev | NANITE_SVT_FLAG_NTC_OWNED : prev & ~NANITE_SVT_FLAG_NTC_OWNED;
    if (next !== prev) {
      this._uniformUints[w + 14] = next >>> 0;
      this._uniformDirty = true;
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
      if (lv.width > SVT_TAIL_DIM) {
        continue;
      }
      const mip = Math.round(Math.log2(SVT_TAIL_DIM / lv.width));
      if (mip < 0 || mip >= SVT_TAIL_MIPS) {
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
    const entry = this._materialsBySlot.get(slot);
    if (entry === undefined) {
      return;
    }
    entry.alive = false;
    entry.controller.abort();
    for (const poolIdx of entry.residentTiles.values()) {
      const s = this._poolSlots[poolIdx];
      if (s !== undefined) {
        s.key = undefined;
        s.svtIdx = -1;
        s.mip = -1;
        s.lastUsedFrame = -1;
      }
    }
    entry.residentTiles.clear();
    this._materialsBySlot.delete(slot);
    this._materialsBySvtIdx[entry.svtIdx] = undefined;

    if (slot >= 0 && slot < NANITE_SVT_UNIFORM_SLOTS) {
      const base = SVT_UNIFORM_HEADER_WORDS + slot * SVT_MATERIAL_RECORD_WORDS;
      this._uniformUints.fill(0, base, base + SVT_MATERIAL_RECORD_WORDS);
    }
    if (this._materialsBySlot.size === 0) {
      this._lastWantedCount = 0;
      this._shrinkEligibleSinceMs = undefined;
      if (this._poolSlotsPerRow > 0 && this._stagedNtcDecodes.length === 0) {
        this._shrinkPhysicalPool(0);
      }
      if (this._tailDim !== SVT_DUMMY_DIM || this._tailLayers !== 1) {
        this._resizeTailArrays(SVT_DUMMY_DIM, 1);
      }
    } else {
      let maxAliveIdx = -1;
      for (let i = 0; i < NANITE_SVT_MAX_MATERIALS; i++) {
        if (this._materialsBySvtIdx[i] !== undefined) {
          maxAliveIdx = i;
        }
      }
      const nextLayers = Math.max(1, maxAliveIdx + 1);
      if (nextLayers < this._tailLayers) {
        this._resizeTailArrays(SVT_TAIL_DIM, nextLayers);
      }
    }
    this._writeHeaderUniform();
    this.flushUniforms();
  }

  /** Upload paced physical tiles, grow/shrink the dynamic pool on demand, and update page tables before resolve. */
  pumpPhysicalUploads(nowMs = performance.now()): void {
    if (this._destroyed) {
      return;
    }
    if (this._pendingUploads.length === 0) {
      this._maybeShrinkPhysicalPool(nowMs);
      return;
    }
    let incoming = 0;
    const scanLimit = Math.min(this._pendingUploads.length, MAX_TILE_UPLOADS_PER_FRAME);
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

    while (this._pendingUploads.length > 0 && uploaded < MAX_TILE_UPLOADS_PER_FRAME) {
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
        // Pool is saturated with hot-locked active tiles; drop non-urgent tile and let vtMipBias relieve pressure.
        continue;
      }

      if (poolSlot.key !== undefined) {
        const prevMat = this._materialsBySvtIdx[poolSlot.svtIdx];
        if (prevMat !== undefined) {
          prevMat.residentTiles.delete(poolSlot.key);
          prevMat.ptDirty = true;
        }
      }

      const ox = poolSlot.slotX * SVT_TILE_PHYS;
      const oy = poolSlot.slotY * SVT_TILE_PHYS;
      if (job.kind === 'bc') {
        const diffSlice = job.data.subarray(0, SVT_TILE_CHANNEL_BYTES);
        const armSlice = job.data.subarray(SVT_TILE_CHANNEL_BYTES, SVT_TILE_CHANNEL_BYTES * 2);
        const norSlice = job.data.subarray(SVT_TILE_CHANNEL_BYTES * 2, SVT_TILE_PACKET_BYTES);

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
      entry.ptDirty = true;
      uploaded++;
    }

    if (uploaded > 0) {
      this._rebuildDirtyPageTables();
    }
  }

  /**
   * Encode paced GPU Compute NTC tile decodes directly into the SVT physical page pool
   * (136x136 with exact 4px periodic wrapped neighbor border, <= 12 tiles/frame = ~0.35 ms on RTX 4080).
   */
  encodeNtcTileDecodes(encoder: GPUCommandEncoder, decoder: NtcGpuDecoder, resetCursor = true): void {
    if (this._destroyed || this._pendingNtcDecodes.length === 0) {
      return;
    }
    // Grow physical pool BEFORE encoding any commands into `encoder` so no in-flight commands reference old textures.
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
      const cm = entry.ntcGpu.header.colorMips[job.mip];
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
              job.mip,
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
              job.mip,
              job.tx * SVT_TILE_LOGIC - SVT_TILE_BORDER,
              job.ty * SVT_TILE_LOGIC - SVT_TILE_BORDER,
              SVT_TILE_PHYS,
              SVT_TILE_PHYS,
              copyTarget
            );
      if (!ok) {
        // Uniform or patch ring full for this frame; push back for next frame.
        this._pendingNtcDecodes.unshift(job);
        this._pendingNtcKeys.add(job.key);
        break;
      }
      // Defer residentTiles/pageTable promotion until settle(true) confirms submission,
      // but if this decode overwrites an existing LRU slot before this frame's resolve pass,
      // temporarily unmap that evicted slot from _pageTableTex so this frame falls back cleanly to 512px tail.
      if (poolSlot.key !== undefined) {
        const prevMat = this._materialsBySvtIdx[poolSlot.svtIdx];
        if (prevMat !== undefined) {
          prevMat.ptDirty = true;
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

  /**
   * Encode sparse 2x4 GPU feedback compute pass directly off VisBuffer and stage async readback every 8 frames.
   */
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

    // Every 8 frames (full 2x4 jitter coverage), snapshot feedback buffer into async MAP_READ ring;
    // mapAsync is triggered only after settle(true) confirms frame command submission.
    if (this._frameCounter % READBACK_INTERVAL_FRAMES === 0 && this._encodedReadbackIdx === -1) {
      const rbIdx = this._readbackWriteIdx;
      if (!this._readbackMapped[rbIdx]) {
        const rbBuf = this._readbackBuffers[rbIdx]!;
        encoder.copyBufferToBuffer(this._feedbackBuffer, 0, rbBuf, 0, SVT_FB_BYTES);
        encoder.clearBuffer(this._feedbackBuffer, 0, SVT_FB_BYTES);
        this._encodedReadbackIdx = rbIdx;
      }
    }
  }

  /**
   * Commit or roll back encoder-coupled NTC tile decodes and feedback readback at FrameTransaction settlement.
   */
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
            const prevMat = this._materialsBySvtIdx[poolSlot.svtIdx];
            if (prevMat !== undefined) {
              prevMat.residentTiles.delete(poolSlot.key);
              prevMat.ptDirty = true;
            }
          }
          poolSlot.key = job.key;
          poolSlot.svtIdx = job.svtIdx;
          poolSlot.mip = job.mip;
          poolSlot.tx = job.tx;
          poolSlot.ty = job.ty;
          poolSlot.lastUsedFrame = this._frameCounter;
          entry.residentTiles.set(job.key, poolSlot.slotIndex);
          entry.ptDirty = true;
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
              prevMat.ptDirty = true;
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
    if (!this._uniformDirty || this._destroyed) {
      return;
    }
    this._backend.device.queue.writeBuffer(this._uniformBuffer, 0, this._uniformBytes);
    this._uniformDirty = false;
  }

  inspectDiagnostics(): NaniteSvtDiagnostics {
    let usedSlots = 0;
    for (const s of this._poolSlots) {
      if (s.key !== undefined) {
        usedSlots++;
      }
    }

    let total4k = 0;
    let total2k = 0;
    let total1k = 0;
    const materials: NaniteSvtMaterialPageTableSnapshot[] = [];

    for (let i = 0; i < NANITE_SVT_MAX_MATERIALS; i++) {
      const entry = this._materialsBySvtIdx[i];
      if (entry === undefined || !entry.alive) {
        continue;
      }
      let m4k = 0;
      let m2k = 0;
      let m1k = 0;
      for (const poolIdx of entry.residentTiles.values()) {
        const s = this._poolSlots[poolIdx];
        if (s === undefined) {
          continue;
        }
        if (s.mip === 0) {
          m4k++;
        } else if (s.mip === 1) {
          m2k++;
        } else if (s.mip === 2) {
          m1k++;
        }
      }
      total4k += m4k;
      total2k += m2k;
      total1k += m1k;

      // Build compact 1024-char string encoding 32x32 virtual page state:
      // bits 0..1: 0=512 fallback, 1=1K, 2=2K, 3=4K; bit 2: currently visible (white dot).
      const chars = new Array<string>(1024);
      for (let idx = 0; idx < 1024; idx++) {
        const pt = entry.ptMip0[idx]!;
        const resMip = (pt >>> 16) & 0xf;
        let tier = 0;
        if (resMip === 0) {
          tier = 3;
        } else if (resMip === 1) {
          tier = 2;
        } else if (resMip === 2) {
          tier = 1;
        }
        const vis = (entry.visibleMask32[idx >>> 5]! & (1 << (idx & 31))) !== 0 ? 4 : 0;
        chars[idx] = String(tier | vis);
      }
      materials.push({
        name: entry.name,
        slot: entry.slot,
        tiles4k: m4k,
        tiles2k: m2k,
        tiles1k: m1k,
        gpuVisible: entry.gpuVisible,
        gpuDemandedDimension: entry.gpuDemandedDimension,
        gpuRequiredTexels: entry.gpuRequiredTexels,
        grid32: chars.join(''),
      });
    }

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
      poolSlotsUsed: usedSlots,
      poolSlotsAllocated: this._poolSlots.length,
      poolSlotsMax: SVT_MAX_SLOTS,
      poolAtlasDim: this._poolAtlasDim,
      tailLayers: this._tailLayers,
      hotLockedSlots: this._hotLockedSlots,
      vtMipBias: Number(this._vtMipBias.toFixed(2)),
      tiles4k: total4k,
      tiles2k: total2k,
      tiles1k: total1k,
      totalVirtualTiles4k: materials.length * 1024,
      tileRequestCount: this._tileRequestCount,
      materials,
    };
  }

  private async _consumeReadbackAsync(rbIdx: number, rbBuf: GPUBuffer): Promise<void> {
    try {
      await rbBuf.mapAsync(1 /* GPUMapMode.READ */);
      if (this._destroyed) {
        rbBuf.unmap();
        return;
      }
      const view = new Uint32Array(rbBuf.getMappedRange());
      this._processFeedbackCounts(view);
      rbBuf.unmap();
    } catch {
      // Ignore device-lost or teardown aborts.
    } finally {
      this._readbackMapped[rbIdx] = false;
    }
  }

  private _processFeedbackCounts(counts: Uint32Array): void {
    if (this._biasSettleSkipReadbacks > 0) {
      this._biasSettleSkipReadbacks--;
      return;
    }

    const frame = this._frameCounter;
    const wanted: { svtIdx: number; mip: number; tx: number; ty: number; key: string; weight: number }[] = [];
    const m0CoveredOfM1 = new Uint8Array(16 * 16);
    const m1CoveredOfM2 = new Uint8Array(8 * 8);

    for (let svtIdx = 0; svtIdx < NANITE_SVT_MAX_MATERIALS; svtIdx++) {
      const entry = this._materialsBySvtIdx[svtIdx];
      if (entry === undefined || !entry.alive || !entry.ready) {
        continue;
      }
      const base = svtIdx * SVT_FB_STRIDE;

      // Copy exact 32x32 visible cell bitset for the UV Virtual Page Table white dots.
      let anyVisiblePixel = false;
      for (let w = 0; w < 32; w++) {
        const word = counts[base + 1344 + w]!;
        entry.visibleMask32[w] = word;
        if (word !== 0) {
          anyVisiblePixel = true;
        }
      }

      m0CoveredOfM1.fill(0);
      m1CoveredOfM2.fill(0);
      let minDemandedMip = 3; // 3 = 512px tail

      // Mip 0 (4K: 32x32) with Camera SVT grazing-edge noise suppression.
      for (let i = 0; i < 1024; i++) {
        const w0 = counts[base + i]!;
        if (w0 === 0) {
          continue;
        }
        const tx = i & 31;
        const ty = i >>> 5;
        const p1Idx = (ty >>> 1) * 16 + (tx >>> 1);
        const w1 = counts[base + 1024 + p1Idx]!;
        if (w0 <= 2 && w1 >= 16) {
          continue;
        }
        m0CoveredOfM1[p1Idx] = m0CoveredOfM1[p1Idx]! + 1;
        if (minDemandedMip > 0) {
          minDemandedMip = 0;
        }
        wanted.push({ svtIdx, mip: 0, tx, ty, key: tileKey(svtIdx, 0, tx, ty), weight: w0 });
      }

      // Mip 1 (2K: 16x16) — skip when all 4 child 4K tiles are already demanded!
      for (let i = 0; i < 256; i++) {
        const w1 = counts[base + 1024 + i]!;
        if (w1 === 0) {
          continue;
        }
        const tx = i & 15;
        const ty = i >>> 4;
        const p2Idx = (ty >>> 1) * 8 + (tx >>> 1);
        if (m0CoveredOfM1[i] === 4) {
          m1CoveredOfM2[p2Idx] = m1CoveredOfM2[p2Idx]! + 1;
          continue;
        }
        const w2 = counts[base + 1280 + p2Idx]!;
        if (w1 <= 2 && w2 >= 16) {
          continue;
        }
        m1CoveredOfM2[p2Idx] = m1CoveredOfM2[p2Idx]! + 1;
        if (minDemandedMip > 1) {
          minDemandedMip = 1;
        }
        wanted.push({ svtIdx, mip: 1, tx, ty, key: tileKey(svtIdx, 1, tx, ty), weight: w1 });
      }

      // Mip 2 (1K: 8x8) — skip when all 4 child 2K regions are already covered!
      for (let i = 0; i < 64; i++) {
        const w2 = counts[base + 1280 + i]!;
        if (w2 === 0 || m1CoveredOfM2[i] === 4) {
          continue;
        }
        const tx = i & 7;
        const ty = i >>> 3;
        if (minDemandedMip > 2) {
          minDemandedMip = 2;
        }
        wanted.push({ svtIdx, mip: 2, tx, ty, key: tileKey(svtIdx, 2, tx, ty), weight: w2 });
      }

      entry.gpuVisible = anyVisiblePixel;
      entry.gpuDemandedDimension = anyVisiblePixel ? 4096 >>> minDemandedMip : 512;

      // Decode true 98th-percentile GPU screen-space texel demand from the 16-bin log2 histogram.
      let totalHistSamples = 0;
      for (let b = 0; b < 16; b++) {
        totalHistSamples += counts[base + 1376 + b]!;
      }
      if (totalHistSamples === 0) {
        entry.gpuRequiredTexels = 0;
      } else {
        const targetRank = Math.max(1, Math.ceil(totalHistSamples * 0.98));
        let accum = 0;
        let p98Bin = 0;
        for (let b = 0; b < 16; b++) {
          accum += counts[base + 1376 + b]!;
          if (accum >= targetRank) {
            p98Bin = b;
            break;
          }
        }
        entry.gpuRequiredTexels = Math.round(Math.pow(2, 6.25 + p98Bin * 0.5));
      }
    }

    // Pin ALL currently visible resident tiles FIRST so UE5 Pin Guard never evicts active tiles!
    const missing: typeof wanted = [];
    for (const t of wanted) {
      const entry = this._materialsBySvtIdx[t.svtIdx]!;
      const poolIdx = entry.residentTiles.get(t.key);
      if (poolIdx !== undefined) {
        this._poolSlots[poolIdx]!.lastUsedFrame = frame;
      } else if (
        !this._paused &&
        !this._inFlightKeys.has(t.key) &&
        !this._queuedUploadKeys.has(t.key) &&
        !this._pendingNtcKeys.has(t.key)
      ) {
        missing.push(t);
      }
    }

    // Update UE5 adaptive pool oversubscription guard (aligned with Camera SVT 80% / 42% watermarks).
    let hotCount = 0;
    for (const s of this._poolSlots) {
      if (s.key !== undefined && frame - s.lastUsedFrame <= ACTIVE_LOCK_FRAMES) {
        hotCount++;
      }
    }
    this._hotLockedSlots = hotCount;
    this._lastWantedCount = wanted.length;
    if (pickShrinkTargetSide(Math.max(hotCount, wanted.length)) >= this._poolSlotsPerRow) {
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
    } else if (wanted.length < lowWater && this._vtMipBias > BASE_MIP_BIAS && this._activeFetches === 0) {
      this._lowPressureTicks++;
      if (this._lowPressureTicks >= 4) {
        this._vtMipBias = Number(Math.max(BASE_MIP_BIAS, this._vtMipBias - 0.25).toFixed(2));
        this._lowPressureTicks = 0;
        this._biasSettleSkipReadbacks = 1;
      }
    } else {
      this._lowPressureTicks = 0;
    }
    if (Math.abs(this._vtMipBias - prevBias) > 1e-4) {
      this._writeHeaderUniform();
    }

    if (this._paused || biasJustBumped || missing.length === 0) {
      return;
    }

    // Schedule highest-priority missing tiles (coarse-first tie-breaker among demanded tiles, then weight).
    missing.sort((a, b) => (b.mip !== a.mip ? b.mip - a.mip : b.weight - a.weight));
    for (const req of missing) {
      const entry = this._materialsBySvtIdx[req.svtIdx];
      if (entry === undefined || !entry.alive) {
        continue;
      }
      if (entry.sourceFormat === 'ntc-decode') {
        if (entry.ntcGpu === undefined) {
          continue;
        }
        // When local NTC patch tile template is available, stream only ~9.5 KB 4K patches via standard SVT fetch!
        if (entry.tileUrlTemplate === undefined) {
          const cm = entry.ntcGpu.header.colorMips[req.mip];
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
      if (this._activeFetches >= MAX_CONCURRENT_TILE_FETCHES) {
        continue;
      }
      if (this._inFlightKeys.has(req.key)) {
        continue;
      }
      this._launchTileFetch(req.svtIdx, req.mip, req.tx, req.ty, req.key);
    }
  }

  private _launchTileFetch(svtIdx: number, mip: number, tx: number, ty: number, key: string): void {
    const entry = this._materialsBySvtIdx[svtIdx];
    if (entry === undefined || !entry.alive || this._destroyed || entry.tileUrlTemplate === undefined) {
      return;
    }
    const url = entry.tileUrlTemplate
      .replace('{mip}', String(mip))
      .replace('{tx}', String(tx))
      .replace('{ty}', String(ty));

    this._inFlightKeys.add(key);
    this._activeFetches++;
    this._tileRequestCount++;

    const shortMat = entry.name.replace(/^modular_factory_facade_|^Camera_01_/, '');
    const tierTag = mip === 0 ? '4K' : mip === 1 ? '2K' : '1K';
    const fmtTag =
      entry.sourceFormat === 'ntc-decode' ? 'NTC' : entry.sourceFormat === 'rgba8' ? 'WebP' : 'BC7';
    const expectedBytes =
      entry.sourceFormat === 'ntc-decode'
        ? mip === 0
          ? 9752
          : mip === 1
            ? 37208
            : 142046
        : entry.sourceFormat === 'rgba8'
          ? 18000
          : SVT_TILE_PACKET_BYTES;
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
        let buf: ArrayBuffer;
        if (entry.cacheBinding !== undefined) {
          const cacheKey =
            url.length <= 256
              ? url
              : `svt:${entry.sourceFormat}:${entry.name}:${mip}:${tx}:${ty}`.slice(0, 256);
          const op = entry.cacheBinding.requestOperation({ url, cacheKey, signal }, 20, onProgress);
          const blob = await op.promise;
          let accepted = false;
          const hit = entry.cacheBinding.isCacheHit?.(blob) === true;
          if (hit) {
            this._cachedHits++;
            fromCache = true;
          } else {
            this._networkFetches++;
          }
          try {
            buf = await blob.arrayBuffer();
            entry.cacheBinding.accept(blob);
            accepted = true;
          } catch (error) {
            if (!accepted) {
              entry.cacheBinding.reject(blob);
            }
            throw error;
          } finally {
            entry.cacheBinding.release(blob);
          }
        } else {
          const op = this._resources.fetch({ url, responseType: 'arraybuffer', signal }, 20, onProgress);
          const res = (await op.promise) as ArrayBuffer | Blob | { readonly blob: Blob };
          this._networkFetches++;
          if (res instanceof ArrayBuffer) {
            buf = res;
          } else {
            const blob = res instanceof Blob ? res : res.blob;
            buf = await blob.arrayBuffer();
          }
        }
        if (this._destroyed || !entry.alive || signal.aborted) {
          return;
        }
        loadedBytes = buf.byteLength;
        ok = true;
        if (entry.sourceFormat === 'ntc-decode') {
          const patch = parseNtcTilePatchPacket(buf);
          this._downloadedBytes += buf.byteLength;
          if (!this._pendingNtcKeys.has(key)) {
            this._pendingNtcKeys.add(key);
            this._pendingNtcDecodes.push({ svtIdx, mip, tx, ty, key, patch });
          }
          return;
        }
        if (entry.sourceFormat === 'rgba8') {
          if (buf.byteLength < 12) {
            return;
          }
          const hdr = new DataView(buf, 0, 12);
          const dLen = hdr.getUint32(0, true);
          const aLen = hdr.getUint32(4, true);
          const nLen = hdr.getUint32(8, true);
          if (12 + dLen + aLen + nLen > buf.byteLength) {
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
          this._downloadedBytes += buf.byteLength;
          this._queuedUploadKeys.add(key);
          this._pendingUploads.push({ kind: 'image', svtIdx, mip, tx, ty, key, diff, arm, nor });
          return;
        }
        if (buf.byteLength < SVT_TILE_PACKET_BYTES) {
          return;
        }
        this._downloadedBytes += buf.byteLength;
        this._queuedUploadKeys.add(key);
        this._pendingUploads.push({
          kind: 'bc',
          svtIdx,
          mip,
          tx,
          ty,
          key,
          data: new Uint8Array(buf, 0, SVT_TILE_PACKET_BYTES),
        });
      } catch {
        // Transient abort / cancel; next feedback cycle will retry if still visible.
      } finally {
        if (dlId !== undefined) {
          this._downloadMonitor?.finish(dlId, loadedBytes, fromCache, ok);
        }
        this._inFlightKeys.delete(key);
        this._activeFetches = Math.max(0, this._activeFetches - 1);
      }
    })();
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

  private _allocatePoolSlot(excludedSlots?: ReadonlySet<number>): SvtSlotRecord | undefined {
    // 1. Prefer an empty slot.
    for (const s of this._poolSlots) {
      if (s.key === undefined && (excludedSlots === undefined || !excludedSlots.has(s.slotIndex))) {
        return s;
      }
    }
    // 2. Evict oldest non-hot-locked LRU slot (UE5 Pin Guard).
    let best: SvtSlotRecord | undefined;
    let oldestFrame = Number.POSITIVE_INFINITY;
    const lockCutoff = this._frameCounter - ACTIVE_LOCK_FRAMES;
    for (const s of this._poolSlots) {
      if (
        (excludedSlots === undefined || !excludedSlots.has(s.slotIndex)) &&
        s.lastUsedFrame < lockCutoff &&
        s.lastUsedFrame < oldestFrame
      ) {
        oldestFrame = s.lastUsedFrame;
        best = s;
      }
    }
    return best;
  }

  private _rebuildDirtyPageTables(excludedSlotIndices?: ReadonlySet<number>): void {
    const queue = this._backend.device.queue;
    for (let svtIdx = 0; svtIdx < NANITE_SVT_MAX_MATERIALS; svtIdx++) {
      const entry = this._materialsBySvtIdx[svtIdx];
      if (entry === undefined || !entry.alive || !entry.ptDirty) {
        continue;
      }
      entry.ptDirty = false;
      entry.ptMip2.fill(INVALID_PT_ENTRY);
      entry.ptMip1.fill(INVALID_PT_ENTRY);
      entry.ptMip0.fill(INVALID_PT_ENTRY);

      // Paint coarse-to-fine (mip 2 -> mip 1 -> mip 0) so finer tables smoothly inherit coarse parents!
      const paint = (mip: number) => {
        for (const poolIdx of entry.residentTiles.values()) {
          if (excludedSlotIndices !== undefined && excludedSlotIndices.has(poolIdx)) {
            continue;
          }
          const s = this._poolSlots[poolIdx];
          if (s === undefined || s.mip !== mip) {
            continue;
          }
          const packed = (s.slotX & 0xff) | ((s.slotY & 0xff) << 8) | ((mip & 0xf) << 16);
          if (mip === 2) {
            entry.ptMip2[s.ty * 8 + s.tx] = packed;
            for (let dy = 0; dy < 2; dy++) {
              for (let dx = 0; dx < 2; dx++) {
                entry.ptMip1[(s.ty * 2 + dy) * 16 + (s.tx * 2 + dx)] = packed;
              }
            }
            for (let dy = 0; dy < 4; dy++) {
              for (let dx = 0; dx < 4; dx++) {
                entry.ptMip0[(s.ty * 4 + dy) * 32 + (s.tx * 4 + dx)] = packed;
              }
            }
          } else if (mip === 1) {
            entry.ptMip1[s.ty * 16 + s.tx] = packed;
            for (let dy = 0; dy < 2; dy++) {
              for (let dx = 0; dx < 2; dx++) {
                entry.ptMip0[(s.ty * 2 + dy) * 32 + (s.tx * 2 + dx)] = packed;
              }
            }
          } else if (mip === 0) {
            entry.ptMip0[s.ty * 32 + s.tx] = packed;
          }
        }
      };
      paint(2);
      paint(1);
      paint(0);

      queue.writeTexture(
        { texture: this._pageTableTex, mipLevel: 0, origin: { x: 0, y: 0, z: svtIdx } },
        entry.ptMip0 as unknown as GPUAllowSharedBufferSource,
        { bytesPerRow: 32 * 4, rowsPerImage: 32 },
        { width: 32, height: 32, depthOrArrayLayers: 1 }
      );
      queue.writeTexture(
        { texture: this._pageTableTex, mipLevel: 1, origin: { x: 0, y: 0, z: svtIdx } },
        entry.ptMip1 as unknown as GPUAllowSharedBufferSource,
        { bytesPerRow: 16 * 4, rowsPerImage: 16 },
        { width: 16, height: 16, depthOrArrayLayers: 1 }
      );
      queue.writeTexture(
        { texture: this._pageTableTex, mipLevel: 2, origin: { x: 0, y: 0, z: svtIdx } },
        entry.ptMip2 as unknown as GPUAllowSharedBufferSource,
        { bytesPerRow: 8 * 4, rowsPerImage: 8 },
        { width: 8, height: 8, depthOrArrayLayers: 1 }
      );
    }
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
            mipLevelCount: 3,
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

  private _createPhysTextures(dim: number): {
    readonly albedo: GPUTexture;
    readonly arm: GPUTexture;
    readonly normal: GPUTexture;
  } {
    const device = this._backend.device;
    const isBc = this._poolFormat === 'bc7-bc5';
    const usage = isBc
      ? GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC
      : GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.RENDER_ATTACHMENT;
    return {
      albedo: device.createTexture({
        label: `nanite svt phys pool albedo (${this._poolFormat} ${dim})`,
        size: { width: dim, height: dim, depthOrArrayLayers: 1 },
        format: isBc ? 'bc7-rgba-unorm-srgb' : 'rgba8unorm-srgb',
        usage,
      }),
      arm: device.createTexture({
        label: `nanite svt phys pool arm (${this._poolFormat} ${dim})`,
        size: { width: dim, height: dim, depthOrArrayLayers: 1 },
        format: isBc ? 'bc7-rgba-unorm' : 'rgba8unorm',
        usage,
      }),
      normal: device.createTexture({
        label: `nanite svt phys pool normal (${this._poolFormat} ${dim})`,
        size: { width: dim, height: dim, depthOrArrayLayers: 1 },
        format: isBc ? 'bc5-rg-unorm' : 'rgba8unorm',
        usage,
      }),
    };
  }

  private _resizeTailArrays(nextDim: number, nextLayers: number): void {
    const clampedLayers = Math.max(1, Math.min(NANITE_SVT_MAX_MATERIALS, nextLayers));
    const nextMipCount = nextDim >= SVT_TAIL_DIM ? SVT_TAIL_MIPS : 1;
    if (
      nextDim === this._tailDim &&
      clampedLayers === this._tailLayers &&
      nextMipCount === this._tailMipCount
    ) {
      return;
    }
    const device = this._backend.device;
    const isBc = this._poolFormat === 'bc7-bc5';
    const usage = isBc
      ? GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC
      : GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.RENDER_ATTACHMENT;

    const nextAlbedo = device.createTexture({
      label: `nanite svt tail albedo ${nextDim}x${clampedLayers} (${this._poolFormat})`,
      size: { width: nextDim, height: nextDim, depthOrArrayLayers: clampedLayers },
      mipLevelCount: nextMipCount,
      format: isBc ? 'bc7-rgba-unorm-srgb' : 'rgba8unorm-srgb',
      usage,
    });
    const nextArm = device.createTexture({
      label: `nanite svt tail arm ${nextDim}x${clampedLayers} (${this._poolFormat})`,
      size: { width: nextDim, height: nextDim, depthOrArrayLayers: clampedLayers },
      mipLevelCount: nextMipCount,
      format: isBc ? 'bc7-rgba-unorm' : 'rgba8unorm',
      usage,
    });
    const nextNormal = device.createTexture({
      label: `nanite svt tail normal ${nextDim}x${clampedLayers} (${this._poolFormat})`,
      size: { width: nextDim, height: nextDim, depthOrArrayLayers: clampedLayers },
      mipLevelCount: nextMipCount,
      format: isBc ? 'bc5-rg-unorm' : 'rgba8unorm',
      usage,
    });

    const oldAlbedo = this._tailAlbedoTex;
    const oldArm = this._tailArmTex;
    const oldNormal = this._tailNormalTex;
    const copyLayers = Math.min(this._tailLayers, clampedLayers);
    if (this._tailDim === nextDim && nextDim >= SVT_TAIL_DIM && copyLayers > 0) {
      const enc = device.createCommandEncoder({
        label: `nanite svt tail resize ${this._tailLayers} -> ${clampedLayers}`,
      });
      const copyMips = Math.min(this._tailMipCount, nextMipCount);
      for (let m = 0; m < copyMips; m++) {
        const d = Math.max(4, nextDim >> m);
        const extent: GPUExtent3DStrict = { width: d, height: d, depthOrArrayLayers: copyLayers };
        enc.copyTextureToTexture(
          { texture: oldAlbedo, mipLevel: m, origin: { x: 0, y: 0, z: 0 } },
          { texture: nextAlbedo, mipLevel: m, origin: { x: 0, y: 0, z: 0 } },
          extent
        );
        enc.copyTextureToTexture(
          { texture: oldArm, mipLevel: m, origin: { x: 0, y: 0, z: 0 } },
          { texture: nextArm, mipLevel: m, origin: { x: 0, y: 0, z: 0 } },
          extent
        );
        enc.copyTextureToTexture(
          { texture: oldNormal, mipLevel: m, origin: { x: 0, y: 0, z: 0 } },
          { texture: nextNormal, mipLevel: m, origin: { x: 0, y: 0, z: 0 } },
          extent
        );
      }
      device.queue.submit([enc.finish()]);
    }

    this._tailAlbedoTex = nextAlbedo;
    this._tailArmTex = nextArm;
    this._tailNormalTex = nextNormal;
    this._tailDim = nextDim;
    this._tailMipCount = nextMipCount;
    this._tailLayers = clampedLayers;
    this._resolveBindGroup = this._buildResolveBindGroup();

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
      if (this._stagedNtcSlotIndices.has(s.slotIndex)) {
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
    const neededSlots = Math.min(SVT_MAX_SLOTS, Math.max(hotCount + incomingCount, this._lastWantedCount));
    const targetSide = pickPoolSideForSlots(neededSlots);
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
      // Existing slots keep identical (slotX, slotY) inside the top-left oldAtlasDim^2 sub-rect — 3 single copies!
      const enc = this._backend.device.createCommandEncoder({
        label: `nanite svt pool grow ${oldAtlasDim} -> ${nextAtlasDim}`,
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
    this._resolveBindGroup = this._buildResolveBindGroup();
    this._writeHeaderUniform();
    this.flushUniforms();

    oldAlbedo.destroy();
    oldArm.destroy();
    oldNormal.destroy();
  }

  private _maybeShrinkPhysicalPool(nowMs: number): void {
    if (
      this._poolSlotsPerRow === 0 ||
      this._activeFetches > 0 ||
      this._pendingUploads.length > 0 ||
      this._pendingNtcDecodes.length > 0 ||
      this._stagedNtcDecodes.length > 0
    ) {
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
    const targetSide = pickShrinkTargetSide(activeDemand);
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
    if (nextSide >= this._poolSlotsPerRow || this._stagedNtcDecodes.length > 0) {
      return;
    }
    const oldAlbedo = this._physAlbedoTex;
    const oldArm = this._physArmTex;
    const oldNormal = this._physNormalTex;

    if (nextSide <= 0) {
      for (const entry of this._materialsBySlot.values()) {
        if (entry.residentTiles.size > 0) {
          entry.residentTiles.clear();
          entry.ptDirty = true;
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
      this._resolveBindGroup = this._buildResolveBindGroup();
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
    // Keep the hottest tiles first; evict only cold tiles exceeding the target tier capacity.
    occupied.sort((a, b) => b.lastUsedFrame - a.lastUsedFrame);
    const kept = occupied.slice(0, nextCap);
    for (let i = nextCap; i < occupied.length; i++) {
      const evicted = occupied[i]!;
      const mat = this._materialsBySvtIdx[evicted.svtIdx];
      if (mat !== undefined && evicted.key !== undefined) {
        mat.residentTiles.delete(evicted.key);
        mat.ptDirty = true;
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
        label: `nanite svt pool shrink ${this._poolAtlasDim} -> ${nextAtlasDim}`,
      });
      const tileExtent: GPUExtent3DStrict = {
        width: SVT_TILE_PHYS,
        height: SVT_TILE_PHYS,
        depthOrArrayLayers: 1,
      };
      for (let i = 0; i < kept.length; i++) {
        const src = kept[i]!;
        const dst = nextSlots[i]!;
        const srcOrigin: GPUOrigin3DDict = {
          x: src.slotX * SVT_TILE_PHYS,
          y: src.slotY * SVT_TILE_PHYS,
          z: 0,
        };
        const dstOrigin: GPUOrigin3DDict = {
          x: dst.slotX * SVT_TILE_PHYS,
          y: dst.slotY * SVT_TILE_PHYS,
          z: 0,
        };
        enc.copyTextureToTexture(
          { texture: oldAlbedo, mipLevel: 0, origin: srcOrigin },
          { texture: nextTex.albedo, mipLevel: 0, origin: dstOrigin },
          tileExtent
        );
        enc.copyTextureToTexture(
          { texture: oldArm, mipLevel: 0, origin: srcOrigin },
          { texture: nextTex.arm, mipLevel: 0, origin: dstOrigin },
          tileExtent
        );
        enc.copyTextureToTexture(
          { texture: oldNormal, mipLevel: 0, origin: srcOrigin },
          { texture: nextTex.normal, mipLevel: 0, origin: dstOrigin },
          tileExtent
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
          mat.ptDirty = true;
        }
      }
      this._backend.device.queue.submit([enc.finish()]);
    }

    this._physAlbedoTex = nextTex.albedo;
    this._physArmTex = nextTex.arm;
    this._physNormalTex = nextTex.normal;
    this._poolSlots = nextSlots;
    this._poolSlotsPerRow = nextSide;
    this._poolAtlasDim = nextAtlasDim;
    this._poolShrinkCount++;
    this._resolveBindGroup = this._buildResolveBindGroup();
    this._rebuildDirtyPageTables();
    this._writeHeaderUniform();
    this.flushUniforms();

    oldAlbedo.destroy();
    oldArm.destroy();
    oldNormal.destroy();
  }

  private _writeHeaderUniform(): void {
    this._uniformUints[0] = this._heatmapOverlay ? 1 : 0;
    this._uniformUints[1] = this._frameCounter >>> 0;
    this._uniformUints[2] = this._materialsBySlot.size >>> 0;
    this._uniformUints[3] = 0;

    this._uniformFloats[4] = this._vtMipBias;
    this._uniformFloats[5] = this._poolAtlasDim;
    this._uniformFloats[6] = 4096;
    this._uniformFloats[7] = SVT_MAX_ANISO_LOG2;
    this._uniformDirty = true;
  }

  private _writeMaterialUniform(entry: SvtMaterialEntry): void {
    if (entry.slot < 0 || entry.slot >= NANITE_SVT_UNIFORM_SLOTS) {
      return;
    }
    const w = SVT_UNIFORM_HEADER_WORDS + entry.slot * SVT_MATERIAL_RECORD_WORDS;
    const f = this._uniformFloats;
    const u = this._uniformUints;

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

    let flags = NANITE_SVT_FLAG_HAS_SVT;
    if (entry.ready) {
      flags |= NANITE_SVT_FLAG_READY;
    }
    if (this._poolFormat === 'bc7-bc5') {
      flags |= NANITE_SVT_FLAG_BC5_NORMAL;
    }
    if (entry.doubleSided) {
      flags |= NANITE_SVT_FLAG_DOUBLE_SIDED;
    }
    u[w + 12] = entry.svtIdx >>> 0;
    u[w + 13] = entry.svtIdx >>> 0;
    u[w + 14] = flags >>> 0;
    u[w + 15] = 0;
    this._uniformDirty = true;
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
    this._clearPendingUploads();
    this._pendingNtcDecodes.length = 0;
    this._pendingNtcKeys.clear();
    this._stagedNtcDecodes.length = 0;
    this._stagedNtcSlotIndices.clear();
    this._encodedReadbackIdx = -1;
    this._feedbackEncodedThisFrame = false;
    this._inFlightKeys.clear();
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
    this._pageTableTex.destroy();
    this._physAlbedoTex.destroy();
    this._physArmTex.destroy();
    this._physNormalTex.destroy();
    this._tailAlbedoTex.destroy();
    this._tailArmTex.destroy();
    this._tailNormalTex.destroy();
    this._uniformBuffer.destroy();
    this._feedbackBuffer.destroy();
    for (const b of this._readbackBuffers) {
      b.destroy();
    }
  }
}
