import { preparedGlassMagic } from './NativePreparedRoots.js';
import type { NativePreparedRootBatch } from './NativePreparedRoots.js';

export interface NativePreparedGlassRow {
  readonly positions: Float32Array<ArrayBuffer>;
  readonly indices: Uint32Array<ArrayBuffer>;
  readonly minimum: Float32Array<ArrayBuffer>;
  readonly maximum: Float32Array<ArrayBuffer>;
  readonly positionCrc: number;
  readonly indexCrc: number;
}

/** Read bounded, preverified glass in file order. All rows borrow the transferred packet backing. */
export function readNativePreparedGlass(
  buffer: ArrayBuffer,
  batch: NativePreparedRootBatch
): readonly NativePreparedGlassRow[] {
  if (buffer.byteLength < 16 || buffer.byteLength % 4 !== 0) {
    throw new RangeError('Invalid prepared glass packet size.');
  }
  const words = new Uint32Array(buffer);
  const floats = new Float32Array(buffer);
  if (
    words[0] !== preparedGlassMagic ||
    words[1] !== 1 ||
    words[2] !== batch.count ||
    words[3] !== buffer.byteLength
  ) {
    throw new Error('Invalid prepared glass packet header.');
  }
  const rows: NativePreparedGlassRow[] = [];
  let offset = 4;
  for (let index = 0; index < batch.count; index++) {
    if (offset + 11 > words.length || words[offset] !== batch.first + index) {
      throw new RangeError('Prepared glass does not match the declared component order.');
    }
    const positions = words[offset + 1]!;
    const indices = words[offset + 2]!;
    const start = offset + 11;
    const split = start + positions;
    const end = split + indices;
    if (positions === 0 || positions % 3 !== 0 || indices === 0 || indices % 3 !== 0 || end > words.length) {
      throw new RangeError('Prepared glass contains an invalid geometry range.');
    }
    const minimum = floats.subarray(offset + 5, offset + 8);
    const maximum = floats.subarray(offset + 8, offset + 11);
    for (let axis = 0; axis < 3; axis++) {
      if (
        !Number.isFinite(minimum[axis]) ||
        !Number.isFinite(maximum[axis]) ||
        minimum[axis]! > maximum[axis]!
      ) {
        throw new RangeError('Invalid prepared glass bounds.');
      }
    }
    rows.push({
      positions: floats.subarray(start, split),
      indices: words.subarray(split, end),
      minimum,
      maximum,
      positionCrc: words[offset + 3]!,
      indexCrc: words[offset + 4]!,
    });
    offset = end;
  }
  if (offset !== words.length) {
    throw new RangeError('Prepared glass packet contains unused bytes.');
  }
  return rows;
}
