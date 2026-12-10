import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { Cartesian3, Math as CesiumMath } from '@cesium/core';
import { GeographicTilingScheme } from '../../../src/shared/tiling/GeographicTilingScheme.js';
import { createTerrainFillMesh } from '../../../src/shared/terrain/createTerrainFillMesh.js';
import type { TerrainMeshData } from '../../../src/shared/terrain/TerrainMeshData.js';
import { createEllipsoidTerrainMesh } from '../../../src/resource/loaders/createEllipsoidTerrainMesh.js';
import { createTerrainGridIndices } from '../../../src/shared/tiling/createTerrainGridIndices.js';
import { QuadtreeTile, TileSelection } from '../../../src/render/features/globe/QuadtreeTile.js';
import { TerrainFill } from '../../../src/render/features/globe/TerrainFill.js';
import type {
  TerrainFillContent,
  TerrainFillNeighbor,
  TerrainFillPreparer,
} from '../../../src/render/features/globe/TerrainFill.js';
import { TerrainFillPropagation } from '../../../src/render/features/globe/TerrainFillPropagation.js';

type Tile = QuadtreeTile<Content>;
interface NativeSource {
  name: string;
  mesh: {
    center: [number, number, number];
    vertices: number[];
    heights: number[];
    webMercatorT: number[];
    indices: number[];
    minimumHeight: number;
    maximumHeight: number;
    edges: { west: number[]; south: number[]; east: number[]; north: number[] };
  };
}
const reference = JSON.parse(readFileSync('tests/fixtures/terrainFill/nativeMeshes.json', 'utf8')) as {
  sources: NativeSource[];
};

/** External geometry availability is controlled; all traversal and fill math are actual production code. */
class Content implements TerrainFillContent<Content> {
  terrainSource: TerrainFillNeighbor<Content> | undefined;
  fill: TerrainFill<Content> | undefined;
  /**
   * @returns No value; release only this test owner's CPU mesh records.
   */
  freeResources(): void {
    this.fill?.clear();
    this.fill = undefined;
    this.terrainSource = undefined;
  }
}
/** Native preparation boundary can complete immediately or be held to emulate a real asynchronous Resource job. */
class Preparer implements TerrainFillPreparer<Content> {
  hold = false;
  prepared = 0;
  waiting: TerrainFill<Content> | undefined;
  /**
   * @param tile Actual destination identity.
   * @returns New fill with native WGS84 error and zero default bounds.
   */
  createFill(tile: Tile): TerrainFill<Content> {
    return new TerrainFill(tile, (6378137 * 2 * Math.PI * 0.25) / (64 * 2) / 2 ** tile.level, 0, 0);
  }
  /**
   * @param fill Actual dirty source.
   * @returns Whether its CPU output is available for downstream propagation.
   */
  prepareFill(fill: TerrainFill<Content>): boolean {
    if (this.hold) {
      this.waiting = fill;
      return false;
    }
    this.prepared++;
    const revision = fill.revision;
    assert.equal(fill.publish(createTerrainFillMesh(fill), revision), true);
    return true;
  }
}

/**
 * @private Decode the independent original Heightmap fixture without duplicating source or fill geometry calculations.
 */
function _nativeMesh(name: string): TerrainMeshData {
  const m = reference.sources.find((s) => s.name === name)!.mesh;
  return {
    center: m.center,
    vertices: new Float32Array(m.vertices),
    heights: new Float32Array(m.heights),
    webMercatorT: new Float32Array(m.webMercatorT),
    indices: new Uint16Array(m.indices),
    minimumHeight: m.minimumHeight,
    maximumHeight: m.maximumHeight,
    surfaceVertexCount: 9,
    edges: {
      west: new Uint16Array(m.edges.west),
      south: new Uint16Array(m.edges.south),
      east: new Uint16Array(m.edges.east),
      north: new Uint16Array(m.edges.north),
    },
  };
}
/**
 * @private Prepare actual terrain geometry for refined-source topology cases; numerical expectations remain independent original assertions.
 */
function _zeroMesh(tile: Tile): TerrainMeshData {
  const base = createEllipsoidTerrainMesh({
    x: tile.x,
    y: tile.y,
    level: tile.level,
    radii: [6378137, 6378137, 6356752.3142451793],
  });
  const heights = new Float32Array(320);
  heights.fill(-base.skirtHeight, 256);
  const west = new Uint16Array(16);
  const south = new Uint16Array(16);
  const east = new Uint16Array(16);
  const north = new Uint16Array(16);
  for (let i = 0; i < 16; i++) {
    west[i] = (15 - i) * 16;
    south[i] = 255 - i;
    east[i] = (i + 1) * 16 - 1;
    north[i] = i;
  }
  return {
    ...base,
    heights,
    webMercatorT: undefined,
    indices: createTerrainGridIndices(),
    surfaceVertexCount: 256,
    minimumHeight: 0,
    maximumHeight: 0,
    edges: { west, south, east, north },
  };
}
/**
 * @private Publish a native terrain result at the original external availability boundary.
 */
function _real(tile: Tile, mesh: TerrainMeshData): void {
  tile.data ??= new Content();
  tile.data.fill?.clear();
  tile.data.fill = undefined;
  tile.data.terrainSource = { tile, mesh, dirty: false };
}
/**
 * @private Use the exact center and surrounding identities in original TerrainFillMeshSpec.
 */
function _fixture() {
  const roots = QuadtreeTile.createLevelZeroTiles<Content>(new GeographicTilingScheme());
  const center = roots[0]!.northeastChild.southwestChild.northeastChild.southwestChild;
  const west = center.findTileToWest(roots)!;
  const south = center.findTileToSouth(roots)!;
  const east = center.findTileToEast(roots)!;
  const north = center.findTileToNorth(roots)!;
  const southwest = west.findTileToSouth(roots)!;
  const southeast = east.findTileToSouth(roots)!;
  const northwest = west.findTileToNorth(roots)!;
  const northeast = east.findTileToNorth(roots)!;
  for (const [tile, name] of [
    [west, 'west'],
    [south, 'south'],
    [east, 'east'],
    [north, 'north'],
    [southwest, 'southwest'],
    [southeast, 'southeast'],
    [northwest, 'northwest'],
    [northeast, 'northeast'],
  ] as const) {
    _real(tile, _nativeMesh(name));
  }
  center.data = new Content();
  const preparer = new Preparer();
  const propagation = new TerrainFillPropagation(roots, preparer);
  return {
    roots,
    center,
    west,
    south,
    east,
    north,
    southwest,
    southeast,
    northwest,
    northeast,
    preparer,
    propagation,
    frame: 0,
  };
}
/**
 * @private Original markRendered contract, with ancestors marked REFINED only when not yet visited this frame.
 */
function _mark(tile: Tile, frame: number): void {
  tile.data ??= new Content();
  tile.lastSelectionFrame = frame;
  tile.lastSelection = TileSelection.RENDERED;
  for (let parent = tile.parent; parent !== undefined; parent = parent.parent) {
    if (parent.lastSelectionFrame !== frame) {
      parent.lastSelectionFrame = frame;
      parent.lastSelection = TileSelection.REFINED;
    }
  }
}
/**
 * @private Run the actual propagation followed by the original draw-preparation update of remaining terminal fills.
 */
function _step(f: ReturnType<typeof _fixture>, tiles: Tile[]): void {
  f.frame++;
  for (const tile of tiles) {
    _mark(tile, f.frame);
  }
  f.propagation.begin(tiles, f.frame);
  assert.equal(f.propagation.advance(), true);
  for (const tile of tiles) {
    const fill = tile.data?.fill;
    if (fill?.changedThisFrame) {
      assert.equal(f.preparer.prepareFill(fill), true);
    }
  }
}
/**
 * @private Compare actual geometry against original UV/height assertions, without evaluating the generating formula.
 */
function _height(fill: TerrainFill<Content>, u: number, v: number): number {
  const m = fill.source!.mesh;
  for (let i = 0; i < m.vertices.length / 5; i++) {
    if (Math.abs(m.vertices[i * 5 + 3]! - u) < 1e-5 && Math.abs(m.vertices[i * 5 + 4]! - v) < 1e-5) {
      const rectangle = fill.tile.rectangle;
      const height = m.heights[i]!;
      const actual = new Cartesian3(
        m.vertices[i * 5]! + m.center[0],
        m.vertices[i * 5 + 1]! + m.center[1],
        m.vertices[i * 5 + 2]! + m.center[2]
      );
      const expected = Cartesian3.fromRadians(
        CesiumMath.lerp(rectangle.west, rectangle.east, u),
        CesiumMath.lerp(rectangle.south, rectangle.north, v),
        height
      );
      assert.ok(
        Cartesian3.equalsEpsilon(actual, expected, 0, 1),
        'original getHeight also checks ECEF position within one metre'
      );
      return height;
    }
  }
  assert.fail(`Missing original vertex ${u},${v}`);
}
/**
 * @private Retain identity assertions for all neighbor records, including mesh identity rather than just equal coordinates.
 */
function _edge(actual: readonly TerrainFillNeighbor<Content>[], expected: Tile[]): void {
  assert.deepEqual(
    actual.map((s) => s.tile),
    expected
  );
  for (let i = 0; i < actual.length; i++) {
    assert.equal(actual[i]!.mesh, expected[i]!.data!.terrainSource!.mesh);
  }
}
/**
 * @private Describe independent tree identities for scheduling comparisons; these test tuples never enter a product frame.
 */
function _neighborhood(fill: TerrainFill<Content>): unknown {
  return {
    west: fill.west.map(_address),
    south: fill.south.map(_address),
    east: fill.east.map(_address),
    north: fill.north.map(_address),
    southwest: _address(fill.southwest),
    southeast: _address(fill.southeast),
    northwest: _address(fill.northwest),
    northeast: _address(fill.northeast),
  };
}
/**
 * @private Compare geographic owners across independent test trees without treating equal heights as equal dependencies.
 */
function _address(source: TerrainFillNeighbor<Content> | undefined): readonly number[] | undefined {
  return source === undefined ? undefined : [source.tile.x, source.tile.y, source.tile.level];
}

it('original: no rendered tiles do not create fill work', () => {
  const f = _fixture();
  _step(f, []);
  assert.equal(f.preparer.prepared, 0);
});
it('prepares an explicit future cover without changing the actual ancestor selection', () => {
  const baseline = _fixture();
  _step(baseline, [
    ...baseline.center.children,
    baseline.west,
    baseline.south,
    baseline.east,
    baseline.north,
  ]);
  const f = _fixture();
  const coverage = [...f.center.children, f.west, f.south, f.east, f.north];
  _mark(f.center, 1);
  for (const tile of [f.west, f.south, f.east, f.north]) {
    _mark(tile, 1);
  }
  for (const tile of f.center.children) {
    tile.data = new Content();
  }
  f.propagation.beginCoverage(coverage);
  assert.equal(f.propagation.advance(), true);
  for (const tile of coverage) {
    const fill = tile.data?.fill;
    if (fill?.changedThisFrame) {
      f.preparer.prepareFill(fill);
    }
  }
  assert.equal(
    f.center.lastSelection,
    TileSelection.RENDERED,
    "GPU preparation must not alter Scene's completed selection flags"
  );
  for (let i = 0; i < 4; i++) {
    assert.deepEqual(
      _neighborhood(coverage[i]!.data!.fill!),
      _neighborhood(baseline.center.children[i]!.data!.fill!)
    );
  }
});
it('original: propagates all four edges and diagonal corners to an unloaded tile', () => {
  const f = _fixture();
  _step(f, [f.center, f.west, f.south, f.east, f.north, f.southwest, f.southeast, f.northwest, f.northeast]);
  const fill = f.center.data!.fill!;
  _edge(fill.west, [f.west]);
  _edge(fill.south, [f.south]);
  _edge(fill.east, [f.east]);
  _edge(fill.north, [f.north]);
  assert.equal(fill.southwest, f.southwest.data!.terrainSource);
  assert.equal(fill.southeast, f.southeast.data!.terrainSource);
  assert.equal(fill.northwest, f.northwest.data!.terrainSource);
  assert.equal(fill.northeast, f.northeast.data!.terrainSource);
});
it('original: propagates between fill children without creating reverse cyclic dependencies', () => {
  const f = _fixture();
  const sw = f.center.southwestChild;
  const se = f.center.southeastChild;
  const nw = f.center.northwestChild;
  const ne = f.center.northeastChild;
  _step(f, [
    sw,
    se,
    nw,
    ne,
    f.west,
    f.south,
    f.east,
    f.north,
    f.southwest,
    f.southeast,
    f.northwest,
    f.northeast,
  ]);
  const a = sw.data!.fill!;
  const b = se.data!.fill!;
  const c = nw.data!.fill!;
  const d = ne.data!.fill!;
  _edge(a.west, [f.west]);
  _edge(a.south, [f.south]);
  _edge(b.east, [f.east]);
  _edge(b.south, [f.south]);
  _edge(c.west, [f.west]);
  _edge(c.north, [f.north]);
  _edge(d.east, [f.east]);
  _edge(d.north, [f.north]);
  assert.equal(a.southwest!.tile, f.southwest);
  assert.equal(b.southeast!.tile, f.southeast);
  assert.equal(c.northwest!.tile, f.northwest);
  assert.equal(d.northeast!.tile, f.northeast);
  assert.equal(a.southeast, undefined);
  assert.equal(a.northwest, undefined);
  assert.equal(b.southwest, undefined);
  assert.equal(b.northeast, undefined);
  assert.equal(c.southwest, undefined);
  assert.equal(c.northeast, undefined);
  assert.equal(d.southeast, undefined);
  assert.equal(d.northwest, undefined);
  assert.ok(a.east[0]?.tile === se || b.west[0]?.tile === sw);
  assert.ok(c.east[0]?.tile === ne || d.west[0]?.tile === nw);
  assert.ok(a.north[0]?.tile === nw || c.south[0]?.tile === sw);
  assert.ok(b.north[0]?.tile === ne || d.south[0]?.tile === se);
  assert.ok(a.northeast?.tile === ne || d.southwest?.tile === sw);
  assert.ok(c.southeast?.tile === se || b.northwest?.tile === nw);
});
it('original: disconnected rendered tiles are untouched by propagation', () => {
  const f = _fixture();
  const disconnected = f.center.southwestChild.northeastChild;
  _step(f, [
    disconnected,
    f.west,
    f.south,
    f.east,
    f.north,
    f.southwest,
    f.southeast,
    f.northwest,
    f.northeast,
  ]);
  assert.equal(disconnected.data!.fill, undefined);
});
it('original: ordered finer sources replace the complete coarse edge', () => {
  const f = _fixture();
  const tiles = [f.center];
  for (const parent of [f.west, f.south, f.east, f.north]) {
    for (const child of parent.children) {
      _real(child, _zeroMesh(child));
      tiles.push(child);
    }
  }
  _step(f, tiles);
  const fill = f.center.data!.fill!;
  _edge(fill.west, [f.west.northeastChild, f.west.southeastChild]);
  _edge(fill.south, [f.south.northwestChild, f.south.northeastChild]);
  _edge(fill.east, [f.east.southwestChild, f.east.northwestChild]);
  _edge(fill.north, [f.north.southeastChild, f.north.southwestChild]);
});
it('original: new adjacent terrain replaces an eight-vertex fill with nine vertices', () => {
  const f = _fixture();
  const tiles = [f.center, f.west, f.south, f.north];
  _step(f, tiles);
  const fill = f.center.data!.fill!;
  assert.equal(fill.source!.mesh.vertices.length / 5, 8);
  assert.equal(fill.east.length, 0);
  tiles.push(f.east);
  _step(f, tiles);
  assert.equal(f.center.data!.fill, fill);
  _edge(fill.east, [f.east]);
  assert.equal(fill.source!.mesh.vertices.length / 5, 9);
  assert.equal(_height(fill, 1, 0.5), 26);
});
it('original: replacing a neighboring fill by real terrain updates downstream fills and shared corners', () => {
  const f = _fixture();
  for (const tile of [f.south, f.east, f.southeast]) {
    tile.data!.terrainSource = undefined;
  }
  const tiles = [
    f.center,
    f.west,
    f.south,
    f.east,
    f.north,
    f.southwest,
    f.southeast,
    f.northwest,
    f.northeast,
  ];
  _step(f, tiles);
  const c = f.center.data!.fill!;
  const s = f.south.data!.fill!;
  const e = f.east.data!.fill!;
  const se = f.southeast.data!.fill!;
  assert.equal(c.source!.mesh.vertices.length / 5, 7);
  assert.equal(s.source!.mesh.vertices.length / 5, 6);
  assert.equal(e.source!.mesh.vertices.length / 5, 6);
  assert.equal(se.source!.mesh.vertices.length / 5, 5);
  assert.equal(_height(c, 0, 0), 31);
  assert.equal(_height(c, 0, 0.5), 24);
  assert.equal(_height(c, 0, 1), 17);
  assert.equal(_height(c, 0.5, 1), 18);
  assert.equal(_height(c, 1, 1), 19);
  assert.equal(_height(s, 0, 1), 31);
  assert.equal(_height(s, 0, 0.5), 38);
  assert.equal(_height(s, 0, 0), 45);
  assert.equal(_height(e, 0, 1), 19);
  assert.equal(_height(e, 0.5, 1), 20);
  assert.equal(_height(e, 1, 1), 21);
  assert.equal(_height(c, 1, 0), _height(se, 0, 1));
  assert.equal(_height(c, 1, 0), _height(s, 1, 1));
  assert.equal(_height(c, 1, 0), _height(e, 0, 0));
  assert.equal(_height(c, 1, 1), _height(e, 0, 1));
  assert.equal(_height(e, 1, 0), _height(se, 1, 1));
  assert.equal(_height(s, 1, 0), _height(se, 0, 0));
  _real(f.south, _nativeMesh('south'));
  _step(f, tiles);
  assert.equal(f.south.data!.fill, undefined);
  assert.equal(c.source!.mesh.vertices.length / 5, 8);
  assert.equal(e.source!.mesh.vertices.length / 5, 6);
  assert.equal(se.source!.mesh.vertices.length / 5, 6);
  assert.equal(_height(c, 1, 0), 33);
  assert.equal(_height(e, 0, 0), 33);
  assert.equal(_height(se, 0, 0), 47);
  assert.equal(_height(se, 0, 0.5), 40);
  assert.equal(_height(se, 0, 1), 33);
  assert.equal(_height(e, 1, 0), _height(se, 1, 1));
});
it('pauses before downstream propagation until the actual changed source has been prepared', () => {
  const f = _fixture();
  const tiles = [...f.center.children, f.west, f.south, f.east, f.north];
  f.frame++;
  for (const tile of tiles) {
    _mark(tile, f.frame);
  }
  f.preparer.hold = true;
  f.propagation.begin(tiles, f.frame);
  assert.equal(f.propagation.advance(), false);
  assert.ok(f.preparer.waiting);
  assert.equal(f.preparer.waiting.source, undefined);
  f.preparer.hold = false;
  assert.equal(f.propagation.advance(), true);
  assert.ok(f.preparer.waiting.source);
});
it('restarting a waiting preparation cover cannot propagate a missing fill source', () => {
  const f = _fixture();
  const coverage = [...f.center.children, f.west, f.south, f.east, f.north];
  for (const tile of f.center.children) {
    tile.data = new Content();
  }
  f.preparer.hold = true;
  f.propagation.beginCoverage(coverage);
  assert.equal(f.propagation.advance(), false);
  const waiting = f.preparer.waiting!;
  // A neighboring native result can restart the graph before this real CPU result returns.
  f.propagation.beginCoverage(coverage);
  assert.equal(f.propagation.advance(), false);
  assert.equal(f.preparer.waiting, waiting);
  assert.equal(waiting.source, undefined);
  f.preparer.hold = false;
  assert.equal(f.propagation.advance(), true);
});
it('restarting a cover preserves unpublished changes to an existing terminal fill', () => {
  const f = _fixture();
  const coverage = [f.center, f.west, f.south, f.east, f.north];
  _step(f, coverage);
  const fill = f.center.data!.fill!;
  const source = fill.source;
  fill.markChanged();
  const revision = fill.revision;
  f.propagation.beginCoverage(coverage);
  assert.equal(f.propagation.advance(), true);
  assert.equal(fill.changedThisFrame, true, 'only an actual matching publication may clear pending changes');
  assert.equal(fill.revision, revision);
  assert.equal(fill.source, source);
});
it('stable selections keep fill and mesh identities without another geometry preparation', () => {
  const f = _fixture();
  const tiles = [f.center, f.west, f.south, f.east, f.north];
  _step(f, tiles);
  const fill = f.center.data!.fill!;
  const source = fill.source;
  const count = f.preparer.prepared;
  _step(f, tiles);
  assert.equal(f.center.data!.fill, fill);
  assert.equal(fill.source, source);
  assert.equal(f.preparer.prepared, count);
});

it('every asynchronous preparation boundary preserves the synchronous native-order result', () => {
  const baseline = _fixture();
  const delayed = _fixture();
  const a = [...baseline.center.children, baseline.west, baseline.south, baseline.east, baseline.north];
  _step(baseline, a);
  const b = [...delayed.center.children, delayed.west, delayed.south, delayed.east, delayed.north];
  delayed.frame++;
  for (const tile of b) {
    _mark(tile, delayed.frame);
  }
  delayed.preparer.hold = true;
  delayed.propagation.begin(b, delayed.frame);
  let pauses = 0;
  while (!delayed.propagation.advance()) {
    assert.ok(++pauses <= 4, 'each fill should require at most one preparation in this fixed neighborhood');
    const fill = delayed.preparer.waiting!;
    const revision = fill.revision;
    assert.equal(fill.publish(createTerrainFillMesh(fill), revision), true);
  }
  delayed.preparer.hold = false;
  for (const tile of b) {
    const fill = tile.data?.fill;
    if (fill?.changedThisFrame) {
      delayed.preparer.prepareFill(fill);
    }
  }
  assert.ok(pauses > 0);
  for (let i = 0; i < 4; i++) {
    const expected = a[i]!.data!.fill!.source!.mesh;
    const actual = b[i]!.data!.fill!.source!.mesh;
    assert.deepEqual(actual.vertices, expected.vertices);
    assert.deepEqual(actual.heights, expected.heights);
    assert.deepEqual(actual.indices, expected.indices);
    assert.deepEqual(actual.edges, expected.edges);
  }
});

it('keeps the selected neighborhood valid while actual Scene frame ordinals advance during preparation', () => {
  const baseline = _fixture();
  const delayed = _fixture();
  const a = [...baseline.center.children, baseline.west, baseline.south, baseline.east, baseline.north];
  _step(baseline, a);
  const b = [...delayed.center.children, delayed.west, delayed.south, delayed.east, delayed.north];
  delayed.frame++;
  for (const tile of b) {
    _mark(tile, delayed.frame);
  }
  delayed.preparer.hold = true;
  delayed.propagation.begin(b, delayed.frame);
  let pauses = 0;
  while (!delayed.propagation.advance()) {
    assert.ok(++pauses <= 4);
    const fill = delayed.preparer.waiting!;
    const revision = fill.revision;
    // The rendering loop and normal selection continue while a Resource Worker prepares this input.
    delayed.frame++;
    for (const tile of b) {
      _mark(tile, delayed.frame);
    }
    assert.equal(fill.publish(createTerrainFillMesh(fill), revision), true);
  }
  delayed.preparer.hold = false;
  for (const tile of b) {
    const fill = tile.data?.fill;
    if (fill?.changedThisFrame) {
      delayed.preparer.prepareFill(fill);
    }
  }
  for (let i = 0; i < 4; i++) {
    assert.deepEqual(_neighborhood(b[i]!.data!.fill!), _neighborhood(a[i]!.data!.fill!));
    assert.deepEqual(b[i]!.data!.fill!.source!.mesh.vertices, a[i]!.data!.fill!.source!.mesh.vertices);
    assert.deepEqual(b[i]!.data!.fill!.source!.mesh.heights, a[i]!.data!.fill!.source!.mesh.heights);
  }
});

it('retirement rejects an already-prepared late result and releases the neighborhood references', () => {
  const f = _fixture();
  _step(f, [f.center, f.west, f.south, f.east, f.north]);
  const fill = f.center.data!.fill!;
  const revision = fill.revision;
  const mesh = fill.source!.mesh;
  fill.clear();
  assert.equal(fill.publish(mesh, revision), false);
  assert.equal(fill.source, undefined);
  assert.equal(fill.west.length + fill.south.length + fill.east.length + fill.north.length, 0);
  assert.equal(fill.southwest, undefined);
  assert.equal(fill.southeast, undefined);
  assert.equal(fill.northwest, undefined);
  assert.equal(fill.northeast, undefined);
  f.propagation.reset();
  assert.equal(f.propagation.advance(), true);
});

it('changed neighbors reject an older result while retaining the last complete publication', () => {
  const f = _fixture();
  const tiles = [f.center, f.west, f.south, f.north];
  _step(f, tiles);
  const fill = f.center.data!.fill!;
  const revision = fill.revision;
  const source = fill.source!;
  f.frame++;
  tiles.push(f.east);
  for (const tile of tiles) {
    _mark(tile, f.frame);
  }
  f.propagation.begin(tiles, f.frame);
  assert.equal(f.propagation.advance(), true);
  assert.ok(fill.revision > revision);
  assert.equal(fill.publish(source.mesh, revision), false);
  assert.equal(fill.source, source);
  assert.equal(fill.changedThisFrame, true);
  f.preparer.prepareFill(fill);
  assert.notEqual(fill.source, source);
  assert.equal(fill.source!.mesh.vertices.length / 5, 9);
});

it("native dirty-source rule reads the tile's current fill, not the retired mesh producer", () => {
  const f = _fixture();
  _step(f, [f.center, f.west, f.south, f.east, f.north]);
  const source = f.center.data!.fill!.source!;
  _real(f.center, _zeroMesh(f.center));
  assert.equal(
    source.dirty,
    false,
    'original meshIsUsable sees no current fill after real terrain replaces it'
  );
  f.center.data!.fill = f.preparer.createFill(f.center);
  assert.equal(source.dirty, true, 'a newly dirty current fill also invalidates old neighbor corner samples');
});

it('replaces retained coarse edges by finer intervals, then collapses them back without stale entries', () => {
  const f = _fixture();
  const coarse = [f.center, f.west, f.south, f.east, f.north];
  _step(f, coarse);
  const fill = f.center.data!.fill!;
  const fine = [f.center];
  for (const parent of [f.west, f.south, f.east, f.north]) {
    for (const child of parent.children) {
      _real(child, _zeroMesh(child));
      fine.push(child);
    }
  }
  _step(f, fine);
  _edge(fill.west, [f.west.northeastChild, f.west.southeastChild]);
  _edge(fill.south, [f.south.northwestChild, f.south.northeastChild]);
  _edge(fill.east, [f.east.southwestChild, f.east.northwestChild]);
  _edge(fill.north, [f.north.southeastChild, f.north.southwestChild]);
  _step(f, coarse);
  _edge(fill.west, [f.west]);
  _edge(fill.south, [f.south]);
  _edge(fill.east, [f.east]);
  _edge(fill.north, [f.north]);
});

it('propagates actual tree neighbors across the antimeridian', () => {
  const f = _fixture();
  const target = f.roots[1]!.southeastChild.northeastChild.southeastChild.northeastChild;
  const source = f.roots[0]!.southwestChild.northwestChild.southwestChild.northwestChild;
  assert.equal(target.x, 31);
  assert.equal(source.x, 0);
  assert.equal(target.y, 10);
  assert.equal(source.y, 10);
  _real(source, _nativeMesh('western'));
  _step(f, [target, source]);
  const fill = target.data!.fill!;
  _edge(fill.east, [source]);
  assert.equal(fill.source!.mesh.vertices.length / 5, 6);
  assert.equal(_height(fill, 1, 0.5), 4);
});
