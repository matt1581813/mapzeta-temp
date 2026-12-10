import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { WebMercatorProjection } from '@cesium/core';
import { createImageryReprojectionMesh } from '../../../src/shared/imagery/createImageryReprojectionMesh.js';
import type { ReprojectionRectangle } from '../../../src/shared/imagery/createImageryReprojectionMesh.js';
const oracle = JSON.parse(readFileSync('tests/fixtures/imageryReprojection/nativeMeshes.json', 'utf8')) as {
  cases: {
    rectangle: ReprojectionRectangle;
    width: number;
    height: number;
    positions: number[];
    webMercatorT: number[];
    indices: number[];
  }[];
};
const nativeRoot = JSON.parse(
  readFileSync('tests/fixtures/imageryReprojection/nativeRootMesh.json', 'utf8')
) as { rectangle: ReprojectionRectangle; positions: number[]; webMercatorT: number[]; indices: number[] };

it('original reprojection mesh: accepts exact native root endpoints, including inverse-projection rounding', () => {
  const mesh = createImageryReprojectionMesh(nativeRoot.rectangle);
  assert.ok(Array.from(mesh.webMercatorT).every(Number.isFinite));
  assert.ok(Math.abs(mesh.webMercatorT[0]!) < 1e-12);
  assert.ok(Math.abs(mesh.webMercatorT[127]! - 1) < 1e-12);
  assert.deepEqual(Array.from(mesh.positions), nativeRoot.positions);
  assert.deepEqual(Array.from(mesh.webMercatorT), nativeRoot.webMercatorT);
  assert.deepEqual(Array.from(mesh.indices), nativeRoot.indices);
});
it('original reprojection mesh: retains 2 by 64 positions and every native grid index', () => {
  const expected = oracle.cases[0]!;
  const mesh = createImageryReprojectionMesh(expected.rectangle);
  assert.equal(mesh.width, 2);
  assert.equal(mesh.height, 64);
  assert.ok(mesh.positions instanceof Float32Array);
  assert.ok(mesh.webMercatorT instanceof Float32Array);
  assert.ok(mesh.indices instanceof Uint16Array);
  assert.equal(mesh.positions.length, 256);
  assert.equal(mesh.webMercatorT.length, 128);
  assert.equal(mesh.indices.length, 378);
  assert.deepEqual(Array.from(mesh.positions), expected.positions);
  assert.deepEqual(Array.from(mesh.indices), expected.indices);
  for (let row = 0; row < 64; row++) {
    assert.equal(mesh.webMercatorT[row * 2], mesh.webMercatorT[row * 2 + 1]);
  }
});
it('original reprojection mesh: matches the independent original Mercator-height values in every row', () => {
  for (const expected of oracle.cases) {
    const mesh = createImageryReprojectionMesh(expected.rectangle);
    assert.deepEqual(Array.from(mesh.webMercatorT), expected.webMercatorT);
    assert.deepEqual(Array.from(mesh.positions), expected.positions);
    assert.deepEqual(Array.from(mesh.indices), expected.indices);
  }
});
it('original reprojection mesh: rejects malformed, non-Mercator and unrepresentable latitude spans', () => {
  const invalid: unknown[] = [
    undefined,
    null,
    [],
    { west: 0, south: 0, east: 1, north: NaN },
    { west: 0, south: 1, east: 1, north: 1 },
    { west: 0, south: -Math.PI / 2, east: 1, north: 0 },
    { west: 0, south: 0, east: 1, north: WebMercatorProjection.MaximumLatitude + 1e-6 },
    { west: 0, south: 0, east: 1, north: 1e-20 },
  ];
  for (const rectangle of invalid) {
    assert.throws(() => createImageryReprojectionMesh(rectangle as ReprojectionRectangle));
  }
});
