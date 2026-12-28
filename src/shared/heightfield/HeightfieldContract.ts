/**
 * Shared numeric contracts for MapZeta's dual real-time GPU heightfields:
 * - Layer A (BareTerrainHeightfield): bare terrain DEM only (owned by features/terrain)
 * - Layer B (CompositeSurfaceHeightfield): terrain + 3D models for fluid & labels (owned by features/heightfield)
 */

/** Default camera-independent global equirectangular base-map width in texels ([-180°, 180°]). */
export const DEFAULT_GLOBAL_HEIGHTFIELD_WIDTH = 2048;

/** Default camera-independent global equirectangular base-map height in texels ([-90°, 90°]). */
export const DEFAULT_GLOBAL_HEIGHTFIELD_HEIGHT = 1024;

/** Portable GPU sentinel for NoData/out-of-coverage height samples (avoids IEEE NaN fast-math divergence). */
export const HEIGHTFIELD_NODATA_SENTINEL = -1.0e30;

/** Threshold below which a GPU height sample is treated as NoData. */
export const HEIGHTFIELD_NODATA_THRESHOLD = -1.0e20;

/** Layer A (`r8uint` meta texture) bitmask flags. */
export const HEIGHTFIELD_META_NONE = 0;
export const HEIGHTFIELD_META_VALID = 1 << 0;
export const HEIGHTFIELD_META_WATER = 1 << 1;
export const HEIGHTFIELD_META_CUTOUT = 1 << 2;

/** Layer B (`r16uint` surfaceMeta high 4 bits) surface class codes for fluid obstacles & label anchoring. */
export const HEIGHTFIELD_SURFACE_CLASS_TERRAIN = 0;
export const HEIGHTFIELD_SURFACE_CLASS_BUILDING = 1;
export const HEIGHTFIELD_SURFACE_CLASS_GLASS = 2;
export const HEIGHTFIELD_SURFACE_CLASS_WATER = 3;
export const HEIGHTFIELD_SURFACE_CLASS_CUTOUT = 4;

/** Geographic layout descriptor for the camera-independent global fixed lon/lat base map. */
export interface GlobalHeightfieldDescriptor {
  readonly width: number;
  readonly height: number;
  /** West boundary in radians (default -PI). */
  readonly westRad: number;
  /** South boundary in radians (default -PI/2). */
  readonly southRad: number;
  /** East boundary in radians (default +PI). */
  readonly eastRad: number;
  /** North boundary in radians (default +PI/2). */
  readonly northRad: number;
}

/**
 * Tile-level numeric bare-terrain height grid produced in Resource Worker and consumed by
 * Layer A (BareTerrainHeightfield) and Terrain Nanite (TerrainHeightfieldPool).
 */
export interface TerrainHeightGridData {
  /** Interior column count (west→east), matching tile grid width. */
  readonly width: number;
  /** Interior row count (north→south), matching tile grid height. */
  readonly height: number;
  /** Extra border samples per side (typically 1) for seamless bilinear/normal filtering. */
  readonly halo: number;
  /** Geographic tile bounds in radians: [west, south, east, north]. */
  readonly rectangle: readonly [number, number, number, number];
  /** Double-precision tile reference elevation in metres; actual height = referenceHeight + relativeHeights[i]. */
  readonly referenceHeight: number;
  /** Minimum finite interior elevation in metres (absolute). */
  readonly minimumHeight: number;
  /** Maximum finite interior elevation in metres (absolute). */
  readonly maximumHeight: number;
  /**
   * Row-major (north→south, west→east) relative elevations in metres.
   * Length = (width + 2 * halo) * (height + 2 * halo). NaN indicates NoData or out-of-coverage.
   */
  readonly relativeHeights: Float32Array<ArrayBuffer>;
}

/** Cold diagnostics snapshot for BareTerrainHeightfield (Layer A). */
export interface BareTerrainHeightfieldStatistics {
  readonly globalWidth: number;
  readonly globalHeight: number;
  readonly residentTileCount: number;
  readonly blittedTileCount: number;
  readonly pendingBlitCount: number;
  readonly revision: number;
  readonly gpuBytes: number;
}

/**
 * Validate a received TerrainHeightGridData payload at worker transfer boundaries without copying its buffer.
 * @param value Unknown transferred object.
 * @returns Admitted height grid.
 * @throws TypeError when dimensions, rectangle, reference height or backing storage are malformed.
 */
export function readTerrainHeightGridData(value: unknown): TerrainHeightGridData {
  if (value === null || typeof value !== 'object') {
    throw new TypeError('Terrain height grid must be an object.');
  }
  const grid = value as Record<string, unknown>;
  const width = grid.width;
  const height = grid.height;
  const halo = grid.halo;
  if (
    typeof width !== 'number' ||
    !Number.isInteger(width) ||
    width < 2 ||
    width > 1025 ||
    typeof height !== 'number' ||
    !Number.isInteger(height) ||
    height < 2 ||
    height > 1025 ||
    typeof halo !== 'number' ||
    !Number.isInteger(halo) ||
    halo < 0 ||
    halo > 4
  ) {
    throw new TypeError('Terrain height grid dimensions or halo are invalid.');
  }
  const rect = grid.rectangle;
  if (
    !Array.isArray(rect) ||
    rect.length !== 4 ||
    rect.some((v) => typeof v !== 'number' || !Number.isFinite(v)) ||
    rect[0] >= rect[2] ||
    rect[1] >= rect[3]
  ) {
    throw new TypeError('Terrain height grid rectangle is invalid.');
  }
  for (const field of [grid.referenceHeight, grid.minimumHeight, grid.maximumHeight]) {
    if (typeof field !== 'number' || !Number.isFinite(field)) {
      throw new TypeError('Terrain height grid elevation metadata must be finite.');
    }
  }
  const expectedLength = (width + 2 * halo) * (height + 2 * halo);
  const relativeHeights = grid.relativeHeights;
  if (
    !(relativeHeights instanceof Float32Array) ||
    !(relativeHeights.buffer instanceof ArrayBuffer) ||
    relativeHeights.length !== expectedLength
  ) {
    throw new TypeError('Terrain height grid relativeHeights buffer does not match its dimensions.');
  }
  return value as TerrainHeightGridData;
}
