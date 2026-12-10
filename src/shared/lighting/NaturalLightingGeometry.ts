// Numerical body adapted from the accepted Cesium source (Apache-2.0).
import { Cartesian3 } from '@cesium/core';

/**
 * Observer-relative geometry shared by lunar display and natural illumination.
 * Coordinates and radii are in metres; directions point towards the source.
 * This is not an atmosphere, eclipse solver, or measured lunar photometry model.
 * @private
 */
class NaturalLightingGeometry {
  /**
   * Resolves an apparent direction and angular radius without changing ephemerides.
   * @param {Cartesian3} body World position of the body centre.
   * @param {Cartesian3} observer World observer position.
   * @param {number} radius Positive spherical radius.
   * @param {Cartesian3} direction Caller-owned result direction.
   * @returns {number} Angular radius in radians.
   */
  static apparentBody(
    body: Readonly<Cartesian3>,
    observer: Readonly<Cartesian3>,
    radius: number,
    direction: Cartesian3
  ): number {
    if (!Number.isFinite(radius) || radius <= 0) {
      throw new TypeError('Celestial radius must be finite and positive.');
    }
    Cartesian3.subtract(body, observer, direction);
    const distance = Cartesian3.magnitude(direction);
    if (!Number.isFinite(distance) || distance <= radius) {
      throw new RangeError('Celestial observer must be outside the body.');
    }
    Cartesian3.divideByScalar(direction, distance, direction);
    return Math.asin(radius / distance);
  }

  /**
   * Cosine of the Sun-Moon-observer angle, evaluated at the Moon.
   * +1 is full, -1 is new. Illumination geometry includes observer parallax.
   * @param {Cartesian3} sun Sun world position.
   * @param {Cartesian3} moon Moon world position.
   * @param {Cartesian3} observer Observer world position.
   * @returns {number} Clamped phase-angle cosine.
   */
  static phaseCosine(
    sun: Readonly<Cartesian3>,
    moon: Readonly<Cartesian3>,
    observer: Readonly<Cartesian3>
  ): number {
    const sx = sun.x - moon.x;
    const sy = sun.y - moon.y;
    const sz = sun.z - moon.z;
    const ox = observer.x - moon.x;
    const oy = observer.y - moon.y;
    const oz = observer.z - moon.z;
    const denominator = Math.hypot(sx, sy, sz) * Math.hypot(ox, oy, oz);
    if (!Number.isFinite(denominator) || denominator === 0) {
      throw new RangeError('Lunar phase requires distinct finite positions.');
    }
    return Math.max(-1, Math.min(1, (sx * ox + sy * oy + sz * oz) / denominator));
  }

  /**
   * Ideal diffuse-sphere brightness relative to full phase. Deliberately not
   * the illuminated area fraction (1 + cosine) / 2, and not an empirical
   * lunar opposition-surge model. Apply the reference full-moon intensity
   * separately, on the same linear scale as sunlight.
   * @param {number} cosine Phase-angle cosine in [-1, 1].
   * @returns {number} Normalized Lambert-sphere phase brightness.
   */
  static moonBrightness(cosine: number): number {
    if (!Number.isFinite(cosine) || cosine < -1 || cosine > 1) {
      throw new RangeError('Phase cosine must be finite and in [-1, 1].');
    }
    const angle = Math.acos(cosine);
    return Math.max(0, (Math.sin(angle) + (Math.PI - angle) * cosine) / Math.PI);
  }
}

export default NaturalLightingGeometry;
