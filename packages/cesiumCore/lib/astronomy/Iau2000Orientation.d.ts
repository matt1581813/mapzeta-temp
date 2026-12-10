import { JulianDate } from '../../upstream/index.js';
/** Lunar orientation angles in radians and instantaneous rotation rate in radians/second. */
export interface IauOrientationParameters {
    rightAscension: number;
    declination: number;
    rotation: number;
    rotationRate: number;
}
/**
 * Compute the orientation parameters for the Moon.
 *
 * @param {JulianDate} [date=JulianDate.now()] The date to evaluate the parameters.
 * @param {IauOrientationParameters} [result] The object onto which to store the result.
 * @returns {IauOrientationParameters} The modified result parameter or a new instance representing the orientation of the Earth's Moon.
 * @private
 */
declare function ComputeMoon(date?: JulianDate, result?: IauOrientationParameters): IauOrientationParameters;
declare const Iau2000Orientation: {
    ComputeMoon: typeof ComputeMoon;
};
export default Iau2000Orientation;
