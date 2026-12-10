import assert from 'node:assert/strict';
import test from 'node:test';
import { NativeFrameScheduler } from '../../src/render/runtime/NativeFrameScheduler.js';
import type { AnimationFrameClock } from '../../src/render/runtime/NativeFrameScheduler.js';

/** Native scheduling boundary double; production code still owns pending/cancel/destroy decisions. */
class Scope implements AnimationFrameClock {
  readonly receivers: Scope[] = [];
  readonly callbacks = new Map<number, (timestamp: number) => void>();
  readonly cancelled: number[] = [];
  private _next = 0;
  /** Retain the actual receiver to catch illegal invocation after extracting native methods. */
  requestAnimationFrame(callback: (timestamp: number) => void): number {
    this.receivers.push(this);
    const id = ++this._next;
    this.callbacks.set(id, callback);
    return id;
  }
  /** Record native cancellation without implementing the product's late-delivery guard. */
  cancelAnimationFrame(id: number): void {
    this.receivers.push(this);
    this.cancelled.push(id);
    this.callbacks.delete(id);
  }
}

/** Original scheduler case: one request, native receiver and no duplicate outstanding callback. */
test('binds the Worker native receiver and permits one outstanding frame', () => {
  const scope = new Scope();
  const frames: number[] = [];
  const scheduler = new NativeFrameScheduler(scope, (timestamp) => {
    frames.push(timestamp);
  });
  const handle = scheduler.request();
  assert.deepEqual(scope.receivers, [scope]);
  assert.equal(scheduler.pending, true);
  assert.throws(() => scheduler.request(), Error);
  scope.callbacks.get(handle)!(1234);
  assert.deepEqual(frames, [1234]);
  assert.equal(scheduler.pending, false);
});

/** Original capability failure must remain explicit, with no timer fallback. */
test('rejects a Worker without native animation-frame capability', () => {
  assert.throws(
    () => new NativeFrameScheduler({ cancelAnimationFrame() {} } as unknown as AnimationFrameClock, () => {}),
    /requires requestAnimationFrame/
  );
  assert.throws(
    () =>
      new NativeFrameScheduler(
        {
          requestAnimationFrame() {
            return 1;
          },
        } as unknown as AnimationFrameClock,
        () => {}
      ),
    /requires cancelAnimationFrame/
  );
});

/** Original cancellation case retains a queued native callback to model already-dispatched delivery. */
test('cancels the outstanding frame and ignores its late callback', () => {
  const scope = new Scope();
  const frames: number[] = [];
  const scheduler = new NativeFrameScheduler(scope, (timestamp) => {
    frames.push(timestamp);
  });
  const handle = scheduler.request();
  const late = scope.callbacks.get(handle)!;
  assert.equal(scheduler.cancel(), true);
  assert.equal(scheduler.pending, false);
  assert.deepEqual(scope.cancelled, [handle]);
  assert.equal(scheduler.cancel(), false);
  late(5);
  assert.deepEqual(frames, []);
});

/** Original owner disposal case: native cancellation, no later execution and no new request. */
test('cancels on destroy and rejects further requests', () => {
  const scope = new Scope();
  const frames: number[] = [];
  const scheduler = new NativeFrameScheduler(scope, (timestamp) => {
    frames.push(timestamp);
  });
  const handle = scheduler.request();
  const late = scope.callbacks.get(handle)!;
  scheduler.destroy();
  assert.equal(scheduler.isDestroyed, true);
  assert.deepEqual(scope.cancelled, [handle]);
  late(9);
  assert.deepEqual(frames, []);
  assert.throws(() => scheduler.request(), Error);
  assert.doesNotThrow(() => scheduler.destroy());
});
