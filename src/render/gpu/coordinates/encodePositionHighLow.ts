/** Split an already admitted Float64 position into an IEEE-754 48-bit Float32 high/low pair (`high = fround(v)`, `low = v - high`).
 * Preserves exact Float64 reconstruction (`high + low === v`) and gives sub-micron relative-to-eye GPU precision
 * at WGS84/LEO/GEO distances when paired with `(positionHigh - cameraHigh) + (positionLow - cameraLow)`.
 * @param x Validated position X in its owning coordinate system, metres.
 * @param y Validated position Y, metres.
 * @param z Validated position Z, metres.
 * @param high Retained vec4 workspace; only XYZ are overwritten.
 * @param low Retained vec4 workspace; only XYZ are overwritten.
 * @returns No value; caller vector identities and fourth lanes remain unchanged.
 * @throws No validation error; public coordinates/poses were admitted at their existing ingress. Internal camera updates must not repeat public Check calls.
 */
export function encodePositionHighLow(x: number, y: number, z: number, high: number[], low: number[]): void {
  const hx = Math.fround(x);
  const hy = Math.fround(y);
  const hz = Math.fround(z);
  high[0] = hx;
  high[1] = hy;
  high[2] = hz;
  low[0] = x - hx;
  low[1] = y - hy;
  low[2] = z - hz;
}
