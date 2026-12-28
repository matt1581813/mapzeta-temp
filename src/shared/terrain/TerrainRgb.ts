import { Rectangle } from '@cesium/core';
import { captureResourceFields } from '../data/ResourceRequest.js';
import {
  readCacheIdentifier,
  readCacheKeyRules,
  readCachePolicyDefinition,
  readCacheSourcePolicy,
} from '../data/CacheConfiguration.js';
import type { CacheKeyRules, CachePolicyDefinition } from '../data/CacheData.js';
import { readEllipsoidTileRequest } from '../data/EllipsoidTile.js';
import type { EllipsoidTileRequest } from '../data/EllipsoidTile.js';
import { GeographicTilingScheme } from '../tiling/GeographicTilingScheme.js';
import { readTerrainNormalMode } from './TerrainMeshData.js';
import type { TerrainMeshData, TerrainNormalMode } from './TerrainMeshData.js';
import {
  MAPBOX_TERRAIN_RGB_ENCODING,
  getTerrainHeightEncodingRange,
  readTerrainHeightEncoding,
} from './TerrainHeightEncoding.js';
import type { TerrainHeightEncoding, TerrainHeightEncodingOptions } from './TerrainHeightEncoding.js';
import { readTerrainHeightGridData } from '../heightfield/HeightfieldContract.js';
import type { TerrainHeightGridData } from '../heightfield/HeightfieldContract.js';

/** Optional persistent cache policy settings for a Terrain-RGB source when Viewer `resourceCache` is enabled. */
export interface TerrainCacheOptions {
  /** Optional Viewer-unique policy id (<= 256 chars); omitted derives a deterministic id from source URL/scheme/encoding. */
  readonly id?: string;
  /** Permission partition (default `'public'`). */
  readonly authPartition?: string;
  /** Content revision for cache invalidation/checkForUpdates (default `'1'`). */
  readonly contentRevision?: string;
  /** Per-source enabled toggle inside the Viewer partition (default `true`). */
  readonly enabled?: boolean;
  /** Optional per-source TTL override in milliseconds (omitted inherits partition TTL). */
  readonly ttlMs?: number;
  /** Optional key normalization rules (ignored query parameters / headers). */
  readonly key?: Partial<CacheKeyRules>;
}
export interface TerrainCacheConfiguration {
  readonly id?: string;
  readonly authPartition: string;
  readonly contentRevision: string;
  readonly enabled?: boolean;
  readonly ttlMs?: number;
  readonly key: CacheKeyRules;
}

/** Terrain-RGB / high-precision numeric PNG raster source, pixel-center EPSG:3857 samples. Source heights are never silently datum-converted. */
export interface TerrainRgbOptions {
  /** Terrain-RGB discriminator; height formula is controlled by optional `encoding` (default Mapbox 0.1 m rgb24). */
  readonly kind: 'terrainRgb';
  /** PNG URL template containing {z}/{x}/{y}; relative URLs use the resource environment. */
  readonly url: string;
  /** Maximum native source raster level, 0..28; geometry may refine two more levels using the same samples. */
  readonly maximumLevel: number;
  /** Actual square raster size in pixels, power-of-two 8..1024; independent of gridSize. */
  readonly tileSize: number;
  /** Metres relative to the source datum, or explicitly ellipsoidal metres. 'source' is visualization without a geodetic accuracy claim. */
  readonly heightReference: 'ellipsoid' | 'source';
  /** Optional explicit numeric height encoding (default Mapbox rgb24: base=-10000, interval=0.1). */
  readonly encoding?: TerrainHeightEncodingOptions;
  readonly scheme?: 'xyz' | 'tms';
  /** Surface vertices per side, including both geographic edges; default 65 (257 uses uint32 indices). */
  readonly gridSize?: 17 | 33 | 65 | 129 | 257;
  /** Conservative source-height range in metres, default the full representable interval of `encoding`. */
  readonly heightRange?: readonly [number, number];
  /** Coverage west/south/east/north in degrees, default the WebMercator domain. */
  readonly bounds?: readonly [number, number, number, number];
  /** Vertex normal mode: `'auto'` / `'computed'` generates halo finite-difference ECEF normals (default); `'none'` omits normals. */
  readonly normalMode?: TerrainNormalMode;
  /** Persistent `ResourceCache` binding options (`false` opts out; omitted/`true` auto-binds a `'terrain'` policy when `Viewer.resourceCache` is configured). */
  readonly cache?: boolean | TerrainCacheOptions;
}
export interface TerrainRgbConfiguration extends Omit<TerrainRgbOptions, 'cache'> {
  readonly encoding: TerrainHeightEncoding;
  readonly scheme: 'xyz' | 'tms';
  readonly gridSize: 17 | 33 | 65 | 129 | 257;
  readonly heightRange: readonly [number, number];
  readonly bounds: readonly [number, number, number, number];
  readonly normalMode: TerrainNormalMode;
  readonly cache?: false | TerrainCacheConfiguration;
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
  /** Optional double-precision tile reference elevation; when paired with relativeHeights preserves sub-millimetre fidelity. */
  readonly referenceHeight?: number;
  /** Optional float32 elevations relative to referenceHeight (NaN for NoData). */
  readonly relativeHeights?: Float32Array<ArrayBuffer>;
}
export interface TerrainRgbMeshRequest extends EllipsoidTileRequest {
  readonly source: TerrainRgbConfiguration;
  readonly plan: TerrainRgbPlan;
}
export interface TerrainRgbPreparationRequest extends TerrainRgbMeshRequest {
  readonly tiles: readonly (TerrainRgbAddress & { readonly key: string; readonly blob: Blob })[];
}
export interface TerrainRgbMesh extends TerrainMeshData {
  readonly normals?: Float32Array<ArrayBuffer>;
  readonly webMercatorT: Float32Array<ArrayBuffer>;
  readonly skirtHeight: number;
  readonly maximumGeometricError: number;
  readonly horizonPoint: readonly [number, number, number] | undefined;
  readonly referenceHeight?: number;
  readonly heightGrid?: TerrainHeightGridData;
}

const maximumLatitude = (Math.atan(Math.sinh(Math.PI)) * 180) / Math.PI;
const fields = new Set([
  'kind',
  'url',
  'maximumLevel',
  'tileSize',
  'heightReference',
  'encoding',
  'scheme',
  'gridSize',
  'heightRange',
  'bounds',
  'normalMode',
  'cache',
]);
const cacheOptionFields = new Set(['id', 'authPartition', 'contentRevision', 'enabled', 'ttlMs', 'key']);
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
  if (grid !== 17 && grid !== 33 && grid !== 65 && grid !== 129 && grid !== 257) {
    throw new TypeError('Terrain-RGB gridSize must be 17, 33, 65, 129 or 257.');
  }
  if (r.heightReference !== 'ellipsoid' && r.heightReference !== 'source') {
    throw new TypeError('Terrain-RGB heightReference must explicitly name ellipsoid or source.');
  }
  if (r.scheme !== undefined && r.scheme !== 'xyz' && r.scheme !== 'tms') {
    throw new TypeError('Terrain-RGB scheme must be xyz or tms.');
  }
  const encoding = r.encoding === undefined ? MAPBOX_TERRAIN_RGB_ENCODING : readTerrainHeightEncoding(r.encoding);
  const encodingRange = getTerrainHeightEncodingRange(encoding);
  const range = r.heightRange ?? encodingRange;
  const bounds = r.bounds ?? [-180, -maximumLatitude, 180, maximumLatitude];
  if (
    !Array.isArray(range) ||
    range.length !== 2 ||
    range.some((v) => typeof v !== 'number' || !Number.isFinite(v)) ||
    range[0] < encodingRange[0] ||
    range[1] > encodingRange[1] ||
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
  const normalMode = r.normalMode === undefined ? 'auto' : readTerrainNormalMode(r.normalMode);
  const cache = _readTerrainCache(r.cache);
  // Include the exact float32 endpoint representation once, so unloaded culling bounds also contain decoded raster values.
  return Object.freeze({
    kind: 'terrainRgb',
    url: r.url,
    maximumLevel: r.maximumLevel as number,
    tileSize: size,
    heightReference: r.heightReference,
    encoding,
    scheme: r.scheme ?? 'xyz',
    gridSize: grid,
    heightRange: Object.freeze([
      Math.min(range[0], Math.fround(range[0])),
      Math.max(range[1], Math.fround(range[1])),
    ]) as readonly [number, number],
    bounds: Object.freeze([...bounds]) as readonly [number, number, number, number],
    normalMode,
    ...(cache === undefined ? {} : { cache }),
  });
}

/**
 * Derive the `SceneResourceCache` policy definition (`category: 'terrain'`) for a Terrain-RGB source,
 * or undefined when the source explicitly opted out (`cache: false`).
 */
export function resolveTerrainCachePolicyDefinition(
  source: TerrainRgbConfiguration
): CachePolicyDefinition | undefined {
  if (source.cache === false) {
    return undefined;
  }
  const cfg = source.cache;
  const id =
    cfg?.id ??
    `terrain:${_fnv1aHex(`${source.url}|${source.scheme}|${source.encoding.kind}|${source.tileSize}`)}`;
  return readCachePolicyDefinition({
    id,
    category: 'terrain',
    authPartition: cfg?.authPartition ?? 'public',
    contentRevision: cfg?.contentRevision ?? '1',
    ...(cfg?.enabled === undefined ? {} : { enabled: cfg.enabled }),
    ...(cfg?.ttlMs === undefined ? {} : { ttlMs: cfg.ttlMs }),
    ...(cfg?.key === undefined ? {} : { key: cfg.key }),
  });
}

function _readTerrainCache(value: unknown): false | TerrainCacheConfiguration | undefined {
  if (value === undefined || value === true) {
    return undefined;
  }
  if (value === false) {
    return false;
  }
  const raw = captureResourceFields(value, cacheOptionFields, 'Terrain-RGB cache');
  const policy = readCacheSourcePolicy({
    ...(raw.enabled === undefined ? {} : { enabled: raw.enabled }),
    ...(raw.ttlMs === undefined ? {} : { ttlMs: raw.ttlMs }),
  });
  return Object.freeze({
    ...(raw.id === undefined ? {} : { id: readCacheIdentifier(raw.id, 'cache.id') }),
    authPartition:
      raw.authPartition === undefined
        ? 'public'
        : readCacheIdentifier(raw.authPartition, 'cache.authPartition'),
    contentRevision:
      raw.contentRevision === undefined
        ? '1'
        : readCacheIdentifier(raw.contentRevision, 'cache.contentRevision'),
    ...(policy.enabled === undefined ? {} : { enabled: policy.enabled }),
    ...(policy.ttlMs === undefined ? {} : { ttlMs: policy.ttlMs }),
    key: readCacheKeyRules(raw.key),
  });
}

function _fnv1aHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ c, 2246822519) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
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
      'referenceHeight',
      'heightGrid',
    ]),
    'Terrain-RGB mesh'
  );
  const count = (r.heights as Float32Array)?.length;
  if (
    !(r.heights instanceof Float32Array) ||
    !(r.vertices instanceof Float32Array) ||
    (r.normals !== undefined && (!(r.normals instanceof Float32Array) || r.normals.length !== count * 3)) ||
    !(r.webMercatorT instanceof Float32Array) ||
    (!(r.indices instanceof Uint16Array) && !(r.indices instanceof Uint32Array)) ||
    count > 70000 ||
    r.vertices.length !== count * 5 ||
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
    if (
      (!(edge instanceof Uint16Array) && !(edge instanceof Uint32Array)) ||
      edge.length < 2 ||
      edge.length > 257
    ) {
      throw new TypeError('Invalid Terrain-RGB edge stream.');
    }
  }
  for (const v of [r.minimumHeight, r.maximumHeight, r.skirtHeight, r.maximumGeometricError]) {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new TypeError('Invalid Terrain-RGB height metadata.');
    }
  }
  if (r.referenceHeight !== undefined && (typeof r.referenceHeight !== 'number' || !Number.isFinite(r.referenceHeight))) {
    throw new TypeError('Invalid Terrain-RGB referenceHeight.');
  }
  if (r.heightGrid !== undefined) {
    readTerrainHeightGridData(r.heightGrid);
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
