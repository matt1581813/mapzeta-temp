import test from 'node:test';
import assert from 'node:assert/strict';
import { Cartesian3, FixedFrameTransforms, Matrix4 } from '@cesium/core';
import { Camera } from '../../../src/render/scene/Camera.js';
import { GBufferDebugView } from '../../../src/render/features/gbufferDebug/GBufferDebugView.js';
/**
 * @private Original material plane and real Camera; tests never reproduce the product previous-state algorithm.
 */
function _fixture() {
  const model = FixedFrameTransforms.eastNorthUpToFixedFrame(new Cartesian3(6378137, 0, 0));
  const camera = new Camera(96, 64, {
    view: {
      destination: { x: 7378137, y: 0, z: 0 },
      orientation: { direction: { x: -1, y: 0, z: 0 }, up: { x: 0, y: 0, z: 1 } },
    },
    projection: { kind: 'perspective', fov: Math.PI / 3, near: 100, far: 4000000 },
  });
  Matrix4.multiplyByUniformScale(model, 300000, model);
  return { camera, model, state: new GBufferDebugView(model) };
}
/** Captured model/Camera precision is split only at the actual GPU input and does not lose CPU doubles. */
test('MRT view keeps distinct Cesium high/low and Float64 matrices', () => {
  const f = _fixture();
  f.state.update(f.camera.frameView, false);
  const v = f.state.values;
  assert.equal(v.anchorHigh[0]! + v.anchorLow[0]!, 6378137);
  assert.equal(v.currentCameraHigh[0]! + v.currentCameraLow[0]!, 7378137);
  assert.ok(v.currentMvp instanceof Float64Array);
  assert.deepEqual(v.previousMvp, v.currentMvp);
  assert.deepEqual(v.previousCameraHigh, v.currentCameraHigh);
});
/** Ordinary updates cannot publish a transform or Camera half before actual acceptance. */
test('MRT discarded view keeps the last committed Camera halves', () => {
  const f = _fixture();
  f.state.update(f.camera.frameView, false);
  f.state.commit();
  const high = [...f.state.committedCameraHigh];
  const low = [...f.state.committedCameraLow];
  f.camera.moveRight(20000);
  f.state.update(f.camera.frameView, false);
  assert.deepEqual(f.state.committedCameraHigh, high);
  assert.deepEqual(f.state.committedCameraLow, low);
  assert.deepEqual(f.state.values.previousCameraHigh, high);
  assert.deepEqual(f.state.values.previousCameraLow, low);
  assert.notDeepEqual(f.state.values.currentCameraLow, low);
});
/** Cesium adjusts width during ordinary orthographic movement; it remains real temporal motion. */
test('MRT orthographic width revision does not discard valid motion', () => {
  const f = _fixture();
  f.camera.setProjection({ kind: 'orthographic', width: 1200000, near: 100, far: 4000000 });
  f.state.update(f.camera.frameView, false);
  f.state.commit();
  const revision = f.camera.frameView.projectionRevision;
  const high = [...f.state.values.currentCameraHigh];
  const low = [...f.state.values.currentCameraLow];
  f.camera.moveRight(12000);
  f.state.update(f.camera.frameView, false);
  assert.notEqual(f.camera.frameView.projectionRevision, revision);
  assert.deepEqual(f.state.values.previousCameraHigh, high);
  assert.deepEqual(f.state.values.previousCameraLow, low);
  assert.notDeepEqual(f.state.values.currentCameraLow, low);
});
/** A new projection kind encodes zero motion without claiming an unsubmitted new history. */
test('MRT projection reset is an encoded candidate until commit', () => {
  const f = _fixture();
  f.state.update(f.camera.frameView, false);
  f.state.commit();
  const matrix = Matrix4.clone(f.state.previousMatrix);
  const low = [...f.state.committedCameraLow];
  f.camera.moveRight(12000);
  f.camera.setProjection({ kind: 'orthographic', width: 1200000, near: 100, far: 4000000 });
  f.state.update(f.camera.frameView, false);
  assert.deepEqual(f.state.values.previousMvp, f.state.values.currentMvp);
  assert.deepEqual(f.state.values.previousCameraLow, f.state.values.currentCameraLow);
  assert.ok(Matrix4.equals(matrix, f.state.previousMatrix));
  assert.deepEqual(f.state.committedCameraLow, low);
  f.state.commit();
  assert.deepEqual(f.state.committedCameraLow, f.state.values.currentCameraLow);
});
/** Ended frame loans can mutate in their owner,while accepted history stays independently owned. */
test('MRT history does not retain mutable current FrameView storage', () => {
  const f = _fixture();
  f.state.update(f.camera.frameView, false);
  f.state.commit();
  const low = [...f.state.committedCameraLow];
  const vp = [...f.state.values.previousViewProjection];
  f.camera.moveRight(10000);
  f.camera.frameView;
  assert.deepEqual(f.state.committedCameraLow, low);
  assert.deepEqual([...f.state.values.previousViewProjection], vp);
});
/** Stable frames and transitions reuse fixed arrays instead of snapshots or string keys. */
test('MRT view keeps every numeric container stable over committed frames', () => {
  const f = _fixture();
  const containers = { ...f.state.values };
  for (let i = 0; i < 24; i++) {
    f.state.update(f.camera.frameView, false);
    f.state.commit();
  }
  for (const name of Object.keys(containers) as (keyof typeof containers)[]) {
    assert.equal(f.state.values[name], containers[name]);
  }
});
