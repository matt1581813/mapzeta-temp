import type { WebGPUBackend } from '../../../../../gpu/WebGPUBackend.js';
import type { BindGroupLayoutRecord } from '../../../../../gpu/shaders/BindGroupLayoutCache.js';
import type { PipelineHandle } from '../../../../../gpu/shaders/PipelineHandle.js';
import type { ShaderModuleHandle } from '../../../../../gpu/shaders/ShaderModuleHandle.js';
import { createShaderSource } from '../../../../../gpu/shaders/ShaderSource.js';
import {
  NTC_INT8_MLP_BYTES,
  type NtcLatentMipData,
  type ParsedNtcHeader,
  type ParsedNtcTextureSet,
  type ParsedNtcTilePatch,
} from './ntcReader.js';
import ntcInferenceCode from './shaders/common/naniteNtcInference.wgsl';
import ntcDecodeMipCode from './shaders/naniteNtcDecodeMip.wgsl';

const STAGE_COMPUTE = 4;
const UNIFORM_STRIDE = 256;
const UNIFORM_PAYLOAD_BYTES = 144;
const MAX_TILES_PER_FRAME = 32;
const PATCH_TEX_DIM = 144;
const PATCH_TEX_HALF = PATCH_TEX_DIM >>> 1; // 72
const PATCH_LAYERS_PER_SLOT = 4;
const MAX_PATCH_SLOTS = 8;
export const NTC_DECODE_TILE_SIZE = 512;

export interface NtcDecodedMaterialGpu {
  readonly name: string;
  readonly header: ParsedNtcHeader;
  latentTexture: GPUTexture;
  latentView: GPUTextureView;
  readonly weightBuffer: GPUBuffer;
  bindGroup: GPUBindGroup;
  patchBindGroup: GPUBindGroup | undefined;
  firstResidentLatentMip: number;
  readonly albedoFirstCh: number;
  readonly armFirstCh: number;
  readonly normalFirstCh: number;
  gpuBytes: number;
}

export interface NtcTileCopyTarget {
  readonly albedoArray: GPUTexture;
  readonly armArray: GPUTexture;
  readonly normalArray: GPUTexture;
  readonly arrayLayer: number;
  readonly dstMipLevel: number;
  readonly dstX?: number;
  readonly dstY?: number;
  readonly wrapCoords?: boolean;
}

function findChannelStart(header: ParsedNtcHeader, keyword: string, fallback: number): number {
  const lower = keyword.toLowerCase();
  const hit = header.textures.find((t) => t.name.toLowerCase().includes(lower));
  return hit ? hit.firstChannel : fallback;
}

function computeLatentChainBytes(header: ParsedNtcHeader, fromLatentMip: number): number {
  let bytes = 0;
  for (let m = fromLatentMip; m < header.latentMipLayouts.length; m++) {
    const lm = header.latentMipLayouts[m]!;
    bytes += lm.width * lm.height * 4 * header.numLatentLayers;
  }
  return bytes;
}

/**
 * NVIDIA RTXNTC Inference-on-Load GPU compute tile decoder with progressive HTTP Range latent streaming.
 * Starts with only the ~1 MiB coarse latent pyramid (256..8 -> decodes 512..1px), upgrades on demand to
 * 1024..8 (16 MiB) when a material demands >= 1024px, and shrinks back to 1 MiB when demoted.
 */
export class NaniteNtcDecoder {
  private readonly _uniformBytes = new ArrayBuffer(UNIFORM_STRIDE * MAX_TILES_PER_FRAME);
  private readonly _uniformInts = new Int32Array(this._uniformBytes);
  private readonly _uniformUints = new Uint32Array(this._uniformBytes);
  private readonly _uniformFloats = new Float32Array(this._uniformBytes);
  private _tileSlotCursor = 0;
  private _patchSlotCursor = 0;
  private _patchLatentTex: GPUTexture | undefined;
  private _patchLatentView: GPUTextureView | undefined;
  private _destroyed = false;

  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _layout: BindGroupLayoutRecord,
    private readonly _module: ShaderModuleHandle,
    private readonly _pipeline: PipelineHandle<GPUComputePipeline>,
    private readonly _sampler: GPUSampler,
    private readonly _uniformBuffer: GPUBuffer,
    private readonly _scratchAlbedo: GPUTexture,
    private readonly _scratchArm: GPUTexture,
    private readonly _scratchNormal: GPUTexture,
    private readonly _scratchAlbedoView: GPUTextureView,
    private readonly _scratchArmView: GPUTextureView,
    private readonly _scratchNormalView: GPUTextureView
  ) {}

  static async create(backend: WebGPUBackend): Promise<NaniteNtcDecoder> {
    const device = backend.device;
    const layout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: STAGE_COMPUTE,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: UNIFORM_PAYLOAD_BYTES },
        },
        {
          binding: 1,
          visibility: STAGE_COMPUTE,
          texture: { sampleType: 'float', viewDimension: '2d-array' },
        },
        {
          binding: 2,
          visibility: STAGE_COMPUTE,
          sampler: { type: 'filtering' },
        },
        {
          binding: 3,
          visibility: STAGE_COMPUTE,
          buffer: { type: 'read-only-storage' },
        },
        {
          binding: 4,
          visibility: STAGE_COMPUTE,
          storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d' },
        },
        {
          binding: 5,
          visibility: STAGE_COMPUTE,
          storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d' },
        },
        {
          binding: 6,
          visibility: STAGE_COMPUTE,
          storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d' },
        },
      ],
    });

    const mod = await backend.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'naniteUnified.ntcDecodeMip',
        stage: 'compute',
        entryPoints: ['decodeNtcTile'],
        code: `${ntcInferenceCode}\n${ntcDecodeMipCode}`,
      }),
    });

    const emptyLayout = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const pl = await backend.pipelineLayouts.getOrCreate([layout, emptyLayout, emptyLayout, emptyLayout]);
    const pipeline = await backend.pipelineCompiler.acquireCompute({
      layout: pl,
      compute: { module: mod, entryPoint: 'decodeNtcTile' },
    });

    const sampler = device.createSampler({
      label: 'nanite ntc latent sampler',
      addressModeU: 'repeat',
      addressModeV: 'repeat',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'nearest',
    });

    const uniformBuffer = device.createBuffer({
      label: 'nanite ntc decode params',
      size: UNIFORM_STRIDE * MAX_TILES_PER_FRAME,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    const makeScratch = (label: string): GPUTexture =>
      device.createTexture({
        label,
        size: { width: NTC_DECODE_TILE_SIZE, height: NTC_DECODE_TILE_SIZE, depthOrArrayLayers: 1 },
        format: 'rgba8unorm',
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
      });

    const scratchAlbedo = makeScratch('nanite ntc scratch albedo');
    const scratchArm = makeScratch('nanite ntc scratch arm');
    const scratchNormal = makeScratch('nanite ntc scratch normal');

    return new NaniteNtcDecoder(
      backend,
      layout,
      mod,
      pipeline,
      sampler,
      uniformBuffer,
      scratchAlbedo,
      scratchArm,
      scratchNormal,
      scratchAlbedo.createView(),
      scratchArm.createView(),
      scratchNormal.createView()
    );
  }

  get maxTilesPerFrame(): number {
    return MAX_TILES_PER_FRAME;
  }

  get scratchGpuBytes(): number {
    const scratchBytes = NTC_DECODE_TILE_SIZE * NTC_DECODE_TILE_SIZE * 4 * 3;
    const patchBytes =
      this._patchLatentTex !== undefined
        ? (PATCH_TEX_DIM * PATCH_TEX_DIM + PATCH_TEX_HALF * PATCH_TEX_HALF) *
          4 *
          PATCH_LAYERS_PER_SLOT *
          MAX_PATCH_SLOTS
        : 0;
    return scratchBytes + patchBytes;
  }

  resetFrameCursor(): void {
    this._tileSlotCursor = 0;
    this._patchSlotCursor = 0;
  }

  /**
   * Create GPU latent/weight state starting from ONLY the coarse resident tail (e.g. latentMips 2..7 -> ~1 MiB VRAM).
   */
  createMaterialGpuFromTail(
    name: string,
    header: ParsedNtcHeader,
    tailLatentMips: readonly NtcLatentMipData[],
    firstLatentMip = header.coarseStartLatentMip
  ): NtcDecodedMaterialGpu {
    const device = this._backend.device;
    const queue = device.queue;
    const mipCount = tailLatentMips.length;
    const layerCount = header.numLatentLayers;
    const topW = tailLatentMips[0]!.width;
    const topH = tailLatentMips[0]!.height;

    const latentTexture = device.createTexture({
      label: `nanite ntc latents ${name} (${topW}px)`,
      size: { width: topW, height: topH, depthOrArrayLayers: layerCount },
      mipLevelCount: mipCount,
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC,
    });

    for (let m = 0; m < mipCount; m++) {
      const lm = tailLatentMips[m]!;
      for (let l = 0; l < layerCount; l++) {
        queue.writeTexture(
          { texture: latentTexture, mipLevel: m, origin: { x: 0, y: 0, z: l } },
          lm.layersRgba8[l] as unknown as GPUAllowSharedBufferSource,
          { bytesPerRow: lm.width * 4, rowsPerImage: lm.height },
          { width: lm.width, height: lm.height, depthOrArrayLayers: 1 }
        );
      }
    }

    const weightBuffer = device.createBuffer({
      label: `nanite ntc weights ${name}`,
      size: NTC_INT8_MLP_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    queue.writeBuffer(weightBuffer, 0, header.rawInt8WeightWords as unknown as GPUAllowSharedBufferSource);

    const latentView = latentTexture.createView({
      dimension: '2d-array',
      baseMipLevel: 0,
      mipLevelCount: mipCount,
      baseArrayLayer: 0,
      arrayLayerCount: layerCount,
    });

    const bindGroup = this._createBindGroup(name, latentView, weightBuffer);

    return {
      name,
      header,
      latentTexture,
      latentView,
      weightBuffer,
      bindGroup,
      patchBindGroup: undefined,
      firstResidentLatentMip: firstLatentMip,
      albedoFirstCh: findChannelStart(header, 'albedo', 0),
      armFirstCh: findChannelStart(header, 'arm', 3),
      normalFirstCh: findChannelStart(header, 'normal', 6),
      gpuBytes: computeLatentChainBytes(header, firstLatentMip) + NTC_INT8_MLP_BYTES,
    };
  }

  /** Backward-compatible full-set constructor (e.g. non-streaming full `.ntc`). */
  createMaterialGpu(name: string, parsed: ParsedNtcTextureSet): NtcDecodedMaterialGpu {
    return this.createMaterialGpuFromTail(name, parsed, parsed.latentMips, 0);
  }

  /**
   * Upgrade a coarse-only material GPU latent texture (256..8) to full resolution (1024..8)
   * by copying existing coarse mips and uploading the on-demand high-res latents [0..coarseStart-1].
   */
  upgradeMaterialGpuHighRes(
    mat: NtcDecodedMaterialGpu,
    highResLatentMips: readonly NtcLatentMipData[]
  ): void {
    if (this._destroyed || mat.firstResidentLatentMip === 0) {
      return;
    }
    const device = this._backend.device;
    const queue = device.queue;
    const header = mat.header;
    const layerCount = header.numLatentLayers;
    const fullMips = header.latentMipLayouts.length;
    const oldTex = mat.latentTexture;
    const shift = mat.firstResidentLatentMip;

    const fullTex = device.createTexture({
      label: `nanite ntc latents ${mat.name} (${header.latentWidth}px)`,
      size: { width: header.latentWidth, height: header.latentHeight, depthOrArrayLayers: layerCount },
      mipLevelCount: fullMips,
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC,
    });

    const enc = device.createCommandEncoder({ label: `nanite.ntcUpgradeLatents.${mat.name}` });
    for (let m = 0; m < oldTex.mipLevelCount; m++) {
      const dstMip = m + shift;
      if (dstMip >= fullMips) {
        break;
      }
      const lm = header.latentMipLayouts[dstMip]!;
      enc.copyTextureToTexture(
        { texture: oldTex, mipLevel: m, origin: { x: 0, y: 0, z: 0 } },
        { texture: fullTex, mipLevel: dstMip, origin: { x: 0, y: 0, z: 0 } },
        { width: lm.width, height: lm.height, depthOrArrayLayers: layerCount }
      );
    }
    queue.submit([enc.finish()]);

    for (let m = 0; m < highResLatentMips.length; m++) {
      const lm = highResLatentMips[m]!;
      for (let l = 0; l < layerCount; l++) {
        queue.writeTexture(
          { texture: fullTex, mipLevel: m, origin: { x: 0, y: 0, z: l } },
          lm.layersRgba8[l] as unknown as GPUAllowSharedBufferSource,
          { bytesPerRow: lm.width * 4, rowsPerImage: lm.height },
          { width: lm.width, height: lm.height, depthOrArrayLayers: 1 }
        );
      }
    }

    oldTex.destroy();
    mat.latentTexture = fullTex;
    mat.latentView = fullTex.createView({
      dimension: '2d-array',
      baseMipLevel: 0,
      mipLevelCount: fullMips,
      baseArrayLayer: 0,
      arrayLayerCount: layerCount,
    });
    mat.bindGroup = this._createBindGroup(mat.name, mat.latentView, mat.weightBuffer);
    mat.firstResidentLatentMip = 0;
    mat.gpuBytes = computeLatentChainBytes(header, 0) + NTC_INT8_MLP_BYTES;
  }

  /**
   * Demote a high-res material GPU latent texture back down to coarse-only (256..8) to reclaim ~15 MiB VRAM.
   */
  downgradeMaterialGpuToCoarse(mat: NtcDecodedMaterialGpu): void {
    const header = mat.header;
    const coarseStart = header.coarseStartLatentMip;
    if (this._destroyed || coarseStart <= 0 || mat.firstResidentLatentMip >= coarseStart) {
      return;
    }
    const device = this._backend.device;
    const layerCount = header.numLatentLayers;
    const coarseMips = header.latentMipLayouts.length - coarseStart;
    const topLm = header.latentMipLayouts[coarseStart]!;
    const oldTex = mat.latentTexture;
    const shift = coarseStart - mat.firstResidentLatentMip;

    const coarseTex = device.createTexture({
      label: `nanite ntc latents ${mat.name} (${topLm.width}px)`,
      size: { width: topLm.width, height: topLm.height, depthOrArrayLayers: layerCount },
      mipLevelCount: coarseMips,
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC,
    });

    const enc = device.createCommandEncoder({ label: `nanite.ntcDowngradeLatents.${mat.name}` });
    for (let m = 0; m < coarseMips; m++) {
      const srcMip = m + shift;
      if (srcMip >= oldTex.mipLevelCount) {
        break;
      }
      const lm = header.latentMipLayouts[coarseStart + m]!;
      enc.copyTextureToTexture(
        { texture: oldTex, mipLevel: srcMip, origin: { x: 0, y: 0, z: 0 } },
        { texture: coarseTex, mipLevel: m, origin: { x: 0, y: 0, z: 0 } },
        { width: lm.width, height: lm.height, depthOrArrayLayers: layerCount }
      );
    }
    device.queue.submit([enc.finish()]);

    oldTex.destroy();
    mat.latentTexture = coarseTex;
    mat.latentView = coarseTex.createView({
      dimension: '2d-array',
      baseMipLevel: 0,
      mipLevelCount: coarseMips,
      baseArrayLayer: 0,
      arrayLayerCount: layerCount,
    });
    mat.bindGroup = this._createBindGroup(mat.name, mat.latentView, mat.weightBuffer);
    mat.firstResidentLatentMip = coarseStart;
    mat.gpuBytes = computeLatentChainBytes(header, coarseStart) + NTC_INT8_MLP_BYTES;
  }

  /**
   * Release per-material latent pyramid VRAM down to a 1x1 stub once the 512px SVT tail has been
   * decoded, leaving only the 9.25 KiB MLP weights resident for local-patch SVT tile decoding.
   */
  releaseLatentsForPatchOnly(mat: NtcDecodedMaterialGpu): void {
    if (this._destroyed || mat.firstResidentLatentMip >= 255) {
      return;
    }
    const oldTex = mat.latentTexture;
    const stubTex = this._backend.device.createTexture({
      label: `nanite ntc patch-only stub ${mat.name}`,
      size: { width: 1, height: 1, depthOrArrayLayers: mat.header.numLatentLayers },
      mipLevelCount: 1,
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    oldTex.destroy();
    mat.latentTexture = stubTex;
    mat.latentView = stubTex.createView({
      dimension: '2d-array',
      baseMipLevel: 0,
      mipLevelCount: 1,
      baseArrayLayer: 0,
      arrayLayerCount: mat.header.numLatentLayers,
    });
    mat.bindGroup = this._createBindGroup(mat.name, mat.latentView, mat.weightBuffer);
    mat.firstResidentLatentMip = 255;
    mat.gpuBytes = NTC_INT8_MLP_BYTES;
  }

  destroyMaterialGpu(gpu: NtcDecodedMaterialGpu): void {
    gpu.latentTexture.destroy();
    gpu.weightBuffer.destroy();
  }

  /**
   * Encode one compute tile decode (up to 512x512) and copy directly into the target PBR texture arrays.
   * Returns false if the per-frame dynamic uniform ring is full or required latent mip is not resident.
   */
  encodeDecodeTile(
    encoder: GPUCommandEncoder,
    mat: NtcDecodedMaterialGpu,
    colorMipIndex: number,
    srcX: number,
    srcY: number,
    tileW: number,
    tileH: number,
    target: NtcTileCopyTarget
  ): boolean {
    if (this._destroyed || this._tileSlotCursor >= MAX_TILES_PER_FRAME) {
      return false;
    }
    const cm = mat.header.colorMips[colorMipIndex];
    if (cm === undefined) {
      return false;
    }
    const relativeNeuralMip = cm.latentMip - mat.firstResidentLatentMip;
    if (relativeNeuralMip < 0 || relativeNeuralMip + 1 >= mat.latentTexture.mipLevelCount) {
      return false;
    }

    const slot = this._tileSlotCursor++;
    const byteOff = slot * UNIFORM_STRIDE;
    const wOff = byteOff >>> 2;

    this._uniformInts[wOff + 0] = srcX;
    this._uniformInts[wOff + 1] = srcY;
    this._uniformInts[wOff + 2] = tileW;
    this._uniformInts[wOff + 3] = tileH;

    this._uniformInts[wOff + 4] = cm.width;
    this._uniformInts[wOff + 5] = cm.height;
    this._uniformInts[wOff + 6] = relativeNeuralMip;
    this._uniformInts[wOff + 7] = mat.header.numLatentLayers;

    this._uniformFloats[wOff + 8] = cm.positionScale;
    this._uniformFloats[wOff + 9] = cm.positionLod;
    this._uniformFloats[wOff + 10] = 0;
    this._uniformFloats[wOff + 11] = target.wrapCoords ? 1 : 0;

    const offsets = mat.header.rawLayerWordOffsets;
    this._uniformUints[wOff + 12] = offsets.weightWords[0];
    this._uniformUints[wOff + 13] = offsets.weightWords[1];
    this._uniformUints[wOff + 14] = offsets.weightWords[2];
    this._uniformUints[wOff + 15] = offsets.weightWords[3];

    this._uniformUints[wOff + 16] = offsets.scaleWords[0];
    this._uniformUints[wOff + 17] = offsets.scaleWords[1];
    this._uniformUints[wOff + 18] = offsets.scaleWords[2];
    this._uniformUints[wOff + 19] = offsets.scaleWords[3];

    this._uniformUints[wOff + 20] = offsets.biasWords[0];
    this._uniformUints[wOff + 21] = offsets.biasWords[1];
    this._uniformUints[wOff + 22] = offsets.biasWords[2];
    this._uniformUints[wOff + 23] = offsets.biasWords[3];

    this._uniformUints[wOff + 24] = 0;
    this._uniformUints[wOff + 25] = mat.albedoFirstCh;
    this._uniformUints[wOff + 26] = mat.armFirstCh;
    this._uniformUints[wOff + 27] = mat.normalFirstCh;

    this._uniformFloats[wOff + 28] = 0;
    this._uniformFloats[wOff + 29] = 0;
    this._uniformFloats[wOff + 30] = 0;
    this._uniformFloats[wOff + 31] = 0;
    this._uniformFloats[wOff + 32] = 0;
    this._uniformFloats[wOff + 33] = 0;
    this._uniformFloats[wOff + 34] = 0;
    this._uniformFloats[wOff + 35] = 0;

    this._backend.device.queue.writeBuffer(
      this._uniformBuffer,
      byteOff,
      this._uniformBytes,
      byteOff,
      UNIFORM_PAYLOAD_BYTES
    );

    const pass = encoder.beginComputePass({ label: 'nanite.ntcDecodeTile' });
    pass.setPipeline(this._pipeline.pipeline!);
    pass.setBindGroup(0, mat.bindGroup, [byteOff]);
    pass.dispatchWorkgroups(Math.ceil(tileW / 8), Math.ceil(tileH / 8), 1);
    pass.end();

    const copyExtent: GPUExtent3DStrict = {
      width: tileW,
      height: tileH,
      depthOrArrayLayers: 1,
    };
    const dstOrigin: GPUOrigin3DDict = {
      x: target.dstX ?? srcX,
      y: target.dstY ?? srcY,
      z: target.arrayLayer,
    };

    // Copy bit-exact from rgba8unorm scratch tile into rgba8unorm-srgb / rgba8unorm hardware arrays.
    encoder.copyTextureToTexture(
      { texture: this._scratchAlbedo, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
      { texture: target.albedoArray, mipLevel: target.dstMipLevel, origin: dstOrigin },
      copyExtent
    );
    encoder.copyTextureToTexture(
      { texture: this._scratchArm, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
      { texture: target.armArray, mipLevel: target.dstMipLevel, origin: dstOrigin },
      copyExtent
    );
    encoder.copyTextureToTexture(
      { texture: this._scratchNormal, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
      { texture: target.normalArray, mipLevel: target.dstMipLevel, origin: dstOrigin },
      copyExtent
    );

    return true;
  }

  /**
   * Encode one local-patch SVT tile decode (~9.5 KB 4K latent patch) using the shared 8-slot
   * 144x144 patch ring texture (3.16 MiB total VRAM across all materials — zero full-latent VRAM!).
   */
  encodeDecodePatchTile(
    encoder: GPUCommandEncoder,
    mat: NtcDecodedMaterialGpu,
    colorMipIndex: number,
    srcX: number,
    srcY: number,
    tileW: number,
    tileH: number,
    patch: ParsedNtcTilePatch,
    target: NtcTileCopyTarget
  ): boolean {
    if (
      this._destroyed ||
      this._tileSlotCursor >= MAX_TILES_PER_FRAME ||
      this._patchSlotCursor >= MAX_PATCH_SLOTS
    ) {
      return false;
    }
    const cm = mat.header.colorMips[colorMipIndex];
    const lm0 = cm !== undefined ? mat.header.latentMipLayouts[patch.latentMip0] : undefined;
    const lm1 = cm !== undefined ? mat.header.latentMipLayouts[patch.latentMip0 + 1] : undefined;
    if (
      cm === undefined ||
      lm0 === undefined ||
      lm1 === undefined ||
      patch.numLayers > PATCH_LAYERS_PER_SLOT ||
      patch.pw0 > PATCH_TEX_DIM ||
      patch.ph0 > PATCH_TEX_DIM ||
      patch.pw1 > PATCH_TEX_HALF ||
      patch.ph1 > PATCH_TEX_HALF
    ) {
      return false;
    }

    const patchTex = this._ensurePatchLatentTexture();
    mat.patchBindGroup ??= this._createBindGroup(
      `${mat.name}.patch`,
      this._patchLatentView!,
      mat.weightBuffer
    );

    const patchSlot = this._patchSlotCursor++;
    const baseLayer = patchSlot * PATCH_LAYERS_PER_SLOT;
    const queue = this._backend.device.queue;
    for (let l = 0; l < patch.numLayers; l++) {
      queue.writeTexture(
        { texture: patchTex, mipLevel: 0, origin: { x: 0, y: 0, z: baseLayer + l } },
        patch.layers0Rgba8[l] as unknown as GPUAllowSharedBufferSource,
        { bytesPerRow: patch.pw0 * 4, rowsPerImage: patch.ph0 },
        { width: patch.pw0, height: patch.ph0, depthOrArrayLayers: 1 }
      );
      queue.writeTexture(
        { texture: patchTex, mipLevel: 1, origin: { x: 0, y: 0, z: baseLayer + l } },
        patch.layers1Rgba8[l] as unknown as GPUAllowSharedBufferSource,
        { bytesPerRow: patch.pw1 * 4, rowsPerImage: patch.ph1 },
        { width: patch.pw1, height: patch.ph1, depthOrArrayLayers: 1 }
      );
    }

    const slot = this._tileSlotCursor++;
    const byteOff = slot * UNIFORM_STRIDE;
    const wOff = byteOff >>> 2;

    this._uniformInts[wOff + 0] = srcX;
    this._uniformInts[wOff + 1] = srcY;
    this._uniformInts[wOff + 2] = tileW;
    this._uniformInts[wOff + 3] = tileH;

    this._uniformInts[wOff + 4] = cm.width;
    this._uniformInts[wOff + 5] = cm.height;
    this._uniformInts[wOff + 6] = 0; // patchTex mip 0 = lm0, mip 1 = lm1
    this._uniformInts[wOff + 7] = patch.numLayers;

    this._uniformFloats[wOff + 8] = cm.positionScale;
    this._uniformFloats[wOff + 9] = cm.positionLod;
    this._uniformFloats[wOff + 10] = 0;
    this._uniformFloats[wOff + 11] = target.wrapCoords ? 1 : 0;

    const offsets = mat.header.rawLayerWordOffsets;
    this._uniformUints[wOff + 12] = offsets.weightWords[0];
    this._uniformUints[wOff + 13] = offsets.weightWords[1];
    this._uniformUints[wOff + 14] = offsets.weightWords[2];
    this._uniformUints[wOff + 15] = offsets.weightWords[3];

    this._uniformUints[wOff + 16] = offsets.scaleWords[0];
    this._uniformUints[wOff + 17] = offsets.scaleWords[1];
    this._uniformUints[wOff + 18] = offsets.scaleWords[2];
    this._uniformUints[wOff + 19] = offsets.scaleWords[3];

    this._uniformUints[wOff + 20] = offsets.biasWords[0];
    this._uniformUints[wOff + 21] = offsets.biasWords[1];
    this._uniformUints[wOff + 22] = offsets.biasWords[2];
    this._uniformUints[wOff + 23] = offsets.biasWords[3];

    this._uniformUints[wOff + 24] = baseLayer;
    this._uniformUints[wOff + 25] = mat.albedoFirstCh;
    this._uniformUints[wOff + 26] = mat.armFirstCh;
    this._uniformUints[wOff + 27] = mat.normalFirstCh;

    this._uniformFloats[wOff + 28] = lm0.width / cm.width / PATCH_TEX_DIM;
    this._uniformFloats[wOff + 29] = lm0.height / cm.height / PATCH_TEX_DIM;
    this._uniformFloats[wOff + 30] = -patch.ox0 / PATCH_TEX_DIM;
    this._uniformFloats[wOff + 31] = -patch.oy0 / PATCH_TEX_DIM;

    this._uniformFloats[wOff + 32] = lm1.width / cm.width / PATCH_TEX_HALF;
    this._uniformFloats[wOff + 33] = lm1.height / cm.height / PATCH_TEX_HALF;
    this._uniformFloats[wOff + 34] = -patch.ox1 / PATCH_TEX_HALF;
    this._uniformFloats[wOff + 35] = -patch.oy1 / PATCH_TEX_HALF;

    queue.writeBuffer(this._uniformBuffer, byteOff, this._uniformBytes, byteOff, UNIFORM_PAYLOAD_BYTES);

    const pass = encoder.beginComputePass({ label: 'nanite.ntcDecodePatchTile' });
    pass.setPipeline(this._pipeline.pipeline!);
    pass.setBindGroup(0, mat.patchBindGroup, [byteOff]);
    pass.dispatchWorkgroups(Math.ceil(tileW / 8), Math.ceil(tileH / 8), 1);
    pass.end();

    const copyExtent: GPUExtent3DStrict = {
      width: tileW,
      height: tileH,
      depthOrArrayLayers: 1,
    };
    const dstOrigin: GPUOrigin3DDict = {
      x: target.dstX ?? srcX,
      y: target.dstY ?? srcY,
      z: target.arrayLayer,
    };

    encoder.copyTextureToTexture(
      { texture: this._scratchAlbedo, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
      { texture: target.albedoArray, mipLevel: target.dstMipLevel, origin: dstOrigin },
      copyExtent
    );
    encoder.copyTextureToTexture(
      { texture: this._scratchArm, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
      { texture: target.armArray, mipLevel: target.dstMipLevel, origin: dstOrigin },
      copyExtent
    );
    encoder.copyTextureToTexture(
      { texture: this._scratchNormal, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
      { texture: target.normalArray, mipLevel: target.dstMipLevel, origin: dstOrigin },
      copyExtent
    );

    return true;
  }

  private _ensurePatchLatentTexture(): GPUTexture {
    if (this._patchLatentTex !== undefined) {
      return this._patchLatentTex;
    }
    const totalLayers = PATCH_LAYERS_PER_SLOT * MAX_PATCH_SLOTS;
    const tex = this._backend.device.createTexture({
      label: 'nanite ntc shared svt patch latents',
      size: { width: PATCH_TEX_DIM, height: PATCH_TEX_DIM, depthOrArrayLayers: totalLayers },
      mipLevelCount: 2,
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this._patchLatentTex = tex;
    this._patchLatentView = tex.createView({
      dimension: '2d-array',
      baseMipLevel: 0,
      mipLevelCount: 2,
      baseArrayLayer: 0,
      arrayLayerCount: totalLayers,
    });
    return tex;
  }

  private _createBindGroup(name: string, latentView: GPUTextureView, weightBuffer: GPUBuffer): GPUBindGroup {
    return this._backend.device.createBindGroup({
      label: `nanite ntc decode bg ${name}`,
      layout: this._layout.layout,
      entries: [
        {
          binding: 0,
          resource: { buffer: this._uniformBuffer, offset: 0, size: UNIFORM_STRIDE },
        },
        { binding: 1, resource: latentView },
        { binding: 2, resource: this._sampler },
        { binding: 3, resource: { buffer: weightBuffer } },
        { binding: 4, resource: this._scratchAlbedoView },
        { binding: 5, resource: this._scratchArmView },
        { binding: 6, resource: this._scratchNormalView },
      ],
    });
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._patchLatentTex?.destroy();
    this._scratchAlbedo.destroy();
    this._scratchArm.destroy();
    this._scratchNormal.destroy();
    this._uniformBuffer.destroy();
    this._backend.pipelineCompiler.release(this._pipeline);
    this._backend.shaderCompiler.release(this._module);
  }
}
