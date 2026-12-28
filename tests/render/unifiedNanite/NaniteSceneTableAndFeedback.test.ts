import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MZDR_NODE_FLAG_INTERNAL,
  MZDR_NODE_FLAG_LEAF,
  type MznMeshDirectoryView,
} from '../../../src/shared/nanite/MznFormat.js';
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

function makeSyntheticMznDirectory(clusterCountPerPage = 2): MznMeshDirectoryView {
  // Node 0: child 0 -> group 0 part 0 (page 0 root clusters), child 1 -> group 1 part 0 (page 1 detail clusters).
  const nodeWords = new Uint32Array(4 * 16);
  const nodeFloats = new Float32Array(nodeWords.buffer);
  for (let child = 0; child < 2; child++) {
    const out = child * 16;
    nodeFloats[out + 3] = 1.0;
    nodeFloats[out + 7] = 0.01;
    nodeFloats[out + 11] = 0.01;
    nodeWords[out + 12] = MZDR_NODE_FLAG_LEAF;
    nodeWords[out + 13] = child;
  }

  const totalClusters = clusterCountPerPage * 2;
  const clusterLodWords = new Uint32Array(totalClusters * 6);
  const clusterLodFloats = new Float32Array(clusterLodWords.buffer);
  for (let c = 0; c < totalClusters; c++) {
    clusterLodFloats[c * 6] = c * 0.01;
    clusterLodFloats[c * 6 + 3] = 0.5;
    clusterLodFloats[c * 6 + 4] = 0.01;
  }

  return {
    meshIndex: 0,
    nodeCount: 1,
    rootCount: 1,
    clusterCount: totalClusters,
    localPageCount: 2,
    groupCount: 2,
    partCount: 2,
    parentCount: 1,
    groupPageLinkCount: 2,
    locationCount: 2,
    parentClusterCount: 1,
    levelCount: 1,
    nodeWords,
    nodeFloats,
    roots: Uint32Array.of(0),
    clusterLodWords,
    clusterLodFloats,
    pageClusterOffsets: Uint32Array.of(0, clusterCountPerPage, totalClusters),
    groups: Uint32Array.of(0, 1, 0, 1, 0, 0, 1, 1, 1, 1, 0, 1),
    groupPageList: Uint32Array.of(0, 1),
    parts: Uint32Array.of(
      0,
      0,
      clusterCountPerPage,
      0,
      0,
      1,
      1,
      0,
      clusterCountPerPage,
      0,
      1,
      1
    ),
    partLocations: Uint32Array.of(0, 1),
    parents: Uint32Array.of(0, 0, 0, 1),
    parentClusters: Uint32Array.of(0),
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
  assert.equal(n.stats().backingCount, 8);
  assert.ok(scene.requestBaseWord < scene.historyBank0BaseWord);
  assert.ok(scene.historyBank0BaseWord < scene.historyBank1BaseWord);

  const dir = makeSyntheticMznDirectory(2);
  const res = scene.registerMznResource(dir);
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

  // 4,200 instances sharing ONE resource reuse the same per-resource requestSpan (O(resources), not O(instances)),
  // while history slots remain per-instance and grow selectionState cleanly across settle(false) / settle(true).
  const hugeInstances = [];
  for (let i = 0; i < 4200; i++) {
    hugeInstances.push(scene.addInstance(res, { modelMatrix: identity }));
  }
  assert.equal(scene.requestHighWaterWords, 1, 'Shared resource requestSpan must stay O(resources)');
  const extraResources = [];
  for (let i = 0; i < 4100; i++) {
    extraResources.push(scene.registerMznResource(dir));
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
  for (const r of extraResources) {
    scene.unregisterResource(r);
  }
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
  const nodeWords = new Uint32Array(2 * 4 * 16);
  const nodeFloats = new Float32Array(nodeWords.buffer);
  // Root node 0 child 0 -> internal node 1 (maxParentError=1.0, sphere r=1.0m).
  nodeFloats[3] = 1.0;
  nodeFloats[7] = 1.0;
  nodeFloats[11] = 1.0;
  nodeWords[12] = MZDR_NODE_FLAG_INTERNAL;
  nodeWords[13] = 1;
  // Child node 1 child 0 (loc 4) -> leaf on page 69 (maxParentError=4.0 > parent's 1.0 -> STOP_DESCENT).
  const loc4 = 4 * 16;
  nodeFloats[loc4 + 3] = 0.5;
  nodeFloats[loc4 + 7] = 1.0;
  nodeFloats[loc4 + 11] = 4.0;
  nodeWords[loc4 + 12] = MZDR_NODE_FLAG_LEAF;
  nodeWords[loc4 + 13] = 0;

  const clusterLodWords = new Uint32Array(pageCount * 6);
  const pageClusterOffsets = Uint32Array.from({ length: pageCount + 1 }, (_, p) => p);
  const largeDir: MznMeshDirectoryView = {
    meshIndex: 0,
    nodeCount: 2,
    rootCount: 1,
    clusterCount: pageCount,
    localPageCount: pageCount,
    groupCount: 1,
    partCount: 1,
    parentCount: 0,
    groupPageLinkCount: 2,
    locationCount: 1,
    parentClusterCount: 0,
    levelCount: 2,
    nodeWords,
    nodeFloats,
    roots: Uint32Array.of(0),
    clusterLodWords,
    clusterLodFloats: new Float32Array(clusterLodWords.buffer),
    pageClusterOffsets,
    groups: Uint32Array.of(0, 2, 0, 1, 0, 0),
    groupPageList: Uint32Array.of(0, 69),
    parts: Uint32Array.of(69, 0, 1, 0, 0, 1),
    partLocations: Uint32Array.of(4),
    parents: new Uint32Array(0),
    parentClusters: new Uint32Array(0),
  };

  const res = scene.registerMznResource(largeDir);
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
  const dagNodeWords = new Uint32Array(nodeWords);
  const dagNodeFloats = new Float32Array(dagNodeWords.buffer);
  dagNodeFloats[16 + 3] = 1.0;
  dagNodeWords[16 + 12] = MZDR_NODE_FLAG_INTERNAL;
  dagNodeWords[16 + 13] = 1;
  assert.throws(
    () =>
      scene.registerMznResource({
        ...largeDir,
        nodeWords: dagNodeWords,
        nodeFloats: dagNodeFloats,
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
  const nodeWords = new Uint32Array(4 * 16);
  const nodeFloats = new Float32Array(nodeWords.buffer);
  // Box center = (30m, 40m, 0), extent = (10m, 0, 0) -> maxX=40, maxY=40 => R=hypot(40,40)=56.57m
  nodeFloats[4] = 30;
  nodeFloats[5] = 40;
  nodeFloats[6] = 0;
  nodeFloats[8] = 10;
  nodeFloats[9] = 0;
  nodeFloats[10] = 0;
  nodeWords[12] = MZDR_NODE_FLAG_LEAF;
  const clusterLodWords = new Uint32Array(6);
  const res = scene.registerMznResource({
    meshIndex: 0,
    nodeCount: 1,
    rootCount: 1,
    clusterCount: 1,
    localPageCount: 1,
    groupCount: 1,
    partCount: 1,
    parentCount: 0,
    groupPageLinkCount: 1,
    locationCount: 1,
    parentClusterCount: 0,
    levelCount: 1,
    nodeWords,
    nodeFloats,
    roots: Uint32Array.of(0),
    clusterLodWords,
    clusterLodFloats: new Float32Array(clusterLodWords.buffer),
    pageClusterOffsets: Uint32Array.of(0, 1),
    groups: Uint32Array.of(0, 1, 0, 1, 0, 0),
    groupPageList: Uint32Array.of(0),
    parts: Uint32Array.of(0, 0, 1, 0, 0, 1),
    partLocations: Uint32Array.of(0),
    parents: new Uint32Array(0),
    parentClusters: new Uint32Array(0),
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
  const nodeWords = new Uint32Array(levelCount * 4 * 16);
  const nodeFloats = new Float32Array(nodeWords.buffer);
  for (let lv = 0; lv < levelCount; lv++) {
    if (lv < levelCount - 1) {
      const out = lv * 4 * 16;
      nodeFloats[out + 3] = 1.0 / (1 << lv);
      nodeFloats[out + 7] = 0.01;
      nodeFloats[out + 11] = 0.01;
      nodeWords[out + 12] = MZDR_NODE_FLAG_INTERNAL;
      nodeWords[out + 13] = lv + 1;
    } else {
      for (let child = 0; child < 2; child++) {
        const out = (lv * 4 + child) * 16;
        nodeFloats[out + 3] = 1.0 / (1 << lv);
        nodeFloats[out + 7] = 0.01;
        nodeFloats[out + 11] = 0.01;
        nodeWords[out + 12] = MZDR_NODE_FLAG_LEAF;
        nodeWords[out + 13] = child;
      }
    }
  }
  const baseDir = makeSyntheticMznDirectory(1);
  const res = scene.registerMznResource({
    ...baseDir,
    nodeCount: levelCount,
    levelCount,
    nodeWords,
    nodeFloats,
    partLocations: Uint32Array.of(20, 21),
  });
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
    cull.encodePostCull(enc, pool, scene, dummyPyramidView, 4, cullInput, hzbParams, false, true);
    cull.encodeGlassCull(enc, pool, scene, dummyPyramidView, false, true);
    cull.settleDepthReadback(true);
    await Promise.resolve();
  }
  // P0-9: Full hierarchy depth is preserved (minDepth0=3 -> maxMainSteps=4, maxPostSteps=6; never shrinks to 2/1).
  assert.equal(cull.mainStepBudget, 4);
  assert.equal(cull.postStepBudget, 6);
  assert.equal(cull.traversalTruncationCount, 0);
  assert.equal(cull.consumeTraversalRetryNeeded(), false);

  // Moving the camera runs full depth cleanly without truncation.
  nextMainOut = 2;
  nextPostOut = 2;
  const movedInput = {
    ...cullInput,
    currentCameraWC: { x: 0, y: 0, z: 90 },
  };
  cull.encodeMainCullAndBin(enc, pool, scene, dummyPyramidView, movedInput, hzbParams, false, true);
  cull.encodePostCull(enc, pool, scene, dummyPyramidView, 4, movedInput, hzbParams, false, true);
  cull.encodeGlassCull(enc, pool, scene, dummyPyramidView, false, true);
  cull.settleDepthReadback(true);
  await Promise.resolve();
  assert.equal(cull.traversalTruncationCount, 0);
  assert.equal(cull.consumeTraversalRetryNeeded(), false);

  // Trigger truncation when postOut hits encodedPostSteps (6).
  nextMainOut = 1;
  nextPostOut = 6;
  cull.encodeMainCullAndBin(enc, pool, scene, dummyPyramidView, cullInput, hzbParams, false, true);
  cull.encodePostCull(enc, pool, scene, dummyPyramidView, 4, cullInput, hzbParams, false, true);
  cull.encodeGlassCull(enc, pool, scene, dummyPyramidView, false, true);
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
  cull.encodePostCull(enc, pool, scene, dummyPyramidView, 4, cullInput, hzbParams, false, true);
  cull.encodeMainCullAndBin(enc, pool, scene, dummyPyramidView, cullInput, hzbParams, false, true);
  cull.encodePostCull(enc, pool, scene, dummyPyramidView, 4, cullInput, hzbParams, false, true);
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
  cull.encodePostCull(enc, pool, scene, dummyPyramidView, 4, cullInput, hzbParams, false, true);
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
  const nodeWords = new Uint32Array(4 * 16);
  const nodeFloats = new Float32Array(nodeWords.buffer);
  nodeFloats[3] = 0.2;
  nodeFloats[7] = 0.01;
  nodeFloats[11] = 0.01;
  nodeWords[12] = MZDR_NODE_FLAG_LEAF;
  const clusterLodWords = new Uint32Array(4 * 6);
  const res = scene.registerMznResource({
    meshIndex: 0,
    nodeCount: 1,
    rootCount: 1,
    clusterCount: 4,
    localPageCount: 4,
    groupCount: 1,
    partCount: 1,
    parentCount: 0,
    groupPageLinkCount: 4,
    locationCount: 1,
    parentClusterCount: 0,
    levelCount: 1,
    nodeWords,
    nodeFloats,
    roots: Uint32Array.of(0),
    clusterLodWords,
    clusterLodFloats: new Float32Array(clusterLodWords.buffer),
    pageClusterOffsets: Uint32Array.of(0, 1, 2, 3, 4),
    groups: Uint32Array.of(0, 4, 0, 1, 0, 0),
    groupPageList: Uint32Array.of(0, 1, 2, 3),
    parts: Uint32Array.of(0, 0, 1, 0, 0, 1),
    partLocations: Uint32Array.of(0),
    parents: new Uint32Array(0),
    parentClusters: new Uint32Array(0),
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
  const res = scene.registerMznResource(makeSyntheticMznDirectory(2));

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
  const resources = Array.from({ length: 20 }, () => scene.registerMznResource(makeSyntheticMznDirectory(2)));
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
  const res = scene.registerMznResource(makeSyntheticMznDirectory(1));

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
  const res = scene.registerMznResource(makeSyntheticMznDirectory(1));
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
