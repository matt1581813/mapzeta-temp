/**
 * Double-buffered independent temporal history + scratch march targets for volumetric clouds.
 *
 * Stores unexposed `SCENE_COLOR_SCALE` (`1 / 65536`) premultiplied radiance (`rgba32float`),
 * dominant cloud parcel distance in metres (`r32float`), and silhouette completeness (`rg8unorm`).
 * Flips read/write slots strictly on accepted `FrameTransaction` commits.
 */

import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { CloudMarchTargets } from '../../volume/clouds/CloudScenePass.js';

export interface CloudTemporalHistoryFrame {
  readonly colorTexture: GPUTexture;
  readonly colorView: GPUTextureView;
  readonly distTexture: GPUTexture;
  readonly distView: GPUTextureView;
  readonly completeTexture: GPUTexture;
  readonly completeView: GPUTextureView;
}

export class CloudTemporalHistory {
  readonly width: number;
  readonly height: number;
  readonly marchTargets: CloudMarchTargets;
  readonly frames: readonly [CloudTemporalHistoryFrame, CloudTemporalHistoryFrame];

  private readonly _backend: WebGPUBackend;
  private readonly _textures: GPUTexture[] = [];
  private _readIndex: 0 | 1 = 0;
  private _valid = false;
  private _destroyed = false;

  constructor(backend: WebGPUBackend, width: number, height: number) {
    this._backend = backend;
    this.width = Math.max(1, Math.floor(width));
    this.height = Math.max(1, Math.floor(height));
    try {
      const march = this._allocSet('march');
      const frame0 = this._allocSet('history0');
      const frame1 = this._allocSet('history1');
      this.marchTargets = Object.freeze({
        colorView: march.colorView,
        distView: march.distView,
        completeView: march.completeView,
      });
      this.frames = Object.freeze([frame0, frame1] as const);
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  get readIndex(): 0 | 1 {
    return this._readIndex;
  }

  get writeIndex(): 0 | 1 {
    return this._readIndex === 0 ? 1 : 0;
  }

  get readFrame(): CloudTemporalHistoryFrame {
    return this.frames[this._readIndex];
  }

  get writeFrame(): CloudTemporalHistoryFrame {
    return this.frames[this.writeIndex];
  }

  get valid(): boolean {
    return this._valid;
  }

  invalidate(): void {
    this._valid = false;
  }

  settleFrame(accepted: boolean): void {
    if (!accepted) {
      return;
    }
    this._readIndex = this.writeIndex;
    this._valid = true;
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    if (!this._backend.destroyed) {
      for (const tex of this._textures) {
        this._backend.releaseTextureResource(tex);
      }
    }
    this._textures.length = 0;
  }

  private _allocSet(tag: string): CloudTemporalHistoryFrame {
    const b = this._backend;
    const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;
    const colorTexture = b.createTextureResource({
      label: `MapZeta cloud ${tag} color`,
      size: [this.width, this.height],
      format: 'rgba32float',
      usage,
    });
    this._textures.push(colorTexture);
    const distTexture = b.createTextureResource({
      label: `MapZeta cloud ${tag} dist`,
      size: [this.width, this.height],
      format: 'r32float',
      usage,
    });
    this._textures.push(distTexture);
    const completeTexture = b.createTextureResource({
      label: `MapZeta cloud ${tag} complete`,
      size: [this.width, this.height],
      format: 'rg8unorm',
      usage,
    });
    this._textures.push(completeTexture);
    return Object.freeze({
      colorTexture,
      colorView: b.createTextureView(colorTexture, { dimension: '2d' }),
      distTexture,
      distView: b.createTextureView(distTexture, { dimension: '2d' }),
      completeTexture,
      completeView: b.createTextureView(completeTexture, { dimension: '2d' }),
    });
  }
}
