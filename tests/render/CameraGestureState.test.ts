import assert from 'node:assert/strict';
import { it } from 'node:test';
import { CameraGestureState } from '../../src/render/scene/CameraGestureState.js';
it('gesture storage retains first start/final end and reuses its direct result across turns', () => {
  const state = new CameraGestureState();
  state.begin({ x: 10, y: 20 }, 1000);
  for (const [from, to] of [
    [10, 20],
    [20, 30],
  ]) {
    state.move({ x: from!, y: 20 }, { x: to!, y: 40 });
  }
  const first = state.consume(1000, 0.9, true)!;
  assert.equal(first.inertia, false);
  assert.equal(first.startPosition.x, 10);
  assert.equal(first.endPosition.x, 30);
  state.move({ x: 30, y: 40 }, { x: 50, y: 60 });
  assert.equal(state.consume(1017, 0.9, true), first);
  assert.equal(first.startPosition.x, 30);
  assert.equal(first.endPosition.x, 50);
});
it('wheel inertia uses the latest wheel movement rather than the pointer previous-turn rule', () => {
  const state = new CameraGestureState();
  state.receiveWheel({ x: 10, y: 20 }, 10, 1000);
  state.consume(1000, 0.8, true);
  state.receiveWheel({ x: 10, y: 20 }, 40, 1017);
  state.consume(1017, 0.8, true);
  const next = state.consume(1017, 0.8, true)!;
  assert.equal(next.inertia, true);
  assert.equal(next.startPosition.y, 0);
  assert.equal(next.endPosition.y, 20);
});
it('group inertia can be disabled and reenabled without discarding its independent source data', () => {
  const state = new CameraGestureState();
  state.receiveWheel({ x: 10, y: 20 }, 40, 1000);
  assert.equal(state.consume(1000, 0.8, false)!.inertia, false);
  assert.equal(state.consume(1017, 0.8, false), undefined);
  assert.equal(state.consume(1017, 0.8, true)!.inertia, true);
  state.reset();
  assert.equal(state.consume(1034, 0.8, true), undefined);
});
it('a held pointer, long release or coefficient one cannot synthesize another movement', () => {
  const state = new CameraGestureState();
  state.begin({ x: 0, y: 0 }, 1000);
  for (const time of [1000, 1017]) {
    state.move({ x: 0, y: 0 }, { x: 20, y: 20 });
    state.consume(time, 0.8, true);
  }
  assert.equal(state.consume(1034, 0.8, true), undefined);
  state.release(1500);
  assert.equal(state.consume(1517, 0.8, true), undefined);
  state.receiveWheel({ x: 0, y: 0 }, 40, 1600);
  state.consume(1600, 1, true);
  assert.equal(state.consume(1617, 1, true), undefined);
});
