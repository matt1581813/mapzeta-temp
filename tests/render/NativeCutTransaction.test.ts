import test from 'node:test';
import assert from 'node:assert/strict';
import { NativeCutTransaction } from '../../src/render/features/virtualGeometry/NativeCutTransaction.js';
test('an unaccepted candidate leaves the committed cut and slot unchanged', () => {
  const cut = new NativeCutTransaction();
  assert.equal(cut.stage(4, 12), 1);
  assert.equal(cut.settle(12), false);
  assert.equal(cut.activeRevision, -1);
  assert.equal(cut.activeSlot, 0);
  assert.equal(cut.pending, false);
});
test('accepted serial commits the candidate even when a later frame observer throws', () => {
  const cut = new NativeCutTransaction();
  cut.stage(4, 12);
  assert.equal(cut.settle(13), true);
  assert.equal(cut.activeRevision, 4);
  assert.equal(cut.activeSlot, 1);
  assert.equal(cut.stage(9, 13), 0);
  assert.equal(cut.settle(14), true);
  assert.equal(cut.activeRevision, 9);
  assert.equal(cut.activeSlot, 0);
});
test('settlement is idempotent and rejection does not recycle the committed slot', () => {
  const cut = new NativeCutTransaction();
  cut.stage(1, 0);
  cut.settle(1);
  cut.stage(2, 1);
  cut.settle(1);
  assert.equal(cut.activeRevision, 1);
  assert.equal(cut.activeSlot, 1);
  assert.equal(cut.stage(3, 1), 0);
  assert.equal(cut.settle(2), true);
  assert.equal(cut.settle(2), false);
  assert.equal(cut.activeRevision, 3);
});
