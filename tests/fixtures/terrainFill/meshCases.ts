import { Ellipsoid } from '@cesium/core';
import { GeographicTilingScheme } from '../../../src/shared/tiling/GeographicTilingScheme.js';
import type { TerrainFillInput, TerrainFillSource } from '../../../src/shared/terrain/TerrainMeshData.js';

export interface NativeMesh {
  center: [number, number, number];
  vertices: number[];
  heights: number[];
  webMercatorT?: number[];
  indices: number[];
  surfaceVertexCount: number | null;
  minimumHeight: number;
  maximumHeight: number;
  edges: { west: number[]; south: number[]; east: number[]; north: number[] };
}
interface Address {
  x: number;
  y: number;
  level: number;
}
export interface NativeFillCase {
  name: string;
  tile: Address;
  minimumHeight?: number;
  maximumHeight?: number;
  maximumGeometricError: number;
  edges?: { west?: string[]; south?: string[]; east?: string[]; north?: string[] };
  corners?: { southwest?: string; southeast?: string; northwest?: string; northeast?: string };
  dirtySources?: string[];
  expected: NativeMesh;
}
export interface NativeFillCases {
  sources: { name: string; tile: Address; mesh: NativeMesh }[];
  cases: NativeFillCase[];
}
const scheme = new GeographicTilingScheme();

/** Adapt independent original decoded data for both Node and native browser transport tests; does not calculate expected geometry. */
export function createFillCase(fixture: NativeFillCases, item: NativeFillCase): TerrainFillInput {
  const sources = new Map<string, TerrainFillSource>();
  for (const source of fixture.sources) {
    const m = source.mesh;
    sources.set(source.name, {
      tile: {
        ...source.tile,
        rectangle: scheme.tileXYToRectangle(source.tile.x, source.tile.y, source.tile.level),
      },
      dirty: item.dirtySources?.includes(source.name) ?? false,
      mesh: {
        center: m.center,
        vertices: new Float32Array(m.vertices),
        heights: new Float32Array(m.heights),
        webMercatorT: m.webMercatorT === undefined ? undefined : new Float32Array(m.webMercatorT),
        edges: {
          west: new Uint16Array(m.edges.west),
          south: new Uint16Array(m.edges.south),
          east: new Uint16Array(m.edges.east),
          north: new Uint16Array(m.edges.north),
        },
      },
    });
  }
  return {
    tile: { ...item.tile, rectangle: scheme.tileXYToRectangle(item.tile.x, item.tile.y, item.tile.level) },
    ellipsoid: Ellipsoid.WGS84,
    maximumGeometricError: item.maximumGeometricError,
    minimumHeight: item.minimumHeight ?? 0,
    maximumHeight: item.maximumHeight ?? 0,
    west: _edge(item.edges?.west, sources),
    south: _edge(item.edges?.south, sources),
    east: _edge(item.edges?.east, sources),
    north: _edge(item.edges?.north, sources),
    southwest: _corner(item.corners?.southwest, sources),
    southeast: _corner(item.corners?.southeast, sources),
    northwest: _corner(item.corners?.northwest, sources),
    northeast: _corner(item.corners?.northeast, sources),
  };
}
/**
 * @private Preserve ordered source identities at the independent fixture boundary.
 */
function _edge(
  names: readonly string[] | undefined,
  sources: ReadonlyMap<string, TerrainFillSource>
): TerrainFillSource[] {
  return names === undefined ? [] : names.map((name) => sources.get(name)!);
}
/**
 * @private Resolve only a supplied diagonal source, without inventing fallback geometry.
 */
function _corner(
  name: string | undefined,
  sources: ReadonlyMap<string, TerrainFillSource>
): TerrainFillSource | undefined {
  return name === undefined ? undefined : sources.get(name);
}
