import assert from 'node:assert/strict';
import { it } from 'node:test';
import { FrameLoadBudget } from '../../src/render/pipeline/FrameLoadBudget.js';
/** Match Jasmine's original close-to precision without copying the budget algorithm. */
function _close(actual: number, expected: number, digits = 8): void {
  assert.ok(Math.abs(actual - expected) < 0.5 * 10 ** -digits, `${actual} != ${expected}`);
}

it('does not enlarge a completed-frame window after a late render', () => {
  const budget = new FrameLoadBudget();
  for (let index = 0; index < 10; index++) {
    budget.observeAnimationFrameTimestamp(index * 4.1);
  }
  _close(budget.getFrameDeadline(100, 102)!, 104.05);
  _close(budget.getFrameDeadline(100, 103.3)!, 104.1);
  _close(budget.getFrameDeadline(100, 105)!, 104.1);
  assert.equal(budget.diagnostics.reserveMs, 0.75);
  assert.equal(budget.diagnostics.loadTimeRatio, 0.5);
  budget.destroy();
});
it('does not replace unconfirmed cadence with a fresh loading interval', () => {
  const budget = new FrameLoadBudget();
  budget.observeAnimationFrameTimestamp(0);
  budget.observeAnimationFrameTimestamp(4.1);
  assert.equal(budget.getFrameDeadline(100, 102), 100);
  assert.equal(budget.getFrameDeadline(undefined), undefined);
  budget.destroy();
});
it('uses the supplied rAF interval and preserves a submission reserve', () => {
  let now = 100;
  const budget = new FrameLoadBudget({
    now: () => now,
    frameIntervalMs: 16,
    reserveMs: 1,
    maximumLoadSliceMs: 5,
  });
  budget.setFrameTimestamp(0);
  budget.beginFrame();
  now = 104;
  _close(budget.getLoadQueueTimeSlice(), 5, 10);
  budget.endFrame();
  budget.setFrameTimestamp(4);
  budget.beginFrame();
  now = 106;
  _close(budget.diagnostics.frameIntervalMs, 4, 10);
  _close(budget.getLoadQueueTimeSlice(), 1, 10);
  budget.endFrame();
});
it('measures one interval after frames that did not render', () => {
  let now = 0;
  const budget = new FrameLoadBudget({
    now: () => now,
    frameIntervalMs: 16,
    reserveMs: 1,
    maximumLoadSliceMs: 5,
  });
  budget.setFrameTimestamp(0);
  budget.beginFrame();
  budget.endFrame();
  for (let t = 4; t <= 3000; t += 4) {
    budget.setFrameTimestamp(t);
  }
  budget.setFrameTimestamp(3004);
  now = 3004;
  budget.beginFrame();
  _close(budget.diagnostics.frameIntervalMs, 4, 10);
  now = 3005;
  _close(budget.getLoadQueueTimeSlice(), 2, 10);
  budget.endFrame();
});
it('returns no queue budget after the render portion consumes the interval', () => {
  let now = 0;
  const budget = new FrameLoadBudget({
    now: () => now,
    frameIntervalMs: 4,
    reserveMs: 0.5,
    maximumLoadSliceMs: 2,
  });
  budget.beginFrame();
  now = 10;
  assert.equal(budget.getLoadQueueTimeSlice(), 0);
  budget.abortFrame();
  assert.equal(budget.getLoadQueueTimeSlice(), 0);
});
it('limits newly ready WebGPU preparation to the current frame quota', () => {
  let now = 0;
  const budget = new FrameLoadBudget({ now: () => now, maximumPreparationOperations: 2 });
  budget.beginFrame();
  assert.equal(budget.tryAcquirePreparationSlot(), true);
  assert.equal(budget.tryAcquirePreparationSlot(), true);
  assert.equal(budget.tryAcquirePreparationSlot(), false);
  assert.equal(budget.diagnostics.preparationOperations, 2);
  now = 1;
  budget.endFrame();
  assert.equal(budget.diagnostics.preparationOperations, 0);
  assert.equal(budget.tryAcquirePreparationSlot(), true);
});
it('does not retain frame state after destroy', () => {
  let now = 0;
  const budget = new FrameLoadBudget({ now: () => now });
  budget.beginFrame();
  budget.destroy();
  now = 2;
  assert.equal(budget.getLoadQueueTimeSlice(), 0);
  assert.equal(budget.diagnostics.lastFrameDurationMs, 0);
});

it('confirms cadence with disjoint nine-interval medians and never expands it after slower delivery', () => {
  const budget = new FrameLoadBudget();
  let timestamp = 0;
  budget.observeAnimationFrameTimestamp(timestamp);
  for (const gap of [0.1, 0.1, 0.1, 0.1, 4, 4, 4, 4, 4]) {
    budget.observeAnimationFrameTimestamp((timestamp += gap));
  }
  _close(budget.diagnostics.fastestAnimationFrameIntervalMs!, 4);
  for (let i = 0; i < 9; i++) {
    budget.observeAnimationFrameTimestamp((timestamp += 16));
  }
  _close(budget.diagnostics.fastestAnimationFrameIntervalMs!, 4);
  for (let i = 0; i < 9; i++) {
    budget.observeAnimationFrameTimestamp((timestamp += 2));
  }
  _close(budget.diagnostics.fastestAnimationFrameIntervalMs!, 2);
});
it('keeps internal frame hooks free of parameter validation and JSON normalization', () => {
  let now = 0;
  const budget = new FrameLoadBudget({ now: () => now });
  const finite = Number.isFinite;
  const safe = Number.isSafeInteger;
  const stringify = JSON.stringify;
  try {
    Number.isFinite = () => {
      throw new Error('frame validation');
    };
    Number.isSafeInteger = () => {
      throw new Error('frame validation');
    };
    JSON.stringify = () => {
      throw new Error('frame serialization');
    };
    for (let index = 0; index < 10; index++) {
      budget.observeAnimationFrameTimestamp(index * 4);
      budget.setFrameTimestamp(index * 4);
      budget.beginFrame();
      now++;
      budget.getLoadQueueTimeSlice();
      budget.tryAcquirePreparationSlot();
      budget.endFrame();
      budget.getFrameDeadline(index * 4, now);
    }
    budget.abortFrame();
  } finally {
    Number.isFinite = finite;
    Number.isSafeInteger = safe;
    JSON.stringify = stringify;
  }
  assert.equal(budget.diagnostics.fastestAnimationFrameIntervalMs, 4);
});
it('validates new budget configuration once at construction', () => {
  for (const options of [
    { now: 1 },
    { frameIntervalMs: 0 },
    { reserveMs: -1 },
    { maximumLoadSliceMs: NaN },
    { maximumPreparationOperations: 1.5 },
  ]) {
    assert.throws(() => new FrameLoadBudget(options as never), TypeError);
  }
});
