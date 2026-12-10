// Physical solar disk capture adapted from accepted Cesium SunRenderer (Apache-2.0).
import { Cartesian3, Math as CesiumMath } from '@cesium/core';
import type { Ellipsoid } from '@cesium/core';
import { SCENE_COLOR_SCALE } from '../../../../shared/color/SceneColorEncoding.js';
import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import { CelestialViewRays } from './CelestialViewRays.js';
import type { CelestialCaptureView } from './CelestialViewRays.js';

export interface SolarViewValues {
  readonly rayRight: readonly number[];
  readonly rayUp: readonly number[];
  readonly rayForward: readonly number[];
  readonly observerScaled: readonly number[];
  readonly inverseRadii: readonly number[];
  readonly directionCosRadius: readonly number[];
  readonly radianceScale: readonly number[];
}
export interface SolarView {
  readonly angularRadius: number;
  readonly values: SolarViewValues;
}
type MutableValues = { -readonly [Key in keyof SolarViewValues]: number[] };
export const SOLAR_LUMINANCE = 100000 / (Math.PI * (CesiumMath.SOLAR_RADIUS / 149597870700) ** 2);

/** Pure numeric solar owner; stable physical parameters never acquire a material identity per camera change. */
export class SolarViewState {
  readonly parameters = Object.freeze({ luminance: SOLAR_LUMINANCE });
  private readonly _rays = new CelestialViewRays();
  private readonly _direction = new Cartesian3();
  private _destroyed = false;
  private _radiusScale = 1;
  private readonly _values: MutableValues = {
    rayRight: [0, 0, 0, 0],
    rayUp: [0, 0, 0, 0],
    rayForward: [0, 0, 0, 0],
    observerScaled: [0, 0, 0, 0],
    inverseRadii: [0, 0, 0, 0],
    directionCosRadius: [0, 0, 0, 0],
    radianceScale: [
      SOLAR_LUMINANCE * SCENE_COLOR_SCALE,
      SOLAR_LUMINANCE * SCENE_COLOR_SCALE,
      SOLAR_LUMINANCE * SCENE_COLOR_SCALE,
      1,
    ],
  };
  private readonly _frame = { angularRadius: 0, values: this._values };
  /**
   * @returns Original calibrated solar cd/m², independently of the ground Scene light.
   */
  get maximumLuminance(): number {
    return this.parameters.luminance;
  }
  /** Explicit retainable capture at the numeric API boundary.
   * @param view Admitted perspective view/projection snapshot.
   * @param celestial Actual Sun position in ECEF metres.
   * @param earth Optional visible opaque globe ellipsoid.
   * @param preExposure Independently prepared positive solar storage scale.
   * @returns Immutable detached solar input; only explicit callers pay snapshot allocation.
   * @throws Error for destroyed/unsupported view, or RangeError for unsafe storage/body geometry.
   */
  capture(
    view: CelestialCaptureView,
    celestial: { readonly sunPositionWC: Readonly<Cartesian3> },
    earth: Ellipsoid | undefined,
    preExposure: number
  ): SolarView {
    if (this._destroyed) {
      throw new Error('Solar view owner is destroyed.');
    }
    if (view.convention !== 'reverse-z-infinite-perspective') {
      throw new Error('Solar disk requires perspective Reverse-Z.');
    }
    this._setStorage(preExposure);
    this._rays.capture(view);
    this._write(celestial, earth);
    const values = this._values;
    return Object.freeze({
      angularRadius: this._frame.angularRadius,
      values: Object.freeze({
        rayRight: Object.freeze(values.rayRight.slice()),
        rayUp: Object.freeze(values.rayUp.slice()),
        rayForward: Object.freeze(values.rayForward.slice()),
        observerScaled: Object.freeze(values.observerScaled.slice()),
        inverseRadii: Object.freeze(values.inverseRadii.slice()),
        directionCosRadius: Object.freeze(values.directionCosRadius.slice()),
        radianceScale: Object.freeze(values.radianceScale.slice()),
      }),
    });
  }
  /** Update the private reusable frame workspace after real view/celestial changes, using already admitted storage settings.
   * @internal
   * @param view Actual Camera FrameView, borrowed synchronously.
   * @param celestial Current real Sun ECEF position.
   * @param earth Actual visible opaque globe, if any.
   * @returns Same borrowed numeric frame on every update; no clone, key, parameter validation or snapshot allocation.
   */
  updateFrame(
    view: FrameView,
    celestial: { readonly sunPositionWC: Readonly<Cartesian3> },
    earth: Ellipsoid | undefined
  ): SolarView {
    this._rays.updateFrame(view);
    this._write(celestial, earth);
    return this._frame;
  }
  /** Prepare new solar storage only at its actual configuration boundary.
   * @param preExposure New independent solar scale.
   * @returns No value; existing uniform storage is updated atomically after validation.
   * @throws Error after retirement, or RangeError for unsafe half-float storage.
   */
  configureStorage(preExposure: number): void {
    if (this._destroyed) {
      throw new Error('Solar view owner is destroyed.');
    }
    this._setStorage(preExposure);
  }
  /**
   * @param scale Finite positive visual angular-radius multiplier. Surface radiance is independent of disk size.
   */
  configureScale(scale: number): void {
    if (!Number.isFinite(scale) || scale <= 0) {
      throw new RangeError('Solar radius scale must be finite and positive.');
    }
    this._radiusScale = scale;
  }
  /**
   * @returns Borrowed fixed numeric source for one prepared native binding; geometry is written before its first real draw.
   */
  get frame(): SolarView {
    return this._frame;
  }
  /**
   * @private Public capture/configuration share admission; internal frame updates never invoke it.
   */
  private _setStorage(preExposure: number): void {
    const stored = SOLAR_LUMINANCE * SCENE_COLOR_SCALE * preExposure;
    if (
      !Number.isFinite(preExposure) ||
      Math.fround(preExposure) <= 0 ||
      !Number.isFinite(stored) ||
      stored > 32752.01
    ) {
      throw new RangeError('Solar disk requires safe independent pre-exposure.');
    }
    // The original shader multiplies constant RGB radiance by w once. Scaling RGB here as well would square pre-exposure and darken EV30 to black.
    this._values.radianceScale[3] = preExposure;
  }
  /**
   * @returns No value; explicit capture can no longer use a retired numeric owner.
   */
  destroy(): void {
    this._destroyed = true;
  }
  /**
   * @private Rewrite original seven vec4 values in-place; actual renderer owns view/physical revision gating.
   */
  private _write(
    celestial: { readonly sunPositionWC: Readonly<Cartesian3> },
    earth: Ellipsoid | undefined
  ): void {
    const rays = this._rays;
    const values = this._values;
    const inverse = earth?.oneOverRadii ?? Cartesian3.ZERO;
    Cartesian3.subtract(celestial.sunPositionWC, rays.observer, this._direction);
    const distance = Cartesian3.magnitude(this._direction);
    const radius = CesiumMath.SOLAR_RADIUS * this._radiusScale;
    // The observer can enter the scaled body. Keep the solve inside the asin domain.
    if (!Number.isFinite(distance) || distance <= radius) {
      throw new RangeError('Celestial observer must be outside the body.');
    }
    Cartesian3.divideByScalar(this._direction, distance, this._direction);
    this._frame.angularRadius = Math.asin(radius / distance);
    _vector(values.rayRight, rays.right.x, rays.right.y, rays.right.z, 0);
    _vector(values.rayUp, rays.up.x, rays.up.y, rays.up.z, 0);
    _vector(values.rayForward, rays.forward.x, rays.forward.y, rays.forward.z, 0);
    _vector(
      values.observerScaled,
      rays.observer.x * inverse.x,
      rays.observer.y * inverse.y,
      rays.observer.z * inverse.z,
      0
    );
    _vector(values.inverseRadii, inverse.x, inverse.y, inverse.z, 0);
    _vector(
      values.directionCosRadius,
      this._direction.x,
      this._direction.y,
      this._direction.z,
      Math.cos(this._frame.angularRadius)
    );
  }
}
/**
 * @private Reuse each solar uniform vector's original storage and preserve the original scalar order.
 */
function _vector(target: number[], x: number, y: number, z: number, w: number): void {
  target[0] = x;
  target[1] = y;
  target[2] = z;
  target[3] = w;
}
