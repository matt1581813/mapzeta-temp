// Scene-owned celestial update/lazy lunar orientation adapted from accepted Cesium (Apache-2.0).
import { Cartesian3, JulianDate, Matrix3 } from '@cesium/core';
import { Simon1994PlanetaryPositions as PlanetaryPositions } from '@cesium/core';
import { IauOrientationAxes } from '@cesium/core';
import { computeTemeToPseudoFixedMatrix } from '@cesium/core';

/** Actual central-body rotation writes into the supplied reusable matrix; a later precision-data provider may change it even at frozen time. */
export type CelestialRotation = (time: JulianDate, result: Matrix3) => Matrix3;
/** Camera-independent real Sun/Moon ephemeris. Returned vectors are borrowed and remain owned by this Scene. */
export class NaturalCelestialState {
  readonly sunPositionWC = new Cartesian3();
  readonly moonPositionWC = new Cartesian3();
  readonly sunDirectionWC = new Cartesian3();
  readonly moonDirectionWC = new Cartesian3();
  revision = 0;
  private readonly _transform = new Matrix3();
  private readonly _nextTransform = new Matrix3();
  private readonly _axes = new IauOrientationAxes();
  private readonly _sunInertial = new Cartesian3();
  private readonly _moonInertial = new Cartesian3();
  private readonly _moonFixedToInertial = new Matrix3();
  private readonly _moonFixedToWorld = new Matrix3();
  private _time: JulianDate | undefined;
  private _moonOrientationRevision = -1;
  /**
   * @param rotation Original no-XYS-data TEME fallback by default; injected precision provider has the same result-write contract.
   */
  constructor(private readonly _rotation: CelestialRotation = computeTemeToPseudoFixedMatrix) {}
  /** Update for a real time or central-body transform change, retaining all stable vectors/matrices.
   * @param time Actual Scene TAI time; camera movement does not enter this dependency.
   * @returns Whether physical world-space celestial inputs changed.
   */
  update(time: JulianDate): boolean {
    this._rotation(time, this._nextTransform);
    const changed = !JulianDate.equals(time, this._time);
    if (!changed && Matrix3.equals(this._transform, this._nextTransform)) {
      return false;
    }
    if (changed) {
      PlanetaryPositions.computeSunPositionInEarthInertialFrame(time, this._sunInertial);
      PlanetaryPositions.computeMoonPositionInEarthInertialFrame(time, this._moonInertial);
    }
    Matrix3.clone(this._nextTransform, this._transform);
    Matrix3.multiplyByVector(this._transform, this._sunInertial, this.sunPositionWC);
    Matrix3.multiplyByVector(this._transform, this._moonInertial, this.moonPositionWC);
    Cartesian3.normalize(this.sunPositionWC, this.sunDirectionWC);
    Cartesian3.normalize(this.moonPositionWC, this.moonDirectionWC);
    this._time = JulianDate.clone(time, this._time);
    this.revision++;
    return true;
  }
  /** Lazily evaluate original lunar surface orientation only for an actual lunar display consumer. */
  get moonFixedToWorld(): Matrix3 {
    if (this._time === undefined) {
      throw new Error('Update celestial state before reading lunar orientation.');
    }
    if (this._moonOrientationRevision !== this.revision) {
      this._axes.evaluate(this._time, this._moonFixedToInertial);
      Matrix3.transpose(this._moonFixedToInertial, this._moonFixedToInertial);
      Matrix3.multiply(this._transform, this._moonFixedToInertial, this._moonFixedToWorld);
      this._moonOrientationRevision = this.revision;
    }
    return this._moonFixedToWorld;
  }
}
