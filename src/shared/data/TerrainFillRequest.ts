import { Ellipsoid } from '@cesium/core';
import { captureResourceFields } from './ResourceRequest.js';
import { readEllipsoidTileRequest } from './EllipsoidTile.js';
import type { EllipsoidTileRequest } from './EllipsoidTile.js';
import { GeographicTilingScheme } from '../tiling/GeographicTilingScheme.js';
import type {
  TerrainFillInput,
  TerrainFillSource,
  TerrainIndexArray,
  TerrainMeshData,
  TerrainMeshSource,
  TerrainMeshEdges,
  TerrainTileRegion,
} from '../terrain/TerrainMeshData.js';

interface TileAddress {
  readonly x: number;
  readonly y: number;
  readonly level: number;
}
interface SourcePacket {
  readonly tile: TileAddress;
  readonly mesh: TerrainMeshSource;
  readonly dirty: boolean;
}
/** Plain wire data: edge/corner source indices preserve order; -1 is an absent corner. No tree, callbacks or native class prototypes cross the port. */
export interface TerrainFillRequest {
  readonly generateNormals?: boolean;
  readonly tile: EllipsoidTileRequest;
  readonly maximumGeometricError: number;
  readonly minimumHeight: number;
  readonly maximumHeight: number;
  readonly sources: readonly SourcePacket[];
  readonly west: readonly number[];
  readonly south: readonly number[];
  readonly east: readonly number[];
  readonly north: readonly number[];
  readonly southwest: number;
  readonly southeast: number;
  readonly northwest: number;
  readonly northeast: number;
}
const scheme = new GeographicTilingScheme();
const requestFields = new Set([
  'generateNormals',
  'tile',
  'maximumGeometricError',
  'minimumHeight',
  'maximumHeight',
  'sources',
  'west',
  'south',
  'east',
  'north',
  'southwest',
  'southeast',
  'northwest',
  'northeast',
]);
const sourceFields = new Set(['tile', 'mesh', 'dirty']);
const tileFields = new Set(['x', 'y', 'level']);
const meshFields = new Set(['center', 'vertices', 'heights', 'webMercatorT', 'normals', 'edges']);
const resultFields = new Set([
  ...meshFields,
  'indices',
  'surfaceVertexCount',
  'minimumHeight',
  'maximumHeight',
]);
const edgeFields = new Set(['west', 'south', 'east', 'north']);

/**
 * Capture one changed fill's already-admitted neighborhood for the native port, without copying its typed storage.
 * @internal
 * @param input Actual tile/radii/bounds and stable source identities. Dirty getters are sampled once at request creation.
 * @returns Plain packet; native structured clone owns the receiver's copies. Sender arrays must not be transferred away.
 */
export function captureTerrainFillRequest(input: TerrainFillInput): TerrainFillRequest {
  const sources: SourcePacket[] = [];
  const identities = new Map<TerrainFillSource, number>();
  const radii = input.ellipsoid.radii;
  const west = _captureEdge(input.west, identities, sources);
  const south = _captureEdge(input.south, identities, sources);
  const east = _captureEdge(input.east, identities, sources);
  const north = _captureEdge(input.north, identities, sources);
  return {
    ...(input.generateNormals === undefined ? {} : { generateNormals: input.generateNormals }),
    tile: { x: input.tile.x, y: input.tile.y, level: input.tile.level, radii: [radii.x, radii.y, radii.z] },
    maximumGeometricError: input.maximumGeometricError,
    minimumHeight: input.minimumHeight,
    maximumHeight: input.maximumHeight,
    sources,
    west,
    south,
    east,
    north,
    southwest: _captureSource(input.southwest, identities, sources),
    southeast: _captureSource(input.southeast, identities, sources),
    northwest: _captureSource(input.northwest, identities, sources),
    northeast: _captureSource(input.northeast, identities, sources),
  };
}
/**
 * @private Capture ordered source references; this runs once per changed CPU preparation, never on stable frames.
 */
function _captureEdge(
  edge: readonly TerrainFillSource[],
  identities: Map<TerrainFillSource, number>,
  sources: SourcePacket[]
): number[] {
  const result: number[] = [];
  for (const source of edge) {
    result.push(_captureSource(source, identities, sources));
  }
  return result;
}
/**
 * @private Deduplicate source identity and omit source triangle arrays which the fill algorithm never reads.
 */
function _captureSource(
  source: TerrainFillSource | undefined,
  identities: Map<TerrainFillSource, number>,
  sources: SourcePacket[]
): number {
  if (source === undefined) {
    return -1;
  }
  const existing = identities.get(source);
  if (existing !== undefined) {
    return existing;
  }
  const index = sources.length;
  const m = source.mesh;
  sources.push({
    tile: { x: source.tile.x, y: source.tile.y, level: source.tile.level },
    dirty: source.dirty,
    mesh: {
      center: m.center,
      vertices: m.vertices,
      heights: m.heights,
      webMercatorT: m.webMercatorT,
      edges: m.edges,
    },
  });
  identities.set(source, index);
  return index;
}

/**
 * Admit one native CPU request at the receiving Resource Worker boundary and reconstruct numeric math types.
 * @param value Unknown clone-safe request with indexed neighbors and typed geometry channels.
 * @returns Typed owned fill input; no Scene tree or renderer dependency is imported.
 * @throws TypeError for malformed addresses, source storage, edge references or height/error metadata.
 */
export function readTerrainFillRequest(value: unknown): TerrainFillInput {
  const raw = captureResourceFields(value, requestFields, 'terrain fill request');
  const tile = readEllipsoidTileRequest(raw.tile);
  const minimumHeight = _finite(raw.minimumHeight, 'minimumHeight');
  const maximumHeight = _finite(raw.maximumHeight, 'maximumHeight');
  const maximumGeometricError = _finite(raw.maximumGeometricError, 'maximumGeometricError');
  if (minimumHeight > maximumHeight || maximumGeometricError <= 0) {
    throw new TypeError('Fill height range/error is invalid.');
  }
  if (!Array.isArray(raw.sources)) {
    throw new TypeError('Fill sources must be an array.');
  }
  const sources: TerrainFillSource[] = [];
  for (const entry of raw.sources) {
    const source = captureResourceFields(entry, sourceFields, 'fill source');
    if (typeof source.dirty !== 'boolean') {
      throw new TypeError('Fill source dirty must be boolean.');
    }
    const address = _address(source.tile);
    const mesh = captureResourceFields(source.mesh, meshFields, 'fill source mesh');
    sources.push({ tile: address, mesh: _meshSource(mesh), dirty: source.dirty });
  }
  if (raw.generateNormals !== undefined && typeof raw.generateNormals !== 'boolean') {
    throw new TypeError('Fill generateNormals must be boolean.');
  }
  return {
    ...(raw.generateNormals === undefined ? {} : { generateNormals: raw.generateNormals }),
    tile: {
      x: tile.x,
      y: tile.y,
      level: tile.level,
      rectangle: scheme.tileXYToRectangle(tile.x, tile.y, tile.level),
    },
    ellipsoid: new Ellipsoid(...tile.radii),
    minimumHeight,
    maximumHeight,
    maximumGeometricError,
    west: _readEdge(raw.west, sources),
    south: _readEdge(raw.south, sources),
    east: _readEdge(raw.east, sources),
    north: _readEdge(raw.north, sources),
    southwest: _readCorner(raw.southwest, sources),
    southeast: _readCorner(raw.southeast, sources),
    northwest: _readCorner(raw.northwest, sources),
    northeast: _readCorner(raw.northeast, sources),
  };
}

/**
 * @param value Fresh Resource Worker mesh.
 * @returns Admitted layout with original transferred allocations.
 * @throws TypeError for malformed storage or index/height metadata before GPU use.
 */
export function readTerrainFillResult(value: unknown): TerrainMeshData {
  const raw = captureResourceFields(value, resultFields, 'terrain fill result');
  const source = _meshSource(raw);
  const count = source.vertices.length / 5;
  const indices = _indices(raw.indices, count, 'triangles');
  if (indices.length % 3 !== 0) {
    throw new TypeError('Terrain triangle indices must be triples.');
  }
  if (
    typeof raw.surfaceVertexCount !== 'number' ||
    !Number.isInteger(raw.surfaceVertexCount) ||
    raw.surfaceVertexCount < 3 ||
    raw.surfaceVertexCount > count
  ) {
    throw new TypeError('Terrain surface vertex count is invalid.');
  }
  const minimumHeight = _finite(raw.minimumHeight, 'minimumHeight');
  const maximumHeight = _finite(raw.maximumHeight, 'maximumHeight');
  if (minimumHeight > maximumHeight) {
    throw new TypeError('Terrain height range is reversed.');
  }
  return { ...source, indices, surfaceVertexCount: raw.surfaceVertexCount, minimumHeight, maximumHeight };
}

/**
 * @private Validate a new geographic neighbor address once; each reconstructed rectangle belongs to the received request.
 */
function _address(value: unknown): TerrainTileRegion {
  const raw = captureResourceFields(value, tileFields, 'fill source address');
  const { x, y, level } = raw;
  if (
    typeof level !== 'number' ||
    !Number.isInteger(level) ||
    level < 0 ||
    level > 30 ||
    typeof x !== 'number' ||
    !Number.isInteger(x) ||
    x < 0 ||
    x >= 2 ** (level + 1) ||
    typeof y !== 'number' ||
    !Number.isInteger(y) ||
    y < 0 ||
    y >= 2 ** level
  ) {
    throw new TypeError('Fill source address is outside the geographic quadtree.');
  }
  return { x, y, level, rectangle: scheme.tileXYToRectangle(x, y, level) };
}
/**
 * @private Validate one owned source layout, with no copies of its numeric storage.
 */
function _meshSource(raw: Record<string, unknown>): TerrainMeshSource {
  const vertices = raw.vertices;
  const heights = raw.heights;
  const mercator = raw.webMercatorT;
  const center = raw.center;
  if (
    !(vertices instanceof Float32Array) ||
    !(vertices.buffer instanceof ArrayBuffer) ||
    vertices.length < 15 ||
    vertices.length % 5 !== 0 ||
    vertices.length / 5 > 131072
  ) {
    throw new TypeError('Terrain vertices must be bounded XYZ/UV float32 storage.');
  }
  const count = vertices.length / 5;
  if (
    !(heights instanceof Float32Array) ||
    !(heights.buffer instanceof ArrayBuffer) ||
    heights.length !== count
  ) {
    throw new TypeError('Terrain height storage does not match its vertices.');
  }
  if (
    mercator !== undefined &&
    (!(mercator instanceof Float32Array) ||
      !(mercator.buffer instanceof ArrayBuffer) ||
      mercator.length !== count)
  ) {
    throw new TypeError('Terrain Mercator storage does not match its vertices.');
  }
  if (
    !Array.isArray(center) ||
    center.length !== 3 ||
    center.some((n) => typeof n !== 'number' || !Number.isFinite(n))
  ) {
    throw new TypeError('Terrain center must have three finite components.');
  }
  const edges = captureResourceFields(raw.edges, edgeFields, 'terrain edges');
  const checked: TerrainMeshEdges = {
    west: _indices(edges.west, count, 'west'),
    south: _indices(edges.south, count, 'south'),
    east: _indices(edges.east, count, 'east'),
    north: _indices(edges.north, count, 'north'),
  };
  if (
    checked.west.length < 2 ||
    checked.south.length < 2 ||
    checked.east.length < 2 ||
    checked.north.length < 2
  ) {
    throw new TypeError('Terrain edges require their two corners.');
  }
  if (
    raw.normals !== undefined &&
    (!(raw.normals instanceof Float32Array) || raw.normals.length !== count * 3)
  ) {
    throw new TypeError('Terrain normal storage does not match its vertices.');
  }
  return {
    ...(raw.normals === undefined ? {} : { normals: raw.normals as Float32Array<ArrayBuffer> }),
    vertices: vertices as Float32Array<ArrayBuffer>,
    heights: heights as Float32Array<ArrayBuffer>,
    webMercatorT: mercator as Float32Array<ArrayBuffer> | undefined,
    center: center as [number, number, number],
    edges: checked,
  };
}
/**
 * @private Only actual wire index buffers are scanned; stable render frames never revalidate them.
 */
function _indices(value: unknown, count: number, label: string): TerrainIndexArray {
  if (
    (!(value instanceof Uint16Array) && !(value instanceof Uint32Array)) ||
    !(value.buffer instanceof ArrayBuffer)
  ) {
    throw new TypeError(`Terrain ${label} indices must be uint16 or uint32.`);
  }
  for (const index of value) {
    if (index >= count) {
      throw new TypeError(`Terrain ${label} index is outside its vertices.`);
    }
  }
  return value as TerrainIndexArray;
}
/**
 * @private Rebuild ordered references to the already-admitted received sources, without cloning source objects again.
 */
function _readEdge(value: unknown, sources: readonly TerrainFillSource[]): TerrainFillSource[] {
  if (!Array.isArray(value)) {
    throw new TypeError('Fill edge must be a source-index array.');
  }
  const edge: TerrainFillSource[] = [];
  for (const index of value) {
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= sources.length) {
      throw new TypeError('Fill edge source index is invalid.');
    }
    edge.push(sources[index]!);
  }
  return edge;
}
/**
 * @private -1 is the explicit missing-corner wire value; all other indices name an admitted source.
 */
function _readCorner(value: unknown, sources: readonly TerrainFillSource[]): TerrainFillSource | undefined {
  if (value === -1) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value >= sources.length) {
    throw new TypeError('Fill corner source index is invalid.');
  }
  return sources[value];
}
/**
 * @private New wire height/error values must be finite before CPU computation.
 */
function _finite(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`Terrain ${label} must be finite.`);
  }
  return value;
}
