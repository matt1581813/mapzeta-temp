// Immutable photometric configuration adapted from the accepted Cesium source (Apache-2.0).
import { Color, Event } from '@cesium/core';
import { captureResourceFields } from '../data/ResourceRequest.js';
import { getDisplayExposureMultiplier } from '../color/SceneColorEncoding.js';
import { readAtmosphereVector } from './AtmosphereParameters.js';
import type { AtmosphereVector3 } from './AtmosphereTypes.js';

/** Complete replacement input. Exposure affects display, not the physical light-state revision or atmospheric integrals. */
export interface NaturalLightingOptions {
  readonly moonEnabled?: boolean;
  readonly moonIlluminanceLux?: number;
  readonly moonColor?: Readonly<Color>;
  /** Direction toward a parallel moonlight source in Earth-fixed axes. Lunar phase still follows the clock. */
  readonly moonDirectionWC?: AtmosphereVector3;
  readonly exposureEV100?: number;
}
/** Configuration-owned, immutable values; full-moon reference lux is phase-adjusted by the physical state exactly once. */
export interface NaturalLightingConfigurationSnapshot {
  readonly moonEnabled: boolean;
  readonly moonIlluminanceLux: number;
  readonly moonColor: Readonly<Color>;
  readonly moonDirectionWC?: AtmosphereVector3;
  readonly exposureEV100: number;
}
const fields = new Set(['moonEnabled', 'moonIlluminanceLux', 'moonColor', 'moonDirectionWC', 'exposureEV100']);

/** Closed natural-light/display configuration. No camera, ephemeris, material or GPU resource is owned here. */
export default class NaturalLightingConfiguration {
  revision = 0;
  readonly changed = new Event<(snapshot: NaturalLightingConfigurationSnapshot) => void>();
  private _snapshot = NaturalLightingConfiguration.normalize({});
  /** Capture a complete replacement, including defaults, without invoking accessors on external configuration.
   * @param input New data record with optional lunar lighting/color and manual EV100.
   * @returns Detached complete immutable configuration with an independently owned core Color.
   * @throws TypeError for unsupported fields, malformed photometry or unrepresentable display exposure.
   */
  static normalize(input: unknown): NaturalLightingConfigurationSnapshot {
    const raw = captureResourceFields(input, fields, 'naturalLighting');
    const moonEnabled = raw.moonEnabled === undefined ? false : raw.moonEnabled;
    const moonIlluminanceLux = raw.moonIlluminanceLux === undefined ? 0.25 : raw.moonIlluminanceLux;
    const exposureEV100 = raw.exposureEV100 === undefined ? 13.8 : raw.exposureEV100;
    if (
      typeof moonEnabled !== 'boolean' ||
      typeof moonIlluminanceLux !== 'number' ||
      !Number.isFinite(moonIlluminanceLux) ||
      moonIlluminanceLux < 0 ||
      typeof exposureEV100 !== 'number'
    ) {
      throw new TypeError('Invalid natural lighting configuration.');
    }
    getDisplayExposureMultiplier(exposureEV100);
    let moonDirectionWC: AtmosphereVector3 | undefined;
    if (raw.moonDirectionWC !== undefined) {
      const [x, y, z] = readAtmosphereVector(raw.moonDirectionWC, 'moonDirectionWC', true);
      const length = Math.hypot(x, y, z);
      if (length === 0) {
        throw new TypeError('moonDirectionWC must be nonzero.');
      }
      moonDirectionWC = Object.freeze([x / length, y / length, z / length] as const);
    }
    return Object.freeze({
      moonEnabled,
      ...(moonDirectionWC && { moonDirectionWC }),
      moonIlluminanceLux,
      exposureEV100,
      moonColor: _readColor(raw.moonColor === undefined ? Color.WHITE : raw.moonColor),
    });
  }
  /** Publish complete admitted values before notifying subscribers; equivalent values retain snapshot identity.
   * @param input New complete replacement. Omitted fields restore their defaults.
   * @returns Whether the configuration changed.
   * @throws TypeError for invalid input, leaving the old snapshot intact; listener errors occur after publication.
   */
  update(input: unknown): boolean {
    const next = NaturalLightingConfiguration.normalize(input);
    const previous = this._snapshot;
    if (
      previous.moonEnabled === next.moonEnabled &&
      previous.moonDirectionWC?.[0] === next.moonDirectionWC?.[0] &&
      previous.moonDirectionWC?.[1] === next.moonDirectionWC?.[1] &&
      previous.moonDirectionWC?.[2] === next.moonDirectionWC?.[2] &&
      previous.moonIlluminanceLux === next.moonIlluminanceLux &&
      previous.exposureEV100 === next.exposureEV100 &&
      Color.equals(previous.moonColor, next.moonColor)
    ) {
      return false;
    }
    this._snapshot = next;
    this.revision++;
    this.changed.raiseEvent(next);
    return true;
  }
  /**
   * @returns Existing immutable configuration; reading performs no validation, allocation or serialization.
   */
  getSnapshot(): NaturalLightingConfigurationSnapshot {
    return this._snapshot;
  }
}

/** Capture the four own numeric Color fields at this configuration boundary; core Color instances remain supported.
 * @param input Native core Color or equivalent RGBA data record.
 * @returns Frozen detached Color, preserving original class/color equality semantics.
 * @throws TypeError for missing/accessor/nonfinite/negative components; accessors are never executed.
 * @private
 */
function _readColor(input: unknown): Readonly<Color> {
  if (input === null || typeof input !== 'object') {
    throw new TypeError('moonColor must contain finite nonnegative RGBA values.');
  }
  const descriptors = Object.getOwnPropertyDescriptors(input);
  const values: number[] = [];
  for (const name of ['red', 'green', 'blue', 'alpha']) {
    const field = descriptors[name];
    if (
      field === undefined ||
      !Object.hasOwn(field, 'value') ||
      typeof field.value !== 'number' ||
      !Number.isFinite(field.value) ||
      field.value < 0
    ) {
      throw new TypeError('moonColor must contain finite nonnegative RGBA data values.');
    }
    values.push(field.value as number);
  }
  return Object.freeze(new Color(values[0], values[1], values[2], values[3]));
}
