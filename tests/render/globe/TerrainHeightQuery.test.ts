import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { Cartesian3, Cartographic, Ellipsoid } from '@cesium/core';
import { TerrainHeightQuery } from '../../../src/render/features/globe/TerrainHeightQuery.js';
import { GlobeSurface } from '../../../src/render/features/globe/GlobeSurface.js';
import { readGlobeConfiguration } from '../../../src/shared/protocol/GlobeProtocol.js';
import { QuadtreeTile } from '../../../src/render/features/globe/QuadtreeTile.js';
import { GeographicTilingScheme } from '../../../src/shared/tiling/GeographicTilingScheme.js';
import type { TerrainMeshData } from '../../../src/shared/terrain/TerrainMeshData.js';

class Content {
  constructor(public renderedMesh: TerrainMeshData | undefined) {}
  freeResources(): void {
    this.renderedMesh = undefined;
  }
}
type Child = 'southwestChild' | 'southeastChild' | 'northwestChild' | 'northeastChild';
interface SerializedMesh {
  center: [number, number, number];
  vertices: number[];
  heights: number[];
  indices: number[];
  surfaceVertexCount: number;
  minimumHeight: number;
  maximumHeight: number;
  edges: { west: number[]; south: number[]; east: number[]; north: number[] };
}
interface Sample {
  name: string;
  radii: [number, number, number];
  nodes: { path: Child[]; mesh: SerializedMesh | null }[];
  point: [number, number, number];
  height: number | null;
}
const original = JSON.parse(readFileSync('tests/fixtures/cameraInput/nativeHeight.json', 'utf8')) as {
  samples: Sample[];
};
/** Reconstitute independent native numeric input; no product geometry algorithm produces expected data. */
function mesh(raw: SerializedMesh): TerrainMeshData {
  return {
    ...raw,
    vertices: new Float32Array(raw.vertices),
    heights: new Float32Array(raw.heights),
    webMercatorT: undefined,
    indices: new Uint16Array(raw.indices),
    edges: {
      west: new Uint16Array(raw.edges.west),
      south: new Uint16Array(raw.edges.south),
      east: new Uint16Array(raw.edges.east),
      north: new Uint16Array(raw.edges.north),
    },
  };
}
/** Use only the explicit existing branch in the frozen original tree. */
function fixture(sample: Sample) {
  const ellipsoid = new Ellipsoid(...sample.radii);
  const roots = QuadtreeTile.createLevelZeroTiles<Content>(new GeographicTilingScheme({ ellipsoid }));
  for (const node of sample.nodes) {
    let tile = roots[0]!;
    for (const child of node.path) {
      tile = tile[child];
    }
    if (node.mesh !== null) {
      tile.data = new Content(mesh(node.mesh));
    }
  }
  return {
    ellipsoid,
    roots,
    query: new TerrainHeightQuery(roots, ellipsoid),
    point: new Cartographic(...sample.point),
  };
}

for (const sample of original.samples) {
  it(`original Globe.getHeight: ${sample.name}`, () => {
    const f = fixture(sample);
    const actual = f.query.getHeight(f.point);
    if (sample.height === null) {
      assert.equal(actual, undefined);
    } else {
      assert.ok(
        actual !== undefined && Math.abs(actual - sample.height) < 1e-4,
        `${actual} != ${sample.height}`
      );
    }
  });
}
it('ellipsoid navigation uses geodetic zero while terrain navigation retains missing and negative mesh heights', () => {
  const sample = original.samples.find((item) => item.name === 'negative-height-and-backfaces')!;
  const { point, query } = fixture(sample);
  const terrain = {
    kind: 'terrainRgb',
    url: 'https://fixture.test/{z}/{x}/{y}.png',
    maximumLevel: 4,
    tileSize: 512,
    heightReference: 'source',
  };
  for (const source of [undefined, terrain]) {
    // Construct the real geographic owner before GPU publication, then provide the captured native mesh tree.
    const globe = Reflect.construct(GlobeSurface, [
      undefined,
      { maximumNativeRequests: 8 },
      readGlobeConfiguration({ terrain: source }),
      1,
    ]) as GlobeSurface;
    assert.equal(globe.getHeight(point), undefined);
    assert.equal(globe.getCameraCollisionHeight(point), source === undefined ? 0 : undefined);
    Object.assign(globe, { _heightQuery: query });
    const meshHeight = globe.getHeight(point)!;
    assert.ok(meshHeight < 0 && Math.abs(meshHeight - sample.height!) < 1e-4);
    assert.equal(globe.getCameraCollisionHeight(point), source === undefined ? 0 : meshHeight);
  }
});
it('height lookup never materializes unused children or retains a freed mesh', () => {
  const f = fixture(original.samples[0]!);
  const root = f.roots[0]!;
  for (let i = 0; i < 20; i++) {
    f.query.getHeight(f.point);
  }
  assert.equal(root.findExistingChild(f.point), undefined);
  root.data!.freeResources();
  assert.equal(f.query.getHeight(f.point), undefined);
});
it('height is independent of query altitude and an empty/out-of-region tree has no height', () => {
  const f = fixture(original.samples[0]!);
  const height = f.query.getHeight(f.point);
  f.point.height = -1e6;
  assert.equal(f.query.getHeight(f.point), height);
  assert.equal(new TerrainHeightQuery<Content>([], f.ellipsoid).getHeight(f.point), undefined);
  assert.equal(new TerrainHeightQuery([f.roots[1]!], f.ellipsoid).getHeight(f.point), undefined);
});
it('the deepest published mesh owns a miss instead of falling back to a different surface', () => {
  const f = fixture(original.samples[1]!);
  const last = original.samples[1]!.nodes.at(-1)!;
  let tile = f.roots[0]!;
  for (const child of last.path) {
    tile = tile[child];
  }
  const old = tile.data!.renderedMesh!;
  tile.data!.renderedMesh = { ...old, indices: new Uint16Array() };
  assert.equal(f.query.getHeight(f.point), undefined);
});
it('already-admitted triaxial ellipsoids use their exact normal chord rather than the rotational-only core method', () => {
  const ellipsoid = new Ellipsoid(7000000, 6000000, 5000000);
  const point = new Cartographic(-1.9, 0.43, 0);
  const p = ellipsoid.cartographicToCartesian(new Cartographic(point.longitude, point.latitude, 120));
  const normal = ellipsoid.geodeticSurfaceNormalCartographic(point);
  const east = Cartesian3.normalize(
    Cartesian3.cross(Cartesian3.UNIT_Z, normal, new Cartesian3()),
    new Cartesian3()
  );
  const north = Cartesian3.cross(normal, east, new Cartesian3());
  const vertices: number[] = [];
  for (const [x, y] of [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ]) {
    vertices.push(
      500 * x! * east.x + 500 * y! * north.x,
      500 * x! * east.y + 500 * y! * north.y,
      500 * x! * east.z + 500 * y! * north.z,
      0,
      0
    );
  }
  const roots = QuadtreeTile.createLevelZeroTiles<Content>(new GeographicTilingScheme({ ellipsoid }));
  const m: TerrainMeshData = {
    center: [p.x, p.y, p.z],
    vertices: new Float32Array(vertices),
    heights: new Float32Array(4).fill(120),
    webMercatorT: undefined,
    indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
    surfaceVertexCount: 4,
    minimumHeight: 120,
    maximumHeight: 120,
    edges: {
      west: new Uint16Array([0, 3]),
      south: new Uint16Array([1, 0]),
      east: new Uint16Array([2, 1]),
      north: new Uint16Array([3, 2]),
    },
  };
  roots[0]!.data = new Content(m);
  assert.ok(Math.abs(new TerrainHeightQuery(roots, ellipsoid).getHeight(point)! - 120) < 1e-4);
});
