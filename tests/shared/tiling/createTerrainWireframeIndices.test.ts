import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createTerrainGridIndices } from '../../../src/shared/tiling/createTerrainGridIndices.js';
import { createTerrainWireframeIndices } from '../../../src/shared/tiling/createTerrainWireframeIndices.js';

it('deduplicates shared interior triangle edges for uint16 regular grids', () => {
  const size = 17;
  const surfaceTriIndices = (size - 1) * (size - 1) * 6;
  const triangles = createTerrainGridIndices(size);
  const lines = createTerrainWireframeIndices(triangles, surfaceTriIndices);
  assert.ok(lines instanceof Uint16Array);
  // 16x16 quads: horizontal (17*16) + vertical (16*17) + 1 diagonal per quad (16*16) = 800 unique edges -> 1600 indices.
  const expectedEdges = size * (size - 1) * 2 + (size - 1) * (size - 1);
  assert.equal(lines.length, expectedEdges * 2);
  for (let i = 0; i < lines.length; i++) {
    assert.ok(lines[i]! < size * size, 'surface-only wireframe excludes underground skirt vertices');
  }
});

it('preserves Uint32 storage and deduplicates surface edges cleanly for gridSize=257', () => {
  const size = 257;
  const surfaceTriIndices = (size - 1) * (size - 1) * 6;
  const triangles = createTerrainGridIndices(size);
  const lines = createTerrainWireframeIndices(triangles, surfaceTriIndices);
  assert.ok(lines instanceof Uint32Array);
  const expectedEdges = size * (size - 1) * 2 + (size - 1) * (size - 1);
  assert.equal(lines.length, expectedEdges * 2);
  assert.ok(lines.some((idx) => idx > 65535), 'contains uint32 vertex indices > 65535');
});

it('skips degenerate zero-length edges in arbitrary triangle lists', () => {
  const lines = createTerrainWireframeIndices(new Uint16Array([0, 1, 2, 2, 1, 3, 4, 4, 5]));
  assert.ok(lines instanceof Uint16Array);
  // Edges: (0,1), (1,2), (0,2), (1,3), (2,3), (4,5) -> 6 unique edges = 12 indices.
  assert.equal(lines.length, 12);
});
