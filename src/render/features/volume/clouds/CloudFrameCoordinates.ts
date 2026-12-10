import type { Cartesian3 } from '@cesium/core';
import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import type { CloudParameters } from './CloudParameters.js';

/** Retained Scene coordinate workspace. P=B*ECEF is globally fixed mapped metres,
 * not geodetic height or altitude above terrain. GPU never reconstructs fine
 * fields from a single Earth-sized f32 position.
 * ABI nine vec4: B-high/R-high, camera ECEF high/height, low/radius, normal,
 * shape phase, detail phase, shape repeat, detail repeat, B-low/R-low.
 */
export class CloudFrameCoordinates {
  readonly packed = new Float32Array(36);
  readonly mappedObserver = new Float64Array(3);
  readonly inverseProjection = new Float64Array(16);
  readonly inverseViewRotation = new Float64Array(16);
  revision = 0;
  positionRevision = 0;
  private readonly _radii = new Float64Array(3);
  private readonly _ecef = new Float64Array([NaN, NaN, NaN]);
  private _radius = 0;
  private _parameters: CloudParameters | undefined;
  private _dirty = true;
  private _viewRevision = -1;
  private _projectionRevision = -1;

  /** Admit actual changed ellipsoid/medium configuration outside frame encoding.
   * @param radii Positive ECEF ellipsoid radii in metres.
   * @param radius Accepted atmosphere bottom radius in mapped metres.
   * @param parameters Captured immutable cloud repeat/offset ABI.
   * @returns Whether coordinate dependencies changed.
   * @throws TypeError For unsupported external dimensions at this boundary.
   */
  configure(radii: Readonly<Cartesian3>, radius: number, parameters: CloudParameters): boolean {
    if (
      this._radii[0] === radii.x &&
      this._radii[1] === radii.y &&
      this._radii[2] === radii.z &&
      this._radius === radius &&
      this._parameters === parameters
    ) {
      return false;
    }
    if (
      !Number.isFinite(radius) ||
      radius <= 0 ||
      !Number.isFinite(radii.x) ||
      !Number.isFinite(radii.y) ||
      !Number.isFinite(radii.z) ||
      radii.x <= 0 ||
      radii.y <= 0 ||
      radii.z <= 0
    ) {
      throw new TypeError('Cloud radii must be finite positive metres.');
    }
    this._radii[0] = radii.x;
    this._radii[1] = radii.y;
    this._radii[2] = radii.z;
    this._radius = radius;
    this._parameters = parameters;
    this._dirty = true;
    return true;
  }
  /** Capture authoritative borrowed Camera values; stable calls reuse every container.
   * @param view Already admitted actual FrameView, synchronous loan only.
   * @returns True for actual position/configuration/rotation/projection change.
   */
  update(view: FrameView): boolean {
    const p = view.positionWC;
    const position = this._dirty || p.x !== this._ecef[0] || p.y !== this._ecef[1] || p.z !== this._ecef[2];
    if (position) {
      this._ecef[0] = p.x;
      this._ecef[1] = p.y;
      this._ecef[2] = p.z;
      const a = this.packed;
      const cloud = this._parameters!.packed;
      for (let i = 0; i < 3; i++) {
        const scale = this._radius / this._radii[i]!;
        a[i] = scale;
        a[32 + i] = scale - a[i]!;
        a[4 + i] = view.positionHigh[i]!;
        a[8 + i] = view.positionLow[i]!;
        const mapped = this._ecef[i]! * scale;
        this.mappedObserver[i] = mapped;
        a[24 + i] = cloud[52 + i]!;
        a[28 + i] = cloud[60 + i]!;
        const shape = mapped * a[24 + i]! + Math.fround(cloud[56 + i]!);
        const detail = mapped * a[28 + i]! + Math.fround(cloud[64 + i]!);
        a[16 + i] = shape - Math.floor(shape);
        a[20 + i] = detail - Math.floor(detail);
      }
      const radius = Math.hypot(...this.mappedObserver);
      a[3] = this._radius;
      a[35] = this._radius - a[3]!;
      a[7] = radius - this._radius;
      a[11] = radius;
      for (let i = 0; i < 3; i++) {
        a[12 + i] = this.mappedObserver[i]! / radius;
      }
      this.positionRevision++;
      this._dirty = false;
    }
    const matrices =
      this._viewRevision !== view.viewRevision || this._projectionRevision !== view.projectionRevision;
    if (matrices) {
      for (let i = 0; i < 16; i++) {
        this.inverseProjection[i] = view.inverseProjection[i]!;
        this.inverseViewRotation[i] = view.inverseViewMatrix[i]!;
      }
      this.inverseViewRotation[12] = this.inverseViewRotation[13] = this.inverseViewRotation[14] = 0;
      this._viewRevision = view.viewRevision;
      this._projectionRevision = view.projectionRevision;
    }
    if (position || matrices) {
      this.revision++;
      return true;
    }
    return false;
  }
  /** Map one admitted ECEF unit direction; w is mapped metres per ECEF metre.
   * @param direction Towards-source or camera-ray unit direction, no sign change.
   * @param result Caller-owned four numerical lanes.
   * @returns The same result with normalized mapped direction xyz and k in w.
   */
  mapDirection(direction: ArrayLike<number>, result: Float64Array | Float32Array): typeof result {
    let length = 0;
    for (let i = 0; i < 3; i++) {
      const v = (direction[i]! * this._radius) / this._radii[i]!;
      result[i] = v;
      length += v * v;
    }
    length = Math.sqrt(length);
    for (let i = 0; i < 3; i++) {
      result[i] = result[i]! / length;
    }
    result[3] = length;
    return result;
  }
}
