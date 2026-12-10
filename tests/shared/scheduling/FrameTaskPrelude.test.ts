import assert from 'node:assert/strict';
import { it } from 'node:test';
import FrameTaskQueue from '../../../src/shared/scheduling/FrameTaskQueue.js';
it('engine prelude and user tasks share one 60 Hz cadence and preserve execution order', () => {
  const q = new FrameTaskQueue<string[]>(1);
  const seen: string[] = [];
  q.setPrelude({
    execute(_time, context) {
      context.push('input');
    },
  });
  q.add(1, {
    execute(_time, context) {
      context.push('user');
    },
  });
  for (const time of [0, 4, 8, 12, 16, 17, 21, 34]) {
    q.run(time, seen);
  }
  assert.deepEqual(seen, ['input', 'user', 'input', 'user', 'input', 'user']);
  assert.equal(q.count, 1);
});
it('adding the first user task cannot reset a live engine input cadence', () => {
  const q = new FrameTaskQueue<string[]>(1);
  const seen: string[] = [];
  q.setPrelude({
    execute(_time, context) {
      context.push('input');
    },
  });
  q.run(0, seen);
  q.add(1, {
    execute(_time, context) {
      context.push('user');
    },
  });
  q.run(4, seen);
  assert.deepEqual(seen, ['input']);
  q.run(17, seen);
  assert.deepEqual(seen, ['input', 'input', 'user']);
});
it('an engine-only queue never replays missed periods', () => {
  const q = new FrameTaskQueue<number[]>(1);
  const seen: number[] = [];
  q.setPrelude({
    execute(time, context) {
      context.push(time);
    },
  });
  q.run(0, seen);
  q.run(1000, seen);
  q.run(1001, seen);
  assert.deepEqual(seen, [0, 1000]);
  assert.equal(q.count, 0);
  q.setPrelude(undefined);
  assert.equal(q.run(2000, seen), false);
});
it('clearing a queue revokes both engine and application callbacks', () => {
  const q = new FrameTaskQueue<number[]>(1);
  const seen: number[] = [];
  q.setPrelude({
    execute(time, context) {
      context.push(time);
    },
  });
  q.add(1, {
    execute(time, context) {
      context.push(time);
    },
  });
  q.clear();
  assert.equal(q.run(0, seen), false);
  assert.deepEqual(seen, []);
});
