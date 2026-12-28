import { Cartesian3, Cartographic, Ellipsoid, EllipsoidalOccluder, Rectangle } from '@cesium/core';
import type { TerrainHeightGridData } from '../heightfield/HeightfieldContract.js';
import { createTerrainGridIndices } from '../tiling/createTerrainGridIndices.js';
import { createTerrainGridEdges } from './createTerrainGridEdges.js';
import { terrainMercatorY } from './TerrainRgb.js';
import { estimateQuantizedMeshGeometricError } from './QuantizedMesh.js';
import type { QuantizedMeshResult } from './QuantizedMesh.js';

const MAX_MERCATOR_LATITUDE = Math.atan(Math.sinh(Math.PI));
const UPSAMPLE_GRID_SIZE = 17;

/**
 * Synthesize a seamless 17x17 child tile mesh by bilinearly upsampling the nearest loaded ancestor's
 * Layer A `TerrainHeightGridData` (or falling back to 0 m ellipsoid when no ancestor grid exists).
 * Used when a Quantized-Mesh quad partially straddles a dataset availability boundary so unavailable
 * sibling tiles never issue HTTP 404 requests and never produce elevation cliffs.
 */
export function createUpsampledTerrainMesh(options: {
  readonly rectangle: Rectangle;
  readonly level: number;
  readonly ellipsoid: Ellipsoid;
  readonly ancestorHeightGrid?: TerrainHeightGridData;
  readonly generateNormals?: boolean;
}): QuantizedMeshResult {
  const { rectangle, level, ellipsoid, ancestorHeightGrid } = options;
  const generateNormals = options.generateNormals !== false;
  const size = UPSAMPLE_GRID_SIZE;
  const surfaceVertexCount = size * size;
  const totalCount = surfaceVertexCount + 4 * size;
  const vertices = new Float32Array(totalCount * 5);
  const heights = new Float32Array(totalCount);
  const normals = generateNormals ? new Float32Array(totalCount * 3) : undefined;
  const webMercatorT = new Float32Array(totalCount);
  const positions = Array.from({ length: totalCount }, () => new Cartesian3());
  const center = ellipsoid.cartographicToCartesian(Rectangle.center(rectangle));
  const cartographic = new Cartographic();
  const normal = new Cartesian3();
  const lonSpan = rectangle.east - rectangle.west;
  const latSpan = rectangle.north - rectangle.south;
  const southMerc = terrainMercatorY(Math.max(rectangle.south, -MAX_MERCATOR_LATITUDE));
  const northMerc = terrainMercatorY(Math.min(rectangle.north, MAX_MERCATOR_LATITUDE));
  const mercSpan = southMerc - northMerc;

  const maximumGeometricError = estimateQuantizedMeshGeometricError(ellipsoid.maximumRadius, level);
  const skirtHeight = Math.max(1, Math.min(maximumGeometricError * 5, 1000));
  let minimumHeight = Infinity;
  let maximumHeight = -Infinity;

  for (let row = 0; row < size; row++) {
    const v = 1 - row / (size - 1);
    const latitude = rectangle.south + v * latSpan;
    const mercT =
      latitude <= -MAX_MERCATOR_LATITUDE
        ? 0
        : latitude >= MAX_MERCATOR_LATITUDE
          ? 1
          : mercSpan === 0
            ? 0
            : (southMerc - terrainMercatorY(latitude)) / mercSpan;
    for (let col = 0; col < size; col++) {
      const i = row * size + col;
      const u = col / (size - 1);
      const longitude = rectangle.west + u * lonSpan;
      const h =
        ancestorHeightGrid !== undefined ? _sampleHeightGrid(ancestorHeightGrid, longitude, latitude) : 0;
      cartographic.longitude = longitude;
      cartographic.latitude = latitude;
      cartographic.height = h;
      const pos = ellipsoid.cartographicToCartesian(cartographic, positions[i]!);
      if (h < minimumHeight) {
        minimumHeight = h;
      }
      if (h > maximumHeight) {
        maximumHeight = h;
      }
      heights[i] = h;
      webMercatorT[i] = mercT;
      vertices[i * 5] = pos.x - center.x;
      vertices[i * 5 + 1] = pos.y - center.y;
      vertices[i * 5 + 2] = pos.z - center.z;
      vertices[i * 5 + 3] = u;
      vertices[i * 5 + 4] = v;
    }
  }

  // Smooth finite-difference normals over the 17x17 surface grid when enabled.
  if (normals !== undefined) {
    const tE = new Cartesian3();
    const tN = new Cartesian3();
    for (let row = 0; row < size; row++) {
      for (let col = 0; col < size; col++) {
        const i = row * size + col;
        const westPos = positions[row * size + Math.max(0, col - 1)]!;
        const eastPos = positions[row * size + Math.min(size - 1, col + 1)]!;
        const northPos = positions[Math.max(0, row - 1) * size + col]!;
        const southPos = positions[Math.min(size - 1, row + 1) * size + col]!;
        Cartesian3.subtract(eastPos, westPos, tE);
        Cartesian3.subtract(northPos, southPos, tN);
        Cartesian3.cross(tE, tN, normal);
        if (Cartesian3.magnitudeSquared(normal) > 1e-12) {
          Cartesian3.normalize(normal, normal);
        } else {
          ellipsoid.geodeticSurfaceNormal(positions[i]!, normal);
        }
        normals[i * 3] = normal.x;
        normals[i * 3 + 1] = normal.y;
        normals[i * 3 + 2] = normal.z;
      }
    }
  }

  const edges = createTerrainGridEdges(size);
  const ordered = [edges.west, edges.south, edges.east, edges.north];
  for (let edge = 0; edge < 4; edge++) {
    for (let j = 0; j < size; j++) {
      const original = ordered[edge]![j]!;
      const dst = surfaceVertexCount + edge * size + j;
      const pos = Cartesian3.clone(positions[original]!, positions[dst]!);
      ellipsoid.geodeticSurfaceNormal(pos, normal);
      Cartesian3.multiplyByScalar(normal, skirtHeight, normal);
      Cartesian3.subtract(pos, normal, pos);
      heights[dst] = heights[original]! - skirtHeight;
      webMercatorT[dst] = webMercatorT[original]!;
      vertices[dst * 5] = pos.x - center.x;
      vertices[dst * 5 + 1] = pos.y - center.y;
      vertices[dst * 5 + 2] = pos.z - center.z;
      if (normals !== undefined) {
        normals[dst * 3] = normals[original * 3]!;
        normals[dst * 3 + 1] = normals[original * 3 + 1]!;
        normals[dst * 3 + 2] = normals[original * 3 + 2]!;
      }
      vertices[dst * 5 + 3] = vertices[original * 5 + 3]!;
      vertices[dst * 5 + 4] = vertices[original * 5 + 4]!;
    }
  }

  const horizon = new EllipsoidalOccluder(ellipsoid).computeHorizonCullingPointPossiblyUnderEllipsoid(
    center,
    positions,
    minimumHeight - skirtHeight
  );

  return {
    center: [center.x, center.y, center.z],
    vertices,
    heights,
    ...(normals === undefined ? {} : { normals }),
    webMercatorT,
    indices: createTerrainGridIndices(size),
    edges,
    surfaceVertexCount,
    minimumHeight,
    maximumHeight,
    skirtHeight,
    maximumGeometricError,
    horizonPoint: horizon === undefined ? undefined : [horizon.x, horizon.y, horizon.z],
    referenceHeight: (minimumHeight + maximumHeight) * 0.5,
  };
}

function _sampleHeightGrid(grid: TerrainHeightGridData, lonRad: number, latRad: number): number {
  const [west, south, east, north] = grid.rectangle;
  const u = east === west ? 0 : Math.max(0, Math.min(1, (lonRad - west) / (east - west)));
  const v = north === south ? 0 : Math.max(0, Math.min(1, (north - latRad) / (north - south)));
  const fx = u * (grid.width - 1) + grid.halo;
  const fy = v * (grid.height - 1) + grid.halo;
  const stride = grid.width + grid.halo * 2;
  const x0 = Math.max(0, Math.min(stride - 1, Math.floor(fx)));
  const y0 = Math.max(0, Math.min(stride - 1, Math.floor(fy)));
  const x1 = Math.min(stride - 1, x0 + 1);
  const y1 = Math.min(stride - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const a = grid.relativeHeights[y0 * stride + x0]!;
  const b = grid.relativeHeights[y0 * stride + x1]!;
  const c = grid.relativeHeights[y1 * stride + x0]!;
  const d = grid.relativeHeights[y1 * stride + x1]!;
  if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c) || !Number.isFinite(d)) {
    const first = Number.isFinite(a) ? a : Number.isFinite(b) ? b : Number.isFinite(c) ? c : d;
    return Number.isFinite(first) ? grid.referenceHeight + first : 0;
  }
  const rel = (a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty;
  return grid.referenceHeight + rel;
}
