import assert from 'node:assert/strict';
import test from 'node:test';
import { Color, JulianDate, TimeInterval } from '@cesium/core';
import { TimelineTrack } from '../../widgets/Source/Timeline/TimelineTrack.js';
import type { TimelineRenderState } from '../../widgets/Source/Timeline/Timeline.js';

const epoch = JulianDate.fromIso8601('2026-10-21T00:00:00Z');
/**
 * @private Supply a fixed numeric interval;no copy of the coverage algorithm is used.
 */
function _interval(start: number, stop: number): TimeInterval {
  return new TimeInterval({
    start: JulianDate.addSeconds(epoch, start, new JulianDate()),
    stop: JulianDate.addSeconds(epoch, stop, new JulianDate()),
  });
}
/**
 * @private Observe only the external Canvas2D draw boundary of the real production track.
 */
function _paint(start: number, stop: number) {
  const draws: number[][] = [];
  const context = {
    fillStyle: '',
    /** Capture the actual fill rectangle. */ fillRect(x: number, y: number, width: number, height: number) {
      draws.push([x, y, width, height]);
    },
  };
  const state: TimelineRenderState = {
    startTime: 0,
    startJulian: epoch,
    epochJulian: epoch,
    duration: 10,
    timeBarWidth: 100,
    y: 3,
    /** Map seconds to the fixed fixture width. */ getAlpha(time) {
      return time / 10;
    },
  };
  new TimelineTrack(_interval(start, stop), 6, Color.RED).render(
    context as unknown as CanvasRenderingContext2D,
    state
  );
  return draws;
}
test('TimelineTrack paints a fully covering interval once', () =>
  assert.deepEqual(_paint(-5, 15), [[0, 3, 100, 6]]));
test('TimelineTrack paints the background and clipped partial interval', () =>
  assert.deepEqual(_paint(2, 6), [
    [0, 3, 100, 6],
    [20, 3, 40, 6],
  ]));
test('TimelineTrack retains the original one-pixel interval edge', () =>
  assert.deepEqual(_paint(2, 2), [
    [0, 3, 100, 6],
    [20, 3, 1, 6],
  ]));
test('TimelineTrack outside the view performs no draw', () => assert.deepEqual(_paint(20, 30), []));
test('TimelineTrack validates row dimensions at construction', () => {
  for (const height of [0, -1, NaN, Infinity]) {
    assert.throws(() => new TimelineTrack(_interval(0, 1), height), TypeError);
  }
});
