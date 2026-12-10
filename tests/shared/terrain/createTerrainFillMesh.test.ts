import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { Ellipsoid } from '@cesium/core';
import { GeographicTilingScheme } from '../../../src/shared/tiling/GeographicTilingScheme.js';
import { createTerrainFillMesh } from '../../../src/shared/terrain/createTerrainFillMesh.js';
import type {
  TerrainFillInput,
  TerrainFillSource,
  TerrainMeshData,
} from '../../../src/shared/terrain/TerrainMeshData.js';

interface Address {
  x: number;
  y: number;
  level: number;
}
interface ReferenceMesh {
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
interface ReferenceCase {
  name: string;
  tile: Address;
  minimumHeight?: number;
  maximumHeight?: number;
  maximumGeometricError: number;
  edges?: { west?: string[]; south?: string[]; east?: string[]; north?: string[] };
  corners?: { southwest?: string; southeast?: string; northwest?: string; northeast?: string };
  dirtySources?: string[];
  expected: ReferenceMesh;
}
const oracle = JSON.parse(readFileSync('tests/fixtures/terrainFill/nativeMeshes.json', 'utf8')) as {
  sources: { name: string; tile: Address; mesh: ReferenceMesh }[];
  cases: ReferenceCase[];
};
const scheme = new GeographicTilingScheme();

/**
 * @private Adapt the independent decoded reference to the product's CPU layout, without performing fill math.
 */
function _source(name: string | undefined, dirty: readonly string[]): TerrainFillSource | undefined {
  if (name === undefined) {
    return undefined;
  }
  const source = oracle.sources.find((s) => s.name === name)!;
  const m = source.mesh;
  return {
    tile: {
      ...source.tile,
      rectangle: scheme.tileXYToRectangle(source.tile.x, source.tile.y, source.tile.level),
    },
    dirty: dirty.includes(name),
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
  };
}
/**
 * @private Convert the saved ordered neighbor identities; caller owns the sources for one synchronous preparation.
 */
function _edge(names: readonly string[] | undefined, dirty: readonly string[]): TerrainFillSource[] {
  return (names ?? []).map((name) => _source(name, dirty)!);
}
/**
 * @private Compare every independent native scalar, rather than reimplementing the product calculation.
 */
function _numbers(
  actual: ArrayLike<number>,
  expected: readonly number[],
  tolerance: number,
  label: string
): void {
  assert.equal(actual.length, expected.length, `${label} count`);
  for (let i = 0; i < expected.length; i++) {
    assert.ok(
      Math.abs(actual[i]! - expected[i]!) <= tolerance,
      `${label}[${i}]: ${actual[i]} != ${expected[i]}`
    );
  }
}
/**
 * @private Preserve the original positions, heights, UVs, Mercator mapping, ordered edge lists and complete triangle topology.
 */
function _compare(actual: TerrainMeshData, expected: ReferenceMesh): void {
  _numbers(actual.center, expected.center, 1e-7, 'center');
  _numbers(actual.vertices, expected.vertices, 1e-5, 'XYZ/UV');
  _numbers(actual.heights, expected.heights, 1e-5, 'height');
  assert.ok(actual.webMercatorT);
  _numbers(actual.webMercatorT, expected.webMercatorT!, 1e-6, 'Mercator T');
  _numbers(actual.indices, expected.indices, 0, 'indices');
  _numbers(actual.edges.west, expected.edges.west, 0, 'west');
  _numbers(actual.edges.south, expected.edges.south, 0, 'south');
  _numbers(actual.edges.east, expected.edges.east, 0, 'east');
  _numbers(actual.edges.north, expected.edges.north, 0, 'north');
  // Frozen _createMeshSync reads nonexistent gridWidth/gridHeight: NaN serializes as null. Keep that evidence;
  // the new explicit count describes the actual 9×9 topology, already independently compared above.
  if (expected.surfaceVertexCount === null) {
    assert.equal(expected.heights.length, 117);
    assert.equal(expected.indices.length, 576);
    assert.equal(actual.surfaceVertexCount, 81);
  } else {
    assert.equal(actual.surfaceVertexCount, expected.surfaceVertexCount);
  }
  assert.ok(Math.abs(actual.minimumHeight - expected.minimumHeight) < 1e-8);
  assert.ok(Math.abs(actual.maximumHeight - expected.maximumHeight) < 1e-8);
}

/**
 * @private Build one production input from independent original samples; no output calculation is duplicated.
 */
function _input(sample: ReferenceCase): TerrainFillInput {
  const dirty = sample.dirtySources ?? [];
  return {
    tile: {
      ...sample.tile,
      rectangle: scheme.tileXYToRectangle(sample.tile.x, sample.tile.y, sample.tile.level),
    },
    ellipsoid: Ellipsoid.WGS84,
    maximumGeometricError: sample.maximumGeometricError,
    minimumHeight: sample.minimumHeight ?? 0,
    maximumHeight: sample.maximumHeight ?? 0,
    west: _edge(sample.edges?.west, dirty),
    south: _edge(sample.edges?.south, dirty),
    east: _edge(sample.edges?.east, dirty),
    north: _edge(sample.edges?.north, dirty),
    southwest: _source(sample.corners?.southwest, dirty),
    southeast: _source(sample.corners?.southeast, dirty),
    northwest: _source(sample.corners?.northwest, dirty),
    northeast: _source(sample.corners?.northeast, dirty),
  };
}
for (const sample of oracle.cases) {
  it(`retains native fill geometry: ${sample.name}`, () =>
    _compare(createTerrainFillMesh(_input(sample)), sample.expected));
}

it('independent fixtures actually exercise both curvature grid and large corner-range fan', () => {
  assert.equal(oracle.cases.find((c) => c.name === 'curvature-grid-level-2')!.expected.heights.length, 117);
  assert.equal(
    oracle.cases.find((c) => c.name === 'large-corner-height-range-fan')!.expected.surfaceVertexCount,
    5
  );
});

it('owns its mesh output across scratch reuse and changes to neighbor storage', () => {
  const sample = oracle.cases.find((c) => c.name === 'adjacent-edges')!;
  const input = _input(sample);
  const mesh = createTerrainFillMesh(input);
  createTerrainFillMesh(_input(oracle.cases.find((c) => c.name === 'curvature-grid-level-0')!));
  _compare(mesh, sample.expected);
  // Shared source geometry is read-only during preparation and not retained by the output.
  _numbers(
    input.west[0]!.mesh.vertices,
    oracle.sources.find((s) => s.name === 'west')!.mesh.vertices,
    0,
    'source'
  );
  input.west[0]!.mesh.vertices.fill(0);
  input.west[0]!.mesh.heights.fill(0);
  _compare(mesh, sample.expected);
});

it('supports admitted triaxial geometry without invoking revolution-only box construction', () => {
  const input = _input(oracle.cases.find((c) => c.name === 'isolated-zero')!);
  const mesh = createTerrainFillMesh({
    ...input,
    ellipsoid: new Ellipsoid(3, 2, 1),
    maximumGeometricError: 1,
  });
  assert.equal(mesh.surfaceVertexCount, 5);
  assert.ok(mesh.vertices.every(Number.isFinite));
  assert.ok(mesh.center.every(Number.isFinite));
  assert.equal(mesh.minimumHeight, 0);
  assert.equal(mesh.maximumHeight, 0);
});
