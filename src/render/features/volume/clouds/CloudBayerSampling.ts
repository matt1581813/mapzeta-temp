/** Private cloud subpixel sequence, row-major index values from the frozen fork. */
export const cloudBayerIndices = Object.freeze([0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5]);
export const cloudBayerOffsets = Object.freeze(
  Array.from({ length: 16 }, (_, phase) => {
    const index = cloudBayerIndices.indexOf(phase);
    return Object.freeze([index % 4, Math.floor(index / 4)] as const);
  })
);

/** Sixteen spatial phases per cycle, sixty-four noise observations per pixel. */
export const CLOUD_TEMPORAL_PERIOD = 16 * 64;

/** Rotate the complete Bayer permutation each cycle so a fixed output pixel
 * does not always coincide with the same eight-phase scene jitter sample. */
export function cloudTemporalOffset(phase: number): readonly [number, number] {
  return cloudBayerOffsets[(phase + Math.floor(phase / 16)) % 16]!;
}

/** STBN time advances per actual observation cycle, not every display frame. */
export function cloudTemporalNoiseSlice(phase: number): number {
  return Math.floor(phase / 16) % 64;
}

/** Map a low texel to its actual full pixel, including repeated edge samples.
 * @param low Low-resolution integer coordinate.
 * @param offset Bayer axis offset.
 * @param extent Full physical extent.
 * @returns Valid full integer coordinate.
 */
export function cloudBayerPixel(low: number, offset: number, extent: number): number {
  return Math.min(low * 4 + offset, extent - 1);
}

/** Express the fork's projection jitter for independent CPU reference comparison.
 * @param phase Accepted cloud phase.
 * @param width Full width.
 * @param height Full height.
 * @param result Caller-owned two-lane buffer.
 * @returns The same normalized jitter buffer.
 */
export function cloudBayerJitter(
  phase: number,
  width: number,
  height: number,
  result: Float64Array
): Float64Array {
  const offset = cloudBayerOffsets[phase % 16]!;
  result[0] = (offset[0] - 1.5) / width;
  result[1] = (offset[1] - 1.5) / height;
  return result;
}
