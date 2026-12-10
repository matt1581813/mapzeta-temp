import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { ResourceClient } from '../../resources/ResourceClient.js';
import {
  weatherVolumeHeaderBytes,
  weatherVolumeMetadata,
  weatherVolumeSize,
  weatherVolumeStyles,
  type WeatherVolumeMetadata,
} from '../../../shared/weather/WeatherVolume.js';

interface VolumeSlot {
  texture: GPUTexture;
  view: GPUTextureView;
  url?: string;
  meta?: WeatherVolumeMetadata;
}

/** Two fixed texture identities serve every weather quality, camera and atmosphere generation. */
export class WeatherVolumeLoader {
  readonly slots: VolumeSlot[] = [];
  noiseView!: GPUTextureView;
  private _noise: GPUTexture | undefined;
  private _noiseUrl: string | undefined;
  private _request: AbortController | undefined;
  private _publish: (() => void) | undefined;
  revision = 0;

  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _resources: ResourceClient
  ) {}

  select(base: string, primary: number, secondary?: number, deferUpload = false): Promise<void> | undefined {
    this.cancel();
    const ids = secondary === undefined || primary === secondary ? [primary] : [primary, secondary];
    const urls = ids.map((id) => new URL('weather/' + weatherVolumeStyles[id] + '.mzwv', base).href);
    const noiseUrl = new URL('weather/weather_noise_64.rgba8', base).href;
    if (this._noiseUrl === noiseUrl && urls.every((url) => this.slots.some((slot) => slot.url === url))) {
      return undefined;
    }
    const request = new AbortController();
    this._request = request;
    return this._load(urls, ids, noiseUrl, request, deferUpload);
  }

  private async _load(
    urls: string[],
    ids: number[],
    noiseUrl: string,
    request: AbortController,
    deferUpload: boolean
  ): Promise<void> {
    const signal = request.signal;
    const [noise, ...volumes] = await Promise.all([
      this._noiseUrl === noiseUrl
        ? undefined
        : this._resources.fetch({ url: noiseUrl, responseType: 'arraybuffer', signal }).promise,
      ...urls.map((url) =>
        this.slots.some((slot) => slot.url === url)
          ? undefined
          : this._resources.fetch({ url, responseType: 'weather-volume', signal }).promise
      ),
    ]);
    // A configuration can be superseded while the Resource Worker inflates a different preset.
    // Check once at publication, before overwriting either still-bound native texture.
    signal.throwIfAborted();
    if (noise !== undefined && (!(noise instanceof ArrayBuffer) || noise.byteLength !== 64 ** 3 * 4)) {
      throw new TypeError('Weather noise requires 64 cubed RGBA8 texels.');
    }
    const decoded = volumes.map((value, i) => {
      if (value === undefined) {
        return undefined;
      }
      const buffer = value as ArrayBuffer;
      const meta = weatherVolumeMetadata(buffer);
      if (meta.style !== ids[i]) {
        throw new TypeError('MZWV style does not match the requested preset.');
      }
      return { meta, bytes: new Uint8Array(buffer, weatherVolumeHeaderBytes) };
    });
    const b = this._backend;
    if (this._noise === undefined) {
      this._noise = this._texture('Weather curl and synoptic noise', [64, 64, 64]);
      this.noiseView = b.createTextureView(this._noise, { dimension: '3d' });
    }
    if (noise instanceof ArrayBuffer) {
      b.device.queue.writeTexture(
        { texture: this._noise },
        noise,
        { bytesPerRow: 256, rowsPerImage: 64 },
        [64, 64, 64]
      );
      this._noiseUrl = noiseUrl;
    }
    while (this.slots.length < 2) {
      const texture = this._texture('Weather style slot ' + this.slots.length, weatherVolumeSize);
      this.slots.push({ texture, view: b.createTextureView(texture, { dimension: '3d' }) });
    }
    const publish = (): void => {
      for (let i = 0; i < decoded.length; i++) {
        const data = decoded[i];
        if (data === undefined) {
          continue;
        }
        const slot =
          this.slots.find((s) => s.url === undefined) ?? this.slots.find((s) => !urls.includes(s.url!))!;
        b.device.queue.writeTexture(
          { texture: slot.texture },
          data.bytes,
          { bytesPerRow: 1024, rowsPerImage: 256 },
          [...weatherVolumeSize]
        );
        slot.url = urls[i]!;
        slot.meta = data.meta;
      }
      this.revision++;
    };
    // An interrupted fade can still show both textures. Keep the decoded bytes in CPU memory
    // until the outgoing texture's contribution reaches zero on the simulation clock.
    if (deferUpload) {
      this._publish = publish;
    } else {
      publish();
    }
  }

  publish(): void {
    this._publish?.();
    this._publish = undefined;
  }

  private _texture(label: string, size: readonly [number, number, number]): GPUTexture {
    return this._backend.createTextureResource({
      label,
      dimension: '3d',
      size: [...size],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
    });
  }
  cancel(): void {
    this._request?.abort();
    this._request = undefined;
    this._publish = undefined;
  }
  destroy(): void {
    this.cancel();
    if (!this._backend.destroyed) {
      for (const slot of this.slots) {
        this._backend.releaseTextureResource(slot.texture);
      }
      if (this._noise !== undefined) {
        this._backend.releaseTextureResource(this._noise);
      }
    }
    this.slots.length = 0;
    this._noise = undefined;
    this._noiseUrl = undefined;
  }
}
