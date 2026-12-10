// Lunar-axis math adapted from the accepted Cesium IauOrientationAxes (Apache-2.0).
import { Cartesian3, JulianDate, Math as CesiumMath, Matrix3, Quaternion } from '../../upstream/index.js';
import Iau2000Orientation from './Iau2000Orientation.js';
import type { IauOrientationParameters } from './Iau2000Orientation.js';
type OrientationComputer = (date: JulianDate) => IauOrientationParameters;
const xAxisScratch = new Cartesian3();
const yAxisScratch = new Cartesian3();
const zAxisScratch = new Cartesian3();
const rotMtxScratch = new Matrix3();
const quatScratch = new Quaternion();

/** Original IAU lunar orientation axes. Optional result storage avoids allocating the matrix. */
export default class IauOrientationAxes {
  private readonly _computeFunction: OrientationComputer;
  /**
   * @param computeFunction Original date-to-orientation port; absent uses IAU2000 Moon parameters.
   */
  constructor(computeFunction: OrientationComputer = Iau2000Orientation.ComputeMoon) {
    this._computeFunction = computeFunction;
  }
  /** Evaluate the original ICRF-to-body-fixed attitude without taking ownership of Scene time.
   * @param date TAI time; absent retains the original JulianDate.now convenience.
   * @param result Optional caller-owned reusable output matrix.
   * @returns Original composed attitude.
   */
  evaluate(date: JulianDate = JulianDate.now(), result?: Matrix3): Matrix3 {
    const alphaDeltaW = this._computeFunction(date);
    const precMtx = _computeRotationMatrix(alphaDeltaW.rightAscension, alphaDeltaW.declination, result);
    const rot = CesiumMath.zeroToTwoPi(alphaDeltaW.rotation);
    const quat = Quaternion.fromAxisAngle(Cartesian3.UNIT_Z, rot, quatScratch);
    const rotMtx = Matrix3.fromQuaternion(Quaternion.conjugate(quat, quat), rotMtxScratch);
    return Matrix3.multiply(rotMtx, precMtx, precMtx);
  }
}
/**
 * @private Construct the original pole/right-ascension basis, preserving component order and shared scratch ownership.
 */
function _computeRotationMatrix(alpha: number, delta: number, result = new Matrix3()): Matrix3 {
  const xAxis = xAxisScratch;
  xAxis.x = Math.cos(alpha + CesiumMath.PI_OVER_TWO);
  xAxis.y = Math.sin(alpha + CesiumMath.PI_OVER_TWO);
  xAxis.z = 0;
  const cosDec = Math.cos(delta);
  const zAxis = zAxisScratch;
  zAxis.x = cosDec * Math.cos(alpha);
  zAxis.y = cosDec * Math.sin(alpha);
  zAxis.z = Math.sin(delta);
  const writable = result as { -readonly [Key in keyof Matrix3]: Matrix3[Key] };
  const yAxis = Cartesian3.cross(zAxis, xAxis, yAxisScratch);
  writable[0] = xAxis.x;
  writable[1] = yAxis.x;
  writable[2] = zAxis.x;
  writable[3] = xAxis.y;
  writable[4] = yAxis.y;
  writable[5] = zAxis.y;
  writable[6] = xAxis.z;
  writable[7] = yAxis.z;
  writable[8] = zAxis.z;
  return result;
}
