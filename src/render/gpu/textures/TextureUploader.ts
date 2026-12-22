import type { DecodedTexturePayload } from '../../../shared/textures/DecodedTexturePayload.js';
import {
  computeTextureMipLayout,
  describeTextureFormat,
  type TextureGpuFormat,
} from '../../../shared/textures/TextureFormat.js';
import type { WebGPUBackend } from '../WebGPUBackend.js';
import type { TextureMipmapGenerator } from './TextureMipmapGenerator.js';

export interface UploadedGpuTexture {
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  readonly width: number;
  readonly height: number;
  readonly mipLevelCount: number;
  readonly format: TextureGpuFormat;
  readonly gpuBytes: number;
}

export interface UploadDecodedTextureOptions {
  readonly label?: string;
  readonly usage?: GPUTextureUsageFlags;
}

export interface UploadImageBitmapOptions {
  readonly label?: string;
  readonly srgb?: boolean;
  readonly generateMipmaps?: boolean;
  readonly signal?: AbortSignal;
}

/** Verify that the active WebGPU device supports the format's hardware block compression family. */
export function assertSupportedTextureFormat(backend: WebGPUBackend, format: TextureGpuFormat): void {
  const desc = describeTextureFormat(format);
  if (desc.requiredFeature === undefined) {
    return;
  }
  const caps = backend.supportedTextureCompressions;
  const supported =
    desc.requiredFeature === 'bc' ? caps.bc : desc.requiredFeature === 'astc' ? caps.astc : caps.etc2;
  if (!supported) {
    throw new Error(
      `GPU device does not support required texture compression family "${desc.requiredFeature}" for format "${format}".`
    );
  }
}

/**
 * Create a 2D GPUTexture and upload every mip level from a unified DecodedTexturePayload
 * (supports BC1/4/5/6H/7, ASTC, ETC2, RGBA8, RG11B10, RGBA16F).
 */
export function uploadDecodedTexture2D(
  backend: WebGPUBackend,
  payload: DecodedTexturePayload,
  options?: UploadDecodedTextureOptions
): UploadedGpuTexture {
  if (payload.levels.length === 0) {
    throw new RangeError('DecodedTexturePayload must contain at least one mip level.');
  }
  assertSupportedTextureFormat(backend, payload.format);
  const desc = describeTextureFormat(payload.format);
  const baseWidth = desc.compressed
    ? Math.max(desc.blockWidth, Math.ceil(payload.width / desc.blockWidth) * desc.blockWidth)
    : payload.width;
  const baseHeight = desc.compressed
    ? Math.max(desc.blockHeight, Math.ceil(payload.height / desc.blockHeight) * desc.blockHeight)
    : payload.height;

  const mipLevelCount = payload.levels.length;
  const texture = backend.createTextureResource({
    label: options?.label ?? `texture2d:${payload.sourceKind}:${payload.format}`,
    size: { width: baseWidth, height: baseHeight, depthOrArrayLayers: 1 },
    mipLevelCount,
    format: payload.format as GPUTextureFormat,
    usage: options?.usage ?? GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });

  let gpuBytes = 0;
  const queue = backend.device.queue;
  for (let m = 0; m < mipLevelCount; m++) {
    const level = payload.levels[m]!;
    const expectedW = Math.max(1, baseWidth >>> m);
    const expectedH = Math.max(1, baseHeight >>> m);
    const layout = computeTextureMipLayout(payload.format, expectedW, expectedH);
    queue.writeTexture(
      { texture, mipLevel: m, origin: { x: 0, y: 0, z: 0 } },
      level.data,
      { bytesPerRow: level.bytesPerRow, rowsPerImage: level.rowsPerImage },
      {
        width: layout.physicalWidth,
        height: layout.physicalHeight,
        depthOrArrayLayers: 1,
      }
    );
    gpuBytes += level.data.byteLength;
  }

  const view = backend.createTextureView(texture, {
    dimension: '2d',
    baseMipLevel: 0,
    mipLevelCount,
  });
  return {
    texture,
    view,
    width: baseWidth,
    height: baseHeight,
    mipLevelCount,
    format: payload.format,
    gpuBytes,
  };
}

/**
 * Upload a browser-decoded ImageBitmap into a 2D GPUTexture and optionally generate a full GPU mipmap chain.
 */
export async function uploadImageBitmap2D(
  backend: WebGPUBackend,
  mipmapGenerator: TextureMipmapGenerator | undefined,
  bitmap: ImageBitmap,
  options?: UploadImageBitmapOptions
): Promise<UploadedGpuTexture> {
  const width = Math.max(1, bitmap.width | 0);
  const height = Math.max(1, bitmap.height | 0);
  const format: TextureGpuFormat = options?.srgb ? 'rgba8unorm-srgb' : 'rgba8unorm';
  const wantMips = options?.generateMipmaps !== false && mipmapGenerator !== undefined;
  const mipLevelCount = wantMips ? Math.floor(Math.log2(Math.max(width, height))) + 1 : 1;

  const usage =
    GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT;

  const texture = backend.createTextureResource({
    label: options?.label ?? `texture2d:bitmap:${format}`,
    size: { width, height, depthOrArrayLayers: 1 },
    mipLevelCount,
    format: format as GPUTextureFormat,
    usage,
  });

  try {
    backend.device.queue.copyExternalImageToTexture(
      { source: bitmap },
      { texture, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
      { width, height }
    );

    if (wantMips && mipLevelCount > 1 && mipmapGenerator !== undefined) {
      const prepared = await mipmapGenerator.prepare({
        texture,
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
      });
      try {
        const enc = backend.device.createCommandEncoder({
          label: options?.label ? `${options.label}:mipmaps` : 'texture2d:mipmaps',
        });
        mipmapGenerator.encode(prepared, enc);
        backend.device.queue.submit([enc.finish()]);
      } finally {
        mipmapGenerator.release(prepared);
      }
    }

    let gpuBytes = 0;
    for (let m = 0; m < mipLevelCount; m++) {
      const mw = Math.max(1, width >>> m);
      const mh = Math.max(1, height >>> m);
      gpuBytes += mw * mh * 4;
    }

    const view = backend.createTextureView(texture, {
      dimension: '2d',
      baseMipLevel: 0,
      mipLevelCount,
    });
    return { texture, view, width, height, mipLevelCount, format, gpuBytes };
  } catch (error) {
    try {
      backend.releaseTextureResource(texture);
    } catch {
      texture.destroy();
    }
    throw error;
  }
}
