import assert from 'node:assert/strict';
import test from 'node:test';
import { Matrix4 } from '@cesium/core';
import {
  DestructionCommitController,
  type DestructionCommitToken,
  type DestructionTransactionOps,
} from '../../../src/render/pipeline/DestructionCommit.js';
import {
  RB_BODY_DESC_ALIGN,
  RB_BODY_DESC_BYTES,
  RB_IMPACT_OUT_BYTES,
  RB_IMPULSE_IN_BYTES,
  RB_POSE_OUT_BYTES,
  RB_STATIC_SLOT,
  RIGID_BODY_ABI_VERSION,
  packSlotAndState,
  readRigidBodyImpact,
  readRigidBodyPose,
  unpackSlot,
  unpackStateBits,
  writeRigidBodyDesc,
  writeRigidBodyImpulse,
  type RbBodyDesc,
  type RbImpactOut,
  type RbPoseOut,
} from '../../../src/shared/protocol/RigidBodyProtocol.js';
import {
  NANITE_STYLE_FLAG_DESTROYED,
  NANITE_STYLE_FLAG_HAS_COLOR,
  NANITE_STYLE_FLAG_HIDDEN,
  NaniteFeatureStylePool,
} from '../../../src/render/features/virtualGeometry/unified/NaniteFeatureStylePool.js';
import { NaniteStyleController } from '../../../src/render/features/virtualGeometry/unified/NaniteStyleController.js';
import {
  GltfStyleController,
  type GltfStyledDrawHost,
} from '../../../src/render/features/model/GltfStyleController.js';
import { OutlineGroupRegistry } from '../../../src/render/features/model/OutlineGroupRegistry.js';
import {
  FeatureFractureRuntime,
  type FractureMountDescriptor,
} from '../../../src/render/features/fracture/FeatureFractureRuntime.js';
import { fractureTriangleMesh } from '../../../src/resource/features/fracture/PrimitiveFracturer.js';
import { readFeatureFractureOptions } from '../../../src/shared/protocol/FeatureFractureProtocol.js';
import type { NormalizedModelStyleTarget } from '../../../src/shared/protocol/ModelStyleProtocol.js';
import { createNativeGeometryBackingFixture } from '../nativeGeometryBackingFixture.js';

function requireToken(
  controller: DestructionCommitController,
  modelId: number,
  key: string
): DestructionCommitToken {
  const token = controller.beginToken(modelId, key);
  assert.ok(token);
  return token;
}

function transaction(token: DestructionCommitToken, events: string[]): DestructionTransactionOps<number> {
  const name = token.targetKey;

  return {
    token,
    mount() {
      events.push(`mount:${name}`);
      return token.identity;
    },
    applyMask() {
      events.push(`mask:${name}`);
    },
    rollbackMask() {
      events.push(`unmask:${name}`);
    },
    rollbackMount() {
      events.push(`unmount:${name}`);
    },
    commitMount() {
      events.push(`commit:${name}`);
    },
  };
}

test('destruction preparation owns one model-scoped key', () => {
  const controller = new DestructionCommitController();

  const first = requireToken(controller, 1, 'wall');
  assert.equal(controller.beginToken(1, 'wall'), undefined);

  const other = requireToken(controller, 2, 'wall');
  assert.equal(controller.isTokenValid(other), true);

  controller.invalidate(1);
  assert.equal(controller.isTokenValid(first), false);
  assert.equal(controller.isTokenValid(other), true);

  const replacement = requireToken(controller, 1, 'wall');
  controller.releaseToken(first);

  assert.equal(controller.isTokenValid(replacement), true);
  assert.equal(controller.beginToken(1, 'wall'), undefined);

  controller.releaseToken(replacement);
  assert.ok(controller.beginToken(1, 'wall'));

  controller.destroy();
  assert.equal(controller.beginToken(3, 'wall'), undefined);
});

test('enqueue has no visible effect before encode and resolves after submission', async () => {
  const controller = new DestructionCommitController();
  const events: string[] = [];
  const token = requireToken(controller, 1, 'a');

  let resolved = false;
  const pending = controller.enqueue(transaction(token, events)).then((value) => {
    resolved = true;
    return value;
  });

  assert.deepEqual(events, []);
  assert.equal(controller.hasPending, true);

  assert.equal(controller.applyPendingForFrame(), true);
  assert.deepEqual(events, ['mount:a', 'mask:a']);

  await Promise.resolve();
  assert.equal(resolved, false);

  controller.settle(true);
  assert.equal(await pending, token.identity);
  assert.deepEqual(events, ['mount:a', 'mask:a', 'commit:a']);

  controller.releaseToken(token);
  assert.equal(controller.applyPendingForFrame(), false);
  controller.destroy();
});

test('a rejected frame reverses mask and mount order and retries in FIFO order', async () => {
  const controller = new DestructionCommitController();
  const events: string[] = [];
  const a = requireToken(controller, 1, 'a');
  const b = requireToken(controller, 2, 'b');

  const pa = controller.enqueue(transaction(a, events));
  const pb = controller.enqueue(transaction(b, events));

  controller.applyPendingForFrame();
  controller.settle(false);

  assert.deepEqual(events, [
    'mount:a',
    'mask:a',
    'mount:b',
    'mask:b',
    'unmask:b',
    'unmount:b',
    'unmask:a',
    'unmount:a',
  ]);

  assert.equal(controller.hasPending, true);
  assert.equal(controller.hasActiveFrameCommits, false);

  events.length = 0;
  controller.applyPendingForFrame();
  controller.settle(true);

  assert.deepEqual(events, ['mount:a', 'mask:a', 'mount:b', 'mask:b', 'commit:a', 'commit:b']);

  assert.deepEqual(await Promise.all([pa, pb]), [a.identity, b.identity]);
  controller.destroy();
});

test('mount failure cannot hide static geometry', async () => {
  const controller = new DestructionCommitController();
  const token = requireToken(controller, 1, 'failure');
  const events: string[] = [];

  const pending = controller.enqueue({
    ...transaction(token, events),
    mount(): number {
      throw new Error('allocation rejected');
    },
  });

  const rejected = assert.rejects(pending, /allocation rejected/);

  assert.equal(controller.applyPendingForFrame(), false);
  controller.settle(false);

  await rejected;
  assert.deepEqual(events, []);
  assert.equal(controller.hasPending, false);
  controller.destroy();
});

test('partial mask failure restores recycled masks before retiring the mount', async () => {
  const controller = new DestructionCommitController();
  const token = requireToken(controller, 1, 'wall');
  const events: string[] = [];

  const pending = controller.enqueue({
    ...transaction(token, events),
    applyMask() {
      events.push('partial');
      throw new Error('mask failed');
    },
  });

  const rejected = assert.rejects(pending, /mask failed/);

  controller.applyPendingForFrame();
  await rejected;

  assert.deepEqual(events, ['mount:wall', 'partial', 'unmask:wall', 'unmount:wall']);

  assert.equal(controller.hasActiveFrameCommits, false);
  controller.destroy();
});

test('model invalidation cancels queued work and preserves other models', async () => {
  const controller = new DestructionCommitController();
  const events: string[] = [];
  const a = requireToken(controller, 1, 'a');
  const b = requireToken(controller, 2, 'b');

  const pa = controller.enqueue(transaction(a, events));
  const pb = controller.enqueue(transaction(b, events));

  controller.invalidate(1);
  assert.equal(await pa, null);

  controller.applyPendingForFrame();
  controller.settle(true);

  assert.equal(await pb, b.identity);
  assert.deepEqual(events, ['mount:b', 'mask:b', 'commit:b']);
  controller.destroy();
});

test('late asynchronous fracture replies cannot mount after model removal or clear', async () => {
  for (const global of [false, true]) {
    const controller = new DestructionCommitController();
    const events: string[] = [];
    const token = requireToken(controller, 7, 'late');

    let resume!: () => void;
    const worker = new Promise<void>((resolve) => {
      resume = resolve;
    });

    const result = (async () => {
      try {
        await worker;
        if (!controller.isTokenValid(token)) {
          return null;
        }
        return await controller.enqueue(transaction(token, events));
      } finally {
        controller.releaseToken(token);
      }
    })();

    controller.invalidate(global ? undefined : 7);
    resume();

    assert.equal(await result, null);
    assert.equal(controller.applyPendingForFrame(), false);
    assert.deepEqual(events, []);

    controller.destroy();
  }
});

test('destroy unwinds the active frame and cancels pending transactions', async () => {
  const controller = new DestructionCommitController();
  const events: string[] = [];
  const a = requireToken(controller, 1, 'a');
  const b = requireToken(controller, 2, 'b');

  const pa = controller.enqueue(transaction(a, events));
  controller.applyPendingForFrame();

  const pb = controller.enqueue(transaction(b, events));
  controller.destroy();

  assert.deepEqual(await Promise.all([pa, pb]), [null, null]);
  assert.deepEqual(events, ['mount:a', 'mask:a', 'unmask:a', 'unmount:a']);
  assert.equal(controller.hasPending, false);
  assert.equal(controller.hasActiveFrameCommits, false);

  controller.destroy();
});

test('rigid-body ABI sizes and unsigned slot packing match v1', () => {
  assert.equal(RIGID_BODY_ABI_VERSION, 1);
  assert.equal(RB_BODY_DESC_BYTES, 112);
  assert.equal(RB_BODY_DESC_ALIGN, 16);
  assert.equal(RB_POSE_OUT_BYTES, 32);
  assert.equal(RB_IMPACT_OUT_BYTES, 32);
  assert.equal(RB_IMPULSE_IN_BYTES, 32);
  assert.equal(RB_STATIC_SLOT, 4294967295);

  assert.equal(packSlotAndState(0x123456, 0x85), 0x85123456);
  assert.equal(packSlotAndState(0xffffffff, 0xff), 0xffffffff);
  assert.equal(unpackSlot(0x85123456), 0x123456);
  assert.equal(unpackStateBits(0x85123456), 0x85);
});

test('body descriptor writes all 28 words at a non-zero byte offset', () => {
  const buffer = new ArrayBuffer(160);
  const bytes = new Uint8Array(buffer);
  bytes.fill(0xa5);
  const view = new DataView(buffer);

  const body: RbBodyDesc = {
    slot: 9,
    flags: 7,
    shapeKind: 1,
    hullVertOffset: 16,
    hullVertCount: 24,
    mass: 5,
    restitution: 0.25,
    friction: 0.5,
    pos: [1, 2, 3],
    linearDamping: 0.125,
    quat: [0, 0, 0, 1],
    linVel: [4, 5, 6],
    angularDamping: 0.75,
    angVel: [7, 8, 9],
    collisionGroups: 0x8001fffe,
    halfExtents: [10, 11, 12],
  };

  writeRigidBodyDesc(view, 16, body);

  const expected = new Uint32Array([
    9, 7, 1, 16, 24, 0x40a00000, 0x3e800000, 0x3f000000, 0x3f800000, 0x40000000, 0x40400000, 0x3e000000, 0, 0,
    0, 0x3f800000, 0x40800000, 0x40a00000, 0x40c00000, 0x3f400000, 0x40e00000, 0x41000000, 0x41100000,
    0x8001fffe, 0x41200000, 0x41300000, 0x41400000, 0,
  ]);

  for (let i = 0; i < expected.length; i++) {
    assert.equal(view.getUint32(16 + i * 4, true), expected[i], `word ${i}`);
  }

  assert.equal(bytes[15], 0xa5);
  assert.equal(bytes[128], 0xa5);
});

test('pose and impact reads reuse caller-owned objects and vectors', () => {
  const view = new DataView(new ArrayBuffer(96));

  view.setFloat32(8, 1, true);
  view.setFloat32(12, 2, true);
  view.setFloat32(16, 3, true);
  view.setUint32(20, 0x05000023, true);
  view.setFloat32(24, 0.5, true);
  view.setFloat32(28, -0.5, true);
  view.setFloat32(32, 0.5, true);
  view.setFloat32(36, 0.5, true);

  const pose: RbPoseOut = {
    pos: [0, 0, 0],
    slotAndState: 0,
    quat: [0, 0, 0, 0],
  };

  const pos = pose.pos;
  const quat = pose.quat;

  assert.equal(readRigidBodyPose(view, 8, pose), pose);
  assert.equal(pose.pos, pos);
  assert.equal(pose.quat, quat);
  assert.deepEqual(pose.pos, [1, 2, 3]);
  assert.deepEqual(pose.quat, [0.5, -0.5, 0.5, 0.5]);
  assert.equal(unpackSlot(pose.slotAndState), 35);
  assert.equal(unpackStateBits(pose.slotAndState), 5);

  view.setUint32(48, 123, true);
  view.setUint32(52, RB_STATIC_SLOT, true);
  view.setFloat32(56, 75.5, true);
  view.setFloat32(60, 4.25, true);
  view.setFloat32(64, 12, true);
  view.setFloat32(68, 13, true);
  view.setFloat32(72, 14, true);
  view.setUint32(76, 3, true);

  const impact: RbImpactOut = {
    slotA: 0,
    slotB: 0,
    impulse: 0,
    closingSpeed: 0,
    point: [0, 0, 0],
    flags: 0,
  };

  const point = impact.point;
  assert.equal(readRigidBodyImpact(view, 48, impact), impact);
  assert.equal(impact.point, point);
  assert.equal(impact.slotA, 123);
  assert.equal(impact.slotB, RB_STATIC_SLOT);
  assert.equal(impact.impulse, 75.5);
  assert.equal(impact.closingSpeed, 4.25);
  assert.deepEqual(impact.point, [12, 13, 14]);
  assert.equal(impact.flags, 3);
});

test('impulse layout preserves adjacent records', () => {
  const view = new DataView(new ArrayBuffer(80));
  view.setUint32(12, 0xdeadbeef, true);
  view.setUint32(48, 0xcafebabe, true);

  writeRigidBodyImpulse(view, 16, {
    slot: 31,
    flags: 3,
    linear: [1, -2, 3],
    angular: [-4, 5, -6],
  });

  assert.equal(view.getUint32(16, true), 31);
  assert.equal(view.getUint32(20, true), 3);
  assert.equal(view.getFloat32(24, true), 1);
  assert.equal(view.getFloat32(28, true), -2);
  assert.equal(view.getFloat32(32, true), 3);
  assert.equal(view.getFloat32(36, true), -4);
  assert.equal(view.getFloat32(40, true), 5);
  assert.equal(view.getFloat32(44, true), -6);
  assert.equal(view.getUint32(12, true), 0xdeadbeef);
  assert.equal(view.getUint32(48, true), 0xcafebabe);
});

test('Nanite style record keeps destruction and user hidden flags independent', async (t) => {
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(fixture.close);

  const pool = new NaniteFeatureStylePool(fixture.backend, new OutlineGroupRegistry());
  const record = pool.allocateStyleRecord();

  function flags(): number {
    pool.flush();
    const native = pool.buffer as unknown as { bytes: ArrayBuffer };
    return new Uint32Array(native.bytes)[record + 8]!;
  }

  pool.writeStyleRecord(record, { destroyed: true, color: [1, 0, 0] }, 0, 1);
  assert.equal(flags() & NANITE_STYLE_FLAG_DESTROYED, 512);
  assert.equal(flags() & NANITE_STYLE_FLAG_HIDDEN, 0);
  assert.notEqual(flags() & NANITE_STYLE_FLAG_HAS_COLOR, 0);

  pool.writeStyleRecord(record, { destroyed: true, show: false }, 0, 2);
  assert.equal(flags() & 513, 513);

  pool.writeStyleRecord(record, { show: false }, 0, 3);
  assert.equal(flags() & 513, 1);

  pool.writeStyleRecord(record, {}, 0, 4);
  assert.equal(flags() & 513, 0);

  pool.freeStyleRecord(record);
  pool.destroy();
});

test('Nanite component destruction survives model style clear', async (t) => {
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(fixture.close);

  const pool = new NaniteFeatureStylePool(fixture.backend, new OutlineGroupRegistry());
  let visible = true;

  const controller = new NaniteStyleController(
    pool,
    {} as never,
    {
      setInstanceVisible(_handle: unknown, value: boolean) {
        visible = value;
      },
      setInstanceStyleState() {},
    } as never,
    {} as never,
    () => 1,
    () => {}
  );

  controller.registerTile({
    modelId: 9,
    featureDescriptor: undefined,
    components: [
      {
        component: 0,
        geometry: 0,
        modelMatrix: Matrix4.clone(Matrix4.IDENTITY),
        baseBlend: false,
        baseAlpha: 1,
        getActiveInstance: () => ({}) as never,
      },
    ],
    isVisible: () => true,
    getResidentPagesForGeometry: () => [],
  });

  const target = { kind: 'component', modelId: 9, component: 0 } as const;
  const prepared = await controller.prepareDestructionMasks(9, [target]);
  assert.ok(prepared);
  assert.equal(visible, true);

  controller.applyPreparedDestructionMasks(prepared, true);
  assert.equal(visible, false);

  await controller.applyEntries(9, [{ target, style: { show: true, alpha: 0.5 } }]);
  assert.equal(visible, false);

  await controller.clearModel(9);
  assert.equal(visible, false);

  await controller.applyEntries(9, [{ target, style: { show: false } }]);
  controller.clearDestructionMasks(9);
  assert.equal(visible, false);

  await controller.clearModel(9);
  assert.equal(visible, true);

  controller.releasePreparedDestructionMasks(prepared);
  controller.unregisterTile(9);
  pool.destroy();
});

function makeDraw(): GltfStyledDrawHost {
  return {
    data: {
      geometry: 0,
      sourceNode: 1,
      sourceMesh: 2,
      sourcePrimitive: 0,
      matrix: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      color: [0.5, 0.5, 0.5, 1],
      doubleSided: false,
    },
    geometry: {
      positions: {} as GPUBuffer,
      indexFormat: 'uint16',
      cpuIndices: new Uint16Array([0, 1, 2, 3, 4, 5]),
      featureIds: new Uint32Array([7, 7, 7, 8, 8, 8]),
    },
    projectionSlot: {} as never,
    projectionValues: { mvp: new Float64Array(16) },
    projectionRevision: { value: 0 },
    command: {
      pipeline: {} as GPURenderPipeline,
      bindings: {} as never,
      positions: {} as GPUBuffer,
      indices: {} as GPUBuffer,
      indexFormat: 'uint16',
      indexCount: 6,
    },
    values: {
      color: [0.5, 0.5, 0.5, 1],
      anchorHigh: [0, 0, 0, 0],
      anchorLow: [0, 0, 0, 0],
    },
    uniformRevision: { value: 0 },
    mirrored: false,
    materialToken: {},
  };
}

test('glTF destruction preserves user visibility and color through both clear paths', async (t) => {
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(fixture.close);

  const styles = new GltfStyleController(fixture.backend, new OutlineGroupRegistry());
  const draw = makeDraw();
  const target: NormalizedModelStyleTarget = {
    kind: 'primitive',
    modelId: 1,
    sourcePrimitive: 0,
  };

  styles.applyLogicalEntries(1, [{ target, style: { show: false, color: [1, 0, 0], alpha: 0.5 } }]);

  await styles.syncModelDraws(1, [draw], undefined, undefined, undefined, 'presentation', 1);
  assert.equal(draw.styleHidden, true);

  styles.prepareDestructionDraws(1, [draw]);
  styles.setDestructionMasks(1, [target], true);
  styles.setDestructionMasks(1, [target], false);
  assert.equal(draw.styleHidden, true);
  assert.deepEqual(draw.values.color, [1, 0, 0, 0.5]);

  styles.setDestructionMasks(1, [target], true);
  styles.clearLogical(1);
  await styles.syncModelDraws(1, [draw], undefined, undefined, undefined, 'presentation', 1);
  assert.equal(draw.styleHidden, true);

  styles.clearDestructionMasks(1);
  assert.equal(draw.styleHidden, false);

  styles.removeModel(1);
  styles.destroy();
});

test('glTF feature masking changes only matching triangles and restores original indices', async (t) => {
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(fixture.close);

  const styles = new GltfStyleController(fixture.backend, new OutlineGroupRegistry());
  const draw = makeDraw();
  const original = draw.geometry.cpuIndices!.slice();
  const target = { kind: 'feature', modelId: 1, featureId: 7 } as const;

  styles.prepareDestructionDraws(1, [draw]);
  assert.equal(draw.destructionIndices, undefined);

  styles.setDestructionMasks(1, [target], true);
  assert.ok(draw.destructionIndices);

  const native = draw.destructionIndices as unknown as { bytes: ArrayBuffer };
  assert.deepEqual(Array.from(new Uint16Array(native.bytes, 0, 6)), [0, 0, 0, 3, 4, 5]);

  styles.clearLogical(1);
  await styles.syncModelDraws(1, [draw], undefined, undefined, undefined, 'presentation', 1);

  assert.deepEqual(Array.from(new Uint16Array(native.bytes, 0, 6)), [0, 0, 0, 3, 4, 5]);

  styles.clearDestructionMasks(1);
  assert.equal(draw.destructionIndices, undefined);
  assert.deepEqual(draw.geometry.cpuIndices, original);

  styles.removeModel(1);
  styles.destroy();
});

function makeMount(): FractureMountDescriptor {
  const pkg = fractureTriangleMesh({
    positions: new Float32Array([
      -1, -1, -1, 1, -1, -1, 1, 1, -1, -1, 1, -1, -1, -1, 1, 1, -1, 1, 1, 1, 1, -1, 1, 1,
    ]),
    indices: new Uint32Array([
      0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 2, 3, 7, 2, 7, 6, 0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6,
      5,
    ]),
    translucent: false,
    options: readFeatureFractureOptions({ pieceCount: 8, seed: 101 }),
  });

  return {
    modelId: 1,
    hitKind: 'gltf',
    hiddenTarget: { kind: 'primitive', modelId: 1, sourcePrimitive: 0 },
    fractureLevel: 1,
    translucent: false,
    exteriorColor: [1, 1, 1, 1],
    interiorColor: [0.5, 0.5, 0.5, 1],
    worldMatrix: Matrix4.clone(Matrix4.IDENTITY),
    upLocal: [0, 0, 1],
    groundLevelLocal: -10,
    gravity: 9.81,
    pkg,
  };
}

test('transactional secondary fracture restores the exact parent and active counts', async (t) => {
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 128 * 1024 * 1024, maximumBackings: 128 },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(fixture.close);

  const device = fixture.backend.device as unknown as Record<string, unknown>;
  device.createComputePipeline = () => ({});
  device.createRenderPipeline = () => ({});

  const runtime = new FeatureFractureRuntime(fixture.backend);
  const desc = makeMount();
  const first = runtime.mountFracture(desc);
  const source = runtime.getPieceSecondarySource(0);

  assert.ok(source);
  assert.equal(source.fractureId, first.fractureId);

  const before = runtime.inspect();
  const secondary = runtime.mountFracture(
    {
      ...desc,
      hitKind: 'fracture',
      hiddenTarget: undefined,
      parentPieceGlobalIndex: 0,
      fractureLevel: 2,
    },
    true
  );

  assert.ok(secondary.rollbackHandle);
  assert.equal(runtime.getPieceSecondarySource(0)?.fractureId === first.fractureId, false);

  runtime.rollbackMountedFracture(secondary.rollbackHandle);

  const restored = runtime.getPieceSecondarySource(0);
  assert.ok(restored);
  assert.equal(restored.fractureId, first.fractureId);
  assert.equal(restored.localIndices, source.localIndices);
  assert.equal(restored.localPositions, source.localPositions);
  assert.deepEqual(runtime.inspect(), before);

  runtime.clear();
  runtime.destroy();
});
