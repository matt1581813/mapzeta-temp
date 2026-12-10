// Original Cesium ICRF/ITRF rotation equations (Apache-2.0).
import { DeveloperError, JulianDate, Matrix3, Math as CesiumMath } from '../../upstream/index.js';
import { EarthOrientationParameters } from './EarthOrientationParameters.js';
import type { EarthOrientationProvider } from './EarthOrientationParameters.js';
import { EarthOrientationParametersSample } from './EarthOrientationParametersSample.js';
import { Iau2006XysSample } from './Iau2006XysSample.js';
import type { Iau2006XysData } from './Iau2006XysData.js';

// Pinned core exposes readonly indices, but these Matrix3 instances are exclusively owned writable scratch.
type WritableMatrix3 = { -readonly [Key in keyof Matrix3]: Matrix3[Key] };

/** Per-consumer precise Earth transform,independent of fixed ENU/HPR and the global Cesium compatibility shell. */
export class IcrfFixedTransforms {
  iau2006XysData: Iau2006XysData;
  earthOrientationParameters: EarthOrientationProvider;
  private readonly _xys = new Iau2006XysSample();
  private readonly _eop = new EarthOrientationParametersSample();
  private readonly _rotation1 = new Matrix3() as WritableMatrix3;
  private readonly _rotation2 = new Matrix3() as WritableMatrix3;
  /**
   * @param options Actual XYS owner and optional observed EOP provider; absent EOP preserves the explicitly named original zero model.
   * @returns Owner retaining four fixed numeric workspaces,no IO or GPU work.
   */
  constructor(options: {
    readonly iau2006XysData: Iau2006XysData;
    readonly earthOrientationParameters?: EarthOrientationProvider;
  }) {
    this.iau2006XysData = options.iau2006XysData;
    this.earthOrientationParameters = options.earthOrientationParameters ?? EarthOrientationParameters.NONE;
  }
  /** Preload actual table data needed for the original TAI interval.
   * @param interval Start/stop TAI dates; TT conversion uses the original32.184second offset.
   * @returns Native data readiness; failed loading rejects rather than providing an approximate matrix.
   * @throws Actual XYS native/data error.
   */
  preloadIcrfFixed(interval: { readonly start: JulianDate; readonly stop: JulianDate }): Promise<void> {
    return this.iau2006XysData.preload(
      interval.start.dayNumber,
      interval.start.secondsOfDay + 32.184,
      interval.stop.dayNumber,
      interval.stop.secondsOfDay + 32.184
    );
  }
  /** Compute original ICRF/GCRF to ITRF rotation at an explicit public query boundary.
   * @param date TAI JulianDate.
   * @param result Optional existing matrix to reuse.
   * @returns Original rotation,or undefined until actual required EOP/XYS data is available; no TEME fallback is returned.
   * @throws DeveloperError for a missing/invalid date,or actual data-owner failure.
   */
  computeIcrfToFixedMatrix(date: JulianDate, result?: Matrix3): Matrix3 | undefined {
    _date(date);
    const matrix = this._fixedToIcrf(date, result);
    return matrix === undefined ? undefined : Matrix3.transpose(matrix, matrix);
  }
  /** Compute original ITRF to ICRF/GCRF rotation at an explicit public query boundary.
   * @param date TAI JulianDate.
   * @param result Optional existing matrix to reuse.
   * @returns Original rotation,or undefined for unavailable data.
   * @throws DeveloperError for missing/invalid date,or actual data-owner failure.
   */
  computeFixedToIcrfMatrix(date: JulianDate, result?: Matrix3): Matrix3 | undefined {
    _date(date);
    return this._fixedToIcrf(date, result);
  }
  /** Actual Scene-local calculation consumes its admitted Clock date and retained result without rechecking public parameters.
   * @param date Existing actual Scene TAI date.
   * @param result Retained output matrix.
   * @returns Precise original rotation or undefined; missing data is never relabelled as a precise TEME result.
   * @throws Actual retired data-owner error only.
   * @internal
   */
  computeFrameIcrfToFixedMatrix(date: JulianDate, result: Matrix3): Matrix3 | undefined {
    if (this._fixedToIcrf(date, result) === undefined) {
      return undefined;
    }
    return Matrix3.transpose(result, result);
  }
  /**
   * @private Preserve the exact original TT/UT1,ERA,CIP and polar-wander arithmetic using this instance's existing workspaces.
   */
  private _fixedToIcrf(date: JulianDate, result: Matrix3 | undefined): Matrix3 | undefined {
    const eop = this.earthOrientationParameters.compute(date, this._eop);
    if (eop === undefined) {
      return undefined;
    }
    const dayTT = date.dayNumber;
    const secondTT = date.secondsOfDay + 32.184;
    const xys = this.iau2006XysData.computeXysRadians(dayTT, secondTT, this._xys);
    if (xys === undefined) {
      return undefined;
    }
    const x = xys.x + eop.xPoleOffset;
    const y = xys.y + eop.yPoleOffset;
    const a = 1 / (1 + Math.sqrt(1 - x * x - y * y));
    const r1 = this._rotation1;
    const r2 = this._rotation2;
    r1[0] = 1 - a * x * x;
    r1[3] = -a * x * y;
    r1[6] = x;
    r1[1] = -a * x * y;
    r1[4] = 1 - a * y * y;
    r1[7] = y;
    r1[2] = -x;
    r1[5] = -y;
    r1[8] = 1 - a * (x * x + y * y);
    Matrix3.fromRotationZ(-xys.s, r2);
    const matrixQ = Matrix3.multiply(r1, r2, r1);
    const utSeconds = date.secondsOfDay - JulianDate.computeTaiMinusUtc(date) + eop.ut1MinusUtc;
    const daysSinceJ2000 = date.dayNumber - 2451545;
    const fraction = utSeconds / 86400;
    let era = 0.779057273264 + fraction + 0.00273781191135448 * (daysSinceJ2000 + fraction);
    era = (era % 1) * CesiumMath.TWO_PI;
    Matrix3.fromRotationZ(era, r2);
    const pfToIcrf = Matrix3.multiply(matrixQ, r2, r1);
    const cosxp = Math.cos(eop.xPoleWander);
    const cosyp = Math.cos(eop.yPoleWander);
    const sinxp = Math.sin(eop.xPoleWander);
    const sinyp = Math.sin(eop.yPoleWander);
    let ttt = dayTT - 2451545 + secondTT / 86400;
    ttt /= 36525;
    const sp = (-47e-6 * ttt * CesiumMath.RADIANS_PER_DEGREE) / 3600;
    const cossp = Math.cos(sp);
    const sinsp = Math.sin(sp);
    r2[0] = cosxp * cossp;
    r2[1] = cosxp * sinsp;
    r2[2] = sinxp;
    r2[3] = -cosyp * sinsp + sinyp * sinxp * cossp;
    r2[4] = cosyp * cossp + sinyp * sinxp * sinsp;
    r2[5] = -sinyp * cosxp;
    r2[6] = -sinyp * sinsp - cosyp * sinxp * cossp;
    r2[7] = sinyp * cossp - cosyp * sinxp * sinsp;
    r2[8] = cosyp * cosxp;
    return Matrix3.multiply(pfToIcrf, r2, result ?? new Matrix3());
  }
}
/**
 * @private Public date ingress only; real Scene frame consumers use the admitted internal method.
 */
function _date(date: JulianDate): void {
  if (
    date === undefined ||
    date === null ||
    !Number.isFinite(date.dayNumber) ||
    !Number.isFinite(date.secondsOfDay)
  ) {
    throw new DeveloperError('date is required.');
  }
}
