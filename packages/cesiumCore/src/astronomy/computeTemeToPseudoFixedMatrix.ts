// Exact TEME fallback from accepted Cesium Transforms (Apache-2.0). UT1 is approximated by UTC, including original leap-second handling.
import { defined, JulianDate, Math as CesiumMath, Matrix3, TimeConstants } from '../../upstream/index.js';
const gmstConstant0 = 6 * 3600 + 41 * 60 + 50.54841;
const gmstConstant1 = 8640184.812866;
const gmstConstant2 = 0.093104;
const gmstConstant3 = -6.2e-6;
const rateCoef = 1.1772758384668e-19;
const wgs84WRPrecessing = 7.2921158553e-5;
const twoPiOverSecondsInDay = CesiumMath.TWO_PI / 86400.0;

let dateInUtc = new JulianDate();
/** Compute the original Earth TEME-to-pseudo-fixed rotation.
 * @param date Actual TAI Scene time.
 * @param result Optional reusable matrix.
 * @returns Original GMST rotation; this is not loaded EOP/XYS precision ICRF.
 */
export function computeTemeToPseudoFixedMatrix(date: JulianDate, result?: Matrix3): Matrix3 {
  // GMST is actually computed using UT1.  We're using UTC as an approximation of UT1.
  // We do not want to use the function like convertTaiToUtc in JulianDate because
  // we explicitly do not want to fail when inside the leap second.

  dateInUtc = JulianDate.addSeconds(date, -JulianDate.computeTaiMinusUtc(date), dateInUtc);
  const utcDayNumber = dateInUtc.dayNumber;
  const utcSecondsIntoDay = dateInUtc.secondsOfDay;

  let t;
  const diffDays = utcDayNumber - 2451545;
  if (utcSecondsIntoDay >= 43200.0) {
    t = (diffDays + 0.5) / TimeConstants.DAYS_PER_JULIAN_CENTURY;
  } else {
    t = (diffDays - 0.5) / TimeConstants.DAYS_PER_JULIAN_CENTURY;
  }

  const gmst0 = gmstConstant0 + t * (gmstConstant1 + t * (gmstConstant2 + t * gmstConstant3));
  const angle = (gmst0 * twoPiOverSecondsInDay) % CesiumMath.TWO_PI;
  const ratio = wgs84WRPrecessing + rateCoef * (utcDayNumber - 2451545.5);
  const secondsSinceMidnight =
    (utcSecondsIntoDay + TimeConstants.SECONDS_PER_DAY * 0.5) % TimeConstants.SECONDS_PER_DAY;
  const gha = angle + ratio * secondsSinceMidnight;
  const cosGha = Math.cos(gha);
  const sinGha = Math.sin(gha);

  if (!defined(result)) {
    return new Matrix3(cosGha, sinGha, 0.0, -sinGha, cosGha, 0.0, 0.0, 0.0, 1.0);
  }
  // Core declares read-only indices; this existing caller-owned result is writable.
  const writable = result as { -readonly [Key in keyof Matrix3]: Matrix3[Key] };
  writable[0] = cosGha;
  writable[1] = -sinGha;
  writable[2] = 0.0;
  writable[3] = sinGha;
  writable[4] = cosGha;
  writable[5] = 0.0;
  writable[6] = 0.0;
  writable[7] = 0.0;
  writable[8] = 1.0;
  return result;
}
