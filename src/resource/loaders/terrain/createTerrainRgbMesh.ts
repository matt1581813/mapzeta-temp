import { Cartesian3, Cartographic, Ellipsoid, EllipsoidalOccluder, Rectangle } from '@cesium/core';
import { GeographicTilingScheme } from '../../../shared/tiling/GeographicTilingScheme.js';
import { createTerrainGridIndices } from '../../../shared/tiling/createTerrainGridIndices.js';
import { createTerrainGridEdges } from '../../../shared/terrain/createTerrainGridEdges.js';
import { terrainMercatorY, estimateTerrainRgbGeometricError } from '../../../shared/terrain/TerrainRgb.js';
import type {
  TerrainRgbMeshRequest,
  TerrainRgbMesh,
  TerrainRgbRaster,
} from '../../../shared/terrain/TerrainRgb.js';
import { extractTerrainHeightGrid } from './extractTerrainHeightGrid.js';

const MAX_MERCATOR_LATITUDE = Math.atan(Math.sinh(Math.PI));

/** Prepare real geographic geometry from globally addressed WebMercator pixel-center DEMs.
 * @param request Admitted geographic address, radii, source and finite raster plan.
 * @param rasters Decoded same-level rasters including the normal stencil halo.
 * @returns Owned XYZ/UV, heights, ECEF normals, topology, referenceHeight, heightGrid and conservative height/horizon metadata.
 * @throws Error for missing samples, NoData or heights outside the source's declared conservative range.
 */
export function createTerrainRgbMesh(
  request: TerrainRgbMeshRequest,
  rasters: readonly TerrainRgbRaster[]
): TerrainRgbMesh {
  const { source, plan } = request;
  const ellipsoid = new Ellipsoid(...request.radii);
  const scheme = new GeographicTilingScheme({ ellipsoid });
  const rectangle = scheme.tileXYToRectangle(request.x, request.y, request.level);
  const size = source.gridSize;
  const count = size * size + 4 * size;
  const generateNormals = source.normalMode !== 'none';
  const vertices = new Float32Array(count * 5);
  const heights = new Float32Array(count);
  const normals = generateNormals ? new Float32Array(count * 3) : undefined;
  const webMercatorT = new Float32Array(count);
  const interiorHeights = new Float64Array(size * size);
  const center = ellipsoid.cartographicToCartesian(Rectangle.center(rectangle));
  const positions = Array.from({ length: count }, () => new Cartesian3());
  const cartographic = new Cartographic();
  const scale = source.tileSize * 2 ** plan.sourceLevel;
  const byAddress = new Map<number, Map<number, TerrainRgbRaster>>();
  // Native levels can exceed 26; y*tileCount+x would lose integer identity. Keep both axes as separate exact keys.
  for (const raster of rasters) {
    let row = byAddress.get(raster.y);
    if (row === undefined) {
      byAddress.set(raster.y, (row = new Map()));
    }
    row.set(raster.x, raster);
  }
  const bounds = source.bounds;
  const boundsWestRad = (bounds[0] * Math.PI) / 180;
  const boundsSouthRad = (bounds[1] * Math.PI) / 180;
  const boundsEastRad = (bounds[2] * Math.PI) / 180;
  const boundsNorthRad = (bounds[3] * Math.PI) / 180;
  const southMerc = terrainMercatorY(Math.max(rectangle.south, -MAX_MERCATOR_LATITUDE));
  const northMerc = terrainMercatorY(Math.min(rectangle.north, MAX_MERCATOR_LATITUDE));
  const west = new Cartesian3();
  const east = new Cartesian3();
  const south = new Cartesian3();
  const north = new Cartesian3();
  const tangentE = new Cartesian3();
  const tangentN = new Cartesian3();
  const normal = new Cartesian3();
  let minimumHeight = Infinity;
  let maximumHeight = -Infinity;
  const maximumGeometricError = estimateTerrainRgbGeometricError(
    ellipsoid.maximumRadius,
    size,
    request.level
  );
  const skirtHeight = Math.min(
    ((ellipsoid.maximumRadius * Math.PI) / (size - 1) / 2 ** request.level) * 4,
    1000
  );
  /** Fetch one globally indexed pixel in Float64 (preserving sub-millimetre relativeHeights when available). */
  const pixelOrNaN = (x: number, y: number): number => {
    x = ((x % scale) + scale) % scale;
    y = Math.max(0, Math.min(scale - 1, y));
    const tx = Math.floor(x / source.tileSize);
    const ty = Math.floor(y / source.tileSize);
    const raster = byAddress.get(ty)?.get(tx);
    if (raster === undefined) {
      return NaN;
    }
    const idx = (y - ty * source.tileSize) * source.tileSize + x - tx * source.tileSize;
    return raster.relativeHeights !== undefined && raster.referenceHeight !== undefined
      ? raster.referenceHeight + raster.relativeHeights[idx]!
      : raster.heights[idx]!;
  };
  /** Fetch one globally indexed pixel; throws if a required interior/normal halo raster is missing. */
  const pixel = (x: number, y: number): number => {
    x = ((x % scale) + scale) % scale;
    y = Math.max(0, Math.min(scale - 1, y));
    const tx = Math.floor(x / source.tileSize);
    const ty = Math.floor(y / source.tileSize);
    const raster = byAddress.get(ty)?.get(tx);
    if (raster === undefined) {
      throw new Error('Terrain-RGB normal halo is incomplete.');
    }
    const idx = (y - ty * source.tileSize) * source.tileSize + x - tx * source.tileSize;
    return raster.relativeHeights !== undefined && raster.referenceHeight !== undefined
      ? raster.referenceHeight + raster.relativeHeights[idx]!
      : raster.heights[idx]!;
  };
  /** Interpolate numerical heights around actual sample centers; even edge vertices use both tiles' pixels. */
  const height = (gx: number, gy: number): number => {
    const x = gx - 0.5;
    const y = gy - 0.5;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    const a = pixel(x0, y0);
    const b = pixel(x0 + 1, y0);
    const c = pixel(x0, y0 + 1);
    const d = pixel(x0 + 1, y0 + 1);
    const value = (a + (b - a) * fx) * (1 - fy) + (c + (d - c) * fx) * fy;
    if (!Number.isFinite(value)) {
      throw new Error('Terrain-RGB NoData intersects requested geometry.');
    }
    if (value < source.heightRange[0] || value > source.heightRange[1]) {
      throw new Error('Terrain-RGB height exceeds declared conservative bounds.');
    }
    return value;
  };
  /** Best-effort halo sampler for extractTerrainHeightGrid; returns NaN outside source bounds or loaded raster footprint. */
  const sampleHalo = (longitude: number, latitude: number): number => {
    if (
      longitude < boundsWestRad ||
      longitude > boundsEastRad ||
      latitude < boundsSouthRad ||
      latitude > boundsNorthRad ||
      latitude <= -MAX_MERCATOR_LATITUDE ||
      latitude >= MAX_MERCATOR_LATITUDE
    ) {
      return NaN;
    }
    const gx = ((longitude + Math.PI) / (2 * Math.PI)) * scale;
    const gy = terrainMercatorY(latitude) * scale;
    const x = gx - 0.5;
    const y = gy - 0.5;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    const a = pixelOrNaN(x0, y0);
    const b = pixelOrNaN(x0 + 1, y0);
    const c = pixelOrNaN(x0, y0 + 1);
    const d = pixelOrNaN(x0 + 1, y0 + 1);
    const value = (a + (b - a) * fx) * (1 - fy) + (c + (d - c) * fx) * fy;
    return Number.isFinite(value) ? value : NaN;
  };
  /** Evaluate nearby ECEF positions in double precision, before any relative-center float32 encoding. */
  const rasterPosition = (gx: number, gy: number, out: Cartesian3): Cartesian3 => {
    cartographic.longitude = (gx / scale) * 2 * Math.PI - Math.PI;
    cartographic.latitude = Math.atan(Math.sinh(Math.PI * (1 - (2 * gy) / scale)));
    cartographic.height = height(gx, gy);
    return ellipsoid.cartographicToCartesian(cartographic, out);
  };
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      const i = row * size + col;
      const u = col / (size - 1);
      const v = 1 - row / (size - 1);
      const longitude = -Math.PI + (2 * Math.PI * (request.x + u)) / 2 ** (request.level + 1);
      const latitude = Math.PI / 2 - (Math.PI * (request.y + row / (size - 1))) / 2 ** request.level;
      const inCoverage =
        longitude >= boundsWestRad &&
        longitude <= boundsEastRad &&
        latitude >= boundsSouthRad &&
        latitude <= boundsNorthRad;
      let h = 0;
      if (inCoverage) {
        const gx = ((longitude + Math.PI) / (2 * Math.PI)) * scale;
        const gy = terrainMercatorY(latitude) * scale;
        h = height(gx, gy);
        interiorHeights[i] = h;
        if (generateNormals) {
          rasterPosition(gx - 1, gy, west);
          rasterPosition(gx + 1, gy, east);
          rasterPosition(gx, gy + 1, south);
          rasterPosition(gx, gy - 1, north);
          Cartesian3.subtract(east, west, tangentE);
          Cartesian3.subtract(north, south, tangentN);
          Cartesian3.normalize(Cartesian3.cross(tangentE, tangentN, normal), normal);
        }
      } else {
        interiorHeights[i] = NaN;
      }
      cartographic.longitude = longitude;
      cartographic.latitude = latitude;
      cartographic.height = h;
      ellipsoid.cartographicToCartesian(cartographic, positions[i]!);
      if (generateNormals && !inCoverage) {
        ellipsoid.geodeticSurfaceNormalCartographic(cartographic, normal);
      }
      minimumHeight = Math.min(minimumHeight, h);
      maximumHeight = Math.max(maximumHeight, h);
      heights[i] = h;
      webMercatorT[i] =
        latitude <= -MAX_MERCATOR_LATITUDE
          ? 0
          : latitude >= MAX_MERCATOR_LATITUDE
            ? 1
            : (southMerc - terrainMercatorY(latitude)) / (southMerc - northMerc);
      vertices[i * 5] = positions[i]!.x - center.x;
      vertices[i * 5 + 1] = positions[i]!.y - center.y;
      vertices[i * 5 + 2] = positions[i]!.z - center.z;
      if (normals !== undefined) {
        normals[i * 3] = normal.x;
        normals[i * 3 + 1] = normal.y;
        normals[i * 3 + 2] = normal.z;
      }
      vertices[i * 5 + 3] = u;
      vertices[i * 5 + 4] = v;
    }
  }
  const edges = createTerrainGridEdges(size);
  const ordered = [edges.west, edges.south, edges.east, edges.north];
  for (let edge = 0; edge < 4; edge++) {
    for (let j = 0; j < size; j++) {
      const original = ordered[edge]![j]!;
      const i = size * size + edge * size + j;
      Cartesian3.clone(positions[original]!, positions[i]!);
      ellipsoid.geodeticSurfaceNormal(positions[i]!, normal);
      Cartesian3.multiplyByScalar(normal, skirtHeight, normal);
      Cartesian3.subtract(positions[i]!, normal, positions[i]!);
      heights[i] = heights[original]! - skirtHeight;
      webMercatorT[i] = webMercatorT[original]!;
      vertices[i * 5] = positions[i]!.x - center.x;
      vertices[i * 5 + 1] = positions[i]!.y - center.y;
      vertices[i * 5 + 2] = positions[i]!.z - center.z;
      if (normals !== undefined) {
        normals[i * 3] = normals[original * 3]!;
        normals[i * 3 + 1] = normals[original * 3 + 1]!;
        normals[i * 3 + 2] = normals[original * 3 + 2]!;
      }
      vertices[i * 5 + 3] = vertices[original * 5 + 3]!;
      vertices[i * 5 + 4] = vertices[original * 5 + 4]!;
    }
  }
  const horizon = new EllipsoidalOccluder(ellipsoid).computeHorizonCullingPointPossiblyUnderEllipsoid(
    center,
    positions,
    minimumHeight - skirtHeight
  );
  const heightGrid = extractTerrainHeightGrid({
    gridSize: size,
    rectangle,
    interiorHeights,
    sampleHalo,
    halo: 1,
  });
  const referenceHeight =
    heightGrid !== undefined
      ? heightGrid.referenceHeight
      : Number.isFinite(minimumHeight) && Number.isFinite(maximumHeight)
        ? (minimumHeight + maximumHeight) * 0.5
        : 0;
  return {
    center: [center.x, center.y, center.z],
    vertices,
    heights,
    ...(normals === undefined ? {} : { normals }),
    webMercatorT,
    indices: createTerrainGridIndices(size),
    edges,
    surfaceVertexCount: size * size,
    minimumHeight,
    maximumHeight,
    skirtHeight,
    maximumGeometricError,
    horizonPoint: horizon === undefined ? undefined : [horizon.x, horizon.y, horizon.z],
    referenceHeight,
    ...(heightGrid === undefined ? {} : { heightGrid }),
  };
}
