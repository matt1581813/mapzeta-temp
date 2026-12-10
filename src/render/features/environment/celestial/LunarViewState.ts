// Physical lunar view capture adapted from accepted Cesium MoonRenderer (Apache-2.0).
import { Cartesian3, Ellipsoid, Matrix3 } from '@cesium/core';
import { SCENE_COLOR_SCALE } from '../../../../shared/color/SceneColorEncoding.js';
import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import type { NaturalLightInput } from '../lighting/NaturalLightingState.js';
import { CelestialViewRays } from './CelestialViewRays.js';
import type { CelestialCaptureView } from './CelestialViewRays.js';

export interface LunarCelestialInput {
  readonly moonPositionWC: Readonly<Cartesian3>;
  readonly sunPositionWC: Readonly<Cartesian3>;
  readonly moonFixedToWorld: Matrix3;
}
export interface LunarViewValues {
  readonly rayRight: readonly number[];
  readonly rayUp: readonly number[];
  readonly rayForward: readonly number[];
  readonly observerScaled: readonly number[];
  readonly inverseRadii: readonly number[];
  readonly moonOrigin: readonly number[];
  readonly moonRight: readonly number[];
  readonly moonUp: readonly number[];
  readonly moonForward: readonly number[];
  readonly lightDirection: readonly number[];
  readonly lightColor: readonly number[];
  readonly geodeticScale: readonly number[];
}
type MutableValues = { -readonly [Key in keyof LunarViewValues]: number[] };
const reflectance = 0.12;
const defaultLuminance = (100000 * reflectance) / Math.PI;

/** Numeric lunar coordinate/phase owner, independent of texture loading, material preparation and GPU submission. */
export class LunarViewState {
  readonly parameters = Object.freeze({ reflectance });
  private readonly _rays = new CelestialViewRays();
  private readonly _rotation = new Matrix3();
  private readonly _origin = new Cartesian3();
  private readonly _light = new Cartesian3();
  private readonly _overrideDirection = new Cartesian3();
  private _hasOverrideDirection = false;
  private _storedRadiance = defaultLuminance * SCENE_COLOR_SCALE;
  private readonly _right = new Cartesian3();
  private readonly _up = new Cartesian3();
  private readonly _forward = new Cartesian3();
  private readonly _scaledRadii = new Cartesian3();
  private _destroyed = false;
  private readonly _values: MutableValues = {
    rayRight: [0, 0, 0, 0],
    rayUp: [0, 0, 0, 0],
    rayForward: [0, 0, 0, 0],
    observerScaled: [0, 0, 0, 0],
    inverseRadii: [0, 0, 0, 0],
    moonOrigin: [0, 0, 0, 0],
    moonRight: [0, 0, 0, 0],
    moonUp: [0, 0, 0, 0],
    moonForward: [0, 0, 0, 0],
    lightDirection: [0, 0, 0, this._storedRadiance],
    lightColor: [1, 1, 1, 0],
    geodeticScale: [1, 1, 1, 0],
  };
  /**
   * @param ellipsoid Actual admitted lunar radii; the same owner retains their identity until recreation.
   */
  constructor(private readonly _ellipsoid: Ellipsoid = Ellipsoid.MOON) {
    const radii = _ellipsoid.radii;
    Cartesian3.clone(radii, this._scaledRadii);
    _vector(this._values.geodeticScale, radii.x / radii.x, radii.x / radii.y, radii.x / radii.z, 0);
  }
  /**
   * @returns Original reflected sunlight cd/m² at unit albedo.
   */
  get maximumLuminance(): number {
    return defaultLuminance;
  }
  /**
   * @param light Optional original Scene source; undefined retains physical solar illumination of the moon.
   * @returns Maximum reflected linear channel, honoring explicit0lux.
   */
  getMaximumLuminance(light?: NaturalLightInput): number {
    if (light === undefined) {
      return this.maximumLuminance;
    }
    return (
      (((light.illuminanceLux ?? light.intensity * 50000) * this.parameters.reflectance) / Math.PI) *
      Math.max(light.color.red, light.color.green, light.color.blue)
    );
  }
  /** Capture detached lunar uniforms for explicit callers, preserving original projection/storage/lifetime admission.
   * @param view Retainable perspective view/projection snapshot.
   * @param celestial Real lunar/solar ECEF positions and IAU lunar surface orientation.
   * @param earth Optional visible opaque globe.
   * @param preExposure Positive independently prepared lunar storage multiplier.
   * @param sceneLight Optional ground source when lunar onlySunLighting is false.
   * @returns Immutable192-byte numeric values; normal frame consumers use updateFrame instead.
   * @throws Error for retired/unsupported view, or RangeError for unsafe lunar storage.
   */
  capture(
    view: CelestialCaptureView,
    celestial: LunarCelestialInput,
    earth: Ellipsoid | undefined,
    preExposure: number,
    sceneLight?: NaturalLightInput
  ): LunarViewValues {
    if (this._destroyed) {
      throw new Error('Lunar view owner is destroyed.');
    }
    if (view.convention !== 'reverse-z-infinite-perspective') {
      throw new Error('Moon requires perspective Reverse-Z.');
    }
    this._setStorage(preExposure, sceneLight);
    this._rays.capture(view);
    this._write(celestial, earth);
    const values = this._values;
    return Object.freeze({
      rayRight: Object.freeze(values.rayRight.slice()),
      rayUp: Object.freeze(values.rayUp.slice()),
      rayForward: Object.freeze(values.rayForward.slice()),
      observerScaled: Object.freeze(values.observerScaled.slice()),
      inverseRadii: Object.freeze(values.inverseRadii.slice()),
      moonOrigin: Object.freeze(values.moonOrigin.slice()),
      moonRight: Object.freeze(values.moonRight.slice()),
      moonUp: Object.freeze(values.moonUp.slice()),
      moonForward: Object.freeze(values.moonForward.slice()),
      lightDirection: Object.freeze(values.lightDirection.slice()),
      lightColor: Object.freeze(values.lightColor.slice()),
      geodeticScale: Object.freeze(values.geodeticScale.slice()),
    });
  }
  /** Update the original lunar solve in reusable storage after actual view/celestial changes.
   * @internal
   * @param view Synchronous Camera FrameView with authoritative ECEF observer and inverse matrix.
   * @param celestial Real current ephemeris and lunar orientation.
   * @param earth Actual visible opaque globe, if any.
   * @returns Same borrowed twelve-vector workspace; no repeated validation, cloning or serialization.
   */
  updateFrame(
    view: FrameView,
    celestial: LunarCelestialInput,
    earth: Ellipsoid | undefined
  ): LunarViewValues {
    this._rays.updateFrame(view);
    this._write(celestial, earth);
    return this._values;
  }
  /** Prepare actual new lunar source/storage data at its configuration boundary.
   * @param preExposure New independently derived lunar scale.
   * @param sceneLight Optional original Scene light; omission uses physical astronomical sunlight.
   * @returns No value; direction/color/storage are copied once into retained numeric storage.
   * @throws Error after retirement, or RangeError for unsafe half-float storage.
   */
  configureStorage(preExposure: number, sceneLight?: NaturalLightInput): void {
    if (this._destroyed) {
      throw new Error('Lunar view owner is destroyed.');
    }
    this._setStorage(preExposure, sceneLight);
  }
  /**
   * @param scale Finite positive visual radius multiplier. Geodetic aspect ratios cancel the common scale.
   */
  configureScale(scale: number): void {
    if (!Number.isFinite(scale) || scale <= 0) {
      throw new RangeError('Lunar radius scale must be finite and positive.');
    }
    Cartesian3.multiplyByScalar(this._ellipsoid.radii, scale, this._scaledRadii);
  }
  /**
   * @returns Borrowed fixed numeric source for a prepared native parameter binding.
   */
  get frame(): LunarViewValues {
    return this._values;
  }
  /**
   * @private Admission/photometry run only for explicit capture or actual new configuration, never in frame geometry.
   */
  private _setStorage(preExposure: number, sceneLight: NaturalLightInput | undefined): void {
    const lux =
      sceneLight === undefined ? 100000 : (sceneLight.illuminanceLux ?? sceneLight.intensity * 50000);
    const stored = ((lux * this.parameters.reflectance) / Math.PI) * SCENE_COLOR_SCALE * preExposure;
    if (
      !Number.isFinite(stored) ||
      stored < 0 ||
      this.getMaximumLuminance(sceneLight) * SCENE_COLOR_SCALE * preExposure > 32752.01 ||
      Math.fround(preExposure) <= 0
    ) {
      throw new RangeError('Unsafe lunar pre-exposure.');
    }
    this._storedRadiance = stored;
    this._values.lightDirection[3] = stored;
    this._hasOverrideDirection = sceneLight?.direction !== undefined;
    if (this._hasOverrideDirection) {
      Cartesian3.clone(sceneLight!.direction!, this._overrideDirection);
    }
    _vector(
      this._values.lightColor,
      sceneLight?.color.red ?? 1,
      sceneLight?.color.green ?? 1,
      sceneLight?.color.blue ?? 1,
      0
    );
  }
  /**
   * @returns No value; a retired numeric owner rejects later explicit captures.
   */
  destroy(): void {
    this._destroyed = true;
  }
  /**
   * @private Preserve original inverse-radii lunar coordinate solve, orientation, emissive direction and photometric order using existing vectors.
   */
  private _write(celestial: LunarCelestialInput, earth: Ellipsoid | undefined): void {
    const rays = this._rays;
    const radii = this._scaledRadii;
    const rotation = Matrix3.transpose(celestial.moonFixedToWorld, this._rotation);
    const values = this._values;
    const inverse = earth?.oneOverRadii ?? Cartesian3.ZERO;
    const origin = Cartesian3.subtract(rays.observer, celestial.moonPositionWC, this._origin);
    Matrix3.multiplyByVector(rotation, origin, origin);
    Cartesian3.divideComponents(origin, radii, origin);
    const light = this._hasOverrideDirection
      ? Cartesian3.negate(this._overrideDirection, this._light)
      : Cartesian3.subtract(celestial.sunPositionWC, celestial.moonPositionWC, this._light);
    Matrix3.multiplyByVector(rotation, light, light);
    Cartesian3.normalize(light, light);
    const forward = Matrix3.multiplyByVector(rotation, rays.forward, this._forward);
    const right = Matrix3.multiplyByVector(rotation, rays.right, this._right);
    const up = Matrix3.multiplyByVector(rotation, rays.up, this._up);
    Cartesian3.divideComponents(forward, radii, forward);
    Cartesian3.divideComponents(right, radii, right);
    Cartesian3.divideComponents(up, radii, up);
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
    _vector(values.moonOrigin, origin.x, origin.y, origin.z, 0);
    _vector(values.moonRight, right.x, right.y, right.z, 0);
    _vector(values.moonUp, up.x, up.y, up.z, 0);
    _vector(values.moonForward, forward.x, forward.y, forward.z, 0);
    _vector(values.lightDirection, light.x, light.y, light.z, this._storedRadiance);
  }
}
/**
 * @private Preserve stable lunar vec4 identities while updating the actual changed numeric inputs.
 */
function _vector(target: number[], x: number, y: number, z: number, w: number): void {
  target[0] = x;
  target[1] = y;
  target[2] = z;
  target[3] = w;
}
