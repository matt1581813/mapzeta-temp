import { JulianDate, Matrix3 } from '../../upstream/index.js';
/** Compute the original Earth TEME-to-pseudo-fixed rotation.
 * @param date Actual TAI Scene time.
 * @param result Optional reusable matrix.
 * @returns Original GMST rotation; this is not loaded EOP/XYS precision ICRF.
 */
export declare function computeTemeToPseudoFixedMatrix(date: JulianDate, result?: Matrix3): Matrix3;
