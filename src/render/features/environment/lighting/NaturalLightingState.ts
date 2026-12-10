// Photometric state adapted from the accepted Cesium source (Apache-2.0).
import { Cartesian3, Color } from '@cesium/core';
import NaturalLightingGeometry from '../../../../shared/lighting/NaturalLightingGeometry.js';
import type { NaturalLightingOptions } from '../../../../shared/environment/NaturalLightingConfiguration.js';

/** Existing celestial positions/directions in Earth-fixed metres; this port never evaluates an ephemeris. */
export interface NaturalCelestialInputs {
  readonly sunDirectionWC: Readonly<Cartesian3>;
  readonly moonDirectionWC: Readonly<Cartesian3>;
  readonly sunPositionWC: Readonly<Cartesian3>;
  readonly moonPositionWC: Readonly<Cartesian3>;
}
/** Change-boundary source; absent direction means the Sun, otherwise direction is emission, matching the approved source convention. */
export interface NaturalLightInput {
  readonly direction?: Readonly<Cartesian3> | undefined;
  readonly intensity: number;
  readonly illuminanceLux?: number | undefined;
  readonly color: Readonly<Color>;
}
/** Immutable physical inputs, structurally consumable by AtmosphereLightSnapshot; exposure is intentionally absent. */
export interface NaturalLightSnapshot {
  readonly revision: number;
  readonly solar: boolean;
  readonly illuminanceLux: number;
  readonly direction: readonly number[];
  readonly color: readonly number[];
  readonly moonIlluminanceLux: number;
  readonly moonDirection: readonly number[];
  readonly moonPosition: readonly number[];
  readonly moonDirectional?: boolean;
  readonly moonColor: readonly number[];
}
export interface NaturalLightingUpdate {
  readonly celestialState: NaturalCelestialInputs;
  readonly light: NaturalLightInput;
  readonly moonOptions?: NaturalLightingOptions;
}

const LEGACY_INTENSITY_TO_LUX = 50000;
const DISABLED_MOON_VECTOR = Object.freeze([0, 0, 0]);

/**
 * Validates one nonnegative photometric input at the state boundary.
 * @param {number} value Input scalar.
 * @param {string} name Diagnostic field name.
 * @returns {number} Validated scalar.
 * @throws {TypeError} Input is not finite and nonnegative.
 * @private
 */
function _nonnegative(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new TypeError(`${name} must be finite and nonnegative.`);
  }
  return value;
}

/**
 * Captures a linear RGB tint without borrowing a mutable Color.
 * @param {Color} color Linear RGB light tint; alpha is not a light parameter.
 * @returns {number[]} Immutable RGB values.
 * @throws {TypeError} Any channel is invalid.
 * @private
 */
function _color(color: Readonly<Color>): readonly number[] {
  return Object.freeze([
    _nonnegative(color.red, 'color.red'),
    _nonnegative(color.green, 'color.green'),
    _nonnegative(color.blue, 'color.blue'),
  ]);
}

/**
 * Captures a unit direction towards a light, rejecting degenerate input.
 * @param {Cartesian3} direction Finite direction.
 * @param {number} sign One for a towards-source vector, minus one for emission.
 * @returns {number[]} Immutable unit vector.
 * @throws {TypeError} Direction is nonfinite or zero.
 * @private
 */
function _direction(direction: Readonly<Cartesian3>, sign: number): readonly number[] {
  const length = Math.hypot(direction.x, direction.y, direction.z);
  if (!Number.isFinite(length) || length === 0) {
    throw new TypeError('Light direction must be finite and nonzero.');
  }
  return Object.freeze([
    (sign * direction.x) / length,
    (sign * direction.y) / length,
    (sign * direction.z) / length,
  ]);
}

/**
 * Compares two captured triples at the change-notification boundary.
 * @param {number[]} left Existing RGB or direction.
 * @param {number[]} right Candidate RGB or direction.
 * @returns {boolean} Whether all components match.
 * @private
 */
function _sameTriple(left: readonly number[], right: readonly number[]): boolean {
  return left[0] === right[0] && left[1] === right[1] && left[2] === right[2];
}

/**
 * @typedef {object} NaturalLightSnapshot
 * Immutable photometric inputs; no camera, exposure, material or GPU objects.
 * @property {number} revision Effective light-data revision.
 * @property {boolean} solar Whether the primary light uses the celestial Sun.
 * @property {number} illuminanceLux Perpendicular reference-plane illuminance.
 * @property {number[]} direction Direction towards the primary source.
 * @property {number[]} color Linear primary RGB tint.
 * @property {number} moonIlluminanceLux Phase-adjusted lunar illuminance.
 * @property {number[]} moonDirection Direction towards the Moon.
 * @property {number[]} moonPosition Earth-fixed lunar center in metres, for surface parallax.
 * @property {number[]} moonColor Linear lunar RGB tint.
 */

/**
 * Scene-private photometric state updated by light/configuration or celestial
 * change notifications, not per tile or draw. This class never evaluates an
 * ephemeris and never turns a view-matrix change into a material change.
 * @private
 */
class NaturalLightingState {
  private _snapshot: NaturalLightSnapshot | undefined;

  /**
   * Resolves an explicit lux override before the legacy compatibility scale.
   * Explicit zero overrides intensity; undefined alone removes the override.
   * The scale is a rendering compatibility convention, not a Cesium SI unit.
   * @param {{illuminanceLux?:number,intensity:number}} light Light inputs.
   * @returns {number} Finite perpendicular-plane illuminance in lux.
   * @throws {TypeError} The effective input is invalid or conversion overflows.
   */
  static resolveIlluminanceLux(light: Pick<NaturalLightInput, 'intensity' | 'illuminanceLux'>): number {
    if (light.illuminanceLux !== undefined) {
      return _nonnegative(light.illuminanceLux, 'illuminanceLux');
    }
    return _nonnegative(
      _nonnegative(light.intensity, 'intensity') * LEGACY_INTENSITY_TO_LUX,
      'converted illuminanceLux'
    );
  }

  /**
   * Publishes effective light changes atomically after validating all inputs.
   * Call only after a relevant mutation notification or celestial revision.
   * Full-moon reference lux is multiplied by the existing Lambert phase once.
   * @param {object} options Change-boundary inputs.
   * @param {NaturalCelestialState} options.celestialState Existing world-space celestial owner, already updated.
   * @param {SunLight|DirectionalLight} options.light Primary source; direction means emission for DirectionalLight.
   * @param {object} [options.moonOptions] Explicit lunar lighting configuration.
   * @param {boolean} [options.moonOptions.moonEnabled=false] Enables lunar illumination, independently of Moon.show.
   * @param {number} [options.moonOptions.moonIlluminanceLux=0.25] Full-phase reference illuminance.
   * @param {Color} [options.moonOptions.moonColor=Color.WHITE] Linear RGB tint.
   * @returns {boolean} Whether the effective snapshot changed.
   * @throws {TypeError|RangeError} Invalid inputs leave the published snapshot unchanged.
   */
  update({ celestialState, light, moonOptions = {} }: NaturalLightingUpdate): boolean {
    const solar = light.direction === undefined;
    const illuminanceLux = NaturalLightingState.resolveIlluminanceLux(light);
    const direction = _direction(solar ? celestialState.sunDirectionWC : light.direction!, solar ? 1 : -1);
    const color = _color(light.color);
    const moonEnabled = moonOptions.moonEnabled === undefined ? false : moonOptions.moonEnabled;
    if (typeof moonEnabled !== 'boolean') {
      throw new TypeError('moonEnabled must be boolean.');
    }
    const moonReference = _nonnegative(
      moonOptions.moonIlluminanceLux === undefined ? 0.25 : moonOptions.moonIlluminanceLux,
      'moonIlluminanceLux'
    );
    const requestedMoonColor = _color(moonOptions.moonColor ?? Color.WHITE);
    // Disabled lunar data cannot invalidate the effective GPU lighting state.
    const moonColor = moonEnabled ? requestedMoonColor : DISABLED_MOON_VECTOR;
    const moonDirectional = moonEnabled && moonOptions.moonDirectionWC !== undefined;
    const moonDirection = moonEnabled
      ? moonOptions.moonDirectionWC ?? _direction(celestialState.moonDirectionWC, 1)
      : DISABLED_MOON_VECTOR;
    const moonPosition = moonEnabled
      ? Object.freeze(Cartesian3.pack(celestialState.moonPositionWC, []))
      : DISABLED_MOON_VECTOR;
    if (moonPosition.some((component) => !Number.isFinite(component))) {
      throw new TypeError('Moon position must be finite.');
    }
    const moonIlluminanceLux = moonEnabled
      ? moonReference *
        NaturalLightingGeometry.moonBrightness(
          NaturalLightingGeometry.phaseCosine(
            celestialState.sunPositionWC,
            celestialState.moonPositionWC,
            Cartesian3.ZERO
          )
        )
      : 0;
    const previous = this._snapshot;
    if (
      previous !== undefined &&
      previous.solar === solar &&
      previous.illuminanceLux === illuminanceLux &&
      previous.moonIlluminanceLux === moonIlluminanceLux &&
      previous.moonDirectional === moonDirectional &&
      _sameTriple(previous.direction, direction) &&
      _sameTriple(previous.color, color) &&
      _sameTriple(previous.moonDirection, moonDirection) &&
      _sameTriple(previous.moonPosition, moonPosition) &&
      _sameTriple(previous.moonColor, moonColor)
    ) {
      return false;
    }
    this._snapshot = Object.freeze({
      revision: (previous?.revision ?? 0) + 1,
      solar,
      illuminanceLux,
      direction,
      color,
      moonIlluminanceLux,
      moonDirectional,
      moonDirection,
      moonPosition,
      moonColor,
    });
    return true;
  }

  /**
   * Reads the immutable published state without copying or scanning fields.
   * @returns {NaturalLightSnapshot|undefined} Last publication, absent before update.
   */
  getSnapshot(): NaturalLightSnapshot | undefined {
    return this._snapshot;
  }
}

export { LEGACY_INTENSITY_TO_LUX };
export default NaturalLightingState;
