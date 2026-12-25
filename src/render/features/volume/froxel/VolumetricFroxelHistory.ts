/**
 * Double-buffered 3D `rgba16float` Froxel scattering history + integrated 3D lookup volume
 * + 1x1x2 clear dual-cascade shadow fallback + procedural tileable 64^3 3D FBM fog turbulence
 * texture (works independently whether clouds are enabled or disabled).
 */

import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { VolumetricFroxelProfile } from '../../../../shared/volume/VolumetricFog.js';

export interface VolumetricFroxelFrame {
  readonly scatterTexture: GPUTexture;
  readonly scatterView: GPUTextureView;
}

const FOG_NOISE_DIM = 64;

/** Build a deterministic seamlessly-tileable 64^3 3D value-FBM texture (256 KB, ~2 ms CPU). */
function buildTileableFogNoise3D(dim: number): Uint8Array {
  const hash3 = (x: number, y: number, z: number, period: number, seed: number): number => {
    const wx = ((x % period) + period) % period;
    const wy = ((y % period) + period) % period;
    const wz = ((z % period) + period) % period;
    let h = Math.imul(wx, 374761393) + Math.imul(wy, 668265263) + Math.imul(wz, 2147483647) + Math.imul(seed, 1274126177);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
  };
  const sampleOctave = (fx: number, fy: number, fz: number, period: number, seed: number): number => {
    const px = fx * period;
    const py = fy * period;
    const pz = fz * period;
    const x0 = Math.floor(px);
    const y0 = Math.floor(py);
    const z0 = Math.floor(pz);
    const tx = px - x0;
    const ty = py - y0;
    const tz = pz - z0;
    const ux = tx * tx * (3 - 2 * tx);
    const uy = ty * ty * (3 - 2 * ty);
    const uz = tz * tz * (3 - 2 * tz);
    const c000 = hash3(x0, y0, z0, period, seed);
    const c100 = hash3(x0 + 1, y0, z0, period, seed);
    const c010 = hash3(x0, y0 + 1, z0, period, seed);
    const c110 = hash3(x0 + 1, y0 + 1, z0, period, seed);
    const c001 = hash3(x0, y0, z0 + 1, period, seed);
    const c101 = hash3(x0 + 1, y0, z0 + 1, period, seed);
    const c011 = hash3(x0, y0 + 1, z0 + 1, period, seed);
    const c111 = hash3(x0 + 1, y0 + 1, z0 + 1, period, seed);
    const x00 = c000 + (c100 - c000) * ux;
    const x10 = c010 + (c110 - c010) * ux;
    const x01 = c001 + (c101 - c001) * ux;
    const x11 = c011 + (c111 - c011) * ux;
    const y0v = x00 + (x10 - x00) * uy;
    const y1v = x01 + (x11 - x01) * uy;
    return y0v + (y1v - y0v) * uz;
  };

  const out = new Uint8Array(dim * dim * dim);
  const invDim = 1 / dim;
  let ptr = 0;
  for (let z = 0; z < dim; z++) {
    const fz = z * invDim;
    for (let y = 0; y < dim; y++) {
      const fy = y * invDim;
      for (let x = 0; x < dim; x++) {
        const fx = x * invDim;
        const raw =
          sampleOctave(fx, fy, fz, 4, 1) * 0.54 +
          sampleOctave(fx, fy, fz, 8, 2) * 0.30 +
          sampleOctave(fx, fy, fz, 16, 3) * 0.16;
        // Contrast-stretch the narrow trilinear FBM distribution (~[0.27..0.73]) across full [0..1]
        // so 3D local fog volumes carve rich billowing lobes and wispy curls.
        const t = Math.max(0, Math.min(1, (raw - 0.27) / 0.46));
        const v = t * t * (3 - 2 * t);
        out[ptr++] = Math.max(0, Math.min(255, Math.round(v * 255)));
      }
    }
  }
  return out;
}

let cachedFogNoiseBytes: Uint8Array | undefined;

export class VolumetricFroxelHistory {
  readonly profile: VolumetricFroxelProfile;
  readonly frames: readonly [VolumetricFroxelFrame, VolumetricFroxelFrame];
  readonly integratedTexture: GPUTexture;
  readonly integratedView: GPUTextureView;
  readonly blankShadowTexture: GPUTexture;
  readonly blankShadowView: GPUTextureView;
  readonly fogNoiseTexture: GPUTexture;
  readonly fogNoiseView: GPUTextureView;

  private readonly _backend: WebGPUBackend;
  private readonly _textures: GPUTexture[] = [];
  private _readIndex: 0 | 1 = 0;
  private _valid = false;
  private _destroyed = false;

  constructor(backend: WebGPUBackend, profile: VolumetricFroxelProfile) {
    this._backend = backend;
    this.profile = profile;
    const size: [number, number, number] = [profile.width, profile.height, profile.depth];
    const usage = GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING;
    try {
      const f0 = this._allocVolume('froxel scatter 0', size, usage);
      const f1 = this._allocVolume('froxel scatter 1', size, usage);
      this.frames = Object.freeze([f0, f1] as const);

      this.integratedTexture = backend.createTextureResource({
        label: 'MapZeta froxel integrated LUT',
        size,
        dimension: '3d',
        format: 'rgba16float',
        usage,
      });
      this._textures.push(this.integratedTexture);
      this.integratedView = backend.createTextureView(this.integratedTexture, { dimension: '3d' });

      // 2-layer 1x1x2 clear shadow fallback (all zeros = 0 optical depth across all 4 bands).
      this.blankShadowTexture = backend.createTextureResource({
        label: 'MapZeta froxel blank dual cloud shadow',
        size: [1, 1, 2],
        dimension: '2d',
        format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      this._textures.push(this.blankShadowTexture);
      this.blankShadowView = backend.createTextureView(this.blankShadowTexture, {
        dimension: '2d-array',
        arrayLayerCount: 2,
      });
      const zeroLayers = new Uint16Array(8); // 2 layers * 4 half-floats = 0
      backend.device.queue.writeTexture(
        { texture: this.blankShadowTexture },
        zeroLayers,
        { bytesPerRow: 8, rowsPerImage: 1 },
        [1, 1, 2]
      );

      // Seamless 64^3 3D FBM turbulence texture for billowing local fog volumes.
      cachedFogNoiseBytes ??= buildTileableFogNoise3D(FOG_NOISE_DIM);
      this.fogNoiseTexture = backend.createTextureResource({
        label: 'MapZeta froxel 3D fog turbulence 64^3',
        size: [FOG_NOISE_DIM, FOG_NOISE_DIM, FOG_NOISE_DIM],
        dimension: '3d',
        format: 'r8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      this._textures.push(this.fogNoiseTexture);
      this.fogNoiseView = backend.createTextureView(this.fogNoiseTexture, { dimension: '3d' });
      backend.device.queue.writeTexture(
        { texture: this.fogNoiseTexture },
        cachedFogNoiseBytes,
        { bytesPerRow: FOG_NOISE_DIM, rowsPerImage: FOG_NOISE_DIM },
        [FOG_NOISE_DIM, FOG_NOISE_DIM, FOG_NOISE_DIM]
      );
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

  private _allocVolume(
    label: string,
    size: [number, number, number],
    usage: GPUTextureUsageFlags
  ): VolumetricFroxelFrame {
    const scatterTexture = this._backend.createTextureResource({
      label: `MapZeta ${label}`,
      size,
      dimension: '3d',
      format: 'rgba16float',
      usage,
    });
    this._textures.push(scatterTexture);
    const scatterView = this._backend.createTextureView(scatterTexture, { dimension: '3d' });
    return Object.freeze({ scatterTexture, scatterView });
  }
}
