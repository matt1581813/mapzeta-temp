import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { ResourceClient, ResourceOperation } from '../../../resources/ResourceClient.js';

/** One real lunar texture generation; the original Resource Worker owns fetching/decoding, this Scene owns native pixels. */
export class LunarTexture {
  private readonly _generation: number;
  private _operation: ResourceOperation<ImageBitmap> | undefined;
  private _texture: GPUTexture | undefined;
  private _view: GPUTextureView | undefined;
  private _sampler: GPUSampler | undefined;
  private _destroyed = false;
  private _pending: Promise<void> | undefined;
  /**
   * @param backend Existing GPU owner.
   * @param resources Existing direct Resource Worker client/publication queue.
   * @param url Captured real texture URL, resolved by the existing resource environment.
   */
  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _resources: ResourceClient,
    private readonly _url: string
  ) {
    this._generation = _backend.deviceGeneration;
  }
  /**
   * @returns One real shared preparation Promise; cancellation never publishes late pixels.
   * @throws Error synchronously after retirement; actual network/decode/upload failures reject and retire partial native resources.
   */
  prepare(): Promise<void> {
    this._check();
    this._pending ??= this._prepare().catch((error) => {
      this.destroy();
      throw error;
    });
    return this._pending;
  }
  /**
   * @returns Borrowed actual texture view, valid after prepare until this generation retires.
   */
  get view(): GPUTextureView {
    return this._view!;
  }
  /**
   * @returns Stable actual repeat-U/clamp-V linear sampler, with no per-frame factory.
   */
  get sampler(): GPUSampler {
    return this._sampler!;
  }
  /**
   * @returns No value; cancel only this image subscriber and retire its own GPU parent/sampler. Native late decodes retain their original cleanup.
   */
  destroy(): void {
    this._destroyed = true;
    this._operation?.cancel();
    this._operation = undefined;
    if (!this._backend.destroyed) {
      if (this._sampler !== undefined) {
        this._backend.releaseSamplerResource(this._sampler);
      }
      if (this._texture !== undefined) {
        this._backend.releaseTextureResource(this._texture);
      }
    }
    this._sampler = undefined;
    this._texture = undefined;
    this._view = undefined;
  }
  /**
   * @private Use the existing IMAGE and publication path, preserving original flipY, sRGB albedo, nonpremultiplied upload and bitmap closure.
   */
  private async _prepare(): Promise<void> {
    this._operation = this._resources.image({ url: this._url, flipY: true, premultiplyAlpha: false });
    const image = await this._operation.promise;
    try {
      this._check();
      // A decoded image is new external data: reject unsupported dimensions once here, before native validation can accept an invalid texture handle. No frame-time check is added.
      const maximum = this._backend.device.limits.maxTextureDimension2D;
      if (image.width > maximum || image.height > maximum) {
        throw new RangeError('Lunar texture exceeds the actual GPU 2D dimension limit.');
      }
      this._texture = this._backend.createTextureResource({
        label: 'Celestial lunar albedo',
        size: { width: image.width, height: image.height },
        format: 'rgba8unorm-srgb',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      this._backend.device.queue.copyExternalImageToTexture(
        { source: image, flipY: false },
        { texture: this._texture, premultipliedAlpha: false },
        { width: image.width, height: image.height }
      );
      this._view = this._backend.createTextureView(this._texture);
      this._sampler = this._backend.createSamplerResource({
        addressModeU: 'repeat',
        addressModeV: 'clamp-to-edge',
        minFilter: 'linear',
        magFilter: 'linear',
      });
    } finally {
      image.close();
      this._operation = undefined;
    }
  }
  /**
   * @private Native completion crosses the actual generation/cancellation boundary; stale resources cannot publish.
   */
  private _check(): void {
    if (this._destroyed || this._backend.destroyed || this._backend.deviceGeneration !== this._generation) {
      throw new Error('Lunar texture generation is retired.');
    }
  }
}
