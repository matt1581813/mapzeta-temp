import type { AstronomyJsonLoader } from './AstronomyJsonLoader.js';
import { Iau2006XysSample } from './Iau2006XysSample.js';
export interface Iau2006XysDataOptions {
    /** Explicit native transport URL template; {0} is the fixed table chunk index. */
    readonly xysFileUrlTemplate?: string;
    /** Original defaults: degree9,TT epoch2442396.5,daily samples,1000samples/chunk,27426samples. */
    readonly interpolationOrder?: number;
    readonly sampleZeroJulianEphemerisDate?: number;
    readonly stepSizeDays?: number;
    readonly samplesPerXysFile?: number;
    readonly totalSamples?: number;
}
/** Bounded loaded table plus original interpolation workspace,with execution-side IO explicitly supplied. */
export declare class Iau2006XysData {
    private readonly _loader;
    readonly interpolationOrder: number;
    readonly totalSamples: number;
    readonly samplesPerXysFile: number;
    readonly stepSizeDays: number;
    readonly urlTemplate: string;
    private readonly _epoch;
    private readonly _samples;
    private readonly _loaded;
    private readonly _denominators;
    private readonly _xTable;
    private readonly _work;
    private readonly _coef;
    private readonly _pending;
    private readonly _failed;
    private readonly _abort;
    private _closed;
    private _error;
    private _revision;
    /** Prepare immutable dataset configuration and reusable interpolation storage at the receiving boundary.
     * @param options Original XYS table/step/order settings; no mutable caller table is retained.
     * @param loader Actual execution-side JSON owner; shared math imports no network implementation.
     * @returns Finite unloaded table owner; no request starts until preload or a real missing-window query.
     * @throws TypeError for malformed dataset dimensions/URL/epoch before allocation.
     */
    constructor(options: Iau2006XysDataOptions, _loader: AstronomyJsonLoader);
    /**
     * @returns Actual newly loaded chunk revision; data completion can change a frozen Scene's reference-frame result.
     */
    get revision(): number;
    /**
     * @returns Last actual load/parse error,not a fabricated successful zero correction.
     */
    get error(): unknown;
    /** Report the original finite TT query domain without starting native work or allocating query storage.
     * @param dayTT TT Julian day.
     * @param secondTT TT seconds,including the original cross-day overflow convention.
     * @returns Whether this dataset supports the date; loaded readiness is a separate condition.
     * @throws No input or table validation is repeated by this mathematical range query.
     */
    containsDate(dayTT: number, secondTT: number): boolean;
    /** Preload original TT interval data and await real native completion.
     * @param startDayTT TT Julian day number.
     * @param startSecondTT TT seconds after noon,which may cross86400 as in the original algorithm.
     * @param stopDayTT Interval end TT day.
     * @param stopSecondTT Interval end TT seconds.
     * @returns Real needed chunks loaded; concurrent callers share the same per-chunk native work.
     * @throws Actual load/parse/cancellation failure; failed work is not automatically retried each frame.
     */
    preload(startDayTT: number, startSecondTT: number, stopDayTT: number, stopSecondTT: number): Promise<void>;
    /** Evaluate the actual loaded original interpolation window without shape checks or new scratch storage.
     * @param dayTT TT Julian day.
     * @param secondTT TT seconds,including original cross-midnight overflow.
     * @param result Reusable X/Y/s result; omitted means explicit caller-requested result allocation.
     * @returns Original interpolated radians,or undefined for missing/failed/out-of-table data. The explicit error getter/preload reports failures.
     * @throws Actual retired owner; no schema validation or silent approximate transform is performed here.
     */
    computeXysRadians(dayTT: number, secondTT: number, result?: Iau2006XysSample): Iau2006XysSample | undefined;
    /** Explicitly allow retry after a real failed request; no render-frame retry loop is installed.
     * @returns No value; subsequent preload/query can start only the failed missing chunks again.
     * @throws Retired owner.
     */
    retryFailed(): void;
    /** Cancel owned pending IO; loaded numeric data belongs solely to this now-retired owner.
     * @returns No value; actual native tails are observed and cannot republish after abort.
     */
    destroy(): void;
    /**
     * @private Exact original daysDifference operation order,without creating or validating a date on each query.
     */
    private _days;
    /**
     * @private An actual public owner retirement is distinct from stable dataset/parameter validation.
     */
    private _active;
    /**
     * @private Share one finite chunk operation; asynchronous errors remain observable to preload and error metadata.
     */
    private _request;
    /**
     * @private Validate real external JSON once,before publishing its exact numeric range; late cancellation cannot mutate a retired dataset.
     */
    private _load;
}
