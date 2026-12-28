import assert from 'node:assert/strict';
import test from 'node:test';
import { Matrix4 } from '@cesium/core';
import type { SceneDepthSnapshot } from '../../../src/render/pipeline/contracts/SceneDepth.js';
import { MZDR_NODE_FLAG_LEAF, type MznMeshDirectoryView } from '../../../src/shared/nanite/MznFormat.js';
import { NaniteSceneTable } from '../../../src/render/features/virtualGeometry/unified/NaniteSceneTable.js';
import { NaniteVisibilityState } from '../../../src/render/features/virtualGeometry/unified/NaniteVisibilityState.js';
import { NanitePagePool } from '../../../src/render/features/virtualGeometry/unified/NanitePagePool.js';
import { NaniteCullPipeline } from '../../../src/render/features/virtualGeometry/unified/NaniteCullPipeline.js';
import { NaniteFeatureStylePool } from '../../../src/render/features/virtualGeometry/unified/NaniteFeatureStylePool.js';
import { NaniteVisibilityPass } from '../../../src/render/features/virtualGeometry/unified/NaniteVisibilityPass.js';
import hzbSampleCode from '../../../src/render/features/virtualGeometry/unified/shaders/naniteHzbSample.wgsl';
import explodeBoundsCode from '../../../src/render/features/virtualGeometry/unified/shaders/common/naniteExplodeBounds.wgsl';
import {
  computeHzbPyramidPlan,
  computeNodeCullGroupCount,
  computeNodeCullSplit,
} from '../../../src/render/features/virtualGeometry/unified/NaniteLimits.js';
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

  // Frame 0: unstable prior -> provisional, settles to provisional with pendingRecull=true so fresh Final HZB
  // triggers one full recull on Frame 1 before entering TAA reuse (anti-freeze P0-1/P0-2 fix).
  state.beginFrame({
    revision: 1,
    opaqueDepthRevision: 100,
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
    finalHzbCaptured: true,
    interactiveClusterView: false,
    revision: 1,
    opaqueDepthRevision: 100,
    hasTemporal: true,
    depth,
    viewRevision: 10,
    projectionRevision: 20,
    drawsLength: 0,
    hasOcclusionCandidates: true,
  });
  assert.equal(state.sample, 'provisional');
  assert.equal(state.pendingRecull, true);

  // Frame 1 (stationary recull): consumes pendingRecull so newly occluded clusters drop out without camera move.
  state.beginFrame({
    revision: 1,
    opaqueDepthRevision: 100,
    hasTemporal: true,
    jitterIndex: 0,
    depth,
    viewRevision: 10,
    projectionRevision: 20,
  });
  assert.equal(state.reuseVisibility, false);
  assert.equal(state.captureReferenceDepth, false);
  state.settle(true, {
    hasClusterOcclusion: true,
    historyValid: true,
    finalHzbCaptured: true,
    interactiveClusterView: false,
    revision: 1,
    opaqueDepthRevision: 100,
    hasTemporal: true,
    depth,
    viewRevision: 10,
    projectionRevision: 20,
    drawsLength: 0,
    hasOcclusionCandidates: true,
  });
  assert.equal(state.pendingRecull, false);
  assert.equal(state.sample, 'provisional');

  // Frame 2: Jitter index 0 matching revision/view -> captureReferenceDepth + reuseVisibility.
  state.beginFrame({
    revision: 1,
    opaqueDepthRevision: 100,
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
    finalHzbCaptured: true,
    interactiveClusterView: false,
    revision: 1,
    opaqueDepthRevision: 100,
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
    finalHzbCaptured: true,
    interactiveClusterView: false,
    revision: 1,
    opaqueDepthRevision: 100,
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
    opaqueDepthRevision: 100,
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
    finalHzbCaptured: true,
    interactiveClusterView: false,
    revision: 1,
    opaqueDepthRevision: 100,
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
    opaqueDepthRevision: 100,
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

  // External occluder change (opaqueDepthRevision bump) or dynamic motion breaks reuse immediately under stationary camera.
  state.beginFrame({
    revision: 1,
    opaqueDepthRevision: 101,
    hasTemporal: true,
    jitterIndex: 3,
    depth,
    viewRevision: 10,
    projectionRevision: 20,
  });
  assert.equal(state.reuseVisibility, false);
  state.settle(true, {
    hasClusterOcclusion: true,
    historyValid: true,
    finalHzbCaptured: true,
    interactiveClusterView: false,
    revision: 1,
    opaqueDepthRevision: 101,
    hasTemporal: true,
    depth,
    viewRevision: 10,
    projectionRevision: 20,
    drawsLength: 0,
    hasOcclusionCandidates: false,
  });
  assert.equal(state.pendingRecull, true);
  assert.equal(state.sample, 'provisional');

  // Camera view changes -> drops back to provisional on settle.
  state.beginFrame({
    revision: 1,
    opaqueDepthRevision: 101,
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
    finalHzbCaptured: false,
    interactiveClusterView: true,
    revision: 1,
    opaqueDepthRevision: 101,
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

test('NaniteSceneTable tracks blend, activeInstanceRevision, and 3-slice transform growth', async (t) => {
  const { backend, queueWrites, dummyEncoder } = await createTableFixtureBackend(t);
  const table = NaniteSceneTable.create(backend, { maxBanks: 2 });

  const nodeWords = new Uint32Array(4 * 16);
  const nodeFloats = new Float32Array(nodeWords.buffer);
  nodeFloats[3] = 1.0;
  nodeFloats[7] = 0.01;
  nodeFloats[11] = 0.01;
  nodeWords[12] = MZDR_NODE_FLAG_LEAF;
  const clusterLodWords = new Uint32Array(6);
  const clusterLodFloats = new Float32Array(clusterLodWords.buffer);
  clusterLodFloats[3] = 0.5;
  clusterLodFloats[4] = 0.01;
  const dir: MznMeshDirectoryView = {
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
    clusterLodFloats,
    pageClusterOffsets: Uint32Array.of(0, 1),
    groups: Uint32Array.of(0, 1, 0, 1, 0, 0),
    groupPageList: Uint32Array.of(0),
    parts: Uint32Array.of(0, 0, 1, 0, 0, 1),
    partLocations: Uint32Array.of(0),
    parents: new Uint32Array(0),
    parentClusters: new Uint32Array(0),
  };
  const res = table.registerMznResource(dir);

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

  const nodeWords = new Uint32Array(4 * 16);
  const nodeFloats = new Float32Array(nodeWords.buffer);
  nodeFloats[3] = 0.5;
  nodeFloats[7] = 0.01;
  nodeFloats[11] = 0.01;
  nodeWords[12] = MZDR_NODE_FLAG_LEAF;
  const clusterLodWords = new Uint32Array(6);
  const clusterLodFloats = new Float32Array(clusterLodWords.buffer);
  clusterLodFloats[3] = 0.1;
  clusterLodFloats[4] = 0.01;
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
    clusterLodFloats,
    pageClusterOffsets: Uint32Array.of(0, 1),
    groups: Uint32Array.of(0, 1, 0, 1, 0, 0),
    groupPageList: Uint32Array.of(0),
    parts: Uint32Array.of(0, 0, 1, 0, 0, 1),
    partLocations: Uint32Array.of(0),
    parents: new Uint32Array(0),
    parentClusters: new Uint32Array(0),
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
  vis.encodeVisMain(
    enc,
    d1080,
    cull,
    scene,
    stylePool,
    viewUniforms,
    frameView,
    undefined,
    false,
    1,
    true,
    false
  );
  vis.encodeVisPost(enc, d1080);
  vis.encodeVisClassify(enc, d1080);
  const resolvePass = enc.beginRenderPass({ colorAttachments: [] });
  vis.encodeResolve(resolvePass, 'rgba16float', true);
  resolvePass.end();

  assert.equal(recordedBundles, 2);
  assert.equal(executedBundles, 2);
  assert.equal(indirectDraws, 1);

  executedBundles = 0;
  vis.encodeVisMain(
    enc,
    d1080,
    cull,
    scene,
    stylePool,
    viewUniforms,
    frameView,
    undefined,
    true,
    1,
    false,
    true
  );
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

test('naniteHzbSample avoids clamped uvMin/uvMax initializers and skips off-viewport Post-Pass border occlusion (P2-1)', async (t) => {
  const combinedHzbCode = `${hzbSampleCode}\n${explodeBoundsCode}`;
  assert.equal(
    combinedHzbCode.includes('var uvMin = vec2f(1.0);'),
    false,
    'uvMin must not clamp off-screen >1.0 coordinates down to 1.0'
  );
  assert.equal(
    combinedHzbCode.includes('var uvMax = vec2f(0.0);'),
    false,
    'uvMax must not clamp off-screen <0.0 coordinates up to 0.0'
  );
  assert.equal(
    (hzbSampleCode.match(/var uvMin = vec2f\(1e30\);/g) ?? []).length,
    1,
    'standard HZB helper must use unclamped uvMin'
  );
  assert.equal(
    (explodeBoundsCode.match(/var uvMin = vec2f\(1e30\);/g) ?? []).length,
    1,
    'exploded HZB helper must use unclamped uvMin'
  );
  assert.equal(
    (hzbSampleCode.match(/var uvMax = vec2f\(-1e30\);/g) ?? []).length,
    1,
    'standard HZB helper must use unclamped uvMax'
  );
  assert.equal(
    (explodeBoundsCode.match(/var uvMax = vec2f\(-1e30\);/g) ?? []).length,
    1,
    'exploded HZB helper must use unclamped uvMax'
  );
  assert.equal(
    (hzbSampleCode.match(/return vec2u\(select\(0u, 1u, checkViewport\), 0u\);/g) ?? []).length,
    1,
    'standard HZB helper must early-out without border texel occlusion when rect misses [0, 1]^2'
  );
  assert.equal(
    (explodeBoundsCode.match(/return vec2u\(select\(0u, 1u, checkViewport\), 0u\);/g) ?? []).length,
    1,
    'exploded HZB helper must early-out without border texel occlusion when rect misses [0, 1]^2'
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
  assert.ok(
    hzbIncludedShaders.length >= 3,
    'instance, node, and cluster cull modules must include updated HZB helper'
  );
  for (const code of hzbIncludedShaders) {
    assert.equal(code.includes('var uvMin = vec2f(1e30);'), true);
    assert.equal(code.includes('return vec2u(select(0u, 1u, checkViewport), 0u);'), true);
  }
  cull.destroy();
  assert.equal(n.stats().backingCount, 0);
});
