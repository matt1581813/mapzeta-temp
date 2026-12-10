import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { transformSync } from 'esbuild';
import { PublicationQueue } from '../../../src/render/resources/PublicationQueue.js';

interface Timer {
  callback: () => void;
  delay: number;
}
/** External monotonic clock and event-loop timers are the only controlled seams. */
function fixture(options: Record<string, unknown> = {}) {
  const state = { now: 0, timers: [] as Timer[] };
  const queue = new PublicationQueue({
    ...options,
    now: () => state.now,
    /** Queue actual product callbacks instead of running them synchronously. */
    schedule(callback: () => void, delay = 0) {
      const timer = { callback, delay };
      state.timers.push(timer);
      return timer;
    },
    /** Native cancellation only; this fixture contains no publication algorithm. */
    cancel(timer: Timer) {
      const index = state.timers.indexOf(timer);
      if (index !== -1) {
        state.timers.splice(index, 1);
      }
    },
  });
  return { queue, state };
}
let current: ReturnType<typeof fixture> | undefined;
/** Restore external probes and close all real queue owners. */
afterEach(() => {
  current?.queue.destroy();
  current = undefined;
  mock.restoreAll();
});
/**
 * @param options Queue construction settings.
 * @returns An actual queue with controlled native clock/timers.
 */
function start(options: Record<string, unknown> = {}) {
  current = fixture(options);
  return current;
}
/**
 * @param f Native timer fixture.
 * @returns Nothing; invokes exactly one scheduled callback.
 */
function runNext(f: ReturnType<typeof fixture>) {
  const timer = f.state.timers.shift();
  assert.notEqual(timer, undefined);
  timer!.callback();
}
/**
 * @param f Native clock fixture.
 * @param completed Original successful-autonomous-frame marker.
 * @returns Nothing; forwards a real queue frame boundary with an expired prediction.
 */
function starvedFrame(f: ReturnType<typeof fixture>, completed: boolean | undefined = true) {
  f.queue.beginFrame();
  f.state.now += 4;
  f.queue.setFrameDeadline(f.state.now - 0.5);
  f.queue.endFrame(completed);
}

describe('PublicationQueue: 24 original queue cases (Bridge cases remain separate)', () => {
  it('does not publish while a frame is active', () => {
    const f = start();
    const commit = mock.fn();
    f.queue.beginFrame();
    assert.equal(f.queue.enqueue({ key: 'frame-active', commit }), true);
    assert.equal(f.state.timers.length, 0);
    f.queue.endFrame();
    assert.equal(f.state.timers.length, 1);
    runNext(f);
    assert.equal(commit.mock.callCount(), 1);
  });
  it('holds publications while a render callback is pending', () => {
    const f = start();
    const commit = mock.fn();
    f.queue.setFramePending(true);
    f.queue.enqueue({ key: 'frame-pending', commit });
    assert.equal(f.state.timers.length, 0);
    f.queue.setFramePending(false);
    assert.equal(f.state.timers.length, 1);
    runNext(f);
    assert.equal(commit.mock.callCount(), 1);
  });
  it('defers a publication until the next-frame lead window is safe', () => {
    const f = start({ minimumFrameLeadMs: 0.75 });
    const commit = mock.fn();
    f.queue.setFrameDeadline(1);
    f.queue.enqueue({ key: 'deadline-publication', estimatedCostMs: 0.5, commit });
    assert.ok(f.state.timers[0]!.delay > 0);
    assert.equal(commit.mock.callCount(), 0);
    f.state.now += f.state.timers[0]!.delay;
    runNext(f);
    assert.equal(commit.mock.callCount(), 0);
    assert.equal(f.state.timers.length, 0);
    assert.equal(f.queue.diagnostics.pending, 1);
    assert.equal(f.queue.diagnostics.deferredByDeadline, 1);
    f.queue.setFrameDeadline(f.state.now + 5);
    runNext(f);
    assert.equal(commit.mock.callCount(), 1);
    assert.equal(f.queue.diagnostics.completed, 1);
  });
  it('holds expired new results and preserves FIFO and duplicate ownership on refresh', () => {
    const f = start();
    const order: number[] = [];
    const duplicate = mock.fn();
    f.state.now = 10;
    f.queue.setFrameDeadline(9);
    assert.equal(f.queue.enqueue({ key: 'first', commit: () => order.push(1) }), true);
    assert.equal(f.queue.enqueue({ key: 'first', commit: duplicate }), false);
    assert.equal(f.queue.enqueue({ key: 'second', commit: () => order.push(2) }), true);
    assert.equal(f.state.timers.length, 0);
    assert.equal(f.queue.diagnostics.pending, 2);
    f.state.now = 12;
    f.queue.setFrameDeadline(20);
    runNext(f);
    assert.deepEqual(order, [1]);
    runNext(f);
    assert.deepEqual(order, [1, 2]);
    assert.equal(duplicate.mock.callCount(), 0);
    assert.equal(f.queue.diagnostics.pending, 0);
  });
  it('rejects exact expiry even with zero estimated cost and lead reserve', () => {
    const f = start({ minimumFrameLeadMs: 0 });
    const commit = mock.fn();
    f.queue.setFrameDeadline(5);
    f.queue.enqueue({ key: 'exact-expiry', estimatedCostMs: 0, commit });
    f.state.now = 5;
    runNext(f);
    assert.equal(commit.mock.callCount(), 0);
    assert.equal(f.state.timers.length, 0);
    assert.equal(f.queue.diagnostics.pending, 1);
    f.queue.setFrameDeadline(undefined);
    runNext(f);
    assert.equal(commit.mock.callCount(), 1);
  });
  it('retains a result when its already queued timer runs after the deadline', () => {
    const f = start();
    const commit = mock.fn();
    f.queue.setFrameDeadline(5);
    f.queue.enqueue({ key: 'late', commit });
    f.state.now = 6;
    runNext(f);
    assert.equal(commit.mock.callCount(), 0);
    assert.equal(f.queue.diagnostics.pending, 1);
    assert.equal(f.queue.diagnostics.deferredByDeadline, 1);
    assert.equal(f.state.timers.length, 0);
    f.queue.setFrameDeadline(20);
    runNext(f);
    assert.equal(commit.mock.callCount(), 1);
  });
  it('does not revive an expired prediction on frame end or bypass a pending callback', () => {
    const f = start();
    const commit = mock.fn();
    f.queue.setFrameDeadline(5);
    f.queue.enqueue({ key: 'frame', commit });
    f.queue.beginFrame();
    f.state.now = 6;
    f.queue.endFrame();
    assert.equal(f.state.timers.length, 0);
    f.queue.setFramePending(true);
    f.queue.setFrameDeadline(20);
    assert.equal(f.state.timers.length, 0);
    f.queue.setFramePending(false);
    runNext(f);
    assert.equal(commit.mock.callCount(), 1);
  });
  it('rechecks the deadline between operations without preempting an active commit', () => {
    const f = start({ maxOperations: 2 });
    const first = mock.fn(() => {
      f.state.now = 6;
    });
    const second = mock.fn();
    f.queue.setFrameDeadline(5);
    f.queue.enqueue({ key: 'running', commit: first });
    f.queue.enqueue({ key: 'held-next', commit: second });
    runNext(f);
    assert.equal(first.mock.callCount(), 1);
    assert.equal(second.mock.callCount(), 0);
    assert.equal(f.queue.diagnostics.completed, 1);
    assert.equal(f.queue.diagnostics.pending, 1);
    assert.equal(f.state.timers.length, 0);
    f.queue.setFrameDeadline(20);
    runNext(f);
    assert.equal(second.mock.callCount(), 1);
  });
  it('destroys an expired held result once and ignores a late timer callback', () => {
    const f = start();
    const commit = mock.fn();
    const cancel = mock.fn();
    f.queue.setFrameDeadline(5);
    f.queue.enqueue({ key: 'held-destroy', commit, cancel });
    const late = f.state.timers[0]!.callback;
    f.state.now = 6;
    runNext(f);
    const error = new Error('deadline-held destroy');
    f.queue.destroy(error);
    f.queue.destroy(error);
    late();
    assert.equal(cancel.mock.callCount(), 1);
    assert.equal(cancel.mock.calls[0]!.arguments[0], error);
    assert.equal(commit.mock.callCount(), 0);
    assert.equal(f.queue.diagnostics.pending, 0);
    assert.equal(f.state.timers.length, 0);
  });
  it('passes the protected delay to the default timer', () => {
    const timers: Timer[] = [];
    mock.method(globalThis, 'setTimeout', ((callback: () => void, delay: number) => {
      timers.push({ callback, delay });
      return timers.length;
    }) as unknown as typeof setTimeout);
    mock.method(globalThis, 'clearTimeout', () => undefined);
    const queue = new PublicationQueue({ now: () => 0, minimumFrameLeadMs: 0.75 });
    try {
      queue.setFrameDeadline(1);
      queue.enqueue({ key: 'default-delay-publication', estimatedCostMs: 0.5, commit() {} });
      assert.equal(timers.length, 1);
      assert.ok(timers[0]!.delay > 0);
    } finally {
      queue.destroy();
    }
  });
  it('commits no more than the configured operations per turn', () => {
    const f = start({ maxOperations: 2 });
    const commits = [mock.fn(), mock.fn(), mock.fn()];
    commits.forEach((commit, index) => f.queue.enqueue({ key: `batch-${index}`, commit }));
    assert.equal(f.state.timers.length, 1);
    runNext(f);
    assert.equal(commits[0]!.mock.callCount(), 1);
    assert.equal(commits[1]!.mock.callCount(), 1);
    assert.equal(commits[2]!.mock.callCount(), 0);
    assert.equal(f.state.timers.length, 1);
    runNext(f);
    assert.equal(commits[2]!.mock.callCount(), 1);
  });
  it('rejects duplicate publication keys without replacing the owner', () => {
    const f = start();
    const first = mock.fn();
    const second = mock.fn();
    assert.equal(f.queue.enqueue({ key: 'duplicate', commit: first }), true);
    assert.equal(f.queue.enqueue({ key: 'duplicate', commit: second }), false);
    runNext(f);
    assert.equal(first.mock.callCount(), 1);
    assert.equal(second.mock.callCount(), 0);
  });
  it('applies bounded backpressure instead of growing without limit', () => {
    const f = start({ maxPending: 1 });
    assert.equal(f.queue.enqueue({ key: 'accepted', commit: mock.fn() }), true);
    assert.equal(f.queue.enqueue({ key: 'rejected', commit: mock.fn() }), undefined);
    assert.equal(f.queue.diagnostics.pending, 1);
    assert.equal(f.queue.diagnostics.rejected, 1);
  });
  it('cancels every queued owner when destroyed', () => {
    const f = start();
    const cancel = mock.fn();
    f.queue.enqueue({ key: 'destroyed', commit: mock.fn(), cancel });
    f.queue.destroy(new Error('test destroy'));
    assert.equal(cancel.mock.callCount(), 1);
    assert.equal(f.queue.diagnostics.pending, 0);
    assert.equal(f.state.timers.length, 0);
  });
  it('continues after a commit failure and records the failure', () => {
    const f = start();
    const error = new Error('commit failed');
    const cancel = mock.fn();
    const next = mock.fn();
    f.queue.enqueue({
      key: 'failed',
      commit() {
        throw error;
      },
      cancel,
    });
    f.queue.enqueue({ key: 'next', commit: next });
    runNext(f);
    assert.equal(cancel.mock.calls[0]!.arguments[0], error);
    assert.equal(f.queue.diagnostics.failed, 1);
    assert.equal(f.queue.diagnostics.lastError!.message, 'commit failed');
    runNext(f);
    assert.equal(next.mock.callCount(), 1);
  });
  it('does not preempt a publication that is already running', () => {
    const f = start();
    const first = mock.fn(() => {
      f.queue.beginFrame();
    });
    const second = mock.fn();
    f.queue.enqueue({ key: 'running-1', commit: first });
    f.queue.enqueue({ key: 'running-2', commit: second });
    runNext(f);
    assert.equal(first.mock.callCount(), 1);
    assert.equal(second.mock.callCount(), 0);
    f.queue.endFrame();
    runNext(f);
    assert.equal(second.mock.callCount(), 1);
  });

  it('keeps the original timer path when the next frame leaves slack', () => {
    const f = start();
    const commit = mock.fn();
    f.queue.enqueue({ key: 'slack', commit });
    for (let frame = 0; frame < 6; frame++) {
      f.queue.beginFrame();
      f.state.now += 4;
      f.queue.setFrameDeadline(f.state.now + 10);
      f.queue.endFrame(true);
    }
    assert.equal(commit.mock.callCount(), 0);
    assert.equal(f.state.timers.length, 1);
    runNext(f);
    assert.equal(commit.mock.callCount(), 1);
    assert.equal(f.queue.diagnostics.guaranteedGrants, 0);
    assert.equal(f.queue.diagnostics.starvedFrames, 0);
  });
  it('settles exactly one FIFO head after four starved completed frames', () => {
    const f = start();
    const order: string[] = [];
    f.queue.enqueue({ key: 'a', commit: () => order.push('a') });
    f.queue.enqueue({ key: 'b', commit: () => order.push('b') });
    starvedFrame(f);
    starvedFrame(f);
    starvedFrame(f);
    assert.deepEqual(order, []);
    assert.equal(f.queue.diagnostics.starvedFrames, 3);
    starvedFrame(f);
    assert.deepEqual(order, ['a']);
    assert.equal(f.state.timers.length, 0);
    assert.equal(f.queue.diagnostics.guaranteedGrants, 1);
    assert.equal(f.queue.diagnostics.starvedFrames, 0);
    assert.equal(f.queue.diagnostics.pending, 1);
    assert.equal(f.queue.diagnostics.completed, 1);
    starvedFrame(f);
    starvedFrame(f);
    starvedFrame(f);
    assert.deepEqual(order, ['a']);
    starvedFrame(f);
    assert.deepEqual(order, ['a', 'b']);
    assert.equal(f.queue.diagnostics.guaranteedGrants, 2);
  });
  it('never grants at incomplete, manual, pending or active boundaries', () => {
    const f = start();
    const commit = mock.fn();
    f.queue.enqueue({ key: 'held', commit });
    for (let frame = 0; frame < 8; frame++) {
      starvedFrame(f, false);
      f.queue.beginFrame();
      f.state.now += 4;
      f.queue.setFrameDeadline(f.state.now - 0.5);
      f.queue.endFrame();
    }
    for (let frame = 0; frame < 8; frame++) {
      f.queue.beginFrame();
      f.state.now += 4;
      f.queue.setFrameDeadline(f.state.now - 0.5);
      f.queue.setFramePending(true);
      f.queue.endFrame(true);
      f.queue.setFramePending(false);
    }
    assert.equal(commit.mock.callCount(), 0);
    assert.equal(f.queue.diagnostics.guaranteedGrants, 0);
    assert.equal(f.queue.diagnostics.starvedFrames, 0);
  });
  it('does not grant a head whose estimate exceeds the unit limit', () => {
    const f = start();
    const commit = mock.fn();
    f.queue.enqueue({ key: 'large', estimatedCostMs: 0.76, commit });
    for (let frame = 0; frame < 12; frame++) {
      starvedFrame(f);
    }
    assert.equal(commit.mock.callCount(), 0);
    assert.equal(f.queue.diagnostics.guaranteedGrants, 0);
  });
  it('charges actual time to the share bucket and repays debt over time', () => {
    const f = start();
    const order: string[] = [];
    f.queue.enqueue({
      key: 'outlier',
      commit() {
        f.state.now += 20;
        order.push('outlier');
      },
    });
    f.queue.enqueue({ key: 'next', commit: () => order.push('next') });
    for (let frame = 0; frame < 4; frame++) {
      starvedFrame(f);
    }
    assert.deepEqual(order, ['outlier']);
    assert.equal(f.queue.diagnostics.guaranteedSynchronousMaxMs, 20);
    assert.ok(Math.abs(f.queue.diagnostics.guaranteeShareDebtMs - 18.5) < 1e-6);
    for (let frame = 0; frame < 4; frame++) {
      starvedFrame(f);
    }
    assert.deepEqual(order, ['outlier']);
    assert.equal(f.queue.diagnostics.guaranteeDeniedByShare, 1);
    f.state.now += 400;
    starvedFrame(f);
    assert.deepEqual(order, ['outlier', 'next']);
    assert.equal(f.queue.diagnostics.guaranteedGrants, 2);
  });
  it('can be disabled and then behaves like the original queue', () => {
    const f = start({ starvationGuarantee: false });
    const commit = mock.fn();
    f.queue.enqueue({ key: 'disabled', commit });
    for (let frame = 0; frame < 12; frame++) {
      starvedFrame(f);
    }
    assert.equal(commit.mock.callCount(), 0);
    assert.equal(f.queue.diagnostics.starvedFrames, 0);
    assert.equal(f.queue.diagnostics.guaranteedGrants, 0);
  });
  it('resets the proof when the queue empties or the deadline is cleared', () => {
    const f = start();
    const commit = mock.fn();
    f.queue.enqueue({ key: 'first', commit });
    starvedFrame(f);
    starvedFrame(f);
    starvedFrame(f);
    f.queue.beginFrame();
    f.queue.setFrameDeadline(undefined);
    f.queue.endFrame(true);
    assert.equal(f.queue.diagnostics.starvedFrames, 0);
    assert.equal(f.state.timers.length, 1);
    runNext(f);
    assert.equal(commit.mock.callCount(), 1);
    assert.equal(f.queue.diagnostics.guaranteedGrants, 0);
  });
  it('ignores boundaries after destroy and rejects invalid settings', () => {
    const f = start();
    const cancel = mock.fn();
    const commit = mock.fn();
    f.queue.enqueue({ key: 'destroyed', commit, cancel });
    starvedFrame(f);
    starvedFrame(f);
    starvedFrame(f);
    f.queue.destroy();
    f.queue.endFrame(true);
    assert.equal(commit.mock.callCount(), 0);
    assert.equal(cancel.mock.callCount(), 1);
    assert.throws(() => new PublicationQueue({ starvationGuarantee: { frames: 0 } }), TypeError);
    assert.throws(() => new PublicationQueue({ starvationGuarantee: { timeShare: NaN } }), TypeError);
  });
});

describe('PublicationQueue: completion and hot-path boundaries', () => {
  it('drains by completion notification without adding polling timers', async () => {
    const f = start();
    f.queue.setFramePending(true);
    f.queue.enqueue({ commit() {} });
    let completed = false;
    const drain = f.queue.drain().then(() => {
      completed = true;
    });
    await Promise.resolve();
    assert.equal(completed, false);
    assert.equal(f.state.timers.length, 0);
    f.queue.setFramePending(false);
    assert.equal(f.state.timers.length, 1);
    runNext(f);
    await drain;
    assert.equal(completed, true);
    assert.equal(f.state.timers.length, 0);
  });
  it('continues teardown after a cancel throws and records the actual failure', async () => {
    const f = start();
    const cancel = mock.fn();
    f.queue.setFramePending(true);
    f.queue.enqueue({
      key: 'bad',
      commit() {},
      cancel() {
        throw new Error('cancel failed');
      },
    });
    f.queue.enqueue({ key: 'good', commit() {}, cancel });
    const draining = f.queue.drain();
    f.queue.destroy();
    await draining;
    assert.equal(cancel.mock.callCount(), 1);
    assert.equal(f.queue.diagnostics.cancelFailed, 1);
    assert.equal(f.queue.diagnostics.lastCancelError!.message, 'cancel failed');
  });
  it('does not inspect validated frame parameters/configuration at frame boundaries', () => {
    const f = start();
    const commit = mock.fn();
    f.queue.enqueue({ key: 'frame-private', commit });
    const finite = mock.method(Number, 'isFinite', () => {
      throw new Error('frame validation');
    });
    const safe = mock.method(Number, 'isSafeInteger', () => {
      throw new Error('frame validation');
    });
    const json = mock.method(JSON, 'stringify', () => {
      throw new Error('frame serialization');
    });
    try {
      for (let frame = 0; frame < 4; frame++) {
        starvedFrame(f);
      }
      assert.equal(commit.mock.callCount(), 1);
    } finally {
      finite.mock.restore();
      safe.mock.restore();
      json.mock.restore();
    }
  });
});

describe('PublicationQueue: production immediate wakeup', () => {
  it('runs the original twelve-turn chain through one real channel without zero-delay timers', async () => {
    const NativeChannel = globalThis.MessageChannel;
    const channels: MessageChannel[] = [];
    /** Observe the real native event boundary; no replacement queue algorithm. */
    class ObservedChannel extends NativeChannel {
      constructor() {
        super();
        channels.push(this);
      }
    }
    mock.method(globalThis, 'MessageChannel', ObservedChannel);
    const timers = mock.method(globalThis, 'setTimeout');
    const queue = new PublicationQueue();
    const order: number[] = [];
    /** Continue the actual queue, preserving its one-operation-per-turn admission. */
    function commit(): void {
      order.push(order.length);
      if (order.length < 12) {
        queue.enqueue({ commit });
      }
    }
    try {
      queue.enqueue({ commit });
      assert.deepEqual(order, []);
      await queue.drain();
      assert.deepEqual(
        order,
        Array.from({ length: 12 }, (_, i) => i)
      );
      assert.equal(timers.mock.callCount(), 0);
      assert.equal(channels.length, 1);
      assert.equal(queue.diagnostics.completed, 12);
    } finally {
      queue.destroy();
    }
  });

  it("ignores cancelled native messages without spending the later frame's new callback", () => {
    const NativeChannel = globalThis.MessageChannel;
    const messages: unknown[] = [];
    const channels: MessageChannel[] = [];
    const closes: ReturnType<typeof mock.method>[] = [];
    /** Control only delivery of native messages so cancellation order is deterministic. */
    class HeldChannel extends NativeChannel {
      constructor() {
        super();
        channels.push(this);
        mock.method(this.port2, 'postMessage', (value: unknown) => {
          messages.push(value);
        });
        closes.push(mock.method(this.port1, 'close'), mock.method(this.port2, 'close'));
      }
    }
    mock.method(globalThis, 'MessageChannel', HeldChannel);
    const queue = new PublicationQueue();
    const order: number[] = [];
    try {
      queue.enqueue({
        key: 'one',
        commit() {
          order.push(1);
        },
      });
      queue.enqueue({
        key: 'two',
        commit() {
          order.push(2);
        },
      });
      assert.equal(channels.length, 1);
      const receiver = channels[0]!.port1.onmessage!;
      queue.beginFrame();
      queue.setFramePending(true);
      queue.endFrame();
      assert.equal(messages.length, 1);
      queue.setFramePending(false);
      assert.equal(messages.length, 2);
      receiver.call(channels[0]!.port1, { data: messages[0] } as MessageEvent);
      assert.deepEqual(order, []);
      receiver.call(channels[0]!.port1, { data: messages[1] } as MessageEvent);
      assert.deepEqual(order, [1]);
      assert.equal(messages.length, 3);
      receiver.call(channels[0]!.port1, { data: messages[1] } as MessageEvent);
      assert.deepEqual(order, [1]);
      receiver.call(channels[0]!.port1, { data: messages[2] } as MessageEvent);
      assert.deepEqual(order, [1, 2]);
      assert.equal(queue.diagnostics.pending, 0);
      queue.destroy();
      queue.destroy();
      receiver.call(channels[0]!.port1, { data: messages[2] } as MessageEvent);
      assert.deepEqual(order, [1, 2]);
      assert.equal(channels[0]!.port1.onmessage, null);
      assert.deepEqual(
        closes.map((close) => close.mock.callCount()),
        [1, 1]
      );
    } finally {
      queue.destroy();
    }
  });

  it('closes both native ports and cancels an undelivered result exactly once', () => {
    const NativeChannel = globalThis.MessageChannel;
    const closes: ReturnType<typeof mock.method>[] = [];
    /** Keep the native channel and observe its concrete close operations. */
    class ObservedChannel extends NativeChannel {
      constructor() {
        super();
        closes.push(mock.method(this.port1, 'close'), mock.method(this.port2, 'close'));
      }
    }
    mock.method(globalThis, 'MessageChannel', ObservedChannel);
    const queue = new PublicationQueue();
    const commit = mock.fn();
    const cancel = mock.fn();
    queue.enqueue({ commit, cancel });
    queue.destroy();
    queue.destroy();
    assert.equal(commit.mock.callCount(), 0);
    assert.equal(cancel.mock.callCount(), 1);
    assert.deepEqual(
      closes.map((close) => close.mock.callCount()),
      [1, 1]
    );
  });

  it('lets an idle Node process exit and completes referenced pending work before exit', () => {
    const source = readFileSync(resolve('src/render/resources/PublicationQueue.ts'), 'utf8');
    const compiled = transformSync(source, { loader: 'ts', format: 'esm', target: 'node22' }).code;
    for (const body of [
      'new PublicationQueue();process.stdout.write("idle");',
      'const queue=new PublicationQueue();queue.enqueue({commit(){process.stdout.write("committed");}});',
    ]) {
      const child = spawnSync(process.execPath, ['--input-type=module', '--eval', compiled + '\n' + body], {
        encoding: 'utf8',
        timeout: 3000,
        windowsHide: true,
      });
      assert.equal(child.error, undefined);
      assert.equal(child.status, 0, child.stderr);
      assert.equal(child.stdout, body.includes('"idle"') ? 'idle' : 'committed');
    }
  });
});
