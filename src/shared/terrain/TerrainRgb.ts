import { Rectangle } from '@cesium/core';
import { captureResourceFields } from '../data/ResourceRequest.js';
import { readEllipsoidTileRequest } from '../data/EllipsoidTile.js';
import type { EllipsoidTileRequest } from '../data/EllipsoidTile.js';
import { GeographicTilingScheme } from '../tiling/GeographicTilingScheme.js';
import type { TerrainMeshData } from './TerrainMeshData.js';

/** Mapbox Terrain-RGB, pixel-center EPSG:3857 samples. Source heights are never silently datum-converted. */
export interface TerrainRgbOptions {
  /** Fixed Mapbox encoding: metres = -10000 + (R*65536 + G*256 + B)*0.1. */
  readonly kind: 'terrainRgb';
  /** PNG URL template containing {z}/{x}/{y}; relative URLs use the resource environment. */
  readonly url: string;
  /** Maximum native source raster level, 0..28; geometry may refine two more levels using the same samples. */
  readonly maximumLevel: number;
  /** Actual square raster size in pixels, power-of-two 8..1024; independent of gridSize. */
  readonly tileSize: number;
  /** Metres relative to the source datum, or explicitly ellipsoidal metres. 'source' is visualization without a geodetic accuracy claim. */
  readonly heightReference: 'ellipsoid' | 'source';
  readonly scheme?: 'xyz' | 'tms';
  /** Surface vertices per side, including both geographic edges; default 65. */
  readonly gridSize?: 17 | 33 | 65 | 129;
  /** Conservative source-height range in metres, default the full representable Terrain-RGB interval. */
  readonly heightRange?: readonly [number, number];
  /** Coverage west/south/east/north in degrees, default the WebMercator domain. */
  readonly bounds?: readonly [number, number, number, number];
}
export interface TerrainRgbConfiguration extends TerrainRgbOptions {
  readonly scheme: 'xyz' | 'tms';
  readonly gridSize: 17 | 33 | 65 | 129;
  readonly heightRange: readonly [number, number];
  readonly bounds: readonly [number, number, number, number];
}
export interface TerrainRgbAddress {
  readonly x: number;
  readonly y: number;
}
export interface TerrainRgbPlan {
  readonly sourceLevel: number;
  readonly tiles: readonly TerrainRgbAddress[];
}
export interface TerrainRgbRaster extends TerrainRgbAddress {
  readonly width: number;
  readonly heights: Float32Array<ArrayBuffer>;
}
export interface TerrainRgbMeshRequest extends EllipsoidTileRequest {
  readonly source: TerrainRgbConfiguration;
  readonly plan: TerrainRgbPlan;
}
export interface TerrainRgbPreparationRequest extends TerrainRgbMeshRequest {
  readonly tiles: readonly (TerrainRgbAddress & { readonly key: string; readonly blob: Blob })[];
}
export interface TerrainRgbMesh extends TerrainMeshData {
  readonly normals: Float32Array<ArrayBuffer>;
  readonly webMercatorT: Float32Array<ArrayBuffer>;
  readonly skirtHeight: number;
  readonly maximumGeometricError: number;
  readonly horizonPoint: readonly [number, number, number] | undefined;
}

const maximumLatitude = (Math.atan(Math.sinh(Math.PI)) * 180) / Math.PI;
const fields = new Set([
  'kind',
  'url',
  'maximumLevel',
  'tileSize',
  'heightReference',
  'scheme',
  'gridSize',
  'heightRange',
  'bounds',
]);
const providerFields = new Set([...fields].filter((field) => field !== 'kind'));
const scheme = new GeographicTilingScheme();

/** Capture a new immutable source at API/wire ingress.
 * @param value URL template, source dimensions, datum and optional geometry/coverage settings.
 * @returns Admitted source; no network, GPU or frame-time validation.
 * @throws TypeError for unsupported encoding, layout or coordinates.
 */
export function readTerrainRgbConfiguration(value: unknown): TerrainRgbConfiguration {
  return _configuration(captureResourceFields(value, fields, 'Terrain-RGB source'));
}

/** Capture an independently created public provider, supplying its known encoding after external field admission.
 * @param value Source properties without the internal kind discriminator.
 * @returns Immutable source configuration; getters and unknown fields are rejected without execution.
 * @throws TypeError for malformed, executable or unsupported provider options.
 */
export function readTerrainRgbProviderOptions(value: unknown): TerrainRgbConfiguration {
  return _configuration({
    ...captureResourceFields(value, providerFields, 'Terrain-RGB provider'),
    kind: 'terrainRgb',
  });
}

/**
 * @private Normalize one captured public/wire source at its ingress; internal consumers use the admitted configuration directly.
 */
function _configuration(r: Readonly<Record<string, unknown>>): TerrainRgbConfiguration {
  if (
    r.kind !== 'terrainRgb' ||
    typeof r.url !== 'string' ||
    !r.url.includes('{z}') ||
    !r.url.includes('{x}') ||
    !r.url.includes('{y}')
  ) {
    throw new TypeError('Terrain-RGB needs a {z}/{x}/{y} URL template.');
  }
  if (!Number.isInteger(r.maximumLevel) || Number(r.maximumLevel) < 0 || Number(r.maximumLevel) > 28) {
    throw new TypeError('Terrain-RGB maximumLevel must be 0 through 28.');
  }
  const size = r.tileSize;
  const grid = r.gridSize ?? 65;
  if (
    typeof size !== 'number' ||
    !Number.isInteger(size) ||
    size < 8 ||
    size > 1024 ||
    (size & (size - 1)) !== 0
  ) {
    throw new TypeError('Terrain-RGB tileSize must be a power of two from 8 through 1024.');
  }
  if (grid !== 17 && grid !== 33 && grid !== 65 && grid !== 129) {
    throw new TypeError('Terrain-RGB gridSize must be 17, 33, 65 or 129.');
  }
  if (r.heightReference !== 'ellipsoid' && r.heightReference !== 'source') {
    throw new TypeError('Terrain-RGB heightReference must explicitly name ellipsoid or source.');
  }
  if (r.scheme !== undefined && r.scheme !== 'xyz' && r.scheme !== 'tms') {
    throw new TypeError('Terrain-RGB scheme must be xyz or tms.');
  }
  const range = r.heightRange ?? [-10000, 1667721.5];
  const bounds = r.bounds ?? [-180, -maximumLatitude, 180, maximumLatitude];
  if (
    !Array.isArray(range) ||
    range.length !== 2 ||
    range.some((v) => typeof v !== 'number' || !Number.isFinite(v)) ||
    range[0] < -10000 ||
    range[1] > 1667721.5 ||
    range[0] > range[1]
  ) {
    throw new TypeError('Terrain-RGB heightRange is outside its encoded range.');
  }
  if (
    !Array.isArray(bounds) ||
    bounds.length !== 4 ||
    bounds.some((v) => typeof v !== 'number' || !Number.isFinite(v)) ||
    bounds[0] < -180 ||
    bounds[2] > 180 ||
    bounds[0] >= bounds[2] ||
    bounds[1] < -maximumLatitude ||
    bounds[3] > maximumLatitude ||
    bounds[1] >= bounds[3]
  ) {
    throw new TypeError('Terrain-RGB bounds must be an ordered WebMercator degree rectangle.');
  }
  // Include the exact float32 endpoint representation once, so unloaded culling bounds also contain decoded raster values.
  return Object.freeze({
    kind: 'terrainRgb',
    url: r.url,
    maximumLevel: r.maximumLevel as number,
    tileSize: size,
    heightReference: r.heightReference,
    scheme: r.scheme ?? 'xyz',
    gridSize: grid,
    heightRange: Object.freeze([
      Math.min(range[0], Math.fround(range[0])),
      Math.max(range[1], Math.fround(range[1])),
    ]) as readonly [number, number],
    bounds: Object.freeze([...bounds]) as readonly [number, number, number, number],
  });
}

/** Determine a finite raster footprint including two source pixels for central differences and bilinear sampling.
 * @param tile Admitted geographic quadtree address.
 * @param source Captured source settings.
 * @returns Deduplicated XYZ addresses; polar/large regions choose a coarser source level until at most 16 dependencies remain.
 */
export function planTerrainRgbTile(
  tile: { readonly x: number; readonly y: number; readonly level: number },
  source: TerrainRgbConfiguration
): TerrainRgbPlan {
  const rectangle = scheme.tileXYToRectangle(tile.x, tile.y, tile.level);
  const bounds = source.bounds;
  const west = Math.max(rectangle.west, (bounds[0] * Math.PI) / 180);
  const east = Math.min(rectangle.east, (bounds[2] * Math.PI) / 180);
  const south = Math.max(rectangle.south, (bounds[1] * Math.PI) / 180);
  const north = Math.min(rectangle.north, (bounds[3] * Math.PI) / 180);
  if (west > east || south > north) {
    return { sourceLevel: 0, tiles: [] };
  }
  for (let level = Math.min(tile.level, source.maximumLevel); ; level--) {
    const count = 2 ** level;
    const scale = count * source.tileSize;
    const x0 = Math.floor((((west + Math.PI) / (2 * Math.PI)) * scale - 2) / source.tileSize);
    const x1 = Math.floor((((east + Math.PI) / (2 * Math.PI)) * scale + 2) / source.tileSize);
    const y0 = Math.max(0, Math.floor((terrainMercatorY(north) * scale - 2) / source.tileSize));
    const y1 = Math.min(count - 1, Math.floor((terrainMercatorY(south) * scale + 2) / source.tileSize));
    const columns = Math.min(count, x1 - x0 + 1);
    const rows = y1 - y0 + 1;
    if (columns * rows > 16) {
      continue;
    }
    const tiles: TerrainRgbAddress[] = [];
    for (let y = y0; y <= y1; y++) {
      for (let dx = 0; dx < columns; dx++) {
        tiles.push({ x: (((x0 + dx) % count) + count) % count, y });
      }
    }
    return { sourceLevel: level, tiles };
  }
}

/**
 * @internal
 * @param latitude Valid Mercator latitude in radians.
 * @returns Global north-to-south normalized raster coordinate.
 */
export function terrainMercatorY(latitude: number): number {
  return (1 - Math.asinh(Math.tan(latitude)) / Math.PI) * 0.5;
}

/** Estimate regular-grid SSE error using Cesium TerrainProvider's default heightmapTerrainQuality=0.25 (Apache-2.0).
 * @param maximumRadius Actual ellipsoid maximum radius in metres.
 * @param gridSize Actual generated heightmap vertex width, not the higher-resolution encoded PNG width.
 * @param level Geographic 2x1 quadtree level.
 * @returns Estimated geometric error in metres, following the frozen upstream formula; not a measured maximum DEM residual.
 */
export function estimateTerrainRgbGeometricError(
  maximumRadius: number,
  gridSize: number,
  level: number
): number {
  return (maximumRadius * 2 * Math.PI * 0.25) / (gridSize * 2) / 2 ** level;
}

/** Admit one Resource Worker CPU job; image decoding owns the later PNG byte validation.
 * @param value Geographic address, captured source, bounded XYZ raster Blobs and private cache identities.
 * @returns Validated job and freshly derived source footprint.
 * @throws TypeError for malformed or incomplete job data.
 */
export function readTerrainRgbPreparation(value: unknown): TerrainRgbPreparationRequest {
  const raw = captureResourceFields(
    value,
    new Set(['x', 'y', 'level', 'radii', 'source', 'plan', 'tiles']),
    'Terrain-RGB preparation'
  );
  const tile = readEllipsoidTileRequest({ x: raw.x, y: raw.y, level: raw.level, radii: raw.radii });
  const source = readTerrainRgbConfiguration(raw.source);
  const plan = planTerrainRgbTile(tile, source);
  if (!Array.isArray(raw.tiles) || raw.tiles.length !== plan.tiles.length) {
    throw new TypeError('Terrain-RGB job must provide its bounded raster footprint.');
  }
  const tiles = raw.tiles.map((item, index) => {
    const t = captureResourceFields(item, new Set(['x', 'y', 'key', 'blob']), 'Terrain-RGB raster');
    const expected = plan.tiles[index]!;
    if (
      t.x !== expected.x ||
      t.y !== expected.y ||
      typeof t.key !== 'string' ||
      !(t.blob instanceof Blob) ||
      t.blob.size > 8 * 1024 * 1024
    ) {
      throw new TypeError('Terrain-RGB raster identity or Blob size is invalid.');
    }
    return { x: t.x as number, y: t.y as number, key: t.key, blob: t.blob };
  });
  return { ...tile, source, plan, tiles };
}

/** Receive one complete CPU mesh at the direct-port boundary.
 * @param value Transferred typed arrays, edges, height range and double-precision placement metadata.
 * @returns Admitted owned mesh, without cloning its data.
 * @throws TypeError for incompatible shapes or ownership.
 */
export function readTerrainRgbMesh(value: unknown): TerrainRgbMesh {
  const r = captureResourceFields(
    value,
    new Set([
      'center',
      'vertices',
      'heights',
      'normals',
      'webMercatorT',
      'indices',
      'edges',
      'surfaceVertexCount',
      'minimumHeight',
      'maximumHeight',
      'skirtHeight',
      'maximumGeometricError',
      'horizonPoint',
    ]),
    'Terrain-RGB mesh'
  );
  const count = (r.heights as Float32Array)?.length;
  if (
    !(r.heights instanceof Float32Array) ||
    !(r.vertices instanceof Float32Array) ||
    !(r.normals instanceof Float32Array) ||
    !(r.webMercatorT instanceof Float32Array) ||
    !(r.indices instanceof Uint16Array) ||
    count > 20000 ||
    r.vertices.length !== count * 5 ||
    r.normals.length !== count * 3 ||
    r.webMercatorT.length !== count
  ) {
    throw new TypeError('Invalid Terrain-RGB mesh channels.');
  }
  if (
    !Array.isArray(r.center) ||
    r.center.length !== 3 ||
    r.center.some((v) => typeof v !== 'number' || !Number.isFinite(v)) ||
    typeof r.surfaceVertexCount !== 'number' ||
    !Number.isInteger(r.surfaceVertexCount) ||
    r.surfaceVertexCount < 1 ||
    r.surfaceVertexCount > count
  ) {
    throw new TypeError('Invalid Terrain-RGB placement or surface count.');
  }
  const e = captureResourceFields(r.edges, new Set(['west', 'south', 'east', 'north']), 'Terrain-RGB edges');
  for (const edge of [e.west, e.south, e.east, e.north]) {
    if (!(edge instanceof Uint16Array) || edge.length < 2 || edge.length > 129) {
      throw new TypeError('Invalid Terrain-RGB edge stream.');
    }
  }
  for (const v of [r.minimumHeight, r.maximumHeight, r.skirtHeight, r.maximumGeometricError]) {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new TypeError('Invalid Terrain-RGB height metadata.');
    }
  }
  if (
    r.horizonPoint !== undefined &&
    (!Array.isArray(r.horizonPoint) ||
      r.horizonPoint.length !== 3 ||
      r.horizonPoint.some((v) => typeof v !== 'number' || !Number.isFinite(v)))
  ) {
    throw new TypeError('Invalid Terrain-RGB horizon.');
  }
  return r as unknown as TerrainRgbMesh;
}
