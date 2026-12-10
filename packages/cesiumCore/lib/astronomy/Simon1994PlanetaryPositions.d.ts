import { Cartesian3, JulianDate } from '../../upstream/index.js';
/**
 * Computes the position of the Sun in the Earth-centered inertial frame
 *
 * @param {JulianDate} [julianDate] The time at which to compute the Sun's position, if not provided the current system time is used.
 * @param {Cartesian3} [result] The object onto which to store the result.
 * @returns {Cartesian3} Calculated sun position
 */
declare function computeSunPositionInEarthInertialFrame(julianDate?: JulianDate, result?: Cartesian3): Cartesian3;
/**
 * Computes the position of the Moon in the Earth-centered inertial frame
 *
 * @param {JulianDate} [julianDate] The time at which to compute the Moon's position, if not provided the current system time is used.
 * @param {Cartesian3} [result] The object onto which to store the result.
 * @returns {Cartesian3} Calculated moon position
 */
declare function computeMoonPositionInEarthInertialFrame(julianDate?: JulianDate, result?: Cartesian3): Cartesian3;
declare const Simon1994PlanetaryPositions: {
    computeSunPositionInEarthInertialFrame: typeof computeSunPositionInEarthInertialFrame;
    computeMoonPositionInEarthInertialFrame: typeof computeMoonPositionInEarthInertialFrame;
};
export default Simon1994PlanetaryPositions;
