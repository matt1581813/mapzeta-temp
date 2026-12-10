// Cesium createImageryReprojectionMesh/TerrainProvider regular-grid topology, Apache-2.0.
// Exact accepted sources and independent original numeric outputs: artifacts/migration/imageryReprojection/reference.
import { Math as CesiumMath, WebMercatorProjection } from '@cesium/core';
const minimumLatitude = Math.min(
  -WebMercatorProjection.MaximumLatitude,
  WebMercatorProjection.mercatorAngleToGeodeticLatitude(-Math.PI)
);
const maximumLatitude = Math.max(
  WebMercatorProjection.MaximumLatitude,
  WebMercatorProjection.mercatorAngleToGeodeticLatitude(Math.PI)
);
/** Geographic radians; east may precede west for a date-line crossing. */
export interface ReprojectionRectangle {
  readonly west: number;
  readonly south: number;
  readonly east: number;
  readonly north: number;
}
/** Owned numeric arrays suitable for a later CPU-worker transfer; no GPU state or shared transferable index cache. */
export interface ImageryReprojectionMesh {
  readonly width: 2;
  readonly height: 64;
  readonly positions: Float32Array<ArrayBuffer>;
  readonly webMercatorT: Float32Array<ArrayBuffer>;
  readonly indices: Uint16Array<ArrayBuffer>;
}
/**
 * Build the original 2-by-64 geographic/Mercator mesh using the pinned Cesium math implementation.
 * @param rectangle Finite geographic bounds with a representable, ordered Web Mercator latitude span.
 * @returns Owned normalized south-to-north positions, per-vertex Mercator T and 378 original uint16 indices.
 * @throws TypeError for malformed, out-of-range or numerically unrepresentable bounds; native root inverse-projection endpoints remain accepted.
 */
export function createImageryReprojectionMesh(rectangle: ReprojectionRectangle): ImageryReprojectionMesh {
  if (
    rectangle === null ||
    typeof rectangle !== 'object' ||
    Array.isArray(rectangle) ||
    !Number.isFinite(rectangle.west) ||
    !Number.isFinite(rectangle.south) ||
    !Number.isFinite(rectangle.east) ||
    !Number.isFinite(rectangle.north)
  ) {
    throw new TypeError('Reprojection rectangle requires finite west/south/east/north radians.');
  }
  const { south, north } = rectangle;
  if (!(south < north) || south < minimumLatitude || north > maximumLatitude) {
    throw new TypeError('Reprojection rectangle requires ordered Web Mercator latitudes.');
  }
  const southY = WebMercatorProjection.geodeticLatitudeToMercatorAngle(south);
  const northY = WebMercatorProjection.geodeticLatitudeToMercatorAngle(north);
  const height = northY - southY;
  const inverseHeight = 1 / height;
  if (!(height > 0) || !Number.isFinite(height) || !Number.isFinite(inverseHeight)) {
    throw new TypeError('Reprojection rectangle requires a representable Web Mercator span/scale.');
  }
  const positions = new Float32Array(256);
  const webMercatorT = new Float32Array(128);
  const indices = new Uint16Array(378);
  for (let row = 0; row < 64; row++) {
    const fraction = row / 63;
    const position = row * 4;
    const latitude = CesiumMath.lerp(south, north, fraction);
    const t = (WebMercatorProjection.geodeticLatitudeToMercatorAngle(latitude) - southY) * inverseHeight;
    positions[position] = 0;
    positions[position + 1] = fraction;
    positions[position + 2] = 1;
    positions[position + 3] = fraction;
    webMercatorT[row * 2] = t;
    webMercatorT[row * 2 + 1] = t;
  }
  // Same south-to-north regular-grid triangles; each result owns its indices so future transfer cannot detach another task's topology.
  for (let row = 0; row < 63; row++) {
    const upper = row * 2;
    const lower = upper + 2;
    const offset = row * 6;
    indices[offset] = upper;
    indices[offset + 1] = lower;
    indices[offset + 2] = upper + 1;
    indices[offset + 3] = upper + 1;
    indices[offset + 4] = lower;
    indices[offset + 5] = lower + 1;
  }
  return { width: 2, height: 64, positions, webMercatorT, indices };
}
