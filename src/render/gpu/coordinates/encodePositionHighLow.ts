/** Split an already admitted position using Cesium's65536 fixed-point encoding.
 * Adapted from @cesium/core0.1.0 EncodedCartesian3 (Apache-2.0,CesiumJS Contributors).
 * @param x Validated position X in its owning coordinate system,metres.
 * @param y Validated position Y,metres.
 * @param z Validated position Z,metres.
 * @param high Retained vec4 workspace; only XYZ are overwritten.
 * @param low Retained vec4 workspace; only XYZ are overwritten.
 * @returns No value; caller vector identities and fourth lanes remain unchanged.
 * @throws No validation error; public coordinates/poses were admitted at their existing ingress. Internal camera updates must not repeat public Check calls.
 */
export function encodePositionHighLow(x: number, y: number, z: number, high: number[], low: number[]): void {
  const hx = x >= 0 ? Math.floor(x / 65536) * 65536 : -Math.floor(-x / 65536) * 65536;
  const hy = y >= 0 ? Math.floor(y / 65536) * 65536 : -Math.floor(-y / 65536) * 65536;
  const hz = z >= 0 ? Math.floor(z / 65536) * 65536 : -Math.floor(-z / 65536) * 65536;
  high[0] = hx;
  high[1] = hy;
  high[2] = hz;
  low[0] = x - hx;
  low[1] = y - hy;
  low[2] = z - hz;
}
