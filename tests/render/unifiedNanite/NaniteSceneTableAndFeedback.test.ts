import test from 'node:test';
import assert from 'node:assert/strict';
import type { NativeLodDirectory } from '../../../src/shared/nanite/NativeLodDirectory.js';
import { FreeSpanAllocator } from '../../../src/render/features/virtualGeometry/unified/FreeSpanAllocator.js';
import { GrowableWordBuffer } from '../../../src/render/features/virtualGeometry/unified/NaniteSceneBuffers.js';
import {
  floatToHalfCeil,
  NaniteSceneTable,
} from '../../../src/render/features/virtualGeometry/unified/NaniteSceneTable.js';
import { NaniteCullPipeline } from '../../../src/render/features/virtualGeometry/unified/NaniteCullPipeline.js';
import type { NaniteHzbPyramid } from '../../../src/render/features/virtualGeometry/unified/NaniteHzbPyramid.js';
import { NaniteFeedback } from '../../../src/render/features/virtualGeometry/unified/NaniteFeedback.js';
import { NanitePagePool } from '../../../src/render/features/virtualGeometry/unified/NanitePagePool.js';
import {
  NANITE_CHILD_FLAG_STOP_DESCENT,
  NANITE_HZB_STATE_HEADER_WORDS,
  NANITE_MAX_VISIBLE_CAPACITY_PER_PHASE,
  NANITE_PHASE_COUNT,
} from '../../../src/render/features/virtualGeometry/unified/NaniteLimits.js';
import { createNativeGeometryBackingFixture } from '../nativeGeometryBackingFixture.js';

function makeSyntheticV2Directory(clusterCountPerPage = 2): NativeLodDirectory {
  // Node 0: child 0 -> group 0 part 0 (page 0 root clusters), child 1 -> group 1 part 0 (page 1 detail clusters).
  const hierarchy = new Uint32Array(60);
  const hf = new Float32Array(hierarchy.buffer);
  for (let child = 0; child < 2; child++) {
    hf[child * 4] = 0;
    hf[child * 4 + 1] = 0;
    hf[child * 4 + 2] = 0;
    hf[child * 4 + 3] = 100;
    // binary16 1.0 = 0x3c00 -> min=1.0, max=1.0 -> ((0x3c00 << 16) | 0x3c00)
    hierarchy[child * 4 + 19] = (0x3c00 << 16) | 0x3c00;
    hierarchy[48 + child * 3] = 1; // non-0xffffffff leaf part marker
    hierarchy[48 + child * 3 + 1] = 1 << 16;
  }

  const totalClusters = clusterCountPerPage * 2;
  const clusterLod = new Uint32Array(totalClusters * 5);
  const clf = new Float32Array(clusterLod.buffer);
  for (let c = 0; c < totalClusters; c++) {
    clf[c * 5] = c;
    clf[c * 5 + 1] = 0;
    clf[c * 5 + 2] = 0;
    clf[c * 5 + 3] = 50;
    clusterLod[c * 5 + 4] = 0x3c00;
  }

  const makePageClusters = (pageIdx: number) =>
    Array.from({ length: clusterCountPerPage }, (_, i) => ({
      vertices: 32,
      triangles: 16,
      flags: pageIdx === 0 ? 2 : 0, // root starts as streamingLeaf
      vertexBase: (pageIdx * clusterCountPerPage + i) * 32,
      indexBase: (pageIdx * clusterCountPerPage + i) * 48,
    }));

  const locations0 = Array.from({ length: 1 }, () => 0);
  return {
    format: 'native-lod-directory-v2',
    engineCommit: 'test',
    resource: 'synthetic-mesh',
    hierarchy,
    roots: [0],
    rootReferences: [],
    pageRanges: [0, 1],
    pages: [
      {
        byteLength: 1024,
        dependencies: [],
        vertexBase: 0,
        indexBase: 0,
        vertexCount: clusterCountPerPage * 32,
        triangleCount: clusterCountPerPage * 16,
        clusters: makePageClusters(0),
      },
      {
        byteLength: 1024,
        dependencies: [0],
        vertexBase: clusterCountPerPage * 32,
        indexBase: clusterCountPerPage * 48,
        vertexCount: clusterCountPerPage * 32,
        triangleCount: clusterCountPerPage * 16,
        clusters: makePageClusters(1),
      },
    ],
    groups: [
      {
        pages: [0],
        parts: [
          {
            page: 0,
            firstCluster: 0,
            numClusters: clusterCountPerPage,
            leafCounter: 0,
            locations: locations0,
          },
        ],
        parents: [],
      },
      {
        pages: [1],
        parts: [
          {
            page: 1,
            firstCluster: 0,
            numClusters: clusterCountPerPage,
            leafCounter: 0,
            locations: [1],
          },
        ],
        parents: [
          {
            group: 0,
            part: 0,
            clusters: [0],
          },
        ],
      },
    ],
    vertexCount: totalClusters * 32,
    indexCount: totalClusters * 48,
    clusterLod,
  };
}

test('FreeSpanAllocator.highWater tracks tail free spans across allocate, free, and grow', () => {
  const alloc = new FreeSpanAllocator(64);
  assert.equal(alloc.highWater, 0);

  const a = alloc.allocate(10);
  const b = alloc.allocate(20);
  assert.equal(a, 0);
  assert.equal(b, 10);
  assert.equal(alloc.highWater, 30);

  // Free middle span -> tail highWater stays 30.
  alloc.free(a, 10);
  assert.equal(alloc.highWater, 30);

  // Free tail span -> highWater drops to 0 because all spans coalesce.
  alloc.free(b, 20);
  assert.equal(alloc.highWater, 0);

  // Fill completely -> highWater equals capacity; after grow, highWater still equals old capacity.
  assert.equal(alloc.allocate(64), 0);
  assert.equal(alloc.highWater, 64);
  alloc.grow(128);
  assert.equal(alloc.highWater, 64);
});

test('NaniteSceneTable manages resources, DAG residency, instances, transforms, state growth, and zero-leak destroy', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(n.close);

  const scene = NaniteSceneTable.create(n.backend, { maxBanks: 2 });
  assert.equal(n.stats().backingCount, 7);
  assert.ok(scene.requestBaseWord < scene.historyBank0BaseWord);
  assert.ok(scene.historyBank0BaseWord < scene.historyBank1BaseWord);

  const dir = makeSyntheticV2Directory(2);
  const res = scene.registerResource(dir);
  assert.equal(scene.resourceCount, 1);

  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const instA = scene.addInstance(res, { modelMatrix: identity, color: [1, 0, 0, 1], cullMode: 0 });
  const largeEcefMatrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -2177800.123, 4388500.456, 4070200.789, 1];
  const instB = scene.addInstance(res, { modelMatrix: largeEcefMatrix, cullMode: 2 });

  // Deduplicated identical linear transform + split IEEE-754 48-bit high/low anchor.
  assert.equal(scene.diagnostics.transformCount, 1);
  assert.equal(scene.activeInstanceCount, 2);
  const instancesF32 = new Float32Array(
    (scene as unknown as { _instancesBuf: { words: Uint32Array } })._instancesBuf.words.buffer
  );
  const bOff = instB.instanceId * 16;
  assert.equal(instancesF32[bOff + 4], Math.fround(-2177800.123));
  const rx = instancesF32[bOff + 4]! + instancesF32[bOff + 8]!;
  const ry = instancesF32[bOff + 5]! + instancesF32[bOff + 9]!;
  const rz = instancesF32[bOff + 6]! + instancesF32[bOff + 10]!;
  assert.ok(Math.abs(rx - -2177800.123) < 1e-6);
  assert.ok(Math.abs(ry - 4388500.456) < 1e-6);
  assert.ok(Math.abs(rz - 4070200.789) < 1e-6);

  // Sheared transform must be rejected.
  const sheared = [1, 0, 0, 0, 0.2, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  assert.throws(() => scene.addInstance(res, { modelMatrix: sheared }), Error);

  // Residency transitions update DAG readiness and clear history on eviction.
  scene.setPageResidency(res, 0, new Uint32Array([10, 11]));
  scene.setPageResidency(res, 1, new Uint32Array([12, 13]));
  const resIntern = (
    scene as unknown as {
      _resources: {
        groupsReady: Uint8Array;
        partCounters: Int32Array;
        streamingLeaf: Uint8Array;
      }[];
    }
  )._resources[res.resourceSlot]!;
  assert.equal(resIntern.groupsReady[0], 1);
  assert.equal(resIntern.groupsReady[1], 1);
  assert.equal(resIntern.partCounters[0], -1);
  assert.equal(resIntern.streamingLeaf[0], 0);

  // Flush dirty words, then flush again with no dirty changes -> writeBuffer must NOT fire on clean flush.
  let writeCount = 0;
  const origWrite = n.backend.device.queue.writeBuffer?.bind(n.backend.device.queue);
  n.backend.device.queue.writeBuffer = ((...args: Parameters<GPUQueue['writeBuffer']>) => {
    writeCount++;
    origWrite?.(...args);
  }) as GPUQueue['writeBuffer'];

  let enc = n.backend.device.createCommandEncoder();
  const tx1 = scene.flush(enc);
  assert.ok(writeCount > 0);
  tx1.settle(true);
  const writesAfterFlush = writeCount;

  enc = n.backend.device.createCommandEncoder();
  const txClean = scene.flush(enc);
  assert.equal(writeCount, writesAfterFlush);
  txClean.settle(true);

  // Evicting page 1 restores parent leaf + enqueues history clears.
  scene.setPageResidency(res, 1, undefined);
  assert.equal(resIntern.groupsReady[1], 0);
  assert.equal(resIntern.partCounters[0], 0);
  assert.equal(resIntern.streamingLeaf[0], 1);

  // Swap-remove visibility and instance removal.
  scene.setInstanceVisible(instA, false);
  assert.equal(scene.activeInstanceCount, 1);
  scene.setInstanceVisible(instA, true);
  assert.equal(scene.activeInstanceCount, 2);

  assert.throws(() => scene.unregisterResource(res), Error);

  // Trigger selectionState growth beyond initial 4096 request words and test settle(false) rollback + settle(true).
  const hugeInstances = [];
  for (let i = 0; i < 4200; i++) {
    hugeInstances.push(scene.addInstance(res, { modelMatrix: identity }));
  }
  const revBeforeGrowth = scene.bindingRevision;
  assert.ok(revBeforeGrowth > 0);
  assert.ok(scene.requestHighWaterWords > 4096);

  let copyCount = 0;
  enc = n.backend.device.createCommandEncoder();
  const origCopy = enc.copyBufferToBuffer?.bind(enc);
  enc.copyBufferToBuffer = ((...args: Parameters<GPUCommandEncoder['copyBufferToBuffer']>) => {
    copyCount++;
    origCopy?.(...args);
  }) as GPUCommandEncoder['copyBufferToBuffer'];
  const txGrowFail = scene.flush(enc);
  assert.ok(copyCount >= 2);
  txGrowFail.settle(false);

  // Pending migration must remain preserved for retry when settle(false) was called.
  copyCount = 0;
  enc = n.backend.device.createCommandEncoder();
  const origCopy2 = enc.copyBufferToBuffer?.bind(enc);
  enc.copyBufferToBuffer = ((...args: Parameters<GPUCommandEncoder['copyBufferToBuffer']>) => {
    copyCount++;
    origCopy2?.(...args);
  }) as GPUCommandEncoder['copyBufferToBuffer'];
  const txGrowOk = scene.flush(enc);
  assert.ok(copyCount >= 2);
  txGrowOk.settle(true);

  for (const h of hugeInstances) {
    scene.removeInstance(h);
  }
  scene.removeInstance(instA);
  scene.removeInstance(instB);
  assert.equal(scene.instanceCount, 0);
  assert.equal(scene.diagnostics.transformCount, 0);
  scene.unregisterResource(res);
  assert.equal(scene.resourceCount, 0);

  scene.destroy();
  assert.equal(n.stats().backingCount, 0);
});

test('NaniteSceneTable removes 64-page limit, merges staticScene, and marks non-monotonic nodes', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(n.close);

  const scene = NaniteSceneTable.create(n.backend, { maxBanks: 2 });

  // Build 70-page directory (> old 64-page cap) with 2 hierarchy levels: root node 0 -> internal child 1, non-monotonic error.
  const pageCount = 70;
  const hierarchy = new Uint32Array(2 * 60);
  const hf = new Float32Array(hierarchy.buffer);
  // Root node 0 child 0 -> internal node 1 (range=0xffffffff, maxParentError=1.0 -> 0x3c00, sphere r=100 cm).
  hf[3] = 100;
  hierarchy[16 + 3] = (0x3c00 << 16) | 0x3c00;
  hierarchy[32 + 3] = 1;
  hierarchy[48] = 0xffffffff;
  // Child node 1 child 0 -> leaf on page 69 (maxParentError=4.0 -> 0x4400 > parent's 1.0 -> STOP_DESCENT).
  hf[60 + 3] = 50;
  hierarchy[60 + 16 + 3] = (0x3c00 << 16) | 0x4400;
  hierarchy[60 + 48] = 1;
  hierarchy[60 + 48 + 1] = 1 << 16;

  const clusterLod = new Uint32Array(pageCount * 5);
  const pages = Array.from({ length: pageCount }, (_, p) => ({
    byteLength: 512,
    dependencies: p === 0 ? [] : [0],
    vertexBase: p * 16,
    indexBase: p * 24,
    vertexCount: 16,
    triangleCount: 8,
    clusters: [{ vertices: 16, triangles: 8, flags: p === 0 ? 2 : 0, vertexBase: 0, indexBase: 0 }],
  }));
  const largeDir: NativeLodDirectory = {
    format: 'native-lod-directory-v2',
    engineCommit: 'test',
    resource: 'large-70-pages',
    hierarchy,
    roots: [0],
    rootReferences: [],
    pageRanges: [0, 1],
    pages,
    groups: [
      {
        pages: [0, 69],
        parts: [{ page: 69, firstCluster: 0, numClusters: 1, leafCounter: 0, locations: [4] }],
        parents: [],
      },
    ],
    vertexCount: pageCount * 16,
    indexCount: pageCount * 24,
    clusterLod,
  };

  const res = scene.registerResource(largeDir);
  assert.equal(res.pageCount, 70);
  assert.equal(scene.maxHierarchyDepth, 2);

  // Verify STOP_DESCENT flag set on root node 0 child 0 (word 12 of child entry).
  const staticWords = (
    scene as unknown as {
      _staticBuf: { hierarchy: { words: Uint32Array } };
    }
  )._staticBuf.hierarchy.words;
  assert.notEqual((staticWords[12]! & NANITE_CHILD_FLAG_STOP_DESCENT) >>> 0, 0);
  assert.equal(scene.hasStopDescent, true);
  assert.equal(scene.activeRootCount, 0);
  const rootInst = scene.addInstance(res, {
    modelMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  });
  assert.equal(scene.activeRootCount, 1);
  scene.setInstanceVisible(rootInst, false);
  assert.equal(scene.activeRootCount, 0);
  scene.setInstanceVisible(rootInst, true);
  assert.equal(scene.activeRootCount, 1);
  scene.removeInstance(rootInst);
  assert.equal(scene.activeRootCount, 0);
  scene.unregisterResource(res);
  assert.equal(scene.hasStopDescent, false);

  // Shared internal node (two parents pointing to child node 1) must throw explicit DAG error.
  const dagHierarchy = new Uint32Array(hierarchy);
  dagHierarchy[4] = 0;
  dagHierarchy[7] = 100;
  dagHierarchy[32 + 4 + 3] = 1;
  dagHierarchy[48 + 3] = 0xffffffff;
  assert.throws(
    () =>
      scene.registerResource({
        ...largeDir,
        hierarchy: dagHierarchy,
      }),
    /DAG/
  );

  scene.destroy();
  assert.equal(n.stats().backingCount, 0);
});

test('NaniteCullPipeline handles empty active scene, 2x capacity growth, validation, and zero-leak destroy', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(n.close);

  const pool = await NanitePagePool.create(n.backend, { maxBytes: 1024 * 1024, initialBanks: 1 });
  const scene = NaniteSceneTable.create(n.backend, { maxBanks: pool.geometry.maxBanks });
  if (typeof n.backend.device.queue.writeBuffer !== 'function') {
    (n.backend.device.queue as { writeBuffer: GPUQueue['writeBuffer'] }).writeBuffer = () => {};
  }
  const cull = await NaniteCullPipeline.create(n.backend, {
    maxBanks: pool.geometry.maxBanks,
    initialVisibleCapacity: 16,
  });
  assert.equal(cull.maxVisibleClusters, 16);

  const enc = n.backend.device.createCommandEncoder();
  const cleared: [number, number][] = [];
  const origClear = enc.clearBuffer.bind(enc);
  enc.clearBuffer = ((buf: GPUBuffer, off = 0, size?: number) => {
    cleared.push([off, size ?? buf.size]);
    return origClear(buf, off, size);
  }) as GPUCommandEncoder['clearBuffer'];

  const dummyPyramidView = { label: 'dummy hzb view' } as unknown as GPUTextureView;
  const cullInput = {
    cameraPositionWC: { x: 0, y: 0, z: 100 },
    forwardWC: { x: 0, y: 0, z: -1 },
    planes: Array.from({ length: 6 }, () => ({ x: 0, y: 0, z: 1, w: 1000 })),
    near: 0.1,
    projectionY: 1,
    physicalHeight: 1080,
    maximumPixelsPerEdge: 1,
    hysteresis: 0,
  };
  const hzbParams = {
    relativeViewProjection: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    cameraWC: { x: 0, y: 0, z: 100 },
    depthWidth: 1920,
    depthHeight: 1080,
    historyValid: false,
  };

  cull.encodeMainCullAndBin(enc, pool, scene, dummyPyramidView, cullInput, hzbParams, false, true);
  assert.equal(cleared.length, 3);
  assert.deepEqual(cleared[0], [0, (scene.requestBaseWord + scene.diagnostics.requestHighWaterWords) * 4]);
  assert.deepEqual(cleared[1], [0, NANITE_HZB_STATE_HEADER_WORDS * 4]);
  assert.equal(cleared[2]![0], 0);
  assert.ok(cleared[2]![1] > 0);

  assert.equal(cull.ensureVisibleCapacity(16), false);
  assert.equal(cull.ensureVisibleCapacity(30), true);
  assert.equal(cull.maxVisibleClusters, 32);

  assert.throws(
    () =>
      cull.encodeMainCullAndBin(
        enc,
        pool,
        scene,
        dummyPyramidView,
        {
          ...cullInput,
          planes: Array.from({ length: 5 }, () => ({ x: 0, y: 0, z: 1, w: 1000 })),
        },
        hzbParams,
        false,
        true
      ),
    RangeError
  );

  cull.destroy();
  scene.destroy();
  pool.destroy();
  assert.equal(n.stats().backingCount, 0);
});

test('NaniteFeedback enforces <=60Hz throttle, cancelEncoded recovery, and zero-leak destroy', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(n.close);

  const origCreateBuffer = n.backend.device.createBuffer.bind(n.backend.device);
  n.backend.device.createBuffer = ((desc: GPUBufferDescriptor) => {
    const buf = origCreateBuffer(desc);
    const backing = new ArrayBuffer(desc.size);
    Object.assign(buf, {
      mapAsync: () => Promise.resolve(),
      getMappedRange: (offset = 0, size = desc.size - offset) => backing.slice(offset, offset + size),
      unmap: () => {},
    });
    return buf;
  }) as GPUDevice['createBuffer'];

  const scene = NaniteSceneTable.create(n.backend, { maxBanks: 2 });
  const feedback = NaniteFeedback.create(n.backend, { minIntervalMs: 16, initialRequestWords: 32 });

  const enc = n.backend.device.createCommandEncoder();
  assert.equal(feedback.encodeCopy(enc, scene, 100), true);
  // Encoded but not submitted -> must not double encode, and cancelEncoded restores dirty state.
  assert.equal(feedback.encodeCopy(enc, scene, 120), false);
  feedback.cancelEncoded();
  assert.equal(feedback.encodeCopy(enc, scene, 100), true);

  feedback.onSubmitted(scene, 1, 100, { onPageDemand: () => {} });
  await feedback.whenIdle();
  assert.equal(feedback.snapshots, 1);

  // Within 16ms interval even when marked dirty, copy must be throttled.
  feedback.markDirty();
  assert.equal(feedback.encodeCopy(enc, scene, 110), false);
  assert.equal(feedback.encodeCopy(enc, scene, 116), true);
  feedback.cancelEncoded();

  feedback.destroy();
  scene.destroy();
  assert.equal(n.stats().backingCount, 0);
});

test('NaniteCullPipeline restores full traversal steps on spatialTransformRevision changes under a stationary camera (H11) and exposes getResourceLocalMaxRadius (H1)', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(n.close);

  const pool = await NanitePagePool.create(n.backend, { maxBytes: 1024 * 1024, initialBanks: 1 });
  const scene = NaniteSceneTable.create(n.backend, { maxBanks: pool.geometry.maxBanks });
  if (typeof n.backend.device.queue.writeBuffer !== 'function') {
    (n.backend.device.queue as { writeBuffer: GPUQueue['writeBuffer'] }).writeBuffer = () => {};
  }
  const hierarchy = new Uint32Array(60);
  const hf = new Float32Array(hierarchy.buffer);
  // Box center = (3000 cm, 4000 cm, 0) = (30m, 40m, 0), extent = (1000 cm, 0, 0) = (10m, 0, 0) -> maxX=40, maxY=40 => R=hypot(40,40)=56.57m
  hf[16] = 3000;
  hf[17] = 4000;
  hf[18] = 0;
  hf[32] = 1000;
  hf[33] = 0;
  hf[34] = 0;
  hierarchy[48] = 1;
  hierarchy[49] = 1 << 16;
  const res = scene.registerResource({
    format: 'native-lod-directory-v2',
    engineCommit: 'test',
    resource: 'bounds-check',
    hierarchy,
    roots: [0],
    rootReferences: [],
    pageRanges: [0, 1],
    pages: [
      {
        byteLength: 256,
        dependencies: [],
        vertexBase: 0,
        indexBase: 0,
        vertexCount: 4,
        triangleCount: 2,
        clusters: [{ vertices: 4, triangles: 2, flags: 2, vertexBase: 0, indexBase: 0 }],
      },
    ],
    groups: [
      {
        pages: [0],
        parts: [{ page: 0, firstCluster: 0, numClusters: 1, leafCounter: 0, locations: [0] }],
        parents: [],
      },
    ],
    vertexCount: 4,
    indexCount: 6,
    clusterLod: new Uint32Array(5),
  });
  const localR = scene.getResourceLocalMaxRadius(res);
  assert.ok(
    Math.abs(localR - Math.hypot(40, 40, 0)) < 1e-3,
    `Expected local max radius ~56.57, got ${localR}`
  );

  const inst = scene.addInstance(res, { modelMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] });
  const cull = await NaniteCullPipeline.create(n.backend, {
    maxBanks: pool.geometry.maxBanks,
    initialVisibleCapacity: 16,
  });
  const dummyPyramidView = { label: 'dummy hzb' } as unknown as GPUTextureView;
  const cullInput = {
    cameraPositionWC: { x: 0, y: 0, z: 100 },
    forwardWC: { x: 0, y: 0, z: -1 },
    planes: Array.from({ length: 6 }, () => ({ x: 0, y: 0, z: 1, w: 1000 })),
    near: 0.1,
    projectionY: 1,
    physicalHeight: 1080,
    maximumPixelsPerEdge: 1,
    hysteresis: 0,
  };
  const hzbParams = {
    relativeViewProjection: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    cameraWC: { x: 0, y: 0, z: 100 },
    depthWidth: 1920,
    depthHeight: 1080,
    historyValid: true,
  };
  // Frame 0 establishes baseline spatialTransformRevision = 1; Frame 1 keeps it unchanged (static); Frame 2 bumps it to 2 (dynamicTraversal!).
  const enc = n.backend.device.createCommandEncoder();
  cull.encodeMainCullAndBin(
    enc,
    pool,
    scene,
    dummyPyramidView,
    cullInput,
    hzbParams,
    false,
    true,
    false,
    0,
    undefined,
    undefined,
    1
  );
  cull.encodeMainCullAndBin(
    enc,
    pool,
    scene,
    dummyPyramidView,
    cullInput,
    hzbParams,
    false,
    true,
    false,
    0,
    undefined,
    undefined,
    1
  );
  assert.equal((cull as unknown as { _pendingDynamicTraversal: boolean })._pendingDynamicTraversal, false);
  cull.encodeMainCullAndBin(
    enc,
    pool,
    scene,
    dummyPyramidView,
    cullInput,
    hzbParams,
    false,
    true,
    false,
    0,
    undefined,
    undefined,
    2
  );
  assert.equal((cull as unknown as { _pendingDynamicTraversal: boolean })._pendingDynamicTraversal, true);

  scene.removeInstance(inst);
  scene.unregisterResource(res);
  cull.destroy();
  scene.destroy();
  pool.destroy();
  assert.equal(n.stats().backingCount, 0);
});

test('NaniteCullPipeline adaptive step watermark shrinks cleanly and restores on truncation', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(n.close);

  let nextMainOut = 1;
  let nextPostOut = 0;
  let nextMainCand = 0;
  let nextOccInstCount = 0;
  let nextOccInstOverflow = 0;
  let nextCandOverflow = 0;
  let nextNodeOverflow = 0;
  let nextVisInstOverflow = 0;
  const headerWords = new Uint32Array(24);
  const origCreateBuffer = n.backend.device.createBuffer.bind(n.backend.device);
  n.backend.device.createBuffer = ((desc: GPUBufferDescriptor) => {
    const buf = origCreateBuffer(desc);
    if (desc.label === 'nanite depth readback') {
      const readData = new Uint32Array(24);
      Object.assign(buf, {
        mapAsync: () => {
          readData.set(headerWords);
          return Promise.resolve();
        },
        getMappedRange: (_offset?: number, size?: number) => readData.buffer.slice(0, size ?? 96),
        unmap: () => {},
      });
    }
    return buf;
  }) as GPUDevice['createBuffer'];
  if (typeof n.backend.device.queue.writeBuffer !== 'function') {
    (n.backend.device.queue as { writeBuffer: GPUQueue['writeBuffer'] }).writeBuffer = () => {};
  }

  const pool = await NanitePagePool.create(n.backend, { maxBytes: 1024 * 1024, initialBanks: 1 });
  const scene = NaniteSceneTable.create(n.backend, { maxBanks: pool.geometry.maxBanks });
  const cull = await NaniteCullPipeline.create(n.backend, {
    maxBanks: pool.geometry.maxBanks,
    initialVisibleCapacity: 16,
  });

  // Build a 6-level linear hierarchy (nodes 0 -> 1 -> 2 -> 3 -> 4 -> 5, leaf parts at node 5 children 0 & 1 = locs 20 & 21).
  const levelCount = 6;
  const hierarchy = new Uint32Array(levelCount * 60);
  const hf = new Float32Array(hierarchy.buffer);
  for (let lv = 0; lv < levelCount; lv++) {
    const base = lv * 60;
    hf[base + 3] = 100 / (1 << lv);
    hierarchy[base + 19] = (0x3c00 << 16) | 0x3c00;
    if (lv < levelCount - 1) {
      hierarchy[base + 32 + 3] = lv + 1;
      hierarchy[base + 48] = 0xffffffff;
    } else {
      for (let child = 0; child < 2; child++) {
        hf[base + child * 4 + 3] = 100 / (1 << lv);
        hierarchy[base + child * 4 + 19] = (0x3c00 << 16) | 0x3c00;
        hierarchy[base + 48 + child * 3] = 1;
        hierarchy[base + 48 + child * 3 + 1] = 1 << 16;
      }
    }
  }
  const baseDir = makeSyntheticV2Directory(1);
  const deepGroups = baseDir.groups.map((g, gi) => ({
    ...g,
    parts: g.parts.map((p) => ({ ...p, locations: [20 + gi] })),
  }));
  const res = scene.registerResource({ ...baseDir, groups: deepGroups, hierarchy });
  assert.equal(scene.maxHierarchyDepth, 6);
  scene.addInstance(res, { modelMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] });

  const enc = n.backend.device.createCommandEncoder();
  const origBeginComputePass = enc.beginComputePass.bind(enc);
  enc.beginComputePass = ((desc?: GPUComputePassDescriptor) => {
    const pass = origBeginComputePass(desc);
    return Object.assign(pass, { dispatchWorkgroupsIndirect: () => {} });
  }) as GPUCommandEncoder['beginComputePass'];
  const origCopy = enc.copyBufferToBuffer.bind(enc);
  enc.copyBufferToBuffer = ((
    src: GPUBuffer,
    srcOff: number,
    dst: GPUBuffer,
    dstOff: number,
    size?: number
  ) => {
    if (src === cull.workArenaBuffer && srcOff === 0 && size === 96) {
      headerWords.fill(0);
      headerWords[3] = nextMainCand;
      headerWords[11] = nextOccInstCount;
      headerWords[16] = nextOccInstOverflow;
      headerWords[17] = nextCandOverflow;
      headerWords[18] = nextNodeOverflow;
      headerWords[20] = nextMainOut;
      headerWords[21] = nextPostOut;
      headerWords[22] = nextVisInstOverflow;
    }
    return origCopy(src, srcOff, dst, dstOff, size);
  }) as GPUCommandEncoder['copyBufferToBuffer'];

  const dummyPyramidView = { label: 'dummy hzb view' } as unknown as GPUTextureView;
  const dummyHzb = {
    pyramidView: dummyPyramidView,
    plan: { mipLevelCount: 4 },
    encodeBuild: () => {},
    writeDispatchDims: () => {},
  } as unknown as NaniteHzbPyramid;
  const cullInput = {
    cameraPositionWC: { x: 0, y: 0, z: 100 },
    forwardWC: { x: 0, y: 0, z: -1 },
    planes: Array.from({ length: 6 }, () => ({ x: 0, y: 0, z: 1, w: 1000 })),
    near: 0.1,
    projectionY: 1,
    physicalHeight: 1080,
    maximumPixelsPerEdge: 1,
    hysteresis: 0,
  };
  const hzbParams = {
    relativeViewProjection: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    cameraWC: { x: 0, y: 0, z: 100 },
    depthWidth: 1920,
    depthHeight: 1080,
    historyValid: true,
  };

  for (let frame = 0; frame < 8; frame++) {
    cull.encodeMainCullAndBin(enc, pool, scene, dummyPyramidView, cullInput, hzbParams, false, true);
    cull.encodePostCullAndGlass(enc, pool, scene, dummyHzb, cullInput, hzbParams, false, false, true);
    cull.settleDepthReadback(true);
    await Promise.resolve();
  }
  assert.equal(cull.mainStepBudget, 2);
  assert.equal(cull.postStepBudget, 1);
  assert.equal(cull.traversalTruncationCount, 0);
  assert.equal(cull.consumeTraversalRetryNeeded(), false);

  // Moving the camera bypasses shrunk static budgets so zoom/pan never truncates.
  nextMainOut = 2;
  nextPostOut = 2;
  const movedInput = {
    ...cullInput,
    currentCameraWC: { x: 0, y: 0, z: 90 },
  };
  cull.encodeMainCullAndBin(enc, pool, scene, dummyPyramidView, movedInput, hzbParams, false, true);
  cull.encodePostCullAndGlass(enc, pool, scene, dummyHzb, movedInput, hzbParams, false, false, true);
  cull.settleDepthReadback(true);
  await Promise.resolve();
  assert.equal(cull.traversalTruncationCount, 0);
  assert.equal(cull.consumeTraversalRetryNeeded(), false);

  // Trigger truncation on stationary post pass (encodedPostSteps=1, postOut=1).
  nextMainOut = 1;
  nextPostOut = 1;
  cull.encodeMainCullAndBin(enc, pool, scene, dummyPyramidView, cullInput, hzbParams, false, true);
  cull.encodePostCullAndGlass(enc, pool, scene, dummyHzb, cullInput, hzbParams, false, false, true);
  cull.settleDepthReadback(true);
  await Promise.resolve();
  assert.equal(cull.postStepBudget, 6);
  assert.equal(cull.traversalTruncationCount, 1);
  assert.equal(cull.consumeTraversalRetryNeeded(), true);
  assert.equal(cull.consumeTraversalRetryNeeded(), false);

  // Trigger candidate + nodeQueue overflow across 2 in-flight slots from the same pre-growth capacity:
  // the first readback grows 2x and the stale second slot must NOT trigger a redundant second 2x growth.
  const prevCandCap = cull.candidateCapacity;
  const prevNodeCap = cull.nodeQueueCapacity;
  const prevBindingRev = cull.bindingRevision;
  nextMainCand = prevCandCap + 50_000;
  nextCandOverflow = 50_000;
  nextNodeOverflow = 128;
  nextMainOut = 1;
  nextPostOut = 0;
  cull.encodeMainCullAndBin(enc, pool, scene, dummyPyramidView, cullInput, hzbParams, false, true);
  cull.encodePostCullAndGlass(enc, pool, scene, dummyHzb, cullInput, hzbParams, false, false, true);
  cull.encodeMainCullAndBin(enc, pool, scene, dummyPyramidView, cullInput, hzbParams, false, true);
  cull.encodePostCullAndGlass(enc, pool, scene, dummyHzb, cullInput, hzbParams, false, false, true);
  cull.settleDepthReadback(true);
  await Promise.resolve();
  assert.equal(cull.candidateCapacity, prevCandCap * 2);
  assert.equal(cull.nodeQueueCapacity, prevNodeCap * 2);
  assert.ok(cull.bindingRevision > prevBindingRev);
  assert.equal(cull.consumeTraversalRetryNeeded(), true);
  assert.equal(cull.consumeTraversalRetryNeeded(), false);

  // Trigger occluded-instance overflow (w[16]) and non-aliased visible-instance overflow (w[22]):
  // both grow dynamically without falsely triggering a second nodeQueue growth.
  const nodeCapBeforeInstGrow = cull.nodeQueueCapacity;
  const prevOccInstCap = cull.occludedInstanceCapacity;
  const prevVisInstCap = cull.visibleInstanceCapacity;
  nextMainCand = 0;
  nextCandOverflow = 0;
  nextNodeOverflow = 0;
  nextOccInstCount = prevOccInstCap + 2048;
  nextOccInstOverflow = 2048;
  nextVisInstOverflow = 512;
  cull.encodeMainCullAndBin(enc, pool, scene, dummyPyramidView, cullInput, hzbParams, false, true);
  cull.encodePostCullAndGlass(enc, pool, scene, dummyHzb, cullInput, hzbParams, false, false, true);
  cull.settleDepthReadback(true);
  await Promise.resolve();
  assert.equal(cull.occludedInstanceCapacity, prevOccInstCap * 2);
  assert.equal(cull.visibleInstanceCapacity, prevVisInstCap * 2);
  assert.equal(cull.nodeQueueCapacity, nodeCapBeforeInstGrow);
  assert.equal(cull.consumeTraversalRetryNeeded(), true);

  cull.destroy();
  scene.destroy();
  pool.destroy();
  assert.equal(n.stats().backingCount, 0);
});

test('NaniteFeedback 3-slot ring pipelines while mapAsync pends and decodes 4096-slot priority hash', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(n.close);

  const readbackWords = new Map<GPUBuffer, Uint32Array>();
  const resolvers: (() => void)[] = [];
  const origCreateBuffer = n.backend.device.createBuffer.bind(n.backend.device);
  n.backend.device.createBuffer = ((desc: GPUBufferDescriptor) => {
    const buf = origCreateBuffer(desc);
    if ((desc.usage & GPUBufferUsage.MAP_READ) !== 0) {
      const words = new Uint32Array(Math.max(16, Math.ceil(desc.size / 4)));
      readbackWords.set(buf, words);
      Object.assign(buf, {
        mapAsync: () =>
          new Promise<void>((resolve) => {
            resolvers.push(resolve);
          }),
        getMappedRange: (offset = 0, size = desc.size - offset) => words.buffer.slice(offset, offset + size),
        unmap: () => {},
      });
    }
    return buf;
  }) as GPUDevice['createBuffer'];

  const scene = NaniteSceneTable.create(n.backend, { maxBanks: 2 });
  const hierarchy = new Uint32Array(60);
  const hf = new Float32Array(hierarchy.buffer);
  hf[3] = 20;
  hierarchy[19] = (0x3c00 << 16) | 0x3c00;
  hierarchy[48] = 1;
  hierarchy[49] = 1 << 16;
  const res = scene.registerResource({
    format: 'native-lod-directory-v2',
    engineCommit: 'test',
    resource: 'prio-hash-test',
    hierarchy,
    roots: [0],
    rootReferences: [],
    pageRanges: [0, 1],
    pages: Array.from({ length: 4 }, (_, p) => ({
      byteLength: 256,
      dependencies: p === 0 ? [] : [0],
      vertexBase: p * 8,
      indexBase: p * 12,
      vertexCount: 8,
      triangleCount: 4,
      clusters: [{ vertices: 8, triangles: 4, flags: p === 0 ? 2 : 0, vertexBase: 0, indexBase: 0 }],
    })),
    groups: [
      {
        pages: [0, 1, 2, 3],
        parts: [{ page: 0, firstCluster: 0, numClusters: 1, leafCounter: 0, locations: [0] }],
        parents: [],
      },
    ],
    vertexCount: 32,
    indexCount: 48,
    clusterLod: new Uint32Array(20),
  });
  const inst = scene.addInstance(res, { modelMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] });
  scene.flush(n.backend.device.createCommandEncoder());

  const feedback = NaniteFeedback.create(n.backend, { minIntervalMs: 16, initialRequestWords: 32 });
  const demands: { page: number; wanted: boolean; used: boolean; prio: number }[] = [];
  const cb = {
    onPageDemand: (_inst: unknown, page: number, wanted: boolean, used: boolean, prio?: number) => {
      demands.push({ page, wanted, used, prio: prio ?? 0 });
    },
  };

  // Encode & submit slot 0, 1, 2 without resolving any mapAsync yet.
  const enc = n.backend.device.createCommandEncoder();
  assert.equal(feedback.encodeCopy(enc, scene, 100), true);
  feedback.onSubmitted(scene, 1, 100, cb);
  feedback.markDirty();
  assert.equal(feedback.encodeCopy(enc, scene, 120), true);
  feedback.onSubmitted(scene, 2, 120, cb);
  feedback.markDirty();
  assert.equal(feedback.encodeCopy(enc, scene, 140), true);
  feedback.onSubmitted(scene, 3, 140, cb);

  // All 3 ring slots now pending -> 4th attempt must stall gracefully instead of overwriting.
  feedback.markDirty();
  assert.equal(feedback.encodeCopy(enc, scene, 160), false);

  // Populate slot 0 readback words with priorityOverflow + wanted request bits + 2 priority hash entries for (inst.instanceId, page=2) & page=3.
  const firstReadback = Array.from(readbackWords.values())[0]!;
  firstReadback[2] = 7; // priorityOverflow
  const key2 = (0x80000000 | ((inst.instanceId & 0x1ffff) << 14) | 2) >>> 0;
  const key3 = (0x80000000 | ((inst.instanceId & 0x1ffff) << 14) | 3) >>> 0;
  firstReadback[4] = key2;
  firstReadback[5] = 12345;
  firstReadback[6] = key3;
  firstReadback[7] = 67890;
  firstReadback[4 + 8192] = (1 << 4) | (1 << 6); // wanted bits for page 2 & page 3

  resolvers.shift()!();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(feedback.priorityOverflowCount, 7);

  while (resolvers.length > 0) {
    resolvers.shift()!();
    await Promise.resolve();
  }
  await feedback.whenIdle();

  assert.equal(feedback.snapshots, 3);
  const p2 = demands.find((d) => d.page === 2);
  const p3 = demands.find((d) => d.page === 3);
  assert.ok(p2 !== undefined && p2.prio === 12345 && p2.wanted === true);
  assert.ok(p3 !== undefined && p3.prio === 67890 && p3.wanted === true);

  feedback.destroy();
  scene.destroy();
  assert.equal(n.stats().backingCount, 0);
});

test('NaniteSceneTable Plan A geomHalf and Plan B nodeCentroidBounds pack conservatively and free cleanly', async (t) => {
  // Verify floatToHalfCeil is strictly conservative (>= input) across subnormals, normals, and bounds.
  const decodeF16 = (h: number) => {
    const e = (h >>> 10) & 31;
    const m = h & 1023;
    return e === 31 ? Infinity : e === 0 ? m * 2 ** -24 : (1 + m / 1024) * 2 ** (e - 15);
  };
  for (const v of [0, 1e-8, 5e-5, 0.00123, 0.3333333, 1.5, 13.95, 123.456, 4095.9, 65504]) {
    const h = floatToHalfCeil(v);
    assert.ok(decodeF16(h) >= v, `floatToHalfCeil(${v}) decoded to ${decodeF16(h)} < ${v}`);
  }

  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
  });
  t.after(n.close);
  const scene = NaniteSceneTable.create(n.backend, { maxBanks: 1 });
  const res = scene.registerResource(makeSyntheticV2Directory(2));

  // Plan A: write geomMaxFeatHalf into ResourceRecord free words 22..23
  scene.setResourceExplodeGeomHalf(res, 1.25, 2.5, 3.75);
  // Plan B: write per-node-child quantized centroid boxes into staticScene.hierarchy & rBase+15
  const quant = new Float32Array([-5, -6, -7, 0.01, 0.02, 0.03]);
  const packed = new Uint32Array(res.nodeCount * 4 * 3);
  packed[0] = 10 | (20 << 16);
  packed[1] = 30 | (40 << 16);
  packed[2] = 50 | (60 << 16);
  scene.setResourceNodeCentroidBounds(res, quant, packed);
  // Idempotent in-place update must not leak hierarchy spans
  packed[0] = 11 | (21 << 16);
  scene.setResourceNodeCentroidBounds(res, quant, packed);
  scene.flush(n.backend.device.createCommandEncoder()).settle(true);

  scene.unregisterResource(res);
  scene.destroy();
  assert.equal(n.stats().backingCount, 0);
});

test('NaniteSceneTable dynamic node bounds allocates, grows transactionally, activates r15 tag, and frees cleanly', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(n.close);

  const scene = NaniteSceneTable.create(n.backend, { maxBanks: 1 });
  const initialBuf = scene.dynNodeBoundsBuffer;
  const initialRev = scene.dynNodeBoundsRevision;
  const initialBindRev = scene.bindingRevision;

  // Register 20 resources so total child slots exceed the initial 64-slot dynNodeBounds capacity.
  const resources = Array.from({ length: 20 }, () => scene.registerResource(makeSyntheticV2Directory(2)));
  const slots = resources.map((r) => scene.allocateResourceDynNodeBounds(r));
  assert.equal(slots[0], 0);
  // Idempotent reallocation returns the exact same slot offset.
  assert.equal(scene.allocateResourceDynNodeBounds(resources[0]!), slots[0]);
  assert.ok(scene.dynNodeBoundsRevision > initialRev, 'growth must bump dynNodeBoundsRevision');
  assert.ok(scene.bindingRevision > initialBindRev, 'growth must bump bindingRevision');
  assert.notEqual(scene.dynNodeBoundsBuffer, initialBuf, 'growth must replace GPU buffer');

  // Activate & deactivate bit 31 tag in ResourceRecord[15].
  scene.activateResourceDynNodeBounds(resources[0]!);
  const resW = (scene as unknown as { _staticBuf: { resources: { words: Uint32Array } } })._staticBuf
    .resources.words;
  assert.equal(resW[resources[0]!.resourceSlot * 24 + 15], (0x80000000 | slots[0]!) >>> 0);
  scene.deactivateResourceDynNodeBounds(resources[0]!);
  assert.equal(resW[resources[0]!.resourceSlot * 24 + 15], 0);

  // Flush rollback must keep old dynNodeBounds backing alive until settle(true).
  const backingsBeforeFail = n.stats().backingCount;
  const encFail = n.backend.device.createCommandEncoder();
  scene.flush(encFail).settle(false);
  assert.equal(n.stats().backingCount, backingsBeforeFail);

  const encOk = n.backend.device.createCommandEncoder();
  scene.flush(encOk).settle(true);
  assert.ok(
    n.stats().backingCount < backingsBeforeFail,
    'settle(true) must release superseded dynNodeBounds backings'
  );

  for (const r of resources) {
    scene.unregisterResource(r);
  }
  scene.destroy();
  assert.equal(n.stats().backingCount, 0);
});

test('NaniteCullPipeline allocates 3-phase binnedRefs capacity and enforces 21-bit VisBuffer per-phase ceiling', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(n.close);

  const pool = await NanitePagePool.create(n.backend, { maxBytes: 1024 * 1024, initialBanks: 1 });
  if (typeof n.backend.device.queue.writeBuffer !== 'function') {
    (n.backend.device.queue as { writeBuffer: GPUQueue['writeBuffer'] }).writeBuffer = () => {};
  }

  await assert.rejects(
    () =>
      NaniteCullPipeline.create(n.backend, {
        maxBanks: pool.geometry.maxBanks,
        initialVisibleCapacity: NANITE_MAX_VISIBLE_CAPACITY_PER_PHASE + 1,
      }),
    RangeError
  );

  const cull = await NaniteCullPipeline.create(n.backend, {
    maxBanks: pool.geometry.maxBanks,
    initialVisibleCapacity: 16,
  });
  assert.equal(cull.binnedRefsBuffer.size, 16 * NANITE_PHASE_COUNT * 8);

  assert.equal(cull.ensureVisibleCapacity(30), true);
  assert.equal(cull.maxVisibleClusters, 32);
  assert.equal(cull.binnedRefsBuffer.size, 32 * NANITE_PHASE_COUNT * 8);

  assert.throws(() => cull.ensureVisibleCapacity(NANITE_MAX_VISIBLE_CAPACITY_PER_PHASE + 1), RangeError);

  cull.destroy();
  pool.destroy();
  assert.equal(n.stats().backingCount, 0);
});

test('NaniteSceneTable tolerates float32 rotation rounding while still rejecting genuinely sheared transforms', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(n.close);

  const scene = NaniteSceneTable.create(n.backend, { maxBanks: 1 });
  const res = scene.registerResource(makeSyntheticV2Directory(1));

  // Simulate float32-serialized 37-degree rotation matrix (orthogonality dot ~5e-7, as found in glTF/MZTT tiles).
  const c = Math.fround(Math.cos(0.64577));
  const s = Math.fround(Math.sin(0.64577));
  const float32Rot = [c, s, 0, 0, -s + 5e-7, c, 0, 0, 0, 0, 1, 0, 10, 20, 30, 1];
  const okInst = scene.addInstance(res, { modelMatrix: float32Rot });
  assert.ok(okInst.instanceId >= 0);
  assert.equal(scene.instanceCount, 1);

  // Genuine shear (>1e-4) must still be rejected.
  const sheared = [1, 0.05, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  assert.throws(() => scene.addInstance(res, { modelMatrix: sheared }), /sheared model transforms/);

  scene.removeInstance(okInst);
  scene.unregisterResource(res);
  scene.destroy();
  assert.equal(n.stats().backingCount, 0);
});

test('GrowableWordBuffer and NaniteSceneTable defer superseded buffer releases until flush settle(true) (P2-2)', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(n.close);
  if (typeof n.backend.device.queue.writeBuffer !== 'function') {
    (n.backend.device.queue as { writeBuffer: GPUQueue['writeBuffer'] }).writeBuffer = () => {};
  }

  // 1. Direct GrowableWordBuffer multi-step growth collapses intermediate unsubmitted backings while keeping committed one.
  let growCalls = 0;
  const wordBuf = new GrowableWordBuffer(
    n.backend.buffers!,
    'test growable word buf',
    16,
    GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    () => {
      growCalls++;
    }
  );
  assert.equal(n.stats().backingCount, 1);
  wordBuf.ensureWords(32, 16);
  assert.equal(growCalls, 1);
  assert.equal(n.stats().backingCount, 2, 'committed backing must stay alive until taken');
  wordBuf.ensureWords(64, 32);
  assert.equal(growCalls, 2);
  assert.equal(n.stats().backingCount, 2, 'intermediate unsubmitted backing must be freed immediately');
  const pending = wordBuf.takePendingRelease();
  assert.ok(pending !== undefined);
  wordBuf.restorePendingRelease(pending);
  wordBuf.destroy();
  assert.equal(n.stats().backingCount, 0);

  // 2. NaniteSceneTable flush transaction keeps superseded GrowableWordBuffer backings alive across settle(false).
  const scene = NaniteSceneTable.create(n.backend, { maxBanks: 1 });
  const res = scene.registerResource(makeSyntheticV2Directory(1));
  const baselineBackings = n.stats().backingCount;

  // Exceed INITIAL_INSTANCE_SLOTS (256) and INITIAL_TRANSFORM_SLOTS (64) to trigger GrowableWordBuffer growths.
  const handles = [];
  for (let i = 0; i < 270; i++) {
    handles.push(
      scene.addInstance(res, {
        modelMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, i, 0, 0, 1],
      })
    );
  }
  const backingsAfterGrow = n.stats().backingCount;
  assert.ok(
    backingsAfterGrow > baselineBackings,
    'superseded GrowableWordBuffer backings must not be destroyed before flush settles'
  );

  const encAbort = n.backend.device.createCommandEncoder();
  scene.flush(encAbort).settle(false);
  assert.equal(
    n.stats().backingCount,
    backingsAfterGrow,
    'settle(false) must retain superseded GrowableWordBuffer backings'
  );

  const encCommit = n.backend.device.createCommandEncoder();
  scene.flush(encCommit).settle(true);
  assert.equal(
    n.stats().backingCount,
    baselineBackings,
    'settle(true) must release all superseded GrowableWordBuffer backings'
  );

  // 3. Unsettled flush transaction followed by destroy() must still release in-flight backings cleanly.
  for (let i = 270; i < 530; i++) {
    handles.push(
      scene.addInstance(res, {
        modelMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, i, 0, 0, 1],
      })
    );
  }
  const encUnsettled = n.backend.device.createCommandEncoder();
  const unsettledTx = scene.flush(encUnsettled);
  scene.destroy();
  assert.equal(n.stats().backingCount, 0, 'destroy() must release unsettled in-flight backings');
  unsettledTx.settle(false);
  assert.equal(n.stats().backingCount, 0);
});
