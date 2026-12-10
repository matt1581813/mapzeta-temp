import { JulianDate, Matrix3 } from '../../upstream/index.js';
import type { IauOrientationParameters } from './Iau2000Orientation.js';
type OrientationComputer = (date: JulianDate) => IauOrientationParameters;
/** Original IAU lunar orientation axes. Optional result storage avoids allocating the matrix. */
export default class IauOrientationAxes {
    private readonly _computeFunction;
    /**
     * @param computeFunction Original date-to-orientation port; absent uses IAU2000 Moon parameters.
     */
    constructor(computeFunction?: OrientationComputer);
    /** Evaluate the original ICRF-to-body-fixed attitude without taking ownership of Scene time.
     * @param date TAI time; absent retains the original JulianDate.now convenience.
     * @param result Optional caller-owned reusable output matrix.
     * @returns Original composed attitude.
     */
    evaluate(date?: JulianDate, result?: Matrix3): Matrix3;
}
export {};
