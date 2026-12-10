import assert from 'node:assert/strict';
import test from 'node:test';
import { Cartesian3 } from '@cesium/core';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { FrameTasksRuntime } from '../../../src/render/runtime/FrameTasksRuntime.js';
import { Scene } from '../../../src/render/scene/Scene.js';
import type { FrameView } from '../../../src/render/pipeline/contracts/FrameView.js';
import type { IndexedDraw } from '../../../src/render/gpu/IndexedDraw.js';

/** Actual retained source adoption precedes collecting packets whose count or identity may change. GPU submission is the external seam. */
test('adopts prepared surface batches before collecting the same-frame draw list', () => {
  const scene = new Scene([0, 0, 0, 1], {}, {}, 32, 24);
  const tasks = new FrameTasksRuntime(scene, { sendMainFrameSignal() {} });
  const first = {} as IndexedDraw;
  const second = {} as IndexedDraw;
  let draws: readonly IndexedDraw[] = [first];
  const pipeline = new FramePipeline(
    {
      prepareSceneFrame() {
        draws = [first, second];
      },
      draw(actual) {
        assert.deepEqual(actual, [first, second]);
      },
    },
    scene,
    tasks,
    { beginFrame() {}, endFrame() {}, setFramePending() {}, setFrameDeadline() {} },
    undefined,
    {
      prepareFrame() {
        return draws;
      },
    }
  );
  pipeline.render(0);
  assert.equal(scene.frameNumber, 1);
  pipeline.destroy();
});

/** Actual Scene/Camera/tasks/pipeline; only the GPU submit and remote publication boundaries are external seams. */
test('passes the actual same-frame view into real Scene rendering', () => {
  const scene = new Scene(
    [0, 0, 0, 1],
    {},
    {
      view: {
        destination: new Cartesian3(0, 0, 10),
        orientation: { direction: new Cartesian3(0, 0, -1), up: new Cartesian3(0, 1, 0) },
      },
    },
    32,
    24
  );
  const tasks = new FrameTasksRuntime(scene, { sendMainFrameSignal() {} });
  const seen: { view: FrameView | undefined; z: number }[] = [];
  const backend = {
    draw(_draws: unknown, view?: FrameView) {
      seen.push({ view, z: view!.inverseViewMatrix[14]! });
    },
  };
  const publications = { beginFrame() {}, endFrame() {}, setFramePending() {}, setFrameDeadline() {} };
  const pipeline = new FramePipeline(backend, scene, tasks, publications);
  pipeline.render(0);
  scene.camera.setView({
    destination: new Cartesian3(0, 0, 8),
    orientation: { direction: new Cartesian3(0, 0, -1), up: new Cartesian3(0, 1, 0) },
  });
  pipeline.render(16);
  assert.equal(seen[0]!.view, scene.camera.frameView);
  assert.equal(seen[1]!.view, scene.camera.frameView);
  assert.equal(seen[0]!.z, 10);
  assert.equal(seen[1]!.z, 8);
  assert.equal(scene.frameNumber, 2);
  pipeline.destroy();
});
/** Stable frames use already-prepared numeric containers; the immutable retained-snapshot factory must not enter this path. */
test('does not capture immutable depth snapshots while rendering stable frames', () => {
  const scene = new Scene([0, 0, 0, 1], {}, {}, 32, 24);
  const view = scene.camera.frameView;
  const tasks = new FrameTasksRuntime(scene, { sendMainFrameSignal() {} });
  scene.camera.captureDepthSnapshot = () => {
    throw new Error('Frame path captured immutable snapshot');
  };
  let calls = 0;
  const pipeline = new FramePipeline(
    {
      draw(_draws, actual) {
        assert.equal(actual, view);
        calls++;
      },
    },
    scene,
    tasks,
    { beginFrame() {}, endFrame() {}, setFramePending() {}, setFrameDeadline() {} }
  );
  for (let i = 0; i < 240; i++) {
    pipeline.render(i * 4.2);
  }
  assert.equal(calls, 240);
  pipeline.destroy();
});
/** Failure propagates through the original transaction boundary; no successful frame or remote completion is manufactured. */
test('does not advance Scene frame completion after a submit failure', () => {
  const scene = new Scene([0, 0, 0, 1], {}, {}, 32, 24);
  const tasks = new FrameTasksRuntime(scene, { sendMainFrameSignal() {} });
  const settled: boolean[] = [];
  const pipeline = new FramePipeline(
    {
      draw(_draws, view) {
        assert.equal(view, scene.camera.frameView);
        throw new Error('actual submit failure');
      },
    },
    scene,
    tasks,
    {
      beginFrame() {},
      endFrame(value) {
        settled.push(value);
      },
      setFramePending() {},
      setFrameDeadline() {},
    }
  );
  assert.throws(() => pipeline.render(0), /actual submit failure/);
  assert.equal(scene.frameNumber, 0);
  assert.deepEqual(settled, [false]);
  pipeline.destroy();
});
