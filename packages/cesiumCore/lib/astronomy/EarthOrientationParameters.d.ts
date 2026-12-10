import { JulianDate } from '../../upstream/index.js';
import type { AstronomyJsonLoader } from './AstronomyJsonLoader.js';
import { EarthOrientationParametersSample } from './EarthOrientationParametersSample.js';
export interface EarthOrientationParametersOptions {
    /** External original columnNames/samples JSON; absent selects explicit original zero EOP semantics. */
    readonly data?: unknown;
    /** Defaulttrue; update this execution realm's original JulianDate leap-second table when real input contains a new transition. */
    readonly addNewLeapSeconds?: boolean;
}
export interface EarthOrientationProvider {
    compute(date: JulianDate, result?: EarthOrientationParametersSample): EarthOrientationParametersSample | undefined;
}
/** Observation coverage is independent of the original before/after-table numerical fallback. */
export type EarthOrientationCoverage = 'none' | 'before' | 'inside' | 'after';
/** Parsed EOP owner; input admission is complete before synchronous computations can observe it. */
export declare class EarthOrientationParameters implements EarthOrientationProvider {
    static readonly NONE: EarthOrientationProvider;
    private readonly _dates;
    private readonly _samples;
    private readonly _columns;
    private readonly _columnCount;
    private _lastIndex;
    /** Capture and validate actual table data once,then retain private numeric/date storage.
     * @param options Original input table and realm-local leap-second update policy.
     * @returns Parsed owner; no network or rendering work is started.
     * @throws RuntimeError for malformed columns/samples/dates,or TypeError for invalid options.
     */
    constructor(options?: EarthOrientationParametersOptions);
    /** Load through the caller's real IO owner,then parse the original table.
     * @param url Original explicit EOP resource URL.
     * @param loader Execution-side JSON transport; Scene uses its existing ResourceClient.
     * @param options Leap-second admission policy; optional signal belongs to this actual request.
     * @returns Parsed EOP owner after real transport completes.
     * @throws Original RuntimeError for transport or data failure; no failure is disguised as zero EOP.
     */
    static fromUrl(url: string, loader: AstronomyJsonLoader, options?: {
        readonly addNewLeapSeconds?: boolean;
        readonly signal?: AbortSignal;
    }): Promise<EarthOrientationParameters>;
    /**
     * @returns Whether actual samples were supplied; false explicitly means the original zero-EOP model.
     */
    get hasData(): boolean;
    /** Classify actual observed TAI coverage without changing interpolation,performing IO or allocating a date.
     * @param date Admitted TAI date from the caller's time boundary.
     * @returns none for the zero model,before/after for original extrapolation policies,or inside including both exact endpoint observations.
     * @throws No table or date-shape validation is repeated by this numerical query.
     */
    coverageAt(date: JulianDate): EarthOrientationCoverage;
    /** Interpolate already admitted EOP values,with the original duplicate-date and UT1 leap discontinuity behavior.
     * @param date Actual TAI JulianDate,owned by the invoking API/Scene.
     * @param result Optional reusable sample; omitted means explicit result allocation.
     * @returns Original sample values; before the table uses its first row,after it uses original zero corrections.
     * @throws Native date arithmetic error for an invalid public date; table structure is never revalidated here.
     */
    compute(date: JulianDate, result?: EarthOrientationParametersSample): EarthOrientationParametersSample;
    /**
     * @private Read one already admitted numeric column; no runtime type normalization occurs during interpolation.
     */
    private _number;
    /**
     * @private Copy an exact table row into retained sample storage.
     */
    private _copy;
    /**
     * @private Preserve original interpolation operation order,including the actual UT1 jump at a leap second.
     */
    private _interpolate;
}
