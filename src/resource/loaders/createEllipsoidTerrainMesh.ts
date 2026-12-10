import { Cartesian3, Ellipsoid, EllipsoidalOccluder, Rectangle } from '@cesium/core';
import { GeographicTilingScheme } from '../../shared/tiling/GeographicTilingScheme.js';
import type { EllipsoidTileRequest, EllipsoidTileData } from '../../shared/data/EllipsoidTile.js';
import { writeConstantTerrainGrid } from '../../shared/terrain/writeConstantTerrainGrid.js';

const scheme = new GeographicTilingScheme();
// Tessellation is synchronous in one Resource Worker. Reuse double-position scratch; only owned final vertex/source arrays transfer.
const positions = Array.from({ length: 320 }, () => new Cartesian3());
/**
 * Tessellate the accepted zero-height ellipsoid path, retaining native grid/skirt order and geographic UVs.
 * Adapted from frozen Cesium HeightmapTessellator/EllipsoidTerrainProvider (Apache-2.0).
 * Modification information: Codex, 2026-10-28; share the grid writer and transfer height/Mercator channels for the Scene tile's fill-source lifetime.
 * @internal
 * @param request Already-admitted tile coordinates and radii from Resource Worker ingress.
 * @returns Owned relative-center XYZ/UV, height/Mercator allocations and double center. Caller transfers each allocation once.
 */
export function createEllipsoidTerrainMesh(request: EllipsoidTileRequest): EllipsoidTileData {
  const { x, y, level, radii } = request;
  const ellipsoid = new Ellipsoid(...radii);
  const rectangle = scheme.tileXYToRectangle(x, y, level);
  const native = scheme.tileXYToNativeRectangle(x, y, level);
  const center = ellipsoid.cartographicToCartesian(Rectangle.center(rectangle));
  const maximumRadius = ellipsoid.maximumRadius;
  const maximumGeometricError = (maximumRadius * 2 * Math.PI * 0.25) / (64 * 2) / 2 ** level;
  // HeightmapTerrainData uses the actual width 16 for skirts; the smooth provider uses 64 for LOD error.
  const skirtHeight = Math.min(((maximumRadius * 2 * Math.PI * 0.25) / (16 * 2) / 2 ** level) * 4, 1000);
  const vertices = new Float32Array(1600);
  const heights = new Float32Array(320);
  const webMercatorT = new Float32Array(320);
  writeConstantTerrainGrid({
    ellipsoid,
    rectangle,
    nativeRectangle: native,
    center,
    width: 16,
    height: 0,
    skirtHeight,
    positions,
    vertices,
    heights,
    webMercatorT,
  });
  const horizon = new EllipsoidalOccluder(ellipsoid).computeHorizonCullingPointPossiblyUnderEllipsoid(
    center,
    positions,
    0
  );
  return {
    vertices,
    heights,
    webMercatorT,
    center: [center.x, center.y, center.z],
    skirtHeight,
    maximumGeometricError,
    horizonPoint: horizon === undefined ? undefined : [horizon.x, horizon.y, horizon.z],
  };
}
