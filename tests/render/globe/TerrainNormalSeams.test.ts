import assert from 'node:assert/strict';
import { it } from 'node:test';
import { TerrainNormalSeams } from '../../../src/render/features/globe/TerrainNormalSeams.js';
import { createTerrainGridEdges } from '../../../src/shared/terrain/createTerrainGridEdges.js';
import { createTerrainGridIndices } from '../../../src/shared/tiling/createTerrainGridIndices.js';
import { QuadtreeTile } from '../../../src/render/features/globe/QuadtreeTile.js';
import { GeographicTilingScheme } from '../../../src/shared/tiling/GeographicTilingScheme.js';
import type { EllipsoidSurfaceTile } from '../../../src/render/features/globe/EllipsoidSurfaceTile.js';
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';

it('reuses an unchanged actual cover and only rebuilds when its real publication changes', () => {
  const count = 357;
  const vertices = new Float32Array(count * 5);
  const normals = new Float32Array(count * 3);
  for (let row = 0; row < 17; row++) {
    for (let col = 0; col < 17; col++) {
      vertices[(row * 17 + col) * 5 + 3] = col / 16;
      vertices[(row * 17 + col) * 5 + 4] = 1 - row / 16;
    }
  }
  for (let i = 0; i < count; i++) {
    normals[i * 3 + 2] = 1;
  }
  const mesh = {
    center: [0, 0, 0] as const,
    vertices,
    heights: new Float32Array(count),
    normals,
    webMercatorT: undefined,
    indices: createTerrainGridIndices(17),
    edges: createTerrainGridEdges(17),
    surfaceVertexCount: 289,
    minimumHeight: 0,
    maximumHeight: 0,
  };
  const work = normals.slice();
  let copies = 0;
  let writes = 0;
  const nativeSet = work.set.bind(work);
  work.set = (source: ArrayLike<number>, offset?: number): void => {
    copies++;
    nativeSet(source, offset);
  };
  const publication = { normalWork: work, normalValues: normals.slice(), normals: {} };
  const data = { publication, renderedMesh: mesh };
  const tile = QuadtreeTile.createLevelZeroTiles<EllipsoidSurfaceTile>(new GeographicTilingScheme())[0]!;
  tile.data = data as unknown as EllipsoidSurfaceTile;
  // Only the native queue boundary is mocked; the cover ownership and complete reconciliation are production code.
  const backend = {
    device: {
      queue: {
        writeBuffer() {
          writes++;
        },
      },
    },
  } as unknown as WebGPUBackend;
  const owner = new TerrainNormalSeams(backend);
  owner.update([tile]);
  assert.equal(copies, 1);
  for (let frame = 0; frame < 20; frame++) {
    owner.update([tile]);
  }
  assert.equal(copies, 1);
  assert.equal(writes, 0);
  // Demand reconciliation may retire a selected fill before draw collection; this is also skipped by GlobeSurface's existing draw loop.
  const retired = QuadtreeTile.createLevelZeroTiles<EllipsoidSurfaceTile>(new GeographicTilingScheme())[1]!;
  retired.data = { publication: undefined, renderedMesh: undefined } as unknown as EllipsoidSurfaceTile;
  owner.update([tile, retired]);
  assert.equal(copies, 1);
  data.publication = { ...publication };
  owner.update([tile]);
  assert.equal(copies, 2);
  owner.destroy();
  owner.update([tile]);
  assert.equal(copies, 3);
});
