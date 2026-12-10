import { PublicationQueue } from '../../src/render/resources/PublicationQueue.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Scene } from '../../src/render/scene/Scene.js';
import { FramePipeline } from '../../src/render/pipeline/FramePipeline.js';
import { FrameTasksRuntime } from '../../src/render/runtime/FrameTasksRuntime.js';
import type { WorkerTaskModule } from '../../src/shared/protocol/FrameTaskProtocol.js';

/** Port the original runtime integration assertions using only a GPU-side-effect boundary double. */
test('runs Worker tasks before drawing and signals only subscribed 12 Hz work', () => {
  const scene = new Scene([0, 0, 0, 1]);
  const order: string[] = [];
  const calls: number[][] = [];
  const signals: number[] = [];
  const signalOwner = {
    /** Record signals after actual pipeline submission acceptance. */ sendMainFrameSignal() {
      signals.push(scene.frameNumber);
    },
  };
  const tasks = new FrameTasksRuntime(scene, signalOwner);
  const module: WorkerTaskModule = {
    /** Create the original stable task with captured module options. */
    createTask(options) {
      const value = (options as { value: number }).value;
      return {
        /** Execute against the real production Scene instance. */ execute(timestamp, target) {
          assert.equal(target, scene);
          calls.push([timestamp, value]);
          order.push('worker task');
        },
      };
    },
  };
  tasks.registerModule('demo', '1', module);
  tasks.addWorkerTask(1, { moduleId: 'demo', version: '1', options: { value: 7 } }, false);
  tasks.addSystemTask(2, {
    /** Preserve the system initialization-before-draw position. */ execute() {
      order.push('initialize');
    },
  });
  tasks.setMainFrameTasks(true, 5);
  const pipeline = new FramePipeline(
    {
      /** This is the unavoidable GPU side-effect boundary. */ draw() {
        order.push('render');
      },
    },
    scene,
    tasks,
    new PublicationQueue()
  );
  for (let i = 0; i < 240; i++) {
    pipeline.render((i * 1000) / 240);
  }
  assert.equal(calls.length, 60);
  assert.ok(calls.every((call) => call[1] === 7));
  assert.deepEqual(order.slice(0, 3), ['worker task', 'initialize', 'render']);
  assert.equal(order.filter((step) => step === 'render').length, 240);
  assert.equal(signals.length, 12);
  assert.ok(signals.every((serial) => serial > 0));
  tasks.removeWorkerTask(1);
  tasks.setMainFrameTasks(false, 5);
  pipeline.render(2000);
  assert.equal(calls.length, 60);
  assert.equal(signals.length, 12);
  tasks.destroy();
  assert.equal(tasks.workerCount, 0);
  assert.equal(tasks.mainNotificationCount, 0);
  assert.equal(tasks.systemCount, 0);
});

/** A failed user task cannot publish a frame serial or a completed-frame signal. */
test('preserves one-shot consumption when user work aborts a frame', () => {
  const scene = new Scene([0, 0, 0, 1]);
  let draws = 0;
  let notifications = 0;
  const tasks = new FrameTasksRuntime(scene, {
    /** Count real post-submit signal requests. */ sendMainFrameSignal() {
      notifications++;
    },
  });
  tasks.registerModule('failure', '1', {
    /** Create an intentional user exception. */ createTask() {
      return {
        /** Throw before GPU submission. */ execute() {
          throw new Error('user failure');
        },
      };
    },
  });
  tasks.addWorkerTask(1, { moduleId: 'failure', version: '1', options: {} }, true);
  tasks.setMainFrameTasks(true, 5);
  const pipeline = new FramePipeline(
    {
      /** Count attempts reaching the GPU boundary. */ draw() {
        draws++;
      },
    },
    scene,
    tasks,
    new PublicationQueue()
  );
  assert.throws(() => pipeline.render(0), { message: 'user failure' });
  assert.equal(draws, 0);
  assert.equal(scene.frameNumber, 0);
  assert.equal(notifications, 0);
  pipeline.render(100);
  assert.equal(draws, 1);
  assert.equal(scene.frameNumber, 1);
  assert.equal(notifications, 1);
  assert.equal(tasks.workerCount, 0);
  tasks.destroy();
});
