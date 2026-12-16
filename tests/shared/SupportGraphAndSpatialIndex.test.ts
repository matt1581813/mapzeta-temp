import assert from 'node:assert/strict';
import test from 'node:test';
import { Cartesian3, Matrix4 } from '@cesium/core';
import {
  readBatchFractureVolumeOptions,
  readDestructionVolumeQuery,
} from '../../src/shared/destruction/DestructionVolumeProtocol.js';
import { StructuralSupportGraph } from '../../src/shared/destruction/SupportGraph.js';
import {
  createSceneAnchorFrame,
  decodeModelSpatialFeatures,
  orderedU32ToFloat,
  SpatialFeatureIndex,
} from '../../src/render/features/rigidBody/SpatialFeatureIndex.js';

const _f32 = new Float32Array(1);
const _u32 = new Uint32Array(_f32.buffer);
function floatToOrderedU32(v: number): number {
  _f32[0] = v;
  const u = _u32[0]!;
  return ((u & 0x80000000) !== 0 ? ~u : u | 0x80000000) >>> 0;
}

test('StructuralSupportGraph detaches unsupported upper spans in hop order while preserving separately anchored bays', () => {
  // Build two adjacent 3-story structural bays:
  // Bay A (x in [0,4]): colA1 (z 0..4, anchored) -> colA2 (z 4..8) -> roofA (z 8..10)
  // Bay B (x in [10,14]): colB1 (z 0..4, anchored) -> colB2 (z 4..8) -> roofB (z 8..10)
  const graph = new StructuralSupportGraph(
    [
      { key: 'colA1', min: [0, 0, 0], max: [4, 4, 4] },
      { key: 'colA2', min: [0, 0, 4], max: [4, 4, 8] },
      { key: 'roofA', min: [0, 0, 8], max: [4, 4, 10] },
      { key: 'colB1', min: [10, 0, 0], max: [14, 4, 4] },
      { key: 'colB2', min: [10, 0, 4], max: [14, 4, 8] },
      { key: 'roofB', min: [10, 0, 8], max: [14, 4, 10] },
    ],
    { groundZ: 0, anchorTolerance: 0.5, contactMargin: 0.25, delayPerHopMs: 150 }
  );

  // Demolish Bay A's ground column -> colA2 (hop 1, 0ms) & roofA (hop 2, 150ms) detach; Bay B stays intact!
  const collapsed = graph.markDestroyedAndFindUnsupported(['colA1']);
  assert.deepEqual(
    collapsed.map((c) => ({ key: c.key, hopDepth: c.hopDepth, delay: c.cascadeDelayMs })),
    [
      { key: 'colA2', hopDepth: 1, delay: 0 },
      { key: 'roofA', hopDepth: 2, delay: 150 },
    ]
  );
});

test('StructuralSupportGraph keeps cantilevered beam standing when a secondary column still links to ground', () => {
  // Portal frame: leftCol (0..4) + rightCol (10..14) both supporting bridgeBeam (0..14, z=4..6).
  const graph = new StructuralSupportGraph(
    [
      { key: 'leftCol', min: [0, 0, 0], max: [4, 4, 4] },
      { key: 'rightCol', min: [10, 0, 0], max: [14, 4, 4] },
      { key: 'bridgeBeam', min: [0, 0, 4], max: [14, 4, 6] },
    ],
    { groundZ: 0, anchorTolerance: 0.5, contactMargin: 0.25 }
  );

  // Removing only leftCol leaves bridgeBeam still anchored via rightCol -> 0 collapses.
  assert.equal(graph.markDestroyedAndFindUnsupported(['leftCol']).length, 0);

  // Removing rightCol as well detaches bridgeBeam!
  const second = graph.markDestroyedAndFindUnsupported(['rightCol']);
  assert.equal(second.length, 1);
  assert.equal(second[0]!.key, 'bridgeBeam');
});

test('SpatialFeatureIndex decodes MZFB orderedU32 bounds, filters glass vs solid volumes, and excludes destroyed keys', () => {
  // Verify orderedU32 round-trip for negative, zero, and positive floats.
  for (const val of [-123.45, -0.001, 0, 0.5, 42.75, 528.125]) {
    assert.ok(Math.abs(orderedU32ToFloat(floatToOrderedU32(val)) - val) < 1e-4);
  }

  const featureCount = 3;
  const words = new Uint32Array(new ArrayBuffer(featureCount * 8 * 4));
  const fids = new Float64Array(new ArrayBuffer(featureCount * 8));

  const writeFeat = (
    idx: number,
    min: [number, number, number],
    max: [number, number, number],
    comp: number,
    fid: number
  ) => {
    const b = idx * 8;
    words[b] = floatToOrderedU32(min[0]);
    words[b + 1] = floatToOrderedU32(min[1]);
    words[b + 2] = floatToOrderedU32(min[2]);
    words[b + 3] = floatToOrderedU32(max[0]);
    words[b + 4] = floatToOrderedU32(max[1]);
    words[b + 5] = floatToOrderedU32(max[2]);
    words[b + 6] = comp;
    words[b + 7] = 2;
    fids[idx] = fid;
  };

  // Feature 0: solid concrete near (0,0,10); Feature 1: glass near (5,0,10); Feature 2: glass far at (80,0,10).
  writeFeat(0, [-1, -1, 9], [1, 1, 11], 0, 1001);
  writeFeat(1, [4, -1, 9], [6, 1, 11], 1, 1002);
  writeFeat(2, [79, -1, 9], [81, 1, 11], 1, 1003);

  const decoded = decodeModelSpatialFeatures(
    7,
    {
      version: 3,
      hasFeatureBounds: true,
      hasNodeBounds: false,
      featureCount,
      featureBoundsWords: words,
      featureIds: fids,
      featureSet: 0,
    },
    [
      { component: 0, geometry: 0, blend: false, matrix: Matrix4.IDENTITY },
      { component: 1, geometry: 1, blend: true, matrix: Matrix4.IDENTITY },
    ]
  );
  assert.equal(decoded.length, 3);

  const index = new SpatialFeatureIndex();
  index.setModelFeatures(7, decoded);
  const frame = createSceneAnchorFrame([new Cartesian3(0, 0, 0)]);

  // Sphere radius 15 around (0,0,10) matches features 0 and 1, sorted by distance.
  const allNear = index.queryVolume(
    readDestructionVolumeQuery({
      shape: 'sphere',
      center: [0, 0, 10],
      centerSpace: 'anchorRelative',
      radius: 15,
      materialFilter: 'all',
    }),
    frame,
    new Set()
  );
  assert.deepEqual(
    allNear.map((c) => c.featureId),
    [1001, 1002]
  );

  // Glass-only filter returns only 1002; destroyed exclusion filters it out.
  const glassNear = index.queryVolume(
    readDestructionVolumeQuery({
      shape: 'cylinder',
      center: [0, 0, 10],
      centerSpace: 'anchorRelative',
      radius: 15,
      height: 10,
      materialFilter: 'glass',
    }),
    frame,
    new Set()
  );
  assert.deepEqual(
    glassNear.map((c) => c.featureId),
    [1002]
  );

  const afterDestroyed = index.queryVolume(
    readDestructionVolumeQuery({
      shape: 'cylinder',
      center: [0, 0, 10],
      centerSpace: 'anchorRelative',
      radius: 15,
      height: 10,
      materialFilter: 'glass',
      excludeDestroyed: true,
    }),
    frame,
    new Set(['f:7:1002'])
  );
  assert.equal(afterDestroyed.length, 0);

  // Batch validator round-trip and large-radius default height clamp.
  const batch = readBatchFractureVolumeOptions({
    query: { shape: 'slab', center: [0, 0, 10], radius: 30, height: 12 },
    triggerSupportCollapse: true,
    maxCollapseTargets: 10,
  });
  assert.equal(batch.triggerSupportCollapse, true);
  assert.equal(batch.maxCollapseTargets, 10);

  const hugeSphere = readDestructionVolumeQuery({
    shape: 'sphere',
    center: [0, 0, 0],
    radius: 8000,
  });
  assert.equal(hugeSphere.height, 10_000);
  assert.equal(index.findFeatureById(7, 1002)?.component, 1);

  // Verify SpatialFeatureIndex.computeSupportCollapse detaches upper stacked spans above a breached base.
  const stackWords = new Uint32Array(3 * 8);
  const stackFids = new Float64Array(3);
  const writeStack = (
    idx: number,
    min: [number, number, number],
    max: [number, number, number],
    fid: number
  ) => {
    const o = idx * 8;
    stackWords[o] = floatToOrderedU32(min[0]);
    stackWords[o + 1] = floatToOrderedU32(min[1]);
    stackWords[o + 2] = floatToOrderedU32(min[2]);
    stackWords[o + 3] = floatToOrderedU32(max[0]);
    stackWords[o + 4] = floatToOrderedU32(max[1]);
    stackWords[o + 5] = floatToOrderedU32(max[2]);
    stackWords[o + 6] = 0;
    stackWords[o + 7] = 2;
    stackFids[idx] = fid;
  };
  writeStack(0, [-1, -1, 0], [1, 1, 4], 2001); // foundation
  writeStack(1, [-1, -1, 4], [1, 1, 8], 2002); // breached middle story
  writeStack(2, [-1, -1, 8], [1, 1, 12], 2003); // upper span relying on 2002

  const stackIndex = new SpatialFeatureIndex();
  stackIndex.setModelFeatures(
    9,
    decodeModelSpatialFeatures(
      9,
      {
        version: 3,
        hasFeatureBounds: true,
        hasNodeBounds: false,
        featureCount: 3,
        featureBoundsWords: stackWords,
        featureIds: stackFids,
        featureSet: 0,
      },
      [{ component: 0, geometry: 0, blend: false, matrix: Matrix4.clone(Matrix4.IDENTITY) }]
    )
  );
  const midHit = stackIndex.queryVolume(
    readDestructionVolumeQuery({ shape: 'sphere', center: [0, 0, 6], radius: 1.5, maxTargets: 1 }),
    frame,
    new Set()
  );
  assert.equal(midHit.length, 1);
  assert.equal(midHit[0]!.featureId, 2002);
  const plan = stackIndex.computeSupportCollapse(midHit, frame, new Set(['f:9:2002']), 4);
  assert.deepEqual(
    plan.map((p) => p.candidate.featureId),
    [2003]
  );
  assert.equal(plan[0]!.schedule.hopDepth, 1);

  // Verify directed gravity-support cascade in a dense continuous facade where lateral neighbors remain intact:
  // destroying a lower facade bay cascades the two panels stacked directly above it while leaving the adjacent
  // intact bay (resting on its own surviving lower column) standing.
  const denseWords = new Uint32Array(6 * 8);
  const denseFids = new Float64Array(6);
  const writeDense = (
    idx: number,
    min: [number, number, number],
    max: [number, number, number],
    fid: number
  ) => {
    const o = idx * 8;
    denseWords[o] = floatToOrderedU32(min[0]);
    denseWords[o + 1] = floatToOrderedU32(min[1]);
    denseWords[o + 2] = floatToOrderedU32(min[2]);
    denseWords[o + 3] = floatToOrderedU32(max[0]);
    denseWords[o + 4] = floatToOrderedU32(max[1]);
    denseWords[o + 5] = floatToOrderedU32(max[2]);
    denseWords[o + 6] = 0;
    denseWords[o + 7] = 2;
    denseFids[idx] = fid;
  };
  writeDense(0, [0, 0, 0], [3, 1, 4], 3001); // Bay A base (breached)
  writeDense(1, [0, 0, 4], [3, 1, 8], 3002); // Bay A story 2 (hop 1)
  writeDense(2, [0, 0, 8], [3, 1, 12], 3003); // Bay A story 3 (hop 2)
  writeDense(3, [5, 0, 0], [8, 1, 4], 3011); // Bay B base (intact, separated beyond xyPad)
  writeDense(4, [5, 0, 4], [8, 1, 8], 3012); // Bay B story 2 (intact)
  writeDense(5, [5, 0, 8], [8, 1, 12], 3013); // Bay B story 3 (intact)

  const denseIndex = new SpatialFeatureIndex();
  denseIndex.setModelFeatures(
    11,
    decodeModelSpatialFeatures(
      11,
      {
        version: 3,
        hasFeatureBounds: true,
        hasNodeBounds: false,
        featureCount: 6,
        featureBoundsWords: denseWords,
        featureIds: denseFids,
        featureSet: 0,
      },
      [{ component: 0, geometry: 0, blend: false, matrix: Matrix4.clone(Matrix4.IDENTITY) }]
    )
  );
  const bayABase = denseIndex.queryVolume(
    readDestructionVolumeQuery({ shape: 'sphere', center: [1.5, 0.5, 2], radius: 1.5, maxTargets: 1 }),
    frame,
    new Set()
  );
  const densePlan = denseIndex.computeSupportCollapse(bayABase, frame, new Set(['f:11:3001']), 6);
  assert.deepEqual(
    densePlan.map((p) => p.candidate.featureId),
    [3002, 3003]
  );
  assert.equal(densePlan[0]!.schedule.hopDepth, 1);
  assert.equal(densePlan[1]!.schedule.hopDepth, 2);
});

test('SpatialFeatureIndex destructionRatio selects exact percentage of in-volume targets with distance bias', () => {
  const count = 20;
  const words = new Uint32Array(new ArrayBuffer(count * 8 * 4));
  const fids = new Float64Array(new ArrayBuffer(count * 8));
  for (let i = 0; i < count; i++) {
    const o = i * 8;
    // Arrange 20 features radially outward from x = 0..19m inside a 25m sphere.
    words[o] = floatToOrderedU32(i - 0.4);
    words[o + 1] = floatToOrderedU32(-0.4);
    words[o + 2] = floatToOrderedU32(9.6);
    words[o + 3] = floatToOrderedU32(i + 0.4);
    words[o + 4] = floatToOrderedU32(0.4);
    words[o + 5] = floatToOrderedU32(10.4);
    words[o + 6] = 0;
    words[o + 7] = 2;
    fids[i] = 5000 + i;
  }

  const index = new SpatialFeatureIndex();
  index.setModelFeatures(
    15,
    decodeModelSpatialFeatures(
      15,
      {
        version: 3,
        hasFeatureBounds: true,
        hasNodeBounds: false,
        featureCount: count,
        featureBoundsWords: words,
        featureIds: fids,
        featureSet: 0,
      },
      [{ component: 0, geometry: 0, blend: true, matrix: Matrix4.clone(Matrix4.IDENTITY) }]
    )
  );
  const frame = createSceneAnchorFrame([new Cartesian3(0, 0, 0)]);

  // 25% of 20 features -> exactly 5 selected while totalMatched stays 20.
  const q25 = readDestructionVolumeQuery({
    shape: 'sphere',
    center: [0, 0, 10],
    radius: 25,
    destructionRatio: 0.25,
    selectionSeed: 42,
    maxTargets: 32,
  });
  const d25a = index.queryVolumeDetailed(q25, frame, new Set(), 2);
  const d25b = index.queryVolumeDetailed(q25, frame, new Set(), 2);
  assert.equal(d25a.totalMatched, 20);
  assert.equal(d25a.selectedCount, 5);
  assert.deepEqual(
    d25a.candidates.slice(0, 5).map((c) => c.featureId),
    d25b.candidates.slice(0, 5).map((c) => c.featureId),
    'seeded weighted selection must be deterministic'
  );

  // 60% of 20 features -> exactly 12 selected; average distance of selected is closer to epicentre than full mean (9.5m).
  const q60 = readDestructionVolumeQuery({
    shape: 'sphere',
    center: [0, 0, 10],
    radius: 25,
    destructionRatio: 0.6,
    selectionSeed: 7,
    maxTargets: 32,
  });
  const sel60 = index.queryVolume(q60, frame, new Set());
  assert.equal(sel60.length, 12);
  const avgDist = sel60.reduce((sum, c) => sum + c.distance, 0) / sel60.length;
  assert.ok(
    avgDist < 9.5,
    `distance-weighted sampling should favour epicentre (<9.5m), got ${avgDist.toFixed(2)}m`
  );

  // Reject out-of-range ratios at ingress.
  assert.throws(
    () => readDestructionVolumeQuery({ shape: 'sphere', center: [0, 0, 0], radius: 10, destructionRatio: 0 }),
    RangeError
  );
  assert.throws(
    () =>
      readDestructionVolumeQuery({ shape: 'sphere', center: [0, 0, 0], radius: 10, destructionRatio: 1.5 }),
    RangeError
  );
});
