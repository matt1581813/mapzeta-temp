import type { NativeRootData } from '../../../shared/nanite/NativeRoot.js';

/** Read UE 5.9 disk headers, admitting only independent triangle roots with one cluster.
 * Sources: NaniteFixupChunk.h, NaniteTranscode.usf and NaniteDataDecode.ush at
 * UE commit 726c6b8ecaf688541ecab4dac2c4829a86afec84. Geometry is NOT decoded on CPU.
 * @param source Integrity-checked original native root bytes, including its fixup chunk.
 * @returns Exact source and offsets/precision/counts for the GPU installation ABI.
 * @throws RangeError for truncated ranges or unsupported references, geometry types or attributes.
 */
export function readNativeRootPage(source: ArrayBuffer): NativeRootData {
  const v = new DataView(source);
  const length = source.byteLength;
  if (length < 216 || v.getUint16(0, true) !== 0x464e) {
    throw new RangeError('Invalid UE native fixup header.');
  }
  // FHeader=24; Group=16; Part=12; Parent=10; hierarchy location=4. No fixups are applied: no dependent pages are admitted.
  const page =
    24 +
    v.getUint16(2, true) * 16 +
    v.getUint16(4, true) * 12 +
    v.getUint32(12, true) * 10 +
    v.getUint32(16, true) * 4 +
    v.getUint16(8, true) * 2 +
    v.getUint32(20, true);
  _range(page, 204, length);
  if (v.getUint16(6, true) !== 1 || v.getUint32(page, true) !== 1 || v.getUint32(page + 8, true) !== 0) {
    throw new RangeError('Only one independent root cluster is supported.');
  }
  const disk = page + 20;
  const cluster = page + 76;
  const w = (i: number) => v.getUint32(cluster + i * 4, true);
  const d = (i: number) => v.getUint32(disk + i * 4, true);
  const vertexCount = w(0) & 16383;
  const triangleCount = w(1) & 255;
  const packed = w(7);
  const attribute = w(21);
  const bits = [(packed >>> 9) & 31, (packed >>> 14) & 31, (packed >>> 19) & 31];
  const normalPrecision = (packed >>> 24) & 15;
  const positionPrecision = ((packed >>> 3) & 63) - 20;
  if (
    vertexCount < 1 ||
    vertexCount > 256 ||
    triangleCount < 1 ||
    triangleCount > 128 ||
    d(7) !== 0 ||
    (attribute & 0x00c00000) !== 0 ||
    w(24) !== 0 ||
    w(25) !== 0 ||
    w(26) !== 0 ||
    ((attribute >>> 27) & 1) !== 0 ||
    normalPrecision === 0 ||
    bits.some((x) => x < 1 || x > 24)
  ) {
    throw new RangeError(
      'Unsupported native root references, skinning, tangent, color, curve or voxel profile.'
    );
  }
  const positionBytes = Math.ceil(Math.max(...bits) / 8);
  const normalBytes = Math.ceil(normalPrecision / 8);
  const low = page + d(4);
  const mid = page + d(5);
  const high = page + d(6);
  const strip = page + v.getUint32(page + 12, true);
  const index = page + d(1);
  _range(page + 60, v.getUint32(page + 4, true) * 16, length);
  _range(strip, 48, length);
  _range(index, 0, length);
  const normalLow = low + vertexCount * 3;
  const normalMid = mid + (positionBytes >= 2 ? vertexCount * 3 : 0);
  const normalHigh = high + (positionBytes >= 3 ? vertexCount * 3 : 0);
  _range(low, vertexCount * (3 + 2), length);
  if (positionBytes >= 2) {
    _range(mid, vertexCount * 3, length);
  }
  if (positionBytes >= 3) {
    _range(high, vertexCount * 3, length);
  }
  if (normalBytes >= 2) {
    _range(normalMid, vertexCount * 2, length);
  }
  // This profile has no vertex references. Check the actual bitmask instead of silently ignoring it.
  const ref = page + v.getUint32(page + 16, true);
  _range(ref, 32, length);
  for (let i = 0; i < 8; i++) {
    if (v.getUint32(ref + i * 4, true) !== 0) {
      throw new RangeError('Native root vertex references are not supported.');
    }
  }
  const parameters = new Uint32Array(32);
  parameters.set([
    vertexCount,
    triangleCount,
    strip,
    index,
    d(8),
    d(9),
    low,
    mid,
    high,
    positionBytes,
    normalLow,
    normalMid,
    normalHigh,
    normalBytes,
    w(4),
    w(5),
    w(6),
    ...bits,
    positionPrecision,
    normalPrecision,
  ]);
  return { source, parameters, vertexCount, triangleCount };
}
/**
 * @private Network-derived offsets are checked once before native GPU reads; never in the frame loop.
 */
function _range(offset: number, size: number, length: number): void {
  if (offset < 0 || offset % 4 !== 0 || size < 0 || offset + size > length) {
    throw new RangeError('Native root stream is truncated or unaligned.');
  }
}
