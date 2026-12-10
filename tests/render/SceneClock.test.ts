import assert from 'node:assert/strict';
import test from 'node:test';
import { Clock, ClockRange, ClockStep, JulianDate } from '@cesium/core';
import { SceneClock } from '../../src/render/scene/SceneClock.js';

const start = JulianDate.fromIso8601('2026-10-09T00:00:00Z');

/** Original Core/Clock defaults remain authoritative, rather than being reimplemented by MapZeta. */
test('uses the native core Clock and its original defaults', () => {
  const clock = new SceneClock({});
  assert.ok(clock.native instanceof Clock);
  assert.equal(clock.native.shouldAnimate, false);
  assert.equal(clock.native.canAnimate, true);
  assert.equal(clock.native.clockStep, ClockStep.SYSTEM_CLOCK_MULTIPLIER);
  assert.equal(clock.native.clockRange, ClockRange.UNBOUNDED);
  assert.equal(clock.native.multiplier, 1);
  assert.equal(JulianDate.secondsDifference(clock.native.stopTime, clock.native.startTime), 86400);
});

/** Original Worker Clock tick result values, adapted to the explicit config API. */
test('preserves ordered configuration and native per-tick results', () => {
  const clock = new SceneClock({
    currentTime: start,
    clockStep: ClockStep.TICK_DEPENDENT,
    shouldAnimate: true,
  });
  clock.configure({ multiplier: 2 });
  const first = clock.tick();
  clock.configure({ multiplier: 3 });
  const second = clock.tick();
  assert.equal(JulianDate.secondsDifference(first, start), 2);
  assert.equal(JulianDate.secondsDifference(second, start), 5);
});

/** Original native setter side effects and ordering must survive config/wire translation. */
test('preserves SYSTEM_CLOCK setter side effects and later multiplier writes', () => {
  const clock = new SceneClock({ currentTime: start });
  clock.configure({ clockStep: ClockStep.SYSTEM_CLOCK });
  assert.equal(clock.native.multiplier, 1);
  assert.equal(clock.native.shouldAnimate, true);
  clock.configure({ multiplier: -2 });
  assert.equal(clock.native.clockStep, ClockStep.SYSTEM_CLOCK_MULTIPLIER);
  assert.equal(clock.native.multiplier, -2);
});

/** Original multiple-stop ordering and pre-tick state are native Clock facts. */
test('preserves multiple stop events and their pre-tick state in the Worker', () => {
  const clock = new SceneClock({
    startTime: start,
    stopTime: JulianDate.addSeconds(start, 10, new JulianDate()),
    currentTime: start,
    clockStep: ClockStep.TICK_DEPENDENT,
    clockRange: ClockRange.LOOP_STOP,
    multiplier: 25,
    shouldAnimate: true,
  });
  const events: [string, number][] = [];
  clock.native.onStop.addEventListener((value) => {
    events.push(['stop', JulianDate.secondsDifference(value.currentTime, start)]);
  });
  clock.native.onTick.addEventListener((value) => {
    events.push(['tick', JulianDate.secondsDifference(value.currentTime, start)]);
  });
  assert.equal(JulianDate.secondsDifference(clock.tick(), start), 5);
  assert.deepEqual(events, [
    ['stop', 0],
    ['stop', 0],
    ['tick', 5],
  ]);
});

/** Original clamp behavior includes reverse playback at the start boundary. */
test('preserves native clamping in both time directions', () => {
  const clock = new SceneClock({
    startTime: start,
    stopTime: JulianDate.addSeconds(start, 10, new JulianDate()),
    currentTime: start,
    clockStep: ClockStep.TICK_DEPENDENT,
    clockRange: ClockRange.CLAMPED,
    multiplier: 20,
    shouldAnimate: true,
  });
  assert.equal(JulianDate.secondsDifference(clock.tick(), start), 10);
  clock.configure({ multiplier: -30 });
  assert.equal(JulianDate.secondsDifference(clock.tick(), start), 0);
});

/** shouldAnimate stops simulated time without stopping native tick events or rendered frames. */
test('keeps tick events with paused simulated time and canAnimate gating', () => {
  const clock = new SceneClock({
    currentTime: start,
    clockStep: ClockStep.TICK_DEPENDENT,
    shouldAnimate: false,
  });
  let ticks = 0;
  clock.native.onTick.addEventListener(() => {
    ticks++;
  });
  clock.tick();
  assert.equal(JulianDate.equals(clock.native.currentTime, start), true);
  clock.configure({ shouldAnimate: true, canAnimate: false });
  clock.tick();
  assert.equal(JulianDate.equals(clock.native.currentTime, start), true);
  assert.equal(ticks, 2);
});

/** TAI values cross the boundary without an ISO round trip or a second UTC conversion. */
test('preserves sub-millisecond TAI components and caller ownership', () => {
  const value = JulianDate.clone(start);
  value.secondsOfDay += 0.00001;
  const clock = new SceneClock({ currentTime: value });
  assert.equal(clock.native.currentTime.secondsOfDay, value.secondsOfDay);
  assert.notEqual(clock.native.currentTime, value);
  const snapshot = clock.snapshot();
  snapshot.currentTime.secondsOfDay += 1;
  assert.equal(clock.native.currentTime.secondsOfDay, value.secondsOfDay);
});

/** Native tick returns a fresh currentTime alias; retaining an old alias must not seek the clock. */
test('retires the original current-time alias on each native tick', () => {
  const clock = new SceneClock({
    currentTime: start,
    clockStep: ClockStep.TICK_DEPENDENT,
    shouldAnimate: true,
  });
  const alias = clock.native.currentTime;
  clock.tick();
  assert.notEqual(clock.native.currentTime, alias);
  assert.equal(JulianDate.equals(alias, start), true);
  alias.secondsOfDay += 5;
  assert.equal(JulianDate.secondsDifference(clock.native.currentTime, start), 1);
});

/** Runtime updates validate a whole proposed interval before touching any native field. */
test('rejects invalid configuration without changing native state', () => {
  const clock = new SceneClock({ currentTime: start });
  const before = clock.snapshot();
  assert.throws(() => clock.configure({ multiplier: Infinity }), TypeError);
  assert.throws(
    () => clock.configure({ clockRange: ClockRange.LOOP_STOP, stopTime: start }),
    /positive duration/
  );
  assert.deepEqual(clock.snapshot(), before);
});
