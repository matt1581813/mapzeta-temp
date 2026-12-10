import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareAdmittedRoot } from '../../src/resource/loaders/nanite/NativePageStore.js';
import type { NativeGeometryData } from '../../src/shared/nanite/NativeGeometry.js';

test('prepareAdmittedRoot recomputes per-cluster firstIndex and triangle total with independent buffers', () => {
  const source = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer;
  const parameters = new Uint32Array(3 * 64 + 12);
  // Cluster 0: 4 vertices, 2 triangles; cluster 1: 5 vertices, 7 triangles; cluster 2: 3 vertices, 1 triangle.
  parameters[0] = 4;
  parameters[1] = 2;
  parameters[24] = 0xffffffff;
  parameters[64] = 5;
  parameters[64 + 1] = 7;
  parameters[64 + 24] = 0;
  parameters[128] = 3;
  parameters[128 + 1] = 1;
  parameters[128 + 24] = 999;

  const admitted: NativeGeometryData = {
    source,
    parameters,
    vertexCount: 12,
    triangleCount: 2,
    clusterCount: 3,
    referenceCount: 0,
    pageCount: 1,
  };

  const prepared = prepareAdmittedRoot(admitted, { vertexBase: 120, indexBase: 360 });
  assert.equal(prepared.pageIndex, 0);
  assert.equal(prepared.vertexBase, 120);
  assert.equal(prepared.indexBase, 360);
  assert.equal(prepared.triangleCount, 10);
  assert.equal(prepared.parameters[24], 360);
  assert.equal(prepared.parameters[64 + 24], 366);
  assert.equal(prepared.parameters[128 + 24], 387);
  assert.notEqual(prepared.source, admitted.source);
  assert.notEqual(prepared.parameters.buffer, admitted.parameters.buffer);
  assert.deepEqual(new Uint8Array(prepared.source), new Uint8Array(admitted.source));

  // Mutating the outgoing transfer copies cannot affect the Resource-retained root.
  new Uint8Array(prepared.source)[0] = 99;
  prepared.parameters[24] = 0;
  assert.equal(new Uint8Array(admitted.source)[0], 1);
  assert.equal(admitted.parameters[24], 0xffffffff);
});
