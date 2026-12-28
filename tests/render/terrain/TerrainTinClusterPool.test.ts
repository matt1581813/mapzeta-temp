import assert from 'node:assert/strict';
import test from 'node:test';
import { Cartesian3, Ellipsoid } from '@cesium/core';
import { TerrainTinClusterPool } from '../../../src/render/features/terrain/TerrainTinClusterPool.js';
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { TerrainMeshData } from '../../../src/shared/terrain/TerrainMeshData.js';

function createMockBackend() {
  const buffers: { label: string; size: number; released: boolean }[] = [];
  let writeCount = 0;
  let writtenBytes = 0;
  const backend = {
    device: {
      queue: {
        writeBuffer(_buf: unknown, _off: number, _src: unknown, _srcOff?: number, size?: number) {
          writeCount++;
          writtenBytes += size ?? 0;
        },
      },
    },
    createBufferResource(desc: { size: number; label?: string }) {
      const rec = { label: desc.label ?? '', size: desc.size, released: false };
      buffers.push(rec);
      return rec as unknown as GPUBuffer;
    },
    releaseBufferResource(buf: unknown) {
      (buf as { released: boolean }).released = true;
    },
  } as unknown as WebGPUBackend;
  return { backend, buffers, getWrites: () => ({ writeCount, writtenBytes }) };
}

function makeTinMesh(gridN: number, lonDeg: number): TerrainMeshData {
  const center = Cartesian3.fromDegrees(lonDeg, 46.0, 2000);
  const count = gridN * gridN;
  const vertices = new Float32Array(count * 5);
  const heights = new Float32Array(count);
  const normals = new Float32Array(count * 3);
  for (let r = 0; r < gridN; r++) {
    for (let c = 0; c < gridN; c++) {
      const i = r * gridN + c;
      vertices[i * 5] = (c - gridN * 0.5) * 20;
      vertices[i * 5 + 1] = (r - gridN * 0.5) * 20;
      vertices[i * 5 + 2] = 0;
      vertices[i * 5 + 3] = c / (gridN - 1);
      vertices[i * 5 + 4] = 1 - r / (gridN - 1);
      normals[i * 3 + 2] = 1;
    }
  }
  const tris = (gridN - 1) * (gridN - 1) * 2;
  const indices = new Uint16Array(tris * 3);
  let k = 0;
  for (let r = 0; r < gridN - 1; r++) {
    for (let c = 0; c < gridN - 1; c++) {
      const tl = r * gridN + c;
      const bl = tl + gridN;
      indices[k++] = tl;
      indices[k++] = bl;
      indices[k++] = tl + 1;
      indices[k++] = tl + 1;
      indices[k++] = bl;
      indices[k++] = bl + 1;
    }
  }
  const empty = new Uint16Array(0);
  return {
    center: [center.x, center.y, center.z],
    vertices,
    heights,
    normals,
    webMercatorT: undefined,
    edges: { west: empty, south: empty, east: empty, north: empty },
    indices,
    surfaceVertexCount: count,
    minimumHeight: 0,
    maximumHeight: 100,
  };
}

test('TerrainTinClusterPool allocates, uploads, LRU-evicts spans, and releases all GPU buffers on destroy', () => {
  const { backend, buffers, getWrites } = createMockBackend();
  // Small capacities to verify LRU eviction deterministically.
  const pool = new TerrainTinClusterPool(backend, Ellipsoid.WGS84, {
    maxTiles: 4,
    maxClusters: 16,
    maxVertices: 300,
    maxIndices: 1500,
  });

  assert.equal(buffers.length, 4);
  assert.ok(pool.gpuBytes > 0);

  pool.beginFrame();
  const a = pool.ingestTile('12/1/1', 12, makeTinMesh(10, 7.6)); // 100 verts, 162 tris = 486 indices, 2 clusters
  assert.ok(a !== undefined);
  assert.equal(a.clusterCount, 2);
  assert.equal(pool.residentTileCount, 1);
  assert.equal(getWrites().writeCount, 4);

  pool.beginFrame();
  const b = pool.ingestTile('12/2/1', 12, makeTinMesh(10, 7.7));
  assert.ok(b !== undefined);
  assert.equal(pool.residentTileCount, 2);

  // Touch tile A so tile B becomes LRU victim when ingesting tile C + D.
  pool.beginFrame();
  assert.equal(pool.getTile('12/1/1')?.tileSlot, a.tileSlot);
  const c = pool.ingestTile('12/3/1', 12, makeTinMesh(10, 7.8)); // needs 100 verts -> total 300 (fits!)
  assert.ok(c !== undefined);
  assert.equal(pool.residentTileCount, 3);

  pool.beginFrame();
  const d = pool.ingestTile('12/4/1', 12, makeTinMesh(10, 7.9)); // exceeds 300 verts -> must evict B!
  assert.ok(d !== undefined);
  assert.equal(pool.getTile('12/2/1'), undefined);
  assert.ok(pool.getTile('12/1/1') !== undefined);
  assert.equal(pool.residentTileCount, 3);

  pool.retireTile('12/1/1');
  assert.equal(pool.residentTileCount, 2);

  pool.destroy();
  assert.equal(pool.residentTileCount, 0);
  assert.equal(pool.residentClusterCount, 0);
  assert.equal(pool.residentVertexCount, 0);
  assert.equal(pool.residentIndexCount, 0);
  assert.ok(buffers.every((buf) => buf.released));
});
