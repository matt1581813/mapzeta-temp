/**
 * Double-buffered independent temporal history + scratch march targets + optional full-res
 * 3-state silhouette override target for volumetric clouds.
 *
 * Allocates history/march targets at internal resolution (`960x540` High, `832x468` Medium,
 * `640x360` Low, or 1x1 `reference`), using dynamic-scaled `rgba16float` (or FP32 for `reference`), `r32float`
 * distance, and storage-compatible `rgba8unorm` completeness/cut-distance metadata.
 */

import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { CloudQualityProfile } from '../../../../shared/volume/Clouds.js';
import type { CloudMarchTargets } from '../../volume/clouds/CloudScenePass.js';

export interface CloudTemporalHistoryFrame {
  readonly colorTexture: GPUTexture;
  readonly colorView: GPUTextureView;
  /** Unified multi-layer cloud display output (`front over (low over back)`) at decoupled `shellWidth x shellHeight`. */
  readonly composedColorTexture: GPUTexture;
  readonly composedColorView: GPUTextureView;
  /** 1:1 completeness/cut-distance mask matching `composedColorTexture` dimensions (`shellWidth x shellHeight`). */
  readonly composedCompleteTexture: GPUTexture;
  readonly composedCompleteView: GPUTextureView;
  readonly distTexture: GPUTexture;
  readonly distView: GPUTextureView;
  readonly completeTexture: GPUTexture;
  readonly completeView: GPUTextureView;
}

export class CloudTemporalHistory {
  readonly profile: CloudQualityProfile;
  readonly width: number;
  readonly height: number;
  readonly shellWidth: number;
  readonly shellHeight: number;
  readonly outputWidth: number;
  readonly outputHeight: number;
  readonly marchTargets: CloudMarchTargets;
  readonly frames: readonly [CloudTemporalHistoryFrame, CloudTemporalHistoryFrame];
  /** Full-res 3-state silhouette override (`a=-2` Complete, `a=-1` Blocked, `a>=0` Partial); 1x1 dummy when 1:1. */
  readonly overrideTexture: GPUTexture;
  readonly overrideView: GPUTextureView;

  private readonly _backend: WebGPUBackend;
  private readonly _textures: GPUTexture[] = [];
  private _readIndex: 0 | 1 = 0;
  private _valid = false;
  private _destroyed = false;

  constructor(backend: WebGPUBackend, profile: CloudQualityProfile) {
    this._backend = backend;
    this.profile = profile;
    this.width = profile.internalWidth;
    this.height = profile.internalHeight;
    this.shellWidth = profile.shellWidth;
    this.shellHeight = profile.shellHeight;
    this.outputWidth = profile.outputWidth;
    this.outputHeight = profile.outputHeight;
    try {
      const march = this._allocSet('march', profile.quality !== 'reference', undefined);
      // Unified composed shell output (`shellWidth x shellHeight`, 2560x1440 on Ultra/High) is a same-frame
      // scratch target written by CloudHighShellPass and consumed immediately by display/HDR composite
      // (zero cross-frame history readers). Sharing one pair across frames[0/1] saves 42.19 MiB VRAM at 1440p.
      const sharedComposed = this._allocSharedComposed();
      const frame0 = this._allocSet('history0', false, sharedComposed);
      const frame1 = this._allocSet('history1', false, sharedComposed);
      this.marchTargets = Object.freeze({
        colorView: march.colorView,
        distView: march.distView,
        completeView: march.completeView,
      });
      this.frames = Object.freeze([frame0, frame1] as const);

      const ovW = profile.decoupledResolution ? this.outputWidth : 1;
      const ovH = profile.decoupledResolution ? this.outputHeight : 1;
      this.overrideTexture = backend.createTextureResource({
        label: 'MapZeta cloud silhouette override',
        size: [ovW, ovH],
        format: 'rgba16float',
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      this._textures.push(this.overrideTexture);
      this.overrideView = backend.createTextureView(this.overrideTexture, { dimension: '2d' });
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

  private _allocSharedComposed(): {
    readonly composedColorTexture: GPUTexture;
    readonly composedColorView: GPUTextureView;
    readonly composedCompleteTexture: GPUTexture;
    readonly composedCompleteView: GPUTextureView;
  } {
    const b = this._backend;
    const composedUsage =
      GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST;
    const composedColorTexture = b.createTextureResource({
      label: 'MapZeta cloud shared composed color',
      size: [this.shellWidth, this.shellHeight],
      format: this.profile.colorFormat,
      usage: composedUsage,
    });
    this._textures.push(composedColorTexture);
    const composedColorView = b.createTextureView(composedColorTexture, { dimension: '2d' });
    const composedCompleteTexture = b.createTextureResource({
      label: 'MapZeta cloud shared composed complete',
      size: [this.shellWidth, this.shellHeight],
      format: this.profile.completeFormat,
      usage: composedUsage,
    });
    this._textures.push(composedCompleteTexture);
    const composedCompleteView = b.createTextureView(composedCompleteTexture, { dimension: '2d' });
    return {
      composedColorTexture,
      composedColorView,
      composedCompleteTexture,
      composedCompleteView,
    };
  }

  private _allocSet(
    tag: string,
    storageCapable: boolean,
    sharedComposed:
      | {
          readonly composedColorTexture: GPUTexture;
          readonly composedColorView: GPUTextureView;
          readonly composedCompleteTexture: GPUTexture;
          readonly composedCompleteView: GPUTextureView;
        }
      | undefined
  ): CloudTemporalHistoryFrame {
    const b = this._backend;
    const usage =
      GPUTextureUsage.RENDER_ATTACHMENT |
      GPUTextureUsage.TEXTURE_BINDING |
      (sharedComposed !== undefined ? GPUTextureUsage.COPY_SRC : 0) |
      (storageCapable ? GPUTextureUsage.STORAGE_BINDING : 0);
    const colorTexture = b.createTextureResource({
      label: `MapZeta cloud ${tag} color`,
      size: [this.width, this.height],
      format: this.profile.colorFormat,
      usage,
    });
    this._textures.push(colorTexture);
    const colorView = b.createTextureView(colorTexture, { dimension: '2d' });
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
      format: this.profile.completeFormat,
      usage,
    });
    this._textures.push(completeTexture);
    const completeView = b.createTextureView(completeTexture, { dimension: '2d' });
    const composedColorTexture = sharedComposed?.composedColorTexture ?? colorTexture;
    const composedColorView = sharedComposed?.composedColorView ?? colorView;
    const composedCompleteTexture = sharedComposed?.composedCompleteTexture ?? completeTexture;
    const composedCompleteView = sharedComposed?.composedCompleteView ?? completeView;
    return Object.freeze({
      colorTexture,
      colorView,
      composedColorTexture,
      composedColorView,
      composedCompleteTexture,
      composedCompleteView,
      distTexture,
      distView: b.createTextureView(distTexture, { dimension: '2d' }),
      completeTexture,
      completeView,
    });
  }
}
