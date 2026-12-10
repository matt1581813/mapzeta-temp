import assert from 'node:assert/strict';
import test from 'node:test';
import FrameTaskQueue from '../../../src/shared/scheduling/FrameTaskQueue.js';
import type { FrameTask } from '../../../src/shared/scheduling/FrameTaskQueue.js';

// Port of the accepted FrameTaskQueueSpec.js: all 12 original cases and bounds are retained.
// Only Jasmine assertions/spies and module paths are adapted to Node/TypeScript.
for (const fps of [30, 60, 90, 120, 144, 240]) {
  /** Preserve the original ten-second cadence expectations at each rendered-frame rate. */
  test(`uses a 60 Hz reference clock at ${fps} rendered frames per second`, () => {
    const fast = new FrameTaskQueue(1);
    const slow = new FrameTaskQueue(5);
    const system = new FrameTaskQueue(0);
    let fastCount = 0;
    let slowCount = 0;
    let systemCount = 0;
    fast.add(1, {
      /** Count actual fast-task invocations. */ execute() {
        fastCount++;
      },
    });
    slow.add(1, {
      /** Count actual slow-task invocations. */ execute() {
        slowCount++;
      },
    });
    system.add(1, {
      /** Count actual system-task invocations. */ execute() {
        systemCount++;
      },
    });
    for (let i = 0; i < fps * 10; i++) {
      const timestamp = (i * 1000) / fps;
      fast.run(timestamp, {});
      slow.run(timestamp, {});
      system.run(timestamp, {});
    }
    assert.ok(fastCount >= Math.min(fps, 60) * 10 - 1);
    assert.ok(fastCount <= Math.min(fps, 60) * 10);
    assert.ok(slowCount >= 119);
    assert.ok(slowCount <= 120);
    assert.equal(systemCount, fps * 10);
  });
}

/** A long pause must produce one due execution, never a burst of catch-up calls. */
test('does not replay missed periods after a pause', (context) => {
  const queue = new FrameTaskQueue(5);
  const task = { execute: context.mock.fn() };
  queue.add(1, task);
  queue.run(0, {});
  queue.run(60000, {});
  queue.run(60001, {});
  assert.equal(task.execute.mock.callCount(), 2);
});

/** Preserve the original backing-record identity and no-serialization contract. */
test('retains stable records and has no serialization in unchanged runs', (context) => {
  const queue = new FrameTaskQueue(0);
  queue.add(1, { /** An intentionally empty task isolates queue bookkeeping. */ execute() {} });
  // Test-only access to original storage identity; no production inspection API is added.
  const storage = queue as unknown as { _entries: unknown[] };
  const entries = storage._entries;
  const entry = entries[0];
  const stringify = context.mock.method(JSON, 'stringify');
  for (let i = 0; i < 240; i++) {
    queue.run(i, {});
  }
  assert.equal(storage._entries, entries);
  assert.equal(entries[0], entry);
  assert.equal(stringify.mock.callCount(), 0);
});

/** Consumption happens before user code, including a command that throws. */
test('preserves order and consumes one-shot commands even when they throw', () => {
  const queue = new FrameTaskQueue(0);
  const order: number[] = [];
  queue.add(
    1,
    {
      /** Record the first one-shot command. */ execute() {
        order.push(1);
      },
    },
    true
  );
  queue.add(
    2,
    {
      /** Exercise the real task exception boundary. */ execute() {
        order.push(2);
        throw new Error('user failure');
      },
    },
    true
  );
  queue.add(
    3,
    {
      /** Remain pending until the next run after the failure. */ execute() {
        order.push(3);
      },
    },
    true
  );
  assert.throws(() => queue.run(0, {}), { message: 'user failure' });
  assert.deepEqual(order, [1, 2]);
  queue.run(1, {});
  assert.deepEqual(order, [1, 2, 3]);
  assert.equal(queue.count, 0);
});

/** Changes to registrations must preserve the original run's iteration boundary. */
test('defers callback additions and honors removals during execution', () => {
  const queue = new FrameTaskQueue(0);
  const order: number[] = [];
  queue.add(
    1,
    {
      /** Remove an existing entry and append a command during execution. */
      execute() {
        order.push(1);
        queue.remove(2);
        queue.add(
          3,
          {
            /** Execute only in the next queue run. */ execute() {
              order.push(3);
            },
          },
          true
        );
      },
    },
    true
  );
  queue.add(2, {
    /** This registration is canceled before it can execute. */ execute() {
      order.push(2);
    },
  });
  queue.run(0, {});
  assert.deepEqual(order, [1]);
  queue.run(1, {});
  assert.deepEqual(order, [1, 3]);
});

/** Clear during a callback must release remaining tasks and permit a later fresh registration. */
test('clears safely from a running task and accepts a fresh registration', (context) => {
  const queue = new FrameTaskQueue(0);
  const next = context.mock.fn();
  queue.add(1, {
    /** Clear the real queue while it is iterating. */ execute() {
      queue.clear();
    },
  });
  queue.add(2, { execute: next });
  queue.run(0, {});
  assert.equal(next.mock.callCount(), 0);
  assert.equal(queue.count, 0);
  queue.add(3, { execute: next });
  queue.run(1, {});
  assert.equal(next.mock.callCount(), 1);
});

/** Preserve invalid registration and duplicate-live-ID rejection at admission boundaries. */
test('validates only registration/configuration and rejects duplicate live identities', () => {
  assert.throws(() => new FrameTaskQueue(-1), TypeError);
  const queue = new FrameTaskQueue(1);
  assert.throws(() => queue.add(1, {} as FrameTask<unknown>), TypeError);
  const task = { /** A stable registered task for duplicate-ID validation. */ execute() {} };
  queue.add(1, task);
  assert.throws(() => queue.add(1, task), /already registered/);
  assert.equal(queue.remove(1), true);
  assert.equal(queue.remove(1), false);
});
