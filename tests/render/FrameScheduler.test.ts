import { PublicationQueue } from '../../src/render/resources/PublicationQueue.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { FrameScheduler } from '../../src/render/runtime/FrameScheduler.js';
import type { AnimationFrameClock } from '../../src/render/runtime/NativeFrameScheduler.js';
import { FramePipeline } from '../../src/render/pipeline/FramePipeline.js';
import { FrameTasksRuntime } from '../../src/render/runtime/FrameTasksRuntime.js';
import { Scene } from '../../src/render/scene/Scene.js';

/** Replace only the native callback boundary, never the real scheduler/pipeline/Scene implementation. */
class Scope implements AnimationFrameClock {
  readonly pending = new Map<number, (timestamp: number) => void>();
  requests = 0;
  /** Record callback identity to check per-frame closure reuse. */
  requestAnimationFrame(callback: (timestamp: number) => void): number {
    const id = ++this.requests;
    this.pending.set(id, callback);
    return id;
  }
  /** Remove only the explicitly cancelled native request. */
  cancelAnimationFrame(id: number): void {
    this.pending.delete(id);
  }
  /** Deliver a timestamp; product code makes every admission and requeue decision. */
  tick(timestamp: number): void {
    const [id, callback] = this.pending.entries().next().value!;
    this.pending.delete(id);
    callback(timestamp);
  }
}

/** Preserve the original stop/restart expectations through the actual frame execution chain. */
test('restarts the real pipeline with a fresh cadence and one native request', () => {
  const scope = new Scope();
  const scene = new Scene([0, 0, 0, 1]);
  const tasks = new FrameTasksRuntime(scene, {
    /** No main subscribers exist in this fixture. */ sendMainFrameSignal() {
      assert.fail('unexpected signal');
    },
  });
  const scheduler = new FrameScheduler(
    new FramePipeline(
      { /** GPU encoding is the only replaced side effect. */ draw() {} },
      scene,
      tasks,
      new PublicationQueue()
    ),
    {
      /** Unexpected frame failures fail the test. */ reportFrameError(error) {
        throw error;
      },
    },
    scope,
    60
  );
  scheduler.start();
  scheduler.start();
  assert.equal(scope.pending.size, 1);
  scope.tick(100);
  scope.tick(101);
  assert.equal(scene.frameNumber, 1);
  scheduler.stop();
  const requests = scope.requests;
  assert.equal(scope.pending.size, 0);
  scheduler.start();
  assert.equal(scope.requests, requests + 1);
  scope.tick(101);
  scope.tick(102);
  assert.equal(scene.frameNumber, 2);
  scheduler.destroy();
  tasks.destroy();
  assert.equal(scope.pending.size, 0);
});

/** The native adapter and caller retain their callbacks; no per-frame callback wrapper is needed. */
test('retains native callback identity across frames and unchanged cap updates', () => {
  const scope = new Scope();
  const scene = new Scene([0, 0, 0, 1]);
  const tasks = new FrameTasksRuntime(scene, { /** No main subscriber. */ sendMainFrameSignal() {} });
  const scheduler = new FrameScheduler(
    new FramePipeline(
      { /** Real GPU boundary replacement. */ draw() {} },
      scene,
      tasks,
      new PublicationQueue()
    ),
    {
      /** Fail on actual task/submission errors. */ reportFrameError(error) {
        throw error;
      },
    },
    scope,
    60
  );
  scheduler.start();
  const callback = scope.pending.values().next().value;
  scope.tick(0);
  scheduler.configure(true, 60);
  scope.tick(1);
  assert.equal(scene.frameNumber, 1);
  assert.equal(scope.pending.size, 1);
  assert.equal(scope.pending.values().next().value, callback);
  scheduler.destroy();
  tasks.destroy();
});

/** An actual module exception must stop the native loop and publish no successful submission. */
test('stops and reports an application task failure before any GPU submission', () => {
  const scope = new Scope();
  const scene = new Scene([0, 0, 0, 1]);
  const errors: unknown[] = [];
  const tasks = new FrameTasksRuntime(scene, { /** No main subscriber. */ sendMainFrameSignal() {} });
  tasks.registerModule('failure', '1', {
    /** Admit an actual failing user task. */ createTask() {
      return {
        /** Failure occurs inside the real production queue. */ execute() {
          throw new Error('scheduled task failed');
        },
      };
    },
  });
  tasks.addWorkerTask(1, { moduleId: 'failure', version: '1', options: {} }, true);
  const scheduler = new FrameScheduler(
    new FramePipeline(
      {
        /** No GPU call is permitted after the user task failed. */ draw() {
          assert.fail('failed task reached GPU submit');
        },
      },
      scene,
      tasks,
      new PublicationQueue()
    ),
    {
      /** Record the actual owning frame boundary error. */ reportFrameError(error) {
        errors.push(error);
      },
    },
    scope
  );
  scheduler.start();
  scope.tick(0);
  assert.equal(scheduler.running, false);
  assert.equal(scope.pending.size, 0);
  assert.equal(scene.frameNumber, 0);
  assert.equal(tasks.workerCount, 0);
  assert.equal((errors[0] as Error).message, 'scheduled task failed');
  scheduler.destroy();
  tasks.destroy();
});
