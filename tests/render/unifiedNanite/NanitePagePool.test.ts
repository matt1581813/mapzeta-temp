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

test('NanitePagePool protects active-epoch touched pages from thrash eviction until stale', async (t) => {
  const dirBytes = NANITE_INITIAL_CLUSTER_CAPACITY * NANITE_CLUSTER_RECORD_WORDS * 4;
  const n = await createNativeGeometryBackingFixture({
    managerOptions: {
      budgetBytes: dirBytes + 4 * 1024 * 1024,
      maximumBackings: 32,
    },
    maxBufferSize: 32 * 1024 * 1024,
  });
  t.after(n.close);

  // Single 2-chunk bank (max 2 chunks total) so installing a 2nd 2-chunk page requires evicting the 1st.
  const pool = await NanitePagePool.create(n.backend, {
    bankBytes: 2 * NANITE_CHUNK_BYTES,
    maxBytes: 2 * NANITE_CHUNK_BYTES,
    initialBanks: 1,
  });
  const evicted: number[] = [];
  const owner = {
    onPageEvicted(pageKey: number) {
      evicted.push(pageKey);
    },
  };
  const sourceBuf = n.backend.createBufferResource({ size: 64, usage: GPUBufferUsage.STORAGE });
  const twoChunkDataA = makeSyntheticGeometry(
    Array.from({ length: 18 }, () => ({ vertices: 256, triangles: 128 })),
    0
  );
  const twoChunkDataB = makeSyntheticGeometry(
    Array.from({ length: 18 }, () => ({ vertices: 256, triangles: 128 })),
    5000
  );

  pool.advanceEpoch(); // epoch 1
  const resA = pool.planAndReservePage(owner, 100, twoChunkDataA, 0)!;
  assert.ok(resA !== undefined);
  let enc = n.backend.device.createCommandEncoder();
  const handleA = pool.encodeInstall(enc, resA, { buffer: sourceBuf }, twoChunkDataA.parameters).settle(true)!;
  pool.unpinPage(handleA);
  pool.touchPage(handleA); // touched in epoch 1

  // Still in epoch 1 and epoch 2 (age <= 1): handleA is actively rendered and must NOT be evicted.
  assert.equal(pool.planAndReservePage(owner, 200, twoChunkDataB, 5000), undefined);
  assert.deepEqual(evicted, []);
  pool.advanceEpoch(); // epoch 2 (age = 1)
  assert.equal(pool.planAndReservePage(owner, 200, twoChunkDataB, 5000), undefined);
  assert.deepEqual(evicted, []);

  // Once camera moves away for 2 epochs without touching handleA (epoch 3, age = 2), eviction succeeds cleanly.
  pool.advanceEpoch(); // epoch 3
  const resB = pool.planAndReservePage(owner, 200, twoChunkDataB, 5000);
  assert.ok(resB !== undefined);
  assert.deepEqual(evicted, [100]);
  enc = n.backend.device.createCommandEncoder();
  const handleB = pool.encodeInstall(enc, resB, { buffer: sourceBuf }, twoChunkDataB.parameters).settle(true)!;

  pool.releasePage(handleB, true);
  n.backend.releaseBufferResource(sourceBuf);
  pool.destroy();
  assert.equal(n.stats().backingCount, 0);
});

test('NanitePagePool guards stale handle slot reuse (C1), idempotent rollback (M4), cold tail eviction behind active head (H12), and backing-only directoryBackingRevision (L2)', async (t) => {
  const dirBytes = NANITE_INITIAL_CLUSTER_CAPACITY * NANITE_CLUSTER_RECORD_WORDS * 4;
  const n = await createNativeGeometryBackingFixture({
    managerOptions: {
      budgetBytes: dirBytes + 4 * 1024 * 1024,
      maximumBackings: 32,
    },
    maxBufferSize: 32 * 1024 * 1024,
  });
  t.after(n.close);

  const dirWrites: number[] = [];
  const origWrite = n.backend.device.queue.writeBuffer.bind(n.backend.device.queue);
  n.backend.device.queue.writeBuffer = ((
    buf: GPUBuffer,
    offset: number,
    data: BufferSource,
    dataOffset?: number,
    size?: number
  ) => {
    dirWrites.push(offset);
    origWrite(buf, offset, data, dataOffset, size);
  }) as GPUQueue['writeBuffer'];

  // 2 chunks total across 1 bank; each 1-chunk page holds 1 cluster so 2 pages fill the pool completely.
  const pool = await NanitePagePool.create(n.backend, {
    bankBytes: 2 * NANITE_CHUNK_BYTES,
    maxBytes: 2 * NANITE_CHUNK_BYTES,
    initialBanks: 1,
  });
  const evicted: number[] = [];
  const owner = {
    onPageEvicted(pageKey: number) {
      evicted.push(pageKey);
    },
  };
  const sourceBuf = n.backend.createBufferResource({ size: 64, usage: GPUBufferUsage.STORAGE });
  const oneChunkA = makeSyntheticGeometry([{ vertices: 4, triangles: 2 }], 0);
  const oneChunkB = makeSyntheticGeometry([{ vertices: 4, triangles: 2 }], 100);
  const oneChunkC = makeSyntheticGeometry([{ vertices: 4, triangles: 2 }], 200);

  // M4: double releaseReservation must be idempotent and never corrupt freelist.
  const resTmp = pool.planAndReservePage(owner, 1, oneChunkA, 0)!;
  assert.ok(resTmp !== undefined);
  pool.releaseReservation(resTmp);
  pool.releaseReservation(resTmp);
  assert.equal(pool.occupancyRatio, 0);

  // C1 & L2: install page A (slot 0), confirm directoryBackingRevision stays 0 on normal install, then
  // release A and reuse its clusterSlot for page B. Stale writeClusterFeatureBindings(handleA) must be rejected!
  const backingRevBefore = pool.directoryBackingRevision;
  const dirRevBefore = pool.directoryRevision;
  const resA = pool.planAndReservePage(owner, 10, oneChunkA, 0)!;
  const encA = n.backend.device.createCommandEncoder();
  const handleA = pool.encodeInstall(encA, resA, { buffer: sourceBuf }, oneChunkA.parameters).settle(true)!;
  assert.equal(pool.directoryRevision, dirRevBefore + 1);
  assert.equal(pool.directoryBackingRevision, backingRevBefore, 'normal install must not bump directoryBackingRevision');
  assert.equal(pool.isPageAlive(handleA), true);
  const reusedSlot = handleA.clusterSlots[0]!;
  pool.releasePage(handleA, true);
  assert.equal(pool.isPageAlive(handleA), false);

  const resB = pool.planAndReservePage(owner, 20, oneChunkB, 100)!;
  const encB = n.backend.device.createCommandEncoder();
  const handleB = pool.encodeInstall(encB, resB, { buffer: sourceBuf }, oneChunkB.parameters).settle(true)!;
  assert.equal(handleB.clusterSlots[0], reusedSlot);

  dirWrites.length = 0;
  assert.equal(
    pool.writeClusterFeatureBindings(
      [{ slot: reusedSlot, featureMeta: 0x80000001, featureDataByteOffset: 0 }],
      handleA
    ),
    false,
    'retired handleA must never overwrite reused clusterSlot owned by handleB'
  );
  assert.equal(dirWrites.length, 0);
  assert.equal(
    pool.writeClusterFeatureBindings(
      [{ slot: reusedSlot, featureMeta: 0x80000002, featureDataByteOffset: 0 }],
      handleB
    ),
    true
  );
  assert.equal(dirWrites.length, 1);

  // H12: page B is cold (lastTouchedEpoch=0) while pinned; page A2 is hot (touched in epoch 5) at LRU head.
  // When page B is unpinned at epoch 5, it must be immediately evictable despite active page A2!
  const resA2 = pool.planAndReservePage(owner, 30, oneChunkA, 0)!;
  const encA2 = n.backend.device.createCommandEncoder();
  const handleA2 = pool.encodeInstall(encA2, resA2, { buffer: sourceBuf }, oneChunkA.parameters).settle(true)!;
  pool.unpinPage(handleA2);
  for (let e = 0; e < 5; e++) {
    pool.advanceEpoch();
  }
  pool.touchPage(handleA2); // active at epoch 5; handleB is still pinned with epoch 0
  assert.equal(pool.hasEvictableColdPages(), false);
  assert.equal(pool.planAndReservePage(owner, 40, oneChunkC, 200), undefined);

  pool.unpinPage(handleB); // cold (epoch 0 < 5 - 1) unpinned behind/beside active handleA2
  assert.equal(pool.hasEvictableColdPages(), true);
  const resC = pool.planAndReservePage(owner, 40, oneChunkC, 200);
  assert.ok(resC !== undefined, 'must evict cold handleB even when active handleA2 is in LRU');
  assert.deepEqual(evicted, [20]);
  assert.equal(pool.isPageAlive(handleA2), true);

  const encC = n.backend.device.createCommandEncoder();
  const handleC = pool.encodeInstall(encC, resC, { buffer: sourceBuf }, oneChunkC.parameters).settle(true)!;
  pool.releasePage(handleA2, true);
  pool.releasePage(handleC, true);
  n.backend.releaseBufferResource(sourceBuf);
  pool.destroy();
  assert.equal(n.stats().backingCount, 0);
});

test('NanitePagePool respects configurable coldEpochAge and reports coldEvictableChunkCount accurately', async (t) => {
  const dirBytes = NANITE_INITIAL_CLUSTER_CAPACITY * NANITE_CLUSTER_RECORD_WORDS * 4;
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: dirBytes + 4 * 1024 * 1024, maximumBackings: 32 },
    maxBufferSize: 32 * 1024 * 1024,
  });
  t.after(n.close);

  const pool = await NanitePagePool.create(n.backend, {
    bankBytes: 2 * NANITE_CHUNK_BYTES,
    maxBytes: 2 * NANITE_CHUNK_BYTES,
    initialBanks: 1,
    coldEpochAge: 6,
  });
  const owner = { onPageEvicted() {} };
  const sourceBuf = n.backend.createBufferResource({ size: 64, usage: GPUBufferUsage.STORAGE });
  const twoChunkA = makeSyntheticGeometry(
    Array.from({ length: 18 }, () => ({ vertices: 256, triangles: 128 })),
    0
  );
  const twoChunkB = makeSyntheticGeometry(
    Array.from({ length: 18 }, () => ({ vertices: 256, triangles: 128 })),
    5000
  );

  pool.advanceEpoch(); // epoch 1
  const resA = pool.planAndReservePage(owner, 1, twoChunkA, 0)!;
  const encA = n.backend.device.createCommandEncoder();
  const handleA = pool.encodeInstall(encA, resA, { buffer: sourceBuf }, twoChunkA.parameters).settle(true)!;
  pool.unpinPage(handleA);
  pool.touchPage(handleA); // lastTouched = 1

  for (let i = 0; i < 5; i++) {
    pool.advanceEpoch(); // epoch 2..6 (age 1..5 < 6)
    assert.equal(pool.coldEvictableChunkCount(), 0);
    assert.equal(pool.planAndReservePage(owner, 2, twoChunkB, 5000), undefined);
  }
  pool.advanceEpoch(); // epoch 7 (age = 6 >= coldEpochAge)
  assert.equal(pool.coldEvictableChunkCount(), 2);
  const resB = pool.planAndReservePage(owner, 2, twoChunkB, 5000);
  assert.ok(resB !== undefined);
  const encB = n.backend.device.createCommandEncoder();
  const handleB = pool.encodeInstall(encB, resB, { buffer: sourceBuf }, twoChunkB.parameters).settle(true)!;

  pool.releasePage(handleB, true);
  n.backend.releaseBufferResource(sourceBuf);
  pool.destroy();
  assert.equal(n.stats().backingCount, 0);
});

test('NanitePagePool isolates clusterDirectory growth across MZFT writes, reservation rollback, and settle(false)', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 32 },
    maxBufferSize: 64 * 1024 * 1024,
  });
  t.after(n.close);

  const writtenTargets: { buf: GPUBuffer; offset: number; word0: number }[] = [];
  const origWrite = n.backend.device.queue.writeBuffer.bind(n.backend.device.queue);
  n.backend.device.queue.writeBuffer = ((
    buf: GPUBuffer,
    offset: number,
    data: BufferSource,
    dataOffset?: number,
    size?: number
  ) => {
    if (data instanceof Uint32Array && data.length === 2) {
      writtenTargets.push({ buf, offset, word0: data[0]! });
    }
    origWrite(buf, offset, data, dataOffset, size);
  }) as GPUQueue['writeBuffer'];

  const pool = await NanitePagePool.create(n.backend, {
    bankBytes: 256 * NANITE_CHUNK_BYTES,
    maxBytes: 512 * NANITE_CHUNK_BYTES,
    initialBanks: 1,
  });
  const owner = { onPageEvicted() {} };
  const sourceBuf = n.backend.createBufferResource({ size: 64, usage: GPUBufferUsage.STORAGE });

  const initialData = makeSyntheticGeometry([{ vertices: 4, triangles: 2 }], 0);
  const res0 = pool.planAndReservePage(owner, 1, initialData, 0)!;
  const enc0 = n.backend.device.createCommandEncoder();
  const handle0 = pool.encodeInstall(enc0, res0, { buffer: sourceBuf }, initialData.parameters).settle(true)!;

  const committedBuf = pool.clusterDirectoryBuffer;
  const rev0 = pool.directoryBackingRevision;

  // Trigger _growClusterDirectory() by reserving NANITE_INITIAL_CLUSTER_CAPACITY additional clusters.
  const growData = makeSyntheticGeometry(
    Array.from({ length: NANITE_INITIAL_CLUSTER_CAPACITY }, () => ({ vertices: 4, triangles: 2 })),
    1000
  );
  const resGrow = pool.planAndReservePage(owner, 2, growData, 1000)!;
  assert.ok(resGrow !== undefined);
  assert.equal(pool.clusterCapacity, NANITE_INITIAL_CLUSTER_CAPACITY * 2);
  assert.equal(
    pool.clusterDirectoryBuffer,
    committedBuf,
    'unencoded staged directory backing must not be exposed before copyBufferToBuffer'
  );
  assert.equal(pool.directoryBackingRevision, rev0);

  // MZFT binding write while growth is staged must target committedBuf so pending copyBufferToBuffer preserves it.
  assert.equal(
    pool.writeClusterFeatureBindings(
      [{ slot: handle0.clusterSlots[0]!, featureMeta: 0x80000077, featureDataByteOffset: 128 }],
      handle0
    ),
    true
  );
  assert.equal(writtenTargets.length, 1);
  assert.equal(writtenTargets[0]!.buf, committedBuf);
  assert.equal(writtenTargets[0]!.offset, handle0.clusterSlots[0]! * NANITE_CLUSTER_RECORD_WORDS * 4 + 40);
  assert.equal(writtenTargets[0]!.word0, 0x80000077);

  // Aborted frame transaction settle(false) must revert clusterDirectoryBuffer back to committedBuf.
  const encAbort = n.backend.device.createCommandEncoder();
  const txAbort = pool.encodeInstall(encAbort, resGrow, { buffer: sourceBuf }, growData.parameters);
  const stagedBuf = pool.clusterDirectoryBuffer;
  assert.notEqual(stagedBuf, committedBuf);
  assert.equal(pool.directoryBackingRevision, rev0 + 1);
  assert.equal(txAbort.settle(false), undefined);
  assert.equal(pool.clusterDirectoryBuffer, committedBuf);
  assert.equal(pool.directoryBackingRevision, rev0 + 2);

  // Subsequent committed install copies committedBuf -> stagedBuf and retires old committed backing cleanly.
  let copiedOldToNew = false;
  const resCommit = pool.planAndReservePage(owner, 3, growData, 1000)!;
  const encCommit = n.backend.device.createCommandEncoder();
  const origCopy = encCommit.copyBufferToBuffer.bind(encCommit);
  encCommit.copyBufferToBuffer = ((
    src: GPUBuffer,
    srcOff: number,
    dst: GPUBuffer,
    dstOff: number,
    size?: number
  ) => {
    if (src === committedBuf && dst === stagedBuf) {
      copiedOldToNew = true;
    }
    origCopy(src, srcOff, dst, dstOff, size);
  }) as GPUCommandEncoder['copyBufferToBuffer'];
  const handleCommit = pool
    .encodeInstall(encCommit, resCommit, { buffer: sourceBuf }, growData.parameters)
    .settle(true)!;
  assert.equal(copiedOldToNew, true);
  assert.equal(pool.clusterDirectoryBuffer, stagedBuf);

  pool.releasePage(handle0, true);
  pool.releasePage(handleCommit, true);
  n.backend.releaseBufferResource(sourceBuf);
  pool.destroy();
  assert.equal(n.stats().backingCount, 0);
});

test('NanitePagePool.reclaimIdleTailBanks drains cold-only unpinned tail banks after cooldown while preserving hot/pinned tail banks (P2-3)', async (t) => {
  const dirBytes = NANITE_INITIAL_CLUSTER_CAPACITY * NANITE_CLUSTER_RECORD_WORDS * 4;
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: dirBytes + 8 * 1024 * 1024, maximumBackings: 32 },
    maxBufferSize: 32 * 1024 * 1024,
  });
  t.after(n.close);

  const pool = await NanitePagePool.create(n.backend, {
    bankBytes: 2 * NANITE_CHUNK_BYTES,
    maxBytes: 6 * NANITE_CHUNK_BYTES,
    initialBanks: 1,
    idleReclaimMs: 1500,
    coldEpochAge: 2,
  });
  const evicted: number[] = [];
  const owner = {
    onPageEvicted(pageKey: number) {
      evicted.push(pageKey);
    },
  };
  const sourceBuf = n.backend.createBufferResource({ size: 64, usage: GPUBufferUsage.STORAGE });
  const twoChunkSpec = Array.from({ length: 18 }, () => ({ vertices: 256, triangles: 128 }));
  const page0Data = makeSyntheticGeometry(twoChunkSpec, 0);
  const page1Data = makeSyntheticGeometry(twoChunkSpec, 5000);
  const page2Data = makeSyntheticGeometry([{ vertices: 4, triangles: 2 }], 10000);

  pool.advanceEpoch(); // epoch 1
  const install = (key: number, data: ReturnType<typeof makeSyntheticGeometry>, vBase: number) => {
    const res = pool.planAndReservePage(owner, key, data, vBase)!;
    assert.ok(res !== undefined);
    const enc = n.backend.device.createCommandEncoder();
    return pool.encodeInstall(enc, res, { buffer: sourceBuf }, data.parameters).settle(true)!;
  };

  // Bank 0: pinned handle0 (2 chunks); Bank 1: unpinned handle1 (2 chunks); Bank 2: unpinned handle2 (1 chunk).
  const handle0 = install(10, page0Data, 0);
  const handle1 = install(20, page1Data, 5000);
  const handle2 = install(30, page2Data, 10000);
  assert.equal(pool.diagnostics.bankCount, 3);
  pool.unpinPage(handle1);
  pool.touchPage(handle1);
  pool.unpinPage(handle2);
  pool.touchPage(handle2);

  // Epoch 2 (age = 1 < coldEpochAge = 2): tail Bank 2 is still hot -> must not start cooldown or evict.
  pool.advanceEpoch();
  assert.equal(pool.reclaimIdleTailBanks(1000), 0);
  assert.equal(pool.diagnostics.bankCount, 3);
  assert.deepEqual(evicted, []);

  // Epoch 3 (age = 2 >= coldEpochAge): keep Bank 1 hot via touchPage(handle1), let tail Bank 2 go cold.
  pool.advanceEpoch();
  pool.touchPage(handle1);
  // First check at t=1000 arms coldSinceMs=1000 without evicting before idleReclaimMs (1500ms).
  assert.equal(pool.reclaimIdleTailBanks(1000), 0);
  assert.equal(pool.reclaimIdleTailBanks(2400), 0);
  assert.equal(pool.isPageAlive(handle2), true);

  // At t=2600 (>= 1000 + 1500), tail Bank 2 drains cold handle2 and reclaims Bank 2, stopping at hot Bank 1.
  assert.equal(pool.reclaimIdleTailBanks(2600), 1);
  assert.deepEqual(evicted, [30]);
  assert.equal(pool.isPageAlive(handle2), false);
  assert.equal(pool.isPageAlive(handle1), true);
  assert.equal(pool.diagnostics.bankCount, 2);

  // Once handle1 also goes cold (epoch 5), touching it mid-cooldown resets coldSinceMs cleanly.
  pool.advanceEpoch(); // epoch 4
  pool.advanceEpoch(); // epoch 5 (handle1 age = 2 -> cold)
  assert.equal(pool.reclaimIdleTailBanks(3000), 0); // arms coldSinceMs=3000
  pool.touchPage(handle1); // becomes hot at epoch 5 & resets coldSinceMs
  assert.equal(pool.reclaimIdleTailBanks(5000), 0);
  assert.equal(pool.diagnostics.bankCount, 2);

  // Let handle1 go cold again (epoch 7) and pass full 1500ms cooldown -> drains handle1 and reclaims Bank 1.
  pool.advanceEpoch(); // epoch 6
  pool.advanceEpoch(); // epoch 7
  assert.equal(pool.reclaimIdleTailBanks(6000), 0);
  assert.equal(pool.reclaimIdleTailBanks(7600), 1);
  assert.deepEqual(evicted, [30, 20]);
  assert.equal(pool.diagnostics.bankCount, 1);

  pool.releasePage(handle0, true);
  n.backend.releaseBufferResource(sourceBuf);
  pool.destroy();
  assert.equal(n.stats().backingCount, 0);
});
