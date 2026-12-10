import assert from 'node:assert/strict';
import test from 'node:test';
import { ModelGapRecorder } from './ModelGapRecorder.js';

/** Exercise the actual recorder with explicit native-boundary observations,not a copied gap algorithm. */
function frame(r: ModelGapRecorder, at: number, serial: number, accepted = true): number {
  const b = r.begin(at, at + 0.1, serial);
  r.values[b + 3] = at + 0.2;
  r.values[b + 4] = at + 0.3;
  return r.end(at + 0.4, serial + Number(accepted));
}

/** A rejected submission cannot use its attempted timestamp as an accepted interval. */
test('first accepted gap retains two subsequent native callbacks and then freezes', () => {
  const r = new ModelGapRecorder();
  r.arm(0, 1000);
  assert.equal(frame(r, 1, 0), 0);
  assert.equal(frame(r, 10, 1, false), 0);
  assert.equal(frame(r, 31, 1), 1);
  assert.equal(r.eventPrevious, 1.2);
  assert.equal(r.eventNext, 31.2);
  assert.equal(frame(r, 35, 2), 0);
  assert.equal(frame(r, 39, 3), 2);
  const data = r.snapshot();
  assert.equal(data.outcome, 'event');
  assert.equal(data.event!.intervalMs, 30);
  assert.equal(data.rows.length, 5);
  assert.equal(data.rows.at(-1)![5], 4);
  assert.ok(data.numericBytes < 1048576);
  const end = r.ended;
  r.stop(999, 'interrupted');
  assert.equal(r.ended, end);
  assert.throws(() => r.arm(1000, 100), /rearmed/);
});
/** No-event windows terminate on the actual callback boundary; no synthetic frame is requested. */
test('deadline and ring wrap retain real order and explicit overwritten history', () => {
  const r = new ModelGapRecorder();
  for (let i = 0; i < 8200; i++) {
    frame(r, i, i);
  }
  r.arm(8200, 10);
  frame(r, 8201, 8200);
  assert.equal(frame(r, 8211, 8201), 2);
  const data = r.snapshot();
  assert.equal(data.outcome, 'deadline');
  assert.equal(data.event, null);
  assert.equal(data.rows.length, 8192);
  assert.equal(data.firstRetainedIndex, 10);
  assert.equal(data.rows[0]![0], 10);
  assert.equal(data.rows.at(-1)![0], 8211);
  assert.equal(data.maximumIntervalMs, 10);
});
/** A host stop keeps a partial-failure outcome rather than converting it into no-event success. */
test('admission and interrupted capture are explicit', () => {
  const r = new ModelGapRecorder();
  assert.throws(() => r.arm(0, 60001), RangeError);
  assert.throws(() => r.snapshot(), /Stop/);
  r.arm(10, 100);
  r.stop(20, 'interrupted');
  assert.equal(r.snapshot().outcome, 'interrupted');
});
