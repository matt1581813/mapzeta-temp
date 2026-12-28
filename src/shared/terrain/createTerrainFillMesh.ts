import {
  Cartesian2,
  Cartesian3,
  Cartographic,
  Math as CesiumMath,
  Rectangle,
  WebMercatorProjection,
} from '@cesium/core';
import { createTerrainGridIndices } from '../tiling/createTerrainGridIndices.js';
import { createTerrainBoundingBox } from './createTerrainBoundingBox.js';
import { writeConstantTerrainGrid } from './writeConstantTerrainGrid.js';
import { createTerrainGridEdges } from './createTerrainGridEdges.js';
import type {
  TerrainFillInput,
  TerrainFillSource,
  TerrainIndexArray,
  TerrainMeshData,
  TerrainMeshSource,
  TerrainTileRegion,
} from './TerrainMeshData.js';

// Adapted from frozen Cesium TerrainFillMesh (Apache-2.0). Normals/materials are outside this unlit XYZ/UV slice.
// All calculations are synchronous in one worker; no scratch escapes, survives an await or retains neighbor resources.
const uvScratch = new Cartesian2();
const secondUvScratch = new Cartesian2();
const cartographic = new Cartographic();
const position = new Cartesian3();
const gridPositions = Array.from({ length: 117 }, () => new Cartesian3());
type Edge = 'west' | 'south' | 'east' | 'north';

/**
 * Prepare the original neighbor-constrained fan or curvature grid from already-owned terrain geometry.
 * @internal
 * @param input Stable tile/ellipsoid, surface bounds, geometric error and CCW ordered neighbor edges/corners.
 * @returns Owned CPU XYZ/UV, heights, Mercator mapping, uint16 triangles and original ordered surface edges.
 * @throws Error if native ellipsoid/box mathematics fail; no scene state is published by this calculation.
 */
export function createTerrainFillMesh(input: TerrainFillInput): TerrainMeshData {
  let nw = _corner(input, input.northwest, input.north, 'south', input.west, 'east', 0, 1);
  let sw = _corner(input, input.southwest, input.west, 'east', input.south, 'north', 0, 0);
  let se = _corner(input, input.southeast, input.south, 'north', input.east, 'west', 1, 0);
  let ne = _corner(input, input.northeast, input.east, 'west', input.north, 'south', 1, 1);
  // Order is part of the original result: later missing corners may use the newly filled earlier corner.
  nw = _missingCorner(nw, sw, ne, se, input);
  sw = _missingCorner(sw, nw, se, ne, input);
  se = _missingCorner(se, sw, ne, nw, input);
  ne = _missingCorner(ne, se, nw, sw, input);
  const minimum = Math.min(nw, sw, se, ne);
  const maximum = Math.max(nw, sw, se, ne);
  const middle = (minimum + maximum) * 0.5;
  const radius = input.ellipsoid.maximumRadius;
  const maximumWidth = Math.acos((radius - input.maximumGeometricError) / radius) * 4 * 1.5;
  if (input.tile.rectangle.width > maximumWidth && maximum - minimum <= input.maximumGeometricError) {
    return _curvatureGrid(input, maximum);
  }

  const centerCartographic = Rectangle.center(input.tile.rectangle, new Cartographic());
  centerCartographic.height = middle;
  const center = input.ellipsoid.cartographicToCartesian(centerCartographic);
  const capacity =
    5 +
    _edgeCapacity(input.west, 'east') +
    _edgeCapacity(input.south, 'north') +
    _edgeCapacity(input.east, 'west') +
    _edgeCapacity(input.north, 'south');
  const writer = new FillFanWriter([center.x, center.y, center.z], capacity, minimum, maximum);
  writer.corner(input, 0, 1, nw, 1);
  writer.edge(input, input.west, 'east');
  const southwestIndex = writer.count;
  writer.corner(input, 0, 0, sw, 0);
  writer.edge(input, input.south, 'north');
  const southeastIndex = writer.count;
  writer.corner(input, 1, 0, se, 0);
  writer.edge(input, input.east, 'west');
  const northeastIndex = writer.count;
  writer.corner(input, 1, 1, ne, 1);
  writer.edge(input, input.north, 'south');

  // Edge samples widen the bounding range but do not change the already-chosen RTC center or middle height.
  const box = createTerrainBoundingBox(
    input.tile.rectangle,
    writer.minimumHeight,
    writer.maximumHeight,
    input.ellipsoid
  );
  const southMercator = WebMercatorProjection.geodeticLatitudeToMercatorAngle(input.tile.rectangle.south);
  const inverseMercatorHeight =
    1 / (WebMercatorProjection.geodeticLatitudeToMercatorAngle(input.tile.rectangle.north) - southMercator);
  const centerT =
    (WebMercatorProjection.geodeticLatitudeToMercatorAngle(centerCartographic.latitude) - southMercator) *
    inverseMercatorHeight;
  const centerIndex = writer.count;
  // Native fan position uses the final OBB center, not the geodetic rectangle center.
  writer.vertex(box.center.x, box.center.y, box.center.z, 0.5, 0.5, middle, centerT);
  const indices = new Uint16Array(centerIndex * 3);
  let cursor = 0;
  for (let i = 0; i < centerIndex - 1; i++) {
    indices[cursor++] = centerIndex;
    indices[cursor++] = i;
    indices[cursor++] = i + 1;
  }
  indices[cursor++] = centerIndex;
  indices[cursor++] = centerIndex - 1;
  indices[cursor] = 0;
  const west = _reverseIndices(southwestIndex, 0);
  const south = _reverseIndices(southeastIndex, southwestIndex);
  const east = _reverseIndices(northeastIndex, southeastIndex);
  const north = new Uint16Array(centerIndex - northeastIndex + 1);
  north[0] = 0;
  for (let i = centerIndex - 1, j = 1; i >= northeastIndex; i--, j++) {
    north[j] = i;
  }
  return {
    center: writer.center,
    vertices: writer.vertices.subarray(0, writer.count * 5),
    heights: writer.heights.subarray(0, writer.count),
    webMercatorT: writer.webMercatorT.subarray(0, writer.count),
    indices,
    surfaceVertexCount: writer.count,
    minimumHeight: writer.minimumHeight,
    maximumHeight: writer.maximumHeight,
    edges: { west, south, east, north },
  };
}

/**
 * @private Keep the first known adjacent/opposite height, then the original bounds midpoint.
 */
function _missingCorner(
  value: number | undefined,
  a: number | undefined,
  b: number | undefined,
  opposite: number | undefined,
  input: TerrainFillInput
): number {
  if (value !== undefined) {
    return value;
  }
  if (a !== undefined && b !== undefined) {
    return (a + b) * 0.5;
  }
  return a ?? b ?? opposite ?? (input.minimumHeight + input.maximumHeight) * 0.5;
}

/**
 * @private Select a native edge list explicitly; their order determines both interpolation and fan topology.
 */
function _indices(mesh: TerrainMeshSource, edge: Edge): TerrainIndexArray {
  switch (edge) {
    case 'west':
      return mesh.edges.west;
    case 'south':
      return mesh.edges.south;
    case 'east':
      return mesh.edges.east;
    case 'north':
      return mesh.edges.north;
  }
}

/**
 * @private Sum only boundary lengths, to allocate the same bounded upper estimate without a second vertex scan.
 */
function _edgeCapacity(sources: readonly TerrainFillSource[], edge: Edge): number {
  let count = 0;
  for (const source of sources) {
    count += _indices(source.mesh, edge).length;
  }
  return count;
}

/**
 * Transform one admitted source UV into target-tile UV, preserving original antimeridian and floating-point rules.
 * @private
 * @param source Geographic 2×1 quadtree tile owning the mesh.
 * @param target Geographic destination tile.
 * @param mesh Already-decoded source vertex layout.
 * @param index Source vertex index from an owned edge list.
 * @param result Reusable UV output; no vertex objects are allocated.
 * @returns The supplied result.
 */
function _targetUv(
  source: TerrainTileRegion,
  target: TerrainTileRegion,
  mesh: TerrainMeshSource,
  index: number,
  result: Cartesian2
): Cartesian2 {
  const u = mesh.vertices[index * 5 + 3]!;
  const v = mesh.vertices[index * 5 + 4]!;
  const r = source.rectangle;
  const t = target.rectangle;
  let west = r.west;
  let east = r.east;
  if (target.x === 0 && u === 1 && source.x === 2 ** (source.level + 1) - 1) {
    west -= 2 * Math.PI;
    east -= 2 * Math.PI;
  } else if (source.x === 0 && u === 0 && target.x === 2 ** (target.level + 1) - 1) {
    west += 2 * Math.PI;
    east += 2 * Math.PI;
  }
  const width = east - west;
  const umin = (t.west - west) / width;
  const umax = (t.east - west) / width;
  const height = r.north - r.south;
  const vmin = (t.south - r.south) / height;
  const vmax = (t.north - r.south) / height;
  result.x = (u - umin) / (umax - umin);
  result.y = (v - vmin) / (vmax - vmin);
  // Frozen transform used Math.EPSILON5 (undefined), so its corner snaps never ran. Preserve that behavior here.
  return result;
}

/**
 * @private Resolve a corner by adjacent exact/interpolated samples, then diagonal, then nearest edge endpoints.
 */
function _corner(
  input: TerrainFillInput,
  diagonal: TerrainFillSource | undefined,
  previous: readonly TerrainFillSource[],
  previousEdge: Edge,
  next: readonly TerrainFillSource[],
  nextEdge: Edge,
  u: number,
  v: number
): number | undefined {
  const previousHeight = _cornerOnEdge(input.tile, previous, previousEdge, false, u, v);
  if (previousHeight !== undefined) {
    return previousHeight;
  }
  const nextHeight = _cornerOnEdge(input.tile, next, nextEdge, true, u, v);
  if (nextHeight !== undefined) {
    return nextHeight;
  }
  if (diagonal !== undefined && !diagonal.dirty) {
    const indices =
      u === 0
        ? v === 0
          ? diagonal.mesh.edges.east
          : diagonal.mesh.edges.south
        : v === 0
          ? diagonal.mesh.edges.north
          : diagonal.mesh.edges.west;
    return diagonal.mesh.heights[indices[0]!];
  }
  const a = _nearestHeight(previous, previousEdge, false);
  const b = _nearestHeight(next, nextEdge, true);
  return a !== undefined && b !== undefined ? (a + b) * 0.5 : (a ?? b);
}

/**
 * @private Original monotonic edge search; dirty fills cannot supply a fresh corner height.
 */
function _cornerOnEdge(
  target: TerrainTileRegion,
  sources: readonly TerrainFillSource[],
  edge: Edge,
  isNext: boolean,
  u: number,
  v: number
): number | undefined {
  const source = sources[isNext ? 0 : sources.length - 1];
  if (source === undefined || source.dirty) {
    return undefined;
  }
  const indices = _indices(source.mesh, edge);
  if (indices.length === 0) {
    return undefined;
  }
  const endpoint = indices[isNext ? 0 : indices.length - 1]!;
  const endpointUv = _targetUv(source.tile, target, source.mesh, endpoint, uvScratch);
  if (endpointUv.x === u && endpointUv.y === v) {
    return source.mesh.heights[endpoint];
  }
  const compareU = edge === 'north' || edge === 'south';
  const increasing = edge === 'west' || edge === 'north';
  const value = compareU ? u : v;
  let low = 0;
  let high = indices.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const index = indices[middle]!;
    const uv = _targetUv(source.tile, target, source.mesh, index, uvScratch);
    const delta = ((compareU ? uv.x : uv.y) - value) * (increasing ? 1 : -1);
    if (delta < 0) {
      low = middle + 1;
    } else if (delta > 0) {
      high = middle - 1;
    } else {
      return source.mesh.heights[index];
    }
  }
  // Outside an edge's actual coverage: let the original adjacent/diagonal/fallback precedence decide.
  if (low === 0 || low === indices.length) {
    return undefined;
  }
  const before = indices[low - 1]!;
  const after = indices[low]!;
  const a = _targetUv(source.tile, target, source.mesh, before, uvScratch);
  const b = _targetUv(source.tile, target, source.mesh, after, secondUvScratch);
  const ratio = compareU ? (u - a.x) / (b.x - a.x) : (v - a.y) / (b.y - a.y);
  return CesiumMath.lerp(source.mesh.heights[before]!, source.mesh.heights[after]!, ratio);
}

/**
 * @private Find the first usable nearest endpoint in the original edge traversal direction.
 */
function _nearestHeight(
  sources: readonly TerrainFillSource[],
  edge: Edge,
  isNext: boolean
): number | undefined {
  const step = isNext ? 1 : -1;
  const end = isNext ? sources.length : -1;
  for (let i = isNext ? 0 : sources.length - 1; i !== end; i += step) {
    const source = sources[i]!;
    if (source.dirty) {
      continue;
    }
    const indices = _indices(source.mesh, edge);
    const index = indices[isNext ? 0 : indices.length - 1];
    if (index !== undefined) {
      return source.mesh.heights[index];
    }
  }
  return undefined;
}

/**
 * @private Allocate one original reverse-ordered edge, including its two corners.
 */
function _reverseIndices(from: number, to: number): Uint16Array<ArrayBuffer> {
  const indices = new Uint16Array(from - to + 1);
  for (let i = from; i >= to; i--) {
    indices[from - i] = i;
  }
  return indices;
}

/** Bounded preparation-local buffer writer. The input neighbors are read only and never retained by the result. */
class FillFanWriter {
  readonly vertices: Float32Array<ArrayBuffer>;
  readonly heights: Float32Array<ArrayBuffer>;
  readonly webMercatorT: Float32Array<ArrayBuffer>;
  count = 0;
  /**
   * @param center Native fan RTC center.
   * @param capacity Upper bound from neighbor edge lengths.
   * @param minimumHeight Initial corner minimum.
   * @param maximumHeight Initial corner maximum.
   */
  constructor(
    readonly center: readonly [number, number, number],
    capacity: number,
    public minimumHeight: number,
    public maximumHeight: number
  ) {
    this.vertices = new Float32Array(capacity * 5);
    this.heights = new Float32Array(capacity);
    this.webMercatorT = new Float32Array(capacity);
  }
  /** Write a scalar vertex and extend the unrounded surface-height range.
   * @returns No value.
   */
  vertex(x: number, y: number, z: number, u: number, v: number, height: number, mercatorT: number): void {
    const index = this.count++;
    const offset = index * 5;
    this.vertices[offset] = x - this.center[0];
    this.vertices[offset + 1] = y - this.center[1];
    this.vertices[offset + 2] = z - this.center[2];
    this.vertices[offset + 3] = u;
    this.vertices[offset + 4] = v;
    this.heights[index] = height;
    this.webMercatorT[index] = mercatorT;
    this.minimumHeight = Math.min(this.minimumHeight, height);
    this.maximumHeight = Math.max(this.maximumHeight, height);
  }
  /** Generate the original geodetic corner, retaining its exact supplied height.
   * @returns No value.
   */
  corner(input: TerrainFillInput, u: number, v: number, height: number, mercatorT: number): void {
    const rectangle = input.tile.rectangle;
    cartographic.longitude = CesiumMath.lerp(rectangle.west, rectangle.east, u);
    cartographic.latitude = CesiumMath.lerp(rectangle.south, rectangle.north, v);
    cartographic.height = height;
    input.ellipsoid.cartographicToCartesian(cartographic, position);
    this.vertex(position.x, position.y, position.z, u, v, height, mercatorT);
  }
  /** Copy the actual decoded neighbor positions; recomputing their geodetic position would break shared edges.
   * @returns No value.
   */
  edge(input: TerrainFillInput, sources: readonly TerrainFillSource[], edge: Edge): void {
    const compareU = edge === 'south' || edge === 'north';
    const rectangle = input.tile.rectangle;
    const southMercator = WebMercatorProjection.geodeticLatitudeToMercatorAngle(rectangle.south);
    const inverseMercatorHeight =
      1 / (WebMercatorProjection.geodeticLatitudeToMercatorAngle(rectangle.north) - southMercator);
    for (const source of sources) {
      // Preserve native behavior: dirty fills are skipped for corner choice, but their edge samples are still copied.
      const mesh = source.mesh;
      const lastOffset = (this.count - 1) * 5;
      const lastU = this.vertices[lastOffset + 3]!;
      const lastV = this.vertices[lastOffset + 4]!;
      for (const index of _indices(mesh, edge)) {
        const uv = _targetUv(source.tile, input.tile, mesh, index, uvScratch);
        const u = uv.x;
        const v = uv.y;
        const component = compareU ? u : v;
        if (component < 0 || component > 1) {
          continue;
        }
        if (Math.abs(u - lastU) < CesiumMath.EPSILON5 && Math.abs(v - lastV) < CesiumMath.EPSILON5) {
          continue;
        }
        const cornerU = Math.abs(u) < CesiumMath.EPSILON5 || Math.abs(u - 1) < CesiumMath.EPSILON5;
        const cornerV = Math.abs(v) < CesiumMath.EPSILON5 || Math.abs(v - 1) < CesiumMath.EPSILON5;
        if (cornerU && cornerV) {
          continue;
        }
        const latitude = CesiumMath.lerp(rectangle.south, rectangle.north, v);
        const mercatorT =
          mesh.webMercatorT === undefined
            ? v
            : (WebMercatorProjection.geodeticLatitudeToMercatorAngle(latitude) - southMercator) *
              inverseMercatorHeight;
        const offset = index * 5;
        this.vertex(
          mesh.vertices[offset]! + mesh.center[0],
          mesh.vertices[offset + 1]! + mesh.center[1],
          mesh.vertices[offset + 2]! + mesh.center[2],
          u,
          v,
          mesh.heights[index]!,
          mercatorT
        );
      }
    }
  }
}

/**
 * @private Original constant 9×9 heightmap and skirts, selected only when curvature exceeds acceptable fan error.
 */
function _curvatureGrid(input: TerrainFillInput, height: number): TerrainMeshData {
  const rectangle = input.tile.rectangle;
  const center = input.ellipsoid.cartographicToCartesian(Rectangle.center(rectangle));
  const native = new Rectangle(
    (rectangle.west * 180) / Math.PI,
    (rectangle.south * 180) / Math.PI,
    (rectangle.east * 180) / Math.PI,
    (rectangle.north * 180) / Math.PI
  );
  const skirtHeight = Math.min(
    ((input.ellipsoid.maximumRadius * 2 * Math.PI * 0.25) / (9 * 2) / 2 ** input.tile.level) * 4,
    1000
  );
  const vertices = new Float32Array(117 * 5);
  const heights = new Float32Array(117);
  const webMercatorT = new Float32Array(117);
  writeConstantTerrainGrid({
    ellipsoid: input.ellipsoid,
    rectangle,
    nativeRectangle: native,
    center,
    width: 9,
    height,
    skirtHeight,
    positions: gridPositions,
    vertices,
    heights,
    webMercatorT,
  });
  return {
    center: [center.x, center.y, center.z],
    vertices,
    heights,
    webMercatorT,
    indices: createTerrainGridIndices(9),
    surfaceVertexCount: 81,
    minimumHeight: height,
    maximumHeight: height,
    edges: createTerrainGridEdges(9),
  };
}
