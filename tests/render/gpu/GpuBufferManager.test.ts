import test from 'node:test';
import assert from 'node:assert/strict';
import { GpuBufferManager } from '../../../src/render/gpu/buffers/GpuBufferManager.js';
import type {
  GpuBufferManagerOptions,
  GpuBufferManagerStatistics,
  ManagedBufferBacking,
} from '../../../src/render/gpu/buffers/GpuBufferManager.js';
import { GpuResourceRegistry } from '../../../src/render/gpu/GpuResourceRegistry.js';

/**
 * @private Supply a minimal native factory port for creation-boundary unit checks only.
 * Backend integration tests separately execute the real retirement/transaction implementation.
 * @param options Explicit manager limits.
 * @param maxBufferSize Simulated actual device limit; no large native memory is allocated.
 * @returns Manager, real Registry, native call observations/fault seam and global restoration.
 */
function _fixture(
  options: GpuBufferManagerOptions = { budgetBytes: 256, maximumBackings: 8 },
  maxBufferSize = 128
) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'GPUBufferUsage');
  Object.defineProperty(globalThis, 'GPUBufferUsage', {
    configurable: true,
    value: {
      MAP_READ: 1,
      MAP_WRITE: 2,
      COPY_SRC: 4,
      COPY_DST: 8,
      INDEX: 16,
      VERTEX: 32,
      UNIFORM: 64,
      STORAGE: 128,
      INDIRECT: 256,
      QUERY_RESOLVE: 512,
    },
  });
  const descriptors: GPUBufferDescriptor[] = [];
  const released: GPUBuffer[] = [];
  const owner = {
    device: {
      limits: { maxBufferSize, maxStorageBufferBindingSize: 64, minStorageBufferOffsetAlignment: 16 },
    },
    deviceGeneration: 7,
    resources: new GpuResourceRegistry(7),
    attempts: 0,
    beforeCreate: undefined as ((descriptor: GPUBufferDescriptor) => void) | undefined,
    /** Register a tiny identity only; the production manager performs all admission/accounting. */
    createBufferResource(descriptor: GPUBufferDescriptor): GPUBuffer {
      this.attempts++;
      this.beforeCreate?.(descriptor);
      const buffer = { size: descriptor.size } as GPUBuffer;
      this.resources.registerBuffer(buffer, descriptor.size, descriptor.usage);
      descriptors.push(descriptor);
      return buffer;
    },
    /** Observe manager forwarding only; no copy of Backend retirement runs in this unit port. */
    releaseBufferResource(buffer: GPUBuffer): void {
      released.push(buffer);
    },
  };
  const manager = new GpuBufferManager(owner, options);
  return {
    manager,
    owner,
    descriptors,
    released,
    /** Restore this test's native usage constants. */
    close(): void {
      if (previous === undefined) {
        Reflect.deleteProperty(globalThis, 'GPUBufferUsage');
      } else {
        Object.defineProperty(globalThis, 'GPUBufferUsage', previous);
      }
    },
  };
}

/**
 * @private Read all production accounting fields through the caller-owned result API.
 * @param manager Actual manager under test.
 * @returns A test snapshot of its byte/count/device statistics.
 */
function _stats(manager: GpuBufferManager): GpuBufferManagerStatistics {
  const target = {
    budgetBytes: -1,
    backingBytes: -1,
    pendingCreateReservedBytes: -1,
    budgetChargedBytes: -1,
    retiringBackingBytes: -1,
    backingCount: -1,
    pendingCreateCount: -1,
    retiringBackingCount: -1,
    peakBudgetChargedBytes: -1,
    deviceGeneration: -1,
    active: false,
  };
  manager.readStatsInto(target);
  return target;
}

/**
 * @private Require successful creation without substituting for any production algorithm.
 * @param manager Actual manager.
 * @param descriptor Exact native creation request.
 * @returns The stable handle and its existing Registry resource identity.
 */
function _create(manager: GpuBufferManager, descriptor: GPUBufferDescriptor): ManagedBufferBacking {
  const result = manager.tryCreateBacking(descriptor);
  assert.ok('resource' in result, JSON.stringify(result));
  return result;
}

/** Validate explicit configuration once, including the maximum supported metadata bound. */
test('manager admits explicit safe budgets and backing bounds without native creation', () => {
  const f = _fixture();
  try {
    assert.deepEqual(_stats(f.manager), {
      budgetBytes: 256,
      backingBytes: 0,
      pendingCreateReservedBytes: 0,
      budgetChargedBytes: 0,
      retiringBackingBytes: 0,
      backingCount: 0,
      pendingCreateCount: 0,
      retiringBackingCount: 0,
      peakBudgetChargedBytes: 0,
      deviceGeneration: 7,
      active: true,
    });
    for (const value of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(
        () => new GpuBufferManager(f.owner, { budgetBytes: value, maximumBackings: 1 }),
        RangeError
      );
    }
    for (const value of [0, -1, 1.5, 4097, NaN, Infinity]) {
      assert.throws(
        () => new GpuBufferManager(f.owner, { budgetBytes: 1, maximumBackings: value }),
        RangeError
      );
    }
    assert.throws(
      () =>
        new GpuBufferManager(f.owner, {
          budgetBytes: '4',
          maximumBackings: 1,
        } as unknown as GpuBufferManagerOptions),
      TypeError
    );
    assert.throws(
      () =>
        new GpuBufferManager(f.owner, {
          budgetBytes: 4,
          maximumBackings: undefined,
        } as unknown as GpuBufferManagerOptions),
      TypeError
    );
    const maximum = new GpuBufferManager(f.owner, {
      budgetBytes: Number.MAX_SAFE_INTEGER,
      maximumBackings: 4096,
    });
    assert.equal(maximum.maximumBackings, 4096);
    assert.equal(maximum.budgetBytes, Number.MAX_SAFE_INTEGER);
    assert.equal(f.owner.attempts, 0);
  } finally {
    f.close();
  }
});

/** Admit legal usage layouts and exact unrounded byte sizes while preserving Registry identity. */
test('manager captures legal descriptor fields and returns stable existing Registry references', () => {
  const f = _fixture({ budgetBytes: 256, maximumBackings: 20 });
  try {
    for (const usage of [1, 9, 2, 6, 4, 8, 16, 32, 64, 128, 256, 512, 1020]) {
      const backing = _create(f.manager, { size: 3, usage, label: `usage ${usage}` });
      assert.ok(Object.isFrozen(backing));
      assert.equal(backing.resource, f.owner.resources.get(backing.resource.resource!));
      assert.equal(backing.resource.byteLength, 3);
      assert.equal(backing.resource.usage, usage);
      assert.equal(backing.resource.deviceGeneration, 7);
      assert.equal(backing.resource.live, true);
    }
    _create(f.manager, { size: 4, usage: 32, mappedAtCreation: true, label: 'mapped' });
    _create(f.manager, { size: 3, usage: 32, mappedAtCreation: false });
    assert.deepEqual(f.descriptors.at(-2), { size: 4, usage: 32, mappedAtCreation: true, label: 'mapped' });
    assert.equal(_stats(f.manager).backingBytes, 46);
  } finally {
    f.close();
  }
});

/** Classify malformed descriptor fields before native allocation or budget mutation. */
test('descriptor type errors and range errors remain distinct and leave accounting unchanged', () => {
  const f = _fixture();
  try {
    const before = _stats(f.manager);
    for (const descriptor of [
      null,
      undefined,
      {},
      { size: '4', usage: 128 },
      { size: 4, usage: '128' },
      { size: 4, usage: 128, mappedAtCreation: 1 },
      { size: 4, usage: 128, label: 1 },
    ]) {
      assert.throws(
        () => f.manager.tryCreateBacking(descriptor as unknown as GPUBufferDescriptor),
        TypeError
      );
    }
    for (const size of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => f.manager.tryCreateBacking({ size, usage: 128 }), RangeError);
    }
    for (const usage of [0, -1, 1.5, NaN, Infinity, 1024, 2 ** 32, 3, 5, 10, 129, 130]) {
      assert.throws(() => f.manager.tryCreateBacking({ size: 4, usage }), RangeError);
    }
    assert.throws(
      () => f.manager.tryCreateBacking({ size: 3, usage: 128, mappedAtCreation: true }),
      RangeError
    );
    assert.deepEqual(_stats(f.manager), before);
    assert.equal(f.owner.attempts, 0);
  } finally {
    f.close();
  }
});

/** Capacity failures have defined priority and never reach the native factory. */
test('device limit precedes metadata exhaustion which precedes remaining budget', () => {
  const f = _fixture({ budgetBytes: 24, maximumBackings: 2 }, 64);
  try {
    _create(f.manager, { size: 12, usage: 128 });
    _create(f.manager, { size: 12, usage: 128 });
    const before = _stats(f.manager);
    assert.deepEqual(f.manager.tryCreateBacking({ size: 65, usage: 128 }), {
      reason: 'request-too-large',
      requestedBytes: 65,
      maximumBytes: 64,
    });
    assert.deepEqual(f.manager.tryCreateBacking({ size: 1, usage: 128 }), {
      reason: 'metadata-exhausted',
      maximumBackings: 2,
    });
    assert.deepEqual(_stats(f.manager), before);
    assert.equal(f.owner.attempts, 2);
  } finally {
    f.close();
  }
  const g = _fixture({ budgetBytes: 20, maximumBackings: 3 }, 64);
  try {
    _create(g.manager, { size: 16, usage: 128 });
    const before = _stats(g.manager);
    assert.deepEqual(g.manager.tryCreateBacking({ size: 8, usage: 128 }), {
      reason: 'budget-exhausted',
      requestedBytes: 8,
      remainingBytes: 4,
    });
    assert.deepEqual(_stats(g.manager), before);
    assert.equal(g.owner.attempts, 1);
  } finally {
    g.close();
  }
});

/** Simulate logical safe-integer sizes without allocating a backing byte array. */
test('safe-integer budget admission subtracts charges before checking another large request', () => {
  const capacity = Number.MAX_SAFE_INTEGER;
  const f = _fixture({ budgetBytes: capacity, maximumBackings: 4 }, capacity);
  try {
    _create(f.manager, { size: capacity - 3, usage: 128 });
    assert.deepEqual(f.manager.tryCreateBacking({ size: capacity - 1, usage: 128 }), {
      reason: 'budget-exhausted',
      requestedBytes: capacity - 1,
      remainingBytes: 3,
    });
    assert.deepEqual(f.manager.tryCreateBacking({ size: 4, usage: 128 }), {
      reason: 'budget-exhausted',
      requestedBytes: 4,
      remainingBytes: 3,
    });
    _create(f.manager, { size: 3, usage: 128 });
    assert.equal(_stats(f.manager).budgetChargedBytes, capacity);
    assert.equal(_stats(f.manager).peakBudgetChargedBytes, capacity);
    assert.equal(f.owner.attempts, 2);
  } finally {
    f.close();
  }
});

/** Pending reservations are visible before native creation and rollback preserves earlier backing. */
test('third native creation failure rolls back only its pending bytes and preserves exception identity', () => {
  const f = _fixture({ budgetBytes: 64, maximumBackings: 4 });
  try {
    const first = _create(f.manager, { size: 12, usage: 128 });
    const second = _create(f.manager, { size: 16, usage: 128 });
    const failure = new Error('third native creation failed');
    /** Observe the real pre-native reservation and fail only the native factory boundary. */
    f.owner.beforeCreate = () => {
      const during = _stats(f.manager);
      assert.equal(during.backingBytes, 28);
      assert.equal(during.pendingCreateReservedBytes, 8);
      assert.equal(during.budgetChargedBytes, 36);
      assert.equal(during.pendingCreateCount, 1);
      throw failure;
    };
    assert.throws(
      () => f.manager.tryCreateBacking({ size: 8, usage: 128 }),
      (error) => error === failure
    );
    assert.equal(_stats(f.manager).backingBytes, 28);
    assert.equal(_stats(f.manager).pendingCreateReservedBytes, 0);
    assert.equal(_stats(f.manager).pendingCreateCount, 0);
    assert.equal(_stats(f.manager).peakBudgetChargedBytes, 36);
    assert.equal(first.resource.live, true);
    assert.equal(second.resource.live, true);
    assert.equal(f.owner.resources.resourceCount, 2);
    assert.equal(f.released.length, 0);
  } finally {
    f.close();
  }
});

for (const bound of ['metadata', 'budget'] as const) {
  /** A synchronous owner-port probe proves pending reservations participate in both finite limits. */
  test(`pending creation is included in ${bound} admission before native completion`, () => {
    const f = _fixture({ budgetBytes: 10, maximumBackings: bound === 'metadata' ? 1 : 4 });
    try {
      /** Probe admission during the one in-progress native factory, without implementing admission in the port. */
      f.owner.beforeCreate = () => {
        f.owner.beforeCreate = undefined;
        const result = f.manager.tryCreateBacking({ size: 4, usage: 128 });
        assert.deepEqual(
          result,
          bound === 'metadata'
            ? { reason: 'metadata-exhausted', maximumBackings: 1 }
            : { reason: 'budget-exhausted', requestedBytes: 4, remainingBytes: 2 }
        );
      };
      _create(f.manager, { size: 8, usage: 128 });
      assert.equal(f.owner.attempts, 1);
      assert.equal(_stats(f.manager).backingCount, 1);
      assert.equal(_stats(f.manager).budgetChargedBytes, 8);
    } finally {
      f.close();
    }
  });
}

/** Verify record bound 4096 is attainable and exact caller-owned statistics remain reusable. */
test('4096 backing records are bounded and readStatsInto reuses its target', () => {
  const f = _fixture({ budgetBytes: 4097, maximumBackings: 4096 }, 4097);
  try {
    const target = Object.seal({ ..._stats(f.manager), marker: 'same target' });
    for (let count = 0; count < 4096; count++) {
      _create(f.manager, { size: 1, usage: 128 });
    }
    assert.equal(f.manager.readStatsInto(target), undefined);
    assert.equal(target.backingCount, 4096);
    assert.equal(target.backingBytes, 4096);
    assert.equal(target.marker, 'same target');
    assert.deepEqual(f.manager.tryCreateBacking({ size: 1, usage: 128 }), {
      reason: 'metadata-exhausted',
      maximumBackings: 4096,
    });
    assert.equal(f.owner.attempts, 4096);
  } finally {
    f.close();
  }
});

/** Release forwards the original owned native buffer; foreign handles cannot reach the owner port. */
test('releaseBacking accepts only the exact manager handle and forwards its native identity', () => {
  const f = _fixture();
  try {
    const backing = _create(f.manager, { size: 16, usage: 128 });
    assert.throws(() => f.manager.releaseBacking({ resource: backing.resource }), /retired|another manager/);
    assert.equal(f.released.length, 0);
    f.manager.releaseBacking(backing);
    assert.equal(f.released[0], backing.resource.resource);
  } finally {
    f.close();
  }
});

/** Pool registration is bounded independently from backing creation and disappears on invalidation. */
test('manager owns finite Pool registrations without changing dedicated backing statistics', () => {
  const f = _fixture({ budgetBytes: 256, maximumBackings: 4, maximumPools: 2 });
  try {
    const profile = {
      label: 'registered',
      usage: 128,
      preferredBankBytes: 64,
      budgetBytes: 128,
      maximumAllocations: 4,
      allocationAlignment: 4,
      bindingMode: 'whole-bank' as const,
    };
    const before = _stats(f.manager);
    const first = f.manager.createPool(profile);
    const second = f.manager.createPool(profile);
    assert.equal(f.manager.poolCount, 2);
    assert.equal(f.descriptors.length, 0);
    assert.deepEqual(_stats(f.manager), before);
    assert.throws(() => f.manager.createPool(profile), RangeError);
    first.destroy();
    first.destroy();
    assert.equal(f.manager.poolCount, 1);
    const third = f.manager.createPool(profile);
    assert.notEqual(third.poolId, first.poolId);
    f.manager.invalidateDevice();
    assert.equal(f.manager.poolCount, 0);
    assert.throws(() => second.tryAllocate(4), /inactive/);
    assert.throws(() => third.tryAllocate(4), /inactive/);
    assert.throws(() => f.manager.createPool(profile), /inactive/);
    second.destroy();
    third.destroy();
  } finally {
    f.close();
  }
});

/** Invalid Pool limits retain the existing constructor TypeError/RangeError classification. */
test('manager validates maximumPools and leaves no half-registered invalid profile', () => {
  const f = _fixture();
  try {
    for (const maximumPools of [0, -1, 1.5, 4097, NaN, Infinity]) {
      assert.throws(
        () => new GpuBufferManager(f.owner, { budgetBytes: 64, maximumBackings: 2, maximumPools }),
        RangeError
      );
    }
    assert.throws(
      () =>
        new GpuBufferManager(f.owner, {
          budgetBytes: 64,
          maximumBackings: 2,
          maximumPools: '2',
        } as unknown as GpuBufferManagerOptions),
      TypeError
    );
    assert.throws(
      () =>
        f.manager.createPool({
          label: 'bad',
          usage: 128,
          preferredBankBytes: 2,
          budgetBytes: 64,
          maximumAllocations: 4,
          allocationAlignment: 4,
          bindingMode: 'whole-bank',
        }),
      RangeError
    );
    assert.equal(f.manager.poolCount, 0);
  } finally {
    f.close();
  }
});
