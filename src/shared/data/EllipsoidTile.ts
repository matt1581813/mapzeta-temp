import { captureResourceFields } from './ResourceRequest.js';

/** Finite geographic 2×1 quadtree address and immutable radii in metres. */
export interface EllipsoidTileRequest {
  readonly x: number;
  readonly y: number;
  readonly level: number;
  readonly radii: readonly [number, number, number];
}
/** 16×16 surface plus 64 skirt vertices; XYZ are ECEF offsets from center, UV are geographic [0,1]. */
export interface EllipsoidTileData {
  readonly vertices: Float32Array<ArrayBuffer>;
  readonly center: readonly [number, number, number];
  /** Owned CPU source channels required by neighboring fill meshes; transferred with positions, retained only by the tile owner. */
  readonly heights: Float32Array<ArrayBuffer>;
  readonly webMercatorT: Float32Array<ArrayBuffer>;
  readonly skirtHeight: number;
  readonly maximumGeometricError: number;
  /** Native double-position horizon result; broad roots may have no finite enclosing point. */
  readonly horizonPoint: readonly [number, number, number] | undefined;
}
const fields = new Set(['x', 'y', 'level', 'radii']);
const resultFields = new Set([
  'vertices',
  'heights',
  'webMercatorT',
  'center',
  'skirtHeight',
  'maximumGeometricError',
  'horizonPoint',
]);
const wgs84: readonly [number, number, number] = Object.freeze([6378137, 6378137, 6356752.3142451793]);

/**
 * @param value New tile x/y/level and optional positive ellipsoid radii.
 * @returns Prepared immutable CPU work.
 * @throws TypeError for unsupported fields, invalid address or unrepresentable radius.
 */
export function readEllipsoidTileRequest(value: unknown): EllipsoidTileRequest {
  const raw = captureResourceFields(value, fields, 'ellipsoid tile');
  if (typeof raw.level !== 'number' || !Number.isInteger(raw.level) || raw.level < 0 || raw.level > 30) {
    throw new TypeError('Terrain level must be an integer from 0 through 30.');
  }
  if (
    typeof raw.x !== 'number' ||
    !Number.isInteger(raw.x) ||
    raw.x < 0 ||
    raw.x >= 2 ** (raw.level + 1) ||
    typeof raw.y !== 'number' ||
    !Number.isInteger(raw.y) ||
    raw.y < 0 ||
    raw.y >= 2 ** raw.level
  ) {
    throw new TypeError('Terrain x/y are outside this geographic level.');
  }
  return Object.freeze({ x: raw.x, y: raw.y, level: raw.level, radii: readEllipsoidRadii(raw.radii) });
}
/**
 * @param value New optional radii tuple in metres.
 * @returns Captured native-format-safe radii.
 * @throws TypeError for malformed dimensions.
 */
export function readEllipsoidRadii(value: unknown): readonly [number, number, number] {
  const radii = value ?? wgs84;
  // RTC offsets may span a diameter. A 1e-200 input also underflows the native geometry and its squared radius; reject it here.
  if (
    !Array.isArray(radii) ||
    radii.length !== 3 ||
    radii.some(
      (v) =>
        typeof v !== 'number' || !Number.isFinite(v) || v < 1.401298464324817e-45 || v > 1.7014117331926443e38
    )
  ) {
    throw new TypeError('Terrain radii and their diameter must be float32-representable.');
  }
  return Object.freeze([...radii]) as readonly [number, number, number];
}
/**
 * @param value Fresh native CPU output.
 * @returns Admitted ownership/layout; no deep clone or frame-time vertex scan.
 * @throws TypeError for malformed transfer or metadata.
 */
export function readEllipsoidTileData(value: unknown): EllipsoidTileData {
  const raw = captureResourceFields(value, resultFields, 'ellipsoid mesh');
  if (
    !(raw.vertices instanceof Float32Array) ||
    !(raw.vertices.buffer instanceof ArrayBuffer) ||
    raw.vertices.length !== 1600
  ) {
    throw new TypeError('Terrain mesh must contain 320 XYZ/UV vertices.');
  }
  if (
    !(raw.heights instanceof Float32Array) ||
    !(raw.heights.buffer instanceof ArrayBuffer) ||
    raw.heights.length !== 320 ||
    !(raw.webMercatorT instanceof Float32Array) ||
    !(raw.webMercatorT.buffer instanceof ArrayBuffer) ||
    raw.webMercatorT.length !== 320
  ) {
    throw new TypeError('Terrain source height/Mercator channels must contain 320 float32 values.');
  }
  if (
    !Array.isArray(raw.center) ||
    raw.center.length !== 3 ||
    raw.center.some((v) => typeof v !== 'number' || !Number.isFinite(v))
  ) {
    throw new TypeError('Terrain RTC center must contain three finite doubles.');
  }
  if (
    typeof raw.skirtHeight !== 'number' ||
    !Number.isFinite(raw.skirtHeight) ||
    raw.skirtHeight < 0 ||
    typeof raw.maximumGeometricError !== 'number' ||
    !Number.isFinite(raw.maximumGeometricError) ||
    raw.maximumGeometricError <= 0
  ) {
    throw new TypeError('Terrain error/skirt metadata is invalid.');
  }
  if (
    raw.horizonPoint !== undefined &&
    (!Array.isArray(raw.horizonPoint) ||
      raw.horizonPoint.length !== 3 ||
      raw.horizonPoint.some((v) => typeof v !== 'number' || !Number.isFinite(v)))
  ) {
    throw new TypeError('Terrain horizon point must contain three finite scaled-space values.');
  }
  return raw as unknown as EllipsoidTileData;
}
