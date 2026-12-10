import assert from 'node:assert/strict';
import test from 'node:test';
import { FrameScheduler } from '../../src/render/runtime/FrameScheduler.js';
import { FramePipeline } from '../../src/render/pipeline/FramePipeline.js';
import { FrameTasksRuntime } from '../../src/render/runtime/FrameTasksRuntime.js';
import { PublicationQueue } from '../../src/render/resources/PublicationQueue.js';
import { Scene } from '../../src/render/scene/Scene.js';
import {
  readRenderLoopConfiguration,
  readSceneCommand,
  SCENE_PROTOCOL_VERSION,
} from '../../src/shared/protocol/SceneProtocol.js';
import type { AnimationFrameClock } from '../../src/render/runtime/NativeFrameScheduler.js';

/** Only the external native rAF boundary is replaced;all budgeting/admission uses actual production code. */
class Scope implements AnimationFrameClock {
  private _id = 0;
  private _callback: ((timestamp: number) => void) | undefined;
  /** Retain the native callback until an explicit external opportunity. */
  requestAnimationFrame(callback: (timestamp: number) => void): number {
    this._callback = callback;
    return ++this._id;
  }
  /** Cancel the actual owner's pending callback. */
  cancelAnimationFrame(): void {
    this._callback = undefined;
  }
  /** Deliver one real-opportunity timestamp without making an admission decision. */
  tick(timestamp: number): void {
    const callback = this._callback!;
    this._callback = undefined;
    callback(timestamp);
  }
}
/** Main and Worker configuration ingress share the actual range contract;no budget algorithm is copied. */
test('loading ratio admits inclusive endpoints and rejects malformed values at actual configuration/wire boundaries', () => {
  for (const loadTimeRatio of [0, 0.25, 0.5, 0.75, 1]) {
    const configuration = { enabled: true, targetFrameRate: 100, loadTimeRatio };
    assert.equal(readRenderLoopConfiguration(configuration), configuration);
    const command = {
      version: SCENE_PROTOCOL_VERSION,
      requestId: 1,
      type: 'configureRenderLoop',
      configuration,
    };
    assert.equal(readSceneCommand(command), command);
  }
  for (const loadTimeRatio of [-0.01, 1.01, NaN, Infinity, null, false, '0.5']) {
    const configuration = { enabled: true, targetFrameRate: 60, loadTimeRatio };
    assert.throws(() => readRenderLoopConfiguration(configuration), TypeError);
    assert.throws(
      () =>
        readSceneCommand({
          version: SCENE_PROTOCOL_VERSION,
          requestId: 1,
          type: 'configureRenderLoop',
          configuration,
        }),
      TypeError
    );
  }
  const omitted = { enabled: true, targetFrameRate: 60 };
  assert.equal(readRenderLoopConfiguration(omitted), omitted);
});
/** A loading-only change must not grant an extra render credit or change the original queue/preparation constants. */
test('loading ratio reaches the real pipeline and changes its deadline without resetting cadence', () => {
  const scope = new Scope();
  const scene = new Scene([0, 0, 0, 1]);
  const tasks = new FrameTasksRuntime(scene, {
    /** No main subscriber is registered. */ sendMainFrameSignal() {
      assert.fail('Unexpected main signal');
    },
  });
  const pipeline = new FramePipeline(
    { /** GPU submission is the sole unavoidable external side effect. */ draw() {} },
    scene,
    tasks,
    new PublicationQueue()
  );
  const scheduler = new FrameScheduler(
    pipeline,
    {
      /** Preserve an actual product failure. */ reportFrameError(error) {
        throw error;
      },
    },
    scope,
    100,
    0.25
  );
  assert.equal(scheduler.loadTimeRatio, 0.25);
  assert.equal(pipeline.loadBudget.diagnostics.loadTimeRatio, 0.25);
  assert.equal(pipeline.loadBudget.getFrameDeadline(100, 100), 102.5);
  scheduler.start();
  scope.tick(0);
  scope.tick(1);
  assert.equal(scene.frameNumber, 1);
  scheduler.configure(true, 100, 0.75);
  assert.equal(pipeline.loadBudget.getFrameDeadline(100, 100), 107.5);
  scope.tick(2);
  assert.equal(scene.frameNumber, 1);
  scope.tick(10);
  assert.equal(scene.frameNumber, 2);
  scheduler.configure(false, 100);
  assert.equal(scheduler.loadTimeRatio, 0.75);
  scheduler.configure(true, 100);
  assert.equal(scheduler.loadTimeRatio, 0.75);
  scope.tick(11);
  assert.equal(scene.frameNumber, 3);
  scheduler.configure(true, 100, 0);
  assert.equal(pipeline.loadBudget.getFrameDeadline(100, 100), 100);
  scope.tick(12);
  assert.equal(scene.frameNumber, 3);
  scheduler.configure(true, 100, 1);
  assert.equal(pipeline.loadBudget.getFrameDeadline(100, 100), 110);
  assert.equal(pipeline.loadBudget.diagnostics.maximumPreparationOperations, 8);
  assert.equal(pipeline.loadBudget.diagnostics.maximumLoadSliceMs, 1.25);
  scheduler.destroy();
  tasks.destroy();
  scene.destroy();
});
/** Every older native fixture omits the option;its accepted half-window behavior must remain exact. */
test('omitted loading ratio preserves the accepted half-window default', () => {
  const scene = new Scene([0, 0, 0, 1]);
  const tasks = new FrameTasksRuntime(scene, { /** No feedback needed. */ sendMainFrameSignal() {} });
  const pipeline = new FramePipeline(
    { /** External GPU boundary only. */ draw() {} },
    scene,
    tasks,
    new PublicationQueue()
  );
  const scheduler = new FrameScheduler(
    pipeline,
    {
      /** Unexpected runtime failures remain visible. */ reportFrameError(error) {
        throw error;
      },
    },
    new Scope(),
    100
  );
  assert.equal(scheduler.loadTimeRatio, 0.5);
  assert.equal(pipeline.loadBudget.getFrameDeadline(100, 100), 105);
  scheduler.destroy();
  tasks.destroy();
  scene.destroy();
});
