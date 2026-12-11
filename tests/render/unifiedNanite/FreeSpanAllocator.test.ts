import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FreeSpanAllocator,
  SlotFreelist,
} from '../../../src/render/features/virtualGeometry/unified/FreeSpanAllocator.js';

test('SlotFreelist allocates lowest free slot across word boundaries and supports grow', () => {
  const freelist = new SlotFreelist(70);
  assert.equal(freelist.capacity, 70);
  assert.equal(freelist.freeCount, 70);

  for (let i = 0; i < 70; i++) {
    assert.equal(freelist.allocateLowest(), i);
  }
  assert.equal(freelist.allocateLowest(), -1);
  assert.equal(freelist.usedCount, 70);

  // Free across summary/word boundaries (0, 31, 32, 63, 69) and verify lowest-first reuse.
  freelist.free(63);
  freelist.free(32);
  freelist.free(31);
  freelist.free(69);
  freelist.free(0);
  assert.equal(freelist.isAllocated(0), false);
  assert.equal(freelist.allocateLowest(), 0);
  assert.equal(freelist.allocateLowest(), 31);
  assert.equal(freelist.allocateLowest(), 32);
  assert.equal(freelist.allocateLowest(), 63);
  assert.equal(freelist.allocateLowest(), 69);
  assert.equal(freelist.allocateLowest(), -1);

  freelist.free(0);
  assert.throws(() => freelist.free(0), /double-free/i);
  assert.throws(() => freelist.free(70), RangeError);

  freelist.grow(100);
  assert.equal(freelist.capacity, 100);
  assert.equal(freelist.allocateLowest(), 0);
  assert.equal(freelist.allocateLowest(), 70);
});

test('FreeSpanAllocator coalesces adjacent spans and supports aligned allocations', () => {
  const alloc = new FreeSpanAllocator(32);
  const a = alloc.allocate(6);
  const b = alloc.allocate(5, 4);
  const c = alloc.allocate(8);
  assert.equal(a, 0);
  assert.equal(b, 8);
  assert.equal(c, 13);
  assert.equal(alloc.usedWords, 19);

  // Free middle (b) -> creates [6, 13) since [6, 8) was padding gap before b.
  alloc.free(b, 5);
  assert.equal(alloc.largestFreeSpan, 11); // [21, 32) is 11, [6, 13) is 7

  // Free a and c -> merges [0, 6) + [6, 13) + [13, 21) + [21, 32) back into 32.
  alloc.free(a, 6);
  alloc.free(c, 8);
  assert.equal(alloc.usedWords, 0);
  assert.equal(alloc.largestFreeSpan, 32);

  assert.throws(() => alloc.free(0, 4), /Double-free|overlapping/);
  alloc.grow(64);
  assert.equal(alloc.largestFreeSpan, 64);
});
