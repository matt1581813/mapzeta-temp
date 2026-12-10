import test from 'node:test';
import assert from 'node:assert/strict';
import { GpuBufferManager } from '../../../src/render/gpu/buffers/GpuBufferManager.js';
import type { GpuBufferManagerStatistics } from '../../../src/render/gpu/buffers/GpuBufferManager.js';
import type {
  GpuBufferAllocation,
  GpuBufferPool,
  GpuBufferPoolProfile,
  GpuBufferPoolStatistics,
} from '../../../src/render/gpu/buffers/GpuBufferPool.js';
import { GpuResourceRegistry } from '../../../src/render/gpu/GpuResourceRegistry.js';

const profile: GpuBufferPoolProfile = {
  label: 'storage',
  usage: 128,
  preferredBankBytes: 64,
  budgetBytes: 128,
  maximumAllocations: 8,
  allocationAlignment: 4,
  bindingMode: 'whole-bank',
};

/**
 * @private Supply only native creation/Registry ports for numerical/profile preparation tests.
 * Real Backend integration separately owns every retirement/destruction assertion.
 * @param options Optional small logical device and manager limits.
 * @returns Real Manager with descriptor observations, synchronous native fault seam and global restoration.
 */
function _fixture(
  options: {
    managerBudget?: number;
    maximumBackings?: number;
    maxBuffer?: number;
    maxBinding?: number;
    minOffset?: number;
  } = {}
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
  const releases: GPUBuffer[] = [];
  const owner = {
    device: {
      limits: {
        maxBufferSize: options.maxBuffer ?? 256,
        maxStorageBufferBindingSize: options.maxBinding ?? 64,
        minStorageBufferOffsetAlignment: options.minOffset ?? 16,
      },
    },
    deviceGeneration: 1,
    resources: new GpuResourceRegistry(1),
    attempts: 0,
    beforeCreate: undefined as (() => void) | undefined,
    /** Simulate only native allocation identity, with no capacity-sized memory or copied budget logic. */
    createBufferResource(descriptor: GPUBufferDescriptor): GPUBuffer {
      this.attempts++;
      this.beforeCreate?.();
      const buffer = { size: descriptor.size } as GPUBuffer;
      this.resources.registerBuffer(buffer, descriptor.size, descriptor.usage);
      descriptors.push(descriptor);
      return buffer;
    },
    /** Observe forwarding only; all real retirement tests use the existing actual Backend fixture. */
    releaseBufferResource(buffer: GPUBuffer): void {
      releases.push(buffer);
    },
  };
  const manager = new GpuBufferManager(owner, {
    budgetBytes: options.managerBudget ?? 512,
    maximumBackings: options.maximumBackings ?? 16,
  });
  return {
    owner,
    manager,
    descriptors,
    releases,
    /** Restore this test's external native constants. */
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
 * @private
 * @param pool Actual Pool.
 * @returns Caller-owned complete diagnostics snapshot.
 */
function _stats(pool: GpuBufferPool): GpuBufferPoolStatistics {
  const target = {
    poolId: 0,
    active: false,
    effectiveBankBytes: 0,
    bankCount: 0,
    retiringBankCount: 0,
    backingBytes: 0,
    pendingCreateReservedBytes: 0,
    budgetChargedBytes: 0,
    retiringBackingBytes: 0,
    allocationCount: 0,
    requestedBytes: 0,
    reservedBytes: 0,
    pinnedAllocationCount: 0,
    totalFreeBytes: 0,
    largestFreeRangeBytes: 0,
    largestAllocatableBytes: 0,
  };
  pool.readStatsInto(target);
  return target;
}

/**
 * @private
 * @param manager Actual Manager.
 * @returns Caller-owned budget snapshot.
 */
function _managerStats(manager: GpuBufferManager): GpuBufferManagerStatistics {
  const target = {
    budgetBytes: 0,
    backingBytes: 0,
    pendingCreateReservedBytes: 0,
    budgetChargedBytes: 0,
    retiringBackingBytes: 0,
    backingCount: 0,
    pendingCreateCount: 0,
    retiringBackingCount: 0,
    peakBudgetChargedBytes: 0,
    deviceGeneration: 0,
    active: false,
  };
  manager.readStatsInto(target);
  return target;
}

/**
 * @private
 * @param pool Actual Pool.
 * @param byteLength Logical requested bytes.
 * @returns Its successful exact handle.
 */
function _allocate(pool: GpuBufferPool, byteLength: number): GpuBufferAllocation {
  const result = pool.tryAllocate(byteLength);
  assert.ok('slot' in result, JSON.stringify(result));
  return result;
}

test('logical Pool callers omit physical BANK sizes while allocations automatically span legal storage windows', () => {
  const f = _fixture();
  try {
    const pool = f.manager.createPool({
      label: 'logical storage',
      usage: GPUBufferUsage.STORAGE,
      budgetBytes: 192,
      maximumAllocations: 8,
      allocationAlignment: 4,
      bindingMode: 'whole-bank',
    });
    const allocations = [_allocate(pool, 40), _allocate(pool, 40), _allocate(pool, 40)];
    assert.equal(_stats(pool).requestedBytes, 120);
    assert.equal(_stats(pool).bankCount, 3);
    assert.ok(
      f.descriptors.every(
        (descriptor) => descriptor.size <= f.owner.device.limits.maxStorageBufferBindingSize
      )
    );
    assert.equal(new Set(allocations.map((allocation) => pool.prepareBinding(allocation).bankId)).size, 3);
    for (const allocation of allocations) {
      pool.free(allocation);
    }
    pool.destroy();
  } finally {
    f.close();
  }
});

/** Device/profile admission creates no backing and derives fixed floor4 capacities from real limits. */
test('Pool profile derives whole-bank and range capacities from actual limits without native creation', () => {
  for (const maxBuffer of [100, 200]) {
    const f = _fixture({ maxBuffer, maxBinding: 60 });
    try {
      const whole = f.manager.createPool({ ...profile, preferredBankBytes: 130, budgetBytes: 256 });
      const range = f.manager.createPool({
        ...profile,
        preferredBankBytes: 130,
        budgetBytes: 256,
        bindingMode: 'range',
      });
      assert.equal(whole.effectiveBankBytes, 60);
      assert.equal(range.effectiveBankBytes, maxBuffer === 100 ? 100 : 128);
      assert.equal(f.owner.attempts, 0);
      assert.equal(f.manager.poolCount, 2);
      assert.equal(_stats(whole).bankCount, 0);
      whole.destroy();
      range.destroy();
      assert.equal(f.manager.poolCount, 0);
    } finally {
      f.close();
    }
  }
});

/** Reject malformed profile fields, illegal storage combinations and impossible layout minima atomically. */
test('invalid Pool profiles cannot leave backing or a half-registration', () => {
  const f = _fixture();
  try {
    for (const patch of [
      { label: 1 },
      { usage: '128' },
      { bindingMode: 'unknown' },
      { minimumBindingSize: '4' },
    ]) {
      assert.throws(
        () => f.manager.createPool({ ...profile, ...patch } as unknown as GpuBufferPoolProfile),
        TypeError
      );
    }
    for (const patch of [
      { preferredBankBytes: 0 },
      { preferredBankBytes: 3 },
      { budgetBytes: 0 },
      { budgetBytes: Number.MAX_SAFE_INTEGER + 1 },
      { maximumAllocations: 65 },
      { maximumAllocations: 0 },
      { allocationAlignment: 0 },
      { allocationAlignment: Number.MAX_SAFE_INTEGER },
      { minimumBindingSize: 6 },
      { minimumBindingSize: 68 },
      { usage: 32 },
      { usage: 129 },
      { usage: 130 },
      { usage: 1024 },
    ]) {
      assert.throws(() => f.manager.createPool({ ...profile, ...patch }), RangeError);
    }
    assert.throws(
      () =>
        f.manager.createPool({
          ...profile,
          bindingMode: 'range',
          preferredBankBytes: 8,
          minimumBindingSize: 12,
        }),
      RangeError
    );
    assert.equal(f.manager.poolCount, 0);
    assert.equal(f.owner.attempts, 0);
  } finally {
    f.close();
  }
});

/** BANK identities and global allocation slots remain distinct across storage windows. */
test('multiple BANK allocations exceed one storage window without splitting a single allocation', () => {
  const f = _fixture();
  try {
    const pool = f.manager.createPool(profile);
    const a = _allocate(pool, 40);
    const b = _allocate(pool, 40);
    const first = pool.prepareBinding(a);
    const second = pool.prepareBinding(b);
    assert.notEqual(a.slot, b.slot);
    assert.notEqual(first.bankId, second.bankId);
    assert.notEqual(first.resource, second.resource);
    assert.equal(first.byteLength, 64);
    assert.equal(second.byteLength, 64);
    assert.equal(_stats(pool).requestedBytes, 80);
    const before = _stats(pool);
    assert.deepEqual(pool.tryAllocate(65), {
      reason: 'request-too-large',
      scope: 'pool',
      requestedBytes: 65,
      maximumBytes: 64,
    });
    assert.deepEqual(_stats(pool), before);
    assert.equal(f.descriptors.length, 2);
    assert.throws(() => pool.prepareBinding(a, {}), TypeError);
    assert.throws(() => pool.destroy(), /live allocations/);
    pool.free(a);
    pool.free(b);
    const reused = _allocate(pool, 40);
    assert.equal(reused.slot, a.slot);
    assert.equal(reused.generation, a.generation + 1);
    assert.equal(pool.prepareBinding(reused).bankId, first.bankId);
    assert.equal(f.descriptors.length, 2);
  } finally {
    f.close();
  }
});

/** Range binding can expose a subwindow of data larger than a single storage binding limit. */
test('range BANK can exceed binding size while subwindows exclude neighbors and physical padding data', () => {
  const f = _fixture();
  try {
    const pool = f.manager.createPool({
      ...profile,
      preferredBankBytes: 128,
      budgetBytes: 128,
      bindingMode: 'range',
    });
    const large = _allocate(pool, 97);
    assert.equal(pool.effectiveBankBytes, 128);
    assert.throws(() => pool.prepareBinding(large), RangeError);
    assert.equal(pool.prepareBinding(large, { byteLength: 64 }).dataByteLength, 64);
    assert.equal(pool.prepareBinding(large, { offset: 64, byteLength: 32 }).offset, 64);
    const tail = pool.prepareBinding(large, { offset: 96, byteLength: 4 });
    assert.equal(tail.dataByteLength, 1);
    assert.equal(tail.dataOffset, 0);
    pool.free(large);
    const a = _allocate(pool, 1);
    const b = _allocate(pool, 1);
    assert.equal(pool.prepareBinding(a).byteLength, 4);
    assert.equal(pool.prepareBinding(a).dataByteLength, 1);
    assert.equal(pool.prepareBinding(b).offset, 16);
    assert.equal(_stats(pool).requestedBytes, 2);
    assert.equal(_stats(pool).reservedBytes, 8);
  } finally {
    f.close();
  }
});

/** Non-power-of-two alignment uses LCM, including both storage and four-byte binding layout constraints. */
test('LCM alignment and minimum binding size are captured once with exact logical lengths', () => {
  const f = _fixture({ minOffset: 6 });
  try {
    const mutable = {
      ...profile,
      bindingMode: 'range' as const,
      allocationAlignment: 3,
      minimumBindingSize: 8,
    };
    const pool = f.manager.createPool(mutable);
    mutable.allocationAlignment = 1;
    mutable.minimumBindingSize = 0;
    assert.equal(pool.effectiveAllocationAlignment, 12);
    const a = _allocate(pool, 1);
    const b = _allocate(pool, 9);
    assert.throws(() => pool.prepareBinding(a), RangeError);
    assert.equal(pool.prepareBinding(b).offset, 12);
    assert.equal(pool.prepareBinding(b).byteLength, 12);
    assert.equal(pool.prepareBinding(b).dataByteLength, 9);
    assert.throws(() => pool.prepareBinding(b, { byteLength: 4 }), RangeError);
    const whole = f.manager.createPool({ ...profile, allocationAlignment: 3 });
    assert.equal(whole.effectiveAllocationAlignment, 12);
  } finally {
    f.close();
  }
});

/** Window offsets and size are validated at preparation, independently of allocation's logical length. */
test('range static and dynamic offsets are aligned, bounded and report only visible logical bytes', () => {
  const f = _fixture();
  try {
    const pool = f.manager.createPool({ ...profile, bindingMode: 'range' });
    const handle = _allocate(pool, 33);
    const binding = pool.prepareBinding(handle, { offset: 16, dynamicOffset: 16, byteLength: 4 });
    assert.equal(binding.offset, 16);
    assert.equal(binding.dynamicOffset, 16);
    assert.equal(binding.dataByteLength, 1);
    for (const window of [
      { offset: -1 },
      { offset: 4 },
      { offset: NaN },
      { dynamicOffset: 1 },
      { dynamicOffset: 2 ** 32 },
      { offset: 32, dynamicOffset: 16, byteLength: 4 },
      { byteLength: 0 },
      { byteLength: 3 },
      { byteLength: 40 },
      { byteLength: Infinity },
    ]) {
      assert.throws(() => pool.prepareBinding(handle, window), RangeError);
    }
    assert.throws(
      () => pool.prepareBinding(handle, { byteLength: '4' } as unknown as { byteLength: number }),
      TypeError
    );
    assert.throws(() => pool.tryAllocate(0), RangeError);
    assert.throws(() => pool.tryAllocate(1.5), RangeError);
    assert.throws(() => pool.tryAllocate('4' as unknown as number), TypeError);
  } finally {
    f.close();
  }
});

/** Huge logical capacities use metadata only and never round an unsafe request into valid storage. */
test('large range offsets preserve safe integers and dynamic offsets enforce the u32 boundary', () => {
  const size = 2 ** 32 + 32;
  const f = _fixture({ managerBudget: size + 32, maxBuffer: size + 32, minOffset: 4 });
  try {
    const pool = f.manager.createPool({
      ...profile,
      preferredBankBytes: size + 32,
      budgetBytes: size + 32,
      bindingMode: 'range',
    });
    const handle = _allocate(pool, size);
    const binding = pool.prepareBinding(handle, { dynamicOffset: 2 ** 32 - 4, byteLength: 4 });
    assert.equal(binding.dynamicOffset, 2 ** 32 - 4);
    assert.equal(binding.dataByteLength, 4);
    assert.throws(() => pool.prepareBinding(handle, { dynamicOffset: 2 ** 32, byteLength: 4 }), RangeError);
    assert.throws(
      () =>
        pool.prepareBinding(handle, { offset: Number.MAX_SAFE_INTEGER - 3, dynamicOffset: 4, byteLength: 4 }),
      RangeError
    );
    const oversized = pool.tryAllocate(Number.MAX_SAFE_INTEGER);
    assert.ok('reason' in oversized);
    assert.equal(oversized.reason, 'request-too-large');
    assert.equal(f.descriptors[0]!.size, size + 32);
  } finally {
    f.close();
  }
});

/** Exercise four-byte physical rounding at the actual safe-integer capacity boundary without large arrays. */
test('near-MAX_SAFE_INTEGER BANK capacity and padded tail windows remain exact', () => {
  const maximum = Number.MAX_SAFE_INTEGER;
  const bankBytes = maximum - 3;
  const f = _fixture({ managerBudget: maximum, maxBuffer: maximum, minOffset: 4 });
  try {
    const pool = f.manager.createPool({
      ...profile,
      preferredBankBytes: maximum,
      budgetBytes: maximum,
      bindingMode: 'range',
    });
    assert.equal(pool.effectiveBankBytes, bankBytes);
    const handle = _allocate(pool, bankBytes - 1);
    assert.equal(_stats(pool).reservedBytes, bankBytes);
    const tail = pool.prepareBinding(handle, { offset: bankBytes - 4, byteLength: 4 });
    assert.equal(tail.offset, bankBytes - 4);
    assert.equal(tail.dataByteLength, 3);
    const before = _stats(pool);
    assert.deepEqual(pool.tryAllocate(maximum), {
      reason: 'request-too-large',
      scope: 'pool',
      requestedBytes: maximum,
      maximumBytes: bankBytes,
    });
    assert.deepEqual(_stats(pool), before);
    assert.equal(_managerStats(f.manager).budgetChargedBytes, bankBytes);
    assert.equal(f.descriptors.length, 1);
  } finally {
    f.close();
  }
});

/** Pinned owner counts prevent free, and exact identities reject structural or stale handles. */
test('pin ownership, stale handles and cross-Pool identities cannot mutate a reused slot', () => {
  const f = _fixture();
  try {
    const pool = f.manager.createPool(profile);
    const other = f.manager.createPool(profile);
    const handle = _allocate(pool, 8);
    assert.ok(Object.isFrozen(handle));
    assert.throws(() => other.free(handle), /stale|another Pool/);
    assert.throws(() => pool.free({ ...handle }), /stale|another Pool/);
    assert.throws(() => pool.unpin(handle), RangeError);
    for (let count = 0; count < 65535; count++) {
      pool.pin(handle);
    }
    assert.throws(() => pool.pin(handle), RangeError);
    assert.equal(_stats(pool).pinnedAllocationCount, 1);
    assert.equal(pool.free(handle), false);
    for (let count = 0; count < 65535; count++) {
      pool.unpin(handle);
    }
    assert.equal(pool.free(handle), true);
    assert.throws(() => pool.free(handle), /stale|another Pool/);
    const replacement = _allocate(pool, 8);
    assert.equal(replacement.slot, handle.slot);
    assert.equal(replacement.generation, 2);
    assert.throws(() => pool.prepareBinding(handle), /stale|another Pool/);
    assert.equal(_stats(pool).pinnedAllocationCount, 0);
  } finally {
    f.close();
  }
});

/** Explicitly seed only private numerical metadata at its real representational boundaries. */
test('generation exceeds u32 without wrapping and permanently retires a slot at MAX_SAFE_INTEGER', () => {
  const f = _fixture();
  try {
    const pool = f.manager.createPool({ ...profile, maximumAllocations: 1 });
    const metadata = pool as unknown as { _generations: Float64Array };
    metadata._generations[0] = 2 ** 32;
    const first = _allocate(pool, 4);
    assert.equal(first.generation, 2 ** 32 + 1);
    pool.free(first);
    metadata._generations[0] = Number.MAX_SAFE_INTEGER - 1;
    const final = _allocate(pool, 4);
    assert.equal(final.generation, Number.MAX_SAFE_INTEGER);
    pool.free(final);
    const before = _stats(pool);
    assert.deepEqual(pool.tryAllocate(4), {
      reason: 'metadata-exhausted',
      scope: 'pool',
      maximumAllocations: 1,
    });
    assert.deepEqual(_stats(pool), before);
    assert.equal(f.descriptors.length, 1);
  } finally {
    f.close();
  }
});

for (const budgetBytes of [64, 128]) {
  /** Fragmented existing bytes cannot prevent a legal new BANK when budget is available. */
  test(`fragmented first BANK with Pool budget ${budgetBytes} uses the correct growth/failure path`, () => {
    const f = _fixture();
    try {
      const pool = f.manager.createPool({ ...profile, budgetBytes });
      const handles = Array.from({ length: 4 }, () => _allocate(pool, 16));
      pool.free(handles[0]!);
      pool.free(handles[2]!);
      const result = pool.tryAllocate(24);
      if (budgetBytes === 128) {
        assert.ok('slot' in result);
        assert.equal(pool.prepareBinding(result).bankId, 2);
        assert.equal(f.descriptors.length, 2);
      } else {
        assert.deepEqual(result, {
          reason: 'fragmented',
          scope: 'pool',
          requestedBytes: 24,
          reservedBytes: 24,
          requiredBackingBytes: 64,
          remainingBytes: 0,
          totalFreeBytes: 32,
          largestAllocatableBytes: 16,
        });
        assert.equal(f.descriptors.length, 1);
      }
    } finally {
      f.close();
    }
  });
}

/** Try every eligible existing BANK before committing another fixed backing. */
test('later existing BANK space is used before growth and global metadata failure creates no BANK', () => {
  const f = _fixture();
  try {
    const pool = f.manager.createPool(profile);
    const handles = Array.from({ length: 5 }, () => _allocate(pool, 16));
    pool.free(handles[0]!);
    pool.free(handles[2]!);
    const later = _allocate(pool, 24);
    assert.equal(pool.prepareBinding(later).bankId, 2);
    assert.equal(f.descriptors.length, 2);
    const bounded = f.manager.createPool({ ...profile, maximumAllocations: 1 });
    _allocate(bounded, 4);
    const before = _stats(bounded);
    const creates = f.descriptors.length;
    assert.deepEqual(bounded.tryAllocate(4), {
      reason: 'metadata-exhausted',
      scope: 'pool',
      maximumAllocations: 1,
    });
    assert.deepEqual(_stats(bounded), before);
    assert.equal(f.descriptors.length, creates);
  } finally {
    f.close();
  }
});

/** Pool and Manager budget/record authorities produce distinct scoped diagnostics. */
test('Manager budget and backing metadata failures preserve Pool allocation state', () => {
  for (const maximumBackings of [1, 4]) {
    const f = _fixture({ managerBudget: maximumBackings === 1 ? 128 : 64, maximumBackings });
    try {
      const pool = f.manager.createPool(profile);
      _allocate(pool, 64);
      const before = _stats(pool);
      assert.deepEqual(
        pool.tryAllocate(4),
        maximumBackings === 1
          ? { reason: 'metadata-exhausted', scope: 'manager', maximumBackings: 1 }
          : {
              reason: 'budget-exhausted',
              scope: 'manager',
              requestedBytes: 4,
              requiredBackingBytes: 64,
              remainingBytes: 0,
            }
      );
      assert.deepEqual(_stats(pool), before);
      assert.equal(f.owner.attempts, 1);
    } finally {
      f.close();
    }
  }
  const f = _fixture({ managerBudget: 64 });
  try {
    const pool = f.manager.createPool(profile);
    const handles = Array.from({ length: 4 }, () => _allocate(pool, 16));
    pool.free(handles[0]!);
    pool.free(handles[2]!);
    assert.deepEqual(pool.tryAllocate(24), {
      reason: 'fragmented',
      scope: 'manager',
      requestedBytes: 24,
      reservedBytes: 24,
      requiredBackingBytes: 64,
      remainingBytes: 0,
      totalFreeBytes: 32,
      largestAllocatableBytes: 16,
    });
    assert.equal(f.owner.attempts, 1);
  } finally {
    f.close();
  }
});

/** Native failures leave both pending ledgers zero and do not consume the next global handle generation. */
test('partial BANK creation failure preserves prior BANKs and rolls back both pending budgets', () => {
  const f = _fixture({ managerBudget: 96 });
  try {
    const pool = f.manager.createPool({ ...profile, preferredBankBytes: 32, budgetBytes: 96 });
    const first = _allocate(pool, 32);
    const second = _allocate(pool, 32);
    const failure = new Error('third native BANK failed');
    const before = _stats(pool);
    /** Observe real nested reservations at the native factory seam, then preserve the same error object. */
    f.owner.beforeCreate = () => {
      assert.equal(_stats(pool).pendingCreateReservedBytes, 32);
      assert.equal(_stats(pool).budgetChargedBytes, 96);
      assert.equal(_managerStats(f.manager).pendingCreateReservedBytes, 32);
      throw failure;
    };
    assert.throws(
      () => pool.tryAllocate(4),
      (error) => error === failure
    );
    assert.deepEqual(_stats(pool), before);
    assert.equal(_managerStats(f.manager).pendingCreateReservedBytes, 0);
    assert.equal(_managerStats(f.manager).backingBytes, 64);
    assert.equal(pool.prepareBinding(first).bankId, 1);
    assert.equal(pool.prepareBinding(second).bankId, 2);
    f.owner.beforeCreate = undefined;
    const next = _allocate(pool, 4);
    assert.equal(next.slot, 2);
    assert.equal(next.generation, 1);
    assert.equal(pool.prepareBinding(next).bankId, 3);
  } finally {
    f.close();
  }
});

/** Independent intersections/accounting validate a bounded mixed real allocation history, without copying first-fit. */
test('deterministic mixed Pool history preserves physical non-overlap, alignment and both byte totals', () => {
  const f = _fixture();
  try {
    const pool = f.manager.createPool({ ...profile, budgetBytes: 192, maximumAllocations: 16 });
    const live: GpuBufferAllocation[] = [];
    let seed = 541;
    for (let step = 0; step < 400; step++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      if (live.length !== 0 && seed % 3 === 0) {
        const index = seed % live.length;
        assert.equal(pool.free(live[index]!), true);
        live.splice(index, 1);
      } else {
        const before = _stats(pool);
        const result = pool.tryAllocate(1 + (seed % 25));
        if ('slot' in result) {
          live.push(result);
        } else {
          assert.deepEqual(_stats(pool), before);
        }
      }
      let requested = 0;
      let reserved = 0;
      const windows = live.map((handle) => ({
        handle,
        binding: pool.prepareBinding(handle),
        physical: Math.ceil(handle.byteLength / 4) * 4,
      }));
      for (let index = 0; index < windows.length; index++) {
        const a = windows[index]!;
        requested += a.handle.byteLength;
        reserved += a.physical;
        assert.equal(a.binding.dataOffset % pool.effectiveAllocationAlignment, 0);
        assert.ok(a.binding.dataOffset + a.physical <= pool.effectiveBankBytes);
        for (let other = index + 1; other < windows.length; other++) {
          const b = windows[other]!;
          assert.notEqual(a.handle.slot, b.handle.slot);
          if (a.binding.bankId === b.binding.bankId) {
            assert.ok(
              a.binding.dataOffset + a.physical <= b.binding.dataOffset ||
                b.binding.dataOffset + b.physical <= a.binding.dataOffset
            );
          }
        }
      }
      const stats = _stats(pool);
      assert.equal(stats.allocationCount, live.length);
      assert.equal(stats.requestedBytes, requested);
      assert.equal(stats.reservedBytes, reserved);
      assert.equal(stats.reservedBytes + stats.totalFreeBytes, stats.backingBytes);
      assert.equal(stats.backingBytes, stats.bankCount * pool.effectiveBankBytes);
    }
    const target = Object.seal({ ..._stats(pool), marker: 'reused' });
    assert.equal(pool.readStatsInto(target), undefined);
    assert.equal(target.marker, 'reused');
  } finally {
    f.close();
  }
});
