import assert from 'node:assert/strict';
import test from 'node:test';
import { createFairWorkerBudget } from '../../src/resource/scheduler/workerCpuBudget.js';

test('createFairWorkerBudget runs immediately under budget and yields via fair lane order once spent', async () => {
  const order: string[] = [];
  let now = 0;
  const run = createFairWorkerBudget(3.5, [0, 1, 2, 2, 0, 2], () => now);

  // Consume the first slice's budget synchronously.
  const immediate = run(() => {
    now += 4.0;
    order.push('sync');
    return 42;
  }, 0);
  assert.equal(immediate, 42);

  // Queue work across all three lanes while the budget is exhausted.
  const results = await Promise.all([
    run(() => {
      order.push('lane0-a');
      return '0a';
    }, 0),
    run(() => {
      order.push('lane0-b');
      return '0b';
    }, 0),
    run(() => {
      order.push('lane1-a');
      return '1a';
    }, 1),
    run(() => {
      order.push('lane2-a');
      return '2a';
    }, 2),
    run(() => {
      order.push('lane2-b');
      return '2b';
    }, 2),
    run(() => {
      order.push('lane2-c');
      return '2c';
    }, 2),
  ]);

  assert.deepEqual(results, ['0a', '0b', '1a', '2a', '2b', '2c']);
  assert.deepEqual(order, ['sync', 'lane0-a', 'lane1-a', 'lane2-a', 'lane2-b', 'lane0-b', 'lane2-c']);
});

test('createFairWorkerBudget isolates thrown work and keeps draining subsequent tasks', async () => {
  let now = 0;
  const run = createFairWorkerBudget(1.0, [0, 1, 2, 2, 0, 2], () => now);
  run(() => {
    now += 2.0;
  }, 0);

  const failed = run(() => {
    throw new RangeError('boom');
  }, 2);
  const succeeded = run(() => 'ok', 0);

  await assert.rejects(Promise.resolve(failed), /boom/);
  assert.equal(await succeeded, 'ok');
});
