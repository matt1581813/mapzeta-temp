import test from 'node:test';
import assert from 'node:assert/strict';
import { NanitePagePool } from '../../../src/render/features/virtualGeometry/unified/NanitePagePool.js';
import {
  NANITE_CHUNK_BYTES,
  NANITE_CHUNK_WORDS,
  NANITE_CLUSTER_RECORD_WORDS,
  NANITE_INITIAL_CLUSTER_CAPACITY,
} from '../../../src/render/features/virtualGeometry/unified/NaniteLimits.js';
import type { MznPrepackedPage } from '../../../src/shared/nanite/MznFormat.js';
import { createNativeGeometryBackingFixture } from '../nativeGeometryBackingFixture.js';

function makePrepackedPage(
  chunkCount: number,
  clusterCount = chunkCount,
  localPageIndex = 1,
  usedWordsPerChunk = NANITE_CHUNK_WORDS
): MznPrepackedPage {
  const chunkWords = new Uint32Array(new ArrayBuffer(chunkCount * NANITE_CHUNK_WORDS * 4));
  const chunkUsedWords = new Uint32Array(new ArrayBuffer(chunkCount * 4)).fill(usedWordsPerChunk);
  const clusterChunkIndex = new Uint16Array(new ArrayBuffer(clusterCount * 2));
  const clusterWordOffset = new Uint16Array(new ArrayBuffer(clusterCount * 2));
  const clusterVertexCount = new Uint16Array(new ArrayBuffer(clusterCount * 2)).fill(12);
  const clusterTriangleCount = new Uint16Array(new ArrayBuffer(clusterCount * 2)).fill(8);
  const clusterLodLevel = new Uint8Array(new ArrayBuffer(clusterCount)).fill(localPageIndex === 0 ? 3 : 0);
  const clusterBounds = new Float32Array(new ArrayBuffer(clusterCount * 6 * 4));
  for (let c = 0; c < clusterCount; c++) {
    const ch = c % chunkCount;
    clusterChunkIndex[c] = ch;
    clusterWordOffset[c] = 0;
    chunkWords[ch * NANITE_CHUNK_WORDS + 6] = 20;
    chunkWords[ch * NANITE_CHUNK_WORDS + 7] = 32;
  }
  return {
    globalPageId: localPageIndex,
    meshIndex: 0,
    localPageIndex,
    chunkCount,
    clusterCount,
    totalVertices: clusterCount * 12,
    totalTriangles: clusterCount * 8,
    compressedBytes: chunkCount * 512,
    fromCache: false,
    decodeMs: 0.1,
    chunkWords,
    chunkUsedWords,
    clusterChunkIndex,
    clusterWordOffset,
    clusterVertexCount,
    clusterTriangleCount,
    clusterLodLevel,
    clusterBounds,
  };
}

test('NanitePagePool spans multiple banks with zero external fragmentation, evicts LRU, and reclaims idle tail banks', async (t) => {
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

  // 5 chunks span banks 0, 1, 2 (2 + 2 + 1) with zero external fragmentation.
  const handle0 = pool.installPrepackedPage(owner, 10, makePrepackedPage(5, 39))!;
  assert.ok(handle0 !== undefined);
  assert.equal(handle0.chunkIds.length, 5);
  assert.equal(pool.diagnostics.bankCount, 3);
  assert.equal(handle0.pinCount, 1);

  // Unpin handle0 and install a 4-chunk page -> fills remaining chunks + evicts handle0 via LRU.
  pool.unpinPage(handle0);
  const handle1 = pool.installPrepackedPage(owner, 12, makePrepackedPage(4, 30))!;
  assert.ok(handle1 !== undefined);
  assert.equal(handle1.chunkIds.length, 4);
  assert.equal(pool.diagnostics.evictions, 1);
  assert.deepEqual(evicted, [10]);

  // Release handle1 and install a 2-chunk page -> lowest-bank-first places both chunks in bank 0.
  pool.releasePage(handle1, true);
  const handle2 = pool.installPrepackedPage(owner, 13, makePrepackedPage(2, 18))!;
  assert.ok(handle2 !== undefined);
  assert.equal(pool.banks[0]!.chunks.usedCount, 2);
  assert.equal(pool.banks[1]!.chunks.usedCount, 0);
  assert.equal(pool.banks[2]!.chunks.usedCount, 0);
  assert.equal(pool.banks[3]!.chunks.usedCount, 0);

  // Tail banks 1, 2, 3 are idle (3 banks above initialBanks=1); before cooldown 0 reclaimed, after cooldown all 3 reclaimed.
  assert.equal(pool.reclaimIdleTailBanks(performance.now()), 0);
  assert.equal(pool.reclaimIdleTailBanks(performance.now() + 2000), 3);
  assert.equal(pool.diagnostics.bankCount, 1);

  // With handle2 pinned in bank 0 (2 chunks) and maxBytes=8 chunks, a 7-chunk page cannot fit and returns undefined cleanly.
  assert.equal(pool.installPrepackedPage(owner, 14, makePrepackedPage(7, 63)), undefined);
  for (let b = 1; b < pool.banks.length; b++) {
    assert.equal(pool.banks[b]!.chunks.usedCount, 0);
  }

  pool.releasePage(handle2, true);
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

  pool.advanceEpoch(); // epoch 1
  const handleA = pool.installPrepackedPage(owner, 100, makePrepackedPage(2, 18))!;
  assert.ok(handleA !== undefined);
  pool.unpinPage(handleA);
  pool.touchPage(handleA); // touched in epoch 1

  // Still in epoch 1 and epoch 2 (age <= 1): handleA is actively rendered and must NOT be evicted.
  assert.equal(pool.installPrepackedPage(owner, 200, makePrepackedPage(2, 18)), undefined);
  assert.deepEqual(evicted, []);
  pool.advanceEpoch(); // epoch 2 (age = 1)
  assert.equal(pool.installPrepackedPage(owner, 200, makePrepackedPage(2, 18)), undefined);
  assert.deepEqual(evicted, []);

  // Once camera moves away for 2 epochs without touching handleA (epoch 3, age = 2), eviction succeeds cleanly.
  pool.advanceEpoch(); // epoch 3
  const handleB = pool.installPrepackedPage(owner, 200, makePrepackedPage(2, 18))!;
  assert.ok(handleB !== undefined);
  assert.deepEqual(evicted, [100]);

  pool.releasePage(handleB, true);
  pool.destroy();
  assert.equal(n.stats().backingCount, 0);
});

test('NanitePagePool guards stale handle slot reuse (C1), cold tail eviction behind active head (H12), and backing-only directoryBackingRevision (L2)', async (t) => {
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
    if (data instanceof Uint32Array && data.length === 2) {
      dirWrites.push(offset);
    }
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

  // C1 & L2: install page A (slot 0), confirm directoryBackingRevision stays 0 on normal install, then
  // release A and reuse its clusterSlot for page B. Stale writeClusterFeatureBindings(handleA) must be rejected!
  const backingRevBefore = pool.directoryBackingRevision;
  const dirRevBefore = pool.directoryRevision;
  const handleA = pool.installPrepackedPage(owner, 10, makePrepackedPage(1, 1))!;
  assert.equal(pool.directoryRevision, dirRevBefore + 1);
  assert.equal(
    pool.directoryBackingRevision,
    backingRevBefore,
    'normal install must not bump directoryBackingRevision'
  );
  assert.equal(pool.isPageAlive(handleA), true);
  const reusedSlot = handleA.clusterSlots[0]!;
  pool.releasePage(handleA, true);
  assert.equal(pool.isPageAlive(handleA), false);

  const handleB = pool.installPrepackedPage(owner, 20, makePrepackedPage(1, 1))!;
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
  const handleA2 = pool.installPrepackedPage(owner, 30, makePrepackedPage(1, 1))!;
  pool.unpinPage(handleA2);
  for (let e = 0; e < 5; e++) {
    pool.advanceEpoch();
  }
  pool.touchPage(handleA2); // active at epoch 5; handleB is still pinned with epoch 0
  assert.equal(pool.hasEvictableColdPages(), false);
  assert.equal(pool.installPrepackedPage(owner, 40, makePrepackedPage(1, 1)), undefined);

  pool.unpinPage(handleB); // cold (epoch 0 < 5 - 1) unpinned behind/beside active handleA2
  assert.equal(pool.hasEvictableColdPages(), true);
  const handleC = pool.installPrepackedPage(owner, 40, makePrepackedPage(1, 1))!;
  assert.ok(handleC !== undefined, 'must evict cold handleB even when active handleA2 is in LRU');
  assert.deepEqual(evicted, [20]);
  assert.equal(pool.isPageAlive(handleA2), true);

  pool.releasePage(handleA2, true);
  pool.releasePage(handleC, true);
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

  pool.advanceEpoch(); // epoch 1
  const handleA = pool.installPrepackedPage(owner, 1, makePrepackedPage(2, 18))!;
  pool.unpinPage(handleA);
  pool.touchPage(handleA); // lastTouched = 1

  for (let i = 0; i < 5; i++) {
    pool.advanceEpoch(); // epoch 2..6 (age 1..5 < 6)
    assert.equal(pool.coldEvictableChunkCount(), 0);
    assert.equal(pool.installPrepackedPage(owner, 2, makePrepackedPage(2, 18)), undefined);
  }
  pool.advanceEpoch(); // epoch 7 (age = 6 >= coldEpochAge)
  assert.equal(pool.coldEvictableChunkCount(), 2);
  const handleB = pool.installPrepackedPage(owner, 2, makePrepackedPage(2, 18))!;
  assert.ok(handleB !== undefined);

  pool.releasePage(handleB, true);
  pool.destroy();
  assert.equal(n.stats().backingCount, 0);
});

test('NanitePagePool grows clusterDirectory cleanly across prepacked page installs and MZFT binding writes', async (t) => {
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

  const handle0 = pool.installPrepackedPage(owner, 1, makePrepackedPage(1, 1))!;
  const committedBuf = pool.clusterDirectoryBuffer;
  const rev0 = pool.directoryBackingRevision;

  // Trigger _growClusterDirectory() by installing NANITE_INITIAL_CLUSTER_CAPACITY additional clusters.
  let copiedOldToNew = false;
  const origEnc = n.backend.device.createCommandEncoder.bind(n.backend.device);
  n.backend.device.createCommandEncoder = ((desc?: GPUCommandEncoderDescriptor) => {
    const enc = origEnc(desc);
    const origCopy = enc.copyBufferToBuffer.bind(enc);
    enc.copyBufferToBuffer = ((
      src: GPUBuffer,
      srcOff: number,
      dst: GPUBuffer,
      dstOff: number,
      size?: number
    ) => {
      if (src === committedBuf && dst !== committedBuf) {
        copiedOldToNew = true;
      }
      origCopy(src, srcOff, dst, dstOff, size);
    }) as GPUCommandEncoder['copyBufferToBuffer'];
    return enc;
  }) as GPUDevice['createCommandEncoder'];

  const handleGrow = pool.installPrepackedPage(
    owner,
    2,
    makePrepackedPage(1, NANITE_INITIAL_CLUSTER_CAPACITY)
  )!;
  assert.ok(handleGrow !== undefined);
  assert.equal(pool.clusterCapacity, NANITE_INITIAL_CLUSTER_CAPACITY * 2);
  assert.equal(copiedOldToNew, true);
  assert.notEqual(pool.clusterDirectoryBuffer, committedBuf);
  assert.equal(pool.directoryBackingRevision, rev0 + 1);

  // MZFT binding write after growth targets the newly committed directory buffer cleanly.
  assert.equal(
    pool.writeClusterFeatureBindings(
      [{ slot: handle0.clusterSlots[0]!, featureMeta: 0x80000077, featureDataByteOffset: 128 }],
      handle0
    ),
    true
  );
  assert.equal(writtenTargets.length, 1);
  assert.equal(writtenTargets[0]!.buf, pool.clusterDirectoryBuffer);
  assert.equal(writtenTargets[0]!.offset, handle0.clusterSlots[0]! * NANITE_CLUSTER_RECORD_WORDS * 4 + 40);
  assert.equal(writtenTargets[0]!.word0, 0x80000077);

  pool.releasePage(handle0, true);
  pool.releasePage(handleGrow, true);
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

  pool.advanceEpoch(); // epoch 1
  // Bank 0: pinned handle0 (2 chunks); Bank 1: unpinned handle1 (2 chunks); Bank 2: unpinned handle2 (1 chunk).
  const handle0 = pool.installPrepackedPage(owner, 10, makePrepackedPage(2, 18))!;
  const handle1 = pool.installPrepackedPage(owner, 20, makePrepackedPage(2, 18))!;
  const handle2 = pool.installPrepackedPage(owner, 30, makePrepackedPage(1, 1))!;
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
  pool.destroy();
  assert.equal(n.stats().backingCount, 0);
});

test('NanitePagePool.installPrepackedPage sub-allocates pinned Page-0 roots into shared 16 KiB chunks with exact refcounted cleanup', async (t) => {
  const dirBytes = NANITE_INITIAL_CLUSTER_CAPACITY * NANITE_CLUSTER_RECORD_WORDS * 4;
  const n = await createNativeGeometryBackingFixture({
    managerOptions: {
      budgetBytes: dirBytes + 4 * 1024 * 1024,
      maximumBackings: 32,
    },
    maxBufferSize: 32 * 1024 * 1024,
  });
  t.after(n.close);

  const pool = await NanitePagePool.create(n.backend, {
    bankBytes: 4 * NANITE_CHUNK_BYTES,
    maxBytes: 8 * NANITE_CHUNK_BYTES,
    initialBanks: 1,
  });
  const owner = { onPageEvicted() {} };

  const makeSmallRootPage = (meshIndex: number, usedWords: number) => {
    const p = makePrepackedPage(1, 1, 0, usedWords);
    return { ...p, globalPageId: meshIndex, meshIndex };
  };

  // Install 3 tiny root pages (1000 words each) -> must all pack into 1 single 4096-word chunk!
  const h0 = pool.installPrepackedPage(owner, 1, makeSmallRootPage(0, 1000), { sharePinnedChunk: true })!;
  const h1 = pool.installPrepackedPage(owner, 2, makeSmallRootPage(1, 1000), { sharePinnedChunk: true })!;
  const h2 = pool.installPrepackedPage(owner, 3, makeSmallRootPage(2, 1000), { sharePinnedChunk: true })!;
  assert.ok(h0 && h1 && h2);
  assert.equal(pool.diagnostics.usedChunks, 1);
  assert.equal(h0.clusters[0]!.chunkWordOffset, 0);
  assert.equal(h1.clusters[0]!.chunkWordOffset, 1000);
  assert.equal(h2.clusters[0]!.chunkWordOffset, 2000);

  // 4th page (1500 words) exceeds remaining 1096 words -> allocates chunk 1.
  const h3 = pool.installPrepackedPage(owner, 4, makeSmallRootPage(3, 1500), { sharePinnedChunk: true })!;
  assert.ok(h3);
  assert.equal(pool.diagnostics.usedChunks, 2);
  assert.equal(h3.clusters[0]!.chunkWordOffset, 4096);

  // Partial release of shared chunk 0 keeps chunk 0 allocated until its last owner releases.
  pool.releasePage(h0, true);
  assert.equal(pool.diagnostics.usedChunks, 2);
  pool.releasePage(h1, true);
  assert.equal(pool.diagnostics.usedChunks, 2);
  pool.releasePage(h2, true);
  assert.equal(pool.diagnostics.usedChunks, 1);
  pool.releasePage(h3, true);
  assert.equal(pool.diagnostics.usedChunks, 0);

  pool.destroy();
  assert.equal(n.stats().backingCount, 0);
});
