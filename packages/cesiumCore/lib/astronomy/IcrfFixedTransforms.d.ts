import { JulianDate, Matrix3 } from '../../upstream/index.js';
import type { EarthOrientationProvider } from './EarthOrientationParameters.js';
import type { Iau2006XysData } from './Iau2006XysData.js';
/** Per-consumer precise Earth transform,independent of fixed ENU/HPR and the global Cesium compatibility shell. */
export declare class IcrfFixedTransforms {
    iau2006XysData: Iau2006XysData;
    earthOrientationParameters: EarthOrientationProvider;
    private readonly _xys;
    private readonly _eop;
    private readonly _rotation1;
    private readonly _rotation2;
    /**
     * @param options Actual XYS owner and optional observed EOP provider; absent EOP preserves the explicitly named original zero model.
     * @returns Owner retaining four fixed numeric workspaces,no IO or GPU work.
     */
    constructor(options: {
        readonly iau2006XysData: Iau2006XysData;
        readonly earthOrientationParameters?: EarthOrientationProvider;
    });
    /** Preload actual table data needed for the original TAI interval.
     * @param interval Start/stop TAI dates; TT conversion uses the original32.184second offset.
     * @returns Native data readiness; failed loading rejects rather than providing an approximate matrix.
     * @throws Actual XYS native/data error.
     */
    preloadIcrfFixed(interval: {
        readonly start: JulianDate;
        readonly stop: JulianDate;
    }): Promise<void>;
    /** Compute original ICRF/GCRF to ITRF rotation at an explicit public query boundary.
     * @param date TAI JulianDate.
     * @param result Optional existing matrix to reuse.
     * @returns Original rotation,or undefined until actual required EOP/XYS data is available; no TEME fallback is returned.
     * @throws DeveloperError for a missing/invalid date,or actual data-owner failure.
     */
    computeIcrfToFixedMatrix(date: JulianDate, result?: Matrix3): Matrix3 | undefined;
    /** Compute original ITRF to ICRF/GCRF rotation at an explicit public query boundary.
     * @param date TAI JulianDate.
     * @param result Optional existing matrix to reuse.
     * @returns Original rotation,or undefined for unavailable data.
     * @throws DeveloperError for missing/invalid date,or actual data-owner failure.
     */
    computeFixedToIcrfMatrix(date: JulianDate, result?: Matrix3): Matrix3 | undefined;
    /** Actual Scene-local calculation consumes its admitted Clock date and retained result without rechecking public parameters.
     * @param date Existing actual Scene TAI date.
     * @param result Retained output matrix.
     * @returns Precise original rotation or undefined; missing data is never relabelled as a precise TEME result.
     * @throws Actual retired data-owner error only.
     * @internal
     */
    computeFrameIcrfToFixedMatrix(date: JulianDate, result: Matrix3): Matrix3 | undefined;
    /**
     * @private Preserve the exact original TT/UT1,ERA,CIP and polar-wander arithmetic using this instance's existing workspaces.
     */
    private _fixedToIcrf;
}
