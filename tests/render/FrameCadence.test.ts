import assert from 'node:assert/strict';
import test from 'node:test';
import { FrameCadence } from '../../src/render/runtime/FrameCadence.js';

/** Replay only external timestamps; all admission math runs in the production cadence implementation. */
function replay(
  cadence: FrameCadence,
  inputRate: number,
  seconds: number,
  quantum: number,
  phase: number
): number {
  let accepted = 0;
  for (let i = 1; i <= Math.floor(inputRate * seconds); i++) {
    accepted += Number(cadence.isFrameDue(Math.round(((i * 1000) / inputRate + phase) / quantum) * quantum));
  }
  return accepted;
}

/** Preserve the original 240 Hz timestamp quantization defect regression. */
test('admits every quantized 240 Hz callback at every original clock phase', () => {
  for (const phase of [0, 0.3, 1, 2, 12345678.9]) {
    assert.equal(replay(new FrameCadence(240), 240, 10, 0.1, phase), 2400);
  }
});

for (const target of [30, 60, 120, 240]) {
  for (const source of [30, 59.94, 60, 90, 120, 144, 165, 239.76, 240, 240.1, 360, 480, 1000]) {
    /** Preserve all original rate/resolution/phase combinations, including slower sources. */
    test(`caps ${source} Hz callbacks at ${target} FPS without phase starvation`, () => {
      for (const quantum of [0.005, 0.1, 1]) {
        for (const phase of [0, 0.3, 1, 2, 12345678.9]) {
          const count = replay(new FrameCadence(target), source, 10, quantum, phase);
          if (source <= target) {
            assert.equal(count, Math.floor(source * 10));
          } else {
            assert.ok(Math.abs(count - target * 10) <= 1);
          }
        }
      }
    });
  }
}

/** The original ten-minute timestamp replay is a CPU numerical test, not a wall-clock long performance run. */
test('does not exceed the long-term cap for slightly faster callbacks', () => {
  const count = replay(new FrameCadence(240), 240.1, 600, 0.1, 43210.3);
  assert.ok(count >= 143999 && count <= 144001);
});

/** Preserve original no-catch-up values exactly after a long pause. */
test('forgets missed slots after a long pause', () => {
  const cadence = new FrameCadence(60);
  assert.deepEqual(
    [500, 505, 10000, 10000, 10001, 10002, 10016.7].map((time) => cadence.isFrameDue(time)),
    [true, false, true, false, false, false, true]
  );
});

/** Stable configuration must not reset timing every time a caller repeats the same rate. */
test('keeps unlimited callbacks and resets only on a changed rate', () => {
  const cadence = new FrameCadence(null);
  assert.equal(cadence.isFrameDue(1), true);
  assert.equal(cadence.isFrameDue(1), true);
  cadence.setTargetFrameRate(240);
  assert.equal(cadence.isFrameDue(2), true);
  assert.equal(cadence.isFrameDue(3), false);
  cadence.setTargetFrameRate(240);
  assert.equal(cadence.isFrameDue(3), false);
  cadence.setTargetFrameRate(30);
  assert.equal(cadence.isFrameDue(3), true);
  assert.equal(cadence.isFrameDue(4), false);
  cadence.setTargetFrameRate(null);
  assert.equal(cadence.isFrameDue(4), true);
});

/** Restart reset is used by the real scheduler's explicit stop/start transition. */
test('starts a new cadence without inheriting paused time', () => {
  const cadence = new FrameCadence(60);
  assert.equal(cadence.isFrameDue(100), true);
  assert.equal(cadence.isFrameDue(101), false);
  cadence.reset();
  assert.equal(cadence.isFrameDue(101), true);
  assert.equal(cadence.isFrameDue(102), false);
});
