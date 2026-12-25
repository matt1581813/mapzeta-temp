import { Cartesian3, Matrix4, type BoundingSphere } from '@cesium/core';
import type { WebGPUBackend } from '../../../../gpu/WebGPUBackend.js';
import type { ManagedBufferBacking } from '../../../../gpu/buffers/GpuBufferManager.js';
import type { BindGroupLayoutRecord } from '../../../../gpu/shaders/BindGroupLayoutCache.js';
import { TextureMipmapGenerator } from '../../../../gpu/textures/TextureMipmapGenerator.js';
import type { CacheBinding } from '../../../../resources/CacheByteClient.js';
import type { ResourceClient } from '../../../../resources/ResourceClient.js';
import {
  NANITE_PBR_MATERIAL_FLAG_ACTIVE,
  NANITE_PBR_MATERIAL_FLAG_ALPHA_MASK,
  NANITE_PBR_MATERIAL_FLAG_BC5_NORMAL,
  NANITE_PBR_MATERIAL_FLAG_DOUBLE_SIDED,
  NANITE_PBR_MATERIAL_FLAG_HAS_ALBEDO,
  NANITE_PBR_MATERIAL_FLAG_HAS_ARM,
  NANITE_PBR_MATERIAL_FLAG_HAS_NORMAL,
  NANITE_PBR_MATERIAL_FLAG_NTC_OWNED,
  NANITE_PBR_MATERIAL_FLAG_SVT_OWNED,
  NANITE_PBR_MAX_MATERIALS,
  type NaniteDownloadItemKind,
  type NanitePbrMaterialStreamSnapshot,
  type NanitePbrNtcMode,
  type NanitePbrTextureDiagnostics,
  type NanitePbrTextureMipEntry,
  type NaniteSvtControlOptions,
} from '../../../../../shared/nanite/NanitePbrMaterial.js';
import { parseBcDds } from '../../../../../shared/textures/ddsReader.js';
import { SVT_TAIL_DIM, type SvtTailDimension } from '../../../../../shared/textures/SvtTypes.js';
import { NaniteDownloadMonitor } from './NaniteDownloadMonitor.js';
import { NtcTextureBank } from '../../../../gpu/textures/NtcTextureBank.js';
import {
  NTC_DECODE_TILE_SIZE,
  NtcGpuDecoder,
  type NtcDecodedMaterialGpu,
} from '../../../../gpu/codecs/ntc/NtcGpuDecoder.js';
import {
  NTC_INITIAL_HEADER_PROBE_BYTES,
  getNtcHeaderAndWeightsEndByte,
  parseNtcBinary,
  parseNtcHeaderAndWeights,
  unpackNtcLatentRange,
  type NtcLatentMipData,
  type ParsedNtcHeader,
} from '../../../../../shared/textures/ntcReader.js';
import { NaniteSvtBank, type NaniteSvtPoolFormat, type NaniteSvtSourceFormat } from './svt/NaniteSvtBank.js';

const STAGE_FRAGMENT = 2;
const MATERIAL_RECORD_FLOATS = 16;
const MATERIAL_TABLE_BYTES = NANITE_PBR_MAX_MATERIALS * MATERIAL_RECORD_FLOATS * 4;
const INITIAL_LAYER_CAPACITY = 4;
const INITIAL_ARRAY_DIMENSION = 256;
const STREAM_EVAL_INTERVAL_MS = 100;
const DEMOTE_HYSTERESIS_MS = 2200;
const MIP_FADE_IN_SPEED_MIPS_PER_SEC = 3.2;
const MIP_FADE_OUT_WINDOW_MS = 320;
const ANISO_TEXEL_HEADROOM = 1.0;
const PROMOTE_HYSTERESIS_FACTOR = 1.46;
const DEMOTE_HYSTERESIS_FACTOR = 0.64;
const HIDDEN_PRIMITIVE_SCALE = 0.5;
const MAX_CONCURRENT_PROMOTIONS_SMALL = 2;
const MAX_CONCURRENT_PROMOTIONS_LARGE = 1;
const UPLOAD_SLICE_BYTES_HIGH_HZ = 1024 * 1024;
const UPLOAD_SLICE_BYTES_60HZ = 2 * 1024 * 1024;
const SHRINK_CAMERA_IDLE_MS = 450;
const NTC_DECODE_TILES_PER_FRAME = 2;

interface PendingNtcDecodeJob {
  readonly entry: MaterialEntry;
  readonly nextDim: number;
  readonly targetArrayDim: number;
  readonly colorMipIndex: number;
  tileX: number;
  tileY: number;
}

interface StagedNtcDecodeAdvance {
  readonly job: PendingNtcDecodeJob;
  readonly prevTileX: number;
  readonly prevTileY: number;
  readonly completed: boolean;
}

interface PendingChannelSlice {
  readonly channel: 'albedo' | 'arm' | 'normal';
  readonly width: number;
  readonly height: number;
  readonly bytesPerRow: number;
  readonly data: Uint8Array;
  nextRowPx: number;
}

interface PendingPromotionUpload {
  readonly entry: MaterialEntry;
  readonly nextDim: number;
  readonly targetArrayDim: number;
  readonly channels: PendingChannelSlice[];
  channelIndex: number;
}

interface PendingStaggeredResize {
  readonly nextDim: number;
  readonly nextLayers: number;
  readonly oldDim: number;
  readonly oldLayers: number;
  step: 0 | 1 | 2;
  albedo: GPUTexture | undefined;
  arm: GPUTexture | undefined;
  normal: GPUTexture | undefined;
}

export interface FrustumPlane {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly w: number;
}

export interface MaterialLocalBox {
  readonly worldMatrix: Matrix4;
  readonly invWorldMatrix: Matrix4;
  readonly aabbMin: readonly [number, number, number];
  readonly aabbMax: readonly [number, number, number];
  readonly worldScale: number;
}

interface MaterialBoundRegion {
  readonly sphere: BoundingSphere;
  readonly texelFactor: number;
  readonly localBox: MaterialLocalBox | undefined;
}

export interface NanitePbrMaterialRegistration {
  readonly name: string;
  readonly baseColorFactor?: readonly [number, number, number, number];
  readonly roughnessFactor?: number;
  readonly metallicFactor?: number;
  readonly doubleSided?: boolean;
  readonly alphaMask?: boolean;
  readonly alphaCutoff?: number;
  readonly texCoord?: number;
  readonly albedoTexCoord?: number;
  readonly armTexCoord?: number;
  readonly normalTexCoord?: number;
  readonly uvScaleOffset?: readonly [number, number, number, number];
  readonly albedoMips?: readonly NanitePbrTextureMipEntry[];
  readonly armMips?: readonly NanitePbrTextureMipEntry[];
  readonly normalMips?: readonly NanitePbrTextureMipEntry[];
  readonly fallbackAlbedoUrl?: string;
  readonly fallbackArmUrl?: string;
  readonly fallbackNormalUrl?: string;
  readonly ntcUrl?: string;
  readonly ntcByteLength?: number;
  readonly ntcMode?: NanitePbrNtcMode;
  readonly svtEnabled?: boolean;
  readonly svtHeatmapOverlay?: boolean;
  readonly svtTailDimension?: SvtTailDimension;
  readonly svtTileUrlTemplate?: string;
  readonly svtImageTileUrlTemplate?: string;
  readonly svtNtcTileUrlTemplate?: string;
  readonly preferCompressed?: boolean;
  readonly streaming?: boolean;
  readonly initialMaxDimension?: number;
  readonly targetMaxDimension?: number;
  readonly lodBias?: number;
  readonly cacheBinding?: CacheBinding;
}

export interface NanitePbrMaterialHandle {
  readonly slot: number;
  readonly name: string;
}

interface MaterialEntry {
  readonly slot: number;
  readonly name: string;
  readonly baseColorFactor: readonly [number, number, number, number];
  readonly roughnessFactor: number;
  readonly metallicFactor: number;
  readonly doubleSided: boolean;
  readonly alphaMask: boolean;
  readonly alphaCutoff: number;
  readonly texCoord: number;
  readonly albedoTexCoord: number;
  readonly armTexCoord: number;
  readonly normalTexCoord: number;
  readonly uvScaleOffset: readonly [number, number, number, number];
  readonly albedoMips: readonly NanitePbrTextureMipEntry[];
  readonly armMips: readonly NanitePbrTextureMipEntry[];
  readonly normalMips: readonly NanitePbrTextureMipEntry[];
  readonly fallbackAlbedoUrl: string | undefined;
  readonly fallbackArmUrl: string | undefined;
  readonly fallbackNormalUrl: string | undefined;
  readonly ntcUrl: string | undefined;
  readonly ntcByteLength: number | undefined;
  readonly ntcMode: NanitePbrNtcMode;
  readonly svtEnabled: boolean;
  readonly svtSourceFormat: NaniteSvtSourceFormat;
  readonly svtTileUrlTemplate: string | undefined;
  readonly svtImageTileUrlTemplate: string | undefined;
  readonly svtNtcTileUrlTemplate: string | undefined;
  readonly usesBcChannels: boolean;
  readonly streaming: boolean;
  readonly initialMaxDimension: number;
  readonly targetMaxDimension: number;
  readonly lodBias: number;
  readonly cacheBinding: CacheBinding | undefined;
  readonly bounds: MaterialBoundRegion[];
  ntcHeader: ParsedNtcHeader | undefined;
  ntcGpu: NtcDecodedMaterialGpu | undefined;
  hasAlbedo: boolean;
  hasArm: boolean;
  hasNormal: boolean;
  residentDimension: number;
  displayDimLog2: number;
  desiredDimension: number;
  requiredTexels: number;
  maxTexelFactor: number;
  visible: boolean;
  belowDesiredSinceMs: number | undefined;
  loading: boolean;
  controller: AbortController;
  alive: boolean;
}

function mipCountForDimension(dim: number, isBc: boolean): number {
  const full = Math.floor(Math.log2(Math.max(4, dim))) + 1;
  // BC7/BC5 block size is 4x4: cap the mip chain at 4x4 so every level is block-aligned on all drivers.
  return isBc ? Math.max(1, full - 2) : Math.max(1, full);
}

function computeArrayBytes(dim: number, layers: number, isBc: boolean): number {
  const mips = mipCountForDimension(dim, isBc);
  const bytesPerPixelOrBlock = isBc ? 16 : 4;
  let perLayer = 0;
  for (let m = 0; m < mips; m++) {
    const w = Math.max(isBc ? 4 : 1, dim >> m);
    const h = w;
    perLayer += isBc
      ? Math.ceil(w / 4) * Math.ceil(h / 4) * bytesPerPixelOrBlock
      : w * h * bytesPerPixelOrBlock;
  }
  // 3 texture arrays: albedo, arm, normal.
  return perLayer * layers * 3;
}

/**
 * Compute required power-of-2 texture resolution from true 1:1 screen-space texel density:
 *   requiredTexels = (texelFactor * 0.5 * projectionY * viewportHeight / surfaceDist) * 2^(-lodBias) * headroom
 * clamped to [minDim, maxDim].
 */
export function computeRequiredTexels(
  texelFactorMetersPerUv: number,
  surfaceDistMeters: number,
  projectionY: number,
  viewportHeight: number,
  lodBias: number
): number {
  const focalPx = 0.5 * projectionY * viewportHeight;
  const dist = Math.max(surfaceDistMeters, 0.15);
  return ((texelFactorMetersPerUv * focalPx) / dist) * Math.pow(2, -lodBias) * ANISO_TEXEL_HEADROOM;
}

export function dimensionForRequiredTexels(requiredTexels: number, minDim: number, maxDim: number): number {
  let target = Math.max(4, minDim);
  // Nearest-mip rounding (+0.5 mip threshold = target * sqrt(2)), matching Camera SVT floor(log2(rho) + 0.5).
  while (target < maxDim && requiredTexels > target * Math.SQRT2) {
    target *= 2;
  }
  return Math.min(maxDim, Math.max(minDim, target));
}

function pickNextUpgradeDimension(currentDim: number, desiredDim: number, maxDim: number): number {
  const capped = Math.min(desiredDim, maxDim);
  if (currentDim >= capped) {
    return currentDim;
  }
  return Math.min(Math.max(4, currentDim) * 2, capped);
}

function aabbIntersectsLocalPlanes(
  aabbMin: readonly [number, number, number],
  aabbMax: readonly [number, number, number],
  localPlanes: readonly { x: number; y: number; z: number; w: number }[],
  planeCount: number
): boolean {
  for (let i = 0; i < planeCount; i++) {
    const p = localPlanes[i]!;
    const px = p.x >= 0 ? aabbMax[0] : aabbMin[0];
    const py = p.y >= 0 ? aabbMax[1] : aabbMin[1];
    const pz = p.z >= 0 ? aabbMax[2] : aabbMin[2];
    if (p.x * px + p.y * py + p.z * pz + p.w < 0) {
      return false;
    }
  }
  return true;
}

function transformPlanesToLocal(
  worldPlanes: readonly FrustumPlane[],
  worldMatrix: Matrix4,
  out: { x: number; y: number; z: number; w: number }[]
): number {
  const count = Math.min(worldPlanes.length, out.length);
  const m = worldMatrix;
  for (let i = 0; i < count; i++) {
    const p = worldPlanes[i]!;
    const dst = out[i]!;
    dst.x = p.x * m[0]! + p.y * m[1]! + p.z * m[2]! + p.w * m[3]!;
    dst.y = p.x * m[4]! + p.y * m[5]! + p.z * m[6]! + p.w * m[7]!;
    dst.z = p.x * m[8]! + p.y * m[9]! + p.z * m[10]! + p.w * m[11]!;
    dst.w = p.x * m[12]! + p.y * m[13]! + p.z * m[14]! + p.w * m[15]!;
  }
  return count;
}

/**
 * Scene-Worker GPU owner for unified Nanite PBR textures and material uniforms.
 * Occupies only @group(3) (1 uniform buffer + 1 anisotropic sampler + 3 texture_2d_array views, 0 storage buffers),
 * supports direct BC7/BC5 DDS block upload and standard JPG/PNG/WebP RGBA8 fallback with GPU mipmaps,
 * and promotes resident 512px tails progressively up to 4K via zero-white-model atomic swaps.
 */
export class NaniteTextureBank {
  readonly bindGroupLayout: BindGroupLayoutRecord;
  readonly ntcBank: NtcTextureBank;

  private readonly _materialUniformBacking: ManagedBufferBacking;
  private readonly _materialBuffer: GPUBuffer;
  private readonly _materialFloats = new Float32Array(NANITE_PBR_MAX_MATERIALS * MATERIAL_RECORD_FLOATS);
  private readonly _materialWords = new Uint32Array(this._materialFloats.buffer);
  private readonly _sampler: GPUSampler;
  private readonly _mipmapGenerator: TextureMipmapGenerator;
  private _ntcDecoder: NtcGpuDecoder | undefined;
  private _ntcDecoderPromise: Promise<NtcGpuDecoder> | undefined;
  private _ntcSampleCount = 0;
  private _ntcDecodeCount = 0;
  private readonly _ntcDecodeQueue: PendingNtcDecodeJob[] = [];
  private readonly _stagedNtcAdvances: StagedNtcDecodeAdvance[] = [];
  private _svtBank: NaniteSvtBank | undefined;
  private _svtBankPromise: Promise<NaniteSvtBank> | undefined;
  private _svtCount = 0;
  private _peakGpuTextureBytes = 0;
  private _peakCpuMemoryBytes = 0;
  private readonly _downloadMonitor = new NaniteDownloadMonitor();

  private _compressionMode: 'bc7-bc5' | 'rgba8';
  private _arrayDimension = INITIAL_ARRAY_DIMENSION;
  private _arrayLayers = INITIAL_LAYER_CAPACITY;
  private _albedoTexture: GPUTexture;
  private _armTexture: GPUTexture;
  private _normalTexture: GPUTexture;
  private _bindGroup: GPUBindGroup;

  private readonly _materials: (MaterialEntry | undefined)[] = new Array(NANITE_PBR_MAX_MATERIALS);
  private readonly _camPosScratch = new Cartesian3();
  private readonly _camLocalScratch = new Cartesian3();
  private readonly _localPlanesScratch = Array.from({ length: 6 }, () => ({ x: 0, y: 0, z: 0, w: 0 }));
  private _activeMaterialCount = 0;
  private _activePromotions = 0;
  private _largePromotionsInFlight = 0;
  private _lastStreamEvalMs = -1e9;
  private _lastFadeMs = -1;
  private _lastPumpMs = -1;
  private _hasFramePump = false;
  private _lastCamX = Number.NaN;
  private _lastCamY = Number.NaN;
  private _lastCamZ = Number.NaN;
  private _lastCamMoveMs = -1e9;
  private readonly _uploadQueue: PendingPromotionUpload[] = [];
  private _pendingResize: PendingStaggeredResize | undefined;
  private _downloadedBytes = 0;
  private _cachedHits = 0;
  private _networkFetches = 0;
  private _promotionCount = 0;
  private _demotionCount = 0;
  private _materialUniformDirty = false;
  private _destroyed = false;

  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _resources: ResourceClient,
    bindGroupLayout: BindGroupLayoutRecord,
    ntcBank: NtcTextureBank,
    materialUniformBacking: ManagedBufferBacking,
    compressionMode: 'bc7-bc5' | 'rgba8'
  ) {
    this.bindGroupLayout = bindGroupLayout;
    this.ntcBank = ntcBank;
    this._materialUniformBacking = materialUniformBacking;
    this._materialBuffer = materialUniformBacking.resource.resource!;
    this._compressionMode = compressionMode;
    this._mipmapGenerator = new TextureMipmapGenerator(_backend);
    this._sampler = _backend.device.createSampler({
      label: 'nanite pbr anisotropic sampler',
      addressModeU: 'repeat',
      addressModeV: 'repeat',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      maxAnisotropy: 8,
    });

    const created = this._createTextureTriplet(
      this._arrayDimension,
      this._arrayLayers,
      this._compressionMode
    );
    this._albedoTexture = created.albedo;
    this._armTexture = created.arm;
    this._normalTexture = created.normal;
    this._bindGroup = this._rebuildBindGroup();
    this._backend.device.queue.writeBuffer(this._materialBuffer, 0, this._materialFloats);
  }

  static async create(backend: WebGPUBackend, resources: ResourceClient): Promise<NaniteTextureBank> {
    const manager = backend.buffers;
    if (manager === undefined) {
      throw new Error('NaniteTextureBank requires an initialized Backend buffer manager.');
    }
    const bindGroupLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        { binding: 0, visibility: STAGE_FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: STAGE_FRAGMENT, sampler: { type: 'filtering' } },
        {
          binding: 2,
          visibility: STAGE_FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d-array' },
        },
        {
          binding: 3,
          visibility: STAGE_FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d-array' },
        },
        {
          binding: 4,
          visibility: STAGE_FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d-array' },
        },
      ],
    });
    const backing = manager.tryCreateBacking({
      label: 'nanite pbr material uniform table',
      size: MATERIAL_TABLE_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    if ('reason' in backing) {
      throw new RangeError(`Nanite PBR material uniform backing rejected: ${backing.reason}`, {
        cause: backing,
      });
    }
    const initialMode: 'bc7-bc5' | 'rgba8' = backend.supportedTextureCompressions.bc ? 'bc7-bc5' : 'rgba8';
    const ntcBank = await NtcTextureBank.create(backend);
    return new NaniteTextureBank(backend, resources, bindGroupLayout, ntcBank, backing, initialMode);
  }

  get hasMaterials(): boolean {
    return this._activeMaterialCount > 0;
  }

  get hasStandardPbrMaterials(): boolean {
    return this._activeMaterialCount - this._svtCount - this._ntcSampleCount > 0;
  }

  get hasNtcSampleMaterials(): boolean {
    return this._ntcSampleCount > 0 && this.ntcBank.hasActiveMaterials;
  }

  get hasSvtMaterials(): boolean {
    return this._svtCount > 0 && this._svtBank !== undefined && this._svtBank.hasActiveMaterials;
  }

  get svtBank(): NaniteSvtBank | undefined {
    return this._svtBank;
  }

  ensureSvtBank(
    poolFormat: NaniteSvtPoolFormat = 'bc7-bc5',
    tailDim: SvtTailDimension = SVT_TAIL_DIM
  ): Promise<NaniteSvtBank> {
    const resolved: NaniteSvtPoolFormat =
      poolFormat === 'bc7-bc5' && this._backend.supportedTextureCompressions.bc ? 'bc7-bc5' : 'rgba8';
    if (this._svtBank !== undefined) {
      if (
        this._svtCount === 0 &&
        (this._svtBank.poolFormat !== resolved || this._svtBank.tailDimension !== tailDim)
      ) {
        this._svtBank.destroy();
        this._svtBank = undefined;
        this._svtBankPromise = undefined;
      } else {
        return Promise.resolve(this._svtBank);
      }
    }
    this._svtBankPromise ??= NaniteSvtBank.create(
      this._backend,
      this._resources,
      resolved,
      this._downloadMonitor,
      tailDim
    ).then((bank) => {
      if (this._destroyed) {
        bank.destroy();
        throw new Error('NaniteTextureBank destroyed while creating NaniteSvtBank.');
      }
      this._svtBank = bank;
      for (let s = 0; s < NANITE_PBR_MAX_MATERIALS; s++) {
        const existing = this._materials[s];
        if (existing?.alive && existing.ntcMode === 'sample') {
          bank.setExternalNtcOwner(s, true);
        }
      }
      bank.flushUniforms();
      return bank;
    });
    return this._svtBankPromise;
  }

  configureSvt(options: NaniteSvtControlOptions): void {
    if (this._svtBank === undefined) {
      return;
    }
    if (options.clearPool) {
      this._svtBank.clearPhysicalPool();
    }
    this._svtBank.setOptions(options);
  }

  get bindGroup(): GPUBindGroup {
    return this._bindGroup;
  }

  get compressionMode(): 'bc7-bc5' | 'rgba8' {
    return this._compressionMode;
  }

  get arrayDimension(): number {
    return this._arrayDimension;
  }

  /** Allocate a PBR material slot, ensure compatible array format/layers, and load its resident tail (zero white model). */
  async registerMaterial(registration: NanitePbrMaterialRegistration): Promise<NanitePbrMaterialHandle> {
    this._requireAlive();
    const slot = this._allocateSlot();
    if (slot < 0) {
      throw new RangeError(`NaniteTextureBank exceeded ${NANITE_PBR_MAX_MATERIALS} material slots.`);
    }

    const wantsSvt = registration.svtEnabled === true && registration.ntcMode !== 'sample';
    let svtSourceFormat: NaniteSvtSourceFormat = 'bc7-bc5';
    let svtEnabled = false;
    if (wantsSvt) {
      if (registration.ntcMode === 'decode' && registration.ntcUrl !== undefined) {
        svtSourceFormat = 'ntc-decode';
        svtEnabled = true;
      } else if (
        registration.preferCompressed !== false &&
        this._backend.supportedTextureCompressions.bc &&
        registration.svtTileUrlTemplate !== undefined
      ) {
        svtSourceFormat = 'bc7-bc5';
        svtEnabled = true;
      } else if (registration.svtImageTileUrlTemplate !== undefined) {
        svtSourceFormat = 'rgba8';
        svtEnabled = true;
      } else if (
        this._backend.supportedTextureCompressions.bc &&
        registration.svtTileUrlTemplate !== undefined
      ) {
        svtSourceFormat = 'bc7-bc5';
        svtEnabled = true;
      }
    }

    const ntcMode: NanitePbrNtcMode =
      !svtEnabled &&
      (registration.ntcMode === 'sample' || registration.ntcMode === 'decode') &&
      registration.ntcUrl !== undefined
        ? registration.ntcMode
        : 'off';

    const albedoMips = registration.albedoMips ?? [];
    const armMips = registration.armMips ?? [];
    const normalMips = registration.normalMips ?? [];
    const hasBcSources =
      albedoMips.some((m) => m.format === 'bc7-srgb' || m.format === 'bc7-linear') ||
      armMips.some((m) => m.format === 'bc7-linear') ||
      normalMips.some((m) => m.format === 'bc5-linear');

    const wantsBc =
      !svtEnabled &&
      ntcMode === 'off' &&
      this._backend.supportedTextureCompressions.bc &&
      registration.preferCompressed !== false &&
      hasBcSources;
    const desiredMode: 'bc7-bc5' | 'rgba8' = wantsBc ? 'bc7-bc5' : 'rgba8';

    // If this is the first active material and its format differs from the idle empty triplet, switch cleanly.
    if (
      this._activeMaterialCount === 0 &&
      !svtEnabled &&
      ntcMode !== 'sample' &&
      desiredMode !== this._compressionMode
    ) {
      this._switchEmptyCompressionMode(desiredMode);
    }

    const usesBcChannels = !svtEnabled && ntcMode === 'off' && this._compressionMode === 'bc7-bc5' && wantsBc;
    if (!svtEnabled && ntcMode !== 'sample' && slot >= this._arrayLayers) {
      this._cancelPendingResize();
      this._resizeArrayGeometrySync(this._arrayDimension, slot + 1);
    }

    const initialMaxDimension = Math.min(
      this._backend.device.limits.maxTextureDimension2D,
      registration.initialMaxDimension ?? 256
    );
    const targetMaxDimension = Math.min(
      this._backend.device.limits.maxTextureDimension2D,
      registration.targetMaxDimension ?? 4096
    );
    const streaming = registration.streaming !== false;

    const entry: MaterialEntry = {
      slot,
      name: registration.name,
      baseColorFactor: registration.baseColorFactor ?? [1, 1, 1, 1],
      roughnessFactor: registration.roughnessFactor ?? 1,
      metallicFactor: registration.metallicFactor ?? 1,
      doubleSided: registration.doubleSided !== false,
      alphaMask: registration.alphaMask === true,
      alphaCutoff: Math.min(1, Math.max(0, registration.alphaCutoff ?? 0.5)),
      texCoord: Math.min(3, Math.max(0, Math.floor(registration.texCoord ?? 0))),
      albedoTexCoord: Math.min(
        3,
        Math.max(0, Math.floor(registration.albedoTexCoord ?? registration.texCoord ?? 0))
      ),
      armTexCoord: Math.min(
        3,
        Math.max(0, Math.floor(registration.armTexCoord ?? registration.texCoord ?? 0))
      ),
      normalTexCoord: Math.min(
        3,
        Math.max(0, Math.floor(registration.normalTexCoord ?? registration.texCoord ?? 0))
      ),
      uvScaleOffset: registration.uvScaleOffset ?? [1, 1, 0, 0],
      albedoMips,
      armMips,
      normalMips,
      fallbackAlbedoUrl: registration.fallbackAlbedoUrl,
      fallbackArmUrl: registration.fallbackArmUrl,
      fallbackNormalUrl: registration.fallbackNormalUrl,
      ntcUrl: registration.ntcUrl,
      ntcByteLength: registration.ntcByteLength,
      ntcMode,
      svtEnabled,
      svtSourceFormat,
      svtTileUrlTemplate: registration.svtTileUrlTemplate,
      svtImageTileUrlTemplate: registration.svtImageTileUrlTemplate,
      svtNtcTileUrlTemplate: registration.svtNtcTileUrlTemplate,
      usesBcChannels,
      streaming,
      initialMaxDimension,
      targetMaxDimension,
      lodBias: registration.lodBias ?? 0,
      cacheBinding: registration.cacheBinding,
      bounds: [],
      ntcHeader: undefined,
      ntcGpu: undefined,
      hasAlbedo: false,
      hasArm: false,
      hasNormal: false,
      residentDimension: 0,
      displayDimLog2: 0,
      desiredDimension: streaming ? initialMaxDimension : targetMaxDimension,
      requiredTexels: 0,
      maxTexelFactor: 0,
      visible: true,
      belowDesiredSinceMs: undefined,
      loading: true,
      controller: new AbortController(),
      alive: true,
    };

    this._materials[slot] = entry;
    this._activeMaterialCount++;
    if (svtEnabled) {
      const poolFormat: NaniteSvtPoolFormat = svtSourceFormat === 'bc7-bc5' ? 'bc7-bc5' : 'rgba8';
      const svt = await this.ensureSvtBank(poolFormat, registration.svtTailDimension ?? SVT_TAIL_DIM);
      if (this._destroyed || !entry.alive) {
        return { slot, name: entry.name };
      }
      if (registration.svtHeatmapOverlay !== undefined) {
        svt.setOptions({ heatmapOverlay: registration.svtHeatmapOverlay });
      }
      this._svtCount++;
      const maxSourceDim = Math.max(
        0,
        ...entry.albedoMips.map((m) => m.width),
        ...entry.armMips.map((m) => m.width),
        ...entry.normalMips.map((m) => m.width)
      );
      const svtVirtualDim: 4096 | 8192 =
        maxSourceDim >= 8192 || entry.targetMaxDimension >= 8192 ? 8192 : 4096;
      svt.registerMaterial({
        slot,
        name: entry.name,
        sourceFormat: svtSourceFormat,
        virtualDimension: svtVirtualDim,
        baseColorFactor: entry.baseColorFactor,
        roughnessFactor: entry.roughnessFactor,
        metallicFactor: entry.metallicFactor,
        doubleSided: entry.doubleSided,
        texCoord: entry.texCoord,
        uvScaleOffset: entry.uvScaleOffset,
        tileUrlTemplate:
          svtSourceFormat === 'bc7-bc5'
            ? entry.svtTileUrlTemplate
            : svtSourceFormat === 'rgba8'
              ? entry.svtImageTileUrlTemplate
              : entry.svtNtcTileUrlTemplate,
        cacheBinding: entry.cacheBinding,
      });
    } else if (ntcMode === 'sample') {
      this._ntcSampleCount++;
      this.ntcBank.registerSlot({
        slot,
        baseColorFactor: entry.baseColorFactor,
        roughnessFactor: entry.roughnessFactor,
        metallicFactor: entry.metallicFactor,
        doubleSided: entry.doubleSided,
        texCoord: entry.texCoord,
        uvScaleOffset: entry.uvScaleOffset,
      });
      this.ntcBank.flushUniforms();
      this._svtBank?.setExternalNtcOwner(slot, true);
      this._svtBank?.flushUniforms();
    } else if (ntcMode === 'decode') {
      this._ntcDecodeCount++;
    }
    this._writeMaterialUniform(entry);
    this.flushUniforms();

    // Load the resident tail (512px..4px for BC7/BC5, or initial mip/image for RGBA8) before returning ready!
    const initialTarget = streaming ? initialMaxDimension : targetMaxDimension;
    try {
      await this._loadInitialResidentTail(entry, initialTarget);
    } catch (error) {
      if (!entry.alive || this._destroyed) {
        return { slot, name: entry.name };
      }
      entry.loading = false;
      throw error;
    }
    return { slot, name: entry.name };
  }

  /**
   * Attach an ECEF world-space spatial region with its true world-meters-per-UV TexelFactor
   * and optional tight local AABB for exact millimeter surface distance evaluation.
   */
  attachMaterialBounds(
    handle: NanitePbrMaterialHandle,
    sphere: BoundingSphere,
    texelFactorWorld?: number,
    localBox?: MaterialLocalBox
  ): void {
    const entry = this._materials[handle.slot];
    if (entry !== undefined && entry.alive) {
      const tf = Math.max(1e-4, texelFactorWorld ?? sphere.radius * 2);
      entry.bounds.push({ sphere, texelFactor: tf, localBox });
      if (tf > entry.maxTexelFactor) {
        entry.maxTexelFactor = tf;
      }
    }
  }

  /** Remove and release a previously registered material slot. */
  releaseMaterial(handle: NanitePbrMaterialHandle): void {
    const entry = this._materials[handle.slot];
    if (entry === undefined || !entry.alive) {
      return;
    }
    entry.alive = false;
    entry.controller.abort();
    if (entry.svtEnabled) {
      this._svtCount = Math.max(0, this._svtCount - 1);
      this._svtBank?.unregisterMaterial(entry.slot);
      if (entry.ntcGpu !== undefined) {
        this._ntcDecoder?.destroyMaterialGpu(entry.ntcGpu);
        entry.ntcGpu = undefined;
      }
    } else if (entry.ntcMode === 'sample') {
      this._ntcSampleCount = Math.max(0, this._ntcSampleCount - 1);
      this.ntcBank.unregisterSlot(entry.slot);
      this.ntcBank.flushUniforms();
      this._svtBank?.setExternalNtcOwner(entry.slot, false);
      this._svtBank?.flushUniforms();
    } else if (entry.ntcMode === 'decode') {
      this._ntcDecodeCount = Math.max(0, this._ntcDecodeCount - 1);
      if (entry.ntcGpu !== undefined) {
        this._ntcDecoder?.destroyMaterialGpu(entry.ntcGpu);
        entry.ntcGpu = undefined;
      }
    }
    this._materials[handle.slot] = undefined;
    this._activeMaterialCount = Math.max(0, this._activeMaterialCount - 1);
    const base = handle.slot * MATERIAL_RECORD_FLOATS;
    this._materialFloats.fill(0, base, base + MATERIAL_RECORD_FLOATS);
    this._materialUniformDirty = true;
    this.flushUniforms();

    // When the last active PBR material unloads (e.g. in-place replay or codec hot-swap),
    // cleanly reset streaming telemetry and shrink any oversized whole-mip array back to idle baseline.
    if (this._activeMaterialCount === 0) {
      this._cancelPendingResize();
      this._uploadQueue.length = 0;
      this._ntcDecodeQueue.length = 0;
      this._downloadMonitor.reset();
      this._downloadedBytes = 0;
      this._networkFetches = 0;
      this._cachedHits = 0;
      this._promotionCount = 0;
      this._demotionCount = 0;
      this._peakGpuTextureBytes = 0;
      this._peakCpuMemoryBytes = 0;
      this._lastCamX = Number.NaN;
      this._lastCamY = Number.NaN;
      this._lastCamZ = Number.NaN;
      this._lastStreamEvalMs = 0;
      if (this._arrayDimension > INITIAL_ARRAY_DIMENSION) {
        this._resizeArrayGeometrySync(INITIAL_ARRAY_DIMENSION, INITIAL_LAYER_CAPACITY);
      }
    }
  }

  /**
   * Evaluate per-material screen-space texel density from camera pose and frustum planes,
   * trigger progressive 256/512 -> 1K -> 2K -> 4K upgrades when close, and demote + shrink
   * the GPU texture array to reclaim VRAM after hysteresis when pulled far away or off-screen.
   */
  updateStreaming(
    cameraPosWC: { readonly x: number; readonly y: number; readonly z: number },
    projectionY: number,
    viewportHeight: number,
    nowMs: number,
    frustumPlanes?: readonly FrustumPlane[]
  ): void {
    if (this._destroyed || this._activeMaterialCount === 0) {
      return;
    }
    if (nowMs - this._lastStreamEvalMs < STREAM_EVAL_INTERVAL_MS) {
      return;
    }
    this._lastStreamEvalMs = nowMs;

    if (
      !Number.isFinite(this._lastCamX) ||
      (cameraPosWC.x - this._lastCamX) ** 2 +
        (cameraPosWC.y - this._lastCamY) ** 2 +
        (cameraPosWC.z - this._lastCamZ) ** 2 >
        1e-4
    ) {
      this._lastCamX = cameraPosWC.x;
      this._lastCamY = cameraPosWC.y;
      this._lastCamZ = cameraPosWC.z;
      this._lastCamMoveMs = nowMs;
    }

    this._camPosScratch.x = cameraPosWC.x;
    this._camPosScratch.y = cameraPosWC.y;
    this._camPosScratch.z = cameraPosWC.z;

    const candidates: { entry: MaterialEntry; priority: number; nextDim: number }[] = [];
    let anyLoading = false;
    let maxActiveResident = INITIAL_ARRAY_DIMENSION;

    for (let s = 0; s < NANITE_PBR_MAX_MATERIALS; s++) {
      const entry = this._materials[s];
      if (entry === undefined || !entry.alive) {
        continue;
      }
      if (!entry.streaming) {
        entry.desiredDimension = entry.targetMaxDimension;
        entry.visible = true;
        entry.requiredTexels = entry.targetMaxDimension;
      } else if (entry.bounds.length > 0) {
        let maxRequiredTexels = 0;
        let maxHiddenRequiredTexels = 0;
        let anyVisible = false;
        let lastInvMat: Matrix4 | undefined;
        let localPlaneCount = 0;
        const hasPlanes = frustumPlanes !== undefined && frustumPlanes.length > 0;
        for (const region of entry.bounds) {
          let surfaceDist: number;
          let regionVisible = true;
          const box = region.localBox;
          if (box !== undefined) {
            if (box.invWorldMatrix !== lastInvMat) {
              Matrix4.multiplyByPoint(box.invWorldMatrix, this._camPosScratch, this._camLocalScratch);
              localPlaneCount = hasPlanes
                ? transformPlanesToLocal(frustumPlanes, box.worldMatrix, this._localPlanesScratch)
                : 0;
              lastInvMat = box.invWorldMatrix;
            }
            if (
              localPlaneCount > 0 &&
              !aabbIntersectsLocalPlanes(box.aabbMin, box.aabbMax, this._localPlanesScratch, localPlaneCount)
            ) {
              regionVisible = false;
            }
            const lx = this._camLocalScratch.x;
            const ly = this._camLocalScratch.y;
            const lz = this._camLocalScratch.z;
            const dx =
              lx < box.aabbMin[0] ? box.aabbMin[0] - lx : lx > box.aabbMax[0] ? lx - box.aabbMax[0] : 0;
            const dy =
              ly < box.aabbMin[1] ? box.aabbMin[1] - ly : ly > box.aabbMax[1] ? ly - box.aabbMax[1] : 0;
            const dz =
              lz < box.aabbMin[2] ? box.aabbMin[2] - lz : lz > box.aabbMax[2] ? lz - box.aabbMax[2] : 0;
            surfaceDist = Math.max(Math.hypot(dx, dy, dz) * box.worldScale, 0.15);
          } else {
            if (hasPlanes) {
              const cx = region.sphere.center.x;
              const cy = region.sphere.center.y;
              const cz = region.sphere.center.z;
              const negR = -region.sphere.radius;
              for (let i = 0; i < frustumPlanes.length; i++) {
                const p = frustumPlanes[i]!;
                if (p.x * cx + p.y * cy + p.z * cz + p.w < negR) {
                  regionVisible = false;
                  break;
                }
              }
            }
            const dx = region.sphere.center.x - cameraPosWC.x;
            const dy = region.sphere.center.y - cameraPosWC.y;
            const dz = region.sphere.center.z - cameraPosWC.z;
            surfaceDist = Math.max(Math.hypot(dx, dy, dz) - region.sphere.radius, 0.15);
          }
          const req = computeRequiredTexels(
            region.texelFactor,
            surfaceDist,
            projectionY,
            viewportHeight,
            entry.lodBias
          );
          if (regionVisible) {
            anyVisible = true;
            if (req > maxRequiredTexels) {
              maxRequiredTexels = req;
            }
          } else if (req * HIDDEN_PRIMITIVE_SCALE > maxHiddenRequiredTexels) {
            maxHiddenRequiredTexels = req * HIDDEN_PRIMITIVE_SCALE;
          }
        }
        entry.visible = anyVisible;
        entry.requiredTexels = Math.round(maxRequiredTexels);
        const minFloorDim =
          entry.ntcMode === 'sample'
            ? Math.max(
                entry.initialMaxDimension,
                entry.ntcHeader?.coarseMaxColorDim ?? entry.initialMaxDimension
              )
            : entry.initialMaxDimension;
        if (anyVisible) {
          entry.desiredDimension = dimensionForRequiredTexels(
            maxRequiredTexels,
            minFloorDim,
            entry.targetMaxDimension
          );
        } else {
          // UE 5.9 HiddenPrimitiveScale: never promote off-screen materials; keep close cached mips
          // 1 level down while panning and demote distant off-screen materials back to resident tail.
          const hiddenDim = dimensionForRequiredTexels(
            maxHiddenRequiredTexels,
            minFloorDim,
            entry.targetMaxDimension
          );
          const capDim =
            entry.residentDimension > 0 ? Math.max(minFloorDim, entry.residentDimension) : minFloorDim;
          entry.desiredDimension = Math.min(capDim, hiddenDim);
        }
      }

      if (entry.svtEnabled) {
        if (entry.loading) {
          anyLoading = true;
        }
        continue;
      }

      if (entry.loading) {
        anyLoading = true;
      } else if (entry.residentDimension > 0) {
        const shouldPromote =
          entry.desiredDimension > entry.residentDimension &&
          (!entry.streaming ||
            (entry.visible && entry.requiredTexels > entry.residentDimension * PROMOTE_HYSTERESIS_FACTOR));
        const shouldDemote =
          entry.desiredDimension < entry.residentDimension &&
          (!entry.visible || entry.requiredTexels < entry.residentDimension * DEMOTE_HYSTERESIS_FACTOR);
        if (shouldPromote) {
          entry.belowDesiredSinceMs = undefined;
          const nextDim =
            entry.ntcMode === 'sample'
              ? entry.targetMaxDimension
              : pickNextUpgradeDimension(
                  entry.residentDimension,
                  entry.desiredDimension,
                  entry.targetMaxDimension
                );
          if (nextDim > entry.residentDimension) {
            candidates.push({ entry, priority: entry.requiredTexels, nextDim });
          }
        } else if (shouldDemote) {
          if (entry.belowDesiredSinceMs === undefined) {
            entry.belowDesiredSinceMs = nowMs;
          } else if (nowMs - entry.belowDesiredSinceMs >= DEMOTE_HYSTERESIS_MS) {
            const minFloor =
              entry.ntcMode === 'sample'
                ? Math.max(
                    entry.initialMaxDimension,
                    entry.ntcHeader?.coarseMaxColorDim ?? entry.initialMaxDimension
                  )
                : entry.initialMaxDimension;
            const demotedDim = Math.max(minFloor, entry.desiredDimension);
            if (demotedDim < entry.residentDimension) {
              entry.residentDimension = demotedDim;
              entry.displayDimLog2 = Math.min(entry.displayDimLog2, Math.log2(Math.max(4, demotedDim)));
              entry.belowDesiredSinceMs = undefined;
              this._demotionCount++;
              if (entry.ntcMode === 'sample') {
                this.ntcBank.demoteSlotToCoarse(entry.slot);
                this.ntcBank.flushUniforms();
              } else if (
                entry.ntcMode === 'decode' &&
                entry.ntcGpu !== undefined &&
                demotedDim <= entry.ntcGpu.header.coarseMaxColorDim
              ) {
                this._ntcDecoder?.downgradeMaterialGpuToCoarse(entry.ntcGpu);
              }
              this._writeMaterialUniform(entry);
            }
          }
        } else {
          entry.belowDesiredSinceMs = undefined;
        }
      }

      if (entry.ntcMode !== 'sample') {
        const floorDim = Math.max(entry.initialMaxDimension, entry.residentDimension);
        if (floorDim > maxActiveResident) {
          maxActiveResident = floorDim;
        }
      }
    }

    this.flushUniforms();

    // Reclaim GPU VRAM via staggered 3-frame shrink once all materials have demoted, uploads are idle,
    // and camera has settled briefly so active mouse dragging never hits a D3D12 texture reallocation.
    const cameraIdleForShrink = !this._hasFramePump || nowMs - this._lastCamMoveMs >= SHRINK_CAMERA_IDLE_MS;
    if (!anyLoading && this._activePromotions === 0 && cameraIdleForShrink) {
      if (this._ntcSampleCount > 0) {
        this.ntcBank.shrinkLatentArrayIfIdle();
      }
      if (
        this._uploadQueue.length === 0 &&
        this._ntcDecodeQueue.length === 0 &&
        this._pendingResize === undefined &&
        maxActiveResident < this._arrayDimension
      ) {
        this._requestArrayResize(maxActiveResident, this._arrayLayers);
      }
    }

    if (candidates.length === 0 || this._activePromotions >= MAX_CONCURRENT_PROMOTIONS_SMALL) {
      return;
    }
    candidates.sort((a, b) => b.priority - a.priority);
    for (const c of candidates) {
      const isLarge = c.nextDim >= 2048;
      if (this._activePromotions >= MAX_CONCURRENT_PROMOTIONS_SMALL) {
        break;
      }
      if (isLarge && this._largePromotionsInFlight >= MAX_CONCURRENT_PROMOTIONS_LARGE) {
        continue;
      }
      void this._promoteMaterial(c.entry, c.nextDim);
    }
  }

  /**
   * Time-sliced per-frame GPU texture upload & 3-frame staggered array resize pump.
   * Caps each rendered frame to 1-2 MiB of BC7/BC5 block rows (~0.35 ms) and splits 320 MiB
   * array growth/shrink into 1 channel per frame so camera movement never stalls CrGpuMain.
   */
  pumpUploads(nowMs: number): void {
    if (this._destroyed) {
      return;
    }
    this._hasFramePump = true;
    const dtMs = this._lastPumpMs < 0 ? 16.6 : Math.max(0.5, nowMs - this._lastPumpMs);
    this._lastPumpMs = nowMs;

    if (this._svtBank !== undefined && this._svtCount > 0) {
      this._svtBank.pumpPhysicalUploads(nowMs);
    }

    if (this._pendingResize !== undefined) {
      this._stepPendingResize();
      return;
    }

    const budgetBytes = dtMs > 10 ? UPLOAD_SLICE_BYTES_60HZ : UPLOAD_SLICE_BYTES_HIGH_HZ;
    let remainingBudget = budgetBytes;

    while (this._uploadQueue.length > 0 && remainingBudget > 0) {
      const job = this._uploadQueue[0]!;
      const entry = job.entry;
      if (!entry.alive || entry.controller.signal.aborted) {
        this._uploadQueue.shift();
        this._finishPromotionTracking(job.nextDim);
        continue;
      }

      if (job.nextDim > this._arrayDimension) {
        const targetDim = Math.max(job.targetArrayDim, job.nextDim, this._arrayDimension);
        this._requestArrayResize(targetDim, this._arrayLayers);
        if (this._pendingResize !== undefined) {
          this._stepPendingResize();
          return;
        }
      }

      const slice = job.channels[job.channelIndex];
      if (slice === undefined) {
        this._uploadQueue.shift();
        this._completeSlicedPromotion(job);
        continue;
      }

      const targetTex =
        slice.channel === 'albedo'
          ? this._albedoTexture
          : slice.channel === 'arm'
            ? this._armTexture
            : this._normalTexture;
      const mipLevel = Math.round(Math.log2(this._arrayDimension / slice.width));
      if (mipLevel < 0 || mipLevel >= targetTex.mipLevelCount) {
        job.channelIndex++;
        if (job.channelIndex >= job.channels.length) {
          this._uploadQueue.shift();
          this._completeSlicedPromotion(job);
        }
        continue;
      }

      const rowsLeftPx = slice.height - slice.nextRowPx;
      const blockRowsAllowed = Math.max(1, Math.floor(remainingBudget / Math.max(16, slice.bytesPerRow)));
      const sliceHeightPx = Math.min(rowsLeftPx, blockRowsAllowed * 4);
      const sliceBlockRows = Math.ceil(sliceHeightPx / 4);
      const byteOffset = (slice.nextRowPx / 4) * slice.bytesPerRow;
      const byteLength = sliceBlockRows * slice.bytesPerRow;
      const subData = new Uint8Array(slice.data.buffer, slice.data.byteOffset + byteOffset, byteLength);

      this._backend.device.queue.writeTexture(
        { texture: targetTex, mipLevel, origin: { x: 0, y: slice.nextRowPx, z: entry.slot } },
        subData,
        { bytesPerRow: slice.bytesPerRow, rowsPerImage: sliceBlockRows },
        { width: slice.width, height: sliceHeightPx, depthOrArrayLayers: 1 }
      );

      slice.nextRowPx += sliceHeightPx;
      remainingBudget -= byteLength;

      if (slice.nextRowPx >= slice.height) {
        job.channelIndex++;
        if (job.channelIndex >= job.channels.length) {
          this._uploadQueue.shift();
          this._completeSlicedPromotion(job);
        }
      }
    }
  }

  /**
   * Time-sliced GPU compute decoder pump for NVIDIA NTC Inference-on-Load streaming.
   * Decodes up to 2 512x512 tiles per frame (< 0.5 ms on RTX 4080) directly from resident GPU latents
   * into the hardware PBR texture arrays with zero extra network traffic.
   */
  encodeNtcDecodes(encoder: GPUCommandEncoder): void {
    if (this._destroyed || this._ntcDecoder === undefined) {
      return;
    }
    // Reset the shared dynamic uniform/patch ring ONCE per encoder so mixed SVT×NTC and whole-mip NTC
    // decodes in the same frame consume disjoint uniform slots without overwriting each other.
    this._ntcDecoder.resetFrameCursor();
    if (this._svtBank !== undefined && this._svtCount > 0) {
      this._svtBank.encodeNtcTileDecodes(encoder, this._ntcDecoder, false);
    }
    if (this._ntcDecodeQueue.length === 0 || this._pendingResize !== undefined) {
      return;
    }
    let tilesDecoded = 0;

    while (this._ntcDecodeQueue.length > 0 && tilesDecoded < NTC_DECODE_TILES_PER_FRAME) {
      const job = this._ntcDecodeQueue[0]!;
      const entry = job.entry;
      if (!entry.alive || entry.controller.signal.aborted || entry.ntcGpu === undefined) {
        this._ntcDecodeQueue.shift();
        this._finishPromotionTracking(job.nextDim);
        continue;
      }

      if (job.nextDim > this._arrayDimension) {
        const targetDim = Math.max(job.targetArrayDim, job.nextDim, this._arrayDimension);
        this._requestArrayResize(targetDim, this._arrayLayers);
        return;
      }

      const dstMipLevel = Math.round(Math.log2(this._arrayDimension / job.nextDim));
      if (dstMipLevel < 0 || dstMipLevel >= this._albedoTexture.mipLevelCount) {
        this._ntcDecodeQueue.shift();
        this._completeNtcDecodePromotion(job);
        continue;
      }

      const tileW = Math.min(NTC_DECODE_TILE_SIZE, job.nextDim - job.tileX);
      const tileH = Math.min(NTC_DECODE_TILE_SIZE, job.nextDim - job.tileY);
      const ok = this._ntcDecoder.encodeDecodeTile(
        encoder,
        entry.ntcGpu,
        job.colorMipIndex,
        job.tileX,
        job.tileY,
        tileW,
        tileH,
        {
          albedoArray: this._albedoTexture,
          armArray: this._armTexture,
          normalArray: this._normalTexture,
          arrayLayer: entry.slot,
          dstMipLevel,
        }
      );
      if (!ok) {
        return;
      }
      tilesDecoded++;
      const prevTileX = job.tileX;
      const prevTileY = job.tileY;
      job.tileX += NTC_DECODE_TILE_SIZE;
      if (job.tileX >= job.nextDim) {
        job.tileX = 0;
        job.tileY += NTC_DECODE_TILE_SIZE;
      }
      const completed = job.tileY >= job.nextDim;
      if (completed) {
        this._ntcDecodeQueue.shift();
      }
      this._stagedNtcAdvances.push({ job, prevTileX, prevTileY, completed });
    }
  }

  /**
   * Settle encoder-coupled NTC decode promotions and SVT feedback/tile transactions.
   */
  settle(submitted: boolean): void {
    this._svtBank?.settle(submitted);
    if (this._stagedNtcAdvances.length === 0) {
      return;
    }
    if (submitted && !this._destroyed) {
      for (const step of this._stagedNtcAdvances) {
        if (step.completed) {
          this._completeNtcDecodePromotion(step.job);
        }
      }
    } else {
      for (let i = this._stagedNtcAdvances.length - 1; i >= 0; i--) {
        const step = this._stagedNtcAdvances[i]!;
        step.job.tileX = step.prevTileX;
        step.job.tileY = step.prevTileY;
        if (step.completed) {
          if (!this._destroyed && step.job.entry.alive && !step.job.entry.controller.signal.aborted) {
            this._ntcDecodeQueue.unshift(step.job);
          } else {
            this._finishPromotionTracking(step.job.nextDim);
          }
        }
      }
    }
    this._stagedNtcAdvances.length = 0;
  }

  private _completeNtcDecodePromotion(job: PendingNtcDecodeJob): void {
    const entry = job.entry;
    if (entry.alive && !this._destroyed) {
      const prevLog2 =
        entry.displayDimLog2 > 0
          ? entry.displayDimLog2
          : Math.log2(Math.max(4, entry.residentDimension || job.nextDim));
      entry.hasAlbedo = true;
      entry.hasArm = true;
      entry.hasNormal = true;
      entry.residentDimension = job.nextDim;
      entry.displayDimLog2 = Math.min(prevLog2, Math.log2(Math.max(4, job.nextDim)));
      entry.loading = false;
      this._promotionCount++;
      this._writeMaterialUniform(entry);
      this.flushUniforms();
    }
    this._finishPromotionTracking(job.nextDim);
  }

  /**
   * Advance continuous per-frame fractional MipFade (UE 5.9 FMipBiasFade style):
   * smoothly ramps displayDimLog2 toward residentDimension on promotion (~312 ms per mip step)
   * and gently pre-fades down during the final window of demotion hysteresis before array shrink.
   */
  tickMipFade(nowMs: number): void {
    if (this._destroyed || this._activeMaterialCount === 0) {
      return;
    }
    const dtSec = this._lastFadeMs < 0 ? 0 : Math.min(0.1, Math.max(0, (nowMs - this._lastFadeMs) / 1000));
    this._lastFadeMs = nowMs;
    if (dtSec <= 0) {
      return;
    }
    let anyChanged = false;
    for (let s = 0; s < NANITE_PBR_MAX_MATERIALS; s++) {
      const entry = this._materials[s];
      if (entry === undefined || !entry.alive || entry.residentDimension <= 0) {
        continue;
      }
      const residentLog2 = Math.log2(Math.max(4, entry.residentDimension));
      let targetLog2 = residentLog2;
      if (entry.belowDesiredSinceMs !== undefined && entry.desiredDimension < entry.residentDimension) {
        const elapsed = nowMs - entry.belowDesiredSinceMs;
        const fadeStart = DEMOTE_HYSTERESIS_MS - MIP_FADE_OUT_WINDOW_MS;
        if (elapsed > fadeStart) {
          const t = Math.min(1, Math.max(0, (elapsed - fadeStart) / MIP_FADE_OUT_WINDOW_MS));
          const demoteTargetLog2 = Math.log2(
            Math.max(4, Math.max(entry.initialMaxDimension, entry.desiredDimension))
          );
          targetLog2 = residentLog2 + (demoteTargetLog2 - residentLog2) * t;
        }
      }
      const prev = entry.displayDimLog2 > 0 ? entry.displayDimLog2 : residentLog2;
      let next = prev;
      if (prev < targetLog2) {
        next = Math.min(targetLog2, prev + dtSec * MIP_FADE_IN_SPEED_MIPS_PER_SEC);
      } else if (prev > targetLog2) {
        next = Math.max(targetLog2, prev - dtSec * MIP_FADE_IN_SPEED_MIPS_PER_SEC * 2);
      }
      next = Math.min(next, residentLog2);
      if (Math.abs(next - prev) > 1e-4) {
        entry.displayDimLog2 = next;
        this._writeMaterialUniform(entry);
        anyChanged = true;
      }
    }
    if (anyChanged) {
      this.flushUniforms();
    }
  }

  /** Return the current GPU fractional minResidentMip written for a material slot (for tests/diagnostics). */
  getMaterialMinResidentMip(slot: number): number {
    if (slot < 0 || slot >= NANITE_PBR_MAX_MATERIALS) {
      return 0;
    }
    return this._materialFloats[slot * MATERIAL_RECORD_FLOATS + 6] ?? 0;
  }

  /** Upload any dirty material uniform records before the deferred resolve pass. */
  flushUniforms(): void {
    if (this._destroyed || !this._materialUniformDirty) {
      return;
    }
    this._backend.device.queue.writeBuffer(this._materialBuffer, 0, this._materialFloats);
    this._materialUniformDirty = false;
  }

  /** Return an explicit low-rate diagnostic snapshot for HUD & acceptance tests. */
  inspectDiagnostics(): NanitePbrTextureDiagnostics {
    const materials: NanitePbrMaterialStreamSnapshot[] = [];
    const isSvt = this._svtCount > 0 && this._svtBank !== undefined;
    const svtDiag = isSvt ? this._svtBank!.inspectDiagnostics() : undefined;
    const svtMatBySlot =
      svtDiag !== undefined ? new Map(svtDiag.materials.map((m) => [m.slot, m])) : undefined;

    for (let s = 0; s < NANITE_PBR_MAX_MATERIALS; s++) {
      const entry = this._materials[s];
      if (entry === undefined || !entry.alive) {
        continue;
      }
      const maxDim = Math.max(512, entry.targetMaxDimension);
      const svtMat = svtMatBySlot?.get(entry.slot);
      const resDim =
        entry.svtEnabled && svtMat !== undefined
          ? (svtMat.tiles8k ?? 0) > 0
            ? 8192
            : svtMat.tiles4k > 0
              ? 4096
              : svtMat.tiles2k > 0
                ? 2048
                : svtMat.tiles1k > 0
                  ? 1024
                  : svtMat.tiles512 > 0
                    ? 512
                    : (svtMat.tiles256 ?? 0) > 0
                      ? 256
                      : (svtDiag?.tailDimension ?? SVT_TAIL_DIM)
          : Math.max(0, entry.residentDimension);
      const targetDim =
        entry.svtEnabled && svtMat !== undefined ? svtMat.gpuDemandedDimension : entry.desiredDimension;
      const isVisible = entry.svtEnabled && svtMat !== undefined ? svtMat.gpuVisible : entry.visible;
      const requiredTexels =
        entry.svtEnabled && svtMat !== undefined ? svtMat.gpuRequiredTexels : entry.requiredTexels;
      const resMip = resDim > 0 ? Math.max(0, Math.round(Math.log2(maxDim / resDim))) : -1;
      const targetMip = Math.max(0, Math.round(Math.log2(maxDim / Math.max(4, targetDim))));
      materials.push({
        name: entry.name,
        slot: entry.slot,
        residentDimension: resDim,
        targetDimension: targetDim,
        residentMip: resMip,
        targetMip,
        requiredTexels,
        texelFactor: Number(entry.maxTexelFactor.toFixed(2)),
        visible: isVisible,
        format:
          !entry.hasAlbedo && !entry.hasArm && !entry.hasNormal
            ? 'untextured'
            : entry.svtEnabled
              ? 'svt'
              : entry.ntcMode === 'sample'
                ? 'ntc-sample'
                : entry.ntcMode === 'decode'
                  ? 'ntc-decode'
                  : entry.usesBcChannels
                    ? 'bc7-bc5'
                    : 'rgba8',
        loading: entry.loading,
      });
    }
    const isNtcSample = !isSvt && this._ntcSampleCount > 0;
    const isNtcDecode = !isSvt && !isNtcSample && this._ntcDecodeCount > 0;
    const isSvtNtc = isSvt && svtDiag?.sourceFormat === 'ntc-decode';
    let ntcDecodeLatentBytes = 0;
    if (isNtcDecode || isSvtNtc) {
      for (let s = 0; s < NANITE_PBR_MAX_MATERIALS; s++) {
        const e = this._materials[s];
        if (e?.alive && e.ntcGpu !== undefined) {
          ntcDecodeLatentBytes += e.ntcGpu.gpuBytes;
        }
      }
      if (this._ntcDecoder !== undefined) {
        ntcDecodeLatentBytes += this._ntcDecoder.scratchGpuBytes;
      }
    }
    const gpuTextureBytes = isSvt
      ? this._svtBank!.gpuBytes + ntcDecodeLatentBytes
      : isNtcSample
        ? this.ntcBank.gpuBytes
        : computeArrayBytes(this._arrayDimension, this._arrayLayers, this._compressionMode === 'bc7-bc5') +
          ntcDecodeLatentBytes;
    if (gpuTextureBytes > this._peakGpuTextureBytes) {
      this._peakGpuTextureBytes = gpuTextureBytes;
    }
    let cpuTextureBytes = this._materialFloats.byteLength;
    for (const job of this._uploadQueue) {
      for (let c = job.channelIndex; c < job.channels.length; c++) {
        cpuTextureBytes += job.channels[c]!.data.byteLength;
      }
    }
    for (let s = 0; s < NANITE_PBR_MAX_MATERIALS; s++) {
      const e = this._materials[s];
      if (e?.alive && e.ntcHeader !== undefined) {
        cpuTextureBytes += e.ntcHeader.rawInt8WeightWords.byteLength;
      }
    }
    if (this._svtBank !== undefined) {
      cpuTextureBytes += this._svtBank.cpuBytes;
    }
    const perfWithMem = performance as Performance & {
      readonly memory?: { readonly usedJSHeapSize?: number };
    };
    const cpuMemoryBytes = Math.max(
      cpuTextureBytes,
      Math.round(perfWithMem.memory?.usedJSHeapSize ?? 0) + cpuTextureBytes
    );
    if (cpuMemoryBytes > this._peakCpuMemoryBytes) {
      this._peakCpuMemoryBytes = cpuMemoryBytes;
    }

    const downloadsSnap = this._downloadMonitor.inspect();
    let full4kDownloadBytes = 0;
    let full4kGpuBytes = 0;
    const isBcFull = isSvt ? svtDiag?.sourceFormat === 'bc7-bc5' : this._compressionMode === 'bc7-bc5';
    const isNtcAny = isNtcSample || isNtcDecode || isSvtNtc;
    for (let s = 0; s < NANITE_PBR_MAX_MATERIALS; s++) {
      const e = this._materials[s];
      if (!e?.alive) {
        continue;
      }
      const matMaxDim = Math.max(4096, ...e.albedoMips.map((m) => m.width), e.ntcHeader?.width ?? 0);
      if (isNtcAny) {
        full4kDownloadBytes += e.ntcByteLength ?? e.ntcHeader?.totalFileBytes ?? 0;
        if (isNtcSample && e.ntcHeader !== undefined) {
          let lat = 0;
          for (const lm of e.ntcHeader.latentMipLayouts) {
            lat += lm.width * lm.height * 4 * e.ntcHeader.numLatentLayers;
          }
          full4kGpuBytes += lat;
        } else {
          full4kGpuBytes += computeArrayBytes(matMaxDim, 1, false);
        }
      } else if (isBcFull) {
        const sumBc = (list: readonly NanitePbrTextureMipEntry[]): number =>
          list.reduce(
            (acc, m) =>
              m.format === 'bc7-srgb' || m.format === 'bc7-linear' || m.format === 'bc5-linear'
                ? acc + (m.byteLength ?? 0)
                : acc,
            0
          );
        full4kDownloadBytes += sumBc(e.albedoMips) + sumBc(e.armMips) + sumBc(e.normalMips);
        full4kGpuBytes += computeArrayBytes(matMaxDim, 1, true);
      } else {
        const sumImg = (list: readonly NanitePbrTextureMipEntry[]): number =>
          list.reduce(
            (acc, m) =>
              m.format === 'image-srgb' || m.format === 'image-linear' ? acc + (m.byteLength ?? 0) : acc,
            0
          );
        full4kDownloadBytes += sumImg(e.albedoMips) + sumImg(e.armMips) + sumImg(e.normalMips);
        full4kGpuBytes += computeArrayBytes(matMaxDim, 1, false);
      }
    }

    return {
      activeMaterials: this._activeMaterialCount,
      arrayDimension: isSvt
        ? this._svtBank!.poolAtlasDimension
        : isNtcSample
          ? this.ntcBank.latentDimension
          : this._arrayDimension,
      arrayLayers: isSvt
        ? this._svtBank!.poolSlotsCapacity
        : isNtcSample
          ? this.ntcBank.latentLayers
          : this._arrayLayers,
      compressionMode: isSvt
        ? 'svt'
        : isNtcSample
          ? 'ntc-sample'
          : isNtcDecode
            ? 'ntc-decode'
            : this._compressionMode,
      gpuTextureBytes,
      peakGpuTextureBytes: this._peakGpuTextureBytes,
      full4kGpuBytes,
      full4kDownloadBytes,
      cpuMemoryBytes,
      peakCpuMemoryBytes: this._peakCpuMemoryBytes,
      downloadedBytes: Math.max(
        this._downloadedBytes + (isSvt ? this._svtBank!.downloadedBytes : 0),
        downloadsSnap.totalNetworkBytes + downloadsSnap.totalCacheBytes
      ),
      cachedHits: this._cachedHits + (isSvt ? this._svtBank!.cachedHits : 0),
      networkFetches: this._networkFetches + (isSvt ? this._svtBank!.networkFetches : 0),
      promotionCount: this._promotionCount + (isSvt ? this._svtBank!.poolGrowCount : 0),
      demotionCount: this._demotionCount + (isSvt ? this._svtBank!.poolShrinkCount : 0),
      activePromotions: this._activePromotions,
      materials,
      ...(svtDiag === undefined ? {} : { svt: svtDiag }),
      downloads: downloadsSnap,
    };
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (let s = 0; s < NANITE_PBR_MAX_MATERIALS; s++) {
      const entry = this._materials[s];
      if (entry !== undefined) {
        entry.alive = false;
        entry.controller.abort();
        if (entry.ntcGpu !== undefined) {
          this._ntcDecoder?.destroyMaterialGpu(entry.ntcGpu);
          entry.ntcGpu = undefined;
        }
        this._materials[s] = undefined;
      }
    }
    this._activeMaterialCount = 0;
    this._ntcSampleCount = 0;
    this._ntcDecodeCount = 0;
    this._uploadQueue.length = 0;
    this._ntcDecodeQueue.length = 0;
    this._cancelPendingResize();
    this._ntcDecoder?.destroy();
    this._ntcDecoder = undefined;
    this._ntcDecoderPromise = undefined;
    this._svtBank?.destroy();
    this._svtBank = undefined;
    this._svtBankPromise = undefined;
    this._svtCount = 0;
    this.ntcBank.destroy();
    this._albedoTexture.destroy();
    this._armTexture.destroy();
    this._normalTexture.destroy();
    this._mipmapGenerator.destroy();
    this._backend.buffers!.releaseBacking(this._materialUniformBacking);
  }

  private async _loadInitialResidentTail(entry: MaterialEntry, maxDim: number): Promise<void> {
    const signal = entry.controller.signal;
    if (entry.svtEnabled && this._svtBank !== undefined) {
      const svt = this._svtBank;
      const svtLayer = svt.getSvtLayerIndex(entry.slot);
      const tailDim = svt.tailDimension;

      if (entry.svtSourceFormat === 'ntc-decode' && entry.ntcUrl !== undefined) {
        const { header, coarseMips, firstLatentMip } = await this._fetchNtcHeaderAndTail(
          entry.ntcUrl,
          entry.cacheBinding,
          signal,
          entry.svtNtcTileUrlTemplate !== undefined ? tailDim : undefined
        );
        if (this._destroyed || !entry.alive || signal.aborted) {
          return;
        }
        entry.ntcHeader = header;
        const decoder = await this._ensureNtcDecoder();
        if (this._destroyed || !entry.alive || signal.aborted) {
          return;
        }
        const ntcGpu = decoder.createMaterialGpuFromTail(entry.name, header, coarseMips, firstLatentMip);
        entry.ntcGpu = ntcGpu;

        const enc = this._backend.device.createCommandEncoder({
          label: `nanite svt ntc initial tail ${entry.name}`,
        });
        decoder.resetFrameCursor();
        for (let m = 0; m < header.colorMips.length; m++) {
          const cm = header.colorMips[m]!;
          if (cm.width > tailDim || cm.width < 4) {
            continue;
          }
          const dstMipLevel = Math.round(Math.log2(tailDim / cm.width));
          if (dstMipLevel < 0 || dstMipLevel >= svt.tailAlbedoTex.mipLevelCount) {
            continue;
          }
          decoder.encodeDecodeTile(enc, ntcGpu, m, 0, 0, cm.width, cm.height, {
            albedoArray: svt.tailAlbedoTex,
            armArray: svt.tailArmTex,
            normalArray: svt.tailNormalTex,
            arrayLayer: svtLayer,
            dstMipLevel,
          });
        }
        this._backend.device.queue.submit([enc.finish()]);
        if (entry.svtNtcTileUrlTemplate !== undefined) {
          // Patch-only SVT mode: release the 1 MiB per-material coarse latent pyramid immediately after
          // populating the 512px SVT tail so VRAM stays flat (only 9.25 KiB MLP weights per material!).
          decoder.releaseLatentsForPatchOnly(ntcGpu);
        }

        svt.attachNtcMaterial(
          entry.slot,
          ntcGpu,
          entry.svtNtcTileUrlTemplate === undefined
            ? () => {
                void this._upgradeSvtNtcHighResLatents(entry);
              }
            : undefined
        );
        entry.hasAlbedo = true;
        entry.hasArm = true;
        entry.hasNormal = true;
        svt.markMaterialTailReady(entry.slot);
        entry.residentDimension = tailDim;
        entry.desiredDimension = tailDim;
        entry.displayDimLog2 = Math.log2(tailDim);
        entry.loading = false;
        return;
      }

      if (entry.svtSourceFormat === 'rgba8') {
        const pickImage = (
          mips: readonly NanitePbrTextureMipEntry[],
          fallbackUrl: string | undefined
        ): string | undefined => {
          const imgMips = mips.filter((m) => m.format === 'image-srgb' || m.format === 'image-linear');
          if (imgMips.length > 0) {
            const exact = imgMips.find((m) => m.width === tailDim);
            if (exact !== undefined) {
              return exact.url;
            }
            const below = imgMips.filter((m) => m.width <= tailDim);
            if (below.length > 0) {
              below.sort((a, b) => b.width - a.width);
              return below[0]!.url;
            }
            return imgMips[imgMips.length - 1]!.url;
          }
          return fallbackUrl;
        };
        const channels: { channel: 'albedo' | 'arm' | 'normal'; url: string }[] = [];
        const albUrl = pickImage(entry.albedoMips, entry.fallbackAlbedoUrl);
        const armUrl = pickImage(entry.armMips, entry.fallbackArmUrl);
        const norUrl = pickImage(entry.normalMips, entry.fallbackNormalUrl);
        if (albUrl !== undefined) {
          channels.push({ channel: 'albedo', url: albUrl });
        }
        if (armUrl !== undefined) {
          channels.push({ channel: 'arm', url: armUrl });
        }
        if (norUrl !== undefined) {
          channels.push({ channel: 'normal', url: norUrl });
        }
        const decoded = await Promise.all(
          channels.map(async (c) => {
            const bytes = await this._fetchBytes(c.url, entry.cacheBinding, signal, 10);
            const bitmap = await createImageBitmap(new Blob([bytes]));
            return { channel: c.channel, bitmap };
          })
        );
        if (this._destroyed || !entry.alive || signal.aborted) {
          for (const d of decoded) {
            d.bitmap.close();
          }
          return;
        }
        try {
          for (const d of decoded) {
            const getDstTex = (): GPUTexture =>
              d.channel === 'albedo'
                ? svt.tailAlbedoTex
                : d.channel === 'arm'
                  ? svt.tailArmTex
                  : svt.tailNormalTex;
            await this._uploadBitmapWithMipmaps(getDstTex, svtLayer, d.bitmap, signal, tailDim);
            if (d.channel === 'albedo') {
              entry.hasAlbedo = true;
            }
            if (d.channel === 'arm') {
              entry.hasArm = true;
            }
            if (d.channel === 'normal') {
              entry.hasNormal = true;
            }
          }
        } finally {
          for (const d of decoded) {
            d.bitmap.close();
          }
        }
        svt.markMaterialTailReady(entry.slot);
        entry.residentDimension = tailDim;
        entry.desiredDimension = tailDim;
        entry.displayDimLog2 = Math.log2(tailDim);
        entry.loading = false;
        return;
      }

      const pickBcTail = (
        mips: readonly NanitePbrTextureMipEntry[],
        predicate: (m: NanitePbrTextureMipEntry) => boolean
      ): NanitePbrTextureMipEntry[] => {
        const matched = mips.filter(predicate);
        const withinTail = matched.filter((m) => m.width <= tailDim);
        if (withinTail.length > 0) {
          return withinTail;
        }
        if (matched.length === 0) {
          return [];
        }
        // Fallback: if manifest packs 256..4px (or 512..4px) into one DDS, uploadTailLevels selects levels <= tailDim.
        const sorted = [...matched].sort((a, b) => a.width - b.width);
        return [sorted[0]!];
      };
      const albedoTail = pickBcTail(
        entry.albedoMips,
        (m) => m.format === 'bc7-srgb' || m.format === 'bc7-linear'
      );
      const armTail = pickBcTail(entry.armMips, (m) => m.format === 'bc7-linear');
      const normalTail = pickBcTail(entry.normalMips, (m) => m.format === 'bc5-linear');

      const allJobs: { channel: 'albedo' | 'arm' | 'normal'; mipEntry: NanitePbrTextureMipEntry }[] = [];
      for (const m of albedoTail) {
        allJobs.push({ channel: 'albedo', mipEntry: m });
      }
      for (const m of armTail) {
        allJobs.push({ channel: 'arm', mipEntry: m });
      }
      for (const m of normalTail) {
        allJobs.push({ channel: 'normal', mipEntry: m });
      }

      const loaded = await Promise.all(
        allJobs.map(async (job) => {
          const bytes = await this._fetchBytes(
            job.mipEntry.url,
            entry.cacheBinding,
            signal,
            10,
            job.mipEntry.byteLength,
            job.mipEntry.width
          );
          return { channel: job.channel, parsed: parseBcDds(bytes) };
        })
      );
      if (this._destroyed || !entry.alive || signal.aborted) {
        return;
      }

      for (const item of loaded) {
        svt.uploadTailLevels(entry.slot, item.channel, item.parsed.levels);
        if (item.channel === 'albedo') {
          entry.hasAlbedo = true;
        }
        if (item.channel === 'arm') {
          entry.hasArm = true;
        }
        if (item.channel === 'normal') {
          entry.hasNormal = true;
        }
      }
      svt.markMaterialTailReady(entry.slot);
      entry.residentDimension = tailDim;
      entry.desiredDimension = tailDim;
      entry.displayDimLog2 = Math.log2(tailDim);
      entry.loading = false;
      return;
    }

    if (entry.ntcMode === 'sample' && entry.ntcUrl !== undefined) {
      if (!entry.streaming) {
        const bytes = await this._fetchBytes(entry.ntcUrl, entry.cacheBinding, signal, 10);
        if (this._destroyed || !entry.alive || signal.aborted) {
          return;
        }
        const parsed = parseNtcBinary(bytes);
        entry.ntcHeader = parsed;
        this.ntcBank.uploadParsedMaterial(entry.slot, parsed);
        this.ntcBank.flushUniforms();
        entry.hasAlbedo = true;
        entry.hasArm = true;
        entry.hasNormal = true;
        entry.residentDimension = parsed.width;
        entry.desiredDimension = parsed.width;
        entry.displayDimLog2 = Math.log2(Math.max(4, parsed.width));
        entry.loading = false;
        this._writeMaterialUniform(entry);
        this.flushUniforms();
        return;
      }

      // Progressive HTTP Range streaming: fetch ONLY ~24 KiB header+weights + ~512 KiB coarse latent tail!
      const { header, coarseMips } = await this._fetchNtcHeaderAndTail(
        entry.ntcUrl,
        entry.cacheBinding,
        signal
      );
      if (this._destroyed || !entry.alive || signal.aborted) {
        return;
      }
      entry.ntcHeader = header;
      this.ntcBank.uploadCoarseTail(entry.slot, header, coarseMips);
      this.ntcBank.flushUniforms();
      entry.hasAlbedo = true;
      entry.hasArm = true;
      entry.hasNormal = true;
      entry.residentDimension = header.coarseMaxColorDim;
      entry.desiredDimension = header.coarseMaxColorDim;
      entry.displayDimLog2 = Math.log2(Math.max(4, header.coarseMaxColorDim));
      entry.loading = false;
      this._writeMaterialUniform(entry);
      this.flushUniforms();
      return;
    }

    if (entry.ntcMode === 'decode' && entry.ntcUrl !== undefined) {
      // Progressive HTTP Range streaming: fetch ONLY ~24 KiB header+weights + ~512 KiB coarse latent tail!
      // The 7.50 MiB high-res latents (latentMips 0..1) are deferred until camera demand reaches >= 1024px.
      const { header, coarseMips } = await this._fetchNtcHeaderAndTail(
        entry.ntcUrl,
        entry.cacheBinding,
        signal
      );
      if (this._destroyed || !entry.alive || signal.aborted) {
        return;
      }
      entry.ntcHeader = header;
      const decoder = await this._ensureNtcDecoder();
      if (this._destroyed || !entry.alive || signal.aborted) {
        return;
      }
      const ntcGpu = decoder.createMaterialGpuFromTail(entry.name, header, coarseMips);
      entry.ntcGpu = ntcGpu;

      const initDim = Math.min(header.coarseMaxColorDim, Math.max(4, maxDim));
      if (initDim > this._arrayDimension) {
        this._cancelPendingResize();
        this._resizeArrayGeometrySync(initDim, this._arrayLayers);
      }

      // Decode all coarse mips <= initDim (e.g. 256..1 = 9 tiny dispatches, < 0.2 ms) directly from coarse latents.
      const enc = this._backend.device.createCommandEncoder({
        label: `nanite ntc initial tail ${entry.name}`,
      });
      decoder.resetFrameCursor();
      for (let m = 0; m < header.colorMips.length; m++) {
        const cm = header.colorMips[m]!;
        if (cm.width > initDim) {
          continue;
        }
        const dstMipLevel = Math.round(Math.log2(this._arrayDimension / cm.width));
        if (dstMipLevel < 0 || dstMipLevel >= this._albedoTexture.mipLevelCount) {
          continue;
        }
        for (let ty = 0; ty < cm.height; ty += NTC_DECODE_TILE_SIZE) {
          for (let tx = 0; tx < cm.width; tx += NTC_DECODE_TILE_SIZE) {
            decoder.encodeDecodeTile(
              enc,
              ntcGpu,
              m,
              tx,
              ty,
              Math.min(NTC_DECODE_TILE_SIZE, cm.width - tx),
              Math.min(NTC_DECODE_TILE_SIZE, cm.height - ty),
              {
                albedoArray: this._albedoTexture,
                armArray: this._armTexture,
                normalArray: this._normalTexture,
                arrayLayer: entry.slot,
                dstMipLevel,
              }
            );
          }
        }
      }
      this._backend.device.queue.submit([enc.finish()]);

      entry.hasAlbedo = true;
      entry.hasArm = true;
      entry.hasNormal = true;
      entry.residentDimension = initDim;
      entry.displayDimLog2 = Math.log2(Math.max(4, initDim));
      entry.loading = false;
      this._writeMaterialUniform(entry);
      this.flushUniforms();
      return;
    }

    if (entry.usesBcChannels) {
      const albedoTail = entry.albedoMips.filter(
        (m) => (m.format === 'bc7-srgb' || m.format === 'bc7-linear') && m.width <= maxDim
      );
      const armTail = entry.armMips.filter((m) => m.format === 'bc7-linear' && m.width <= maxDim);
      const normalTail = entry.normalMips.filter((m) => m.format === 'bc5-linear' && m.width <= maxDim);

      const allJobs: { channel: 'albedo' | 'arm' | 'normal'; mipEntry: NanitePbrTextureMipEntry }[] = [];
      for (const m of albedoTail) {
        allJobs.push({ channel: 'albedo', mipEntry: m });
      }
      for (const m of armTail) {
        allJobs.push({ channel: 'arm', mipEntry: m });
      }
      for (const m of normalTail) {
        allJobs.push({ channel: 'normal', mipEntry: m });
      }

      if (allJobs.length === 0) {
        entry.residentDimension = maxDim;
        entry.displayDimLog2 = Math.log2(Math.max(4, maxDim));
        entry.loading = false;
        this._writeMaterialUniform(entry);
        this.flushUniforms();
        return;
      }

      let maxLoadedDim = 4;
      for (const j of allJobs) {
        if (j.mipEntry.width > maxLoadedDim) {
          maxLoadedDim = j.mipEntry.width;
        }
      }

      const loaded = await Promise.all(
        allJobs.map(async (job) => {
          const bytes = await this._fetchBytes(
            job.mipEntry.url,
            entry.cacheBinding,
            signal,
            10,
            job.mipEntry.byteLength,
            job.mipEntry.width
          );
          return { channel: job.channel, mipEntry: job.mipEntry, parsed: parseBcDds(bytes) };
        })
      );
      if (this._destroyed || !entry.alive || signal.aborted) {
        return;
      }

      if (maxLoadedDim > this._arrayDimension) {
        this._cancelPendingResize();
        this._resizeArrayGeometrySync(maxLoadedDim, this._arrayLayers);
      }

      for (const item of loaded) {
        const targetTex =
          item.channel === 'albedo'
            ? this._albedoTexture
            : item.channel === 'arm'
              ? this._armTexture
              : this._normalTexture;
        for (const level of item.parsed.levels) {
          const mipLevel = Math.round(Math.log2(this._arrayDimension / level.width));
          if (mipLevel < 0 || mipLevel >= targetTex.mipLevelCount) {
            continue;
          }
          this._backend.device.queue.writeTexture(
            { texture: targetTex, mipLevel, origin: { x: 0, y: 0, z: entry.slot } },
            level.data,
            { bytesPerRow: level.bytesPerRow, rowsPerImage: level.rowsPerImage },
            { width: level.width, height: level.height, depthOrArrayLayers: 1 }
          );
        }
        if (item.channel === 'albedo') {
          entry.hasAlbedo = true;
        }
        if (item.channel === 'arm') {
          entry.hasArm = true;
        }
        if (item.channel === 'normal') {
          entry.hasNormal = true;
        }
      }

      entry.residentDimension = maxLoadedDim;
      entry.displayDimLog2 = Math.log2(Math.max(4, maxLoadedDim));
      entry.loading = false;
      this._writeMaterialUniform(entry);
      this.flushUniforms();
      return;
    }

    // Standard RGBA8 path (JPG / PNG / WebP) with GPU mipmap generation via TextureMipmapGenerator.
    await this._loadRgba8Tier(entry, maxDim, signal);
  }

  private async _promoteMaterial(entry: MaterialEntry, nextDim: number): Promise<void> {
    if (this._destroyed || !entry.alive || entry.loading) {
      return;
    }
    entry.loading = true;
    this._activePromotions++;
    if (nextDim >= 2048) {
      this._largePromotionsInFlight++;
    }
    const signal = entry.controller.signal;
    let handedOffToQueue = false;
    try {
      if (entry.ntcMode === 'sample' && entry.ntcHeader !== undefined && entry.ntcUrl !== undefined) {
        const header = entry.ntcHeader;
        if (header.highResRange !== undefined) {
          const hiBuf = await this._fetchRangeBytes(
            entry.ntcUrl,
            header.highResRange.startByte,
            header.highResRange.endByteExclusive,
            entry.cacheBinding,
            signal,
            25
          );
          if (this._destroyed || !entry.alive || signal.aborted) {
            return;
          }
          const highResMips = unpackNtcLatentRange(
            header,
            hiBuf,
            header.highResRange.startByte,
            0,
            header.coarseStartLatentMip - 1
          );
          this.ntcBank.uploadHighResLatents(entry.slot, highResMips);
          this.ntcBank.flushUniforms();
        }
        entry.residentDimension = header.width;
        entry.displayDimLog2 = Math.log2(Math.max(4, header.width));
        entry.loading = false;
        this._promotionCount++;
        this._writeMaterialUniform(entry);
        this.flushUniforms();
        return;
      }

      if (entry.ntcMode === 'decode' && entry.ntcGpu !== undefined) {
        const header = entry.ntcGpu.header;
        const colorMipIndex = header.colorMips.findIndex(
          (cm) => cm.width === nextDim && cm.height === nextDim
        );
        if (colorMipIndex < 0) {
          entry.residentDimension = nextDim;
          entry.loading = false;
          this._writeMaterialUniform(entry);
          this.flushUniforms();
          return;
        }
        const cm = header.colorMips[colorMipIndex]!;
        // Fetch the 7.50 MiB high-res latents [0..1] ONLY when this material first demands >= 1024px!
        if (
          cm.latentMip < entry.ntcGpu.firstResidentLatentMip &&
          header.highResRange !== undefined &&
          entry.ntcUrl !== undefined
        ) {
          const hiBuf = await this._fetchRangeBytes(
            entry.ntcUrl,
            header.highResRange.startByte,
            header.highResRange.endByteExclusive,
            entry.cacheBinding,
            signal,
            25
          );
          if (this._destroyed || !entry.alive || signal.aborted) {
            return;
          }
          const highResMips = unpackNtcLatentRange(
            header,
            hiBuf,
            header.highResRange.startByte,
            0,
            header.coarseStartLatentMip - 1
          );
          this._ntcDecoder?.upgradeMaterialGpuHighRes(entry.ntcGpu, highResMips);
        }
        const targetArrayDim = Math.min(entry.targetMaxDimension, Math.max(nextDim, entry.desiredDimension));
        this._ntcDecodeQueue.push({
          entry,
          nextDim,
          targetArrayDim,
          colorMipIndex,
          tileX: 0,
          tileY: 0,
        });
        handedOffToQueue = true;
        return;
      }

      if (entry.usesBcChannels) {
        const pick = (list: readonly NanitePbrTextureMipEntry[], formats: readonly string[]) =>
          list.find((m) => formats.includes(m.format) && m.width === nextDim);

        const alb = pick(entry.albedoMips, ['bc7-srgb', 'bc7-linear']);
        const arm = pick(entry.armMips, ['bc7-linear']);
        const nor = pick(entry.normalMips, ['bc5-linear']);
        const jobs: { channel: 'albedo' | 'arm' | 'normal'; mipEntry: NanitePbrTextureMipEntry }[] = [];
        if (alb !== undefined) {
          jobs.push({ channel: 'albedo', mipEntry: alb });
        }
        if (arm !== undefined) {
          jobs.push({ channel: 'arm', mipEntry: arm });
        }
        if (nor !== undefined) {
          jobs.push({ channel: 'normal', mipEntry: nor });
        }

        if (jobs.length === 0) {
          const prevLog2 =
            entry.displayDimLog2 > 0
              ? entry.displayDimLog2
              : Math.log2(Math.max(4, entry.residentDimension || nextDim));
          entry.residentDimension = nextDim;
          entry.displayDimLog2 = Math.min(prevLog2, Math.log2(Math.max(4, nextDim)));
          entry.loading = false;
          this._writeMaterialUniform(entry);
          this.flushUniforms();
          return;
        }

        // Fetch all 3 channels in parallel, then parse large 16 MiB DDS buffers one channel at a time
        // so Scene Worker never spikes GC / ArrayBuffer allocation by 48 MiB in a single microtask.
        const fetched = await Promise.all(
          jobs.map(async (job) => ({
            channel: job.channel,
            raw: await this._fetchRaw(
              job.mipEntry.url,
              entry.cacheBinding,
              signal,
              25,
              job.mipEntry.byteLength,
              job.mipEntry.width
            ),
          }))
        );
        if (this._destroyed || !entry.alive || signal.aborted) {
          for (const item of fetched) {
            item.raw.release();
          }
          return;
        }

        const channels: PendingChannelSlice[] = [];
        for (let i = 0; i < fetched.length; i++) {
          const item = fetched[i]!;
          let buf: ArrayBuffer;
          try {
            buf = await item.raw.toArrayBuffer();
          } finally {
            item.raw.release();
          }
          if (this._destroyed || !entry.alive || signal.aborted) {
            for (let k = i + 1; k < fetched.length; k++) {
              fetched[k]!.raw.release();
            }
            return;
          }
          const parsed = parseBcDds(buf);
          const level = parsed.levels[0]!;
          channels.push({
            channel: item.channel,
            width: level.width,
            height: level.height,
            bytesPerRow: level.bytesPerRow,
            data: level.data,
            nextRowPx: 0,
          });
          if (this._hasFramePump && nextDim >= 2048 && i + 1 < fetched.length) {
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
          }
        }

        if (this._destroyed || !entry.alive || signal.aborted) {
          return;
        }

        const targetArrayDim = Math.min(entry.targetMaxDimension, Math.max(nextDim, entry.desiredDimension));
        const pendingJob: PendingPromotionUpload = {
          entry,
          nextDim,
          targetArrayDim,
          channels,
          channelIndex: 0,
        };

        if (this._hasFramePump && nextDim >= 1024) {
          this._uploadQueue.push(pendingJob);
          handedOffToQueue = true;
          return;
        }

        // Small tiers (<= 512px) or headless unit tests without a frame pump upload immediately.
        if (nextDim > this._arrayDimension) {
          this._cancelPendingResize();
          this._resizeArrayGeometrySync(targetArrayDim, this._arrayLayers);
        }
        for (const slice of channels) {
          const targetTex =
            slice.channel === 'albedo'
              ? this._albedoTexture
              : slice.channel === 'arm'
                ? this._armTexture
                : this._normalTexture;
          const mipLevel = Math.round(Math.log2(this._arrayDimension / slice.width));
          if (mipLevel >= 0 && mipLevel < targetTex.mipLevelCount) {
            this._backend.device.queue.writeTexture(
              { texture: targetTex, mipLevel, origin: { x: 0, y: 0, z: entry.slot } },
              slice.data,
              { bytesPerRow: slice.bytesPerRow, rowsPerImage: Math.ceil(slice.height / 4) },
              { width: slice.width, height: slice.height, depthOrArrayLayers: 1 }
            );
          }
        }
        const prevLog2 =
          entry.displayDimLog2 > 0
            ? entry.displayDimLog2
            : Math.log2(Math.max(4, entry.residentDimension || nextDim));
        entry.residentDimension = nextDim;
        entry.displayDimLog2 = Math.min(prevLog2, Math.log2(Math.max(4, nextDim)));
        entry.loading = false;
        this._promotionCount++;
        this._writeMaterialUniform(entry);
        this.flushUniforms();
      } else {
        await this._loadRgba8Tier(entry, nextDim, signal);
        if (!this._destroyed && entry.alive && !signal.aborted) {
          this._promotionCount++;
        }
      }
    } catch {
      if (entry.alive) {
        entry.loading = false;
      }
    } finally {
      if (!handedOffToQueue) {
        this._finishPromotionTracking(nextDim);
      }
    }
  }

  private _finishPromotionTracking(dim: number): void {
    this._activePromotions = Math.max(0, this._activePromotions - 1);
    if (dim >= 2048) {
      this._largePromotionsInFlight = Math.max(0, this._largePromotionsInFlight - 1);
    }
  }

  private _completeSlicedPromotion(job: PendingPromotionUpload): void {
    const entry = job.entry;
    if (!this._destroyed && entry.alive) {
      const prevLog2 =
        entry.displayDimLog2 > 0
          ? entry.displayDimLog2
          : Math.log2(Math.max(4, entry.residentDimension || job.nextDim));
      entry.residentDimension = job.nextDim;
      // Keep displayDimLog2 at prior mip so tickMipFade() smoothly crossfades in the newly uploaded mip.
      entry.displayDimLog2 = Math.min(prevLog2, Math.log2(Math.max(4, job.nextDim)));
      entry.loading = false;
      this._promotionCount++;
      this._writeMaterialUniform(entry);
      this.flushUniforms();
    }
    this._finishPromotionTracking(job.nextDim);
  }

  private async _loadRgba8Tier(entry: MaterialEntry, targetDim: number, signal: AbortSignal): Promise<void> {
    const pickImage = (
      mips: readonly NanitePbrTextureMipEntry[],
      fallbackUrl: string | undefined
    ): string | undefined => {
      const imgMips = mips.filter((m) => m.format === 'image-srgb' || m.format === 'image-linear');
      if (imgMips.length > 0) {
        const exact = imgMips.find((m) => m.width === targetDim);
        if (exact !== undefined) {
          return exact.url;
        }
        // Pick largest <= targetDim, else smallest available.
        const below = imgMips.filter((m) => m.width <= targetDim);
        if (below.length > 0) {
          below.sort((a, b) => b.width - a.width);
          return below[0]!.url;
        }
        return imgMips[imgMips.length - 1]!.url;
      }
      return fallbackUrl;
    };

    const albUrl = pickImage(entry.albedoMips, entry.fallbackAlbedoUrl);
    const armUrl = pickImage(entry.armMips, entry.fallbackArmUrl);
    const norUrl = pickImage(entry.normalMips, entry.fallbackNormalUrl);

    const channels: { channel: 'albedo' | 'arm' | 'normal'; url: string }[] = [];
    if (albUrl !== undefined) {
      channels.push({ channel: 'albedo', url: albUrl });
    }
    if (armUrl !== undefined) {
      channels.push({ channel: 'arm', url: armUrl });
    }
    if (norUrl !== undefined) {
      channels.push({ channel: 'normal', url: norUrl });
    }

    if (channels.length === 0) {
      const wasInitial = entry.residentDimension === 0;
      entry.residentDimension = targetDim;
      if (wasInitial) {
        entry.displayDimLog2 = Math.log2(Math.max(4, targetDim));
      }
      entry.loading = false;
      this._writeMaterialUniform(entry);
      this.flushUniforms();
      return;
    }

    const decoded = await Promise.all(
      channels.map(async (c) => {
        const bytes = await this._fetchBytes(c.url, entry.cacheBinding, signal, 15);
        const blob = new Blob([bytes]);
        const bitmap = await createImageBitmap(blob);
        return { channel: c.channel, bitmap };
      })
    );

    if (this._destroyed || !entry.alive || signal.aborted) {
      for (const d of decoded) {
        d.bitmap.close();
      }
      return;
    }

    try {
      let maxDim = 4;
      for (const d of decoded) {
        const dim = Math.min(
          this._backend.device.limits.maxTextureDimension2D,
          1 << Math.round(Math.log2(Math.max(4, Math.max(d.bitmap.width, d.bitmap.height))))
        );
        if (dim > maxDim) {
          maxDim = dim;
        }
      }
      if (maxDim > this._arrayDimension) {
        this._cancelPendingResize();
        this._resizeArrayGeometrySync(maxDim, this._arrayLayers);
      }

      for (const d of decoded) {
        const targetTex =
          d.channel === 'albedo'
            ? this._albedoTexture
            : d.channel === 'arm'
              ? this._armTexture
              : this._normalTexture;
        await this._uploadBitmapWithMipmaps(targetTex, entry.slot, d.bitmap, signal);
        if (d.channel === 'albedo') {
          entry.hasAlbedo = true;
        }
        if (d.channel === 'arm') {
          entry.hasArm = true;
        }
        if (d.channel === 'normal') {
          entry.hasNormal = true;
        }
      }
      const wasInitial = entry.residentDimension === 0;
      const prevLog2 =
        entry.displayDimLog2 > 0
          ? entry.displayDimLog2
          : Math.log2(Math.max(4, entry.residentDimension || maxDim));
      entry.residentDimension = maxDim;
      entry.displayDimLog2 = wasInitial
        ? Math.log2(Math.max(4, maxDim))
        : Math.min(prevLog2, Math.log2(Math.max(4, maxDim)));
      entry.loading = false;
      this._writeMaterialUniform(entry);
      this.flushUniforms();
    } finally {
      for (const d of decoded) {
        d.bitmap.close();
      }
    }
  }

  private async _upgradeSvtNtcHighResLatents(entry: MaterialEntry): Promise<void> {
    if (
      this._destroyed ||
      !entry.alive ||
      entry.ntcGpu === undefined ||
      entry.ntcHeader === undefined ||
      entry.ntcHeader.highResRange === undefined ||
      entry.ntcUrl === undefined
    ) {
      return;
    }
    const header = entry.ntcHeader;
    const signal = entry.controller.signal;
    if (entry.ntcGpu.firstResidentLatentMip === 0) {
      return;
    }
    try {
      const hiBuf = await this._fetchRangeBytes(
        entry.ntcUrl,
        header.highResRange!.startByte,
        header.highResRange!.endByteExclusive,
        entry.cacheBinding,
        signal,
        25
      );
      if (this._destroyed || !entry.alive || signal.aborted || entry.ntcGpu === undefined) {
        return;
      }
      const highResMips = unpackNtcLatentRange(
        header,
        hiBuf,
        header.highResRange!.startByte,
        0,
        header.coarseStartLatentMip - 1
      );
      this._ntcDecoder?.upgradeMaterialGpuHighRes(entry.ntcGpu, highResMips);
    } catch {
      // Transient abort; ignored during teardown.
    }
  }

  private async _uploadBitmapWithMipmaps(
    targetArray: GPUTexture | (() => GPUTexture),
    layer: number,
    bitmap: ImageBitmap,
    signal: AbortSignal,
    targetDim = this._arrayDimension
  ): Promise<void> {
    const initialTarget = typeof targetArray === 'function' ? targetArray() : targetArray;
    const dim = Math.min(targetDim, Math.max(4, bitmap.width));
    const startMip = Math.max(0, Math.round(Math.log2(targetDim / dim)));
    const scratchMips = Math.max(1, initialTarget.mipLevelCount - startMip);
    const scratch = this._backend.createTextureResource({
      label: 'nanite pbr rgba8 mip scratch',
      size: { width: dim, height: dim, depthOrArrayLayers: 1 },
      mipLevelCount: scratchMips,
      format: initialTarget.format,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });
    let prepared;
    try {
      this._backend.device.queue.copyExternalImageToTexture(
        { source: bitmap },
        { texture: scratch },
        { width: dim, height: dim }
      );
      prepared = await this._mipmapGenerator.prepare({ texture: scratch, signal });
      if (this._destroyed || signal.aborted) {
        return;
      }
      const liveTarget = typeof targetArray === 'function' ? targetArray() : targetArray;
      const enc = this._backend.device.createCommandEncoder({ label: 'nanite pbr mip gen & copy' });
      this._mipmapGenerator.encode(prepared, enc);
      for (let m = 0; m < scratchMips; m++) {
        const mw = Math.max(1, dim >> m);
        enc.copyTextureToTexture(
          { texture: scratch, mipLevel: m },
          { texture: liveTarget, mipLevel: startMip + m, origin: { x: 0, y: 0, z: layer } },
          { width: mw, height: mw, depthOrArrayLayers: 1 }
        );
      }
      this._backend.device.queue.submit([enc.finish()]);
    } finally {
      if (prepared !== undefined) {
        this._mipmapGenerator.release(prepared);
      }
      this._backend.releaseTextureResource(scratch);
    }
  }

  private _resolveMaxMaterialDim(hintName?: string): number {
    let maxDim = 0;
    for (const m of this._materials) {
      if (m === undefined || !m.alive) {
        continue;
      }
      if (hintName !== undefined && m.name !== hintName && !hintName.startsWith(m.name)) {
        continue;
      }
      let mDim = m.targetMaxDimension;
      for (const mip of m.albedoMips) {
        if (mip.width > mDim) {
          mDim = mip.width;
        }
      }
      if (mDim > maxDim) {
        maxDim = mDim;
      }
    }
    return maxDim > 0 ? maxDim : 4096;
  }

  private _describeTextureTransfer(
    url: string,
    rangeBytes?: number,
    explicitDim?: number
  ): { readonly label: string; readonly kind: NaniteDownloadItemKind } {
    const clean = url.split('?')[0] ?? url;
    const parts = clean.split('/');
    const file = parts[parts.length - 1] ?? clean;
    const parent = parts[parts.length - 2] ?? '';

    const ntcMatch = /^([a-z0-9_]+)\.ntc$/i.exec(file);
    if (ntcMatch) {
      const mat = ntcMatch[1]!;
      const partLabel =
        rangeBytes === undefined
          ? '完整包'
          : rangeBytes <= 65536
            ? '头+MLP权重'
            : rangeBytes >= 3 * 1048576
              ? '高分Latent'
              : '粗尾链';
      return { label: `NTC Range · ${mat} ${partLabel}`, kind: 'ntc-range' };
    }

    const ddsTailMatch = /^rdo_([a-z0-9_]+)_(diff|arm|nor)_tail(\d+)\.dds$/i.exec(file);
    if (ddsTailMatch) {
      return {
        label: `BC 尾链${ddsTailMatch[3]} · ${ddsTailMatch[1]} ${ddsTailMatch[2]}`,
        kind: 'tail',
      };
    }

    const ddsMipMatch = /^rdo_([a-z0-9_]+)_(diff|arm|nor)_m(\d+)\.dds$/i.exec(file);
    if (ddsMipMatch) {
      const baseTopDim = this._resolveMaxMaterialDim(ddsMipMatch[1]);
      const dim =
        explicitDim !== undefined && explicitDim > 0
          ? explicitDim
          : Math.max(4, baseTopDim >> Number(ddsMipMatch[3]));
      const dimTag = dim >= 1024 ? `${dim / 1024}K` : `${dim}px`;
      const fmt = ddsMipMatch[2] === 'nor' ? 'BC5' : 'BC7';
      return {
        label: `${fmt} ${dimTag} · ${ddsMipMatch[1]} ${ddsMipMatch[2]}`,
        kind: dim <= 512 ? 'tail' : 'mip-bc',
      };
    }

    const webpMipMatch = /^mip(\d+)\.(webp|png|jpg)$/i.exec(file);
    if (webpMipMatch) {
      const baseTopDim = this._resolveMaxMaterialDim(parent);
      const dim =
        explicitDim !== undefined && explicitDim > 0
          ? explicitDim
          : Math.max(4, baseTopDim >> Number(webpMipMatch[1]));
      const dimTag = dim >= 1024 ? `${dim / 1024}K` : `${dim}px`;
      return {
        label: `WebP ${dimTag} · ${parent}`,
        kind: dim <= 512 ? 'tail' : 'mip-image',
      };
    }

    return { label: file, kind: 'mip-image' };
  }

  private async _fetchRaw(
    url: string,
    cacheBinding: CacheBinding | undefined,
    signal: AbortSignal,
    priority: number,
    expectedBytes = 0,
    explicitDim?: number
  ): Promise<{ toArrayBuffer: () => Promise<ArrayBuffer>; release: () => void }> {
    const desc = this._describeTextureTransfer(url, undefined, explicitDim);
    const dlId = this._downloadMonitor.begin(desc.label, desc.kind, expectedBytes);
    const onProgress = (loadedBytes: number, totalBytes: number): void => {
      this._downloadMonitor.progress(dlId, loadedBytes, totalBytes);
    };
    let monitorFinished = false;
    const finishMonitor = (bytes: number, fromCache: boolean, ok: boolean): void => {
      if (!monitorFinished) {
        monitorFinished = true;
        this._downloadMonitor.finish(dlId, bytes, fromCache, ok);
      }
    };

    try {
      if (cacheBinding !== undefined) {
        const op = cacheBinding.requestOperation({ url, signal }, priority, onProgress);
        const blob = await op.promise;
        let released = false;
        let accepted = false;
        const fromCache = cacheBinding.isCacheHit?.(blob) === true;
        if (fromCache) {
          this._cachedHits++;
        } else {
          this._networkFetches++;
        }
        return {
          toArrayBuffer: async () => {
            try {
              const buf = await blob.arrayBuffer();
              cacheBinding.accept(blob);
              accepted = true;
              this._downloadedBytes += buf.byteLength;
              finishMonitor(buf.byteLength, fromCache, true);
              return buf;
            } catch (error) {
              if (!accepted) {
                cacheBinding.reject(blob);
              }
              finishMonitor(0, fromCache, false);
              throw error;
            }
          },
          release: () => {
            if (!released) {
              released = true;
              finishMonitor(0, fromCache, false);
              cacheBinding.release(blob);
            }
          },
        };
      }

      const op = this._resources.fetch({ url, responseType: 'arraybuffer', signal }, priority, onProgress);
      const result = (await op.promise) as ArrayBuffer | Blob | { readonly blob: Blob };
      this._networkFetches++;
      return {
        toArrayBuffer: async () => {
          try {
            let buf: ArrayBuffer;
            if (result instanceof ArrayBuffer) {
              buf = result;
            } else {
              const blob = result instanceof Blob ? result : result.blob;
              buf = await blob.arrayBuffer();
            }
            this._downloadedBytes += buf.byteLength;
            finishMonitor(buf.byteLength, false, true);
            return buf;
          } catch (error) {
            finishMonitor(0, false, false);
            throw error;
          }
        },
        release: () => {
          finishMonitor(0, false, false);
        },
      };
    } catch (error) {
      finishMonitor(0, false, false);
      throw error;
    }
  }

  private async _fetchBytes(
    url: string,
    cacheBinding: CacheBinding | undefined,
    signal: AbortSignal,
    priority: number,
    expectedBytes = 0,
    explicitDim?: number
  ): Promise<ArrayBuffer> {
    const raw = await this._fetchRaw(url, cacheBinding, signal, priority, expectedBytes, explicitDim);
    try {
      return await raw.toArrayBuffer();
    } finally {
      raw.release();
    }
  }

  private async _fetchRangeBytes(
    url: string,
    startByte: number,
    endByteExclusive: number,
    cacheBinding: CacheBinding | undefined,
    signal: AbortSignal,
    priority: number
  ): Promise<ArrayBuffer> {
    const endInclusive = Math.max(startByte, endByteExclusive - 1);
    const expectedLen = endByteExclusive - startByte;
    const rangeHeader = `bytes=${startByte}-${endInclusive}`;
    const cacheKey = `${url}#${rangeHeader}`;
    const desc = this._describeTextureTransfer(url, expectedLen);
    const dlId = this._downloadMonitor.begin(desc.label, desc.kind, expectedLen);
    const onProgress = (loadedBytes: number, totalBytes: number): void => {
      this._downloadMonitor.progress(dlId, loadedBytes, totalBytes);
    };

    let buf: ArrayBuffer;
    let fromCache = false;
    let ok = false;
    let loadedBytes = 0;
    try {
      if (cacheBinding !== undefined) {
        const op = cacheBinding.requestOperation(
          { url, headers: { Range: rangeHeader }, cacheKey, signal },
          priority,
          onProgress
        );
        const blob = await op.promise;
        let accepted = false;
        fromCache = cacheBinding.isCacheHit?.(blob) === true;
        if (fromCache) {
          this._cachedHits++;
        } else {
          this._networkFetches++;
        }
        try {
          buf = await blob.arrayBuffer();
          cacheBinding.accept(blob);
          accepted = true;
          this._downloadedBytes += buf.byteLength;
          loadedBytes = buf.byteLength;
          ok = true;
        } catch (error) {
          if (!accepted) {
            cacheBinding.reject(blob);
          }
          throw error;
        } finally {
          cacheBinding.release(blob);
        }
      } else {
        const op = this._resources.fetch(
          { url, headers: { Range: rangeHeader }, responseType: 'arraybuffer', signal },
          priority,
          onProgress
        );
        const result = (await op.promise) as ArrayBuffer | Blob | { readonly blob: Blob };
        this._networkFetches++;
        if (result instanceof ArrayBuffer) {
          buf = result;
        } else {
          const blob = result instanceof Blob ? result : result.blob;
          buf = await blob.arrayBuffer();
        }
        this._downloadedBytes += buf.byteLength;
        loadedBytes = buf.byteLength;
        ok = true;
      }
    } finally {
      this._downloadMonitor.finish(dlId, loadedBytes, fromCache, ok);
    }

    // Gracefully handle servers that ignore Range and return 200 OK full body.
    if (buf.byteLength > expectedLen && startByte + expectedLen <= buf.byteLength) {
      return buf.slice(startByte, endByteExclusive);
    }
    return buf;
  }

  private async _fetchNtcHeaderAndTail(
    url: string,
    cacheBinding: CacheBinding | undefined,
    signal: AbortSignal,
    maxTailDim?: number
  ): Promise<{
    readonly header: ParsedNtcHeader;
    readonly coarseMips: readonly NtcLatentMipData[];
    readonly firstLatentMip: number;
  }> {
    let prefixBuf = await this._fetchRangeBytes(
      url,
      0,
      NTC_INITIAL_HEADER_PROBE_BYTES,
      cacheBinding,
      signal,
      10
    );
    const neededEnd = getNtcHeaderAndWeightsEndByte(prefixBuf);
    if (neededEnd > prefixBuf.byteLength) {
      prefixBuf = await this._fetchRangeBytes(url, 0, neededEnd, cacheBinding, signal, 10);
    }
    const header = parseNtcHeaderAndWeights(prefixBuf);
    let firstLatentMip = header.coarseStartLatentMip;
    let tailRange = header.coarseTailRange;
    if (maxTailDim !== undefined) {
      const targetColorIdx = header.colorMips.findIndex((cm) => cm.width <= maxTailDim);
      if (targetColorIdx >= 0) {
        const targetLatent = header.colorMips[targetColorIdx]!.latentMip;
        if (targetLatent > firstLatentMip && targetLatent < header.latentMipLayouts.length) {
          firstLatentMip = targetLatent;
          let startByte = Number.POSITIVE_INFINITY;
          let endByteExclusive = 0;
          for (let m = firstLatentMip; m < header.latentMipLayouts.length; m++) {
            for (const r of header.latentMipLayouts[m]!.layerRanges) {
              if (r.startByte < startByte) {
                startByte = r.startByte;
              }
              if (r.endByteExclusive > endByteExclusive) {
                endByteExclusive = r.endByteExclusive;
              }
            }
          }
          tailRange = { startByte, endByteExclusive };
        }
      }
    }
    const tailBuf = await this._fetchRangeBytes(
      url,
      tailRange.startByte,
      tailRange.endByteExclusive,
      cacheBinding,
      signal,
      10
    );
    const coarseMips = unpackNtcLatentRange(
      header,
      tailBuf,
      tailRange.startByte,
      firstLatentMip,
      header.latentMipLayouts.length - 1
    );
    return { header, coarseMips, firstLatentMip };
  }

  private _switchEmptyCompressionMode(nextMode: 'bc7-bc5' | 'rgba8'): void {
    const oldAlbedo = this._albedoTexture;
    const oldArm = this._armTexture;
    const oldNormal = this._normalTexture;
    this._compressionMode = nextMode;
    const created = this._createTextureTriplet(this._arrayDimension, this._arrayLayers, nextMode);
    this._albedoTexture = created.albedo;
    this._armTexture = created.arm;
    this._normalTexture = created.normal;
    this._bindGroup = this._rebuildBindGroup();
    oldAlbedo.destroy();
    oldArm.destroy();
    oldNormal.destroy();
  }

  private _requestArrayResize(nextDim: number, nextLayers: number): void {
    if (nextDim === this._arrayDimension && nextLayers === this._arrayLayers) {
      return;
    }
    if (!this._hasFramePump) {
      this._resizeArrayGeometrySync(nextDim, nextLayers);
      return;
    }
    if (
      this._pendingResize !== undefined &&
      this._pendingResize.nextDim === nextDim &&
      this._pendingResize.nextLayers === nextLayers
    ) {
      return;
    }
    this._cancelPendingResize();
    this._pendingResize = {
      nextDim,
      nextLayers,
      oldDim: this._arrayDimension,
      oldLayers: this._arrayLayers,
      step: 0,
      albedo: undefined,
      arm: undefined,
      normal: undefined,
    };
  }

  private _cancelPendingResize(): void {
    const pending = this._pendingResize;
    if (pending === undefined) {
      return;
    }
    this._pendingResize = undefined;
    pending.albedo?.destroy();
    pending.arm?.destroy();
    pending.normal?.destroy();
  }

  /**
   * Allocate & copy 1 of the 3 texture arrays per frame (albedo -> arm -> normal), then atomically
   * swap @group(3) bindGroup on step 2 so D3D12 never allocates 320 MiB in a single frame.
   */
  private _stepPendingResize(): void {
    const pending = this._pendingResize;
    if (pending === undefined || this._destroyed) {
      return;
    }
    const copyLayers = Math.min(pending.oldLayers, pending.nextLayers);
    if (pending.step === 0) {
      const tex = this._createChannelTexture(
        'albedo',
        pending.nextDim,
        pending.nextLayers,
        this._compressionMode
      );
      this._submitSingleChannelMipCopy(this._albedoTexture, tex, pending.oldDim, pending.nextDim, copyLayers);
      pending.albedo = tex;
      pending.step = 1;
      return;
    }
    if (pending.step === 1) {
      const tex = this._createChannelTexture(
        'arm',
        pending.nextDim,
        pending.nextLayers,
        this._compressionMode
      );
      this._submitSingleChannelMipCopy(this._armTexture, tex, pending.oldDim, pending.nextDim, copyLayers);
      pending.arm = tex;
      pending.step = 2;
      return;
    }

    const normalTex = this._createChannelTexture(
      'normal',
      pending.nextDim,
      pending.nextLayers,
      this._compressionMode
    );
    this._submitSingleChannelMipCopy(
      this._normalTexture,
      normalTex,
      pending.oldDim,
      pending.nextDim,
      copyLayers
    );
    pending.normal = normalTex;

    const oldAlbedo = this._albedoTexture;
    const oldArm = this._armTexture;
    const oldNormal = this._normalTexture;

    this._arrayDimension = pending.nextDim;
    this._arrayLayers = pending.nextLayers;
    this._albedoTexture = pending.albedo!;
    this._armTexture = pending.arm!;
    this._normalTexture = pending.normal;
    this._pendingResize = undefined;
    this._bindGroup = this._rebuildBindGroup();

    for (let s = 0; s < NANITE_PBR_MAX_MATERIALS; s++) {
      const entry = this._materials[s];
      if (entry !== undefined && entry.alive) {
        this._writeMaterialUniform(entry);
      }
    }
    this.flushUniforms();

    oldAlbedo.destroy();
    oldArm.destroy();
    oldNormal.destroy();
  }

  private _submitSingleChannelMipCopy(
    src: GPUTexture,
    dst: GPUTexture,
    oldDim: number,
    nextDim: number,
    copyLayers: number
  ): void {
    const enc = this._backend.device.createCommandEncoder({
      label: `nanite pbr channel resize ${oldDim} -> ${nextDim}`,
    });
    this._encodeMipCopyPair(enc, src, dst, oldDim, nextDim, copyLayers);
    this._backend.device.queue.submit([enc.finish()]);
  }

  private _encodeMipCopyPair(
    enc: GPUCommandEncoder,
    src: GPUTexture,
    dst: GPUTexture,
    oldDim: number,
    nextDim: number,
    copyLayers: number
  ): void {
    const isBc = this._compressionMode === 'bc7-bc5';
    if (nextDim >= oldDim) {
      const growDelta = Math.max(0, Math.round(Math.log2(nextDim / oldDim)));
      for (let m = 0; m < src.mipLevelCount; m++) {
        const dstMip = m + growDelta;
        if (dstMip >= dst.mipLevelCount) {
          break;
        }
        const mw = Math.max(isBc ? 4 : 1, oldDim >> m);
        enc.copyTextureToTexture(
          { texture: src, mipLevel: m, origin: { x: 0, y: 0, z: 0 } },
          { texture: dst, mipLevel: dstMip, origin: { x: 0, y: 0, z: 0 } },
          { width: mw, height: mw, depthOrArrayLayers: copyLayers }
        );
      }
    } else {
      const shrinkDelta = Math.max(0, Math.round(Math.log2(oldDim / nextDim)));
      for (let m = 0; m < dst.mipLevelCount; m++) {
        const srcMip = m + shrinkDelta;
        if (srcMip >= src.mipLevelCount) {
          break;
        }
        const mw = Math.max(isBc ? 4 : 1, nextDim >> m);
        enc.copyTextureToTexture(
          { texture: src, mipLevel: srcMip, origin: { x: 0, y: 0, z: 0 } },
          { texture: dst, mipLevel: m, origin: { x: 0, y: 0, z: 0 } },
          { width: mw, height: mw, depthOrArrayLayers: copyLayers }
        );
      }
    }
  }

  /**
   * Synchronous fallback resize used for small initial tails, layer growth, or headless tests without a frame pump.
   */
  private _resizeArrayGeometrySync(nextDim: number, nextLayers: number): void {
    const oldDim = this._arrayDimension;
    const oldLayers = this._arrayLayers;
    if (nextDim === oldDim && nextLayers === oldLayers) {
      return;
    }
    const oldAlbedo = this._albedoTexture;
    const oldArm = this._armTexture;
    const oldNormal = this._normalTexture;

    const next = this._createTextureTriplet(nextDim, nextLayers, this._compressionMode);
    const enc = this._backend.device.createCommandEncoder({
      label: `nanite pbr array resize ${oldDim}x${oldLayers} -> ${nextDim}x${nextLayers}`,
    });
    const copyLayers = Math.min(oldLayers, nextLayers);
    this._encodeMipCopyPair(enc, oldAlbedo, next.albedo, oldDim, nextDim, copyLayers);
    this._encodeMipCopyPair(enc, oldArm, next.arm, oldDim, nextDim, copyLayers);
    this._encodeMipCopyPair(enc, oldNormal, next.normal, oldDim, nextDim, copyLayers);

    this._arrayDimension = nextDim;
    this._arrayLayers = nextLayers;
    this._albedoTexture = next.albedo;
    this._armTexture = next.arm;
    this._normalTexture = next.normal;
    this._bindGroup = this._rebuildBindGroup();

    // Recompute minResidentMip & texSizePx for all active materials against the new array dimension.
    for (let s = 0; s < NANITE_PBR_MAX_MATERIALS; s++) {
      const entry = this._materials[s];
      if (entry !== undefined && entry.alive) {
        this._writeMaterialUniform(entry);
      }
    }
    this.flushUniforms();
    this._backend.device.queue.submit([enc.finish()]);

    oldAlbedo.destroy();
    oldArm.destroy();
    oldNormal.destroy();
  }

  private _createChannelTexture(
    channel: 'albedo' | 'arm' | 'normal',
    dim: number,
    layers: number,
    mode: 'bc7-bc5' | 'rgba8'
  ): GPUTexture {
    const isBc = mode === 'bc7-bc5';
    const mips = mipCountForDimension(dim, isBc);
    const usage =
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_DST |
      GPUTextureUsage.COPY_SRC |
      (isBc ? 0 : GPUTextureUsage.RENDER_ATTACHMENT);
    const format: GPUTextureFormat =
      channel === 'albedo'
        ? isBc
          ? 'bc7-rgba-unorm-srgb'
          : 'rgba8unorm-srgb'
        : channel === 'arm'
          ? isBc
            ? 'bc7-rgba-unorm'
            : 'rgba8unorm'
          : isBc
            ? 'bc5-rg-unorm'
            : 'rgba8unorm';
    return this._backend.device.createTexture({
      label: `nanite pbr ${channel} array (${mode} ${dim}x${layers})`,
      size: { width: dim, height: dim, depthOrArrayLayers: layers },
      mipLevelCount: mips,
      format,
      usage,
    });
  }

  private _createTextureTriplet(
    dim: number,
    layers: number,
    mode: 'bc7-bc5' | 'rgba8'
  ): { readonly albedo: GPUTexture; readonly arm: GPUTexture; readonly normal: GPUTexture } {
    return {
      albedo: this._createChannelTexture('albedo', dim, layers, mode),
      arm: this._createChannelTexture('arm', dim, layers, mode),
      normal: this._createChannelTexture('normal', dim, layers, mode),
    };
  }

  private _rebuildBindGroup(): GPUBindGroup {
    return this._backend.device.createBindGroup({
      label: `nanite pbr texture bank (${this._compressionMode} ${this._arrayDimension}x${this._arrayLayers})`,
      layout: this.bindGroupLayout.layout,
      entries: [
        { binding: 0, resource: { buffer: this._materialBuffer } },
        { binding: 1, resource: this._sampler },
        { binding: 2, resource: this._albedoTexture.createView({ dimension: '2d-array' }) },
        { binding: 3, resource: this._armTexture.createView({ dimension: '2d-array' }) },
        { binding: 4, resource: this._normalTexture.createView({ dimension: '2d-array' }) },
      ],
    });
  }

  private _writeMaterialUniform(entry: MaterialEntry): void {
    const base = entry.slot * MATERIAL_RECORD_FLOATS;
    const f = this._materialFloats;
    const w = this._materialWords;
    f[base] = entry.baseColorFactor[0];
    f[base + 1] = entry.baseColorFactor[1];
    f[base + 2] = entry.baseColorFactor[2];
    f[base + 3] = entry.baseColorFactor[3];

    const arrayLog2 = Math.log2(Math.max(4, this._arrayDimension));
    const residentLog2 = Math.log2(Math.max(4, entry.residentDimension || 4));
    const effectiveLog2 =
      entry.displayDimLog2 > 0 ? Math.min(entry.displayDimLog2, residentLog2) : residentLog2;
    const minResidentMip = Math.max(0, arrayLog2 - effectiveLog2);
    f[base + 4] = entry.roughnessFactor;
    f[base + 5] = entry.metallicFactor;
    f[base + 6] = minResidentMip;
    f[base + 7] = this._arrayDimension;

    f[base + 8] = entry.uvScaleOffset[0];
    f[base + 9] = entry.uvScaleOffset[1];
    f[base + 10] = entry.uvScaleOffset[2];
    f[base + 11] = entry.uvScaleOffset[3];

    let flags = entry.svtEnabled
      ? NANITE_PBR_MATERIAL_FLAG_SVT_OWNED
      : entry.ntcMode === 'sample'
        ? NANITE_PBR_MATERIAL_FLAG_NTC_OWNED
        : NANITE_PBR_MATERIAL_FLAG_ACTIVE;
    if (entry.hasAlbedo) {
      flags |= NANITE_PBR_MATERIAL_FLAG_HAS_ALBEDO;
    }
    if (entry.hasArm) {
      flags |= NANITE_PBR_MATERIAL_FLAG_HAS_ARM;
    }
    if (entry.hasNormal) {
      flags |= NANITE_PBR_MATERIAL_FLAG_HAS_NORMAL;
    }
    if (entry.usesBcChannels) {
      flags |= NANITE_PBR_MATERIAL_FLAG_BC5_NORMAL;
    }
    if (entry.doubleSided) {
      flags |= NANITE_PBR_MATERIAL_FLAG_DOUBLE_SIDED;
    }
    flags |= (entry.albedoTexCoord & 3) << 8;
    flags |= (entry.armTexCoord & 3) << 10;
    flags |= (entry.normalTexCoord & 3) << 12;
    if (entry.alphaMask) {
      flags |= NANITE_PBR_MATERIAL_FLAG_ALPHA_MASK;
      flags |= (Math.round(entry.alphaCutoff * 255) & 0xff) << 16;
    }

    w[base + 12] = entry.slot >>> 0;
    w[base + 13] = entry.slot >>> 0;
    w[base + 14] = entry.slot >>> 0;
    w[base + 15] = flags >>> 0;
    this._materialUniformDirty = true;
  }

  private _allocateSlot(): number {
    for (let s = 0; s < NANITE_PBR_MAX_MATERIALS; s++) {
      if (this._materials[s] === undefined) {
        return s;
      }
    }
    return -1;
  }

  private _ensureNtcDecoder(): Promise<NtcGpuDecoder> {
    if (this._ntcDecoder !== undefined) {
      return Promise.resolve(this._ntcDecoder);
    }
    this._ntcDecoderPromise ??= NtcGpuDecoder.create(this._backend).then((dec) => {
      if (this._destroyed) {
        dec.destroy();
        throw new Error('NaniteTextureBank destroyed while initializing NtcGpuDecoder.');
      }
      this._ntcDecoder = dec;
      return dec;
    });
    return this._ntcDecoderPromise;
  }

  private _requireAlive(): void {
    if (this._destroyed) {
      throw new Error('NaniteTextureBank is destroyed.');
    }
  }
}
