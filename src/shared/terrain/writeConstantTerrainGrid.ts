import { WebMercatorProjection } from '@cesium/core';
import type { Cartesian3, Ellipsoid, Rectangle } from '@cesium/core';

/** Fixed surface/skirt layout used by ordinary ellipsoid tiles (16) and curvature fill (9). */
export interface ConstantTerrainGrid {
  readonly ellipsoid: Ellipsoid;
  readonly rectangle: Rectangle;
  readonly nativeRectangle: Rectangle;
  readonly center: Cartesian3;
  readonly width: 9 | 16;
  readonly height: number;
  readonly skirtHeight: number;
  /** Reusable double positions remain with the synchronous producer; they never transfer. */
  readonly positions: readonly Cartesian3[];
  readonly vertices: Float32Array<ArrayBuffer>;
  readonly heights?: Float32Array<ArrayBuffer>;
  readonly webMercatorT?: Float32Array<ArrayBuffer>;
}

/**
 * Write constant-height geographic terrain using the original HeightmapTessellator grid/skirt order (Apache-2.0).
 * Modification information: Codex, 2026-10-28; share the accepted 16×16 math with the 9×9 fill producer.
 * @internal
 * @param output Prepared radii/region/height and caller-owned output arrays; width²+4×width positions are required.
 * @returns No value; writes XYZ/UV, double positions, and requested height/Mercator channels in place.
 */
export function writeConstantTerrainGrid(output: ConstantTerrainGrid): void {
  const {
    ellipsoid,
    rectangle,
    nativeRectangle: native,
    center,
    width: size,
    skirtHeight,
    positions,
    vertices,
  } = output;
  const last = size - 1;
  const gridCount = size * size;
  const width = native.east - native.west;
  const height = native.north - native.south;
  const r2 = ellipsoid.radiiSquared;
  const southMercator =
    output.webMercatorT === undefined
      ? 0
      : WebMercatorProjection.geodeticLatitudeToMercatorAngle(rectangle.south);
  const inverseMercatorHeight =
    output.webMercatorT === undefined
      ? 0
      : 1 / (WebMercatorProjection.geodeticLatitudeToMercatorAngle(rectangle.north) - southMercator);
  for (let rowIndex = -1; rowIndex <= size; rowIndex++) {
    const row = Math.max(0, Math.min(last, rowIndex));
    const north = rowIndex === -1;
    const south = rowIndex === size;
    let latitude = ((native.north - (height / last) * row) * Math.PI) / 180;
    const v = Math.max(0, Math.min(1, (latitude - rectangle.south) / rectangle.height));
    // The original applies its native-degree skirt offset to this radian variable. Preserve the accepted positions.
    if (north) {
      latitude += 0.00001 * height;
    } else if (south) {
      latitude -= 0.00001 * height;
    }
    const cosLatitude = Math.cos(latitude);
    const nz = Math.sin(latitude);
    const kz = r2.z * nz;
    const mercatorT =
      output.webMercatorT === undefined
        ? 0
        : (WebMercatorProjection.geodeticLatitudeToMercatorAngle(latitude) - southMercator) *
          inverseMercatorHeight;
    for (let colIndex = -1; colIndex <= size; colIndex++) {
      const col = Math.max(0, Math.min(last, colIndex));
      const west = colIndex === -1;
      const east = colIndex === size;
      if ((north || south) && (west || east)) {
        continue;
      }
      let longitude = ((native.west + (width / last) * col) * Math.PI) / 180;
      const u = Math.max(0, Math.min(1, (longitude - rectangle.west) / rectangle.width));
      let index = row * size + col;
      let elevation = output.height;
      if (west || east || north || south) {
        elevation -= skirtHeight;
        if (west) {
          index = gridCount + last - row;
          longitude -= 0.00001 * width;
        } else if (south) {
          index = gridCount + size + last - col;
        } else if (east) {
          index = gridCount + 2 * size + row;
          longitude += 0.00001 * width;
        } else {
          index = gridCount + 3 * size + col;
        }
      }
      const nx = cosLatitude * Math.cos(longitude);
      const ny = cosLatitude * Math.sin(longitude);
      const kx = r2.x * nx;
      const ky = r2.y * ny;
      const inverseGamma = 1 / Math.sqrt(kx * nx + ky * ny + kz * nz);
      const offset = index * 5;
      const position = positions[index]!;
      position.x = kx * inverseGamma + nx * elevation;
      position.y = ky * inverseGamma + ny * elevation;
      position.z = kz * inverseGamma + nz * elevation;
      vertices[offset] = position.x - center.x;
      vertices[offset + 1] = position.y - center.y;
      vertices[offset + 2] = position.z - center.z;
      vertices[offset + 3] = u;
      vertices[offset + 4] = v;
      if (output.heights !== undefined) {
        output.heights[index] = elevation;
      }
      if (output.webMercatorT !== undefined) {
        output.webMercatorT[index] = mercatorT;
      }
    }
  }
}
