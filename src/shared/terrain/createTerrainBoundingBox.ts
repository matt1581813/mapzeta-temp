import { Cartesian3, Ellipsoid, Matrix3, OrientedBoundingBox, Rectangle } from '@cesium/core';

/**
 * Prepare the native revolution-ellipsoid OBB, or a conservative interval box for admitted triaxial radii.
 * Modification information: Codex, 2026-10-28; extract the accepted tile construction for synchronous fill producers.
 * @internal
 * @param rectangle Immutable radian patch, including antimeridian wrapping.
 * @param minimumHeight Surface minimum in metres, excluding skirts.
 * @param maximumHeight Surface maximum in metres.
 * @param ellipsoid Admitted actual radii.
 * @returns New conservative ECEF box, with native center unchanged for WGS84.
 */
export function createTerrainBoundingBox(
  rectangle: Rectangle,
  minimumHeight: number,
  maximumHeight: number,
  ellipsoid: Ellipsoid
): OrientedBoundingBox {
  if (ellipsoid.radii.x === ellipsoid.radii.y) {
    return OrientedBoundingBox.fromRectangle(rectangle, minimumHeight, maximumHeight, ellipsoid);
  }
  const south = rectangle.south;
  const north = rectangle.north;
  const cosSouth = Math.cos(south);
  const cosNorth = Math.cos(north);
  const cosLatitude: [number, number] = [
    Math.min(cosSouth, cosNorth),
    south <= 0 && north >= 0 ? 1 : Math.max(cosSouth, cosNorth),
  ];
  const west = rectangle.west;
  const east = west + rectangle.width;
  const normals = [
    _rangeProduct(cosLatitude, _trigRange(west, east, Math.PI / 2)),
    _rangeProduct(cosLatitude, _trigRange(west, east, 0)),
    [Math.sin(south), Math.sin(north)],
  ];
  const radii = [ellipsoid.radii.x, ellipsoid.radii.y, ellipsoid.radii.z];
  const minimum: number[] = [];
  const maximum: number[] = [];
  for (let axis = 0; axis < 3; axis++) {
    const r = radii[axis]!;
    const normal = normals[axis]!;
    const low = normal[0]!;
    const high = normal[1]!;
    const height = _rangeProduct([low, high], [minimumHeight, maximumHeight]);
    // Surface p_i=r_i²*n_i/sqrt(sum(r_j²*n_j²)); denominator lies in [minRadius,maxRadius], and |p_i|<=r_i.
    minimum[axis] =
      Math.max(-r, (r * r * low) / (low < 0 ? ellipsoid.minimumRadius : ellipsoid.maximumRadius)) + height[0];
    maximum[axis] =
      Math.min(r, (r * r * high) / (high > 0 ? ellipsoid.minimumRadius : ellipsoid.maximumRadius)) +
      height[1];
  }
  const center = new Cartesian3(
    (minimum[0]! + maximum[0]!) / 2,
    (minimum[1]! + maximum[1]!) / 2,
    (minimum[2]! + maximum[2]!) / 2
  );
  const axes = new Matrix3(
    (maximum[0]! - minimum[0]!) / 2,
    0,
    0,
    0,
    (maximum[1]! - minimum[1]!) / 2,
    0,
    0,
    0,
    (maximum[2]! - minimum[2]!) / 2
  );
  return new OrientedBoundingBox(center, axes);
}
/**
 * @private Exact sine extrema on an unwrapped interval; phase pi/2 supplies cosine.
 * @returns Minimum/maximum.
 */
function _trigRange(start: number, end: number, phase: number): [number, number] {
  const a = start + phase;
  const b = end + phase;
  const period = 2 * Math.PI;
  let low = Math.min(Math.sin(a), Math.sin(b));
  let high = Math.max(Math.sin(a), Math.sin(b));
  if (Math.ceil((a - Math.PI / 2) / period) <= Math.floor((b - Math.PI / 2) / period)) {
    high = 1;
  }
  if (Math.ceil((a + Math.PI / 2) / period) <= Math.floor((b + Math.PI / 2) / period)) {
    low = -1;
  }
  return [low, high];
}
/**
 * @private Cartesian product of two closed intervals, for normal components and height offsets.
 * @returns Minimum/maximum.
 */
function _rangeProduct(a: readonly number[], b: readonly number[]): [number, number] {
  const p = a[0]! * b[0]!;
  const q = a[0]! * b[1]!;
  const r = a[1]! * b[0]!;
  const s = a[1]! * b[1]!;
  return [Math.min(p, q, r, s), Math.max(p, q, r, s)];
}
