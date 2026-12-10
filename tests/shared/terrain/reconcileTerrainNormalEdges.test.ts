import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createTerrainGridEdges } from '../../../src/shared/terrain/createTerrainGridEdges.js';
import { createTerrainGridIndices } from '../../../src/shared/tiling/createTerrainGridIndices.js';
import { reconcileTerrainNormalEdges } from '../../../src/shared/terrain/reconcileTerrainNormalEdges.js';
import type { TerrainNormalPatch } from '../../../src/shared/terrain/reconcileTerrainNormalEdges.js';

/** An actual mesh-layout fixture with analytically specified normals; production code performs all edge mapping. */
function _patch(x: number, y: number, level: number, coarse = false): TerrainNormalPatch {
  const size = 17;
  const count = size * size + 4 * size;
  const vertices = new Float32Array(count * 5);
  const normals = new Float32Array(count * 3);
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      const i = row * size + col;
      const u = col / 16;
      const v = 1 - row / 16;
      vertices[i * 5 + 3] = u;
      vertices[i * 5 + 4] = v;
      normals[i * 3] = coarse ? 1 : 0;
      normals[i * 3 + 1] = coarse ? u : 1;
      normals[i * 3 + 2] = coarse ? v : 0;
    }
  }
  return {
    x,
    y,
    level,
    mesh: {
      center: [0, 0, 0],
      vertices,
      heights: new Float32Array(count),
      normals,
      webMercatorT: undefined,
      indices: createTerrainGridIndices(17),
      edges: createTerrainGridEdges(17),
      surfaceVertexCount: 289,
      minimumHeight: 0,
      maximumHeight: 0,
    },
    values: normals.slice(),
  };
}
it('matches a fine edge to the actual coarser edge without renormalizing its vertex interpolation', () => {
  const coarse = _patch(1, 0, 1, true);
  const fine = _patch(4, 0, 2);
  reconcileTerrainNormalEdges([fine, coarse]);
  for (let row = 0; row < 17; row++) {
    const at = row * 17 * 3;
    assert.equal(fine.values[at], 1);
    assert.equal(fine.values[at + 1], 1);
    assert.equal(fine.values[at + 2], 1 - row / 32);
  }
  assert.equal(fine.values[(8 * 17 + 8) * 3], 0);
  assert.equal(fine.mesh.normals![0], 0);
});
it('restores base normals after the coarser neighbor leaves the drawn cover', () => {
  const coarse = _patch(1, 0, 1, true);
  const fine = _patch(4, 0, 2);
  reconcileTerrainNormalEdges([coarse, fine]);
  assert.equal(fine.values[0], 1);
  reconcileTerrainNormalEdges([fine]);
  assert.equal(fine.values[0], 0);
});
it('uses the same canonical corner owner for four tiles and is independent of draw order', () => {
  const a = _patch(2, 2, 3, true);
  const b = _patch(3, 2, 3);
  const c = _patch(2, 3, 3);
  const d = _patch(3, 3, 3);
  reconcileTerrainNormalEdges([d, c, b, a]);
  const expected = Array.from(a.values.subarray(288 * 3, 288 * 3 + 3));
  for (const [p, index] of [
    [b, 272],
    [c, 16],
    [d, 0],
  ] as const) {
    assert.deepEqual(Array.from(p.values.subarray(index * 3, index * 3 + 3)), expected);
  }
});
it('reconciles the wrapped date line while retaining exact skirt edge normals', () => {
  const a = _patch(0, 1, 3, true);
  const b = _patch(15, 1, 3);
  reconcileTerrainNormalEdges([b, a]);
  for (let row = 0; row < 17; row++) {
    const from = row * 17 * 3;
    const to = (row * 17 + 16) * 3;
    assert.deepEqual(
      Array.from(b.values.subarray(to, to + 3)),
      Array.from(a.values.subarray(from, from + 3))
    );
  }
  for (let j = 0; j < 17; j++) {
    const from = b.mesh.edges.east[j]! * 3;
    const to = (289 + 2 * 17 + j) * 3;
    assert.deepEqual(
      Array.from(b.values.subarray(from, from + 3)),
      Array.from(b.values.subarray(to, to + 3))
    );
  }
});
