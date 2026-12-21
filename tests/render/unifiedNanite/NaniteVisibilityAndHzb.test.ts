import assert from 'node:assert/strict';
import test from 'node:test';
import { BoundingSphere, Cartesian3, Matrix4 } from '@cesium/core';
import type { SceneDepthSnapshot } from '../../../src/render/pipeline/contracts/SceneDepth.js';
import type { NativeGeometryData } from '../../../src/shared/nanite/NativeGeometry.js';
import {
  NaniteSceneTable,
  buildBootstrapRootDirectory,
  computeQuantizedClusterBoxes,
} from '../../../src/render/features/virtualGeometry/unified/NaniteSceneTable.js';
import { NaniteVisibilityState } from '../../../src/render/features/virtualGeometry/unified/NaniteVisibilityState.js';
import { NanitePagePool } from '../../../src/render/features/virtualGeometry/unified/NanitePagePool.js';
import { NaniteCullPipeline } from '../../../src/render/features/virtualGeometry/unified/NaniteCullPipeline.js';
import { NaniteFeatureStylePool } from '../../../src/render/features/virtualGeometry/unified/NaniteFeatureStylePool.js';
import { NaniteVisibilityPass } from '../../../src/render/features/virtualGeometry/unified/NaniteVisibilityPass.js';
import hzbSampleCode from '../../../src/render/features/virtualGeometry/unified/shaders/naniteHzbSample.wgsl';
import {
  computeHzbPyramidPlan,
  computeNodeCullGroupCount,
  computeNodeCullSplit,
} from '../../../src/render/features/virtualGeometry/unified/NaniteLimits.js';
import {
  TileGpuResidency,
  type ResidentTile,
} from '../../../src/render/features/virtualGeometry/mztt/TileGpuResidency.js';
import { Camera } from '../../../src/render/scene/Camera.js';
import { createNativeGeometryBackingFixture } from '../nativeGeometryBackingFixture.js';

async function createTableFixtureBackend(t: test.TestContext) {
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(fixture.close);
  const queueWrites: { buffer: GPUBuffer; offset: number; data: Uint32Array }[] = [];
  const baseQueue = (fixture.backend.device as unknown as { queue?: Record<string, unknown> }).queue;
  const queue = {
    ...(baseQueue ?? {}),
    writeBuffer(
      buffer: GPUBuffer,
      offset: number,
      src: ArrayBufferView | ArrayBuffer,
      srcOff = 0,
      len?: number
    ) {
      const ab = src instanceof ArrayBuffer ? src : src.buffer;
      const byteOff = (src instanceof ArrayBuffer ? 0 : src.byteOffset) + srcOff;
      const byteLen = len ?? (src instanceof ArrayBuffer ? src.byteLength - srcOff : src.byteLength - srcOff);
      const copy = new Uint32Array(ab.slice(byteOff, byteOff + byteLen));
      queueWrites.push({ buffer, offset, data: copy });
    },
  };
  const backend = new Proxy(fixture.backend, {
    get(target, prop) {
      if (prop === 'device') {
        return {
          ...(target.device as object),
          queue,
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as unknown as typeof fixture.backend;
  const dummyEncoder = {
    copyBufferToBuffer() {},
    clearBuffer() {},
  } as unknown as GPUCommandEncoder;
  return { backend, queueWrites, dummyEncoder };
}

test('NaniteVisibilityState handles provisional -> referenceDepth -> settled TAA lifecycle and resets cleanly', () => {
  const state = new NaniteVisibilityState();
  const depth = { width: 2561, height: 1440 } as unknown as SceneDepthSnapshot;

  // Frame 0: unstable prior -> provisional, settles to provisional with revision=1.
  state.beginFrame({
    revision: 1,
    hasTemporal: true,
    jitterIndex: 0,
    depth,
    viewRevision: 10,
    projectionRevision: 20,
  });
  assert.equal(state.captureReferenceDepth, false);
  assert.equal(state.resolveReferenceDepth, false);
  assert.equal(state.reuseVisibility, false);

  state.settle(true, {
    hasClusterOcclusion: true,
    historyValid: true,
    interactiveClusterView: false,
    revision: 1,
    hasTemporal: true,
    depth,
    viewRevision: 10,
    projectionRevision: 20,
    drawsLength: 0,
    hasOcclusionCandidates: true,
  });
  assert.equal(state.sample, 'provisional');

  // Jitter index 0 matching revision/view -> captureReferenceDepth + reuseVisibility.
  state.beginFrame({
    revision: 1,
    hasTemporal: true,
    jitterIndex: 0,
    depth,
    viewRevision: 10,
    projectionRevision: 20,
  });
  assert.equal(state.captureReferenceDepth, true);
  assert.equal(state.resolveReferenceDepth, false);
  assert.equal(state.reuseVisibility, true);
  assert.equal(state.shouldSkipGlassOcclusion(0), true);

  // Rejected submit leaves sample unchanged.
  state.settle(false, {
    hasClusterOcclusion: true,
    historyValid: true,
    interactiveClusterView: false,
    revision: 1,
    hasTemporal: true,
    depth,
    viewRevision: 10,
    projectionRevision: 20,
    drawsLength: 0,
    hasOcclusionCandidates: true,
  });
  assert.equal(state.sample, 'provisional');

  state.settle(true, {
    hasClusterOcclusion: true,
    historyValid: true,
    interactiveClusterView: false,
    revision: 1,
    hasTemporal: true,
    depth,
    viewRevision: 10,
    projectionRevision: 20,
    drawsLength: 0,
    hasOcclusionCandidates: true,
  });
  assert.equal(state.sample, 'referenceDepth');

  // Jitter index 1 -> resolveReferenceDepth (reuseVisibility false so new HZB is resolved).
  state.beginFrame({
    revision: 1,
    hasTemporal: true,
    jitterIndex: 1,
    depth,
    viewRevision: 10,
    projectionRevision: 20,
  });
  assert.equal(state.captureReferenceDepth, false);
  assert.equal(state.resolveReferenceDepth, true);
  assert.equal(state.reuseVisibility, false);

  state.settle(true, {
    hasClusterOcclusion: true,
    historyValid: true,
    interactiveClusterView: false,
    revision: 1,
    hasTemporal: true,
    depth,
    viewRevision: 10,
    projectionRevision: 20,
    drawsLength: 0,
    hasOcclusionCandidates: false,
  });
  assert.equal(state.sample, 'settled');

  // Jitter 2..7 -> settled steady reuse (no captureReferenceDepth).
  state.beginFrame({
    revision: 1,
    hasTemporal: true,
    jitterIndex: 2,
    depth,
    viewRevision: 10,
    projectionRevision: 20,
  });
  assert.equal(state.captureReferenceDepth, false);
  assert.equal(state.resolveReferenceDepth, false);
  assert.equal(state.reuseVisibility, true);
  assert.equal(state.shouldSkipGlassOcclusion(0), false);

  // Camera view changes -> drops back to provisional on settle.
  state.beginFrame({
    revision: 1,
    hasTemporal: true,
    jitterIndex: 0,
    depth,
    viewRevision: 11,
    projectionRevision: 20,
  });
  assert.equal(state.reuseVisibility, false);
  state.settle(true, {
    hasClusterOcclusion: true,
    historyValid: false,
    interactiveClusterView: true,
    revision: 1,
    hasTemporal: true,
    depth,
    viewRevision: 11,
    projectionRevision: 20,
    drawsLength: 0,
    hasOcclusionCandidates: false,
  });
  assert.equal(state.sample, 'provisional');

  state.reset();
  assert.equal(state.sample, 'provisional');
  assert.equal(state.reuseVisibility, false);
});

test('computeHzbPyramidPlan produces conservative prevPow2 <= 4-dispatch mip chains for full and half modes', () => {
  const plan2561 = computeHzbPyramidPlan(2561, 1440);
  assert.equal(plan2561.mip0Width, 2048);
  assert.equal(plan2561.mip0Height, 1024);
  assert.equal(plan2561.mipLevelCount, 12);
  assert.deepEqual(
    plan2561.dispatches.map((d) => d.mipCount),
    [4, 4, 4]
  );

  const plan2561Half = computeHzbPyramidPlan(2561, 1440, true);
  assert.equal(plan2561Half.mip0Width, 1024);
  assert.equal(plan2561Half.mip0Height, 512);
  assert.equal(plan2561Half.mipLevelCount, 11);
  assert.deepEqual(
    plan2561Half.dispatches.map((d) => d.mipCount),
    [4, 4, 3]
  );

  const plan1080 = computeHzbPyramidPlan(1920, 1080);
  assert.equal(plan1080.mip0Width, 1024);
  assert.equal(plan1080.mip0Height, 1024);
  assert.equal(plan1080.mipLevelCount, 11);
  assert.deepEqual(
    plan1080.dispatches.map((d) => d.mipCount),
    [4, 4, 3]
  );

  const plan4k = computeHzbPyramidPlan(3840, 2160);
  assert.equal(plan4k.mip0Width, 2048);
  assert.equal(plan4k.mip0Height, 2048);
  assert.equal(plan4k.mipLevelCount, 12);
  assert.deepEqual(
    plan4k.dispatches.map((d) => d.mipCount),
    [4, 4, 4]
  );

  const plan1x1 = computeHzbPyramidPlan(1, 1);
  assert.equal(plan1x1.mip0Width, 1);
  assert.equal(plan1x1.mip0Height, 1);
  assert.equal(plan1x1.mipLevelCount, 1);
  assert.deepEqual(
    plan1x1.dispatches.map((d) => d.mipCount),
    [1]
  );

  assert.throws(() => computeHzbPyramidPlan(0, 100), RangeError);
  assert.throws(() => computeHzbPyramidPlan(100, 1.5), RangeError);
});

test('computeNodeCullGroupCount and computeNodeCullSplit cover every root index [0..nodeCount) without gaps', () => {
  assert.equal(computeNodeCullGroupCount(0, 512), 0);
  assert.deepEqual(computeNodeCullSplit(0, 512), { baseDepth: 2, upgradedGroups: 0 });

  for (const nodeCount of [1, 4, 5, 512, 1000, 2045, 2046, 2047, 2048, 3000, 8192, 10000]) {
    const groups = computeNodeCullGroupCount(nodeCount, 512);
    const split = computeNodeCullSplit(nodeCount, 512);
    const seen = new Uint8Array(nodeCount);
    const baseNodesPerGroup = 64 >> (2 * split.baseDepth);
    const upgradedNodesPerGroup = baseNodesPerGroup >> 2;

    for (let groupId = 0; groupId < groups; groupId++) {
      const depth = groupId < split.upgradedGroups ? split.baseDepth + 1 : split.baseDepth;
      const laneBits = 2 * depth;
      const groupNodeOffset =
        groupId * baseNodesPerGroup -
        Math.min(groupId, split.upgradedGroups) * (baseNodesPerGroup - upgradedNodesPerGroup);
      for (let lane = 0; lane < 64; lane++) {
        const rootIndex = groupNodeOffset + (lane >> laneBits);
        if (rootIndex < nodeCount) {
          seen[rootIndex] = 1;
        }
      }
    }
    for (let r = 0; r < nodeCount; r++) {
      assert.equal(seen[r], 1, `Missing rootIndex=${r} for nodeCount=${nodeCount}`);
    }
  }
});

test('computeQuantizedClusterBoxes and buildBootstrapRootDirectory convert bootstrap geometry for NaniteSceneTable', async (t) => {
  const params = new Uint32Array(3 * 64);
  // Cluster 0: renderable, 10-bit coords at origin (10, 20, 30) scale exp2(-2)*0.01 = 0.0025m.
  params[0] = 32;
  params[1] = 16;
  params[14] = 10;
  params[15] = 20;
  params[16] = 30;
  params[17] = 10;
  params[18] = 8;
  params[19] = 6;
  params[20] = 2;
  params[23] = 0;
  params[24] = 0;
  // Cluster 1: non-renderable dependency cluster (firstIndex = 0xffffffff), forceF32 bit width 24.
  params[64] = 16;
  params[65] = 8;
  params[64 + 17] = 24;
  params[64 + 18] = 24;
  params[64 + 19] = 24;
  params[64 + 23] = 32;
  params[64 + 24] = 0xffffffff;
  // Cluster 2: renderable, zero-span point cluster.
  params[128] = 4;
  params[129] = 2;
  params[128 + 14] = 0;
  params[128 + 15] = 0;
  params[128 + 16] = 0;
  params[128 + 17] = 0;
  params[128 + 18] = 0;
  params[128 + 19] = 0;
  params[128 + 20] = 0;
  params[128 + 23] = 48;
  params[128 + 24] = 48;

  const data: NativeGeometryData = {
    source: new ArrayBuffer(64),
    parameters: params,
    vertexCount: 52,
    triangleCount: 26,
    clusterCount: 3,
    referenceCount: 0,
    pageCount: 1,
  };

  const boxes = computeQuantizedClusterBoxes(data);
  assert.equal(boxes.length, 24);
  assert.ok(boxes[0]! < 10 * 0.0025);
  assert.ok(boxes[4]! > (10 + 1023) * 0.0025);
  // Sentinel for fallback cluster 1 without clusterLod.
  assert.ok(boxes[8]! > boxes[12]!);

  const dir = buildBootstrapRootDirectory(data, 'boot-0', boxes)!;
  assert.ok(dir !== undefined);
  assert.equal(dir.format, 'native-lod-directory-v2');
  assert.equal(dir.roots.length, 1);
  assert.equal(dir.hierarchy[19], 0x00007c00);
  // Part 0 covers cluster 0 (valid quantized AABB -> Misc0.xyz/Misc1.xyz populated in cm).
  const dirF = new Float32Array(Uint32Array.from(dir.hierarchy).buffer);
  assert.ok(Math.abs(dirF[16]! - (boxes[0]! + boxes[4]!) * 0.5 * 100) < 1e-3);
  assert.ok(dirF[32]! > 0);
  // Part 1 covers cluster 2 at zero-span origin (0,0,0), Misc0/Misc1 remain finite >= 0.
  assert.equal(dirF[20], 0);
  assert.ok(dirF[36]! >= 0);
  assert.equal(dir.groups[0]!.parts.length, 2); // dependency cluster 1 splits runs

  // Sentinel cluster box -> Misc1.x must be -1.
  const sentBoxes = new Float32Array(8);
  sentBoxes[0] = 1;
  sentBoxes[4] = -1;
  const sentDir = buildBootstrapRootDirectory(
    { ...data, parameters: params.subarray(0, 64), clusterCount: 1, vertexCount: 32, triangleCount: 16 },
    'boot-sentinel',
    sentBoxes
  )!;
  const sentF = new Float32Array(Uint32Array.from(sentDir.hierarchy).buffer);
  assert.equal(sentF[32], -1);

  const floatLodWords = new Uint32Array(15);
  const floatLodView = new Float32Array(floatLodWords.buffer);
  // Page cluster 1 (the forceF32 dependency cluster at index 1) encodes cm-unit float32 bits: (150, -225, 375, r=50) cm => (1.5, -2.25, 3.75, r=0.5) m.
  floatLodView[5] = 150;
  floatLodView[6] = -225;
  floatLodView[7] = 375;
  floatLodView[8] = 50;
  const dirWithFloats = { ...dir, clusterLod: floatLodWords };
  const boxesFromLod = computeQuantizedClusterBoxes(data, dirWithFloats, 0);
  assert.ok(Math.abs(boxesFromLod[8]! - 1.0) < 1e-4);
  assert.ok(Math.abs(boxesFromLod[9]! - -2.75) < 1e-4);
  assert.ok(Math.abs(boxesFromLod[10]! - 3.25) < 1e-4);
  assert.ok(Math.abs(boxesFromLod[12]! - 2.0) < 1e-4);
  assert.ok(Math.abs(boxesFromLod[13]! - -1.75) < 1e-4);
  assert.ok(Math.abs(boxesFromLod[14]! - 4.25) < 1e-4);
  assert.equal(boxesFromLod[11], 1);

  const { backend } = await createTableFixtureBackend(t);
  const table = NaniteSceneTable.create(backend, { maxBanks: 2 });
  const res = table.registerResource(dir);
  assert.equal(res.clusterCount, 3);
  table.destroy();
});

test('NaniteSceneTable tracks blend, activeInstanceRevision, and 3-slice transform growth', async (t) => {
  const { backend, queueWrites, dummyEncoder } = await createTableFixtureBackend(t);
  const table = NaniteSceneTable.create(backend, { maxBanks: 2 });

  const params = new Uint32Array(64);
  params[0] = 8;
  params[1] = 4;
  params[17] = 4;
  params[18] = 4;
  params[19] = 4;
  params[24] = 0;
  const data: NativeGeometryData = {
    source: new ArrayBuffer(32),
    parameters: params,
    vertexCount: 8,
    triangleCount: 4,
    clusterCount: 1,
    referenceCount: 0,
    pageCount: 1,
  };
  const boxes = computeQuantizedClusterBoxes(data);
  const dir = buildBootstrapRootDirectory(data, 'mesh', boxes)!;
  const res = table.registerResource(dir);

  assert.equal(table.activeInstanceRevision, 0);
  for (let i = 0; i < 70; i++) {
    const theta = (i * Math.PI) / 180;
    const mat = Matrix4.fromRowMajorArray([
      Math.cos(theta),
      -Math.sin(theta),
      0,
      i * 10,
      Math.sin(theta),
      Math.cos(theta),
      0,
      0,
      0,
      0,
      1,
      0,
      0,
      0,
      0,
      1,
    ]);
    table.addInstance(res, {
      modelMatrix: mat,
      blend: i % 2 === 0,
      visible: true,
    });
  }
  assert.equal(table.activeInstanceRevision, 70);
  assert.equal(table.transformStride, 128);

  const currView = Matrix4.IDENTITY;
  const prevView = Matrix4.fromUniformScale(2);
  const hzbView = Matrix4.fromUniformScale(3);

  table.updateCurrentViewTransform(currView);
  table.commitHzbView(hzbView);
  table.flush(dummyEncoder).settle(true);
  table.updatePreviousViewTransformAndUpload(prevView);

  const lastWrite = queueWrites.filter((w) => w.buffer === table.transformsBuffer).at(-1)!;
  assert.ok(lastWrite !== undefined);
  table.destroy();
});

test('TileGpuResidency enforces 3000ms off-screen grace period and immediate hide()', async () => {
  const camera = new Camera(800, 600);
  const makeView = (x: number) => ({
    destination: new Cartesian3(x, -100, 0),
    orientation: { direction: Cartesian3.UNIT_Y, up: Cartesian3.UNIT_Z },
  });
  let clockMs = 1000;
  let visibilityEvents: boolean[] = [];
  let destroyed = 0;
  const tile: ResidentTile = {
    unified: true,
    placements: [[]],
    setVisible(v) {
      visibilityEvents.push(v);
    },
    destroy() {
      destroyed++;
    },
  };
  const residency = new TileGpuResidency(
    [new BoundingSphere(Cartesian3.ZERO, 10)],
    async () => tile,
    (err) => {
      throw err;
    },
    3000,
    () => clockMs
  );

  camera.setView(makeView(0));
  residency.prepareFrame(camera, camera.frameView);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(residency.resident, tile);

  // Move camera far away so sphere leaves frustum.
  camera.setView(makeView(10000));
  residency.prepareFrame(camera, camera.frameView);
  assert.equal(residency.frameResident, undefined);
  assert.equal(residency.resident, tile);
  assert.deepEqual(visibilityEvents, [false]);
  assert.equal(destroyed, 0);

  // 2999ms elapsed: still resident.
  clockMs = 3999;
  residency.prepareFrame(camera, camera.frameView);
  assert.equal(residency.resident, tile);

  // Re-enter view before 3000ms: cancels retirement cleanly.
  camera.setView(makeView(0));
  residency.prepareFrame(camera, camera.frameView);
  assert.equal(residency.frameResident, tile);
  assert.deepEqual(visibilityEvents, [false, true]);
  assert.equal(destroyed, 0);

  // Leave again and wait full 3000ms -> retires.
  camera.setView(makeView(10000));
  residency.prepareFrame(camera, camera.frameView);
  clockMs = 7000;
  residency.prepareFrame(camera, camera.frameView);
  assert.equal(residency.resident, undefined);
  assert.equal(destroyed, 1);

  // Test explicit hide() retires immediately even with delay enabled.
  visibilityEvents = [];
  destroyed = 0;
  camera.setView(makeView(0));
  residency.prepareFrame(camera, camera.frameView);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(residency.resident, tile);
  residency.hide();
  assert.equal(residency.resident, undefined);
  assert.equal(destroyed, 1);
  await residency.destroy();
});

test('NaniteVisibilityPass tracks depth resizes, RenderBundles, 3-bank batching, and zero-leak destroy', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 128 * 1024 * 1024, maximumBackings: 128 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(n.close);

  let createdTextures = 0;
  let destroyedTextures = 0;
  let recordedBundles = 0;
  let executedBundles = 0;
  let indirectDraws = 0;
  (n.backend.device as { createTexture: GPUDevice['createTexture'] }).createTexture = (() => {
    createdTextures++;
    return {
      createView: () => ({ label: 'dummy vis view' }) as unknown as GPUTextureView,
      destroy: () => {
        destroyedTextures++;
      },
    } as unknown as GPUTexture;
  }) as GPUDevice['createTexture'];
  (
    n.backend.device as { createRenderBundleEncoder: GPUDevice['createRenderBundleEncoder'] }
  ).createRenderBundleEncoder = (() => {
    recordedBundles++;
    return {
      setBindGroup: () => {},
      setPipeline: () => {},
      drawIndirect: () => {},
      finish: () => ({ label: 'bundle' }) as unknown as GPURenderBundle,
    } as unknown as GPURenderBundleEncoder;
  }) as GPUDevice['createRenderBundleEncoder'];
  if (typeof n.backend.device.queue.writeBuffer !== 'function') {
    (n.backend.device.queue as { writeBuffer: GPUQueue['writeBuffer'] }).writeBuffer = () => {};
  }

  const { ModelViewUniforms } = await import('../../../src/render/features/model/ModelViewUniforms.js');
  const pool = await NanitePagePool.create(n.backend, { maxBytes: 8 * 1024 * 1024, initialBanks: 1 });
  const scene = NaniteSceneTable.create(n.backend, { maxBanks: pool.geometry.maxBanks });
  const cull = await NaniteCullPipeline.create(n.backend, {
    maxBanks: pool.geometry.maxBanks,
    initialVisibleCapacity: 16,
  });
  const viewUniforms = await ModelViewUniforms.create(n.backend);
  const vis = await NaniteVisibilityPass.create(n.backend, pool);

  const d720: SceneDepthSnapshot = {
    texture: {} as GPUTexture,
    view: { label: 'depth720' } as unknown as GPUTextureView,
    format: 'depth32float',
    width: 1280,
    height: 720,
    sampleCount: 1,
    attachmentGeneration: 1,
    deviceGeneration: 1,
  };
  const d1080: SceneDepthSnapshot = { ...d720, width: 1920, height: 1080 };
  assert.equal(vis.ensureForDepth(d720), true);
  assert.equal(vis.ensureForDepth(d720), false);
  assert.equal(createdTextures, 1);
  assert.equal(vis.ensureForDepth(d1080), true);
  assert.equal(createdTextures, 2);
  assert.equal(destroyedTextures, 1);
  assert.equal(vis.activeBatchCount, 1);

  const hierarchy = new Uint32Array(60);
  const hf = new Float32Array(hierarchy.buffer);
  hf[3] = 50;
  hierarchy[19] = (0x3c00 << 16) | 0x3c00;
  hierarchy[48] = 1;
  hierarchy[49] = 1 << 16;
  const res = scene.registerResource({
    format: 'native-lod-directory-v2',
    engineCommit: 'test',
    resource: 'vis-test-res',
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
        vertexCount: 16,
        triangleCount: 8,
        clusters: [{ vertices: 16, triangles: 8, flags: 2, vertexBase: 0, indexBase: 0 }],
      },
    ],
    groups: [
      {
        pages: [0],
        parts: [{ page: 0, firstCluster: 0, numClusters: 1, leafCounter: 0, locations: [0] }],
        parents: [],
      },
    ],
    vertexCount: 16,
    indexCount: 24,
    clusterLod: Uint32Array.from([0, 0, 0, 10, 0x3c00]),
  });
  scene.addInstance(res, { modelMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] });

  const enc = n.backend.device.createCommandEncoder();
  const origRender = enc.beginRenderPass.bind(enc);
  enc.beginRenderPass = ((desc: GPURenderPassDescriptor) => {
    const pass = origRender(desc);
    return Object.assign(pass, {
      executeBundles: (bundles: readonly GPURenderBundle[]) => {
        executedBundles += bundles.length;
      },
      drawIndirect: () => {
        indirectDraws++;
      },
    });
  }) as GPUCommandEncoder['beginRenderPass'];

  const camera = new Camera(1920, 1080);
  const frameView = camera.frameView;
  viewUniforms.prepareFrame(frameView);

  const stylePool = new NaniteFeatureStylePool(n.backend);
  vis.encodeVisMain(enc, d1080, cull, scene, stylePool, viewUniforms, frameView, undefined, false, 1, true, false);
  vis.encodeVisPost(enc, d1080);
  vis.encodeVisClassify(enc, d1080);
  const resolvePass = enc.beginRenderPass({ colorAttachments: [] });
  vis.encodeResolve(resolvePass, 'rgba16float', true);
  resolvePass.end();

  assert.equal(recordedBundles, 2);
  assert.equal(executedBundles, 2);
  assert.equal(indirectDraws, 1);

  executedBundles = 0;
  vis.encodeVisMain(enc, d1080, cull, scene, stylePool, viewUniforms, frameView, undefined, true, 1, false, true);
  assert.equal(recordedBundles, 2);
  assert.equal(executedBundles, 2);

  vis.destroy();
  stylePool.destroy();
  viewUniforms.destroy();
  cull.destroy();
  scene.destroy();
  pool.destroy();
  assert.equal(destroyedTextures, createdTextures);
  assert.equal(n.stats().backingCount, 0);
});

test('TileGpuResidency honors dynamic retireDelayMs callback across pool watermark transitions', async () => {
  const camera = new Camera(800, 600);
  const makeView = (x: number) => ({
    destination: new Cartesian3(x, -100, 0),
    orientation: { direction: Cartesian3.UNIT_Y, up: Cartesian3.UNIT_Z },
  });
  let clockMs = 1000;
  let highWatermark = false;
  let destroyed = 0;
  const tile: ResidentTile = {
    unified: true,
    placements: [[]],
    setVisible() {},
    destroy() {
      destroyed++;
    },
  };
  const residency = new TileGpuResidency(
    [new BoundingSphere(Cartesian3.ZERO, 10)],
    async () => tile,
    (err) => {
      throw err;
    },
    () => (highWatermark ? 3000 : 15000),
    () => clockMs
  );

  camera.setView(makeView(0));
  residency.prepareFrame(camera, camera.frameView);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(residency.resident, tile);

  // Move off-screen under <85% occupancy: 3.5s elapsed must NOT retire (waits 15s).
  camera.setView(makeView(10000));
  clockMs = 1000;
  residency.prepareFrame(camera, camera.frameView);
  clockMs = 4500;
  residency.prepareFrame(camera, camera.frameView);
  assert.equal(destroyed, 0);
  assert.equal(residency.resident, tile);

  // Cross >=85% watermark -> retire delay tightens to 3000ms and retires immediately at 4500ms.
  highWatermark = true;
  residency.prepareFrame(camera, camera.frameView);
  assert.equal(destroyed, 1);
  assert.equal(residency.resident, undefined);
  await residency.destroy();
});

test('naniteHzbSample avoids clamped uvMin/uvMax initializers and skips off-viewport Post-Pass border occlusion (P2-1)', async (t) => {
  assert.equal(
    hzbSampleCode.includes('var uvMin = vec2f(1.0);'),
    false,
    'uvMin must not clamp off-screen >1.0 coordinates down to 1.0'
  );
  assert.equal(
    hzbSampleCode.includes('var uvMax = vec2f(0.0);'),
    false,
    'uvMax must not clamp off-screen <0.0 coordinates up to 0.0'
  );
  const minMatches = hzbSampleCode.match(/var uvMin = vec2f\(1e30\);/g) ?? [];
  const maxMatches = hzbSampleCode.match(/var uvMax = vec2f\(-1e30\);/g) ?? [];
  const guardMatches =
    hzbSampleCode.match(/return vec2u\(select\(0u, 1u, checkViewport\), 0u\);/g) ?? [];
  assert.equal(minMatches.length, 2, 'both standard and exploded HZB helpers must use unclamped uvMin');
  assert.equal(maxMatches.length, 2, 'both standard and exploded HZB helpers must use unclamped uvMax');
  assert.equal(
    guardMatches.length,
    2,
    'both HZB helpers must early-out without border texel occlusion when rect misses [0, 1]^2'
  );

  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(n.close);
  const compiledCodes: string[] = [];
  const origCreateModule = n.backend.device.createShaderModule.bind(n.backend.device);
  n.backend.device.createShaderModule = ((desc: GPUShaderModuleDescriptor) => {
    compiledCodes.push(desc.code);
    return origCreateModule(desc);
  }) as GPUDevice['createShaderModule'];

  const cull = await NaniteCullPipeline.create(n.backend, {
    maxBanks: 2,
    initialVisibleCapacity: 16,
  });
  const hzbIncludedShaders = compiledCodes.filter((c) => c.includes('fn testBoxClipAndHzb('));
  assert.ok(hzbIncludedShaders.length >= 3, 'instance, node, and cluster cull modules must include updated HZB helper');
  for (const code of hzbIncludedShaders) {
    assert.equal(code.includes('var uvMin = vec2f(1e30);'), true);
    assert.equal(code.includes('return vec2u(select(0u, 1u, checkViewport), 0u);'), true);
  }
  cull.destroy();
  assert.equal(n.stats().backingCount, 0);
});
