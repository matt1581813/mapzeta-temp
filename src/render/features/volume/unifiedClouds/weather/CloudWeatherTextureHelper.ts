import type { WeatherStateRaster } from '../../../../../shared/volume/WeatherExchangeFormat.js';

/** Non-premultiplied RGBA8 weather grid. */
export type UnifiedCloudWeatherSource = ImageBitmap | WeatherStateRaster;

export interface CloudWeatherTextureHelperConfig {
  readonly trackTexture: (desc: GPUTextureDescriptor) => GPUTexture;
  readonly mipLayout: GPUBindGroupLayout;
  readonly repeatSampler: GPUSampler;
  readonly equirectSampler: GPUSampler;
}

/** Borrows the renderer's samplers, layout and pipelines. Only generateMipmaps submits commands. */
export class CloudWeatherTextureHelper {
  private _mipPipeline!: GPURenderPipeline;
  private _stretchBlitPipeline!: GPURenderPipeline;

  constructor(
    private readonly device: GPUDevice,
    private readonly config: CloudWeatherTextureHelperConfig
  ) {}

  setPipelines(mipPipeline: GPURenderPipeline, stretchBlitPipeline: GPURenderPipeline): void {
    this._mipPipeline = mipPipeline;
    this._stretchBlitPipeline = stretchBlitPipeline;
  }

  generateMipmaps(
    mipTextures: readonly GPUTexture[],
    sampler: GPUSampler = this.config.repeatSampler,
    maxLayers?: number
  ): void {
    const enc = this.device.createCommandEncoder({ label: 'ucMipGenerate' });
    let encoded = false;
    for (const tex of mipTextures) {
      const layerCount = Math.min(tex.depthOrArrayLayers, maxLayers ?? tex.depthOrArrayLayers);
      for (let layer = 0; layer < layerCount; layer++) {
        this.encodeSliceMips(enc, tex, layer, sampler);
        encoded ||= tex.mipLevelCount > 1;
      }
    }
    if (encoded) {
      this.device.queue.submit([enc.finish()]);
    }
  }

  copyArrayMips(enc: GPUCommandEncoder, src: GPUTexture, dst: GPUTexture, layerCount: number): void {
    for (let level = 0; level < src.mipLevelCount; level++) {
      const mw = Math.max(1, src.width >> level);
      const mh = Math.max(1, src.height >> level);
      enc.copyTextureToTexture(
        { texture: src, mipLevel: level, origin: { x: 0, y: 0, z: 0 } },
        { texture: dst, mipLevel: level, origin: { x: 0, y: 0, z: 0 } },
        [mw, mh, layerCount]
      );
    }
  }

  blitIntoArraySlice(
    enc: GPUCommandEncoder,
    srcView: GPUTextureView,
    dst: GPUTexture,
    layer: number,
    sampler: GPUSampler,
    mipLevel = 0,
    stretch = false
  ): void {
    const dstView = dst.createView({
      dimension: '2d',
      baseArrayLayer: layer,
      arrayLayerCount: 1,
      baseMipLevel: mipLevel,
      mipLevelCount: 1,
    });
    const bg = this.device.createBindGroup({
      layout: this.config.mipLayout,
      entries: [
        { binding: 0, resource: sampler },
        { binding: 1, resource: srcView },
      ],
    });
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: dstView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }],
    });
    pass.setPipeline(stretch ? this._stretchBlitPipeline : this._mipPipeline);
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
  }

  encodeSliceMips(enc: GPUCommandEncoder, tex: GPUTexture, layer: number, sampler: GPUSampler): void {
    for (let level = 1; level < tex.mipLevelCount; level++) {
      const srcView = tex.createView({
        dimension: '2d',
        baseArrayLayer: layer,
        arrayLayerCount: 1,
        baseMipLevel: level - 1,
        mipLevelCount: 1,
      });
      this.blitIntoArraySlice(enc, srcView, tex, layer, sampler, level);
    }
  }

  transferGlobalSlices(enc: GPUCommandEncoder, src: GPUTexture, dst: GPUTexture, layerCount: number): void {
    if (src.width === dst.width && src.height === dst.height && src.mipLevelCount === dst.mipLevelCount) {
      this.copyArrayMips(enc, src, dst, layerCount);
      return;
    }
    for (let layer = 0; layer < layerCount; layer++) {
      const srcView = src.createView({
        dimension: '2d',
        baseArrayLayer: layer,
        arrayLayerCount: 1,
        baseMipLevel: 0,
        mipLevelCount: 1,
      });
      this.blitIntoArraySlice(enc, srcView, dst, layer, this.config.equirectSampler, 0, true);
      this.encodeSliceMips(enc, dst, layer, this.config.equirectSampler);
    }
  }

  writeWeatherSourceToTexture(src: UnifiedCloudWeatherSource, dst: GPUTexture, originZ: number): void {
    if ('data' in src) {
      this.device.queue.writeTexture(
        { texture: dst, origin: { x: 0, y: 0, z: originZ } },
        src.data,
        { bytesPerRow: src.width * 4, rowsPerImage: src.height },
        [src.width, src.height, 1]
      );
      return;
    }
    this.device.queue.copyExternalImageToTexture(
      { source: src },
      { texture: dst, origin: { x: 0, y: 0, z: originZ }, premultipliedAlpha: false },
      [src.width, src.height]
    );
  }

  /** Untracked staging texture. The caller destroys it after submission or cancellation. */
  uploadStagingWeather2D(src: UnifiedCloudWeatherSource, label: string): GPUTexture {
    const tex = this.device.createTexture({
      label,
      size: [src.width, src.height],
      format: 'rgba8unorm',
      mipLevelCount: 1,
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.writeWeatherSourceToTexture(src, tex, 0);
    return tex;
  }

  uploadGlobalCloudArray(
    layer0: UnifiedCloudWeatherSource,
    layer1: UnifiedCloudWeatherSource | undefined,
    label: string
  ): { readonly tex: GPUTexture; readonly hasLayer1: boolean } {
    const w = layer0.width;
    const h = layer0.height;
    if (w !== h * 2) {
      throw new RangeError('Unified cloud global map must be a 2:1 equirectangular weather grid.');
    }
    const hasLayer1 = layer1 !== undefined && layer1.width > 1 && layer1.height > 1;
    if (hasLayer1 && (layer1.width !== w || layer1.height !== h)) {
      throw new RangeError(
        `Unified cloud globalWeatherLayer1 (${layer1.width}x${layer1.height}) must match globalCloudMap (${w}x${h}).`
      );
    }
    const mipLevelCount = 1 + Math.floor(Math.log2(Math.max(w, h)));
    const tex = this.config.trackTexture({
      label,
      size: [w, h, 2],
      format: 'rgba8unorm',
      mipLevelCount,
      usage:
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.writeWeatherSourceToTexture(layer0, tex, 0);
    if (hasLayer1) {
      this.writeWeatherSourceToTexture(layer1, tex, 1);
    }
    return { tex, hasLayer1 };
  }

  uploadGlobalCloudFallback(label: string): GPUTexture {
    const tex = this.config.trackTexture({
      label,
      size: [1, 1, 2],
      format: 'rgba8unorm',
      mipLevelCount: 1,
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
    });
    const data = new Uint8Array([128, 72, 88, 96, 0, 128, 128, 128]);
    this.device.queue.writeTexture({ texture: tex }, data, { bytesPerRow: 4, rowsPerImage: 1 }, [1, 1, 2]);
    return tex;
  }

  uploadBitmap2D(bitmap: ImageBitmap, label: string): GPUTexture {
    const mipLevelCount = 1 + Math.floor(Math.log2(Math.max(bitmap.width, bitmap.height)));
    const tex = this.config.trackTexture({
      label,
      size: [bitmap.width, bitmap.height],
      format: 'rgba8unorm',
      mipLevelCount,
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.device.queue.copyExternalImageToTexture(
      { source: bitmap },
      { texture: tex, premultipliedAlpha: false },
      [bitmap.width, bitmap.height]
    );
    return tex;
  }

  uploadRaw2D(data: Uint8Array<ArrayBuffer>, width: number, height: number, label: string): GPUTexture {
    const mipLevelCount = 1 + Math.floor(Math.log2(Math.max(width, height)));
    const tex = this.config.trackTexture({
      label,
      size: [width, height],
      format: 'rgba8unorm',
      mipLevelCount,
      usage:
        mipLevelCount > 1
          ? GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT
          : GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
    });
    this.device.queue.writeTexture({ texture: tex }, data, { bytesPerRow: width * 4, rowsPerImage: height }, [
      width,
      height,
    ]);
    return tex;
  }
}
