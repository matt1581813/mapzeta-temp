import type { WebGPUBackend } from '../WebGPUBackend.js';
import type { BindGroupLayoutRecord } from '../shaders/BindGroupLayoutCache.js';
import {
  NTC_WEIGHT_TEXELS_PER_MATERIAL,
  type NtcLatentMipData,
  type ParsedNtcHeader,
  type ParsedNtcTextureSet,
} from '../../../shared/textures/ntcReader.js';

const STAGE_FRAGMENT = 2;
export const NTC_BANK_MAX_MATERIALS = 64;
export const NTC_BANK_UNIFORM_SLOTS = 256;
const NTC_MATERIAL_RECORD_WORDS = 64; // 256 bytes = 16 vec4
const NTC_MATERIAL_TABLE_BYTES = NTC_BANK_UNIFORM_SLOTS * NTC_MATERIAL_RECORD_WORDS * 4; // 64 KiB
const NTC_FLAG_READY = 1;
const NTC_FLAG_ACTIVE = 2;
const NTC_FLAG_DOUBLE_SIDED = 16;
const NTC_FLAG_ALPHA_MASK = 16384;

interface NtcSampleSlotEntry {
  readonly slot: number;
  readonly weightRow: number;
  readonly baseColorFactor: readonly [number, number, number, number];
  readonly roughnessFactor: number;
  readonly metallicFactor: number;
  readonly doubleSided: boolean;
  readonly alphaMask: boolean;
  readonly alphaCutoff: number;
  readonly texCoord: number;
  readonly uvScaleOffset: readonly [number, number, number, number];
  header: ParsedNtcHeader | undefined;
  latentBaseLayer: number;
  latentLayerCount: number;
  minResidentColorMip: number;
  hasHighResLatents: boolean;
  ready: boolean;
}

/**
 * Shared GPU resource bank for NVIDIA RTXNTC Inference-on-Sample neural shading (usable by both glTF and Nanite).
 * Uses ZERO fragment storage buffers (64 KiB uniform table + shared latent Texture2DArray + rgba32uint weights Texture2D)
 * and supports progressive HTTP Range latent streaming.
 */
export class NtcTextureBank {
  readonly bindGroupLayout: BindGroupLayoutRecord;

  private readonly _slots = new Map<number, NtcSampleSlotEntry>();
  private readonly _usedWeightRows = new Uint8Array(NTC_BANK_MAX_MATERIALS);
  private readonly _uniformBytes = new ArrayBuffer(NTC_MATERIAL_TABLE_BYTES);
  private readonly _uniformFloats = new Float32Array(this._uniformBytes);
  private readonly _uniformUints = new Uint32Array(this._uniformBytes);

  private _latentTexture: GPUTexture;
  private _latentView: GPUTextureView;
  private _latentDim = 8;
  private _latentMipCount = 1;
  private _latentLayers = 1;
  private _nextFreeLayer = 0;

  private _bindGroup: GPUBindGroup;
  private _uniformDirty = true;
  private _destroyed = false;

  private constructor(
    private readonly _backend: WebGPUBackend,
    bindGroupLayout: BindGroupLayoutRecord,
    private readonly _uniformBuffer: GPUBuffer,
    private readonly _sampler: GPUSampler,
    private readonly _weightsTex: GPUTexture,
    private readonly _weightsView: GPUTextureView,
    latentTexture: GPUTexture,
    latentView: GPUTextureView
  ) {
    this.bindGroupLayout = bindGroupLayout;
    this._latentTexture = latentTexture;
    this._latentView = latentView;
    this._bindGroup = this._createBindGroup();
  }

  static async create(backend: WebGPUBackend): Promise<NtcTextureBank> {
    const device = backend.device;
    const bindGroupLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: STAGE_FRAGMENT,
          buffer: { type: 'uniform', minBindingSize: NTC_MATERIAL_TABLE_BYTES },
        },
        {
          binding: 1,
          visibility: STAGE_FRAGMENT,
          sampler: { type: 'filtering' },
        },
        {
          binding: 2,
          visibility: STAGE_FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d-array' },
        },
        {
          binding: 3,
          visibility: STAGE_FRAGMENT,
          texture: { sampleType: 'uint', viewDimension: '2d' },
        },
      ],
    });

    const uniformBuffer = device.createBuffer({
      label: 'nanite ntc sample material table',
      size: NTC_MATERIAL_TABLE_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    const sampler = device.createSampler({
      label: 'nanite ntc sample latent sampler',
      addressModeU: 'repeat',
      addressModeV: 'repeat',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'nearest',
    });

    const weightsTex = device.createTexture({
      label: 'nanite ntc interleaved weights tex',
      size: {
        width: NTC_WEIGHT_TEXELS_PER_MATERIAL,
        height: NTC_BANK_MAX_MATERIALS,
        depthOrArrayLayers: 1,
      },
      format: 'rgba32uint',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const weightsView = weightsTex.createView({ dimension: '2d' });

    const latentTexture = device.createTexture({
      label: 'nanite ntc shared latent array',
      size: { width: 8, height: 8, depthOrArrayLayers: 1 },
      mipLevelCount: 1,
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC,
    });
    const latentView = latentTexture.createView({
      dimension: '2d-array',
      baseMipLevel: 0,
      mipLevelCount: 1,
      baseArrayLayer: 0,
      arrayLayerCount: 1,
    });

    return new NtcTextureBank(
      backend,
      bindGroupLayout,
      uniformBuffer,
      sampler,
      weightsTex,
      weightsView,
      latentTexture,
      latentView
    );
  }

  get hasActiveMaterials(): boolean {
    return this._slots.size > 0;
  }

  get bindGroup(): GPUBindGroup {
    return this._bindGroup;
  }

  get latentDimension(): number {
    return this._latentDim;
  }

  get latentLayers(): number {
    return this._nextFreeLayer;
  }

  get gpuBytes(): number {
    if (this._slots.size === 0) {
      return 0;
    }
    let perLayer = 0;
    let d = this._latentDim;
    for (let m = 0; m < this._latentMipCount; m++) {
      perLayer += d * d * 4;
      d = Math.max(1, d >>> 1);
    }
    const latentBytes = perLayer * Math.max(1, this._latentLayers);
    const weightsBytes = NTC_WEIGHT_TEXELS_PER_MATERIAL * NTC_BANK_MAX_MATERIALS * 16;
    return latentBytes + weightsBytes + NTC_MATERIAL_TABLE_BYTES;
  }

  registerSlot(params: {
    readonly slot: number;
    readonly baseColorFactor: readonly [number, number, number, number];
    readonly roughnessFactor: number;
    readonly metallicFactor: number;
    readonly doubleSided: boolean;
    readonly alphaMask?: boolean;
    readonly alphaCutoff?: number;
    readonly texCoord?: number;
    readonly uvScaleOffset: readonly [number, number, number, number];
  }): void {
    if (!Number.isInteger(params.slot) || params.slot < 0 || params.slot >= NTC_BANK_UNIFORM_SLOTS) {
      throw new RangeError(`NTC sample slot ${params.slot} exceeds max ${NTC_BANK_UNIFORM_SLOTS}.`);
    }
    const existing = this._slots.get(params.slot);
    let weightRow = existing?.weightRow ?? -1;
    if (weightRow < 0) {
      for (let r = 0; r < NTC_BANK_MAX_MATERIALS; r++) {
        if (this._usedWeightRows[r] === 0) {
          this._usedWeightRows[r] = 1;
          weightRow = r;
          break;
        }
      }
      if (weightRow < 0) {
        throw new RangeError(`NtcTextureBank exceeded ${NTC_BANK_MAX_MATERIALS} active NTC materials.`);
      }
    }
    const entry: NtcSampleSlotEntry = {
      slot: params.slot,
      weightRow,
      baseColorFactor: params.baseColorFactor,
      roughnessFactor: params.roughnessFactor,
      metallicFactor: params.metallicFactor,
      doubleSided: params.doubleSided,
      alphaMask: params.alphaMask === true,
      alphaCutoff: Math.min(1, Math.max(0, params.alphaCutoff ?? 0.5)),
      texCoord: Math.min(3, Math.max(0, Math.floor(params.texCoord ?? 0))),
      uvScaleOffset: params.uvScaleOffset,
      header: undefined,
      latentBaseLayer: 0,
      latentLayerCount: 0,
      minResidentColorMip: 0,
      hasHighResLatents: false,
      ready: false,
    };
    this._slots.set(params.slot, entry);
    this._writeSlotUniform(entry);
  }

  /**
   * Upload ONLY the ~512 KiB coarse latent tail (256..8) + 9.25 KiB INT8 weights for instant first-paint streaming.
   */
  uploadCoarseTail(
    slot: number,
    header: ParsedNtcHeader,
    coarseLatentMips: readonly NtcLatentMipData[]
  ): void {
    const entry = this._slots.get(slot);
    if (entry === undefined || this._destroyed) {
      return;
    }
    entry.header = header;
    const baseLayer = this._nextFreeLayer;
    const reqLayers = baseLayer + header.numLatentLayers;
    this._nextFreeLayer = reqLayers;
    entry.latentBaseLayer = baseLayer;
    entry.latentLayerCount = header.numLatentLayers;
    entry.minResidentColorMip = header.coarseMinColorMip;
    entry.hasHighResLatents = header.coarseStartLatentMip === 0;

    const topDim = coarseLatentMips[0]?.width ?? header.latentWidth;
    const reqMips = coarseLatentMips.length;
    this._resizeLatentArray(
      Math.max(this._latentDim, topDim),
      Math.max(this._latentMipCount, reqMips),
      Math.max(this._latentLayers, reqLayers)
    );

    this._uploadLatentSubset(entry, coarseLatentMips);

    // Upload 592 interleaved rgba32uint texels into the compact weightRow of the weights texture.
    this._backend.device.queue.writeTexture(
      { texture: this._weightsTex, mipLevel: 0, origin: { x: 0, y: entry.weightRow, z: 0 } },
      header.interleavedWeightTexels as unknown as GPUAllowSharedBufferSource,
      { bytesPerRow: NTC_WEIGHT_TEXELS_PER_MATERIAL * 16, rowsPerImage: 1 },
      { width: NTC_WEIGHT_TEXELS_PER_MATERIAL, height: 1, depthOrArrayLayers: 1 }
    );

    entry.ready = true;
    this._writeSlotUniform(entry);
  }

  /**
   * Upgrade a single material slot to full 4K neural resolution by uploading its on-demand high-res latents [0..1].
   */
  uploadHighResLatents(slot: number, highResLatentMips: readonly NtcLatentMipData[]): void {
    const entry = this._slots.get(slot);
    if (entry === undefined || entry.header === undefined || this._destroyed) {
      return;
    }
    const header = entry.header;
    this._resizeLatentArray(
      Math.max(this._latentDim, header.latentWidth),
      Math.max(this._latentMipCount, header.latentMipLayouts.length),
      this._latentLayers
    );
    this._uploadLatentSubset(entry, highResLatentMips);
    entry.minResidentColorMip = 0;
    entry.hasHighResLatents = true;
    this._writeSlotUniform(entry);
  }

  /**
   * Demote a single material slot back to coarse (<=512px) neural resolution; call `shrinkLatentArrayIfIdle`
   * after demotions to reclaim the 1024px latent array VRAM back down to 256px (~5.6 MiB).
   */
  demoteSlotToCoarse(slot: number): void {
    const entry = this._slots.get(slot);
    if (entry === undefined || entry.header === undefined || this._destroyed) {
      return;
    }
    if (entry.header.coarseStartLatentMip <= 0 || !entry.hasHighResLatents) {
      return;
    }
    entry.minResidentColorMip = entry.header.coarseMinColorMip;
    entry.hasHighResLatents = false;
    this._writeSlotUniform(entry);
  }

  /**
   * Shrink the shared latent array back to coarse resolution (e.g. 1024px -> 256px, reclaiming ~75 MiB VRAM)
   * when no active material currently holds high-res latents.
   */
  shrinkLatentArrayIfIdle(): boolean {
    if (this._destroyed || this._slots.size === 0) {
      return false;
    }
    let maxNeededDim = 8;
    let maxNeededMips = 1;
    for (const entry of this._slots.values()) {
      if (entry.header === undefined) {
        continue;
      }
      if (entry.hasHighResLatents) {
        maxNeededDim = Math.max(maxNeededDim, entry.header.latentWidth);
        maxNeededMips = Math.max(maxNeededMips, entry.header.latentMipLayouts.length);
      } else {
        const coarseIdx = entry.header.coarseStartLatentMip;
        const coarseLm = entry.header.latentMipLayouts[coarseIdx]!;
        maxNeededDim = Math.max(maxNeededDim, coarseLm.width);
        maxNeededMips = Math.max(maxNeededMips, entry.header.latentMipLayouts.length - coarseIdx);
      }
    }
    if (maxNeededDim >= this._latentDim) {
      return false;
    }
    this._resizeLatentArray(maxNeededDim, maxNeededMips, this._latentLayers);
    return true;
  }

  /** Backward-compatible full-file upload helper. */
  uploadParsedMaterial(slot: number, parsed: ParsedNtcTextureSet): void {
    const entry = this._slots.get(slot);
    if (entry === undefined || this._destroyed) {
      return;
    }
    entry.header = parsed;
    const baseLayer = this._nextFreeLayer;
    const reqLayers = baseLayer + parsed.numLatentLayers;
    this._nextFreeLayer = reqLayers;
    entry.latentBaseLayer = baseLayer;
    entry.latentLayerCount = parsed.numLatentLayers;
    entry.minResidentColorMip = 0;
    entry.hasHighResLatents = true;

    this._resizeLatentArray(
      Math.max(this._latentDim, parsed.latentWidth),
      Math.max(this._latentMipCount, parsed.latentMips.length),
      Math.max(this._latentLayers, reqLayers)
    );
    this._uploadLatentSubset(entry, parsed.latentMips);

    this._backend.device.queue.writeTexture(
      { texture: this._weightsTex, mipLevel: 0, origin: { x: 0, y: entry.weightRow, z: 0 } },
      parsed.interleavedWeightTexels as unknown as GPUAllowSharedBufferSource,
      { bytesPerRow: NTC_WEIGHT_TEXELS_PER_MATERIAL * 16, rowsPerImage: 1 },
      { width: NTC_WEIGHT_TEXELS_PER_MATERIAL, height: 1, depthOrArrayLayers: 1 }
    );

    entry.ready = true;
    this._writeSlotUniform(entry);
  }

  unregisterSlot(slot: number): void {
    const entry = this._slots.get(slot);
    if (entry === undefined) {
      return;
    }
    this._slots.delete(slot);
    this._usedWeightRows[entry.weightRow] = 0;
    if (slot >= 0 && slot < NTC_BANK_UNIFORM_SLOTS) {
      const baseWord = slot * NTC_MATERIAL_RECORD_WORDS;
      this._uniformUints.fill(0, baseWord, baseWord + NTC_MATERIAL_RECORD_WORDS);
      this._uniformDirty = true;
    }
    if (this._slots.size === 0) {
      this._nextFreeLayer = 0;
    }
  }

  flushUniforms(): void {
    if (!this._uniformDirty || this._destroyed) {
      return;
    }
    this._backend.device.queue.writeBuffer(this._uniformBuffer, 0, this._uniformBytes);
    this._uniformDirty = false;
  }

  private _resizeLatentArray(nextDim: number, nextMips: number, nextLayers: number): void {
    if (
      nextDim === this._latentDim &&
      nextMips === this._latentMipCount &&
      nextLayers === this._latentLayers
    ) {
      return;
    }

    const device = this._backend.device;
    const oldTex = this._latentTexture;
    const oldDim = this._latentDim;
    const oldMips = this._latentMipCount;
    const oldLayers = this._latentLayers;

    const nextTex = device.createTexture({
      label: `nanite ntc shared latent array ${nextDim}x${nextLayers}`,
      size: { width: nextDim, height: nextDim, depthOrArrayLayers: nextLayers },
      mipLevelCount: nextMips,
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC,
    });

    const copyLayers = Math.min(oldLayers, nextLayers);
    if (copyLayers > 0 && this._nextFreeLayer > 0 && oldDim >= 8) {
      const encoder = device.createCommandEncoder({
        label: `nanite.ntcLatentResize.${oldDim}->${nextDim}`,
      });
      if (nextDim >= oldDim) {
        const shift = Math.max(0, Math.round(Math.log2(nextDim / oldDim)));
        for (let m = 0; m < oldMips; m++) {
          const dstMip = m + shift;
          if (dstMip >= nextMips) {
            break;
          }
          const d = Math.max(1, oldDim >>> m);
          encoder.copyTextureToTexture(
            { texture: oldTex, mipLevel: m, origin: { x: 0, y: 0, z: 0 } },
            { texture: nextTex, mipLevel: dstMip, origin: { x: 0, y: 0, z: 0 } },
            { width: d, height: d, depthOrArrayLayers: copyLayers }
          );
        }
      } else {
        const shift = Math.max(0, Math.round(Math.log2(oldDim / nextDim)));
        for (let m = 0; m < nextMips; m++) {
          const srcMip = m + shift;
          if (srcMip >= oldMips) {
            break;
          }
          const d = Math.max(1, nextDim >>> m);
          encoder.copyTextureToTexture(
            { texture: oldTex, mipLevel: srcMip, origin: { x: 0, y: 0, z: 0 } },
            { texture: nextTex, mipLevel: m, origin: { x: 0, y: 0, z: 0 } },
            { width: d, height: d, depthOrArrayLayers: copyLayers }
          );
        }
      }
      device.queue.submit([encoder.finish()]);
    }

    oldTex.destroy();
    this._latentTexture = nextTex;
    this._latentDim = nextDim;
    this._latentMipCount = nextMips;
    this._latentLayers = nextLayers;
    this._latentView = nextTex.createView({
      dimension: '2d-array',
      baseMipLevel: 0,
      mipLevelCount: nextMips,
      baseArrayLayer: 0,
      arrayLayerCount: nextLayers,
    });
    this._bindGroup = this._createBindGroup();

    // Recompute exact array mip indices for every active slot against the new _latentDim.
    for (const existing of this._slots.values()) {
      if (existing.header !== undefined) {
        this._writeSlotUniform(existing);
      }
    }
    this.flushUniforms();
  }

  private _uploadLatentSubset(entry: NtcSampleSlotEntry, mips: readonly NtcLatentMipData[]): void {
    const queue = this._backend.device.queue;
    for (let i = 0; i < mips.length; i++) {
      const lm = mips[i]!;
      const dstMip = Math.round(Math.log2(this._latentDim / Math.max(1, lm.width)));
      if (dstMip < 0 || dstMip >= this._latentMipCount) {
        continue;
      }
      for (let l = 0; l < lm.layersRgba8.length; l++) {
        queue.writeTexture(
          {
            texture: this._latentTexture,
            mipLevel: dstMip,
            origin: { x: 0, y: 0, z: entry.latentBaseLayer + l },
          },
          lm.layersRgba8[l] as unknown as GPUAllowSharedBufferSource,
          { bytesPerRow: lm.width * 4, rowsPerImage: lm.height },
          { width: lm.width, height: lm.height, depthOrArrayLayers: 1 }
        );
      }
    }
  }

  private _writeSlotUniform(entry: NtcSampleSlotEntry): void {
    const w = entry.slot * NTC_MATERIAL_RECORD_WORDS;
    const f = this._uniformFloats;
    const u = this._uniformUints;

    f[w + 0] = entry.baseColorFactor[0];
    f[w + 1] = entry.baseColorFactor[1];
    f[w + 2] = entry.baseColorFactor[2];
    f[w + 3] = entry.baseColorFactor[3];

    f[w + 4] = entry.roughnessFactor;
    f[w + 5] = entry.metallicFactor;
    f[w + 6] = entry.header?.width ?? 4096;
    f[w + 7] = entry.header?.height ?? 4096;

    f[w + 8] = entry.uvScaleOffset[0];
    f[w + 9] = entry.uvScaleOffset[1];
    f[w + 10] = entry.uvScaleOffset[2];
    f[w + 11] = entry.uvScaleOffset[3];

    let flags = NTC_FLAG_ACTIVE;
    if (entry.ready) {
      flags |= NTC_FLAG_READY;
    }
    if (entry.doubleSided) {
      flags |= NTC_FLAG_DOUBLE_SIDED;
    }
    if (entry.alphaMask) {
      flags |= NTC_FLAG_ALPHA_MASK;
    }
    flags |= (entry.texCoord & 3) << 8;

    const header = entry.header;
    const numColorMips = Math.min(header?.numColorMips ?? 0, 12) & 0xff;
    const minColorMip = entry.minResidentColorMip & 0xff;
    const cutoffByte = entry.alphaMask ? Math.round(entry.alphaCutoff * 255) & 0xff : 0;
    u[w + 12] = entry.latentBaseLayer >>> 0;
    u[w + 13] = entry.latentLayerCount >>> 0;
    u[w + 14] = (numColorMips | (minColorMip << 8) | (cutoffByte << 16)) >>> 0;
    u[w + 15] = (flags | ((entry.weightRow & 0xffff) << 16)) >>> 0;

    if (header !== undefined) {
      const count = Math.min(header.colorMips.length, 12);
      for (let m = 0; m < count; m++) {
        const cm = header.colorMips[m]!;
        const mw = w + 16 + m * 4;
        const latentMipDim = Math.max(1, header.latentWidth >>> cm.latentMip);
        const arrayMip = Math.max(
          0,
          Math.min(this._latentMipCount - 2, Math.round(Math.log2(this._latentDim / latentMipDim)))
        );
        u[mw + 0] = arrayMip >>> 0;
        f[mw + 1] = cm.positionLod;
        f[mw + 2] = cm.positionScale;
        u[mw + 3] = ((cm.width & 0xffff) | ((cm.height & 0xffff) << 16)) >>> 0;
      }
    }

    this._uniformDirty = true;
  }

  private _createBindGroup(): GPUBindGroup {
    return this._backend.device.createBindGroup({
      label: 'nanite ntc sample bind group',
      layout: this.bindGroupLayout.layout,
      entries: [
        {
          binding: 0,
          resource: { buffer: this._uniformBuffer, offset: 0, size: NTC_MATERIAL_TABLE_BYTES },
        },
        { binding: 1, resource: this._sampler },
        { binding: 2, resource: this._latentView },
        { binding: 3, resource: this._weightsView },
      ],
    });
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._slots.clear();
    this._usedWeightRows.fill(0);
    this._latentTexture.destroy();
    this._weightsTex.destroy();
    this._uniformBuffer.destroy();
  }
}
