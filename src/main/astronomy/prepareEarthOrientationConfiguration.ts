import { readEarthOrientationConfiguration } from '../../shared/astronomy/EarthOrientationConfiguration.js';
import type { EarthOrientationConfiguration } from '../../shared/astronomy/EarthOrientationConfiguration.js';

// The helper is retained only in the main graph. Resolve its asset directory,then append the literal token because URL.href encodes braces.
const defaultTemplate = new URL('./assets/IAU2006_XYS/', import.meta.url).href + 'IAU2006_XYS_{0}.json';
/** Prepare public reference-frame data and the actual deployed mathematical-asset default before crossing the Worker boundary.
 * @param input User's complete Earth orientation replacement.
 * @returns Immutable primitive configuration; user-specified resource URLs keep existing ResourceClient page-base semantics.
 * @throws Entry validation error before any Worker message or requested state change.
 */
export function prepareEarthOrientationConfiguration(input: unknown): EarthOrientationConfiguration {
  return readEarthOrientationConfiguration(input, defaultTemplate);
}
