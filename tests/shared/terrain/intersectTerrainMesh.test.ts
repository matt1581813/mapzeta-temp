import assert from 'node:assert/strict';
import { it } from 'node:test';
import { readFileSync } from 'node:fs';
import { Cartesian3, Ray } from '@cesium/core';
import { intersectTerrainMesh } from '../../../src/shared/terrain/intersectTerrainMesh.js';
import type { TerrainMeshData } from '../../../src/shared/terrain/TerrainMeshData.js';
import { createEllipsoidTerrainMesh } from '../../../src/resource/loaders/createEllipsoidTerrainMesh.js';
import { createTerrainGridIndices } from '../../../src/shared/tiling/createTerrainGridIndices.js';
import { createTerrainGridEdges } from '../../../src/shared/terrain/createTerrainGridEdges.js';

/** Two independently specified triangle planes in RTC storage; the farther one is listed first. */
function mesh(): TerrainMeshData {
  return {
    center: [6378137, 20, 30],
    vertices: new Float32Array([
      -2, -2, 0, 0, 0, 2, -2, 0, 1, 0, 0, 2, 0, 0.5, 1, -2, -2, 2, 0, 0, 2, -2, 2, 1, 0, 0, 2, 2, 0.5, 1,
    ]),
    indices: new Uint16Array([0, 1, 2, 3, 4, 5]),
    heights: new Float32Array(6),
    webMercatorT: undefined,
    surfaceVertexCount: 6,
    minimumHeight: 0,
    maximumHeight: 2,
    edges: {
      west: new Uint16Array([0, 2]),
      south: new Uint16Array([1, 0]),
      east: new Uint16Array([2, 1]),
      north: new Uint16Array([2, 1]),
    },
  };
}
it('original terrain leaf query returns the nearest nonnegative triangle hit in RTC coordinates', () => {
  const m = mesh();
  const ray = new Ray(new Cartesian3(6378137, 20, 40), new Cartesian3(0, 0, -1));
  assert.equal(intersectTerrainMesh(ray, m, true), 8);
});
it('original terrain leaf query culls backfaces unless explicitly disabled', () => {
  const m = mesh();
  const ray = new Ray(new Cartesian3(6378137, 20, 29), new Cartesian3(0, 0, 1));
  assert.equal(intersectTerrainMesh(ray, m, true), undefined);
  assert.equal(intersectTerrainMesh(ray, m, false), 1);
});
it('original terrain leaf query rejects negative hits and rays outside the triangle', () => {
  const m = mesh();
  assert.equal(
    intersectTerrainMesh(new Ray(new Cartesian3(6378137, 20, 40), new Cartesian3(0, 0, 1)), m, false),
    undefined
  );
  assert.equal(
    intersectTerrainMesh(new Ray(new Cartesian3(6378147, 20, 40), new Cartesian3(0, 0, -1)), m, false),
    undefined
  );
});
it('reused numeric query storage cannot retain an earlier mesh or modify its inputs', () => {
  const m = mesh();
  const vertices = m.vertices.slice();
  const ray = new Ray(new Cartesian3(6378137, 20, 40), new Cartesian3(0, 0, -1));
  for (let i = 0; i < 5; i++) {
    assert.equal(intersectTerrainMesh(ray, m, true), 8);
  }
  assert.deepEqual(m.vertices, vertices);
  assert.deepEqual(ray.origin, new Cartesian3(6378137, 20, 40));
});

const native = JSON.parse(
  readFileSync('tests/fixtures/cameraNavigation/nativeTerrainPicks.json', 'utf8')
) as {
  samples: {
    tile: { x: number; y: number; level: number };
    origin: [number, number, number];
    direction: [number, number, number];
    point: [number, number, number];
    distance: number;
  }[];
};
for (const sample of native.samples) {
  it(`retains frozen native TerrainPicker hit at level ${sample.tile.level}`, () => {
    const actual: TerrainMeshData = {
      ...createEllipsoidTerrainMesh({ ...sample.tile, radii: [6378137, 6378137, 6356752.314245179] }),
      indices: createTerrainGridIndices(),
      edges: createTerrainGridEdges(),
      surfaceVertexCount: 256,
      minimumHeight: 0,
      maximumHeight: 0,
    };
    const ray = new Ray(new Cartesian3(...sample.origin), new Cartesian3(...sample.direction));
    const t = intersectTerrainMesh(ray, actual, true);
    assert.notEqual(t, undefined);
    assert.ok(Math.abs(t! - sample.distance) < 1e-5);
    assert.ok(Cartesian3.distance(Ray.getPoint(ray, t!), new Cartesian3(...sample.point)) < 1e-5);
  });
}
