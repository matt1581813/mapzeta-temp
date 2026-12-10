import assert from 'node:assert/strict';
import { afterEach, it, mock } from 'node:test';
import { FrameScheduler } from '../../src/render/runtime/FrameScheduler.js';
import { FramePipeline } from '../../src/render/pipeline/FramePipeline.js';
import { FrameTasksRuntime } from '../../src/render/runtime/FrameTasksRuntime.js';
import { PublicationQueue } from '../../src/render/resources/PublicationQueue.js';
import { Scene } from '../../src/render/scene/Scene.js';
import type { AnimationFrameClock } from '../../src/render/runtime/NativeFrameScheduler.js';
import type { FrameLoadBudget } from '../../src/render/pipeline/FrameLoadBudget.js';
/** Control only actual native callback/time effects, never the product scheduler or limiter. */
class Clock implements AnimationFrameClock {
  now = 0;
  handle = 0;
  callback: ((timestamp: number) => void) | undefined;
  requestAnimationFrame(callback: (timestamp: number) => void): number {
    this.callback = callback;
    return ++this.handle;
  }
  cancelAnimationFrame(): void {
    this.callback = undefined;
  }
  tick(time: number): void {
    this.now = time;
    const callback = this.callback!;
    this.callback = undefined;
    callback(time);
  }
}
const owners: { scheduler: FrameScheduler; tasks: FrameTasksRuntime; queue: PublicationQueue }[] = [];
/** Restore native clock seams and release real production owners. */
afterEach(() => {
  for (const owner of owners) {
    owner.scheduler.destroy();
    owner.tasks.destroy();
    owner.queue.destroy();
  }
  owners.length = 0;
  mock.restoreAll();
});
/**
 * @param cap Already admitted frame rate.
 * @returns Actual pipeline, scheduler and publication queue on a controlled native clock.
 */
function _fixture(cap: number | null = 240) {
  const clock = new Clock();
  const timers: (() => void)[] = [];
  const scene = new Scene([0, 0, 0, 1]);
  const tasks = new FrameTasksRuntime(scene, { sendMainFrameSignal() {} });
  mock.method(performance, 'now', () => clock.now);
  const queue = new PublicationQueue({
    now: () => clock.now,
    schedule(callback: () => void) {
      timers.push(callback);
      return callback;
    },
    cancel(callback: () => void) {
      const index = timers.indexOf(callback);
      if (index !== -1) {
        timers.splice(index, 1);
      }
    },
  });
  const backend = {
    draw() {
      clock.now += 1;
    },
  };
  const pipeline = new FramePipeline(backend, scene, tasks, queue);
  const errors: unknown[] = [];
  const scheduler = new FrameScheduler(
    pipeline,
    {
      reportFrameError(error) {
        errors.push(error);
      },
    },
    clock,
    cap
  );
  owners.push({ scheduler, tasks, queue });
  return { clock, timers, scene, tasks, queue, backend, pipeline, scheduler, errors };
}

it('closes loading at loop start then opens a completion window on the same native Worker clock', () => {
  const f = _fixture();
  f.scheduler.start();
  assert.equal(f.queue.diagnostics.frameDeadline, 0);
  let commits = 0;
  f.queue.enqueue({
    key: 'resource',
    commit() {
      commits++;
    },
  });
  assert.equal(f.timers.length, 0);
  f.clock.tick(0);
  assert.equal(f.scene.frameNumber, 1);
  assert.equal(f.queue.diagnostics.frameActive, false);
  assert.ok(Math.abs(f.queue.diagnostics.frameDeadline! - (1 + (1000 / 240) * 0.5)) < 1e-10);
  f.timers.shift()!();
  assert.equal(commits, 1);
});
it('passes the same active CPU load budget to the actual globe preparation boundary', () => {
  const f = _fixture();
  let observed: FrameLoadBudget | undefined;
  f.pipeline.setGlobe({
    /** Observe the actual caller contract;no globe or budget algorithm is simulated. */ prepareFrame(
      _camera,
      _view,
      budget?: FrameLoadBudget
    ) {
      observed = budget;
      assert.equal(budget, f.pipeline.loadBudget);
      assert.ok(budget!.getLoadQueueTimeSlice() > 0);
      return [];
    },
  });
  f.scheduler.start();
  f.clock.tick(0);
  assert.equal(observed, f.pipeline.loadBudget);
  assert.equal(f.scene.frameNumber, 1);
  assert.deepEqual(f.errors, []);
});
it('observes every native callback before a render cap skips one', () => {
  const f = _fixture(60);
  f.scheduler.start();
  for (let i = 0; i < 10; i++) {
    f.clock.tick(i * 4);
  }
  assert.equal(f.pipeline.loadBudget.diagnostics.fastestAnimationFrameIntervalMs, 4);
  assert.equal(f.scene.frameNumber, 3);
  assert.equal(f.pipeline.loadBudget.diagnostics.targetFrameRate, 60);
});
it('keeps uncapped startup closed until a whole cadence cohort is confirmed', () => {
  const f = _fixture(null);
  f.scheduler.start();
  f.clock.tick(0);
  assert.equal(f.queue.diagnostics.frameDeadline, 0);
  for (let i = 1; i < 10; i++) {
    f.clock.tick(i * 4);
  }
  assert.equal(f.queue.diagnostics.frameDeadline, 39);
  assert.equal(f.scene.frameNumber, 10);
});
it("leaves an overlong frame's deadline expired instead of granting a new full interval", () => {
  const f = _fixture();
  mock.method(f.backend, 'draw', () => {
    f.clock.now += 10;
  });
  f.scheduler.start();
  f.clock.tick(100);
  assert.ok(Math.abs(f.queue.diagnostics.frameDeadline! - (100 + 1000 / 240)) < 1e-10);
  assert.ok(f.queue.diagnostics.frameDeadline! < f.clock.now);
  f.queue.enqueue({
    key: 'held',
    commit() {
      assert.fail('late frame granted loading');
    },
  });
  assert.equal(f.timers.length, 0);
});
it('clears pause gates and closes startup again on restart without a timer-generated frame', () => {
  const f = _fixture();
  f.scheduler.start();
  f.clock.tick(0);
  f.queue.setFramePending(true);
  f.scheduler.stop();
  assert.equal(f.queue.diagnostics.frameDeadline, undefined);
  assert.equal(f.queue.diagnostics.framePending, false);
  assert.equal(f.clock.callback, undefined);
  f.clock.now = 1000;
  f.scheduler.start();
  assert.equal(f.queue.diagnostics.frameDeadline, 1000);
  f.clock.tick(1000);
  assert.equal(f.scene.frameNumber, 2);
});
it('aborts failed frame accounting, stops rAF and clears the publication window', () => {
  const f = _fixture();
  mock.method(f.backend, 'draw', () => {
    f.pipeline.loadBudget.tryAcquirePreparationSlot();
    throw new Error('actual submit failure');
  });
  f.scheduler.start();
  f.clock.tick(0);
  assert.equal(f.scheduler.running, false);
  assert.equal(f.scene.frameNumber, 0);
  assert.equal(f.queue.diagnostics.frameActive, false);
  assert.equal(f.queue.diagnostics.frameDeadline, undefined);
  assert.equal(f.pipeline.loadBudget.diagnostics.preparationOperations, 0);
  assert.equal((f.errors[0] as Error).message, 'actual submit failure');
});
