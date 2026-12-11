import test from 'node:test';
import assert from 'node:assert/strict';
import { NativeGeometryPool } from '../../src/render/features/virtualGeometry/NativeGeometryPool.js';
import { createNativeGeometryBackingFixture } from './nativeGeometryBackingFixture.js';

test('two physical BANKs share one Manager budget and paired slots retain distinct buffer identities', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 224, maximumBackings: 6 },
  });
  t.after(n.close);
  const pool = NativeGeometryPool.create(n.backend, 4, 4, 4, 2);
  assert.equal(pool.banks.length, 2);
  assert.equal(pool.banks[0]!.positions, pool.positions);
  assert.notEqual(pool.banks[0]!.positions, pool.banks[1]!.positions);
  assert.equal(n.stats().backingBytes, 224);
  assert.equal(n.stats().backingCount, 6);
  const owner = { retireNativePage(_page: number) {} };
  const a = pool.reserve(owner, 0, 3, 3);
  const b = pool.reserve(owner, 1, 3, 3);
  assert.equal(pool.state.bank[a], 0);
  assert.equal(pool.state.bank[b], 1);
  assert.equal(n.creates, 6);
  pool.unpin(a);
  pool.unpin(b);
  pool.release(a);
  pool.release(b);
  pool.destroy();
  assert.equal(n.stats().backingBytes, 0);
  assert.equal(n.released.length, 6);
});

test('stream growth waits for a complete BANK of backing slots and wakes when draw metadata retires', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 1024, maximumBackings: 6 },
  });
  t.after(n.close);
  const pool = NativeGeometryPool.create(n.backend, 4, 4, 4, 2, 1);
  const owner = { retireNativePage(_page: number) {} };
  const root = pool.reserve(owner, 0, 4, 4);
  const manager = n.backend.buffers!;
  const draw = manager.tryCreateBacking({ size: 16, usage: GPUBufferUsage.COPY_SRC });
  assert.ok('resource' in draw);
  const extents = [{ page: 1, vertices: 4, indices: 4, compactIndices: 4 }];
  assert.equal(pool.reserve(owner, 1, 4, 4), -1);
  assert.equal(pool.reserveAvailableGroup(owner, extents), undefined);
  assert.equal(n.creates, 4);
  const revision = pool.capacityRevision;
  pool.notifyFrameSubmitted();
  assert.equal(pool.capacityRevision, revision);
  manager.releaseBacking(draw);
  pool.notifyFrameSubmitted();
  assert.ok(pool.capacityRevision > revision);
  const slots = pool.reserveAvailableGroup(owner, extents)!;
  assert.equal(pool.banks.length, 2);
  assert.equal(pool.state.bank[root], 0);
  for (const slot of [root, ...slots]) {
    pool.unpin(slot);
    pool.release(slot);
  }
  pool.destroy();
});

test('a later BANK native creation failure retires all parents admitted by the same pool request', async () => {
  for (const failAt of [4, 6]) {
    const n = await createNativeGeometryBackingFixture({
      managerOptions: { budgetBytes: 224, maximumBackings: 6 },
      failAt,
    });
    try {
      assert.throws(
        () => NativeGeometryPool.create(n.backend, 4, 4, 4, 2),
        (error) => error === n.state.nativeFailure
      );
      assert.equal(n.stats().backingCount, 0);
      assert.equal(n.stats().pendingCreateCount, 0);
      assert.equal(n.released.length, failAt - 1);
    } finally {
      n.close();
    }
  }
});
/**
 * @private
 * @param failAt Native allocation fault position.
 * @returns Real Backend/Manager/Registry and native-only observations.
 */
function _native(failAt = 0) {
  return createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 1048576, maximumBackings: 16 },
    failAt,
  });
}
test('shared storage revokes the actual unpinned owner before reusing physical addresses', async (t) => {
  const native = await _native();
  t.after(native.close);
  const pool = NativeGeometryPool.create(native.backend, 100, 100, 4);
  const revoked: number[] = [];
  const owner = {
    retireNativePage(page: number) {
      revoked.push(page);
    },
  };
  const a = pool.reserve(owner, 7, 30, 30);
  pool.unpin(a);
  const b = pool.reserve(owner, 9, 80, 80);
  assert.equal(b, a);
  assert.deepEqual(revoked, [7]);
  assert.equal(pool.state.vertexBase[b], 0);
  assert.equal(pool.state.generation[b], 2);
  assert.equal(pool.release(b), false);
  assert.throws(() => pool.destroy(), /BANKs must retire/);
  pool.unpin(b);
  assert.equal(pool.release(b), true);
  pool.destroy();
  await Promise.resolve();
  assert.equal(native.released.length, 3);
  assert.deepEqual(revoked, [7, 9]);
});
test('capacity notifications coalesce actual releases and stop after pool shutdown', async (t) => {
  const native = await _native();
  t.after(native.close);
  const pool = NativeGeometryPool.create(native.backend, 100, 100, 4);
  const owner = { retireNativePage(_page: number) {} };
  const a = pool.reserve(owner, 0, 40, 40);
  const b = pool.reserve(owner, 1, 40, 40);
  let notifications = 0;
  const listener = () => {
    notifications++;
  };
  pool.addCapacityListener(listener);
  assert.equal(pool.reserve(owner, 2, 30, 30), -1);
  assert.equal(notifications, 0);
  pool.unpin(a);
  pool.release(a);
  await Promise.resolve();
  assert.equal(notifications, 1);
  pool.removeCapacityListener(listener);
  pool.unpin(b);
  pool.release(b);
  pool.destroy();
  await Promise.resolve();
  assert.equal(notifications, 1);
  assert.equal(pool.state.usedVertices, 0);
  assert.equal(pool.state.usedIndices, 0);
});

test('a detail group that cannot fit leaves existing pages and all free extents untouched', async (t) => {
  const native = await _native();
  t.after(native.close);
  const pool = NativeGeometryPool.create(native.backend, 100, 100, 4);
  const retired: number[] = [];
  const owner = { retireNativePage: (page: number) => retired.push(page) };
  const resident = pool.reserve(owner, 0, 40, 40);
  pool.unpin(resident);
  const revision = pool.capacityRevision;
  const first = { page: 1, vertices: 30, indices: 30, compactIndices: 30 };
  const second = { page: 2, vertices: 30, indices: 40, compactIndices: 40 };

  assert.equal(pool.reserveAvailableGroup(owner, [first, second]), undefined);
  assert.deepEqual(retired, []);
  assert.equal(pool.capacityRevision, revision);
  assert.deepEqual([pool.state.usedVertices, pool.state.usedIndices], [40, 40]);
  assert.equal(pool.release(resident), true);

  const slots = pool.reserveAvailableGroup(owner, [first, second])!;
  assert.equal(slots.length, 2);
  assert.deepEqual([pool.state.usedVertices, pool.state.usedIndices], [60, 70]);
  for (const slot of slots) {
    assert.equal(pool.release(slot), false);
    pool.unpin(slot);
    assert.equal(pool.release(slot), true);
  }
  assert.deepEqual(retired, [0, 1, 2]);
  pool.destroy();
});

test('group pressure evicts only after the paired extents fit and preserves existing group dependencies', async (t) => {
  const native = await _native();
  t.after(native.close);
  const pool = NativeGeometryPool.create(native.backend, 100, 100, 5);
  const retired: number[] = [];
  const owner = { retireNativePage: (page: number) => retired.push(page) };
  const dependency = pool.reserve(owner, 0, 20, 20);
  pool.unpin(dependency);
  const cold = pool.reserve(owner, 1, 40, 40);
  pool.unpin(cold);
  const pinned = pool.reserve(owner, 2, 30, 30);
  const revision = pool.capacityRevision;

  const extent = (page: number, count: number) => ({
    page,
    vertices: count,
    indices: count,
    compactIndices: count,
  });
  assert.equal(pool.reserveAvailableGroup(owner, [extent(3, 41)], [dependency]), undefined);
  assert.deepEqual(retired, []);
  assert.equal(pool.capacityRevision, revision);
  assert.deepEqual([pool.state.usedVertices, pool.state.usedIndices], [90, 90]);

  const slots = pool.reserveAvailableGroup(owner, [extent(3, 20), extent(4, 20)], [dependency])!;
  assert.deepEqual(retired, [1]);
  assert.deepEqual(
    Array.from(slots, (slot) => pool.state.vertexBase[slot]),
    [20, 40]
  );
  assert.equal(pool.state.pins[pinned], 1);
  assert.equal(pool.state.vertexBase[dependency], 0);
  for (const slot of [pinned, ...slots]) {
    pool.unpin(slot);
    assert.equal(pool.release(slot), true);
  }
  assert.equal(pool.release(dependency), true);
  pool.destroy();
});

test('a blocked reservation resumes on fresh capacity, and a canceled wait detaches', async (t) => {
  const native = await _native();
  t.after(native.close);
  const pool = NativeGeometryPool.create(native.backend, 100, 100, 3);
  const owner = { retireNativePage(_page: number) {} };
  const first = pool.reserve(owner, 0, 60, 60);
  const spare = pool.reserve(owner, 1, 10, 10);
  pool.unpin(spare);
  assert.equal(pool.reserve(owner, 2, 50, 50), -1);
  const blockedRevision = pool.capacityRevision;
  const controller = new AbortController();
  let resumed = false;
  const ready = pool.waitForCapacityChange(blockedRevision, controller.signal).then(() => {
    resumed = true;
  });
  await Promise.resolve();
  assert.equal(resumed, false, 'The queued eviction from the failed attempt must not wake the wait.');
  pool.unpin(first);
  await ready;
  const root = pool.reserve(owner, 2, 50, 50);
  assert.notEqual(root, -1);
  await pool.waitForCapacityChange(blockedRevision, controller.signal);

  const canceled = pool.waitForCapacityChange(pool.capacityRevision, controller.signal);
  controller.abort(new Error('outside view'));
  await assert.rejects(canceled, (error) => error === controller.signal.reason);
  pool.unpin(root);
  assert.equal(pool.release(root), true);
  pool.destroy();
  assert.equal(native.stats().backingBytes, 0);
});
test('physical parent creation rolls back partial allocation and enforces the explicit byte cap', async (t) => {
  const native = await _native(2);
  t.after(native.close);
  assert.throws(() => NativeGeometryPool.create(native.backend, 100, 100), /native allocation failure/);
  assert.equal(native.released.length, 1);
  assert.throws(() => NativeGeometryPool.create(native.backend, 2000000, 100), /32MiB/);
  assert.equal(native.stats().budgetChargedBytes, 0);
  assert.equal(native.backend.resources.resourceCount, 0);
});

test('three exact-size backing identities are charged once while stable paired allocation creates nothing', async (t) => {
  const n = await _native();
  t.after(n.close);
  const pool = NativeGeometryPool.create(n.backend, 4, 4, 4);
  const owner = { retireNativePage(_page: number) {} };
  assert.deepEqual(n.descriptors, [
    { label: 'native resident pool positions', size: 48, usage: 164 },
    { label: 'native resident pool normals', size: 48, usage: 164 },
    { label: 'native resident pool indices', size: 16, usage: 148 },
  ]);
  assert.equal(n.stats().backingBytes, 112);
  assert.equal(n.stats().backingCount, 3);
  assert.equal(n.stats().pendingCreateCount, 0);
  for (const [i, b] of [pool.positions, pool.normals, pool.indices].entries()) {
    assert.equal(b, n.buffers[i] as unknown as GPUBuffer);
    assert.equal(n.backend.resources.get(b)!.resource, b);
  }
  const baseline = { creates: n.creates, bindings: n.state.bindings, submits: n.state.submits };
  for (let i = 0; i < 8; i++) {
    const slot = pool.reserve(owner, i, 2, 2);
    assert.notEqual(slot, -1);
    pool.unpin(slot);
    assert.equal(pool.release(slot), true);
  }
  assert.deepEqual({ creates: n.creates, bindings: n.state.bindings, submits: n.state.submits }, baseline);
  pool.destroy();
  pool.destroy();
  assert.equal(n.stats().backingBytes, 0);
  assert.equal(n.stats().backingCount, 0);
  assert.equal(n.released.length, 3);
});

test('creation requires the explicit same-Backend Manager and rejects an invalidated device without native work', async (t) => {
  const n = await createNativeGeometryBackingFixture();
  t.after(n.close);
  assert.throws(() => NativeGeometryPool.create(n.backend, 4, 4), /initialized Backend buffer manager/);
  assert.equal(n.creates, 0);
  n.backend.initializeBufferManager({ budgetBytes: 1024, maximumBackings: 8 });
  const pool = NativeGeometryPool.create(n.backend, 4, 4);
  const creates = n.creates;
  n.backend.invalidateDevice();
  assert.throws(() => NativeGeometryPool.create(n.backend, 4, 4), /inactive/);
  assert.equal(n.creates, creates);
  pool.destroy();
  assert.equal(n.stats().backingBytes, 0);
  assert.equal(n.stats().active, false);
});

test('budget rejection at each parent rolls back only this pool and reports the exact admission reason', async () => {
  for (const [stage, budgetBytes] of [
    [1, 55],
    [2, 103],
    [3, 119],
  ] as const) {
    const n = await createNativeGeometryBackingFixture({
      managerOptions: { budgetBytes, maximumBackings: 8 },
    });
    try {
      const other = n.backend.buffers!.tryCreateBacking({ size: 8, usage: GPUBufferUsage.COPY_SRC });
      assert.ok('resource' in other);
      const identity = other.resource.resource!;
      assert.throws(
        () => NativeGeometryPool.create(n.backend, 4, 4),
        (error: unknown) => {
          assert.ok(error instanceof RangeError);
          assert.match(error.message, /budget-exhausted/);
          assert.equal((error.cause as { reason: string }).reason, 'budget-exhausted');
          assert.match(error.message, new RegExp(['positions', 'normals', 'indices'][stage - 1]!));
          return true;
        }
      );
      assert.equal(n.creates, stage);
      assert.equal(n.released.length, stage - 1);
      assert.equal(n.stats().backingBytes, 8);
      assert.equal(n.stats().backingCount, 1);
      assert.equal(n.stats().pendingCreateCount, 0);
      assert.equal(n.backend.resources.get(identity), other.resource);
      assert.equal(other.resource.live, true);
      n.backend.buffers!.releaseBacking(other);
      assert.equal(n.stats().backingBytes, 0);
    } finally {
      n.close();
    }
  }
});

test('metadata rejection at each parent leaves foreign backing and the Manager record budget intact', async () => {
  for (const stage of [1, 2, 3]) {
    const n = await createNativeGeometryBackingFixture({
      managerOptions: { budgetBytes: 1024, maximumBackings: stage },
    });
    try {
      const other = n.backend.buffers!.tryCreateBacking({ size: 8, usage: GPUBufferUsage.COPY_SRC });
      assert.ok('resource' in other);
      assert.throws(() => NativeGeometryPool.create(n.backend, 4, 4), /metadata-exhausted/);
      assert.equal(n.creates, stage);
      assert.equal(n.released.length, stage - 1);
      assert.equal(n.stats().backingBytes, 8);
      assert.equal(n.stats().backingCount, 1);
      assert.equal(other.resource.live, true);
      n.backend.buffers!.releaseBacking(other);
    } finally {
      n.close();
    }
  }
});

test('device-sized backing rejection preserves its failure context and retires earlier streams', async () => {
  for (const [vertices, indices, maximumBytes, stage] of [
    [4, 4, 32, 1],
    [1, 4, 15, 3],
  ] as const) {
    const n = await createNativeGeometryBackingFixture({
      managerOptions: { budgetBytes: 1024, maximumBackings: 8 },
      maxBufferSize: maximumBytes,
    });
    try {
      assert.throws(
        () => NativeGeometryPool.create(n.backend, vertices, indices),
        (error: unknown) => {
          assert.ok(error instanceof RangeError);
          assert.match(error.message, /request-too-large/);
          assert.equal((error.cause as { maximumBytes: number }).maximumBytes, maximumBytes);
          return true;
        }
      );
      assert.equal(n.creates, stage - 1);
      assert.equal(n.released.length, stage - 1);
      assert.equal(n.stats().backingBytes, 0);
      assert.equal(n.stats().pendingCreateReservedBytes, 0);
    } finally {
      n.close();
    }
  }
});

test('second and third native allocation failures retain their identity and never release another owner', async () => {
  for (const stage of [2, 3]) {
    const n = await _native();
    try {
      const other = n.backend.buffers!.tryCreateBacking({ size: 8, usage: GPUBufferUsage.COPY_SRC });
      assert.ok('resource' in other);
      n.state.failAt = n.creates + stage;
      assert.throws(
        () => NativeGeometryPool.create(n.backend, 4, 4),
        (error) => error === n.state.nativeFailure
      );
      assert.equal(n.released.length, stage - 1);
      assert.equal(n.stats().backingBytes, 8);
      assert.equal(n.stats().pendingCreateCount, 0);
      assert.equal(other.resource.live, true);
      n.backend.buffers!.releaseBacking(other);
    } finally {
      n.close();
    }
  }
});

test('pool destruction inside the original encoder remains charged until its submit or abort settles', async () => {
  for (const submit of [false, true]) {
    const n = await createNativeGeometryBackingFixture({
      managerOptions: { budgetBytes: 112, maximumBackings: 3 },
    });
    try {
      const pool = NativeGeometryPool.create(n.backend, 4, 4);
      const references = [pool.positions, pool.normals, pool.indices].map((b) => n.backend.resources.get(b)!);
      n.backend.beginFrame();
      pool.destroy();
      assert.equal(n.released.length, 0);
      for (const reference of references) {
        assert.equal(reference.live, false);
        assert.equal(reference.resource, undefined);
      }
      assert.equal(n.stats().backingBytes, 112);
      assert.equal(n.stats().retiringBackingBytes, 112);
      assert.equal(n.stats().retiringBackingCount, 3);
      assert.throws(() => NativeGeometryPool.create(n.backend, 4, 4), /metadata-exhausted/);
      assert.equal(n.creates, 3);
      if (submit) {
        n.backend.endFrame();
      } else {
        n.backend.abortFrame();
      }
      assert.equal(n.stats().backingBytes, 0);
      assert.equal(n.stats().retiringBackingCount, 0);
      assert.equal(n.released.length, 3);
      assert.equal(n.state.submits, submit ? 1 : 0);
      pool.destroy();
      assert.equal(n.released.length, 3);
    } finally {
      n.close();
    }
  }
});

test('partial native rollback within the original encoder settles exactly once after submit or abort', async () => {
  for (const submit of [false, true]) {
    for (const stage of [2, 3]) {
      const n = await _native();
      try {
        const other = n.backend.buffers!.tryCreateBacking({ size: 8, usage: GPUBufferUsage.COPY_SRC });
        assert.ok('resource' in other);
        n.backend.beginFrame();
        n.state.failAt = n.creates + stage;
        assert.throws(
          () => NativeGeometryPool.create(n.backend, 4, 4),
          (error) => error === n.state.nativeFailure
        );
        assert.equal(n.released.length, 0);
        assert.equal(n.stats().backingBytes, 8 + (stage - 1) * 48);
        assert.equal(n.stats().retiringBackingCount, stage - 1);
        assert.equal(n.stats().pendingCreateReservedBytes, 0);
        assert.equal(other.resource.live, true);
        if (submit) {
          n.backend.endFrame();
        } else {
          n.backend.abortFrame();
        }
        assert.equal(n.released.length, stage - 1);
        assert.equal(n.stats().backingBytes, 8);
        assert.equal(n.stats().retiringBackingBytes, 0);
        assert.equal(n.stats().backingCount, 1);
        n.backend.buffers!.releaseBacking(other);
        assert.equal(n.stats().backingBytes, 0);
      } finally {
        n.close();
      }
    }
  }
});

test('partial budget and metadata rollback keeps the same original encoder and foreign owner', async () => {
  for (const submit of [false, true]) {
    for (const reason of ['budget-exhausted', 'metadata-exhausted'] as const) {
      for (const stage of [2, 3]) {
        const n = await createNativeGeometryBackingFixture({
          managerOptions: {
            budgetBytes: reason === 'budget-exhausted' ? (stage === 2 ? 103 : 119) : 1024,
            maximumBackings: reason === 'metadata-exhausted' ? stage : 8,
          },
        });
        try {
          const other = n.backend.buffers!.tryCreateBacking({ size: 8, usage: GPUBufferUsage.COPY_SRC });
          assert.ok('resource' in other);
          n.backend.beginFrame();
          const encoders = n.state.encoders;
          assert.throws(() => NativeGeometryPool.create(n.backend, 4, 4), new RegExp(reason));
          assert.equal(n.state.encoders, encoders);
          assert.equal(n.state.submits, 0);
          assert.equal(n.released.length, 0);
          assert.equal(n.stats().backingBytes, 8 + (stage - 1) * 48);
          assert.equal(n.stats().retiringBackingCount, stage - 1);
          assert.equal(other.resource.live, true);
          if (submit) {
            n.backend.endFrame();
          } else {
            n.backend.abortFrame();
          }
          assert.equal(n.stats().backingBytes, 8);
          assert.equal(n.stats().retiringBackingCount, 0);
          assert.equal(n.released.length, stage - 1);
          n.backend.buffers!.releaseBacking(other);
        } finally {
          n.close();
        }
      }
    }
  }
});

test('persistent view demand borrows just the BANKs needed by a fitting group', async (t) => {
  const native = await _native();
  t.after(native.close);
  const pool = NativeGeometryPool.create(native.backend, 4, 4, 8, 3, 1);
  pool.setBankAllowance(1);
  const owner = { retireNativePage() {} };
  const root = pool.reserve(owner, 0, 4, 4);
  const page = { page: 1, vertices: 4, indices: 4, compactIndices: 4 };
  assert.equal(pool.reserveAvailableGroup(owner, [page], []), undefined);
  let slots: number[] | undefined;
  const retry = () => {
    slots = pool.reserveAvailableGroup(owner, [page], [], true);
  };
  const obsolete = () => assert.fail('withdrawn view retried');
  pool.requestViewGrowth(retry);
  pool.requestViewGrowth(obsolete);
  pool.cancelViewGrowth(obsolete);
  native.backend.beginFrame();
  native.backend.endFrame();
  pool.notifyFrameSubmitted();
  await Promise.resolve();
  assert.equal(pool.banks.length, 1);
  pool.requestViewGrowth(retry);
  native.backend.beginFrame();
  native.backend.endFrame();
  pool.notifyFrameSubmitted();
  await Promise.resolve();
  assert.equal(pool.banks.length, 2);
  assert.equal(pool.state.availableBanks, 2);
  assert.equal(slots?.length, 1);
  assert.equal(pool.reserveAvailableGroup(owner, [page, page], [], true), undefined);
  assert.equal(pool.state.availableBanks, 2);
  assert.equal(pool.banks.length, 2);
  for (const slot of [root, ...slots!]) {
    pool.unpin(slot);
    pool.release(slot);
  }
  pool.destroy();
});

test('view growth combines one extra BANK with reclaim before borrowing a second BANK', async (t) => {
  const native = await _native();
  t.after(native.close);
  const pool = NativeGeometryPool.create(native.backend, 8, 8, 8, 3, 1);
  pool.setBankAllowance(1);
  const retired: number[] = [];
  const owner = { retireNativePage: (page: number) => retired.push(page) };
  const root = pool.reserve(owner, 0, 4, 4);
  const obsolete = pool.reserve(owner, 1, 4, 4);
  pool.unpin(obsolete);
  const group = [
    { page: 2, vertices: 8, indices: 8, compactIndices: 8 },
    { page: 3, vertices: 4, indices: 4, compactIndices: 4 },
  ];
  const slots = pool.reserveAvailableGroup(owner, group, [root], true)!;
  assert.equal(pool.banks.length, 2);
  assert.deepEqual(retired, [1]);
  for (const slot of [root, ...slots]) {
    pool.unpin(slot);
    pool.release(slot);
  }
  pool.destroy();
});

test('failed group growth rolls back new slots and partial BANKs without disturbing an installed owner', async (t) => {
  const native = await _native();
  t.after(native.close);
  const pool = NativeGeometryPool.create(native.backend, 4, 4, 8, 3, 1);
  const owner = { retireNativePage() {} };
  const root = pool.reserve(owner, 0, 4, 4);
  pool.setBankAllowance(1);
  native.state.failAt = native.creates + 4;
  const pages = [1, 2].map((page) => ({ page, vertices: 4, indices: 4, compactIndices: 4 }));
  assert.throws(
    () => pool.reserveAvailableGroup(owner, pages, [], true),
    (error) => error === native.state.nativeFailure
  );
  assert.equal(pool.banks.length, 1);
  assert.equal(pool.state.availableBanks, 1);
  assert.equal(pool.state.usedVertices, 4);
  assert.equal(native.stats().backingCount, 3);
  const retry = pool.reserveAvailableGroup(owner, pages, [], true)!;
  assert.equal(pool.banks.length, 3);
  for (const slot of [root, ...retry]) {
    pool.unpin(slot);
    pool.release(slot);
  }
  pool.destroy();
});
