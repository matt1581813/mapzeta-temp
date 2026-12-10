import type { AtmosphereSolarGlow } from './AtmosphereTypes.js';
// Apache-2.0 reference AtmosphereStylePreset.resolve(id), including default sliders.
// Each row is [glare strength, radius scale, softness, solar halo intensity,
// low-sun compensation]. Moon-only halo mode is intentionally excluded.
// Source hashes and limited migration scope are recorded in THIRD_PARTY_NOTICES.md and the atmosphereMedium reference manifest.
const rows: Readonly<Record<string, readonly [number, number, number, number, number]>> = Object.freeze({
  standardEarth: [0.065, 1, 1, 0.41312906250000003, 0.044],
  threePhysicalReference: [0, 1, 1, 0, 0],
  clearDry: [0, 1, 1, 0.09116539200000001, 0],
  humidHaze: [0.15, 1.25, 1.2, 0.206772588, 0.026159999999999996],
  coldDry: [0, 1, 1, 0.05663544000000001, 0.00988],
  goldenSunset: [0.475, 1.75, 1.35, 1.4024858400000002, 0.07408],
  cinematicLowSun: [1.375, 2.8, 1.6, 2.4359070000000007, 0.19547999999999996],
  surveyNeutral: [0, 1, 1, 0.021780825000000004, 0],
  nightMoon: [0, 1, 1, 0, 0],
  copperHazeSunset: [0.3255, 2, 1.45, 1.070275248, 0.11111999999999998],
  blueGreyAmberDusk: [0.012250000000000002, 0.82, 0.92, 0.08234198400000001, 0],
  mountainClearBlue: [0.036, 0.9, 0.85, 0.07928961600000001, 0],
  polarLowSun: [0.2205, 1.6, 1.25, 0.48384403200000003, 0.07758],
  dreamyBloomSun: [1.7037499999999997, 3.8, 1.9, 2.68384704, 0.2108],
  humidCoastalSunset: [0.3255, 2, 1.45, 1.070275248, 0.11111999999999998],
});

/** Resolves the bounded artistic solar source independently of medium/display data.
 * @param {string} id One of the fifteen already admitted atmosphere styles.
 * @returns {{strength:number,radiusScale:number,softness:number,edgeStrength:number,key:string}}
 * Immutable effective source controls; key depends on values, never style name.
 * @throws {TypeError} A style without an explicitly reviewed solar source row.
 * @private
 */
function getAtmosphereSolarGlow(id: string): AtmosphereSolarGlow {
  if (!Object.hasOwn(rows, id)) {
    throw new TypeError(`Unsupported atmosphere solar glow style: ${id}`);
  }
  const [strength, radiusScale, softness, haloIntensity, compensation] = rows[id]!;
  const edgeStrength = haloIntensity * compensation;
  return Object.freeze({
    strength,
    radiusScale,
    softness,
    edgeStrength,
    key: JSON.stringify([strength, radiusScale, softness, edgeStrength]),
  });
}

export default getAtmosphereSolarGlow;
