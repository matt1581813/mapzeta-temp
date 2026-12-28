import { BoundingSphere, Cartesian3, Ellipsoid, Matrix4 } from '@cesium/core';
import type {
  GltfPbrGeometryData,
  GltfPbrMaterialSpec,
  PreparedGltfPbrModel,
} from '../../../shared/data/GltfPbrAsset.js';
import type {
  GltfPbrDiagnostics,
  GltfPbrMaterialDiagnostic,
  GltfPbrMaterialOverride,
  GltfPbrModelDescriptor,
  GltfPbrTextureCodecMode,
} from '../../../shared/textures/GltfPbrDescriptor.js';
import { parseNtcBinary } from '../../../shared/textures/ntcReader.js';
import { isGzipFrame, isZstdFrame } from '../../../shared/textures/TextureFormat.js';
import { isKtx2Container } from '../../../shared/textures/ktx2Reader.js';
import type { IndexedJpegMip } from '../../../shared/textures/jpeg/jpegIndexer.js';
import {
  SVT_TAIL_DIM,
  selectSvtPoolFormatForDevice,
  type SvtControlOptions,
  type SvtPoolFormat,
  type SvtTileCodec,
} from '../../../shared/textures/SvtTypes.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import { encodePositionHighLow } from '../../gpu/coordinates/encodePositionHighLow.js';
import { NtcGpuDecoder, NTC_DECODE_TILE_SIZE } from '../../gpu/codecs/ntc/NtcGpuDecoder.js';
import { JpegBlockCache } from '../../gpu/codecs/jpeg/JpegBlockCache.js';
import { NtcTextureBank } from '../../gpu/textures/NtcTextureBank.js';
import { SvtTextureBank } from '../../gpu/textures/svt/SvtTextureBank.js';
import { TextureMipmapGenerator } from '../../gpu/textures/TextureMipmapGenerator.js';
import { uploadDecodedTexture2D, uploadImageBitmap2D } from '../../gpu/textures/TextureUploader.js';
import type { FrameView } from '../../pipeline/contracts/FrameView.js';
import type { SceneDepthSnapshot } from '../../pipeline/contracts/SceneDepth.js';
import type { SharedHzbHistoryContext } from '../../pipeline/contracts/SceneGeometryWork.js';
import type { OcclusionBatch, OcclusionPass } from '../occlusion/OcclusionPass.js';
import type { CacheBinding } from '../../resources/CacheByteClient.js';
import { fetchCachedBytes } from '../../resources/fetchCachedBytes.js';
import type { ResourceClient } from '../../resources/ResourceClient.js';
import type { TemporalGeometry } from '../temporalReconstruction/TemporalGeometry.js';
import { GLTF_TO_LOCAL } from './ModelCollectionTypes.js';
import type { BindGroupLayoutRecord } from '../../gpu/shaders/BindGroupLayoutCache.js';
import {
  PBR_MODEL_DRAW_UNIFORM_BYTES,
  PBR_MODEL_FLAG_ALPHA_MASK,
  PBR_MODEL_FLAG_ARM_BC4,
  PBR_MODEL_FLAG_DOUBLE_SIDED,
  PBR_MODEL_FLAG_HAS_ALBEDO,
  PBR_MODEL_FLAG_HAS_ARM,
  PBR_MODEL_FLAG_HAS_NORMAL,
  PBR_MODEL_FLAG_NORMAL_BC5,
  PBR_MODEL_FLAG_PREV_VALID,
  PBR_MODEL_FLAG_STATIONARY,
  PBR_MODEL_FLAG_TRANSMISSION,
  PBR_MODEL_VIEW_UNIFORM_BYTES,
  PbrModelProgram,
  type PbrModelShaderVariant,
} from './PbrModelProgram.js';

function pbrAlphaFlags(mat: GltfPbrMaterialSpec): number {
  let flags = 0;
  if (mat.alphaMode === 'MASK') {
    flags |= PBR_MODEL_FLAG_ALPHA_MASK;
  }
  if (mat.transmissionFactor > 0.05) {
    flags |= PBR_MODEL_FLAG_TRANSMISSION;
  }
  return flags;
}

const DRAW_UNIFORM_STRIDE = 512; // >= 288 B, aligned to 256 B WebGPU minUniformBufferOffsetAlignment
const INITIAL_DRAW_CAPACITY = 64;
const DDS_MAGIC = 0x20534444;

export interface JpegBlockMaterialHandle {
  readonly textureId: number;
  readonly mipCount: number;
  readonly width: number;
  readonly height: number;
  readonly gpuBytes: number;
  readonly bindGroup: GPUBindGroup;
  release(): void;
}

export interface JpegBlockIndexedBatchItem {
  readonly name: string;
  readonly cacheKey: string;
  readonly mips?: readonly IndexedJpegMip[];
}

export interface JpegBlockMaterialProvider {
  readonly bindGroupLayout: import('../../gpu/shaders/BindGroupLayoutCache.js').BindGroupLayoutRecord;
  readonly fragmentCode: string;
  readonly entryNormal: string;
  readonly entryTemporal: string;
  readonly gpuBytes: number;
  hasCachedKey(cacheKey: string): boolean;
  registerIndexedBatch(items: readonly JpegBlockIndexedBatchItem[]): readonly JpegBlockMaterialHandle[];
  loadMaterial(params: {
    readonly name: string;
    readonly mipUrls: readonly string[];
    readonly fetchBytes: (url: string) => Promise<ArrayBuffer>;
    readonly signal: AbortSignal;
  }): Promise<JpegBlockMaterialHandle>;
  encodePrePass(
    encoder: GPUCommandEncoder,
    draws: readonly MountedJpegBlockDrawRef[],
    viewBuffer: GPUBuffer,
    drawBuffer: GPUBuffer
  ): void;
  settle(submitted: boolean): void;
  destroy(): void;
}

export interface MountedJpegBlockDrawRef {
  readonly dynamicOffset: number;
  readonly positions: GPUBuffer;
  readonly uvs: GPUBuffer;
  readonly normalsAndTangents: GPUBuffer;
  readonly indices: GPUBuffer;
  readonly indexFormat: GPUIndexFormat;
  readonly indexCount: number;
  readonly doubleSided: boolean;
  readonly mirrored: boolean;
  readonly textureId: number;
}

interface GpuGeometryBuffers {
  readonly positions: GPUBuffer;
  readonly uvs: GPUBuffer;
  readonly normalsAndTangents: GPUBuffer;
  readonly indices: GPUBuffer;
  readonly indexFormat: GPUIndexFormat;
  readonly indexCount: number;
  readonly localMin: readonly [number, number, number];
  readonly localMax: readonly [number, number, number];
}

interface GpuMaterialResource {
  readonly name: string;
  readonly variant: PbrModelShaderVariant;
  readonly bindGroup: GPUBindGroup;
  readonly ownedTextures: GPUTexture[];
  readonly flags: number;
  readonly translucent: boolean;
  readonly alphaCutoff: number;
  readonly transmissionFactor: number;
  readonly baseColorFactor: readonly [number, number, number, number];
  readonly roughnessFactor: number;
  readonly metallicFactor: number;
  readonly normalScale: number;
  readonly ntcSlot: number;
  readonly svtSlot: number;
  readonly svtRelease?: () => void;
  readonly jpegHandle: JpegBlockMaterialHandle | undefined;
  readonly jpegProgressiveKey?: string;
  diagnostic: GltfPbrMaterialDiagnostic;
}

interface JpegProgressiveTask {
  readonly cacheKey: string;
  readonly remainingUrls: string[]; // ordered coarse -> fine
  readonly cacheBinding: CacheBinding | undefined;
  readonly controller: AbortController;
  readonly materials: GpuMaterialResource[];
  inFlight: boolean;
}

interface MutableJpegBlockDrawRef {
  dynamicOffset: number;
  readonly positions: GPUBuffer;
  readonly uvs: GPUBuffer;
  readonly normalsAndTangents: GPUBuffer;
  readonly indices: GPUBuffer;
  readonly indexFormat: GPUIndexFormat;
  readonly indexCount: number;
  readonly doubleSided: boolean;
  mirrored: boolean;
  readonly textureId: number;
}

interface MountedDrawItem {
  readonly geometry: GpuGeometryBuffers;
  readonly material: GpuMaterialResource;
  readonly localMatrix: Matrix4;
  readonly doubleSided: boolean;
  readonly jpegRef: MutableJpegBlockDrawRef | undefined;
  worldMatrix: Matrix4;
  prevWorldMatrix: Matrix4;
  linearWorld: Matrix4;
  prevLinearWorld: Matrix4;
  mirrored: boolean;
  anchorHigh: [number, number, number];
  anchorLow: [number, number, number];
  prevAnchorHigh: [number, number, number];
  prevAnchorLow: [number, number, number];
  enuUp: [number, number, number];
  mvp: Float32Array;
  prevMvp: Float32Array;
  hasPrev: boolean;
  movedSinceCommit: boolean;
  prevMvpValid: boolean;
  dynamicOffset: number;
  frameSlot: number;
}

export interface MountedGltfPbrModel {
  readonly modelId: number;
  readonly bounds: BoundingSphere;
  readonly triangleCount: number;
  readonly diagnostics: readonly GltfPbrMaterialDiagnostic[];
  setVisible(visible: boolean): void;
  setPlacement(modelMatrix: readonly number[], scale: number): void;
  destroy(): void;
}

interface ActiveModelRecord {
  readonly modelId: number;
  readonly geometries: readonly GpuGeometryBuffers[];
  readonly materials: readonly GpuMaterialResource[];
  readonly draws: readonly MountedDrawItem[];
  readonly localBounds: BoundingSphere;
  readonly triangleCount: number;
  visible: boolean;
  destroyed: boolean;
}

function isBinaryTextureBytes(bytes: Uint8Array): boolean {
  if (isZstdFrame(bytes) || isGzipFrame(bytes) || isKtx2Container(bytes)) {
    return true;
  }
  if (bytes.byteLength >= 4) {
    const magic = (bytes[0]! | (bytes[1]! << 8) | (bytes[2]! << 16) | (bytes[3]! << 24)) >>> 0;
    if (magic === DDS_MAGIC) {
      return true;
    }
  }
  return false;
}

function isBinaryTextureUrl(url: string | undefined): boolean {
  if (url === undefined) {
    return false;
  }
  const clean = url.split('?')[0]!.toLowerCase();
  return (
    clean.endsWith('.dds') ||
    clean.endsWith('.dds.zst') ||
    clean.endsWith('.dds.gz') ||
    clean.endsWith('.ktx2')
  );
}

function resolveRelativeUrl(uri: string, baseUrl: string): string {
  try {
    return new URL(uri, baseUrl).href;
  } catch {
    return uri;
  }
}

function matchOverride(
  materialName: string,
  overrides: readonly GltfPbrMaterialOverride[] | undefined
): GltfPbrMaterialOverride | undefined {
  if (overrides === undefined || overrides.length === 0) {
    return undefined;
  }
  const lower = materialName.toLowerCase();
  const exact = overrides.find(
    (ov) =>
      ov.materialName !== undefined && ov.materialName !== '*' && ov.materialName.toLowerCase() === lower
  );
  if (exact !== undefined) {
    return exact;
  }
  const partial = overrides.find(
    (ov) =>
      ov.materialName !== undefined &&
      ov.materialName !== '*' &&
      lower.includes(ov.materialName.toLowerCase())
  );
  if (partial !== undefined) {
    return partial;
  }
  return overrides.find((ov) => ov.materialName === undefined || ov.materialName === '*');
}

function createSolidTexture(
  device: GPUDevice,
  label: string,
  rgba: readonly [number, number, number, number],
  srgb: boolean
): GPUTexture {
  const tex = device.createTexture({
    label,
    size: { width: 1, height: 1, depthOrArrayLayers: 1 },
    format: srgb ? 'rgba8unorm-srgb' : 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture(
    { texture: tex },
    new Uint8Array(rgba),
    { bytesPerRow: 4, rowsPerImage: 1 },
    { width: 1, height: 1, depthOrArrayLayers: 1 }
  );
  return tex;
}

function createVertexOrIndexBuffer(
  device: GPUDevice,
  label: string,
  data: ArrayBufferView,
  usage: GPUBufferUsageFlags
): GPUBuffer {
  const size = Math.max(4, Math.ceil(data.byteLength / 4) * 4);
  const buffer = device.createBuffer({
    label,
    size,
    usage: usage | GPUBufferUsage.COPY_DST,
  });
  if (data.byteLength === size) {
    device.queue.writeBuffer(buffer, 0, data.buffer as ArrayBuffer, data.byteOffset, data.byteLength);
  } else {
    const padded = new Uint8Array(size);
    padded.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    device.queue.writeBuffer(buffer, 0, padded);
  }
  return buffer;
}

/**
 * Ordinary glTF PBR runtime executing directly in MapZeta's Scene Worker surface pass (no Nanite VisBuffer).
 * Supports all 5 MapZeta texture families: WebP/JPEG/PNG, DDS & DDS+Zstd (BC1/4/5/6H/7),
 * KTX2 Raw & BasisU (UASTC/ETC1S -> BC/ASTC/ETC2/RGBA8), NV NTC (decode & real-time sample),
 * and pluggable `jpeg_textures` GPU block-cached JPEG textures.
 */
export class GltfPbrModelRuntime {
  private readonly _models = new Map<number, ActiveModelRecord>();
  private readonly _usedNtcSlots = new Uint8Array(256);
  private readonly _usedSvtSlots = new Uint8Array(256);
  private readonly _svtSlotRefCounts = new Int32Array(256);
  private readonly _svtKeyToSlot = new Map<string, number>();
  private readonly _preparedTargets = new Set<string>();
  private readonly _preparedOitFormats = new Set<GPUTextureFormat>();
  private _oitCollectLayout: BindGroupLayoutRecord | undefined;
  private readonly _jpegProgressiveTasks = new Map<string, JpegProgressiveTask>();
  private _jpegProgressiveInFlight = 0;
  private _ntcDecoder: NtcGpuDecoder | undefined;
  private _ntcDecoderPromise: Promise<NtcGpuDecoder> | undefined;
  private _jpegProvider: JpegBlockMaterialProvider | undefined;
  private _jpegProviderPromise: Promise<JpegBlockMaterialProvider> | undefined;
  private _svtBank: SvtTextureBank | undefined;
  private _svtBankPromise: Promise<SvtTextureBank> | undefined;
  private _pendingSvtControl: SvtControlOptions = {};

  private _drawUniformBuffer: GPUBuffer;
  private _drawUniformBindGroup: GPUBindGroup;
  private _drawUniformCapacity = INITIAL_DRAW_CAPACITY;
  private _drawUniformStaging = new ArrayBuffer(INITIAL_DRAW_CAPACITY * DRAW_UNIFORM_STRIDE);
  private _drawUniformF32 = new Float32Array(this._drawUniformStaging);
  private _drawUniformU32 = new Uint32Array(this._drawUniformStaging);
  private readonly _tmpMvp = new Matrix4();
  private readonly _tmpPrevMvp = new Matrix4();
  private readonly _lastPrevRelVp = new Matrix4();
  private _hasLastPrevRelVp = false;

  private readonly _viewUniformBuffer: GPUBuffer;
  private readonly _viewUniformBindGroup: GPUBindGroup;
  private readonly _viewStaging = new ArrayBuffer(PBR_MODEL_VIEW_UNIFORM_BYTES);
  private readonly _viewFloats = new Float32Array(this._viewStaging);
  private _frameSerial = 0;
  private _opaqueRevision = 0;
  private _hasDynamicMotion = false;
  private readonly _preparedFrameDraws: MountedDrawItem[] = [];
  private _frameJpegDraws: MountedJpegBlockDrawRef[] = [];
  private _occlusionBatch: OcclusionBatch | undefined;
  private _occlusionCapacity = 0;
  private _frameOcclusionActive = false;
  private _framePostPending = false;
  private _frameGlassOcclusionActive = false;
  private _destroyed = false;

  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _resources: ResourceClient,
    readonly program: PbrModelProgram,
    private readonly _mipmapGenerator: TextureMipmapGenerator,
    private readonly _ntcBank: NtcTextureBank,
    private readonly _sampler: GPUSampler,
    private readonly _fallbackAlbedo: GPUTexture,
    private readonly _fallbackArm: GPUTexture,
    private readonly _fallbackNormal: GPUTexture,
    private readonly _fallbackAlbedoView: GPUTextureView,
    private readonly _fallbackArmView: GPUTextureView,
    private readonly _fallbackNormalView: GPUTextureView,
    viewUniformBuffer: GPUBuffer,
    viewUniformBindGroup: GPUBindGroup,
    drawUniformBuffer: GPUBuffer,
    drawUniformBindGroup: GPUBindGroup
  ) {
    this._viewUniformBuffer = viewUniformBuffer;
    this._viewUniformBindGroup = viewUniformBindGroup;
    this._drawUniformBuffer = drawUniformBuffer;
    this._drawUniformBindGroup = drawUniformBindGroup;
  }

  static async create(backend: WebGPUBackend, resources: ResourceClient): Promise<GltfPbrModelRuntime> {
    const device = backend.device;
    const ntcBank = await NtcTextureBank.create(backend);
    const program = await PbrModelProgram.create(backend, ntcBank.bindGroupLayout);
    const mipmapGenerator = new TextureMipmapGenerator(backend);

    const sampler = device.createSampler({
      label: 'gltf pbr anisotropic sampler',
      addressModeU: 'repeat',
      addressModeV: 'repeat',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      maxAnisotropy: 8,
    });

    const fallbackAlbedo = createSolidTexture(device, 'gltf pbr fallback albedo', [255, 255, 255, 255], true);
    const fallbackArm = createSolidTexture(device, 'gltf pbr fallback arm', [255, 204, 0, 255], false);
    const fallbackNormal = createSolidTexture(
      device,
      'gltf pbr fallback normal',
      [128, 128, 255, 255],
      false
    );

    const viewUniformBuffer = device.createBuffer({
      label: 'gltf pbr view uniforms',
      size: PBR_MODEL_VIEW_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const viewUniformBindGroup = device.createBindGroup({
      label: 'gltf pbr view bg',
      layout: program.viewLayout.layout,
      entries: [
        {
          binding: 0,
          resource: { buffer: viewUniformBuffer, offset: 0, size: PBR_MODEL_VIEW_UNIFORM_BYTES },
        },
      ],
    });

    const drawUniformBuffer = device.createBuffer({
      label: 'gltf pbr draw uniforms',
      size: INITIAL_DRAW_CAPACITY * DRAW_UNIFORM_STRIDE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const drawUniformBindGroup = device.createBindGroup({
      label: 'gltf pbr draw bg',
      layout: program.drawLayout.layout,
      entries: [
        {
          binding: 0,
          resource: { buffer: drawUniformBuffer, offset: 0, size: PBR_MODEL_DRAW_UNIFORM_BYTES },
        },
      ],
    });

    await program.ensurePipelinesForFormat('standard', backend.format, false);

    return new GltfPbrModelRuntime(
      backend,
      resources,
      program,
      mipmapGenerator,
      ntcBank,
      sampler,
      fallbackAlbedo,
      fallbackArm,
      fallbackNormal,
      fallbackAlbedo.createView(),
      fallbackArm.createView(),
      fallbackNormal.createView(),
      viewUniformBuffer,
      viewUniformBindGroup,
      drawUniformBuffer,
      drawUniformBindGroup
    );
  }

  async attachJpegBlockProvider(provider: JpegBlockMaterialProvider): Promise<void> {
    this._jpegProvider = provider;
    await this.program.registerVariant(
      'jpegBlock',
      provider.bindGroupLayout,
      'pbrModel.fragment.jpegBlock',
      provider.fragmentCode,
      provider.entryNormal,
      provider.entryTemporal
    );
    const compileJobs: Promise<void>[] = [];
    if (this._preparedTargets.size === 0) {
      compileJobs.push(this.program.ensurePipelinesForFormat('jpegBlock', this._backend.format, false));
    } else {
      for (const targetKey of this._preparedTargets) {
        const sep = targetKey.lastIndexOf('|');
        const fmt = targetKey.slice(0, sep) as GPUTextureFormat;
        const temp = targetKey.slice(sep + 1) === '1';
        compileJobs.push(this.program.ensurePipelinesForFormat('jpegBlock', fmt, temp));
      }
    }
    await Promise.all(compileJobs);
  }

  get hasActiveDraws(): boolean {
    for (const m of this._models.values()) {
      if (m.visible && !m.destroyed && m.draws.length > 0) {
        return true;
      }
    }
    return false;
  }

  get hasOpaqueDraws(): boolean {
    for (const m of this._models.values()) {
      if (m.visible && !m.destroyed) {
        for (const d of m.draws) {
          if (!d.material.translucent) {
            return true;
          }
        }
      }
    }
    return false;
  }

  get hasTranslucentDraws(): boolean {
    for (const m of this._models.values()) {
      if (m.visible && !m.destroyed) {
        for (const d of m.draws) {
          if (d.material.translucent) {
            return true;
          }
        }
      }
    }
    return false;
  }

  get hasDynamicMotion(): boolean {
    return this._hasDynamicMotion;
  }

  get opaqueRevision(): number {
    return this._opaqueRevision;
  }

  async prepareColorFormat(colorFormat: GPUTextureFormat, temporal: boolean): Promise<void> {
    if (this._destroyed) {
      return;
    }
    this._preparedTargets.add(`${colorFormat}|${temporal ? 1 : 0}`);
    const variants: PbrModelShaderVariant[] = ['standard'];
    if (this.program.hasVariant('ntcSample')) {
      variants.push('ntcSample');
    }
    if (this.program.hasVariant('jpegBlock')) {
      variants.push('jpegBlock');
    }
    if (this.program.hasVariant('svt')) {
      variants.push('svt');
    }
    const jobs: Promise<void>[] = variants.map((v) =>
      this.program.ensurePipelinesForFormat(v, colorFormat, temporal)
    );
    if (this._oitCollectLayout !== undefined && this.hasTranslucentDraws) {
      this._preparedOitFormats.add(colorFormat);
      for (const v of variants) {
        jobs.push(this.program.ensureOitPipelinesForFormat(v, colorFormat, this._oitCollectLayout));
      }
    }
    await Promise.all(jobs);
  }

  async prepareGlass(
    colorFormat: GPUTextureFormat,
    oitCollectLayout: BindGroupLayoutRecord
  ): Promise<void> {
    if (this._destroyed) {
      return;
    }
    this._oitCollectLayout = oitCollectLayout;
    this._preparedOitFormats.add(colorFormat);
    const variants: PbrModelShaderVariant[] = ['standard'];
    if (this.program.hasVariant('ntcSample')) {
      variants.push('ntcSample');
    }
    if (this.program.hasVariant('jpegBlock')) {
      variants.push('jpegBlock');
    }
    if (this.program.hasVariant('svt')) {
      variants.push('svt');
    }
    await Promise.all(
      variants.map((v) => this.program.ensureOitPipelinesForFormat(v, colorFormat, oitCollectLayout))
    );
  }

  configureSvt(options: SvtControlOptions): void {
    if (this._destroyed) {
      return;
    }
    this._pendingSvtControl = {
      ...this._pendingSvtControl,
      ...(options.heatmapOverlay === undefined ? {} : { heatmapOverlay: options.heatmapOverlay }),
      ...(options.paused === undefined ? {} : { paused: options.paused }),
    };
    this._svtBank?.configure(options);
  }

  async mountModel(params: {
    readonly modelId: number;
    readonly baseUrl: string;
    readonly prepared: PreparedGltfPbrModel;
    readonly descriptor: GltfPbrModelDescriptor;
    readonly modelMatrix: readonly number[];
    readonly scale: number;
    readonly show: boolean;
    readonly cacheBinding: CacheBinding | undefined;
    readonly signal: AbortSignal;
  }): Promise<MountedGltfPbrModel> {
    const { modelId, baseUrl, prepared, descriptor, cacheBinding, signal } = params;
    signal.throwIfAborted();
    if (this._destroyed) {
      throw new Error('GltfPbrModelRuntime was destroyed.');
    }

    const mountAbort = new AbortController();
    const onParentAbort = (): void => {
      mountAbort.abort(signal.reason);
    };
    signal.addEventListener('abort', onParentAbort, { once: true });
    const mountSignal = mountAbort.signal;

    const fetchBytes = async (url: string): Promise<ArrayBuffer> => {
      const { buffer } = await fetchCachedBytes({
        resources: this._resources,
        cacheBinding,
        url,
        signal: mountSignal,
        priority: 15,
      });
      return buffer;
    };

    const device = this._backend.device;
    const geometries: GpuGeometryBuffers[] = [];
    const materials: GpuMaterialResource[] = [];
    const loadedByIndex: (GpuMaterialResource | undefined)[] = new Array(prepared.materials.length).fill(
      undefined
    );
    const pendingSvtReleases: (() => void)[] = [];

    try {
      for (let i = 0; i < prepared.geometries.length; i++) {
        const g: GltfPbrGeometryData = prepared.geometries[i]!;
        geometries.push({
          positions: createVertexOrIndexBuffer(
            device,
            `gltfPbr pos ${modelId}:${i}`,
            g.positions,
            GPUBufferUsage.VERTEX
          ),
          uvs: createVertexOrIndexBuffer(device, `gltfPbr uv ${modelId}:${i}`, g.uvs, GPUBufferUsage.VERTEX),
          normalsAndTangents: createVertexOrIndexBuffer(
            device,
            `gltfPbr nt ${modelId}:${i}`,
            g.normalsAndTangents,
            GPUBufferUsage.VERTEX
          ),
          indices: createVertexOrIndexBuffer(
            device,
            `gltfPbr idx ${modelId}:${i}`,
            g.indices,
            GPUBufferUsage.INDEX
          ),
          indexFormat: g.indices instanceof Uint32Array ? 'uint32' : 'uint16',
          indexCount: g.indexCount,
          localMin: g.minimum,
          localMax: g.maximum,
        });
      }

      const materialCount = prepared.materials.length;
      const svtEnabled = descriptor.svt?.enabled === true;
      const resolvedPlans = prepared.materials.map((matSpec) => {
        const ov = matchOverride(matSpec.name, descriptor.materialOverrides);
        const requestedMode: GltfPbrTextureCodecMode = ov?.codec ?? descriptor.textureMode ?? 'auto';
        const ntcUrlRaw = ov?.ntcUrl ?? matSpec.ntc?.uri;
        const jpegMipUrlsRaw = ov?.jpegMipUrls ?? matSpec.jpegBlock?.mipUris;
        const svtTileUrlRaw = ov?.svtTileUrlTemplate;
        let effectiveMode: GltfPbrTextureCodecMode = requestedMode;
        if (effectiveMode === 'auto') {
          if (svtEnabled && svtTileUrlRaw !== undefined) {
            effectiveMode = 'svt';
          } else if (jpegMipUrlsRaw !== undefined && jpegMipUrlsRaw.length > 0) {
            effectiveMode = 'jpeg-block';
          } else if (ntcUrlRaw !== undefined) {
            effectiveMode = matSpec.ntc?.mode === 'sample' ? 'ntc-sample' : 'ntc-decode';
          } else if (
            matSpec.albedo?.isBasisKtx2 ||
            matSpec.arm?.isBasisKtx2 ||
            matSpec.normal?.isBasisKtx2 ||
            isBinaryTextureUrl(ov?.albedoUrl)
          ) {
            effectiveMode = 'ktx2';
          } else {
            effectiveMode = 'image';
          }
        } else if (
          svtEnabled &&
          svtTileUrlRaw !== undefined &&
          effectiveMode !== 'jpeg-block' &&
          effectiveMode !== 'ntc-sample'
        ) {
          effectiveMode = 'svt';
        }
        return { matSpec, ov, effectiveMode, jpegMipUrlsRaw, svtTileUrlRaw };
      });

      const jpegIndices: number[] = [];
      const svtIndices: number[] = [];
      for (let i = 0; i < materialCount; i++) {
        const m = resolvedPlans[i]!.effectiveMode;
        if (m === 'jpeg-block') {
          jpegIndices.push(i);
        } else if (m === 'svt') {
          svtIndices.push(i);
        }
      }

      // --- Unified SVT Batch Path (DDS, DDS+Zstd, KTX2 Raw, KTX2 BasisU, WebP/Image) ---
      const svtBatchPromise: Promise<void> =
        svtIndices.length === 0
          ? Promise.resolve()
          : (async () => {
              const tSvt0 = performance.now();
              const firstPlan = resolvedPlans[svtIndices[0]!]!;
              const tileCodec: SvtTileCodec =
                firstPlan.ov?.svtTileCodec ?? descriptor.svt?.tileCodec ?? 'dds-zstd';
              const targetPoolFormat = selectSvtPoolFormatForDevice(
                tileCodec,
                this._backend.supportedTextureCompressions
              );
              const targetTailDim = descriptor.svt?.tailDimension ?? SVT_TAIL_DIM;
              const svtBank = await this._ensureSvtBank(targetPoolFormat, targetTailDim);
              mountSignal.throwIfAborted();

              if (svtBank.hasActiveMaterials) {
                if (svtBank.poolFormat !== targetPoolFormat) {
                  throw new Error(
                    `Cannot mount SVT model with pool format "${targetPoolFormat}" while active SVT models use "${svtBank.poolFormat}".`
                  );
                }
                if (svtBank.tailDimension !== targetTailDim) {
                  throw new Error(
                    `Cannot mount SVT model with tailDimension ${targetTailDim} while active SVT models use ${svtBank.tailDimension}.`
                  );
                }
              } else {
                if (svtBank.poolFormat !== targetPoolFormat) {
                  svtBank.setPoolFormat(targetPoolFormat);
                }
                if (svtBank.tailDimension !== targetTailDim) {
                  svtBank.setTailDimension(targetTailDim);
                }
              }
              if (descriptor.svt?.heatmapOverlay !== undefined || descriptor.svt?.paused !== undefined) {
                svtBank.configure({
                  ...(descriptor.svt.heatmapOverlay === undefined
                    ? {}
                    : { heatmapOverlay: descriptor.svt.heatmapOverlay }),
                  ...(descriptor.svt.paused === undefined ? {} : { paused: descriptor.svt.paused }),
                });
              }

              // Deduplicate identical SVT material sources (e.g., windows + windows_glass share 1 slot & tail layer).
              const uniqueSvtRegistrations = new Map<
                string,
                {
                  readonly slot: number;
                  readonly albedoUrl: string;
                  readonly armUrl: string;
                  readonly normalUrl: string;
                  readonly isNew: boolean;
                }
              >();
              const matSlotEntries: {
                readonly idx: number;
                readonly mat: GltfPbrMaterialSpec;
                readonly slot: number;
                readonly svtRelease: () => void;
                readonly tileCodec: SvtTileCodec;
                readonly virtualDimension: 4096 | 8192;
              }[] = [];

              for (const idx of svtIndices) {
                const plan = resolvedPlans[idx]!;
                const ov = plan.ov;
                const mat = plan.matSpec;
                const matTileCodec: SvtTileCodec = ov?.svtTileCodec ?? descriptor.svt?.tileCodec ?? tileCodec;
                const matPoolFormat = selectSvtPoolFormatForDevice(
                  matTileCodec,
                  this._backend.supportedTextureCompressions
                );
                if (matPoolFormat !== svtBank.poolFormat) {
                  throw new Error(
                    `SVT material "${mat.name}" (${matTileCodec} -> ${matPoolFormat}) is incompatible with active pool format "${svtBank.poolFormat}".`
                  );
                }
                const albedoUrlRaw = ov?.albedoUrl ?? mat.albedo?.uri;
                const armUrlRaw = ov?.armUrl ?? mat.arm?.uri;
                const normalUrlRaw = ov?.normalUrl ?? mat.normal?.uri;
                if (albedoUrlRaw === undefined || armUrlRaw === undefined || normalUrlRaw === undefined) {
                  throw new Error(`SVT material "${mat.name}" requires albedo/arm/normal 512px tail URLs.`);
                }
                const albedoUrl = resolveRelativeUrl(albedoUrlRaw, baseUrl);
                const armUrl = resolveRelativeUrl(armUrlRaw, baseUrl);
                const normalUrl = resolveRelativeUrl(normalUrlRaw, baseUrl);
                const tileUrlTemplate =
                  plan.svtTileUrlRaw === undefined
                    ? undefined
                    : resolveRelativeUrl(plan.svtTileUrlRaw, baseUrl);
                const matVirtualDim: 4096 | 8192 =
                  ov?.svtVirtualDimension ?? descriptor.svt?.virtualDimension ?? 4096;
                const svtKey = `${matTileCodec}|${matVirtualDim}|${albedoUrl}|${tileUrlTemplate ?? ''}`;

                let reg = uniqueSvtRegistrations.get(svtKey);
                if (reg === undefined) {
                  let slot = this._svtKeyToSlot.get(svtKey);
                  let isNew = false;
                  if (slot === undefined) {
                    slot = this._allocateSvtSlot();
                    try {
                      svtBank.registerMaterial({
                        slot,
                        name: mat.name,
                        tileCodec: matTileCodec,
                        virtualDimension: matVirtualDim,
                        baseColorFactor: mat.baseColorFactor,
                        roughnessFactor: mat.roughnessFactor,
                        metallicFactor: mat.metallicFactor,
                        doubleSided: mat.doubleSided,
                        tileUrlTemplate,
                        cacheBinding,
                      });
                    } catch (err) {
                      this._usedSvtSlots[slot] = 0;
                      throw err;
                    }
                    this._svtKeyToSlot.set(svtKey, slot);
                    isNew = true;
                  }
                  reg = { slot, albedoUrl, armUrl, normalUrl, isNew };
                  uniqueSvtRegistrations.set(svtKey, reg);
                }
                const slot = reg.slot;
                this._svtSlotRefCounts[slot] = (this._svtSlotRefCounts[slot] ?? 0) + 1;
                let released = false;
                const svtRelease = (): void => {
                  if (released) {
                    return;
                  }
                  released = true;
                  const nextRef = (this._svtSlotRefCounts[slot] ?? 1) - 1;
                  this._svtSlotRefCounts[slot] = Math.max(0, nextRef);
                  if (nextRef <= 0) {
                    this._svtKeyToSlot.delete(svtKey);
                    this._usedSvtSlots[slot] = 0;
                    this._svtBank?.unregisterMaterial(slot);
                  }
                };
                pendingSvtReleases.push(svtRelease);
                matSlotEntries.push({
                  idx,
                  mat,
                  slot,
                  svtRelease,
                  tileCodec: matTileCodec,
                  virtualDimension: matVirtualDim,
                });
              }

              // Load all unique guaranteed resident tails in parallel (zero white model!).
              await Promise.all(
                Array.from(uniqueSvtRegistrations.values())
                  .filter((r) => r.isNew)
                  .map((r) =>
                    svtBank.loadMaterialTail({
                      slot: r.slot,
                      albedoUrl: r.albedoUrl,
                      armUrl: r.armUrl,
                      normalUrl: r.normalUrl,
                      signal: mountSignal,
                    })
                  )
              );
              mountSignal.throwIfAborted();

              const svtMs = Math.round((performance.now() - tSvt0) * 10) / 10;
              const poolFmtLabel =
                svtBank.poolFormat === 'bc7-bc5'
                  ? { a: 'svt-bc7-srgb', m: 'svt-bc7', n: 'svt-bc5' }
                  : svtBank.poolFormat === 'astc'
                    ? { a: 'svt-astc-srgb', m: 'svt-astc', n: 'svt-astc' }
                    : svtBank.poolFormat === 'etc2'
                      ? { a: 'svt-etc2-srgb', m: 'svt-etc2', n: 'svt-eac-rg11' }
                      : { a: 'svt-rgba8-srgb', m: 'svt-rgba8', n: 'svt-rgba8' };

              for (const item of matSlotEntries) {
                const { idx, mat, slot, svtRelease } = item;
                loadedByIndex[idx] = {
                  name: mat.name,
                  variant: 'svt',
                  bindGroup: svtBank.forwardBindGroup,
                  ownedTextures: [],
                  flags: (mat.doubleSided ? PBR_MODEL_FLAG_DOUBLE_SIDED : 0) | pbrAlphaFlags(mat),
                  translucent: mat.translucent,
                  alphaCutoff: mat.alphaCutoff,
                  transmissionFactor: mat.transmissionFactor,
                  baseColorFactor: mat.baseColorFactor,
                  roughnessFactor: mat.roughnessFactor,
                  metallicFactor: mat.metallicFactor,
                  normalScale: mat.normalScale,
                  ntcSlot: 0,
                  svtSlot: slot,
                  svtRelease,
                  jpegHandle: undefined,
                  diagnostic: {
                    name: mat.name,
                    codec: 'svt',
                    albedoFormat: poolFmtLabel.a,
                    armFormat: poolFmtLabel.m,
                    normalFormat: poolFmtLabel.n,
                    width: item.virtualDimension,
                    height: item.virtualDimension,
                    mipCount: item.virtualDimension >= 8192 ? 12 : 11,
                    gpuBytes: 0,
                    decodeMs: svtMs,
                  },
                };
              }
            })();

      // Overlap lazy JpegBlockCache shader/pipeline compilation with off-thread Resource Worker JPEG indexing,
      // deduplicating shared mip chains and committing ALL JPEG materials in a single GPU arena rebuild!
      // Plan A: when `descriptor.svt?.enabled` is true, load ONLY the coarse tail mips (<=128px) on first paint
      // and progressively stream finer JPEG mips (256 -> 512 -> 1024/4K) off-thread in Resource Worker.
      const jpegBatchPromise: Promise<void> =
        jpegIndices.length === 0
          ? Promise.resolve()
          : (async () => {
              const tJpeg0 = performance.now();
              const providerPromise = this._ensureJpegProvider();
              const progressiveJpeg = svtEnabled;
              const uniqueUrlsByKey = new Map<
                string,
                { readonly initialUrls: readonly string[]; readonly pendingUrls: readonly string[] }
              >();
              const matKeys = jpegIndices.map((idx) => {
                const plan = resolvedPlans[idx]!;
                if (plan.jpegMipUrlsRaw === undefined || plan.jpegMipUrlsRaw.length === 0) {
                  throw new Error(
                    `Material "${plan.matSpec.name}" requested jpeg-block mode without jpegMipUrls.`
                  );
                }
                const resolvedUrls = plan.jpegMipUrlsRaw.map((u) => resolveRelativeUrl(u, baseUrl));
                const cacheKey = `${progressiveJpeg ? 'prog:' : 'full:'}${resolvedUrls.join('|')}`;
                if (!uniqueUrlsByKey.has(cacheKey)) {
                  if (progressiveJpeg && resolvedUrls.length >= 3) {
                    // Last 2 mips = coarse 128px + 64px tail (~45 KiB total -> <40ms first paint!)
                    const initialUrls = resolvedUrls.slice(-2);
                    // Remaining finer mips ordered coarse -> fine (256 -> 512 -> 1024 -> ...)
                    const pendingUrls = resolvedUrls.slice(0, -2).reverse();
                    uniqueUrlsByKey.set(cacheKey, { initialUrls, pendingUrls });
                  } else {
                    uniqueUrlsByKey.set(cacheKey, { initialUrls: resolvedUrls, pendingUrls: [] });
                  }
                }
                return { idx, mat: plan.matSpec, cacheKey };
              });

              const indexedByKey = new Map<string, readonly IndexedJpegMip[]>();
              const indexJobs = Array.from(uniqueUrlsByKey.entries()).map(async ([cacheKey, entry]) => {
                if (this._jpegProvider?.hasCachedKey(cacheKey)) {
                  return;
                }
                const urls = entry.initialUrls;
                if (cacheBinding !== undefined) {
                  const bytesList = await Promise.all(urls.map((u) => fetchBytes(u)));
                  mountSignal.throwIfAborted();
                  const op = this._resources.indexJpeg({ bytesList }, mountSignal, 15);
                  const res = await op.promise;
                  indexedByKey.set(cacheKey, res.mips);
                } else {
                  const op = this._resources.indexJpeg({ urls }, mountSignal, 15);
                  const res = await op.promise;
                  indexedByKey.set(cacheKey, res.mips);
                }
              });

              const [provider] = await Promise.all([providerPromise, Promise.all(indexJobs)]);
              mountSignal.throwIfAborted();

              const batchItems: JpegBlockIndexedBatchItem[] = matKeys.map(({ mat, cacheKey }) => {
                const mips = indexedByKey.get(cacheKey);
                return {
                  name: mat.name,
                  cacheKey,
                  ...(mips === undefined ? {} : { mips }),
                };
              });
              const handles = provider.registerIndexedBatch(batchItems);
              const batchMs = Math.round((performance.now() - tJpeg0) * 10) / 10;

              for (let k = 0; k < matKeys.length; k++) {
                const { idx, mat, cacheKey } = matKeys[k]!;
                const handle = handles[k]!;
                const flags =
                  PBR_MODEL_FLAG_HAS_ALBEDO |
                  (mat.doubleSided ? PBR_MODEL_FLAG_DOUBLE_SIDED : 0) |
                  pbrAlphaFlags(mat);
                const matRes: GpuMaterialResource = {
                  name: mat.name,
                  variant: 'jpegBlock',
                  bindGroup: handle.bindGroup,
                  ownedTextures: [],
                  flags,
                  translucent: mat.translucent,
                  alphaCutoff: mat.alphaCutoff,
                  transmissionFactor: mat.transmissionFactor,
                  baseColorFactor: mat.baseColorFactor,
                  roughnessFactor: mat.roughnessFactor,
                  metallicFactor: mat.metallicFactor,
                  normalScale: mat.normalScale,
                  ntcSlot: 0,
                  svtSlot: 0,
                  jpegHandle: handle,
                  jpegProgressiveKey: cacheKey,
                  diagnostic: {
                    name: mat.name,
                    codec: 'jpeg-block',
                    albedoFormat: progressiveJpeg ? 'jpeg-mcu-stream' : 'jpeg-mcu-cache',
                    armFormat: undefined,
                    normalFormat: undefined,
                    width: handle.width,
                    height: handle.height,
                    mipCount: handle.mipCount,
                    gpuBytes: handle.gpuBytes,
                    decodeMs: batchMs,
                  },
                };
                loadedByIndex[idx] = matRes;

                const pending = uniqueUrlsByKey.get(cacheKey)?.pendingUrls;
                if (pending !== undefined && pending.length > 0) {
                  let task = this._jpegProgressiveTasks.get(cacheKey);
                  if (task === undefined) {
                    task = {
                      cacheKey,
                      remainingUrls: [...pending],
                      cacheBinding,
                      controller: new AbortController(),
                      materials: [matRes],
                      inFlight: false,
                    };
                    this._jpegProgressiveTasks.set(cacheKey, task);
                  } else {
                    task.materials.push(matRes);
                  }
                }
              }
            })();

      const nonBatchJobs = resolvedPlans.map(async (plan, idx) => {
        if (plan.effectiveMode === 'jpeg-block' || plan.effectiveMode === 'svt') {
          return;
        }
        mountSignal.throwIfAborted();
        loadedByIndex[idx] = await this._loadMaterial(
          plan.matSpec,
          prepared,
          baseUrl,
          descriptor,
          plan.ov,
          fetchBytes,
          mountSignal
        );
      });

      const allMaterialJobs = [svtBatchPromise, jpegBatchPromise, ...nonBatchJobs];
      let firstError: unknown;
      let hasJobError = false;
      await Promise.all(
        allMaterialJobs.map((job) =>
          job.catch((err) => {
            if (!hasJobError) {
              hasJobError = true;
              firstError = err;
              mountAbort.abort(err);
            }
          })
        )
      );
      if (hasJobError) {
        throw firstError;
      }
      for (const loaded of loadedByIndex) {
        if (loaded !== undefined) {
          materials.push(loaded);
        }
      }

      mountSignal.throwIfAborted();
      if (this._preparedTargets.size === 0) {
        const neededVariants = new Set<PbrModelShaderVariant>(materials.map((m) => m.variant));
        await Promise.all(
          Array.from(neededVariants, (v) =>
            this.program.ensurePipelinesForFormat(v, this._backend.format, false)
          )
        );
      }

      let triangleCount = 0;
      const draws: MountedDrawItem[] = prepared.draws.map((d) => {
        const geom = geometries[d.geometryIndex]!;
        const mat = materials[d.materialIndex] ?? materials[0]!;
        triangleCount += Math.floor(geom.indexCount / 3);
        const localMatrix = Matrix4.fromArray(Array.from(d.worldMatrix));
        return {
          geometry: geom,
          material: mat,
          localMatrix,
          doubleSided: d.doubleSided,
          jpegRef:
            mat.variant === 'jpegBlock' && mat.jpegHandle !== undefined
              ? {
                  dynamicOffset: 0,
                  positions: geom.positions,
                  uvs: geom.uvs,
                  normalsAndTangents: geom.normalsAndTangents,
                  indices: geom.indices,
                  indexFormat: geom.indexFormat,
                  indexCount: geom.indexCount,
                  doubleSided: d.doubleSided,
                  mirrored: false,
                  textureId: mat.jpegHandle.textureId,
                }
              : undefined,
          worldMatrix: Matrix4.clone(localMatrix),
          prevWorldMatrix: Matrix4.clone(localMatrix),
          linearWorld: Matrix4.clone(Matrix4.IDENTITY),
          prevLinearWorld: Matrix4.clone(Matrix4.IDENTITY),
          mirrored: false,
          anchorHigh: [0, 0, 0],
          anchorLow: [0, 0, 0],
          prevAnchorHigh: [0, 0, 0],
          prevAnchorLow: [0, 0, 0],
          enuUp: [0, 0, 1],
          mvp: new Float32Array(16),
          prevMvp: new Float32Array(16),
          hasPrev: false,
          movedSinceCommit: true,
          prevMvpValid: false,
          dynamicOffset: 0,
          frameSlot: 0,
        };
      });

      const localMin = new Cartesian3(prepared.minimum[0], prepared.minimum[1], prepared.minimum[2]);
      const localMax = new Cartesian3(prepared.maximum[0], prepared.maximum[1], prepared.maximum[2]);
      const localCenter = Cartesian3.midpoint(localMin, localMax, new Cartesian3());
      const localRadius = Math.max(0.01, Cartesian3.distance(localCenter, localMax));
      const localBounds = new BoundingSphere(localCenter, localRadius);

      const record: ActiveModelRecord = {
        modelId,
        geometries,
        materials,
        draws,
        localBounds,
        triangleCount,
        visible: params.show,
        destroyed: false,
      };
      this._models.set(modelId, record);

      const bounds = this._applyPlacement(record, params.modelMatrix, params.scale);
      if (record.visible && record.draws.some((d) => !d.material.translucent)) {
        this._opaqueRevision++;
      }
      const diagnostics = materials.map((m) => m.diagnostic);

      return {
        modelId,
        bounds,
        triangleCount,
        diagnostics,
        setVisible: (v: boolean) => {
          if (record.visible !== v) {
            record.visible = v;
            if (record.draws.some((d) => !d.material.translucent)) {
              this._opaqueRevision++;
            }
            if (!v) {
              for (const draw of record.draws) {
                draw.hasPrev = false;
                draw.movedSinceCommit = true;
                draw.prevMvpValid = false;
                if (draw.jpegRef !== undefined) {
                  draw.jpegRef.mirrored = draw.mirrored;
                }
              }
            }
          }
        },
        setPlacement: (matrix: readonly number[], scale: number) => {
          if (!record.destroyed) {
            this._applyPlacement(record, matrix, scale);
          }
        },
        destroy: () => {
          this._unmountRecord(record);
        },
      };
    } catch (error) {
      mountAbort.abort(error);
      for (const g of geometries) {
        g.positions.destroy();
        g.uvs.destroy();
        g.normalsAndTangents.destroy();
        g.indices.destroy();
      }
      const toRelease = new Set<GpuMaterialResource>(materials);
      for (const loaded of loadedByIndex) {
        if (loaded !== undefined) {
          toRelease.add(loaded);
        }
      }
      for (const m of toRelease) {
        this._releaseMaterial(m);
      }
      for (const releaseSvt of pendingSvtReleases) {
        releaseSvt();
      }
      throw error;
    } finally {
      signal.removeEventListener('abort', onParentAbort);
    }
  }

  private async _loadMaterial(
    mat: GltfPbrMaterialSpec,
    prepared: PreparedGltfPbrModel,
    baseUrl: string,
    descriptor: GltfPbrModelDescriptor,
    ov: GltfPbrMaterialOverride | undefined,
    fetchBytes: (url: string) => Promise<ArrayBuffer>,
    signal: AbortSignal
  ): Promise<GpuMaterialResource> {
    const t0 = performance.now();
    const requestedMode: GltfPbrTextureCodecMode = ov?.codec ?? descriptor.textureMode ?? 'auto';
    const preferCompactBc1 = ov?.preferCompactBc1 ?? descriptor.preferCompactBc1 ?? false;
    const ntcUrlRaw = ov?.ntcUrl ?? mat.ntc?.uri;
    const jpegMipUrlsRaw = ov?.jpegMipUrls ?? mat.jpegBlock?.mipUris;

    let effectiveMode: GltfPbrTextureCodecMode = requestedMode;
    if (effectiveMode === 'auto') {
      if (jpegMipUrlsRaw !== undefined && jpegMipUrlsRaw.length > 0) {
        effectiveMode = 'jpeg-block';
      } else if (ntcUrlRaw !== undefined) {
        effectiveMode = mat.ntc?.mode === 'sample' ? 'ntc-sample' : 'ntc-decode';
      } else if (
        mat.albedo?.isBasisKtx2 ||
        mat.arm?.isBasisKtx2 ||
        mat.normal?.isBasisKtx2 ||
        isBinaryTextureUrl(ov?.albedoUrl)
      ) {
        effectiveMode = 'ktx2';
      } else {
        effectiveMode = 'image';
      }
    }

    // --- Path 1: jpeg_textures GPU Block-Cache ---
    if (effectiveMode === 'jpeg-block') {
      if (jpegMipUrlsRaw === undefined || jpegMipUrlsRaw.length === 0) {
        throw new Error(`Material "${mat.name}" requested jpeg-block mode without jpegMipUrls.`);
      }
      const provider = await this._ensureJpegProvider();
      signal.throwIfAborted();
      const resolvedUrls = jpegMipUrlsRaw.map((u) => resolveRelativeUrl(u, baseUrl));
      const handle = await provider.loadMaterial({
        name: mat.name,
        mipUrls: resolvedUrls,
        fetchBytes,
        signal,
      });
      const flags =
        PBR_MODEL_FLAG_HAS_ALBEDO |
        (mat.doubleSided ? PBR_MODEL_FLAG_DOUBLE_SIDED : 0) |
        pbrAlphaFlags(mat);
      return {
        name: mat.name,
        variant: 'jpegBlock',
        bindGroup: handle.bindGroup,
        ownedTextures: [],
        flags,
        translucent: mat.translucent,
        alphaCutoff: mat.alphaCutoff,
        transmissionFactor: mat.transmissionFactor,
        baseColorFactor: mat.baseColorFactor,
        roughnessFactor: mat.roughnessFactor,
        metallicFactor: mat.metallicFactor,
        normalScale: mat.normalScale,
        ntcSlot: 0,
        svtSlot: 0,
        jpegHandle: handle,
        diagnostic: {
          name: mat.name,
          codec: 'jpeg-block',
          albedoFormat: 'jpeg-mcu-cache',
          armFormat: undefined,
          normalFormat: undefined,
          width: handle.width,
          height: handle.height,
          mipCount: handle.mipCount,
          gpuBytes: handle.gpuBytes,
          decodeMs: Math.round((performance.now() - t0) * 10) / 10,
        },
      };
    }

    // --- Path 2: NV NTC Real-Time Neural Sample ---
    if (effectiveMode === 'ntc-sample' && ntcUrlRaw !== undefined) {
      const ntcUrl = resolveRelativeUrl(ntcUrlRaw, baseUrl);
      const rawBuf = await fetchBytes(ntcUrl);
      signal.throwIfAborted();
      const parsed = parseNtcBinary(rawBuf);
      const slot = this._allocateNtcSlot();
      this._ntcBank.registerSlot({
        slot,
        baseColorFactor: mat.baseColorFactor,
        roughnessFactor: mat.roughnessFactor,
        metallicFactor: mat.metallicFactor,
        doubleSided: mat.doubleSided,
        uvScaleOffset: [1, 1, 0, 0],
      });
      this._ntcBank.uploadParsedMaterial(slot, parsed);
      this._ntcBank.flushUniforms();
      const flags = (mat.doubleSided ? PBR_MODEL_FLAG_DOUBLE_SIDED : 0) | pbrAlphaFlags(mat);
      const matNtcBytes =
        parsed.latentMips.reduce(
          (sum, lm) => sum + lm.layersRgba8.reduce((ls, layer) => ls + layer.byteLength, 0),
          0
        ) + parsed.interleavedWeightTexels.byteLength;
      return {
        name: mat.name,
        variant: 'ntcSample',
        bindGroup: this._ntcBank.bindGroup,
        ownedTextures: [],
        flags,
        translucent: mat.translucent,
        alphaCutoff: mat.alphaCutoff,
        transmissionFactor: mat.transmissionFactor,
        baseColorFactor: mat.baseColorFactor,
        roughnessFactor: mat.roughnessFactor,
        metallicFactor: mat.metallicFactor,
        normalScale: mat.normalScale,
        ntcSlot: slot,
        svtSlot: 0,
        jpegHandle: undefined,
        diagnostic: {
          name: mat.name,
          codec: 'ntc-sample',
          albedoFormat: 'ntc-int8-mlp',
          armFormat: 'ntc-int8-mlp',
          normalFormat: 'ntc-int8-mlp',
          width: parsed.width,
          height: parsed.height,
          mipCount: parsed.numColorMips,
          gpuBytes: matNtcBytes,
          decodeMs: Math.round((performance.now() - t0) * 10) / 10,
        },
      };
    }

    // --- Path 3: NV NTC Decode-to-Texture (standard 2D textures, 0 fragment overhead) ---
    if (effectiveMode === 'ntc-decode' && ntcUrlRaw !== undefined) {
      const ntcUrl = resolveRelativeUrl(ntcUrlRaw, baseUrl);
      const rawBuf = await fetchBytes(ntcUrl);
      signal.throwIfAborted();
      const parsed = parseNtcBinary(rawBuf);
      const decoder = await this._ensureNtcDecoder();
      signal.throwIfAborted();
      const ntcGpu = decoder.createMaterialGpu(mat.name, parsed);
      const ownedTextures: GPUTexture[] = [];
      try {
        const w = parsed.width;
        const h = parsed.height;
        const mipCount = Math.max(
          1,
          Math.min(parsed.numColorMips, Math.floor(Math.log2(Math.max(w, h))) + 1)
        );
        const device = this._backend.device;
        const makeTex = (label: string, format: GPUTextureFormat): GPUTexture => {
          const t = this._backend.createTextureResource({
            label,
            size: { width: w, height: h, depthOrArrayLayers: 1 },
            mipLevelCount: mipCount,
            format,
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
          });
          ownedTextures.push(t);
          return t;
        };
        const albedoTex = makeTex(`gltf ntc albedo ${mat.name}`, 'rgba8unorm-srgb');
        const armTex = makeTex(`gltf ntc arm ${mat.name}`, 'rgba8unorm');
        const normalTex = makeTex(`gltf ntc normal ${mat.name}`, 'rgba8unorm');

        const batchCap = Math.max(1, decoder.maxTilesPerFrame);
        let enc: GPUCommandEncoder | undefined;
        let queuedInBatch = 0;
        const flushNtcBatch = (): void => {
          if (enc !== undefined && queuedInBatch > 0) {
            device.queue.submit([enc.finish()]);
          }
          enc = undefined;
          queuedInBatch = 0;
        };
        for (let m = 0; m < mipCount; m++) {
          const cm = parsed.colorMips[m]!;
          for (let ty = 0; ty < cm.height; ty += NTC_DECODE_TILE_SIZE) {
            for (let tx = 0; tx < cm.width; tx += NTC_DECODE_TILE_SIZE) {
              const tw = Math.min(NTC_DECODE_TILE_SIZE, cm.width - tx);
              const th = Math.min(NTC_DECODE_TILE_SIZE, cm.height - ty);
              if (enc === undefined) {
                enc = device.createCommandEncoder({ label: `gltf ntc decode ${mat.name} m${m}` });
                decoder.resetFrameCursor();
              }
              decoder.encodeDecodeTile(enc, ntcGpu, m, tx, ty, tw, th, {
                albedoArray: albedoTex,
                armArray: armTex,
                normalArray: normalTex,
                arrayLayer: 0,
                dstMipLevel: m,
                dstX: tx,
                dstY: ty,
              });
              queuedInBatch++;
              if (queuedInBatch >= batchCap) {
                flushNtcBatch();
              }
            }
          }
        }
        flushNtcBatch();
        decoder.destroyMaterialGpu(ntcGpu);

        let gpuBytes = 0;
        for (let m = 0; m < mipCount; m++) {
          gpuBytes += Math.max(1, w >>> m) * Math.max(1, h >>> m) * 4 * 3;
        }
        const bindGroup = this._createStandardMaterialBindGroup(
          mat.name,
          this._backend.createTextureView(albedoTex),
          this._backend.createTextureView(armTex),
          this._backend.createTextureView(normalTex)
        );
        const flags =
          PBR_MODEL_FLAG_HAS_ALBEDO |
          PBR_MODEL_FLAG_HAS_ARM |
          PBR_MODEL_FLAG_HAS_NORMAL |
          PBR_MODEL_FLAG_NORMAL_BC5 |
          (mat.doubleSided ? PBR_MODEL_FLAG_DOUBLE_SIDED : 0) |
          pbrAlphaFlags(mat);

        return {
          name: mat.name,
          variant: 'standard',
          bindGroup,
          ownedTextures,
          flags,
          translucent: mat.translucent,
          alphaCutoff: mat.alphaCutoff,
          transmissionFactor: mat.transmissionFactor,
          baseColorFactor: mat.baseColorFactor,
          roughnessFactor: mat.roughnessFactor,
          metallicFactor: mat.metallicFactor,
          normalScale: mat.normalScale,
          ntcSlot: 0,
          svtSlot: 0,
          jpegHandle: undefined,
          diagnostic: {
            name: mat.name,
            codec: 'ntc-decode',
            albedoFormat: 'rgba8unorm-srgb',
            armFormat: 'rgba8unorm',
            normalFormat: 'rgba8unorm',
            width: w,
            height: h,
            mipCount,
            gpuBytes,
            decodeMs: Math.round((performance.now() - t0) * 10) / 10,
          },
        };
      } catch (error) {
        decoder.destroyMaterialGpu(ntcGpu);
        for (const t of ownedTextures) {
          this._releaseOwnedTexture(t);
        }
        throw error;
      }
    }

    // --- Path 4: Standard 2D PBR channels (WebP/JPEG/PNG, DDS / DDS+Zstd, KTX2 Raw / BasisU) ---
    const ownedTextures: GPUTexture[] = [];
    try {
      const loadChannel = async (
        channel: 'albedo' | 'arm' | 'normal',
        ref: GltfPbrMaterialSpec['albedo'],
        overrideUrl: string | undefined
      ): Promise<
        | {
            readonly view: GPUTextureView;
            readonly format: string;
            readonly width: number;
            readonly height: number;
            readonly mipCount: number;
            readonly gpuBytes: number;
          }
        | undefined
      > => {
        let bytes: ArrayBuffer | undefined;
        let url: string | undefined;
        if (overrideUrl !== undefined) {
          url = resolveRelativeUrl(overrideUrl, baseUrl);
        } else if (ref !== undefined) {
          const img = prepared.images[ref.imageIndex];
          if (img?.embeddedBytes !== undefined) {
            bytes = img.embeddedBytes.buffer.slice(
              img.embeddedBytes.byteOffset,
              img.embeddedBytes.byteOffset + img.embeddedBytes.byteLength
            );
          } else if (img?.uri !== undefined) {
            url = resolveRelativeUrl(img.uri, baseUrl);
          }
        }
        if (bytes === undefined && url === undefined) {
          return undefined;
        }

        const isSrgb = channel === 'albedo';
        const usage = channel === 'albedo' ? 'color' : channel === 'normal' ? 'normal' : 'linear';
        const wantBinaryDecode =
          effectiveMode === 'dds' ||
          effectiveMode === 'ktx2' ||
          ref?.isBasisKtx2 === true ||
          isBinaryTextureUrl(url) ||
          (bytes !== undefined && isBinaryTextureBytes(new Uint8Array(bytes)));

        if (wantBinaryDecode) {
          const op = this._resources.decodeTexture(
            {
              ...(url !== undefined ? { url } : { bytes: bytes! }),
              caps: this._backend.supportedTextureCompressions,
              usage,
              srgbHint: isSrgb,
              preferCompactBc1: channel === 'albedo' && preferCompactBc1,
            },
            signal,
            15
          );
          const decoded = await op.promise;
          signal.throwIfAborted();
          const uploaded = uploadDecodedTexture2D(this._backend, decoded, {
            label: `gltf ${mat.name} ${channel} (${decoded.sourceKind}:${decoded.format})`,
          });
          ownedTextures.push(uploaded.texture);
          return {
            view: uploaded.view,
            format: uploaded.format,
            width: uploaded.width,
            height: uploaded.height,
            mipCount: uploaded.mipLevelCount,
            gpuBytes: uploaded.gpuBytes,
          };
        }

        const imgBuf = bytes ?? (await fetchBytes(url!));
        signal.throwIfAborted();
        const bitmap = await createImageBitmap(new Blob([imgBuf]));
        try {
          const uploaded = await uploadImageBitmap2D(this._backend, this._mipmapGenerator, bitmap, {
            label: `gltf ${mat.name} ${channel} (image)`,
            srgb: isSrgb,
            generateMipmaps: true,
            signal,
          });
          ownedTextures.push(uploaded.texture);
          return {
            view: uploaded.view,
            format: uploaded.format,
            width: uploaded.width,
            height: uploaded.height,
            mipCount: uploaded.mipLevelCount,
            gpuBytes: uploaded.gpuBytes,
          };
        } finally {
          bitmap.close();
        }
      };

      const [albedoRes, armRes, normalRes] = await Promise.all([
        loadChannel('albedo', mat.albedo, ov?.albedoUrl),
        loadChannel('arm', mat.arm, ov?.armUrl),
        loadChannel('normal', mat.normal, ov?.normalUrl),
      ]);

      let flags = (mat.doubleSided ? PBR_MODEL_FLAG_DOUBLE_SIDED : 0) | pbrAlphaFlags(mat);
      if (albedoRes !== undefined) {
        flags |= PBR_MODEL_FLAG_HAS_ALBEDO;
      }
      if (armRes !== undefined) {
        flags |= PBR_MODEL_FLAG_HAS_ARM;
        if (armRes.format.startsWith('bc4-') || armRes.format.startsWith('eac-r11')) {
          flags |= PBR_MODEL_FLAG_ARM_BC4;
        }
      }
      if (normalRes !== undefined) {
        flags |= PBR_MODEL_FLAG_HAS_NORMAL;
        if (normalRes.format.startsWith('bc5-') || normalRes.format.startsWith('eac-rg11')) {
          flags |= PBR_MODEL_FLAG_NORMAL_BC5;
        }
      }

      const bindGroup = this._createStandardMaterialBindGroup(
        mat.name,
        albedoRes?.view ?? this._fallbackAlbedoView,
        armRes?.view ?? this._fallbackArmView,
        normalRes?.view ?? this._fallbackNormalView
      );
      const maxW = Math.max(albedoRes?.width ?? 0, armRes?.width ?? 0, normalRes?.width ?? 0);
      const maxH = Math.max(albedoRes?.height ?? 0, armRes?.height ?? 0, normalRes?.height ?? 0);
      const maxMips = Math.max(albedoRes?.mipCount ?? 0, armRes?.mipCount ?? 0, normalRes?.mipCount ?? 0);
      const gpuBytes = (albedoRes?.gpuBytes ?? 0) + (armRes?.gpuBytes ?? 0) + (normalRes?.gpuBytes ?? 0);

      return {
        name: mat.name,
        variant: 'standard',
        bindGroup,
        ownedTextures,
        flags,
        translucent: mat.translucent,
        alphaCutoff: mat.alphaCutoff,
        transmissionFactor: mat.transmissionFactor,
        baseColorFactor: mat.baseColorFactor,
        roughnessFactor: mat.roughnessFactor,
        metallicFactor: mat.metallicFactor,
        normalScale: mat.normalScale,
        ntcSlot: 0,
        svtSlot: 0,
        jpegHandle: undefined,
        diagnostic: {
          name: mat.name,
          codec: effectiveMode,
          albedoFormat: albedoRes?.format,
          armFormat: armRes?.format,
          normalFormat: normalRes?.format,
          width: maxW,
          height: maxH,
          mipCount: maxMips,
          gpuBytes,
          decodeMs: Math.round((performance.now() - t0) * 10) / 10,
        },
      };
    } catch (error) {
      for (const t of ownedTextures) {
        this._releaseOwnedTexture(t);
      }
      throw error;
    }
  }

  private _createStandardMaterialBindGroup(
    label: string,
    albedoView: GPUTextureView,
    armView: GPUTextureView,
    normalView: GPUTextureView
  ): GPUBindGroup {
    return this._backend.device.createBindGroup({
      label: `gltf pbr mat bg ${label}`,
      layout: this.program.standardMaterialLayout.layout,
      entries: [
        { binding: 0, resource: this._sampler },
        { binding: 1, resource: albedoView },
        { binding: 2, resource: armView },
        { binding: 3, resource: normalView },
      ],
    });
  }

  private _applyPlacement(
    record: ActiveModelRecord,
    modelMatrixArray: readonly number[],
    scale: number
  ): BoundingSphere {
    const modelMat = Matrix4.fromArray([...modelMatrixArray]);
    const scaleMat = Matrix4.fromUniformScale(scale, new Matrix4());
    const rootWorld = Matrix4.multiply(
      Matrix4.multiply(modelMat, scaleMat, new Matrix4()),
      GLTF_TO_LOCAL,
      new Matrix4()
    );
    const tmpOrigin = new Cartesian3();
    const tmpUp = new Cartesian3();

    for (const draw of record.draws) {
      Matrix4.multiply(rootWorld, draw.localMatrix, draw.worldMatrix);
      Matrix4.clone(draw.worldMatrix, draw.linearWorld);
      Matrix4.setTranslation(draw.linearWorld, Cartesian3.ZERO, draw.linearWorld);
      const ox = draw.worldMatrix[12]!;
      const oy = draw.worldMatrix[13]!;
      const oz = draw.worldMatrix[14]!;
      encodePositionHighLow(ox, oy, oz, draw.anchorHigh, draw.anchorLow);
      const det =
        draw.linearWorld[0]! *
          (draw.linearWorld[5]! * draw.linearWorld[10]! - draw.linearWorld[6]! * draw.linearWorld[9]!) -
        draw.linearWorld[4]! *
          (draw.linearWorld[1]! * draw.linearWorld[10]! - draw.linearWorld[2]! * draw.linearWorld[9]!) +
        draw.linearWorld[8]! *
          (draw.linearWorld[1]! * draw.linearWorld[6]! - draw.linearWorld[2]! * draw.linearWorld[5]!);
      draw.mirrored = det < 0;
      const originLen = Math.hypot(ox, oy, oz);
      if (originLen > 1000) {
        Cartesian3.fromElements(ox, oy, oz, tmpOrigin);
        Ellipsoid.WGS84.geodeticSurfaceNormal(tmpOrigin, tmpUp);
        draw.enuUp = [tmpUp.x, tmpUp.y, tmpUp.z];
      } else {
        draw.enuUp = [0, 0, 1];
      }
      draw.movedSinceCommit = true;
      draw.prevMvpValid = false;
      if (draw.jpegRef !== undefined) {
        draw.jpegRef.mirrored = draw.mirrored;
      }
      if (!draw.hasPrev) {
        draw.prevAnchorHigh[0] = draw.anchorHigh[0];
        draw.prevAnchorHigh[1] = draw.anchorHigh[1];
        draw.prevAnchorHigh[2] = draw.anchorHigh[2];
        draw.prevAnchorLow[0] = draw.anchorLow[0];
        draw.prevAnchorLow[1] = draw.anchorLow[1];
        draw.prevAnchorLow[2] = draw.anchorLow[2];
        Matrix4.clone(draw.worldMatrix, draw.prevWorldMatrix);
        Matrix4.clone(draw.linearWorld, draw.prevLinearWorld);
      }
    }

    if (record.visible && record.draws.some((d) => !d.material.translucent)) {
      this._opaqueRevision++;
    }
    return BoundingSphere.transform(record.localBounds, rootWorld, new BoundingSphere());
  }

  prepareFrame(
    view: FrameView,
    hdrScale: number,
    temporal: TemporalGeometry | undefined,
    baseView: FrameView = view
  ): void {
    this._preparedFrameDraws.length = 0;
    this._hasDynamicMotion = false;
    this._frameOcclusionActive = false;
    this._framePostPending = false;
    this._frameGlassOcclusionActive = false;
    if (this._destroyed || !this.hasActiveDraws) {
      return;
    }
    this._frameSerial++;
    // FramePipeline calls models.prepareFrame() BEFORE WebGPUBackend.draw() -> temporal.beginFrame(),
    // so evaluate current-frame convention continuity & stationary directly against unjittered baseView.
    const conventionMismatch =
      temporal !== undefined &&
      temporal.history.depthConvention !== undefined &&
      temporal.history.depthConvention !== baseView.depthConvention;
    const validPrev = temporal !== undefined && temporal.history.valid && !conventionMismatch;
    const prevRelVp = validPrev
      ? temporal.history.previousRelativeViewProjection
      : view.relativeViewProjection;
    const prevCamHigh = validPrev ? temporal.history.previousCameraHigh : view.positionHigh;
    const prevCamLow = validPrev ? temporal.history.previousCameraLow : view.positionLow;
    const cameraStationary =
      validPrev &&
      Matrix4.equals(baseView.viewMatrix, temporal.history.previousView) &&
      Matrix4.equals(baseView.projection, temporal.history.previousProjection);

    const vf = this._viewFloats;
    for (let i = 0; i < 16; i++) {
      vf[i] = view.relativeViewProjection[i]!;
    }
    vf[16] = view.positionHigh[0]!;
    vf[17] = view.positionHigh[1]!;
    vf[18] = view.positionHigh[2]!;
    vf[19] = 0;
    vf[20] = view.positionLow[0]!;
    vf[21] = view.positionLow[1]!;
    vf[22] = view.positionLow[2]!;
    vf[23] = 0;
    for (let i = 0; i < 16; i++) {
      vf[24 + i] = prevRelVp[i]!;
    }
    vf[40] = prevCamHigh[0]!;
    vf[41] = prevCamHigh[1]!;
    vf[42] = prevCamHigh[2]!;
    vf[43] = 0;
    vf[44] = prevCamLow[0]!;
    vf[45] = prevCamLow[1]!;
    vf[46] = prevCamLow[2]!;
    vf[47] = 0;
    const jitter = temporal?.jitter?.uv ?? view.jitterUv;
    vf[48] = jitter !== undefined ? jitter[0]! : 0;
    vf[49] = jitter !== undefined ? jitter[1]! : 0;
    vf[50] = validPrev ? 1 : 0;
    vf[51] = cameraStationary ? 1 : 0;
    this._backend.device.queue.writeBuffer(this._viewUniformBuffer, 0, this._viewStaging);

    // Count active draws and grow uniform buffer if needed.
    let totalDraws = 0;
    for (const model of this._models.values()) {
      if (model.visible && !model.destroyed) {
        totalDraws += model.draws.length;
      }
    }
    if (totalDraws === 0) {
      return;
    }
    if (totalDraws > this._drawUniformCapacity) {
      this._growDrawUniformBuffer(Math.max(totalDraws, this._drawUniformCapacity * 2));
    }

    const relVpMat = view.relativeViewProjection;
    const prevRelVpUnchanged = this._hasLastPrevRelVp && Matrix4.equals(prevRelVp, this._lastPrevRelVp);
    Matrix4.clone(prevRelVp, this._lastPrevRelVp);
    this._hasLastPrevRelVp = true;
    const tmpMvp = this._tmpMvp;
    const tmpPrevMvp = this._tmpPrevMvp;
    const f32 = this._drawUniformF32;
    const u32 = this._drawUniformU32;
    this._frameJpegDraws.length = 0;

    let cursor = 0;
    for (const model of this._models.values()) {
      if (!model.visible || model.destroyed) {
        continue;
      }
      for (const draw of model.draws) {
        draw.dynamicOffset = cursor * DRAW_UNIFORM_STRIDE;
        const base = cursor * (DRAW_UNIFORM_STRIDE / 4);
        Matrix4.multiply(relVpMat, draw.linearWorld, tmpMvp);
        for (let k = 0; k < 16; k++) {
          draw.mvp[k] = tmpMvp[k]!;
        }
        const prevAnchorHigh = draw.hasPrev ? draw.prevAnchorHigh : draw.anchorHigh;
        const prevAnchorLow = draw.hasPrev ? draw.prevAnchorLow : draw.anchorLow;
        if (!(
          cameraStationary &&
          draw.hasPrev &&
          !draw.movedSinceCommit &&
          draw.prevMvpValid &&
          prevRelVpUnchanged
        )) {
          Matrix4.multiply(prevRelVp, draw.hasPrev ? draw.prevLinearWorld : draw.linearWorld, tmpPrevMvp);
          for (let k = 0; k < 16; k++) {
            draw.prevMvp[k] = tmpPrevMvp[k]!;
          }
          draw.prevMvpValid = true;
        }

        // anchorHigh (0..3, w = alphaCutoff), anchorLow (4..7, w = transmissionFactor), mvp (8..23)
        f32[base + 0] = draw.anchorHigh[0];
        f32[base + 1] = draw.anchorHigh[1];
        f32[base + 2] = draw.anchorHigh[2];
        f32[base + 3] = draw.material.alphaCutoff;
        f32[base + 4] = draw.anchorLow[0];
        f32[base + 5] = draw.anchorLow[1];
        f32[base + 6] = draw.anchorLow[2];
        f32[base + 7] = draw.material.transmissionFactor;
        f32.set(draw.mvp, base + 8);

        // prevAnchorHigh (24..27), prevAnchorLow (28..31), prevMvp (32..47)
        f32[base + 24] = prevAnchorHigh[0];
        f32[base + 25] = prevAnchorHigh[1];
        f32[base + 26] = prevAnchorHigh[2];
        f32[base + 27] = 0;
        f32[base + 28] = prevAnchorLow[0];
        f32[base + 29] = prevAnchorLow[1];
        f32[base + 30] = prevAnchorLow[2];
        f32[base + 31] = 0;
        f32.set(draw.prevMvp, base + 32);

        // normalMat0..2 (48..59) with enuUp packed into .w
        f32[base + 48] = draw.linearWorld[0]!;
        f32[base + 49] = draw.linearWorld[1]!;
        f32[base + 50] = draw.linearWorld[2]!;
        f32[base + 51] = draw.enuUp[0];
        f32[base + 52] = draw.linearWorld[4]!;
        f32[base + 53] = draw.linearWorld[5]!;
        f32[base + 54] = draw.linearWorld[6]!;
        f32[base + 55] = draw.enuUp[1];
        f32[base + 56] = draw.linearWorld[8]!;
        f32[base + 57] = draw.linearWorld[9]!;
        f32[base + 58] = draw.linearWorld[10]!;
        f32[base + 59] = draw.enuUp[2];

        // baseColorFactor (60..63), pbrFactors (64..67), materialMeta (68..71)
        const mat = draw.material;
        let drawFlags = mat.flags;
        if (draw.hasPrev) {
          drawFlags |= PBR_MODEL_FLAG_PREV_VALID;
          if (draw.movedSinceCommit) {
            this._hasDynamicMotion = true;
          }
        }
        if (cameraStationary && draw.hasPrev && !draw.movedSinceCommit) {
          drawFlags |= PBR_MODEL_FLAG_STATIONARY;
        }
        f32[base + 60] = mat.baseColorFactor[0];
        f32[base + 61] = mat.baseColorFactor[1];
        f32[base + 62] = mat.baseColorFactor[2];
        f32[base + 63] = mat.baseColorFactor[3];
        f32[base + 64] = mat.roughnessFactor;
        f32[base + 65] = mat.metallicFactor;
        f32[base + 66] = mat.normalScale;
        f32[base + 67] = hdrScale;
        u32[base + 68] = drawFlags >>> 0;
        u32[base + 69] = mat.variant === 'svt' ? mat.svtSlot : mat.ntcSlot;
        u32[base + 70] = mat.jpegHandle?.textureId ?? 0;
        u32[base + 71] = this._frameSerial >>> 0;
        draw.frameSlot = cursor;
        this._preparedFrameDraws.push(draw);

        if (draw.jpegRef !== undefined) {
          draw.jpegRef.dynamicOffset = draw.dynamicOffset;
          this._frameJpegDraws.push(draw.jpegRef);
        }
        cursor++;
      }
    }

    this._backend.device.queue.writeBuffer(
      this._drawUniformBuffer,
      0,
      this._drawUniformStaging,
      0,
      cursor * DRAW_UNIFORM_STRIDE
    );
    this._ntcBank.flushUniforms();
    this._svtBank?.prepareFrame();
    this._stepJpegProgressiveStreaming();
  }

  encode(encoder: GPUCommandEncoder): void {
    if (this._destroyed) {
      return;
    }
    if (this._frameJpegDraws.length > 0 && this._jpegProvider !== undefined) {
      this._jpegProvider.encodePrePass(
        encoder,
        this._frameJpegDraws,
        this._viewUniformBuffer,
        this._drawUniformBuffer
      );
    }
    if (this._svtBank?.hasActiveMaterials) {
      this._svtBank.encodeFeedbackReadback(encoder);
    }
  }

  /** Phase C1 (Opaque/MASK PBR Main): project exact per-primitive AABBs against History HZB into Main/Post indirect args. */
  encodeOcclusionMain(
    pass: GPUComputePassEncoder,
    stage: OcclusionPass,
    view: FrameView,
    depth: SceneDepthSnapshot,
    sharedHzb: SharedHzbHistoryContext
  ): boolean {
    if (this._destroyed || this._preparedFrameDraws.length === 0) {
      return false;
    }
    let anyOpaque = false;
    for (let i = 0; i < this._preparedFrameDraws.length; i++) {
      if (!this._preparedFrameDraws[i]!.material.translucent) {
        anyOpaque = true;
        break;
      }
    }
    if (!anyOpaque) {
      return false;
    }
    const batch = this._ensureOcclusionBatch(this._preparedFrameDraws.length);
    const words = new Uint32Array(batch.rows.buffer);
    const historyValid = sharedHzb.historyValid;
    for (let i = 0; i < this._occlusionCapacity; i++) {
      const at = i * 8;
      if (i >= this._preparedFrameDraws.length) {
        words[at + 5] = 0;
        continue;
      }
      const draw = this._preparedFrameDraws[i]!;
      if (draw.material.translucent) {
        words[at + 5] = 0;
        continue;
      }
      const canUseHistory = historyValid && draw.hasPrev;
      const p = canUseHistory
        ? stage.projectAabb(
            draw.geometry.localMin,
            draw.geometry.localMax,
            draw.prevWorldMatrix,
            view,
            depth.width,
            depth.height,
            sharedHzb.prevRelativeViewProjection,
            sharedHzb.prevCameraWC
          )
        : stage.projectAabb(
            draw.geometry.localMin,
            draw.geometry.localMax,
            draw.worldMatrix,
            view,
            depth.width,
            depth.height
          );
      for (let j = 0; j < 5; j++) {
        batch.rows[at + j] = p[j]!;
      }
      words[at + 5] = draw.geometry.indexCount >>> 0;
      words[at + 6] = canUseHistory ? 1 : 2;
      words[at + 7] = 0;
    }
    stage.maskPrimitivesMain(pass, sharedHzb.historyHzbView, batch, batch.rows);
    this._frameOcclusionActive = true;
    this._framePostPending = historyValid;
    return historyValid;
  }

  /** Phase C2 (Opaque/MASK PBR Post Recovery): re-test History-occluded primitives against Current HZB (H1). */
  encodeOcclusionPost(
    pass: GPUComputePassEncoder,
    stage: OcclusionPass,
    view: FrameView,
    depth: SceneDepthSnapshot,
    currentHzbView: GPUTextureView
  ): void {
    if (this._destroyed || !this._framePostPending || this._occlusionBatch === undefined) {
      return;
    }
    const batch = this._occlusionBatch;
    const words = new Uint32Array(batch.postRows.buffer);
    for (let i = 0; i < this._occlusionCapacity; i++) {
      const at = i * 8;
      if (i >= this._preparedFrameDraws.length) {
        words[at + 5] = 0;
        continue;
      }
      const draw = this._preparedFrameDraws[i]!;
      if (draw.material.translucent) {
        words[at + 5] = 0;
        continue;
      }
      const p = stage.projectAabb(
        draw.geometry.localMin,
        draw.geometry.localMax,
        draw.worldMatrix,
        view,
        depth.width,
        depth.height
      );
      for (let j = 0; j < 5; j++) {
        batch.postRows[at + j] = p[j]!;
      }
      words[at + 5] = draw.geometry.indexCount >>> 0;
      words[at + 6] = 0;
      words[at + 7] = 0;
    }
    stage.maskPrimitivesPost(pass, currentHzbView, batch, batch.postRows);
  }

  /** Phase C3 (Translucent PBR Glass): cull `BLEND` / `transmission` draws against Final HZB (H2). */
  encodeOcclusionGlass(
    pass: GPUComputePassEncoder,
    stage: OcclusionPass,
    view: FrameView,
    depth: SceneDepthSnapshot,
    finalHzbView: GPUTextureView
  ): void {
    if (this._destroyed || this._preparedFrameDraws.length === 0) {
      return;
    }
    let anyGlass = false;
    for (let i = 0; i < this._preparedFrameDraws.length; i++) {
      if (this._preparedFrameDraws[i]!.material.translucent) {
        anyGlass = true;
        break;
      }
    }
    if (!anyGlass) {
      return;
    }
    const batch = this._ensureOcclusionBatch(this._preparedFrameDraws.length);
    const rows = (batch.glassRows ??= new Float32Array(this._occlusionCapacity * 8));
    const words = new Uint32Array(rows.buffer);
    for (let i = 0; i < this._occlusionCapacity; i++) {
      const at = i * 8;
      if (i >= this._preparedFrameDraws.length) {
        words[at + 5] = 0;
        continue;
      }
      const draw = this._preparedFrameDraws[i]!;
      if (!draw.material.translucent) {
        words[at + 5] = 0;
        continue;
      }
      const p = stage.projectAabb(
        draw.geometry.localMin,
        draw.geometry.localMax,
        draw.worldMatrix,
        view,
        depth.width,
        depth.height
      );
      for (let j = 0; j < 5; j++) {
        rows[at + j] = p[j]!;
      }
      words[at + 5] = draw.geometry.indexCount >>> 0;
      words[at + 6] = 0;
      words[at + 7] = 0;
    }
    stage.maskPrimitivesGlass(pass, finalHzbView, batch, rows);
    this._frameGlassOcclusionActive = true;
  }

  encodeSurface(
    pass: GPURenderPassEncoder,
    colorFormat: GPUTextureFormat,
    temporal: TemporalGeometry | undefined,
    phase: 'all' | 'main' | 'post' = 'all'
  ): void {
    if (this._destroyed || !this.hasOpaqueDraws) {
      return;
    }
    if (phase === 'post' && !this._framePostPending) {
      return;
    }
    const useIndirect = this._frameOcclusionActive && this._occlusionBatch !== undefined;
    const argsBuf = this._occlusionBatch?.args;
    const slotBase = phase === 'post' ? this._occlusionCapacity : 0;
    const isTemporal = temporal !== undefined;
    pass.setBindGroup(1, this._viewUniformBindGroup);
    pass.setBindGroup(3, this.program.emptyBindGroup);

    let lastPipeline: GPURenderPipeline | undefined;
    let lastGroup2: GPUBindGroup | undefined;

    for (let i = 0; i < this._preparedFrameDraws.length; i++) {
      const draw = this._preparedFrameDraws[i]!;
      if (draw.material.translucent) {
        continue;
      }
      const pipeline = this.program.getPipeline(
        draw.material.variant,
        colorFormat,
        isTemporal,
        draw.doubleSided,
        draw.mirrored
      );
      if (pipeline === undefined) {
        const healKey = `${colorFormat}|${isTemporal ? 1 : 0}`;
        if (!this._preparedTargets.has(healKey)) {
          this._preparedTargets.add(healKey);
          void this.program.ensurePipelinesForFormat(draw.material.variant, colorFormat, isTemporal);
        }
        continue;
      }
      if (pipeline !== lastPipeline) {
        pass.setPipeline(pipeline);
        lastPipeline = pipeline;
      }
      const g2 =
        draw.material.variant === 'ntcSample'
          ? this._ntcBank.bindGroup
          : draw.material.variant === 'svt' && this._svtBank !== undefined
            ? this._svtBank.forwardBindGroup
            : draw.material.variant === 'jpegBlock' && this._jpegProvider instanceof JpegBlockCache
              ? this._jpegProvider.sampleBindGroup
              : draw.material.bindGroup;
      if (g2 !== lastGroup2) {
        pass.setBindGroup(2, g2);
        lastGroup2 = g2;
      }
      pass.setBindGroup(0, this._drawUniformBindGroup, [draw.dynamicOffset]);
      pass.setVertexBuffer(0, draw.geometry.positions);
      pass.setVertexBuffer(1, draw.geometry.uvs);
      pass.setVertexBuffer(2, draw.geometry.normalsAndTangents);
      pass.setIndexBuffer(draw.geometry.indices, draw.geometry.indexFormat);
      if (useIndirect && argsBuf !== undefined) {
        pass.drawIndexedIndirect(argsBuf, (slotBase + draw.frameSlot) * 20);
      } else {
        pass.drawIndexed(draw.geometry.indexCount);
      }
    }
  }

  /** Encode translucent (`BLEND` / `KHR_materials_transmission`) PBR draws into NativeGlassOit without writing opaque depth. */
  encodeGlass(
    pass: GPURenderPassEncoder,
    colorFormat: GPUTextureFormat,
    oitCollectBindGroup: GPUBindGroup
  ): void {
    if (this._destroyed || !this.hasTranslucentDraws) {
      return;
    }
    const useIndirect = this._frameGlassOcclusionActive && this._occlusionBatch !== undefined;
    const argsBuf = this._occlusionBatch?.args;
    pass.setBindGroup(1, this._viewUniformBindGroup);
    pass.setBindGroup(3, oitCollectBindGroup);

    let lastPipeline: GPURenderPipeline | undefined;
    let lastGroup2: GPUBindGroup | undefined;

    for (let i = 0; i < this._preparedFrameDraws.length; i++) {
      const draw = this._preparedFrameDraws[i]!;
      if (!draw.material.translucent) {
        continue;
      }
      const pipeline = this.program.getOitPipeline(
        draw.material.variant,
        colorFormat,
        draw.doubleSided,
        draw.mirrored
      );
      if (pipeline === undefined) {
        if (this._oitCollectLayout !== undefined && !this._preparedOitFormats.has(colorFormat)) {
          this._preparedOitFormats.add(colorFormat);
          void this.program.ensureOitPipelinesForFormat(
            draw.material.variant,
            colorFormat,
            this._oitCollectLayout
          );
        }
        continue;
      }
      if (pipeline !== lastPipeline) {
        pass.setPipeline(pipeline);
        lastPipeline = pipeline;
      }
      const g2 =
        draw.material.variant === 'ntcSample'
          ? this._ntcBank.bindGroup
          : draw.material.variant === 'svt' && this._svtBank !== undefined
            ? this._svtBank.forwardBindGroup
            : draw.material.variant === 'jpegBlock' && this._jpegProvider instanceof JpegBlockCache
              ? this._jpegProvider.sampleBindGroup
              : draw.material.bindGroup;
      if (g2 !== lastGroup2) {
        pass.setBindGroup(2, g2);
        lastGroup2 = g2;
      }
      pass.setBindGroup(0, this._drawUniformBindGroup, [draw.dynamicOffset]);
      pass.setVertexBuffer(0, draw.geometry.positions);
      pass.setVertexBuffer(1, draw.geometry.uvs);
      pass.setVertexBuffer(2, draw.geometry.normalsAndTangents);
      pass.setIndexBuffer(draw.geometry.indices, draw.geometry.indexFormat);
      if (useIndirect && argsBuf !== undefined) {
        pass.drawIndexedIndirect(argsBuf, draw.frameSlot * 20);
      } else {
        pass.drawIndexed(draw.geometry.indexCount);
      }
    }
  }

  settle(submitted: boolean): void {
    if (submitted && !this._destroyed) {
      for (const draw of this._preparedFrameDraws) {
        draw.prevAnchorHigh[0] = draw.anchorHigh[0];
        draw.prevAnchorHigh[1] = draw.anchorHigh[1];
        draw.prevAnchorHigh[2] = draw.anchorHigh[2];
        draw.prevAnchorLow[0] = draw.anchorLow[0];
        draw.prevAnchorLow[1] = draw.anchorLow[1];
        draw.prevAnchorLow[2] = draw.anchorLow[2];
        Matrix4.clone(draw.worldMatrix, draw.prevWorldMatrix);
        Matrix4.clone(draw.linearWorld, draw.prevLinearWorld);
        if (draw.movedSinceCommit || !draw.hasPrev) {
          draw.prevMvpValid = false;
        }
        draw.hasPrev = true;
        draw.movedSinceCommit = false;
      }
    }
    this._preparedFrameDraws.length = 0;
    this._jpegProvider?.settle(submitted);
    this._svtBank?.settle(submitted);
  }

  inspectDiagnostics(): GltfPbrDiagnostics {
    let drawCount = 0;
    let triangleCount = 0;
    let totalGpuBytes = 0;
    let hasActiveNtcSample = false;
    let hasActiveJpegBlock = false;
    let hasActiveSvt = false;
    const materials: GltfPbrMaterialDiagnostic[] = [];
    for (const m of this._models.values()) {
      if (m.destroyed) {
        continue;
      }
      drawCount += m.draws.length;
      triangleCount += m.triangleCount;
      for (const mat of m.materials) {
        materials.push(mat.diagnostic);
        if (mat.variant === 'ntcSample') {
          hasActiveNtcSample = true;
        } else if (mat.variant === 'jpegBlock') {
          hasActiveJpegBlock = true;
        } else if (mat.variant === 'svt') {
          hasActiveSvt = true;
        } else {
          totalGpuBytes += mat.diagnostic.gpuBytes;
        }
      }
    }
    if (hasActiveNtcSample) {
      totalGpuBytes += this._ntcBank.gpuBytes;
    }
    if (hasActiveJpegBlock && this._jpegProvider !== undefined) {
      totalGpuBytes += this._jpegProvider.gpuBytes;
    }
    const svtDiag =
      hasActiveSvt && this._svtBank !== undefined ? this._svtBank.inspectDiagnostics() : undefined;
    if (svtDiag !== undefined) {
      totalGpuBytes += svtDiag.totalGpuBytes;
    }
    return {
      modelCount: this._models.size,
      drawCount,
      triangleCount,
      totalGpuBytes,
      materials,
      ...(svtDiag === undefined ? {} : { svt: svtDiag }),
    };
  }

  private _ensureOcclusionBatch(required: number): OcclusionBatch {
    if (this._occlusionBatch !== undefined && required <= this._occlusionCapacity) {
      return this._occlusionBatch;
    }
    this._releaseOcclusionBatch();
    let cap = Math.max(INITIAL_DRAW_CAPACITY, this._occlusionCapacity * 2);
    while (cap < required) {
      cap *= 2;
    }
    const rows = new Float32Array(cap * 8);
    const postRows = new Float32Array(cap * 8);
    const bounds = this._backend.createBufferResource({
      label: `gltfPbr occlusion main bounds (${cap})`,
      size: rows.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const postBounds = this._backend.createBufferResource({
      label: `gltfPbr occlusion post bounds (${cap})`,
      size: postRows.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const args = this._backend.createBufferResource({
      label: `gltfPbr occlusion two-pass indirect (${cap})`,
      size: cap * 40,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC,
    });
    this._occlusionCapacity = cap;
    this._occlusionBatch = { bounds, postBounds, args, rows, postRows };
    return this._occlusionBatch;
  }

  private _releaseOcclusionBatch(): void {
    const batch = this._occlusionBatch;
    this._occlusionBatch = undefined;
    this._occlusionCapacity = 0;
    if (batch === undefined) {
      return;
    }
    this._backend.releaseBufferResource(batch.bounds);
    this._backend.releaseBufferResource(batch.postBounds);
    this._backend.releaseBufferResource(batch.args);
    if (batch.ownedBuffers !== undefined) {
      for (const b of batch.ownedBuffers) {
        this._backend.releaseBufferResource(b);
      }
      batch.ownedBuffers.length = 0;
    }
  }

  private _growDrawUniformBuffer(nextCapacity: number): void {
    this._drawUniformBuffer.destroy();
    this._drawUniformCapacity = nextCapacity;
    this._drawUniformStaging = new ArrayBuffer(nextCapacity * DRAW_UNIFORM_STRIDE);
    this._drawUniformF32 = new Float32Array(this._drawUniformStaging);
    this._drawUniformU32 = new Uint32Array(this._drawUniformStaging);
    this._drawUniformBuffer = this._backend.device.createBuffer({
      label: `gltf pbr draw uniforms (${nextCapacity})`,
      size: nextCapacity * DRAW_UNIFORM_STRIDE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._drawUniformBindGroup = this._backend.device.createBindGroup({
      label: 'gltf pbr draw bg',
      layout: this.program.drawLayout.layout,
      entries: [
        {
          binding: 0,
          resource: { buffer: this._drawUniformBuffer, offset: 0, size: PBR_MODEL_DRAW_UNIFORM_BYTES },
        },
      ],
    });
  }

  private _allocateSvtSlot(): number {
    for (let i = 0; i < this._usedSvtSlots.length; i++) {
      if (this._usedSvtSlots[i] === 0) {
        this._usedSvtSlots[i] = 1;
        return i;
      }
    }
    throw new RangeError('GltfPbrModelRuntime exceeded 256 active SVT material slots.');
  }

  private _ensureSvtBank(
    initialPoolFormat: SvtPoolFormat,
    initialTailDim?: 128 | 256
  ): Promise<SvtTextureBank> {
    if (this._svtBank !== undefined) {
      return Promise.resolve(this._svtBank);
    }
    this._svtBankPromise ??= (async () => {
      const bank = await SvtTextureBank.create(
        this._backend,
        this._resources,
        initialPoolFormat,
        initialTailDim
      );
      if (this._destroyed) {
        bank.destroy();
        throw new Error('GltfPbrModelRuntime destroyed while initializing SvtTextureBank.');
      }
      bank.configure(this._pendingSvtControl);
      await this.program.registerSvtVariant(bank.forwardLayout);
      const compileJobs: Promise<void>[] = [];
      if (this._preparedTargets.size === 0) {
        compileJobs.push(this.program.ensurePipelinesForFormat('svt', this._backend.format, false));
      } else {
        for (const targetKey of this._preparedTargets) {
          const sep = targetKey.lastIndexOf('|');
          const fmt = targetKey.slice(0, sep) as GPUTextureFormat;
          const temp = targetKey.slice(sep + 1) === '1';
          compileJobs.push(this.program.ensurePipelinesForFormat('svt', fmt, temp));
        }
      }
      await Promise.all(compileJobs);
      this._svtBank = bank;
      return bank;
    })().catch((err) => {
      this._svtBankPromise = undefined;
      throw err;
    });
    return this._svtBankPromise;
  }

  private _stepJpegProgressiveStreaming(): void {
    if (
      this._destroyed ||
      this._jpegProgressiveTasks.size === 0 ||
      !(this._jpegProvider instanceof JpegBlockCache)
    ) {
      return;
    }
    const cache = this._jpegProvider;
    for (const task of this._jpegProgressiveTasks.values()) {
      if (this._jpegProgressiveInFlight >= 4) {
        break;
      }
      if (task.inFlight || task.remainingUrls.length === 0) {
        continue;
      }
      const nextUrl = task.remainingUrls.shift()!;
      task.inFlight = true;
      this._jpegProgressiveInFlight++;
      void (async () => {
        try {
          const signal = task.controller.signal;
          const op = this._resources.indexJpeg({ urls: [nextUrl] }, signal, 10);
          const res = await op.promise;
          if (this._destroyed || signal.aborted) {
            return;
          }
          const updated = cache.appendMipsToKey(task.cacheKey, res.mips);
          if (updated !== undefined) {
            for (const mat of task.materials) {
              mat.diagnostic = {
                ...mat.diagnostic,
                width: updated.width,
                height: updated.height,
                mipCount: updated.mipCount,
                gpuBytes: updated.gpuBytes,
              };
            }
          }
        } catch {
          // Ignore aborted progressive upgrades when model unmounts.
        } finally {
          task.inFlight = false;
          this._jpegProgressiveInFlight = Math.max(0, this._jpegProgressiveInFlight - 1);
          if (task.remainingUrls.length === 0) {
            this._jpegProgressiveTasks.delete(task.cacheKey);
          }
        }
      })();
    }
  }

  private _allocateNtcSlot(): number {
    for (let i = 0; i < this._usedNtcSlots.length; i++) {
      if (this._usedNtcSlots[i] === 0) {
        this._usedNtcSlots[i] = 1;
        return i;
      }
    }
    throw new RangeError('GltfPbrModelRuntime exceeded 256 active NTC sample slots.');
  }

  private _ensureJpegProvider(): Promise<JpegBlockMaterialProvider> {
    if (this._jpegProvider !== undefined) {
      return Promise.resolve(this._jpegProvider);
    }
    this._jpegProviderPromise ??= (async () => {
      const cache = await JpegBlockCache.create(this._backend);
      if (this._destroyed) {
        cache.destroy();
        throw new Error('GltfPbrModelRuntime destroyed while initializing JpegBlockCache.');
      }
      await this.attachJpegBlockProvider(cache);
      return cache;
    })().catch((err) => {
      this._jpegProviderPromise = undefined;
      throw err;
    });
    return this._jpegProviderPromise;
  }

  private _ensureNtcDecoder(): Promise<NtcGpuDecoder> {
    if (this._ntcDecoder !== undefined) {
      return Promise.resolve(this._ntcDecoder);
    }
    this._ntcDecoderPromise ??= NtcGpuDecoder.create(this._backend)
      .then((dec) => {
        if (this._destroyed) {
          dec.destroy();
          throw new Error('GltfPbrModelRuntime destroyed while initializing NtcGpuDecoder.');
        }
        this._ntcDecoder = dec;
        return dec;
      })
      .catch((err) => {
        this._ntcDecoderPromise = undefined;
        throw err;
      });
    return this._ntcDecoderPromise;
  }

  private _releaseOwnedTexture(tex: GPUTexture): void {
    try {
      this._backend.releaseTextureResource(tex);
    } catch {
      tex.destroy();
    }
  }

  private _releaseMaterial(mat: GpuMaterialResource): void {
    for (const tex of mat.ownedTextures) {
      this._releaseOwnedTexture(tex);
    }
    if (mat.variant === 'ntcSample') {
      this._ntcBank.unregisterSlot(mat.ntcSlot);
      this._usedNtcSlots[mat.ntcSlot] = 0;
    }
    mat.svtRelease?.();
    if (mat.jpegProgressiveKey !== undefined) {
      const task = this._jpegProgressiveTasks.get(mat.jpegProgressiveKey);
      if (task !== undefined) {
        const idx = task.materials.indexOf(mat);
        if (idx >= 0) {
          task.materials.splice(idx, 1);
        }
        if (task.materials.length === 0) {
          task.controller.abort();
          this._jpegProgressiveTasks.delete(mat.jpegProgressiveKey);
        }
      }
    }
    mat.jpegHandle?.release();
  }

  private _unmountRecord(record: ActiveModelRecord): void {
    if (record.destroyed) {
      return;
    }
    if (record.visible && record.draws.some((d) => !d.material.translucent)) {
      this._opaqueRevision++;
    }
    record.destroyed = true;
    this._models.delete(record.modelId);
    for (const g of record.geometries) {
      g.positions.destroy();
      g.uvs.destroy();
      g.normalsAndTangents.destroy();
      g.indices.destroy();
    }
    for (const m of record.materials) {
      this._releaseMaterial(m);
    }
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._hasDynamicMotion = false;
    this._preparedFrameDraws.length = 0;
    for (const record of Array.from(this._models.values())) {
      this._unmountRecord(record);
    }
    for (const task of this._jpegProgressiveTasks.values()) {
      task.controller.abort();
    }
    this._jpegProgressiveTasks.clear();
    this._svtBank?.destroy();
    this._jpegProvider?.destroy();
    this._ntcDecoder?.destroy();
    this._ntcBank.destroy();
    this._mipmapGenerator.destroy();
    this.program.destroy();
    this._fallbackAlbedo.destroy();
    this._fallbackArm.destroy();
    this._fallbackNormal.destroy();
    this._viewUniformBuffer.destroy();
    this._drawUniformBuffer.destroy();
    this._releaseOcclusionBatch();
  }
}
