import { Cartesian2, Cartesian3, Cartographic, Ellipsoid, Rectangle } from '@cesium/core';
import { GeographicTilingScheme } from '../tiling/GeographicTilingScheme.js';
import { APPROXIMATE_TERRAIN_HEIGHTS_L6_BASE64 } from './approximateTerrainHeightsData.js';

/** Maximum precomputed geographic quadtree level (128x64 cells covering Earth). */
export const APPROXIMATE_TERRAIN_HEIGHTS_MAX_LEVEL = 6;

/** Default conservative fallback lower elevation bound in metres (matches Cesium ApproximateTerrainHeights). */
export const DEFAULT_MIN_TERRAIN_HEIGHT = -100000;

/** Default conservative fallback upper elevation bound in metres (matches Cesium ApproximateTerrainHeights). */
export const DEFAULT_MAX_TERRAIN_HEIGHT = 9000;

/** Conservative vertical margin in metres added to level-6 approximate bounds so extreme peaks/valleys are never clipped. */
const APPROXIMATE_HEIGHT_SAFETY_MARGIN = 200;

const EARTH_RADIUS_METRES = 6378137;
const EARTH_RADIUS_TOLERANCE = 50000;

/** Approximate minimum and maximum elevation range in metres for a geographic region or tile. */
export interface ApproximateHeightRange {
  readonly minimumHeight: number;
  readonly maximumHeight: number;
}

const tilingScheme = new GeographicTilingScheme();
const scratchCorners = [
  new Cartographic(),
  new Cartographic(),
  new Cartographic(),
  new Cartographic(),
];
const scratchTileXY = new Cartesian2();
const scratchDiagonalNE = new Cartesian3();
const scratchDiagonalSW = new Cartesian3();
const scratchDiagonalCartographic = new Cartographic();
const scratchCenter = new Cartesian3();
const scratchSurface = new Cartesian3();

let pyramid: Int16Array[] | undefined;

/**
 * @private Lazily decode the 32 KiB Level-6 Int16 table once and roll up levels 5..0 (0 m discrepancy vs JSON).
 */
function _ensurePyramid(): readonly Int16Array[] {
  if (pyramid !== undefined) {
    return pyramid;
  }
  const binary = atob(APPROXIMATE_TERRAIN_HEIGHTS_L6_BASE64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const l6 = new Int16Array(bytes.buffer);
  const levels: Int16Array[] = new Array(APPROXIMATE_TERRAIN_HEIGHTS_MAX_LEVEL + 1);
  levels[APPROXIMATE_TERRAIN_HEIGHTS_MAX_LEVEL] = l6;

  for (let lvl = APPROXIMATE_TERRAIN_HEIGHTS_MAX_LEVEL - 1; lvl >= 0; lvl--) {
    const child = levels[lvl + 1]!;
    const nx = 2 << lvl;
    const ny = 1 << lvl;
    const childNx = nx * 2;
    const current = new Int16Array(nx * ny * 2);
    for (let y = 0; y < ny; y++) {
      const cy0 = y * 2;
      const cy1 = cy0 + 1;
      for (let x = 0; x < nx; x++) {
        const cx0 = x * 2;
        const cx1 = cx0 + 1;
        const i00 = (cy0 * childNx + cx0) * 2;
        const i10 = (cy0 * childNx + cx1) * 2;
        const i01 = (cy1 * childNx + cx0) * 2;
        const i11 = (cy1 * childNx + cx1) * 2;
        const dst = (y * nx + x) * 2;
        current[dst] = Math.min(child[i00]!, child[i10]!, child[i01]!, child[i11]!);
        current[dst + 1] = Math.max(child[i00 + 1]!, child[i10 + 1]!, child[i01 + 1]!, child[i11 + 1]!);
      }
    }
    levels[lvl] = current;
  }
  pyramid = levels;
  return pyramid;
}

/**
 * O(1) lookup of Earth's approximate [minimumHeight, maximumHeight] in metres for a geographic quadtree tile.
 * Works identically for Mapbox/MapLibre Terrain-RGB, AWS Terrarium and Quantized-Mesh sources.
 * @param level Geographic quadtree level (>= 0).
 * @param x Tile column in [0, 2^(level+1) - 1].
 * @param y Tile row in [0, 2^level - 1].
 * @returns Approximate elevation bounds in metres.
 */
export function getApproximateTerrainHeightsForTile(
  level: number,
  x: number,
  y: number
): ApproximateHeightRange {
  const levels = _ensurePyramid();
  const lookupLevel = Math.min(level, APPROXIMATE_TERRAIN_HEIGHTS_MAX_LEVEL);
  const shift = level - lookupLevel;
  const nx = 2 << lookupLevel;
  const ny = 1 << lookupLevel;
  const lx = Math.max(0, Math.min(nx - 1, shift > 0 ? Math.floor(x / 2 ** shift) : x));
  const ly = Math.max(0, Math.min(ny - 1, shift > 0 ? Math.floor(y / 2 ** shift) : y));
  const table = levels[lookupLevel]!;
  const offset = (ly * nx + lx) * 2;
  return {
    minimumHeight: table[offset]!,
    maximumHeight: table[offset + 1]!,
  };
}

/**
 * Compute conservative approximate [minimumHeight, maximumHeight] for an arbitrary geographic rectangle,
 * including ellipsoid chord-sag adjustment (adapted from Cesium ApproximateTerrainHeights, Apache-2.0).
 * @param rectangle Geographic bounding rectangle in radians.
 * @param ellipsoid Target ellipsoid (defaults to WGS84).
 * @returns Approximate elevation bounds in metres.
 */
export function getApproximateTerrainHeights(
  rectangle: Rectangle,
  ellipsoid: Ellipsoid = Ellipsoid.WGS84
): ApproximateHeightRange {
  const levels = _ensurePyramid();
  const tile = _findContainingTile(rectangle);
  let minimumHeight = DEFAULT_MIN_TERRAIN_HEIGHT;
  let maximumHeight = DEFAULT_MAX_TERRAIN_HEIGHT;

  if (tile !== undefined) {
    const nx = 2 << tile.level;
    const offset = (tile.y * nx + tile.x) * 2;
    const table = levels[tile.level]!;
    minimumHeight = table[offset]!;
    maximumHeight = table[offset + 1]!;

    // Account for ellipsoid curvature chord sag between opposite corners.
    ellipsoid.cartographicToCartesian(
      Rectangle.northeast(rectangle, scratchDiagonalCartographic),
      scratchDiagonalNE
    );
    ellipsoid.cartographicToCartesian(
      Rectangle.southwest(rectangle, scratchDiagonalCartographic),
      scratchDiagonalSW
    );
    Cartesian3.midpoint(scratchDiagonalSW, scratchDiagonalNE, scratchCenter);
    const surfacePosition = ellipsoid.scaleToGeodeticSurface(scratchCenter, scratchSurface);
    if (surfacePosition !== undefined) {
      const sag = Cartesian3.distance(scratchCenter, surfacePosition);
      minimumHeight = Math.min(minimumHeight, -sag);
    } else {
      minimumHeight = DEFAULT_MIN_TERRAIN_HEIGHT;
    }
  }

  return {
    minimumHeight: Math.max(DEFAULT_MIN_TERRAIN_HEIGHT, minimumHeight),
    maximumHeight,
  };
}

/**
 * Compute tight initial vertical culling bounds for an unloaded geographic terrain tile by combining
 * Earth's global ApproximateTerrainHeights table with the terrain source's declared bounds and heightRange.
 * @param level Geographic tile level.
 * @param x Geographic tile column.
 * @param y Geographic tile row.
 * @param rectangle Tile geographic rectangle in radians.
 * @param ellipsoid Surface ellipsoid.
 * @param sourceBoundsDeg Source coverage [west, south, east, north] in degrees.
 * @param sourceHeightRange Declared conservative [min, max] height range in metres.
 * @param skirtMargin Maximum skirt depth allowance in metres (default 1000).
 * @returns Tight conservative [minimumHeight, maximumHeight] for TileBoundingRegion construction.
 */
export function computeTileInitialHeightBounds(
  level: number,
  x: number,
  y: number,
  rectangle: Rectangle,
  ellipsoid: Ellipsoid,
  sourceBoundsDeg: readonly [number, number, number, number],
  sourceHeightRange: readonly [number, number],
  skirtMargin = 1000
): ApproximateHeightRange {
  const degToRad = Math.PI / 180;
  const west = sourceBoundsDeg[0] * degToRad;
  const south = sourceBoundsDeg[1] * degToRad;
  const east = sourceBoundsDeg[2] * degToRad;
  const north = sourceBoundsDeg[3] * degToRad;
  const intersects =
    rectangle.east >= west &&
    rectangle.west <= east &&
    rectangle.north >= south &&
    rectangle.south <= north;
  if (!intersects) {
    return { minimumHeight: -skirtMargin, maximumHeight: 0 };
  }

  const isEarthLike = Math.abs(ellipsoid.maximumRadius - EARTH_RADIUS_METRES) < EARTH_RADIUS_TOLERANCE;
  if (!isEarthLike) {
    return {
      minimumHeight: Math.min(0, sourceHeightRange[0]) - skirtMargin,
      maximumHeight: Math.max(0, sourceHeightRange[1]),
    };
  }

  const approx = getApproximateTerrainHeightsForTile(level, x, y);
  const clampedMin = Math.max(sourceHeightRange[0], approx.minimumHeight - APPROXIMATE_HEIGHT_SAFETY_MARGIN);
  const clampedMax = Math.min(sourceHeightRange[1], approx.maximumHeight + APPROXIMATE_HEIGHT_SAFETY_MARGIN);
  const minimumHeight = Math.min(0, clampedMin) - skirtMargin;
  const maximumHeight = Math.max(0, clampedMax);
  return {
    minimumHeight: Math.min(minimumHeight, maximumHeight),
    maximumHeight,
  };
}

/**
 * @private Find the deepest level (0..6) single geographic tile containing all four corners of `rectangle`.
 */
function _findContainingTile(
  rectangle: Rectangle
): { readonly level: number; readonly x: number; readonly y: number } | undefined {
  Cartographic.fromRadians(rectangle.east, rectangle.north, 0, scratchCorners[0]);
  Cartographic.fromRadians(rectangle.west, rectangle.north, 0, scratchCorners[1]);
  Cartographic.fromRadians(rectangle.east, rectangle.south, 0, scratchCorners[2]);
  Cartographic.fromRadians(rectangle.west, rectangle.south, 0, scratchCorners[3]);

  let lastX = 0;
  let lastY = 0;
  let currentX = 0;
  let currentY = 0;
  let level = 0;
  for (; level <= APPROXIMATE_TERRAIN_HEIGHTS_MAX_LEVEL; level++) {
    let split = false;
    for (let j = 0; j < 4; j++) {
      tilingScheme.positionToTileXY(scratchCorners[j]!, level, scratchTileXY);
      if (j === 0) {
        currentX = scratchTileXY.x;
        currentY = scratchTileXY.y;
      } else if (currentX !== scratchTileXY.x || currentY !== scratchTileXY.y) {
        split = true;
        break;
      }
    }
    if (split) {
      break;
    }
    lastX = currentX;
    lastY = currentY;
  }
  if (level === 0) {
    return undefined;
  }
  return {
    level: level > APPROXIMATE_TERRAIN_HEIGHTS_MAX_LEVEL ? APPROXIMATE_TERRAIN_HEIGHTS_MAX_LEVEL : level - 1,
    x: lastX,
    y: lastY,
  };
}
