import test from 'node:test';
import assert from 'node:assert/strict';
import { BufferRangeAllocator } from '../../../src/render/gpu/buffers/BufferRangeAllocator.js';
import type {
  BufferRange,
  BufferRangeStatistics,
} from '../../../src/render/gpu/buffers/BufferRangeAllocator.js';

/**
 * @private Read a range through the production caller-owned output API.
 * @param allocator Allocator under test.
 * @param slot Known occupied slot.
 * @returns A test snapshot with its byte offset and requested byteLength.
 */
function _readRange(allocator: BufferRangeAllocator, slot: number): BufferRange {
  const target = { offset: -1, byteLength: -1 };
  allocator.getRange(slot, target);
  return target;
}

/**
 * @private Read actual production statistics for assertions.
 * @param allocator Allocator under test.
 * @returns A test snapshot of byte totals, allocationCount and the two largest gap lengths.
 */
function _readStats(allocator: BufferRangeAllocator): BufferRangeStatistics {
  const target = {
    capacityBytes: -1,
    allocatedBytes: -1,
    freeBytes: -1,
    allocationCount: -1,
    largestFreeRangeBytes: -1,
    largestAllocatableBytes: -1,
  };
  allocator.readStatsInto(target);
  return target;
}

/**
 * @private Check returned extents independently by intersections and sorted endpoints.
 * @param allocator Production allocator under test.
 * @param live Test-owned slot-to-range snapshots from successful requests.
 * @returns No value; asserts alignment, non-overlap, stable ranges and capacity conservation.
 */
function _assertInvariants(allocator: BufferRangeAllocator, live: Map<number, BufferRange>): void {
  const ranges = [...live.values()];
  let allocatedBytes = 0;
  for (const [slot, range] of live) {
    assert.deepEqual(_readRange(allocator, slot), range);
    assert.ok(Number.isSafeInteger(range.offset));
    assert.ok(Number.isSafeInteger(range.byteLength));
    assert.ok(range.byteLength > 0);
    assert.equal(range.offset % allocator.alignmentBytes, 0);
    assert.ok(range.offset >= 0);
    assert.ok(range.byteLength <= allocator.capacityBytes - range.offset);
    allocatedBytes += range.byteLength;
  }
  for (let first = 0; first < ranges.length; first++) {
    for (let second = first + 1; second < ranges.length; second++) {
      const a = ranges[first]!;
      const b = ranges[second]!;
      assert.ok(a.offset + a.byteLength <= b.offset || b.offset + b.byteLength <= a.offset);
    }
  }

  /** Compare returned offsets for the independent gap accounting only. */
  ranges.sort((a, b) => a.offset - b.offset);
  let end = 0;
  let largestFreeRangeBytes = 0;
  for (const range of ranges) {
    largestFreeRangeBytes = Math.max(largestFreeRangeBytes, range.offset - end);
    end = range.offset + range.byteLength;
  }
  largestFreeRangeBytes = Math.max(largestFreeRangeBytes, allocator.capacityBytes - end);
  const stats = _readStats(allocator);
  assert.equal(allocator.allocatedBytes, allocatedBytes);
  assert.equal(allocator.allocationCount, live.size);
  assert.equal(stats.capacityBytes, allocator.capacityBytes);
  assert.equal(stats.allocatedBytes, allocatedBytes);
  assert.equal(stats.freeBytes + stats.allocatedBytes, allocator.capacityBytes);
  assert.equal(stats.allocationCount, live.size);
  assert.equal(stats.largestFreeRangeBytes, largestFreeRangeBytes);
  assert.ok(stats.largestAllocatableBytes >= 0);
  assert.ok(stats.largestAllocatableBytes <= largestFreeRangeBytes);
}

/** Verify the empty state, default alignment and sequential byte extents. */
test('default alignment allocates exact sequential lengths and reports an empty pool', () => {
  const allocator = new BufferRangeAllocator(100, 4);
  assert.equal(allocator.capacityBytes, 100);
  assert.equal(allocator.maximumAllocations, 4);
  assert.equal(allocator.alignmentBytes, 1);
  assert.deepEqual(_readStats(allocator), {
    capacityBytes: 100,
    allocatedBytes: 0,
    freeBytes: 100,
    allocationCount: 0,
    largestFreeRangeBytes: 100,
    largestAllocatableBytes: 100,
  });
  assert.equal(allocator.tryAllocate(17), 0);
  assert.equal(allocator.tryAllocate(23), 1);
  assert.deepEqual(_readRange(allocator, 0), { offset: 0, byteLength: 17 });
  assert.deepEqual(_readRange(allocator, 1), { offset: 17, byteLength: 23 });
  assert.equal(allocator.allocatedBytes, 40);
  assert.equal(allocator.allocationCount, 2);
});

/** Keep minimum slot selection independent from lowest fitting physical address. */
test('slot reuse and physical first-fit are independent of release and slot order', () => {
  const allocator = new BufferRangeAllocator(100, 5);
  allocator.tryAllocate(10);
  allocator.tryAllocate(20);
  allocator.tryAllocate(30);
  assert.equal(allocator.release(0), true);
  assert.equal(allocator.tryAllocate(15), 0);
  assert.deepEqual(_readRange(allocator, 0), { offset: 60, byteLength: 15 });
  assert.equal(allocator.release(2), true);
  assert.equal(allocator.release(1), true);
  assert.equal(allocator.tryAllocate(25), 1);
  assert.deepEqual(_readRange(allocator, 1), { offset: 0, byteLength: 25 });
  assert.equal(allocator.tryAllocate(30), 2);
  assert.deepEqual(_readRange(allocator, 2), { offset: 25, byteLength: 30 });
  assert.deepEqual(_readRange(allocator, 0), { offset: 60, byteLength: 15 });
});

/** Verify a freed middle extent is preferred over trailing capacity. */
test('first-fit chooses the lowest middle gap before a later fitting gap', () => {
  const allocator = new BufferRangeAllocator(100, 6);
  for (let index = 0; index < 4; index++) {
    allocator.tryAllocate(15);
  }
  allocator.release(1);
  allocator.release(3);
  assert.equal(allocator.tryAllocate(10), 1);
  assert.deepEqual(_readRange(allocator, 1), { offset: 15, byteLength: 10 });
  assert.equal(allocator.tryAllocate(12), 3);
  assert.deepEqual(_readRange(allocator, 3), { offset: 45, byteLength: 12 });
});

/** Adjacent releases expose one real continuous gap without a free-list. */
test('fragmentation rejects a request until adjacent occupied extents are released', () => {
  const allocator = new BufferRangeAllocator(100, 5);
  for (let index = 0; index < 4; index++) {
    allocator.tryAllocate(20);
  }
  allocator.release(1);
  const before = _readStats(allocator);
  assert.equal(before.freeBytes, 40);
  assert.equal(before.largestFreeRangeBytes, 20);
  assert.equal(allocator.tryAllocate(30), BufferRangeAllocator.NO_SPACE);
  assert.deepEqual(_readStats(allocator), before);
  assert.deepEqual(_readRange(allocator, 2), { offset: 40, byteLength: 20 });
  allocator.release(2);
  assert.equal(_readStats(allocator).largestFreeRangeBytes, 40);
  assert.equal(allocator.tryAllocate(35), 1);
  assert.deepEqual(_readRange(allocator, 1), { offset: 20, byteLength: 35 });
});

/** Validate full-capacity allocation and the restored empty state. */
test('full capacity and complete release conserve every byte', () => {
  const allocator = new BufferRangeAllocator(19, 2);
  assert.equal(allocator.tryAllocate(19), 0);
  assert.equal(allocator.tryAllocate(1), BufferRangeAllocator.NO_SPACE);
  assert.deepEqual(_readStats(allocator), {
    capacityBytes: 19,
    allocatedBytes: 19,
    freeBytes: 0,
    allocationCount: 1,
    largestFreeRangeBytes: 0,
    largestAllocatableBytes: 0,
  });
  assert.equal(allocator.release(0), true);
  assert.deepEqual(_readStats(allocator), {
    capacityBytes: 19,
    allocatedBytes: 0,
    freeBytes: 19,
    allocationCount: 0,
    largestFreeRangeBytes: 19,
    largestAllocatableBytes: 19,
  });
  assert.equal(allocator.tryAllocate(19), 0);
});

for (const alignmentBytes of [1, 4, 8, 12]) {
  /** Verify start-only alignment with exact requested lengths across supported layouts. */
  test(`alignment ${alignmentBytes} pads starts without rounding request lengths`, () => {
    const allocator = new BufferRangeAllocator(64, 4, alignmentBytes);
    const first = allocator.tryAllocate(1);
    const second = allocator.tryAllocate(3);
    assert.deepEqual(_readRange(allocator, first), { offset: 0, byteLength: 1 });
    assert.deepEqual(_readRange(allocator, second), { offset: alignmentBytes, byteLength: 3 });
    assert.equal(allocator.allocatedBytes, 4);
    assert.equal(_readStats(allocator).freeBytes, 60);
  });
}

/** Exercise a non-power-of-two alignment independently from four-byte layouts. */
test('alignment three is accepted and padding can hold a later aligned request', () => {
  const allocator = new BufferRangeAllocator(20, 4, 3);
  allocator.tryAllocate(1);
  allocator.tryAllocate(4);
  assert.deepEqual(_readRange(allocator, 1), { offset: 3, byteLength: 4 });
  allocator.release(0);
  assert.equal(allocator.tryAllocate(3), 0);
  assert.deepEqual(_readRange(allocator, 0), { offset: 0, byteLength: 3 });
});

/** Distinguish raw free bytes from bytes reachable by an aligned starting offset. */
test('alignment padding and capacity tail produce different largest gap statistics', () => {
  const allocator = new BufferRangeAllocator(10, 3, 8);
  allocator.tryAllocate(1);
  assert.deepEqual(_readStats(allocator), {
    capacityBytes: 10,
    allocatedBytes: 1,
    freeBytes: 9,
    allocationCount: 1,
    largestFreeRangeBytes: 9,
    largestAllocatableBytes: 2,
  });
  const before = _readStats(allocator);
  assert.equal(allocator.tryAllocate(3), BufferRangeAllocator.NO_SPACE);
  assert.deepEqual(_readStats(allocator), before);
  assert.equal(allocator.tryAllocate(2), 1);
  assert.deepEqual(_readRange(allocator, 1), { offset: 8, byteLength: 2 });
  assert.equal(_readStats(allocator).freeBytes, 7);
  assert.equal(_readStats(allocator).largestFreeRangeBytes, 7);
  assert.equal(_readStats(allocator).largestAllocatableBytes, 0);
  assert.equal(allocator.tryAllocate(1), BufferRangeAllocator.NO_SPACE);
});

/** Check interior alignment gaps after a middle release and exact tail placement. */
test('alignment twelve accounts for interior padding and released extents', () => {
  const allocator = new BufferRangeAllocator(31, 4, 12);
  allocator.tryAllocate(5);
  allocator.tryAllocate(7);
  allocator.tryAllocate(7);
  assert.deepEqual(_readRange(allocator, 2), { offset: 24, byteLength: 7 });
  assert.deepEqual(_readStats(allocator), {
    capacityBytes: 31,
    allocatedBytes: 19,
    freeBytes: 12,
    allocationCount: 3,
    largestFreeRangeBytes: 7,
    largestAllocatableBytes: 0,
  });
  assert.equal(allocator.tryAllocate(1), BufferRangeAllocator.NO_SPACE);
  allocator.release(1);
  assert.equal(_readStats(allocator).largestFreeRangeBytes, 19);
  assert.equal(_readStats(allocator).largestAllocatableBytes, 12);
  assert.equal(allocator.tryAllocate(9), 1);
  assert.deepEqual(_readRange(allocator, 1), { offset: 12, byteLength: 9 });
});

/** Preserve failure priority and exact state when both bytes and slots can be exhausted. */
test('oversize requests precede NO_SLOT and ordinary full-slot failures are atomic', () => {
  const allocator = new BufferRangeAllocator(10, 1);
  allocator.tryAllocate(3);
  const before = _readStats(allocator);
  const range = _readRange(allocator, 0);
  assert.equal(allocator.tryAllocate(11), BufferRangeAllocator.NO_SPACE);
  assert.equal(allocator.tryAllocate(1), BufferRangeAllocator.NO_SLOT);
  assert.throws(() => allocator.tryAllocate(0), RangeError);
  assert.deepEqual(_readStats(allocator), before);
  assert.deepEqual(_readRange(allocator, 0), range);
  allocator.release(0);
  assert.equal(allocator.tryAllocate(10), 0);
  assert.equal(allocator.tryAllocate(1), BufferRangeAllocator.NO_SLOT);
});

/** Exercise every supported slot and the largest internal slot index. */
test('all 64 slots remain independent and the smallest released slot is reused', () => {
  const allocator = new BufferRangeAllocator(128, 64);
  for (let slot = 0; slot < 64; slot++) {
    assert.equal(allocator.tryAllocate(1), slot);
  }
  assert.equal(allocator.tryAllocate(1), BufferRangeAllocator.NO_SLOT);
  assert.equal(allocator.release(63), true);
  assert.equal(allocator.release(31), true);
  assert.equal(allocator.tryAllocate(1), 31);
  assert.equal(allocator.tryAllocate(1), 63);
  assert.deepEqual(_readRange(allocator, 63), { offset: 63, byteLength: 1 });
  assert.equal(allocator.allocationCount, 64);
});

/** Constructor ingress rejects invalid numeric limits without restricting legal alignments. */
test('constructor rejects nonpositive, unsafe and noninteger limits', () => {
  const invalidSizes = [0, -1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1];
  for (const value of invalidSizes) {
    assert.throws(() => new BufferRangeAllocator(value, 4), RangeError);
    assert.throws(() => new BufferRangeAllocator(10, 4, value), RangeError);
  }
  for (const value of [0, -1, 1.5, 65, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => new BufferRangeAllocator(10, value), RangeError);
  }
  const allocator = new BufferRangeAllocator(2, 1, 12);
  assert.equal(allocator.tryAllocate(2), 0);
});

/** Request validation is atomic at the public API boundary. */
test('invalid request lengths throw without consuming a slot or changing a live range', () => {
  const allocator = new BufferRangeAllocator(20, 3, 4);
  allocator.tryAllocate(3);
  const before = _readStats(allocator);
  for (const value of [0, -1, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => allocator.tryAllocate(value), RangeError);
    assert.deepEqual(_readStats(allocator), before);
    assert.deepEqual(_readRange(allocator, 0), { offset: 0, byteLength: 3 });
  }
  assert.equal(allocator.tryAllocate(2), 1);
});

/** Slot ingress distinguishes invalid identifiers, empty slots and double release. */
test('invalid slots throw and valid empty slots have explicit release and read behavior', () => {
  const allocator = new BufferRangeAllocator(20, 3);
  const target = { offset: 123, byteLength: 456 };
  allocator.tryAllocate(5);
  for (const slot of [-1, 3, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => allocator.release(slot), RangeError);
    assert.throws(() => allocator.getRange(slot, target), RangeError);
  }
  assert.equal(allocator.release(2), false);
  assert.throws(() => allocator.getRange(2, target), RangeError);
  assert.deepEqual(target, { offset: 123, byteLength: 456 });
  assert.equal(allocator.release(0), true);
  assert.equal(allocator.release(0), false);
  assert.throws(() => allocator.getRange(0, target), RangeError);
  assert.equal(allocator.allocatedBytes, 0);
  assert.equal(allocator.allocationCount, 0);
});

/** Logical capacity and offsets exceed uint32 while metadata stays bounded by four slots. */
test('logical capacities above 2^32 preserve exact aligned offsets and statistics', () => {
  const extent = 2 ** 32;
  const allocator = new BufferRangeAllocator(extent + 64, 4, 12);
  assert.equal(allocator.tryAllocate(extent), 0);
  assert.equal(allocator.tryAllocate(12), 1);
  assert.deepEqual(_readRange(allocator, 1), { offset: extent + 8, byteLength: 12 });
  assert.deepEqual(_readStats(allocator), {
    capacityBytes: extent + 64,
    allocatedBytes: extent + 12,
    freeBytes: 52,
    allocationCount: 2,
    largestFreeRangeBytes: 44,
    largestAllocatableBytes: 44,
  });
  allocator.release(0);
  assert.equal(allocator.tryAllocate(extent), 0);
  assert.deepEqual(_readRange(allocator, 0), { offset: 0, byteLength: extent });
});

/** Safe integer endpoints remain exact when length addition approaches the numeric limit. */
test('maximum safe capacity supports exact boundary lengths and full-range reuse', () => {
  const capacity = Number.MAX_SAFE_INTEGER;
  const allocator = new BufferRangeAllocator(capacity, 4);
  assert.equal(allocator.tryAllocate(capacity - 2), 0);
  assert.equal(allocator.tryAllocate(2), 1);
  assert.deepEqual(_readRange(allocator, 1), { offset: capacity - 2, byteLength: 2 });
  assert.equal(allocator.allocatedBytes, capacity);
  assert.equal(allocator.tryAllocate(1), BufferRangeAllocator.NO_SPACE);
  allocator.release(0);
  const before = _readStats(allocator);
  assert.equal(allocator.tryAllocate(capacity - 1), BufferRangeAllocator.NO_SPACE);
  assert.deepEqual(_readStats(allocator), before);
  allocator.release(1);
  assert.equal(allocator.tryAllocate(capacity), 0);
  assert.deepEqual(_readRange(allocator, 0), { offset: 0, byteLength: capacity });
});

/** Reject a next aligned start beyond capacity before computing that unsafe address. */
test('near-safe-limit alignment overflow returns NO_SPACE without wrapping or mutation', () => {
  const capacity = Number.MAX_SAFE_INTEGER;
  const allocator = new BufferRangeAllocator(capacity, 3, 8);
  allocator.tryAllocate(capacity - 6);
  const before = _readStats(allocator);
  assert.equal(before.freeBytes, 6);
  assert.equal(before.largestFreeRangeBytes, 6);
  assert.equal(before.largestAllocatableBytes, 0);
  assert.equal(allocator.tryAllocate(1), BufferRangeAllocator.NO_SPACE);
  assert.deepEqual(_readStats(allocator), before);
  assert.deepEqual(_readRange(allocator, 0), { offset: 0, byteLength: capacity - 6 });
  allocator.release(0);
  allocator.tryAllocate(capacity - 7);
  assert.equal(allocator.tryAllocate(7), 1);
  assert.deepEqual(_readRange(allocator, 1), { offset: capacity - 7, byteLength: 7 });
});

/** Very large non-power-of-two alignment still has exact byte-level tail behavior. */
test('safe-integer alignment permits an exact tail and rejects an unusable aligned endpoint', () => {
  const capacity = Number.MAX_SAFE_INTEGER;
  const unusableTail = new BufferRangeAllocator(capacity, 3, capacity);
  unusableTail.tryAllocate(1);
  assert.equal(unusableTail.tryAllocate(1), BufferRangeAllocator.NO_SPACE);
  assert.equal(_readStats(unusableTail).largestFreeRangeBytes, capacity - 1);
  assert.equal(_readStats(unusableTail).largestAllocatableBytes, 0);
  const exactTail = new BufferRangeAllocator(capacity, 3, capacity - 1);
  exactTail.tryAllocate(1);
  assert.equal(exactTail.tryAllocate(1), 1);
  assert.deepEqual(_readRange(exactTail, 1), { offset: capacity - 1, byteLength: 1 });
  assert.equal(exactTail.allocatedBytes, 2);
  assert.equal(exactTail.tryAllocate(1), BufferRangeAllocator.NO_SPACE);
});

/** Output APIs reuse caller containers through allocation, release and statistics updates. */
test('getRange and readStatsInto overwrite reusable caller-owned output containers', () => {
  const allocator = new BufferRangeAllocator(32, 3, 4);
  const range = Object.seal({ offset: -1, byteLength: -1, marker: 'range' });
  const stats = Object.seal({ ..._readStats(allocator), marker: 'stats' });
  allocator.tryAllocate(3);
  assert.equal(allocator.getRange(0, range), undefined);
  assert.equal(allocator.readStatsInto(stats), undefined);
  assert.deepEqual(range, { offset: 0, byteLength: 3, marker: 'range' });
  assert.equal(stats.allocatedBytes, 3);
  allocator.tryAllocate(5);
  allocator.getRange(1, range);
  allocator.readStatsInto(stats);
  assert.deepEqual(range, { offset: 4, byteLength: 5, marker: 'range' });
  assert.equal(stats.allocatedBytes, 8);
  assert.equal(stats.largestFreeRangeBytes, 23);
  assert.equal(stats.largestAllocatableBytes, 20);
  allocator.release(0);
  allocator.readStatsInto(stats);
  assert.equal(stats.allocatedBytes, 5);
  assert.equal(stats.marker, 'stats');
});

for (const alignmentBytes of [1, 4, 8, 12]) {
  /** Exercise a deterministic bounded history without duplicating production placement logic. */
  test(`mixed allocation and release preserve independent invariants at alignment ${alignmentBytes}`, () => {
    const allocator = new BufferRangeAllocator(257, 12, alignmentBytes);
    const live = new Map<number, BufferRange>();
    let seed = 0x51a7 + alignmentBytes;
    let allocations = 0;
    let releases = 0;
    let noSpace = 0;
    for (let step = 0; step < 400; step++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      if (live.size > 0 && seed % 3 === 0) {
        const slot = [...live.keys()][seed % live.size]!;
        assert.equal(allocator.release(slot), true);
        live.delete(slot);
        releases++;
      } else {
        const byteLength = seed % 5 === 0 ? 1 : 1 + (seed % 73);
        const before = _readStats(allocator);
        const slot = allocator.tryAllocate(byteLength);
        if (slot >= 0) {
          let expectedSlot = 0;
          while (live.has(expectedSlot)) {
            expectedSlot++;
          }
          assert.equal(slot, expectedSlot);
          assert.ok(slot < allocator.maximumAllocations);
          const range = _readRange(allocator, slot);
          assert.equal(range.byteLength, byteLength);
          live.set(slot, range);
          allocations++;
        } else {
          assert.ok(slot === BufferRangeAllocator.NO_SPACE || slot === BufferRangeAllocator.NO_SLOT);
          assert.deepEqual(_readStats(allocator), before);
          if (slot === BufferRangeAllocator.NO_SPACE) {
            noSpace++;
          }
        }
      }
      _assertInvariants(allocator, live);
    }
    assert.ok(allocations > 0 && releases > 0 && noSpace > 0);
    for (const slot of live.keys()) {
      assert.equal(allocator.release(slot), true);
    }
    live.clear();
    _assertInvariants(allocator, live);
    assert.equal(_readStats(allocator).largestAllocatableBytes, allocator.capacityBytes);
  });
}
