import type { NativeGeometryData } from '../../../shared/nanite/NativeGeometry.js';

/** FPackedCluster words 12..14 and 16..18 are local box center and extent in centimetres. */
export function readPackedClusterBoxes(data: NativeGeometryData): Float32Array<ArrayBuffer> | undefined {
  if (data.encoding || data.pageCount !== 1 || data.source.byteLength < 24) {
    return undefined;
  }
  const view = new DataView(data.source);
  if (view.getUint16(0, true) !== 0x464e) {
    return undefined;
  }
  const count = data.clusterCount;
  const disk =
    24 +
    view.getUint16(2, true) * 16 +
    view.getUint16(4, true) * 12 +
    view.getUint32(12, true) * 10 +
    view.getUint32(16, true) * 4 +
    view.getUint16(8, true) * 2 +
    view.getUint32(20, true);
  const first = disk + 20 + 40 * count + 16;
  if (
    first + 128 * count > view.byteLength ||
    view.getUint32(disk, true) !== count ||
    view.getUint16(6, true) !== count
  ) {
    throw new RangeError('Invalid packed cluster box table.');
  }
  const out = new Float32Array(count * 8);
  for (let i = 0; i < count; i++) {
    const row = first + 16 * i;
    const halfStep = 0.5 * 2 ** -(data.parameters[64 * i + 20]! | 0);
    for (let axis = 0; axis < 3; axis++) {
      const center = view.getFloat32(row + 48 * count + 4 * axis, true);
      const extent = view.getFloat32(row + 64 * count + 4 * axis, true);
      if (!Number.isFinite(center) || !Number.isFinite(extent) || extent < 0) {
        throw new RangeError('Invalid packed cluster bounds.');
      }
      // Include reconstruction and float32 metre conversion at both ends of the original box.
      const pad = halfStep + (Math.abs(center) + extent) * 2 ** -22;
      out[8 * i + axis] = (center - extent - pad) * 0.01;
      out[8 * i + 4 + axis] = (center + extent + pad) * 0.01;
    }
    out[i * 8 + 3] = 1;
  }
  return out;
}
