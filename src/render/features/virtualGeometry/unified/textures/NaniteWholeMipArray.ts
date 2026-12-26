import type { WebGPUBackend } from '../../../../gpu/WebGPUBackend.js';
import type { BindGroupLayoutRecord } from '../../../../gpu/shaders/BindGroupLayoutCache.js';
import { TextureMipmapGenerator } from '../../../../gpu/textures/TextureMipmapGenerator.js';
import type { ParsedDdsLevel } from '../../../../../shared/textures/ddsReader.js';
import {
  INITIAL_ARRAY_DIMENSION,
  INITIAL_LAYER_CAPACITY,
  computeArrayBytes,
  mipCountForDimension,
  type NanitePbrMaterialEntry,
} from './NaniteTextureStreamingMath.js';

const UPLOAD_SLICE_BYTES_HIGH_HZ = 1024 * 1024;
const UPLOAD_SLICE_BYTES_60HZ = 2 * 1024 * 1024;

export interface PendingChannelSlice {
  readonly channel: 'albedo' | 'arm' | 'normal';
  readonly width: number;
  readonly height: number;
  readonly bytesPerRow: number;
  readonly data: Uint8Array;
  nextRowPx: number;
}

export interface PendingPromotionUpload {
  readonly entry: NanitePbrMaterialEntry;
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

/**
 * Owns the 3 whole-mip GPU 2D-Array textures (`albedo`, `arm`, `normal`), `@group(3)` bind group,
 * 3-frame staggered growth/shrink reallocation, time-sliced BC block-row upload queue,
 * and RGBA8 GPU mipmap generation uploads for `NaniteTextureBank`.
 */
export class NaniteWholeMipArray {
  private readonly _sampler: GPUSampler;
  private readonly _mipmapGenerator: TextureMipmapGenerator;
  private _compressionMode: 'bc7-bc5' | 'rgba8';
  private _dimension = INITIAL_ARRAY_DIMENSION;
  private _layers = INITIAL_LAYER_CAPACITY;
  private _albedoTexture: GPUTexture;
  private _armTexture: GPUTexture;
  private _normalTexture: GPUTexture;
  private _bindGroup: GPUBindGroup;
  private readonly _uploadQueue: PendingPromotionUpload[] = [];
  private _pendingResize: PendingStaggeredResize | undefined;
  private _hasFramePump = false;
  private _lastPumpMs = -1;
  private _destroyed = false;

  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _bindGroupLayout: BindGroupLayoutRecord,
    private readonly _materialBuffer: GPUBuffer,
    initialMode: 'bc7-bc5' | 'rgba8',
    private readonly _onLayoutChanged: () => void
  ) {
    this._compressionMode = initialMode;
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
    const created = this._createTextureTriplet(this._dimension, this._layers, this._compressionMode);
    this._albedoTexture = created.albedo;
    this._armTexture = created.arm;
    this._normalTexture = created.normal;
    this._bindGroup = this._rebuildBindGroup();
  }

  get compressionMode(): 'bc7-bc5' | 'rgba8' {
    return this._compressionMode;
  }

  get dimension(): number {
    return this._dimension;
  }

  get layers(): number {
    return this._layers;
  }

  get albedoTexture(): GPUTexture {
    return this._albedoTexture;
  }

  get armTexture(): GPUTexture {
    return this._armTexture;
  }

  get normalTexture(): GPUTexture {
    return this._normalTexture;
  }

  get bindGroup(): GPUBindGroup {
    return this._bindGroup;
  }

  get hasFramePump(): boolean {
    return this._hasFramePump;
  }

  get hasPendingResize(): boolean {
    return this._pendingResize !== undefined;
  }

  get hasPendingUploads(): boolean {
    return this._uploadQueue.length > 0;
  }

  get arrayGpuBytes(): number {
    return computeArrayBytes(this._dimension, this._layers, this._compressionMode === 'bc7-bc5');
  }

  get queuedCpuBytes(): number {
    let total = 0;
    for (const job of this._uploadQueue) {
      for (let c = job.channelIndex; c < job.channels.length; c++) {
        total += job.channels[c]!.data.byteLength;
      }
    }
    return total;
  }

  getChannelTexture(channel: 'albedo' | 'arm' | 'normal'): GPUTexture {
    return channel === 'albedo'
      ? this._albedoTexture
      : channel === 'arm'
        ? this._armTexture
        : this._normalTexture;
  }

  switchEmptyCompressionMode(nextMode: 'bc7-bc5' | 'rgba8'): void {
    const oldAlbedo = this._albedoTexture;
    const oldArm = this._armTexture;
    const oldNormal = this._normalTexture;
    this._compressionMode = nextMode;
    const created = this._createTextureTriplet(this._dimension, this._layers, nextMode);
    this._albedoTexture = created.albedo;
    this._armTexture = created.arm;
    this._normalTexture = created.normal;
    this._bindGroup = this._rebuildBindGroup();
    oldAlbedo.destroy();
    oldArm.destroy();
    oldNormal.destroy();
  }

  enqueueUpload(job: PendingPromotionUpload): void {
    this._uploadQueue.push(job);
  }

  clearUploadQueue(): void {
    this._uploadQueue.length = 0;
  }

  uploadBcLevelsSync(
    channel: 'albedo' | 'arm' | 'normal',
    slot: number,
    levels: readonly ParsedDdsLevel[]
  ): void {
    const targetTex = this.getChannelTexture(channel);
    for (const level of levels) {
      const mipLevel = Math.round(Math.log2(this._dimension / level.width));
      if (mipLevel < 0 || mipLevel >= targetTex.mipLevelCount) {
        continue;
      }
      this._backend.device.queue.writeTexture(
        { texture: targetTex, mipLevel, origin: { x: 0, y: 0, z: slot } },
        level.data,
        { bytesPerRow: level.bytesPerRow, rowsPerImage: level.rowsPerImage },
        { width: level.width, height: level.height, depthOrArrayLayers: 1 }
      );
    }
  }

  uploadBcSlicesSync(slot: number, channels: readonly PendingChannelSlice[]): void {
    for (const slice of channels) {
      const targetTex = this.getChannelTexture(slice.channel);
      const mipLevel = Math.round(Math.log2(this._dimension / slice.width));
      if (mipLevel >= 0 && mipLevel < targetTex.mipLevelCount) {
        this._backend.device.queue.writeTexture(
          { texture: targetTex, mipLevel, origin: { x: 0, y: 0, z: slot } },
          slice.data,
          { bytesPerRow: slice.bytesPerRow, rowsPerImage: Math.ceil(slice.height / 4) },
          { width: slice.width, height: slice.height, depthOrArrayLayers: 1 }
        );
      }
    }
  }

  async uploadBitmapWithMipmaps(
    targetArray: GPUTexture | (() => GPUTexture),
    layer: number,
    bitmap: ImageBitmap,
    signal: AbortSignal,
    targetDim = this._dimension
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

  /**
   * Time-sliced per-frame GPU texture upload & 3-frame staggered array resize pump.
   * Caps each rendered frame to 1-2 MiB of BC7/BC5 block rows (~0.35 ms) and splits 320 MiB
   * array growth/shrink into 1 channel per frame so camera movement never stalls CrGpuMain.
   */
  pumpUploads(
    nowMs: number,
    callbacks: {
      readonly onComplete: (job: PendingPromotionUpload) => void;
      readonly onAborted: (nextDim: number) => void;
    }
  ): void {
    if (this._destroyed) {
      return;
    }
    this._hasFramePump = true;
    const dtMs = this._lastPumpMs < 0 ? 16.6 : Math.max(0.5, nowMs - this._lastPumpMs);
    this._lastPumpMs = nowMs;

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
        callbacks.onAborted(job.nextDim);
        continue;
      }

      if (job.nextDim > this._dimension) {
        const targetDim = Math.max(job.targetArrayDim, job.nextDim, this._dimension);
        this.requestResize(targetDim, this._layers);
        if (this._pendingResize !== undefined) {
          this._stepPendingResize();
          return;
        }
      }

      const slice = job.channels[job.channelIndex];
      if (slice === undefined) {
        this._uploadQueue.shift();
        callbacks.onComplete(job);
        continue;
      }

      const targetTex = this.getChannelTexture(slice.channel);
      const mipLevel = Math.round(Math.log2(this._dimension / slice.width));
      if (mipLevel < 0 || mipLevel >= targetTex.mipLevelCount) {
        job.channelIndex++;
        if (job.channelIndex >= job.channels.length) {
          this._uploadQueue.shift();
          callbacks.onComplete(job);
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
          callbacks.onComplete(job);
        }
      }
    }
  }

  requestResize(nextDim: number, nextLayers: number): void {
    if (nextDim === this._dimension && nextLayers === this._layers) {
      return;
    }
    if (!this._hasFramePump) {
      this.resizeSync(nextDim, nextLayers);
      return;
    }
    if (
      this._pendingResize !== undefined &&
      this._pendingResize.nextDim === nextDim &&
      this._pendingResize.nextLayers === nextLayers
    ) {
      return;
    }
    this.cancelPendingResize();
    this._pendingResize = {
      nextDim,
      nextLayers,
      oldDim: this._dimension,
      oldLayers: this._layers,
      step: 0,
      albedo: undefined,
      arm: undefined,
      normal: undefined,
    };
  }

  cancelPendingResize(): void {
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
   * Synchronous fallback resize used for small initial tails, layer growth, or headless tests without a frame pump.
   */
  resizeSync(nextDim: number, nextLayers: number): void {
    const oldDim = this._dimension;
    const oldLayers = this._layers;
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

    this._dimension = nextDim;
    this._layers = nextLayers;
    this._albedoTexture = next.albedo;
    this._armTexture = next.arm;
    this._normalTexture = next.normal;
    this._bindGroup = this._rebuildBindGroup();

    this._onLayoutChanged();
    this._backend.device.queue.submit([enc.finish()]);

    oldAlbedo.destroy();
    oldArm.destroy();
    oldNormal.destroy();
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._uploadQueue.length = 0;
    this.cancelPendingResize();
    this._albedoTexture.destroy();
    this._armTexture.destroy();
    this._normalTexture.destroy();
    this._mipmapGenerator.destroy();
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

    this._dimension = pending.nextDim;
    this._layers = pending.nextLayers;
    this._albedoTexture = pending.albedo!;
    this._armTexture = pending.arm!;
    this._normalTexture = pending.normal;
    this._pendingResize = undefined;
    this._bindGroup = this._rebuildBindGroup();

    this._onLayoutChanged();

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
      label: `nanite pbr texture bank (${this._compressionMode} ${this._dimension}x${this._layers})`,
      layout: this._bindGroupLayout.layout,
      entries: [
        { binding: 0, resource: { buffer: this._materialBuffer } },
        { binding: 1, resource: this._sampler },
        { binding: 2, resource: this._albedoTexture.createView({ dimension: '2d-array' }) },
        { binding: 3, resource: this._armTexture.createView({ dimension: '2d-array' }) },
        { binding: 4, resource: this._normalTexture.createView({ dimension: '2d-array' }) },
      ],
    });
  }
}
