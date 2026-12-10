import test from 'node:test';
import assert from 'node:assert/strict';
import { ClockRange, ClockStep, JulianDate } from '@cesium/core';
import { ClockHandle } from '../../src/main/ClockHandle.js';
import { FrameTaskBinding } from '../../src/main/tasks/FrameTaskBinding.js';
import type { MainFrameClock, MainTaskHost } from '../../src/main/tasks/FrameTaskBinding.js';
import { SceneClock } from '../../src/render/scene/SceneClock.js';
import { readClockState } from '../../src/shared/protocol/ClockProtocol.js';
import type { ClockState } from '../../src/shared/protocol/ClockProtocol.js';
import type { SceneOperation } from '../../src/shared/protocol/SceneProtocol.js';
import type { FrameTaskOperation } from '../../src/shared/protocol/FrameTaskProtocol.js';
type ClockOperation = Extract<SceneOperation, { type: 'configureClock' | 'tickClock' }>;
const start = JulianDate.fromIso8601('2026-10-18T04:00:00Z');

/** External transport/rAF boundary only;Clock math,wire admission,public handle and the main queue are actual production implementations. */
class Host implements MainTaskHost<object>, MainFrameClock {
  readonly scene = {};
  readonly signals = new EventTarget();
  readonly native = new SceneClock({ currentTime: start, shouldAnimate: false });
  readonly commands: ClockOperation[] = [];
  readonly subscriptions: FrameTaskOperation[] = [];
  readonly errors: Error[] = [];
  readonly callbacks = new Map<number, FrameRequestCallback>();
  readonly tasks = new FrameTaskBinding(this, this);
  readonly clock: ClockHandle;
  live = true;
  private _id = 0;
  snapshot: { clock: ClockState } = { clock: readClockState(this.native.snapshot()) };
  /** Publish a real received native initial state before exposing the public Clock. */
  constructor() {
    this.clock = new ClockHandle(this, this.tasks);
  }
  /** Reject real owner-lifetime misuse at the API boundary. */
  requireLive(): void {
    if (!this.live) {
      throw new Error('Clock host closed');
    }
  }
  /** Native postMessage clones synchronously and replies on a later turn;the real SceneClock executes the command. */
  request(operation: ClockOperation): Promise<{ clock: ClockState }> {
    this.requireLive();
    const captured = structuredClone(operation);
    this.commands.push(captured);
    return new Promise((resolve, reject) => {
      queueMicrotask(() => {
        try {
          if (captured.type === 'tickClock') {
            this.native.tick();
          } else {
            this.native.configure(captured.configuration);
          }
          this.capture();
          resolve(this.snapshot);
        } catch (error) {
          reject(error);
        }
      });
    });
  }
  /** Existing bounded task-interest operation;no test Clock algorithm is copied. */
  async sendTaskOperation(operation: FrameTaskOperation): Promise<void> {
    this.subscriptions.push(structuredClone(operation));
  }
  /** Preserve actual callback failures for recovery assertions. */
  reportError(error: Error): void {
    this.errors.push(error);
  }
  /** Retain one actual scheduled main-frame callback. */
  requestAnimationFrame(callback: FrameRequestCallback): number {
    const id = ++this._id;
    this.callbacks.set(id, callback);
    return id;
  }
  /** Cancel only the supplied external callback handle. */
  cancelAnimationFrame(id: number): void {
    this.callbacks.delete(id);
  }
  /** Admit a fresh native snapshot at the real wire decoder. */
  capture(): void {
    this.snapshot = { clock: readClockState(this.native.snapshot()) };
  }
  /** Deliver one frame opportunity;only the production queue chooses whether callbacks run. */
  feedback(timestamp: number, ticks = 1): void {
    for (let i = 0; i < ticks; i++) {
      this.native.tick();
    }
    this.capture();
    this.signals.dispatchEvent(new Event('frameTasks'));
    const callbacks = [...this.callbacks.values()];
    this.callbacks.clear();
    for (const callback of callbacks) {
      callback(timestamp);
    }
  }
  /** Match the Viewer order:close Clock events before its queue and external channel. */
  destroy(): void {
    this.clock.destroy();
    this.tasks.destroy();
    this.native.destroy();
    this.live = false;
  }
}

/** The previously missing feedback must not add wire work unless a real consumer registers. */
test('Clock feedback has zero default subscriptions and uses the existing main queue only while observed', () => {
  const host = new Host();
  assert.equal(host.subscriptions.length, 0);
  let ticks = 0;
  const scope = { count: 0 };
  /** Preserve the explicit original listener scope. */ function listener(
    this: typeof scope,
    value: ClockHandle
  ) {
    assert.equal(value, host.clock);
    this.count++;
    ticks++;
  }
  const first = host.clock.onTick.addEventListener(listener, scope);
  const duplicate = host.clock.onTick.addEventListener(listener, scope);
  const stop = host.clock.onStop.addEventListener(() => {});
  assert.equal(host.clock.onTick.numberOfListeners, 1);
  assert.equal(host.subscriptions.length, 1);
  host.feedback(0);
  assert.equal(ticks, 1);
  assert.equal(scope.count, 1);
  first();
  duplicate();
  assert.equal(host.subscriptions.length, 1);
  stop();
  assert.equal(host.clock.onTick.numberOfListeners, 0);
  assert.equal(host.subscriptions.length, 2);
  assert.equal(host.callbacks.size, 0);
  host.destroy();
  first();
});
/** Original inert-echo reentry:received facts remain current without issuing a redundant clock command. */
test('Clock feedback accepts an inert same-time callback without a configuration echo', async () => {
  const host = new Host();
  const pending: Promise<ClockState>[] = [];
  host.clock.onTick.addEventListener((value) => {
    pending.push(value.configure({ currentTime: value.getSnapshot().currentTime }));
  });
  host.feedback(0);
  await Promise.all(pending);
  assert.equal(host.commands.length, 0);
  assert.equal(host.clock.getSnapshot().tickCount, 1);
  host.destroy();
});
/** Actual pending commands cannot be lost when the caller intentionally restores the previous confirmed value. */
test('Clock feedback preserves pending configure and manual-tick correction order', async () => {
  const host = new Host();
  const first = host.clock.configure({ shouldAnimate: true });
  const second = host.clock.configure({ shouldAnimate: false });
  await Promise.all([first, second]);
  assert.equal(host.commands.length, 2);
  assert.equal(host.clock.getSnapshot().shouldAnimate, false);
  await host.clock.configure({ clockStep: ClockStep.TICK_DEPENDENT, shouldAnimate: true });
  const previous = host.clock.getSnapshot().currentTime;
  const tick = host.clock.tick();
  const restore = host.clock.configure({ currentTime: previous });
  await Promise.all([tick, restore]);
  assert.equal(host.clock.getSnapshot().currentTime.secondsOfDay, previous.secondsOfDay);
  host.destroy();
});
/** Native tick occurs once and reports through one real receipt,without replaying it on the next unchanged notification. */
test('Clock manual tick raises one native feedback event and preserves its exact TAI return value', async () => {
  const host = new Host();
  await host.clock.configure({ clockStep: ClockStep.TICK_DEPENDENT, shouldAnimate: true });
  let calls = 0;
  host.clock.onTick.addEventListener(() => {
    calls++;
  });
  const date = await host.clock.tick();
  assert.equal(JulianDate.secondsDifference(date, start), 1);
  assert.equal(host.clock.getSnapshot().tickCount, 1);
  assert.equal(calls, 1);
  host.feedback(0, 0);
  assert.equal(calls, 1);
  host.destroy();
});
/** The original core still produces every stop;the main signal reports their full counter without a callback catch-up loop. */
test('Clock feedback retains native multiple-stop facts and stop-before-tick ordering', async () => {
  const host = new Host();
  await host.clock.configure({
    startTime: start,
    stopTime: JulianDate.addSeconds(start, 10, new JulianDate()),
    currentTime: start,
    clockRange: ClockRange.LOOP_STOP,
    clockStep: ClockStep.TICK_DEPENDENT,
    multiplier: 25,
    shouldAnimate: true,
  });
  const order: string[] = [];
  host.clock.onStop.addEventListener((value) => {
    order.push('stop');
    assert.equal(value.getSnapshot().stopCount, 2);
  });
  host.clock.onTick.addEventListener(() => {
    order.push('tick');
  });
  const result = await host.clock.tick();
  assert.equal(JulianDate.secondsDifference(result, start), 5);
  assert.deepEqual(order, ['stop', 'tick']);
  host.destroy();
});
/** A throwing user callback must not leave event removal/next dispatch permanently stuck. */
test('Clock feedback recovers after a listener throws and is removed', () => {
  const host = new Host();
  let good = 0;
  const remove = host.clock.onTick.addEventListener(() => {
    throw new Error('Actual callback failure');
  });
  host.feedback(0);
  assert.equal(host.errors.length, 1);
  remove();
  host.clock.onTick.addEventListener(() => {
    good++;
  });
  host.feedback(100);
  assert.equal(good, 1);
  assert.equal(host.errors.length, 1);
  host.destroy();
});
/** Original destruction reentry:the completed native return survives,and no later listener accesses the dead owner. */
test('Clock callback destruction releases later callbacks and still returns the completed native tick', async () => {
  const host = new Host();
  let stale = 0;
  host.clock.onTick.addEventListener(() => host.destroy());
  host.clock.onTick.addEventListener(() => {
    stale++;
    host.clock.getSnapshot();
  });
  const returned = await host.clock.tick();
  assert.equal(JulianDate.equals(returned, start), true);
  assert.equal(stale, 0);
  assert.equal(host.clock.onTick.numberOfListeners, 0);
  assert.equal(host.callbacks.size, 0);
  await assert.rejects(host.clock.tick(), /closed|destroyed/i);
});
/** A same-value SYSTEM_CLOCK setter still performs the original native system-time refresh. */
test('Clock configure no-op suppression preserves native clockStep side effects and synchronous input capture', async () => {
  const host = new Host();
  await host.clock.configure({ clockStep: ClockStep.SYSTEM_CLOCK });
  const before = host.commands.length;
  await host.clock.configure({ clockStep: ClockStep.SYSTEM_CLOCK });
  assert.equal(host.commands.length, before + 1);
  const date = JulianDate.clone(start);
  const pending = host.clock.configure({ currentTime: date });
  date.secondsOfDay += 60;
  await pending;
  assert.equal(host.clock.getSnapshot().currentTime.secondsOfDay, start.secondsOfDay);
  assert.equal(host.clock.getSnapshot().clockStep, ClockStep.SYSTEM_CLOCK_MULTIPLIER);
  host.destroy();
});
/** The main confirmed values are immutable wire-owned facts;configuration is the only write boundary. */
test('Clock received state is immutable and malformed stop facts are rejected at ingress', () => {
  const host = new Host();
  const state = host.clock.getSnapshot();
  assert.ok(Object.isFrozen(state));
  assert.ok(Object.isFrozen(state.currentTime));
  assert.throws(() => readClockState({ ...state, stopCount: -1 }));
  assert.throws(() => readClockState({ ...state, stopCount: undefined }));
  host.destroy();
});
