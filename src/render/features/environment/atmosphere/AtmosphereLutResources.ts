// Native medium texture ownership adapted from accepted Cesium (Apache-2.0).
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { ResolvedAtmosphere } from '../../../../shared/environment/AtmosphereTypes.js';

/** One stable parent/view identity, shared only by explicitly retained compatible medium generations. */
export interface AtmosphereLutTexture {
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  readonly width: number;
  readonly height: number;
  references: number;
}
export interface AtmosphereMediumStorage {
  readonly resolved: ResolvedAtmosphere;
  readonly transmittance: AtmosphereLutTexture;
  readonly multipleScattering: AtmosphereLutTexture;
  readonly reusedTransmittance: boolean;
  released: boolean;
}

/** Allocates only real requested LUT storage. Backend remains the single device/registry/retirement owner. */
export class AtmosphereLutResources {
  private readonly _generation: number;
  private _destroyed = false;
  private readonly _textures = new Set<AtmosphereLutTexture>();
  private readonly _owned = new Set<AtmosphereMediumStorage>();
  /**
   * @param backend Actual Scene GPU owner; construction performs no native allocation.
   */
  constructor(readonly backend: WebGPUBackend) {
    this._generation = backend.deviceGeneration;
  }
  /** Create a complete medium candidate, reusing only an actually completed compatible transmittance texture.
   * @param resolved Configuration-owned admitted physics/quality.
   * @param active Optional completed generation's storage, not an unsubmitted candidate.
   * @returns Owned T/MS storage with unpublished new MS pixels.
   * @throws Error for inactive ownership, device extent limits or native allocation/view failure; partial parents are retired.
   */
  createMedium(resolved: ResolvedAtmosphere, active?: AtmosphereMediumStorage): AtmosphereMediumStorage {
    this._active();
    const reusedTransmittance =
      active !== undefined &&
      !active.released &&
      active.resolved.transmittanceKey === resolved.transmittanceKey;
    const transmittance = reusedTransmittance
      ? active.transmittance
      : this._create('transmittance', resolved.quality.transmittance[0], resolved.quality.transmittance[1]);
    if (reusedTransmittance) {
      transmittance.references++;
    }
    try {
      const medium = {
        resolved,
        transmittance,
        multipleScattering: this._create(
          'multipleScattering',
          resolved.quality.multipleScattering[0],
          resolved.quality.multipleScattering[1]
        ),
        reusedTransmittance,
        released: false,
      };
      this._owned.add(medium);
      return medium;
    } catch (error) {
      this._releaseTexture(transmittance);
      throw error;
    }
  }
  /** Retain native pixels for one real asynchronous view consumer; command buffers and preparation UBOs are not retained.
   * @param medium Actual live completed storage from this owner.
   * @returns Independent lease to the same two parent/view identities; releaseMedium works after the creator closes.
   * @throws Error for an already retired storage lifetime.
   */
  retainMedium(medium: AtmosphereMediumStorage): AtmosphereMediumStorage {
    this._active();
    if (medium.released) {
      throw new Error('Cannot retain retired atmosphere medium storage.');
    }
    medium.transmittance.references++;
    medium.multipleScattering.references++;
    return {
      resolved: medium.resolved,
      transmittance: medium.transmittance,
      multipleScattering: medium.multipleScattering,
      reusedTransmittance: medium.reusedTransmittance,
      released: false,
    };
  }
  /**
   * @param medium One actually acquired storage record, including late async cleanup after destroy.
   * @returns No value; release both leases exactly once without touching borrowed Scene depth.
   */
  releaseMedium(medium: AtmosphereMediumStorage): void {
    if (medium.released) {
      return;
    }
    medium.released = true;
    this._owned.delete(medium);
    this._releaseTexture(medium.transmittance);
    this._releaseTexture(medium.multipleScattering);
  }
  /**
   * @returns No value; retire every remaining owned parent through the existing frame boundary. Pending prepare cleanup can safely settle afterwards.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (const medium of this._owned) {
      this.releaseMedium(medium);
    }
  }
  /**
   * @private Admit fixed native extents at creation, never on each row dispatch; only shortening admitted row ranges is allowed later.
   */
  private _create(name: string, width: number, height: number): AtmosphereLutTexture {
    const limit = this.backend.device.limits;
    if (
      width > limit.maxTextureDimension2D ||
      height > limit.maxTextureDimension2D ||
      Math.ceil(width / 8) > limit.maxComputeWorkgroupsPerDimension ||
      Math.ceil(height / 8) > limit.maxComputeWorkgroupsPerDimension
    ) {
      throw new RangeError("Atmosphere LUT extent exceeds this device's native limits.");
    }
    const texture = this.backend.createTextureResource({
      label: `MapZeta atmosphere ${name}`,
      size: { width, height },
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    try {
      const view = this.backend.createTextureView(texture);
      const record = { texture, view, width, height, references: 1 };
      this._textures.add(record);
      return record;
    } catch (error) {
      this.backend.releaseTextureResource(texture);
      throw error;
    }
  }
  /**
   * @private References only join the current/candidate T lease; removal during owner teardown makes late async cleanup idempotent.
   */
  private _releaseTexture(texture: AtmosphereLutTexture): void {
    if (!this._textures.has(texture)) {
      return;
    }
    if (--texture.references === 0) {
      this._textures.delete(texture);
      if (!this.backend.destroyed) {
        this.backend.releaseTextureResource(texture.texture);
      }
    }
  }
  /**
   * @private Device-generation and destroyed ownership can change while native setup awaits; no field/schema validation occurs here.
   */
  private _active(): void {
    if (this._destroyed || this.backend.destroyed || this.backend.deviceGeneration !== this._generation) {
      throw new Error('Atmosphere LUT resources are destroyed or generation-stale.');
    }
  }
}
