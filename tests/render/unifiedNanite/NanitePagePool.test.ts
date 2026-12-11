import test from 'node:test';
import assert from 'node:assert/strict';
import { NanitePagePool } from '../../../src/render/features/virtualGeometry/unified/NanitePagePool.js';
import {
  NANITE_CHUNK_BYTES,
  NANITE_CLUSTER_RECORD_WORDS,
  NANITE_INITIAL_CLUSTER_CAPACITY,
} from '../../../src/render/features/virtualGeometry/unified/NaniteLimits.js';
import type { NativeGeometryData } from '../../../src/shared/nanite/NativeGeometry.js';
import { createNativeGeometryBackingFixture } from '../nativeGeometryBackingFixture.js';

function makeSyntheticGeometry(
  clusters: readonly {
    vertices: number;
    triangles: number;
    bits?: [number, number, number];
    refCount?: number;
    hasIndices?: boolean;
  }[],
  pageVertexBase = 0,
  refs: readonly { pageLocalV: number; targetLogicalV: number }[] = []
): NativeGeometryData {
  const totalVertices = clusters.reduce((s, c) => s + c.vertices, 0);
  const totalTriangles = clusters.reduce((s, c) => s + c.triangles, 0);
  const parameters = new Uint32Array(clusters.length * 64 + totalVertices);
  const table = clusters.length * 64;
  for (let i = 0; i < totalVertices; i++) {
    parameters[table + i] = pageVertexBase + i;
  }
  for (const r of refs) {
    parameters[table + r.pageLocalV] = r.targetLogicalV;
  }
  let vCursor = pageVertexBase;
  for (let c = 0; c < clusters.length; c++) {
    const spec = clusters[c]!;
    const base = c * 64;
    const [bx, by, bz] = spec.bits ?? [12, 12, 12];
    parameters[base] = spec.vertices;
    parameters[base + 1] = spec.triangles;
    parameters[base + 17] = bx;
    parameters[base + 18] = by;
    parameters[base + 19] = bz;
    parameters[base + 20] = 0;
    parameters[base + 21] = 8;
    parameters[base + 23] = vCursor;
    parameters[base + 24] = spec.hasIndices === false ? 0xffffffff : c * 384;
    parameters[base + 25] = spec.refCount ?? 0;
    parameters[base + 37] = table;
    parameters[base + 38] = pageVertexBase;
    vCursor += spec.vertices;
  }
  return {
    source: new ArrayBuffer(64),
    parameters,
    vertexCount: totalVertices,
    triangleCount: totalTriangles,
    clusterCount: clusters.length,
    referenceCount: refs.length,
    pageCount: 1,
  };
}

test('NanitePagePool spans multiple banks with zero external fragmentation, falls back on >21 bits, evicts LRU, and reclaims idle tail banks', async (t) => {
  const dirBytes = NANITE_INITIAL_CLUSTER_CAPACITY * NANITE_CLUSTER_RECORD_WORDS * 4;
  const n = await createNativeGeometryBackingFixture({
    managerOptions: {
      budgetBytes: dirBytes + 4 * 1024 * 1024,
      maximumBackings: 32,
    },
    maxBufferSize: 32 * 1024 * 1024,
  });
  t.after(n.close);

  // Configure 32 KiB banks (2 x 16 KiB chunks per bank), max 4 banks (128 KiB total = 8 chunks).
  const pool = await NanitePagePool.create(n.backend, {
    bankBytes: 2 * NANITE_CHUNK_BYTES,
    maxBytes: 8 * NANITE_CHUNK_BYTES,
    initialBanks: 1,
    idleReclaimMs: 1000,
  });
  assert.equal(pool.diagnostics.bankCount, 1);
  assert.equal(pool.diagnostics.totalChunks, 2);

  const evicted: number[] = [];
  const owner = {
    onPageEvicted(pageKey: number) {
      evicted.push(pageKey);
    },
  };

  // Each (256v, 128t, bits=[12,12,12], normBits=8, zero-strip) compact cluster is 440 words;
  // 9 fit per 4096-word (16 KiB) chunk. 39 clusters take 5 chunks (9+9+9+9+3) across banks 0..2.
  const largeSpec = Array.from({ length: 39 }, () => ({ vertices: 256, triangles: 128 }));
  const largeData = makeSyntheticGeometry(largeSpec);
  const res0 = pool.planAndReservePage(owner, 10, largeData, 0);
  assert.ok(res0 !== undefined);
  // 5 chunks span banks 0, 1, 2 (2 + 2 + 1) with zero external fragmentation.
  assert.equal(res0.chunkIds.length, 5);
  assert.equal(pool.diagnostics.bankCount, 3);
  assert.equal(res0.forceF32, false);

  const sourceBuf = n.backend.createBufferResource({ size: 64, usage: GPUBufferUsage.STORAGE });
  let encoder = n.backend.device.createCommandEncoder();
  const tx0 = pool.encodeInstall(encoder, res0, { buffer: sourceBuf }, largeData.parameters);
  encoder.finish();
  n.backend.device.queue.submit([]);
  const handle0 = tx0.settle(true)!;
  assert.ok(handle0 !== undefined);
  assert.equal(handle0.pinCount, 1);

  // Test settle(false) rollback preserves pool state cleanly.
  const f32Data = makeSyntheticGeometry([{ vertices: 64, triangles: 32, bits: [22, 12, 12] }]);
  const resFail = pool.planAndReservePage(owner, 11, f32Data, 0);
  assert.ok(resFail !== undefined);
  assert.equal(resFail.forceF32, true);
  encoder = n.backend.device.createCommandEncoder();
  const txFail = pool.encodeInstall(encoder, resFail, { buffer: sourceBuf }, f32Data.parameters);
  const usedBeforeFail = pool.diagnostics.usedChunks;
  assert.equal(txFail.settle(false), undefined);
  assert.equal(pool.diagnostics.usedChunks, usedBeforeFail - resFail.chunkIds.length);

  // Release handle0 cleanly -> frees all 5 chunks across banks 0..2, leaving bank 2 idle.
  // Next, reserve a 2-chunk page -> lowest-bank-first places both chunks into bank 0, leaving banks 1 and 2 idle.
  pool.unpinPage(handle0);
  const twoChunkSpec = Array.from({ length: 18 }, () => ({ vertices: 256, triangles: 128 }));
  const twoChunkData = makeSyntheticGeometry(twoChunkSpec, 1000);
  // First fill bank 2's spare chunk + materialize bank 3 with a pinned 4-chunk page to test LRU eviction when full.
  const medSpec = Array.from({ length: 30 }, () => ({ vertices: 256, triangles: 128 }));
  const medData = makeSyntheticGeometry(medSpec, 2000);
  const res1 = pool.planAndReservePage(owner, 12, medData, 2000);
  assert.ok(res1 !== undefined);
  assert.equal(res1.chunkIds.length, 4);
  assert.equal(pool.diagnostics.evictions, 1);
  assert.deepEqual(evicted, [10]);
  encoder = n.backend.device.createCommandEncoder();
  const tx1 = pool.encodeInstall(encoder, res1, { buffer: sourceBuf }, medData.parameters);
  const handle1 = tx1.settle(true)!;

  // Now unpin handle1 and install twoChunkData (2 chunks): bank 0..3 still exist, only 2 chunks used in bank 0 after evicting/releasing handle1.
  pool.releasePage(handle1, true);
  const res2 = pool.planAndReservePage(owner, 13, twoChunkData, 1000);
  assert.ok(res2 !== undefined);
  assert.equal(res2.chunkIds.length, 2);
  assert.equal(pool.banks[0]!.chunks.usedCount, 2);
  assert.equal(pool.banks[1]!.chunks.usedCount, 0);
  assert.equal(pool.banks[2]!.chunks.usedCount, 0);
  assert.equal(pool.banks[3]!.chunks.usedCount, 0);
  encoder = n.backend.device.createCommandEncoder();
  const tx2 = pool.encodeInstall(encoder, res2, { buffer: sourceBuf }, twoChunkData.parameters);
  const handle2 = tx2.settle(true)!;

  // Tail banks 1, 2, 3 are idle (3 banks above initialBanks=1); before cooldown 0 reclaimed, after cooldown all 3 reclaimed.
  assert.equal(pool.reclaimIdleTailBanks(performance.now()), 0);
  assert.equal(pool.reclaimIdleTailBanks(performance.now() + 2000), 3);
  assert.equal(pool.diagnostics.bankCount, 1);

  // Fill bank 0 (2 chunks used) and materialize bank 1..3? With handle2 pinned in bank 0 (2 chunks) and maxBytes=8 chunks,
  // a 7-chunk page cannot fit (only 6 free chunks remain across banks 1..3) and returns undefined cleanly.
  const tooLargeSpec = Array.from({ length: 63 }, () => ({ vertices: 256, triangles: 128 }));
  const tooLargeData = makeSyntheticGeometry(tooLargeSpec, 3000);
  assert.equal(pool.planAndReservePage(owner, 14, tooLargeData, 3000), undefined);
  // Failed reservation must roll back any temporary banks or chunks cleanly? Note: if it materialized banks while probing, tail reclaim clears them or free chunks remain 0 used.
  for (let b = 1; b < pool.banks.length; b++) {
    assert.equal(pool.banks[b]!.chunks.usedCount, 0);
  }

  // Cross-bank & intra-bank reference resolution test: reserve a page spanning into bank 1 referencing handle2 (bank 0).
  const refData = makeSyntheticGeometry([{ vertices: 4, triangles: 2, refCount: 2 }], 5000, [
    { pageLocalV: 2, targetLogicalV: 5000 }, // intra-page (bank 1)
    { pageLocalV: 3, targetLogicalV: 1005 }, // external (points to handle2 in bank 0)
  ]);
  const res3 = pool.planAndReservePage(owner, 15, refData, 5000);
  assert.ok(res3 !== undefined);
  assert.equal(res3.clusters[0]!.bank, 1);
  encoder = n.backend.device.createCommandEncoder();
  const tx3 = pool.encodeInstall(encoder, res3, { buffer: sourceBuf }, refData.parameters, (logicalV) => {
    assert.equal(logicalV, 1005);
    return {
      bank: handle2.clusters[0]!.bank,
      clusterWordOffset: handle2.clusters[0]!.chunkWordOffset,
      localVertex: 5,
    };
  });
  const handle3 = tx3.settle(true)!;

  pool.releasePage(handle2, true);
  pool.releasePage(handle3, true);
  n.backend.releaseBufferResource(sourceBuf);
  pool.destroy();
  assert.equal(n.stats().backingCount, 0);
});

test('NanitePagePool.encodeInstallBatch coalesces compute passes, reuses 1->4 MiB staging ring, resolves O(log C) refs, and exposes occupancyRatio', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: {
      budgetBytes: 64 * 1024 * 1024,
      maximumBackings: 64,
    },
    maxBufferSize: 64 * 1024 * 1024,
  });
  t.after(n.close);

  const pool = await NanitePagePool.create(n.backend, {
    bankBytes: 8 * NANITE_CHUNK_BYTES,
    maxBytes: 16 * NANITE_CHUNK_BYTES,
    initialBanks: 1,
  });
  assert.equal(pool.occupancyRatio, 0);

  const owner = { onPageEvicted() {} };
  const sourceBuf = n.backend.createBufferResource({ size: 256, usage: GPUBufferUsage.STORAGE });

  // Multi-cluster page with intra-page references resolved across clusters via O(log C) binary search.
  const pageA = makeSyntheticGeometry(
    [
      { vertices: 8, triangles: 4, refCount: 0 },
      { vertices: 8, triangles: 4, refCount: 0 },
      { vertices: 8, triangles: 4, refCount: 2 },
    ],
    100,
    [
      { pageLocalV: 16, targetLogicalV: 103 }, // in cluster 0
      { pageLocalV: 17, targetLogicalV: 111 }, // in cluster 1
    ]
  );
  const pageB = makeSyntheticGeometry([{ vertices: 6, triangles: 3, refCount: 1 }], 200, [
    { pageLocalV: 4, targetLogicalV: 201 }, // intra-page cluster 0
  ]);

  const resA = pool.planAndReservePage(owner, 1, pageA, 100);
  const resB = pool.planAndReservePage(owner, 2, pageB, 200);
  assert.ok(resA !== undefined && resB !== undefined);
  assert.ok(pool.occupancyRatio > 0 && pool.occupancyRatio <= 1);

  let computePasses = 0;
  let totalDispatches = 0;
  const origEnc = n.backend.device.createCommandEncoder.bind(n.backend.device);
  const installBatchAndCount = (
    items: readonly { reserved: NonNullable<typeof resA>; parameters: Uint32Array }[]
  ) => {
    computePasses = 0;
    totalDispatches = 0;
    const enc = origEnc();
    const origCompute = enc.beginComputePass.bind(enc);
    enc.beginComputePass = ((desc?: GPUComputePassDescriptor) => {
      computePasses++;
      const p = origCompute(desc);
      const origDispatch = p.dispatchWorkgroups.bind(p);
      p.dispatchWorkgroups = (x: number, y?: number, z?: number) => {
        totalDispatches++;
        origDispatch(x, y, z);
      };
      return p;
    }) as GPUCommandEncoder['beginComputePass'];
    const tx = pool.encodeInstallBatch(
      enc,
      items.map((it) => ({
        reserved: it.reserved,
        sourceBinding: { buffer: sourceBuf, offset: 0, size: 64 },
        rawParameters: it.parameters,
      }))
    );
    enc.finish();
    return tx.settle(true);
  };

  const handles1 = installBatchAndCount([
    { reserved: resA, parameters: pageA.parameters },
    { reserved: resB, parameters: pageB.parameters },
  ]);
  assert.equal(handles1.length, 2);
  assert.ok(handles1[0] !== undefined && handles1[1] !== undefined);
  // 1 nanite.pageTranscode compute pass + 1 nanite.pageResolveRefs compute pass for the entire batch.
  assert.equal(computePasses, 2);
  assert.ok(totalDispatches >= 2);

  // Fill remaining 2 slots of the 3-slot persistent 1->4 MiB staging ring, then verify the 4th batch reuses slot 0 with 0 allocations.
  const pageC = makeSyntheticGeometry([{ vertices: 6, triangles: 3, refCount: 1 }], 300, [
    { pageLocalV: 4, targetLogicalV: 301 },
  ]);
  const resC = pool.planAndReservePage(owner, 3, pageC, 300)!;
  const handles2 = installBatchAndCount([{ reserved: resC, parameters: pageC.parameters }]);
  assert.ok(handles2[0] !== undefined);

  const pageD = makeSyntheticGeometry([{ vertices: 6, triangles: 3, refCount: 1 }], 400, [
    { pageLocalV: 4, targetLogicalV: 401 },
  ]);
  const resD = pool.planAndReservePage(owner, 4, pageD, 400)!;
  const handles3 = installBatchAndCount([{ reserved: resD, parameters: pageD.parameters }]);
  assert.ok(handles3[0] !== undefined);
  const backingsAfterRingWarmup = n.stats().backingCount;

  const pageE = makeSyntheticGeometry([{ vertices: 6, triangles: 3, refCount: 1 }], 500, [
    { pageLocalV: 4, targetLogicalV: 501 },
  ]);
  const resE = pool.planAndReservePage(owner, 5, pageE, 500)!;
  const handles4 = installBatchAndCount([{ reserved: resE, parameters: pageE.parameters }]);
  assert.ok(handles4[0] !== undefined);
  assert.equal(n.stats().backingCount, backingsAfterRingWarmup);

  pool.releasePage(handles1[0]!, true);
  pool.releasePage(handles1[1]!, true);
  pool.releasePage(handles2[0]!, true);
  pool.releasePage(handles3[0]!, true);
  pool.releasePage(handles4[0]!, true);
  n.backend.releaseBufferResource(sourceBuf);
  pool.destroy();
  assert.equal(n.stats().backingCount, 0);
});
