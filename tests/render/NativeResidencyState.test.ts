import test from 'node:test';
import assert from 'node:assert/strict';
import { NativeResidencyState } from '../../src/render/features/virtualGeometry/NativeResidencyState.js';

test('resource quota eviction filters global LRU to its own unlocked live slots', () => {
  const state = new NativeResidencyState(100, 100, 8, 2);
  const root = state.reserve(20, 20);
  const other = state.reserve(20, 20);
  const detail = state.reserve(20, 20);
  state.pin(root);
  state.touch(detail);
  const own = new Int16Array([root, -1, detail]);
  assert.equal(state.oldestUnpinned(), other);
  assert.equal(state.oldestUnpinned(own), detail);
  state.pin(detail);
  assert.equal(state.oldestUnpinned(own), -1);
  assert.equal(state.oldestUnpinned(), other);
});

test('one page retains paired local extents in one BANK while total residency spans two BANKs', () => {
  const state = new NativeResidencyState(10, 20, 4, 2);
  const root = state.reserve(6, 12);
  state.pin(root);
  const detail = state.reserve(8, 16);

  assert.equal(state.bank[root], 0);
  assert.equal(state.bank[detail], 1);
  assert.equal(state.vertexBase[detail], 0);
  assert.equal(state.indexBase[detail], 0);
  assert.equal(state.usedVertices, 14);
  assert.equal(state.usedIndices, 28);
  assert.equal(state.reserve(5, 8), -1);
  assert.equal(state.usedVertices, 14);
  assert.equal(state.oldestUnpinned(), detail);
  assert.equal(state.release(root), false);
  const generation = state.generation[detail]!;
  assert.equal(state.release(detail), true);
  const reloaded = state.reserve(8, 16);
  assert.equal(reloaded, detail);
  assert.equal(state.bank[reloaded], 1);
  assert.equal(state.generation[reloaded], generation + 1);
});

test('free vertices in one BANK and free indices in another cannot form a torn reservation', () => {
  const state = new NativeResidencyState(10, 10, 4, 2);
  state.reserve(9, 1);
  state.reserve(2, 8);
  assert.equal(state.reserve(8, 8), -1);
  assert.equal(state.usedVertices, 11);
  assert.equal(state.usedIndices, 9);
  assert.throws(() => new NativeResidencyState(10, 10, 4, 0), RangeError);
  assert.throws(() => new NativeResidencyState(10, 10, 4, 65), RangeError);
});

test('shared pages charge compact output copies without allocating duplicate source indices', () => {
  const state = new NativeResidencyState(20, 30, 6, 2);
  const repeated = state.reserve(4, 6, 24);
  const local = state.reserve(4, 6);
  const otherBank = state.reserve(4, 6);
  assert.equal(state.bank[repeated], 0);
  assert.equal(state.bank[local], 0);
  assert.equal(state.indexBase[local], 6);
  assert.equal(state.bank[otherBank], 1);
  assert.equal(state.usedIndices, 18);
  assert.equal(state.release(repeated), true);
  const restored = state.reserve(4, 6, 24);
  assert.equal(state.bank[restored], 0);
  assert.equal(state.indexBase[restored], 0);
});

test('paired vertex/index reservations fail atomically and reuse released physical addresses', () => {
  const state = new NativeResidencyState(100, 200, 4);
  const a = state.reserve(30, 60);
  const b = state.reserve(40, 80);
  assert.equal(state.vertexBase[a], 0);
  assert.equal(state.indexBase[b], 60);
  assert.equal(state.reserve(40, 10), -1);
  assert.equal(state.usedVertices, 70);
  assert.equal(state.usedIndices, 140);
  const generation = state.generation[b];
  assert.equal(state.release(b), true);
  const c = state.reserve(40, 80);
  assert.equal(c, b);
  assert.equal(state.vertexBase[c], 30);
  assert.equal(state.indexBase[c], 60);
  assert.equal(state.generation[c], generation! + 1);
});
test('root, accepted cut, pending cut and installation references hold independent lifetime pins', () => {
  const state = new NativeResidencyState(100, 200, 4);
  const root = state.reserve(10, 20);
  const detail = state.reserve(50, 90);
  state.pin(root);
  state.pin(detail);
  state.pin(detail);
  assert.equal(state.release(root), false);
  assert.equal(state.release(detail), false);
  state.unpin(detail);
  assert.equal(state.release(detail), false);
  state.unpin(detail);
  assert.equal(state.release(detail), true);
  assert.equal(state.usedVertices, 10);
  assert.equal(state.usedIndices, 20);
});
test('fragmented ranges are never overcommitted and least recently used ignores protected pages', () => {
  const state = new NativeResidencyState(100, 100, 4);
  const a = state.reserve(30, 30);
  const b = state.reserve(30, 30);
  const c = state.reserve(30, 30);
  state.pin(a);
  state.touch(c);
  assert.equal(state.oldestUnpinned(), b);
  assert.equal(state.release(b), true);
  assert.equal(state.reserve(40, 40), -1);
  assert.equal(state.release(c), true);
  const d = state.reserve(60, 60);
  assert.equal(state.vertexBase[d], 30);
  assert.equal(state.indexBase[d], 30);
  assert.equal(state.release(a), false);
});
test('creation admits finite aligned buffer capacities and slot bounds only once', () => {
  assert.throws(() => new NativeResidencyState(0, 100, 4), RangeError);
  assert.throws(() => new NativeResidencyState(100, 100, 4097), RangeError);
  assert.equal(new NativeResidencyState(100, 100, 4096).maximumPages, 4096);
  const state = new NativeResidencyState(4, 4, 1);
  const a = state.reserve(4, 4);
  assert.notEqual(a, -1);
  assert.equal(state.reserve(1, 1), -1);
  assert.equal(state.release(a), true);
  assert.equal(state.usedVertices, 0);
  assert.equal(state.usedIndices, 0);
});

test('reclaim probes use the last pin and reopen fragmented vertex gaps on unpin', () => {
  const state = new NativeResidencyState(12, 24, 4);
  const left = state.reserve(4, 1);
  const middle = state.reserve(4, 1);
  const right = state.reserve(4, 1);
  state.pin(middle);
  state.pin(middle);
  const request = [{ vertices: 8, indices: 2, compactIndices: 2 }];
  assert.equal(state.planGroupEvictions(request, []), undefined);
  state.unpin(middle);
  assert.equal(state.planGroupEvictions(request, []), undefined);
  state.unpin(middle);
  assert.deepEqual(state.planGroupEvictions(request, [right]), [left, middle]);
  assert.equal(state.usedVertices, 12);
  state.pin(middle);
  assert.equal(state.planGroupEvictions(request, []), undefined);
});

test('group reclamation charges compact copies and keeps vertex and index bounds in the same BANK', () => {
  const state = new NativeResidencyState(10, 10, 6, 2);
  const a = state.reserve(8, 1, 1);
  const b = state.reserve(3, 2, 8);
  const victim = state.reserve(1, 1);
  state.pin(a);
  state.pin(b);
  const request = [{ vertices: 6, indices: 2, compactIndices: 7 }];
  assert.equal(state.planGroupEvictions(request, []), undefined);
  state.unpin(b);
  assert.deepEqual(state.planGroupEvictions(request, [victim]), [b]);
  assert.equal(state.release(b), true);
  assert.equal(state.reserve(6, 2, 7), b);
});
