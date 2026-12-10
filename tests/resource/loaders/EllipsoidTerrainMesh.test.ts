import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { Cartesian3, Ellipsoid } from '@cesium/core';
import { readEllipsoidTileRequest } from '../../../src/shared/data/EllipsoidTile.js';
import { createEllipsoidTerrainMesh } from '../../../src/resource/loaders/createEllipsoidTerrainMesh.js';
import { createTerrainGridIndices } from '../../../src/shared/tiling/createTerrainGridIndices.js';

interface Reference {
  tile: { x: number; y: number; level: number };
  center: number[];
  skirtHeight: number;
  vertices: number[];
  indices: number[];
}
const samples = (
  JSON.parse(readFileSync('tests/fixtures/ellipsoidTerrain/nativeSamples.json', 'utf8')) as {
    samples: Reference[];
  }
).samples;
for (const sample of samples) {
  it(`matches frozen native XYZ/UV, topology and skirts at ${sample.tile.level}/${sample.tile.x}/${sample.tile.y}`, () => {
    const mesh = createEllipsoidTerrainMesh(readEllipsoidTileRequest(sample.tile));
    assert.equal(mesh.vertices.length, 1600);
    assert.equal(mesh.skirtHeight, sample.skirtHeight);
    for (let axis = 0; axis < 3; axis++) {
      assert.ok(Math.abs(mesh.center[axis]! - sample.center[axis]!) < 1e-7);
    }
    for (let vertex = 0; vertex < 320; vertex++) {
      for (let axis = 0; axis < 5; axis++) {
        const value = mesh.vertices[vertex * 5 + axis]! + (axis < 3 ? mesh.center[axis]! : 0);
        const expected = sample.vertices[vertex * 5 + axis]!;
        assert.ok(
          Math.abs(value - expected) < 1e-5,
          `vertex ${vertex} field ${axis}: ${value} != ${expected}`
        );
      }
    }
    assert.deepEqual(Array.from(createTerrainGridIndices()), sample.indices);
  });
}
it('retains shared edge positions and explicit relative-center precision', () => {
  const a = createEllipsoidTerrainMesh(readEllipsoidTileRequest({ x: 1800, y: 800, level: 11 }));
  const b = createEllipsoidTerrainMesh(readEllipsoidTileRequest({ x: 1801, y: 800, level: 11 }));
  for (let row = 0; row < 16; row++) {
    for (let axis = 0; axis < 3; axis++) {
      assert.ok(
        Math.abs(
          a.vertices[(row * 16 + 15) * 5 + axis]! +
            a.center[axis]! -
            b.vertices[row * 16 * 5 + axis]! -
            b.center[axis]!
        ) < 0.01
      );
    }
  }
});
it('uses custom radii as geometric input, with surface height zero and actual skirts below it', () => {
  const mesh = createEllipsoidTerrainMesh(
    readEllipsoidTileRequest({ x: 2, y: 1, level: 2, radii: [2, 2, 1] })
  );
  const ellipsoid = new Ellipsoid(2, 2, 1);
  const p = new Cartesian3();
  for (const vertex of [0, 17, 200, 255]) {
    p.x = mesh.vertices[vertex * 5]! + mesh.center[0];
    p.y = mesh.vertices[vertex * 5 + 1]! + mesh.center[1];
    p.z = mesh.vertices[vertex * 5 + 2]! + mesh.center[2];
    assert.ok(Math.abs(ellipsoid.cartesianToCartographic(p)!.height) < 1e-6);
  }
  assert.ok(mesh.skirtHeight > 0);
});
it('rejects malformed external tile coordinates before CPU preparation', () => {
  for (const options of [
    { x: -1, y: 0, level: 0 },
    { x: 2, y: 0, level: 0 },
    { x: 0, y: 1, level: 0 },
    { x: 0, y: 0, level: -1 },
    { x: 0, y: 0, level: 1.5 },
    { x: 0, y: 0, level: 0, radii: [0, 1, 1] },
    { x: 0, y: 0, level: 0, unexpected: true },
  ]) {
    assert.throws(() => readEllipsoidTileRequest(options));
  }
});
it('rejects positive radii that underflow the actual float32 geometry representation', () => {
  assert.throws(() => readEllipsoidTileRequest({ x: 0, y: 0, level: 0, radii: [1e-200, 1e-200, 1e-200] }));
});

const horizon = (
  JSON.parse(readFileSync('tests/fixtures/quadtree/nativeHorizon.json', 'utf8')) as {
    samples: {
      tile: { x: number; y: number; level: number };
      horizonPoint: [number, number, number] | null;
    }[];
  }
).samples;
for (const sample of horizon) {
  it(`matches original double-position horizon metadata at ${sample.tile.level}/${sample.tile.x}/${sample.tile.y}`, () => {
    const mesh = createEllipsoidTerrainMesh(readEllipsoidTileRequest(sample.tile));
    if (sample.horizonPoint === null) {
      assert.equal(mesh.horizonPoint, undefined);
    } else {
      assert.ok(mesh.horizonPoint);
      for (let i = 0; i < 3; i++) {
        assert.ok(Math.abs(mesh.horizonPoint[i]! - sample.horizonPoint[i]!) < 1e-10);
      }
    }
  });
}

const sourceChannels = (
  JSON.parse(readFileSync('tests/fixtures/ellipsoidTerrain/nativeSourceChannels.json', 'utf8')) as {
    samples: { tile: { x: number; y: number; level: number }; heights: number[]; webMercatorT: number[] }[];
  }
).samples;
for (const sample of sourceChannels) {
  it(`retains original CPU height/Mercator channels for fill at ${sample.tile.level}/${sample.tile.x}/${sample.tile.y}`, () => {
    const mesh = createEllipsoidTerrainMesh(readEllipsoidTileRequest(sample.tile));
    assert.ok(mesh.heights instanceof Float32Array);
    assert.ok(mesh.webMercatorT instanceof Float32Array);
    assert.equal(mesh.heights.length, 320);
    assert.equal(mesh.webMercatorT.length, 320);
    for (let i = 0; i < 320; i++) {
      assert.ok(Math.abs(mesh.heights[i]! - sample.heights[i]!) < 1e-5, `height ${i}`);
      assert.ok(Math.abs(mesh.webMercatorT[i]! - sample.webMercatorT[i]!) < 1e-6, `Mercator ${i}`);
    }
  });
}
