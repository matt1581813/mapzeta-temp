// Cesium EarthOrientationParameters interpolation/UT1/leap-second equations (Apache-2.0).
import { binarySearch, JulianDate, LeapSecond, RuntimeError, TimeStandard } from '../../upstream/index.js';
import type { AstronomyJsonLoader } from './AstronomyJsonLoader.js';
import { EarthOrientationParametersSample } from './EarthOrientationParametersSample.js';

export interface EarthOrientationParametersOptions {
  /** External original columnNames/samples JSON; absent selects explicit original zero EOP semantics. */
  readonly data?: unknown;
  /** Defaulttrue; update this execution realm's original JulianDate leap-second table when real input contains a new transition. */
  readonly addNewLeapSeconds?: boolean;
}
export interface EarthOrientationProvider {
  compute(
    date: JulianDate,
    result?: EarthOrientationParametersSample
  ): EarthOrientationParametersSample | undefined;
}
/** Observation coverage is independent of the original before/after-table numerical fallback. */
export type EarthOrientationCoverage = 'none' | 'before' | 'inside' | 'after';
const required = [
  'modifiedJulianDateUtc',
  'xPoleWanderRadians',
  'yPoleWanderRadians',
  'ut1MinusUtcSeconds',
  'xCelestialPoleOffsetRadians',
  'yCelestialPoleOffsetRadians',
  'taiMinusUtcSeconds',
] as const;
const missingColumns =
  'Error in loaded EOP data: The columnNames property must include modifiedJulianDateUtc, xPoleWanderRadians, yPoleWanderRadians, ut1MinusUtcSeconds, xCelestialPoleOffsetRadians, yCelestialPoleOffsetRadians, and taiMinusUtcSeconds columns';

/** Parsed EOP owner; input admission is complete before synchronous computations can observe it. */
export class EarthOrientationParameters implements EarthOrientationProvider {
  static readonly NONE: EarthOrientationProvider = Object.freeze({
    /** Reuse or explicitly allocate an all-zero EOP sample; this is a named approximation,not observed Earth data. */ compute(
      _date: JulianDate,
      result = new EarthOrientationParametersSample()
    ): EarthOrientationParametersSample {
      return _zero(result);
    },
  });
  private readonly _dates: JulianDate[] = [];
  private readonly _samples: (string | number)[];
  private readonly _columns: number[];
  private readonly _columnCount: number;
  private _lastIndex: number | undefined;
  /** Capture and validate actual table data once,then retain private numeric/date storage.
   * @param options Original input table and realm-local leap-second update policy.
   * @returns Parsed owner; no network or rendering work is started.
   * @throws RuntimeError for malformed columns/samples/dates,or TypeError for invalid options.
   */
  constructor(options: EarthOrientationParametersOptions = {}) {
    const add = options.addNewLeapSeconds ?? true;
    if (typeof add !== 'boolean') {
      throw new TypeError('addNewLeapSeconds must be boolean.');
    }
    const data = options.data ?? { columnNames: required, samples: [] };
    if (data === null || typeof data !== 'object') {
      throw new RuntimeError('Error in loaded EOP data: The columnNames property is required.');
    }
    const raw = data as { columnNames?: unknown; samples?: unknown };
    if (raw.columnNames === undefined) {
      throw new RuntimeError('Error in loaded EOP data: The columnNames property is required.');
    }
    if (raw.samples === undefined) {
      throw new RuntimeError('Error in loaded EOP data: The samples property is required.');
    }
    if (!Array.isArray(raw.columnNames) || !raw.columnNames.every((value) => typeof value === 'string')) {
      throw new RuntimeError(missingColumns);
    }
    const names = raw.columnNames as string[];
    const columns = (this._columns = required.map((name) => names.indexOf(name)));
    if (columns.some((index) => index < 0)) {
      throw new RuntimeError(missingColumns);
    }
    if (!Array.isArray(raw.samples) || raw.samples.length % names.length !== 0) {
      throw new RuntimeError('Error in loaded EOP data: Invalid samples length.');
    }
    this._columnCount = names.length;
    this._samples = raw.samples.slice() as (number | string)[];
    for (let row = 0; row < this._samples.length; row += this._columnCount) {
      for (const column of columns) {
        if (
          typeof this._samples[row + column] !== 'number' ||
          !Number.isFinite(this._samples[row + column])
        ) {
          throw new RuntimeError('Error in loaded EOP data: Required samples must be finite numbers.');
        }
      }
      const mjd = this._number(row, 0);
      const tai = this._number(row, 6);
      const date = new JulianDate(mjd + 2400000.5, tai, TimeStandard.TAI);
      const previous = this._dates[this._dates.length - 1];
      if (previous !== undefined && JulianDate.compare(previous, date) > 0) {
        throw new RuntimeError('Error in loaded EOP data: Dates must be ordered.');
      }
      this._dates.push(date);
    }
    // Publish realm-wide leap transitions only after every external row is admitted; a rejected table must leave the time authority intact.
    if (add) {
      for (let row = 1; row < this._dates.length; row++) {
        const tai = this._number(row * this._columnCount, 6);
        const previousTai = this._number((row - 1) * this._columnCount, 6);
        if (tai === previousTai) {
          continue;
        }
        const date = this._dates[row]!;
        const index = binarySearch(JulianDate.leapSeconds, date, _compareLeapDate);
        if (index < 0) {
          JulianDate.leapSeconds.splice(~index, 0, new LeapSecond(date, tai));
        }
      }
    }
  }
  /** Load through the caller's real IO owner,then parse the original table.
   * @param url Original explicit EOP resource URL.
   * @param loader Execution-side JSON transport; Scene uses its existing ResourceClient.
   * @param options Leap-second admission policy; optional signal belongs to this actual request.
   * @returns Parsed EOP owner after real transport completes.
   * @throws Original RuntimeError for transport or data failure; no failure is disguised as zero EOP.
   */
  static async fromUrl(
    url: string,
    loader: AstronomyJsonLoader,
    options: { readonly addNewLeapSeconds?: boolean; readonly signal?: AbortSignal } = {}
  ): Promise<EarthOrientationParameters> {
    let data: unknown;
    try {
      data = await loader.loadJson(url, options.signal);
    } catch {
      throw new RuntimeError('An error occurred while retrieving the EOP data from the URL ' + url + '.');
    }
    return new EarthOrientationParameters({
      data,
      ...(options.addNewLeapSeconds === undefined ? {} : { addNewLeapSeconds: options.addNewLeapSeconds }),
    });
  }
  /**
   * @returns Whether actual samples were supplied; false explicitly means the original zero-EOP model.
   */
  get hasData(): boolean {
    return this._dates.length !== 0;
  }
  /** Classify actual observed TAI coverage without changing interpolation,performing IO or allocating a date.
   * @param date Admitted TAI date from the caller's time boundary.
   * @returns none for the zero model,before/after for original extrapolation policies,or inside including both exact endpoint observations.
   * @throws No table or date-shape validation is repeated by this numerical query.
   */
  coverageAt(date: JulianDate): EarthOrientationCoverage {
    const dates = this._dates;
    if (dates.length === 0) {
      return 'none';
    }
    const first = dates[0]!;
    const last = dates[dates.length - 1]!;
    if (
      date.dayNumber < first.dayNumber ||
      (date.dayNumber === first.dayNumber && date.secondsOfDay < first.secondsOfDay)
    ) {
      return 'before';
    }
    if (
      date.dayNumber > last.dayNumber ||
      (date.dayNumber === last.dayNumber && date.secondsOfDay > last.secondsOfDay)
    ) {
      return 'after';
    }
    return 'inside';
  }
  /** Interpolate already admitted EOP values,with the original duplicate-date and UT1 leap discontinuity behavior.
   * @param date Actual TAI JulianDate,owned by the invoking API/Scene.
   * @param result Optional reusable sample; omitted means explicit result allocation.
   * @returns Original sample values; before the table uses its first row,after it uses original zero corrections.
   * @throws Native date arithmetic error for an invalid public date; table structure is never revalidated here.
   */
  compute(
    date: JulianDate,
    result = new EarthOrientationParametersSample()
  ): EarthOrientationParametersSample {
    const dates = this._dates;
    if (dates.length === 0) {
      return _zero(result);
    }
    let before = 0;
    let after = 0;
    const last = this._lastIndex;
    if (last !== undefined) {
      const previous = dates[last]!;
      const next = dates[last + 1];
      if (
        JulianDate.lessThanOrEquals(previous, date) &&
        (next === undefined || JulianDate.greaterThanOrEquals(next, date))
      ) {
        before = last;
        if (next !== undefined && JulianDate.equals(next, date)) {
          before++;
        }
        after = before + 1;
        return this._interpolate(date, before, after, result);
      }
    }
    const index = binarySearch(dates, date, JulianDate.compare);
    if (index >= 0) {
      before = index;
      if (index < dates.length - 1 && JulianDate.equals(dates[index + 1]!, date)) {
        before++;
      }
      after = before;
    } else {
      after = ~index;
      before = Math.max(0, after - 1);
    }
    this._lastIndex = before;
    return this._interpolate(date, before, after, result);
  }
  /**
   * @private Read one already admitted numeric column; no runtime type normalization occurs during interpolation.
   */
  private _number(row: number, column: number): number {
    return this._samples[row + this._columns[column]!] as number;
  }
  /**
   * @private Copy an exact table row into retained sample storage.
   */
  private _copy(index: number, result: EarthOrientationParametersSample): EarthOrientationParametersSample {
    const row = index * this._columnCount;
    result.xPoleWander = this._number(row, 1);
    result.yPoleWander = this._number(row, 2);
    result.xPoleOffset = this._number(row, 4);
    result.yPoleOffset = this._number(row, 5);
    result.ut1MinusUtc = this._number(row, 3);
    return result;
  }
  /**
   * @private Preserve original interpolation operation order,including the actual UT1 jump at a leap second.
   */
  private _interpolate(
    date: JulianDate,
    before: number,
    after: number,
    result: EarthOrientationParametersSample
  ): EarthOrientationParametersSample {
    const dates = this._dates;
    // The last-index fast path points after the final sample even when querying that exact sample again.
    // Keep the actual final observation; only strictly later dates use the original zero correction.
    if (after > dates.length - 1) {
      return JulianDate.equals(date, dates[before]!) ? this._copy(before, result) : _zero(result);
    }
    const a = dates[before]!;
    const b = dates[after]!;
    if (JulianDate.equals(a, b) || JulianDate.equals(date, a)) {
      return this._copy(before, result);
    }
    if (JulianDate.equals(date, b)) {
      return this._copy(after, result);
    }
    const factor = JulianDate.secondsDifference(date, a) / JulianDate.secondsDifference(b, a);
    const startA = before * this._columnCount;
    const startB = after * this._columnCount;
    let utA = this._number(startA, 3);
    let utB = this._number(startB, 3);
    const jump = utB - utA;
    if (jump > 0.5 || jump < -0.5) {
      const taiA = this._number(startA, 6);
      const taiB = this._number(startB, 6);
      if (taiA !== taiB) {
        if (JulianDate.equals(b, date)) {
          utA = utB;
        } else {
          utB -= taiB - taiA;
        }
      }
    }
    result.xPoleWander = _lerp(factor, this._number(startA, 1), this._number(startB, 1));
    result.yPoleWander = _lerp(factor, this._number(startA, 2), this._number(startB, 2));
    result.xPoleOffset = _lerp(factor, this._number(startA, 4), this._number(startB, 4));
    result.yPoleOffset = _lerp(factor, this._number(startA, 5), this._number(startB, 5));
    result.ut1MinusUtc = _lerp(factor, utA, utB);
    return result;
  }
}
/**
 * @private Original binary-search comparison against the realm's Cesium leap-second records.
 */
function _compareLeapDate(leap: LeapSecond, date: JulianDate): number {
  return JulianDate.compare(leap.julianDate, date);
}
/**
 * @private Write the explicit original zero-correction state into caller-owned storage.
 */
function _zero(result: EarthOrientationParametersSample): EarthOrientationParametersSample {
  result.xPoleWander = 0;
  result.yPoleWander = 0;
  result.xPoleOffset = 0;
  result.yPoleOffset = 0;
  result.ut1MinusUtc = 0;
  return result;
}
/**
 * @private Keep the exact original y1+dx*(y2-y1) order used by the fixed STK reference.
 */
function _lerp(dx: number, y1: number, y2: number): number {
  return y1 + dx * (y2 - y1);
}
