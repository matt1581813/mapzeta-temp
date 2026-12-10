import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import {
  TextureMipmapGenerator,
  type PreparedMipmaps,
} from '../../../gpu/textures/TextureMipmapGenerator.js';
import type { CloudCycloneVolumePayload } from './CloudCycloneVolume.js';
import { downsampleRegionalSeaDetail, type CloudRegionalSeaPayload } from './CloudRegionalSeaVolume.js';
import { createPlanetCloudVolume } from './PlanetCloudVolume.js';
type RegionalSeaMeta = Omit<CloudRegionalSeaPayload, 'modeling' | 'detail' | 'cirrus'>;
/** Borrowed uint8 X-major volume;no mip chain or color transform. */
export interface CloudVolumePayload {
  readonly data: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly depth: number;
}
/** Caller-prepared no-premultiply/no-color-conversion bitmaps;caller closes them after create settles. */
export interface CloudTexturePayload {
  readonly weather: ImageBitmap;
  readonly turbulence: ImageBitmap;
  /** North-up equirectangular image. When absent, consumers bind the existing weather view. */
  readonly globalMap?: ImageBitmap;
  /** Optional tileable 4-channel high-altitude detail atlas (R frontal, G cirrus, B waves, A deck). */
  readonly highAltDetail?: ImageBitmap;
  /** Optional decoded lossless RGBA8 3D spherical-shell cyclone volume (.mzcv). */
  readonly cycloneVolume?: CloudCycloneVolumePayload;
  readonly regionalSea?: CloudRegionalSeaPayload;
  readonly shape: CloudVolumePayload;
  readonly detail: CloudVolumePayload;
  readonly stbn: CloudVolumePayload;
}
/** Scene-local stable native texture/sampler owner;does not fetch,decode,close caller bitmaps or submit. */
export class CloudTextureSet {
  /** Fixed material ABI:views[0]=weather RGBA8/2D mips,[1]=turbulence RGBA8/2D mips,
   * [2]=shape R8/3D,[3]=detail R8/3D,[4]=STBN R8/3D (the volumes have no mip chain).
   * [5]=optional global RGBA8/2D mips. Samplers 0/1 stay repeat on all axes,
   * [2]=optional global U-repeat/V-clamp with trilinear mips.
   * Default shapes are128^3,32^3 and128x128x64 respectively;the same layout also admits analytical fixtures.
   */
  readonly views: GPUTextureView[] = [];
  readonly textures: GPUTexture[] = [];
  readonly samplers: GPUSampler[] = [];
  private readonly _mips: PreparedMipmaps[] = [];
  private _hasGlobalMap = false;
  private _regionalSeaMeta: RegionalSeaMeta | undefined;
  private _regionalSeaModelingView: GPUTextureView | undefined;
  private _regionalSeaDetailView: GPUTextureView | undefined;
  private _regionalSeaCirrusView: GPUTextureView | undefined;
  private _regionalSeaSampler: GPUSampler | undefined;
  private _planetParcelView: GPUTextureView | undefined;
  get planetParcelView(): GPUTextureView | undefined {
    return this._planetParcelView;
  }
  private _highAltView: GPUTextureView | undefined;
  private _cycloneView: GPUTextureView | undefined;
  private _cycloneMeta:
    | {
        readonly width: number;
        readonly height: number;
        readonly depth: number;
        readonly sdfMinNorm: number;
        readonly sdfMaxNorm: number;
      }
    | undefined;
  private readonly _generator: TextureMipmapGenerator;
  private readonly _generation: number;
  private _destroyed = false;
  private _mipsReady = false;
  private _encoded = false;
  /**
   * @private
   * @param backend Existing sole Scene owner.
   */
  private constructor(readonly backend: WebGPUBackend) {
    this._generation = backend.deviceGeneration;
    this._generator = new TextureMipmapGenerator(backend);
  }
  /** Prepare the real textures and their stable views; borrow payload bytes/bitmaps for synchronous uploads.
   * @param backend Existing Scene Backend;no new device/queue is created.
   * @param payload Caller-admitted decode policy and exact raw layout;bitmap ownership stays with caller.
   * @param signal Actual preparation cancellation,including native awaits.
   * @returns Native owner;caller must encode mips in its frame then settle preparation.
   * @throws Input layout,native preparation,cancellation or device retirement errors;partial resources are released.
   */
  static async create(
    backend: WebGPUBackend,
    payload: CloudTexturePayload,
    signal?: AbortSignal
  ): Promise<CloudTextureSet> {
    for (const volume of [payload.shape, payload.detail, payload.stbn]) {
      if (
        !(volume.data instanceof Uint8Array) ||
        !Number.isInteger(volume.width) ||
        !Number.isInteger(volume.height) ||
        !Number.isInteger(volume.depth) ||
        volume.width < 1 ||
        volume.height < 1 ||
        volume.depth < 1 ||
        volume.data.byteLength !== volume.width * volume.height * volume.depth
      ) {
        throw new TypeError('Cloud volume must use exact X-major uint8 dimensions.');
      }
    }
    // getSTBN's original modulo/load contract is fixed at128x128x64;admit that
    // once here rather than letting a smaller volume silently return zero.
    if (payload.stbn.width !== 128 || payload.stbn.height !== 128 || payload.stbn.depth !== 64) {
      throw new TypeError('Cloud STBN must be128x128x64.');
    }
    const images = [payload.weather, payload.turbulence];
    if (payload.globalMap !== undefined) {
      images.push(payload.globalMap);
    }
    if (payload.highAltDetail !== undefined) {
      images.push(payload.highAltDetail);
    }
    for (const bitmap of images) {
      if (bitmap.width < 1 || bitmap.height < 1) {
        throw new TypeError('Cloud bitmap is empty or closed.');
      }
    }
    const set = new CloudTextureSet(backend);
    try {
      set._active(signal);
      await set._uploadBitmap(payload.weather, 'Cloud local weather', signal);
      await set._uploadBitmap(payload.turbulence, 'Cloud turbulence', signal);
      for (const volume of [payload.shape, payload.detail, payload.stbn]) {
        const texture = backend.createTextureResource({
          label: 'Cloud raw volume',
          size: [volume.width, volume.height, volume.depth],
          dimension: '3d',
          format: 'r8unorm',
          usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
        });
        set.textures.push(texture);
        set.views.push(backend.createTextureView(texture, { dimension: '3d' }));
        backend.device.queue.writeTexture(
          { texture },
          volume.data as Uint8Array<ArrayBuffer>,
          { bytesPerRow: volume.width, rowsPerImage: volume.height },
          [volume.width, volume.height, volume.depth]
        );
      }
      set.samplers.push(
        backend.createSamplerResource({
          addressModeU: 'repeat',
          addressModeV: 'repeat',
          addressModeW: 'repeat',
          magFilter: 'linear',
          minFilter: 'linear',
          mipmapFilter: 'linear',
        })
      );
      set.samplers.push(
        backend.createSamplerResource({
          addressModeU: 'repeat',
          addressModeV: 'repeat',
          addressModeW: 'repeat',
          magFilter: 'nearest',
          minFilter: 'nearest',
          mipmapFilter: 'nearest',
        })
      );
      if (payload.globalMap !== undefined) {
        await set._uploadBitmap(payload.globalMap, 'Cloud global equirectangular map', signal);
        set._hasGlobalMap = true;
        set.samplers.push(
          backend.createSamplerResource({
            addressModeU: 'repeat',
            addressModeV: 'clamp-to-edge',
            magFilter: 'linear',
            minFilter: 'linear',
            mipmapFilter: 'linear',
          })
        );
      }
      if (payload.highAltDetail !== undefined) {
        await set._uploadBitmap(payload.highAltDetail, 'Cloud high-altitude detail atlas', signal);
        set._highAltView = set.views.at(-1);
      }
      if (payload.cycloneVolume !== undefined) {
        const cv = payload.cycloneVolume;
        if (
          !(cv.data instanceof Uint8Array) ||
          cv.data.byteLength !== cv.width * cv.height * cv.depth * 4 ||
          cv.width > backend.device.limits.maxTextureDimension3D ||
          cv.height > backend.device.limits.maxTextureDimension3D ||
          cv.depth > backend.device.limits.maxTextureDimension3D
        ) {
          throw new RangeError('Cloud cyclone 3D volume exceeds GPU 3D limits or has invalid byte length.');
        }
        const texture = backend.createTextureResource({
          label: 'Cloud curved cyclone 3D volume',
          size: [cv.width, cv.height, cv.depth],
          dimension: '3d',
          format: 'rgba8unorm',
          usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
        });
        set.textures.push(texture);
        const view = backend.createTextureView(texture, { dimension: '3d' });
        set.views.push(view);
        set._cycloneView = view;
        set._cycloneMeta = Object.freeze({
          width: cv.width,
          height: cv.height,
          depth: cv.depth,
          sdfMinNorm: cv.sdfMinNorm,
          sdfMaxNorm: cv.sdfMaxNorm,
        });
        backend.device.queue.writeTexture(
          { texture },
          cv.data as Uint8Array<ArrayBuffer>,
          { bytesPerRow: cv.width * 4, rowsPerImage: cv.height },
          [cv.width, cv.height, cv.depth]
        );
      }
      if (payload.regionalSea !== undefined) {
        set._uploadRegionalSea(payload.regionalSea);
      }
      if (payload.globalMap) {
        const { bytes, width, depth } = createPlanetCloudVolume();
        const size = { width, height: width, depthOrArrayLayers: depth };
        const parcel = backend.createTextureResource({
          label: 'Planet cloud signed parcel and cellular erosion',
          size,
          dimension: '3d',
          format: 'rgba8unorm',
          usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
        });
        set.textures.push(parcel);
        set._planetParcelView = backend.createTextureView(parcel, { dimension: '3d' });
        backend.device.queue.writeTexture(
          { texture: parcel },
          bytes,
          { bytesPerRow: width * 4, rowsPerImage: width },
          size
        );
      }
      return set;
    } catch (error) {
      set.destroy();
      throw error;
    }
  }
  /** Zero when a blob/data worker uses the original weather field. */
  get globalMapWidth(): number {
    return this._hasGlobalMap ? this.textures[5]!.width : 0;
  }
  get globalMapView(): GPUTextureView {
    return this.views[this._hasGlobalMap ? 5 : 0]!;
  }
  get globalMapSampler(): GPUSampler {
    return this.samplers[this._hasGlobalMap ? 2 : 0]!;
  }
  get highAltDetailView(): GPUTextureView {
    return this._highAltView ?? this.views[0]!;
  }
  /** Real 3D RGBA8 cyclone texture view, falling back to existing 3D shape view when inactive (0 extra GPU allocations). */
  get cycloneVolumeView(): GPUTextureView {
    return this._cycloneView ?? this.views[2]!;
  }
  get hasCycloneVolume(): boolean {
    return this._cycloneView !== undefined;
  }
  get cycloneVolumeMeta() {
    return this._cycloneMeta;
  }
  get hasRegionalSea(): boolean {
    return this._regionalSeaMeta !== undefined;
  }
  get regionalSeaMeta(): Readonly<RegionalSeaMeta> | undefined {
    return this._regionalSeaMeta;
  }
  get regionalSeaModelingView(): GPUTextureView {
    return this._regionalSeaModelingView!;
  }
  get regionalSeaDetailView(): GPUTextureView {
    return this._regionalSeaDetailView!;
  }
  get regionalSeaCirrusView(): GPUTextureView {
    return this._regionalSeaCirrusView!;
  }
  get regionalSeaSampler(): GPUSampler {
    return this._regionalSeaSampler!;
  }
  /** The decoder owns byte validation; this boundary admits the device dimensions before allocation. */
  private _uploadRegionalSea(payload: CloudRegionalSeaPayload): void {
    const b = this.backend;
    const { modeling, detail, cirrus, ...meta } = payload;
    const { modelingDims, detailSize, cirrusSize } = meta;
    const [width, height, depth] = modelingDims;
    if (
      Math.max(...modelingDims, detailSize) > b.device.limits.maxTextureDimension3D ||
      cirrusSize > b.device.limits.maxTextureDimension2D
    ) {
      throw new RangeError('Cloud regional sea textures exceed GPU dimension limits.');
    }
    const usage = GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING;
    const modelingTexture = b.createTextureResource({
      label: 'Cloud regional sea modeling and SDF',
      size: [width, height, depth],
      dimension: '3d',
      format: 'rgba8unorm',
      usage,
    });
    this.textures.push(modelingTexture);
    this._regionalSeaModelingView = b.createTextureView(modelingTexture, { dimension: '3d' });
    b.device.queue.writeTexture(
      { texture: modelingTexture },
      modeling,
      { bytesPerRow: width * 4, rowsPerImage: height },
      modelingDims
    );

    const mipLevelCount = 1 + Math.log2(detailSize);
    const detailTexture = b.createTextureResource({
      label: 'Cloud regional sea fine detail',
      size: [detailSize, detailSize, detailSize],
      dimension: '3d',
      format: 'rgba8unorm',
      mipLevelCount,
      usage,
    });
    this.textures.push(detailTexture);
    this._regionalSeaDetailView = b.createTextureView(detailTexture, { dimension: '3d' });
    let bytes = detail;
    for (let mipLevel = 0, size = detailSize; mipLevel < mipLevelCount; mipLevel++, size >>= 1) {
      if (mipLevel > 0) {
        bytes = downsampleRegionalSeaDetail(bytes, size * 2);
      }
      b.device.queue.writeTexture(
        { texture: detailTexture, mipLevel },
        bytes,
        { bytesPerRow: size * 4, rowsPerImage: size },
        [size, size, size]
      );
    }

    const cirrusTexture = b.createTextureResource({
      label: 'Cloud regional sea cirrus',
      size: [cirrusSize, cirrusSize],
      format: 'r8unorm',
      usage,
    });
    this.textures.push(cirrusTexture);
    this._regionalSeaCirrusView = b.createTextureView(cirrusTexture);
    b.device.queue.writeTexture({ texture: cirrusTexture }, cirrus, { bytesPerRow: cirrusSize }, [
      cirrusSize,
      cirrusSize,
    ]);
    this._regionalSeaSampler = b.createSamplerResource({
      addressModeU: 'repeat',
      addressModeV: 'repeat',
      addressModeW: 'clamp-to-edge',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
    });
    this.samplers.push(this._regionalSeaSampler);
    this._regionalSeaMeta = Object.freeze(meta);
  }
  /** @private Register ownership before upload or asynchronous mip preparation can fail. */
  private async _uploadBitmap(bitmap: ImageBitmap, label: string, signal?: AbortSignal): Promise<void> {
    const backend = this.backend;
    const texture = backend.createTextureResource({
      label,
      size: [bitmap.width, bitmap.height],
      format: 'rgba8unorm',
      mipLevelCount: 1 + Math.floor(Math.log2(Math.max(bitmap.width, bitmap.height))),
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.textures.push(texture);
    this.views.push(backend.createTextureView(texture));
    backend.device.queue.copyExternalImageToTexture(
      { source: bitmap },
      { texture, premultipliedAlpha: false },
      [bitmap.width, bitmap.height]
    );
    this._mips.push(
      await this._generator.prepare({
        texture,
        reusable: true,
        ...(signal === undefined ? {} : { signal }),
      })
    );
    this._active(signal);
  }
  /** Encode only unfinished 2D numerical mips into the caller's existing encoder.
   * @param encoder Same Scene encoder,prior to sampling.
   * @returns No value;stable accepted frames do no mip work.
   * @throws Retired/device/native encoding errors.
   */
  encodeMipmaps(encoder: GPUCommandEncoder): void {
    this._active();
    if (this._mipsReady) {
      return;
    }
    for (const item of this._mips) {
      this._generator.encode(item, encoder);
    }
    this._encoded = true;
  }
  /** Commit mip readiness only after the actual caller submission accepts;discard permits retry.
   * @param accepted Actual Scene transaction result.
   * @returns No value.
   * @throws No explicit errors.
   */
  settlePreparation(accepted: boolean): void {
    if (this._encoded && accepted) {
      this._mipsReady = true;
    }
    this._encoded = false;
  }
  /**
   * @returns Whether this native owner has retired.
   */
  isDestroyed(): boolean {
    return this._destroyed;
  }
  /**
   * @returns Whether numerical mips were accepted by the original Scene submission.
   */
  get prepared(): boolean {
    return this._mipsReady;
  }
  /** Release consumers before parents;existing Backend handles active-frame native retirement.
   * @returns No value;duplicate destruction is idempotent.
   * @throws Actual Backend ownership errors only.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._generator.destroy();
    if (!this.backend.destroyed) {
      for (const sampler of this.samplers) {
        this.backend.releaseSamplerResource(sampler);
      }
      for (const texture of this.textures) {
        this.backend.releaseTextureResource(texture);
      }
    }
    this.views.length = 0;
    this.textures.length = 0;
    this.samplers.length = 0;
    this._hasGlobalMap = false;
    this._planetParcelView = undefined;
    this._regionalSeaMeta = undefined;
    this._regionalSeaModelingView = undefined;
    this._regionalSeaDetailView = undefined;
    this._regionalSeaCirrusView = undefined;
    this._regionalSeaSampler = undefined;
  }
  /**
   * @private Actual async device/cancel/owner transitions require checks;stable texture layouts are not revalidated.
   */
  private _active(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Cloud texture preparation aborted', 'AbortError');
    }
    if (this._destroyed || this.backend.destroyed || this.backend.deviceGeneration !== this._generation) {
      throw new Error('Cloud texture owner/device retired.');
    }
  }
}
