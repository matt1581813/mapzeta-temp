import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { TextureMipmapGenerator } from '../../../src/render/gpu/textures/TextureMipmapGenerator.js';
import { ImageryReprojection } from '../../../src/render/globe/imagery/ImageryReprojection.js';

interface HardwareSystem {
  backend: WebGPUBackend;
  generator: TextureMipmapGenerator;
  destroy(): void;
}
interface Context {
  renderBackend: WebGPUBackend;
  webgpuShaderSystem: HardwareSystem;
}
/** Original hardware API adapter; preparation/encoding and lifecycle execute the production implementation. */
export class HardwareReprojection {
  private readonly _actual: ImageryReprojection;
  /**
   * @param context Actual shared Backend/generator test ports.
   * @param colorProfile Original two color semantics.
   */
  constructor(context: Context, colorProfile: 'legacy' | 'linear-lighting' = 'legacy') {
    this._actual = new ImageryReprojection({
      backend: context.renderBackend,
      mipmaps: context.webgpuShaderSystem.generator,
      colorProfile,
    });
  }
  /**
   * @param options Original borrowed-handle spellings and captured geographic rectangle.
   * @returns Actual production preparation receipt.
   */
  prepare(options: {
    sourceTexture: HardwareTexture;
    outputTexture: HardwareTexture;
    rectangle: { west: number; south: number; east: number; north: number };
    signal?: AbortSignal;
  }) {
    return this._actual.prepare({
      sourceTexture: options.sourceTexture._texture.record.resource,
      outputTexture: options.outputTexture._texture.record.resource,
      rectangle: options.rectangle,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  }
  /**
   * @param prepared Actual production receipt.
   * @param encoder Real caller native encoder.
   * @returns No value; delegates to actual encoding.
   */
  encode(prepared: Parameters<ImageryReprojection['encode']>[0], encoder: GPUCommandEncoder): void {
    this._actual.encode(prepared, encoder);
  }
  /**
   * @param prepared Actual production receipt.
   * @returns Actual ownership release result.
   */
  release(prepared: Parameters<ImageryReprojection['release']>[0]): boolean {
    return this._actual.release(prepared);
  }
  /** Close only the actual reprojection owner.
   * @returns No value.
   */
  destroy(): void {
    this._actual.destroy();
  }
}
/** Native upload/allocation fixture only; it implements no reprojection, filtering or residency algorithm. */
export class HardwareTexture {
  readonly _texture: { reference: GPUTexture; record: { resource: GPUTexture } };
  private _destroyed = false;
  /**
   * @param context Real Backend owner.
   * @param texture Caller-owned native texture allocated through that Backend.
   */
  constructor(
    private readonly context: Context,
    texture: GPUTexture
  ) {
    this._texture = { reference: texture, record: { resource: texture } };
  }
  /**
   * @param context Real GPU owners.
   * @param bitmap Already-decoded original hardware pattern.
   * @returns Native source with actual shared-generator mips.
   * @throws Native allocation/upload/mipmap errors.
   */
  static async create(context: Context, bitmap: ImageBitmap, _layer: unknown): Promise<HardwareTexture> {
    const texture = context.renderBackend.createTextureResource({
      size: { width: bitmap.width, height: bitmap.height, depthOrArrayLayers: 1 },
      format: 'rgba8unorm',
      mipLevelCount: 1 + Math.floor(Math.log2(Math.max(bitmap.width, bitmap.height))),
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });
    try {
      context.renderBackend.device.queue.copyExternalImageToTexture(
        { source: bitmap },
        { texture, premultipliedAlpha: false },
        { width: bitmap.width, height: bitmap.height }
      );
      await context.webgpuShaderSystem.generator.generate({ texture });
      return new HardwareTexture(context, texture);
    } catch (error) {
      context.renderBackend.releaseTextureResource(texture);
      throw error;
    }
  }
  /**
   * @param context Real GPU owners.
   * @param dimensions Original target width/height/mip allocation.
   * @returns Actual registered native output; the fixture performs no rendering.
   */
  static createRenderTarget(
    context: Context,
    dimensions: { width: number; height: number; mipLevelCount: number },
    _layer: unknown
  ): HardwareTexture {
    const texture = context.renderBackend.createTextureResource({
      size: { width: dimensions.width, height: dimensions.height, depthOrArrayLayers: 1 },
      format: 'rgba8unorm',
      mipLevelCount: dimensions.mipLevelCount,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });
    return new HardwareTexture(context, texture);
  }
  /**
   * @returns Whether this fixture caller has retired its native texture.
   */
  isDestroyed(): boolean {
    return this._destroyed;
  }
  /** Retire the actual parent, view and bindings through Backend ownership.
   * @returns No value.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this.context.renderBackend.releaseTextureResource(this._texture.record.resource);
  }
}
/**
 * Create one actual Backend with native diagnostic hooks expected by the retained original hardware audit.
 * @returns Actual Backend plus shared generator/cache inspection ports; no visual substitute or software adapter.
 * @throws Error for native initialization or unidentified/software hardware.
 */
export async function createNativeHardwareOwners() {
  const backend = await WebGPUBackend.create(
    new OffscreenCanvas(8, 8),
    { width: 8, height: 8, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  const info = backend.adapterInfo;
  const description = `${info.vendor} ${info.architecture} ${info.device} ${info.description}`;
  if (description.trim().length === 0 || /swiftshader|software|warp/i.test(description)) {
    backend.destroy();
    throw new Error('Reprojection hardware requires an identifiable native adapter: ' + description);
  }
  (self as unknown as { hardwareAdapterInfos: unknown[] }).hardwareAdapterInfos.push({
    vendor: info.vendor,
    architecture: info.architecture,
    device: info.device,
    description: info.description,
  });
  const generator = new TextureMipmapGenerator(backend);
  const system = {
    backend,
    generator,
    resourceRegistry: {
      get resourceCount() {
        return backend.resources.resourceCount + backend.resources.textureCount;
      },
    },
    bindGroupCache: {
      getStats() {
        const stats = backend.bindGroups.getStats();
        return { ...stats, negativeSize: stats.failedSize };
      },
    },
    destroy() {
      generator.destroy();
    },
  };
  const audited = Object.assign(backend, {
    _adapter: { info },
    uncapturedError: {
      addEventListener(listener: (error: GPUError) => void) {
        const receive = (event: Event): void => {
          listener((event as GPUUncapturedErrorEvent).error);
        };
        backend.device.addEventListener('uncapturederror', receive);
        return () => {
          backend.device.removeEventListener('uncapturederror', receive);
        };
      },
    },
  });
  return { backend: audited, system };
}
