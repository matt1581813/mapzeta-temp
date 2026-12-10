import test from 'node:test';
import assert from 'node:assert/strict';
import { Matrix4 } from '@cesium/core';
import { TemporalHistory } from '../../../src/render/features/temporalReconstruction/TemporalHistory.js';
import type { TemporalHistoryOwner } from '../../../src/render/features/temporalReconstruction/TemporalHistory.js';
import { Camera } from '../../../src/render/scene/Camera.js';

/**
 * @private Mock only the external native allocation/view/retirement port; history state is the actual production class.
 */
function _owner() {
  const requests: GPUTextureDescriptor[] = [];
  const released: GPUTexture[] = [];
  const views: GPUTextureView[] = [];
  const owner: TemporalHistoryOwner = {
    deviceGeneration: 1,
    destroyed: false,
    device: { limits: { maxTextureDimension2D: 8192 } },
    createTextureResource(descriptor) {
      requests.push(descriptor);
      return { label: descriptor.label } as GPUTexture;
    },
    createTextureView() {
      const view = {} as GPUTextureView;
      views.push(view);
      return view;
    },
    releaseTextureResource(texture) {
      released.push(texture);
    },
  };
  return { owner, requests, released, views };
}
/**
 * @private Actual Camera supplies native Reverse-Z matrices and authoritative high/low containers.
 */
function _camera(orthographic = false): Camera {
  return new Camera(640, 360, {
    view: {
      destination: { x: 7378137, y: 0, z: 0 },
      orientation: { direction: { x: -1, y: 0, z: 0 }, up: { x: 0, y: 0, z: 1 } },
    },
    projection: orthographic
      ? { kind: 'orthographic', width: 20, near: 1, far: 1000 }
      : { kind: 'perspective', fov: Math.PI / 3, near: 1, far: 1000 },
  });
}

/** Original first history spec: exactly six bounded targets,twenty accepted frames and idempotent release. */
test('original TemporalHistory allocates six bounded targets and no per-frame textures', () => {
  const f = _owner();
  const h = new TemporalHistory(f.owner, { width: 640, height: 360 });
  const camera = _camera();
  assert.deepEqual(
    f.requests.map((x) => x.format),
    ['rg16float', 'rg32float', 'rgba32float', 'r32float', 'rgba32float', 'r32float']
  );
  for (let i = 0; i < 20; i++) {
    h.beginFrame(camera.frameView, new Float64Array(2), i * 16, 15, 1, undefined);
    h.settleFrame(true);
  }
  assert.equal(f.requests.length, 6);
  assert.equal(h.serial, 20);
  h.destroy();
  h.destroy();
  assert.equal(f.released.length, 6);
});
/** Original second history spec: discard does not publish previous matrices,jitter,time,exposure or read role. */
test('original TemporalHistory discard preserves all committed frame parameters', () => {
  const f = _owner();
  const h = new TemporalHistory(f.owner, { width: 640, height: 360 });
  const camera = _camera();
  const a = Matrix4.clone(camera.frameView.viewMatrix);
  h.beginFrame(camera.frameView, new Float64Array([0.01, 0.02]), 10, 15, 1, undefined);
  h.settleFrame(true);
  const role = h.readIndex;
  camera.moveRight(5);
  h.beginFrame(camera.frameView, new Float64Array([0.02, 0.03]), 20, 10, 1, undefined);
  h.settleFrame(false);
  assert.equal(h.serial, 1);
  assert.equal(h.readIndex, role);
  assert.ok(Matrix4.equals(h.previousView, a));
  assert.deepEqual(Array.from(h.previousJitter), [0.01, 0.02]);
  assert.equal(h.previousTimestamp, 10);
  assert.equal(h.previousExposureEV100, 15);
  h.destroy();
});
/** Original third history spec: projection kind change rejects history and overlapping transaction is a real ownership error. */
test('original TemporalHistory invalidates projection switch and rejects overlap', () => {
  const f = _owner();
  const h = new TemporalHistory(f.owner, { width: 640, height: 360 });
  const camera = _camera();
  h.beginFrame(camera.frameView, new Float64Array(2), 0, 15, 1, undefined);
  h.settleFrame(true);
  camera.setProjection({ kind: 'orthographic', width: 20, near: 1, far: 1000 });
  h.beginFrame(camera.frameView, new Float64Array(2), 16, 15, 1, 1000);
  assert.equal(h.valid, false);
  assert.equal(h.resetReason, 'projection-kind');
  assert.throws(() => h.beginFrame(camera.frameView, new Float64Array(2), 17, 15, 1, 1000));
  h.settleFrame(false);
  h.destroy();
});
/** Preserve actual Camera halves instead of inverse-view reconstruction; candidate and committed arrays remain distinct. */
test('TemporalHistory commits actual high/low only after acceptance', () => {
  const f = _owner();
  const h = new TemporalHistory(f.owner, { width: 640, height: 360 });
  const camera = _camera();
  h.beginFrame(camera.frameView, new Float64Array(2), 0, 15, 1, undefined);
  h.settleFrame(true);
  const high = Array.from(h.previousCameraHigh);
  const low = Array.from(h.previousCameraLow);
  assert.deepEqual(high, Array.from(camera.frameView.positionHigh));
  assert.deepEqual(low, Array.from(camera.frameView.positionLow));
  camera.moveRight(0.01);
  h.beginFrame(camera.frameView, new Float64Array(2), 16, 15, 1, undefined);
  h.settleFrame(false);
  assert.deepEqual(Array.from(h.previousCameraHigh), high);
  assert.deepEqual(Array.from(h.previousCameraLow), low);
  h.beginFrame(camera.frameView, new Float64Array(2), 32, 15, 1, undefined);
  h.settleFrame(true);
  assert.deepEqual(Array.from(h.previousCameraLow), Array.from(camera.frameView.positionLow));
  assert.notDeepEqual(Array.from(h.previousCameraLow), low);
  h.destroy();
});
/** Camera-owned current matrices can change after a frame; accepted history must not retain mutable aliases. */
test('TemporalHistory owns its accepted matrices,halves and stable two roles', () => {
  const f = _owner();
  const h = new TemporalHistory(f.owner, { width: 640, height: 360 });
  const camera = _camera();
  const frames = h.frames;
  const first = frames[0];
  const second = frames[1];
  const view = h.previousView;
  const projection = h.previousProjection;
  const relative = h.previousRelativeViewProjection;
  const high = h.previousCameraHigh;
  const low = h.previousCameraLow;
  const jitter = h.previousJitter;
  h.beginFrame(camera.frameView, new Float64Array([0.01, 0.02]), 0, 15, 1, undefined);
  h.settleFrame(true);
  const committed = Matrix4.clone(h.previousView);
  camera.moveRight(1000);
  camera.frameView;
  assert.ok(Matrix4.equals(h.previousView, committed));
  for (let i = 0; i < 24; i++) {
    h.beginFrame(camera.frameView, new Float64Array(2), i * 16, 15, 1, undefined);
    h.settleFrame(true);
  }
  assert.equal(h.frames, frames);
  assert.equal(h.frames[0], first);
  assert.equal(h.frames[1], second);
  assert.equal(h.previousView, view);
  assert.equal(h.previousProjection, projection);
  assert.equal(h.previousRelativeViewProjection, relative);
  assert.equal(h.previousCameraHigh, high);
  assert.equal(h.previousCameraLow, low);
  assert.equal(h.previousJitter, jitter);
  assert.equal(h.byteLength, 640 * 360 * 52);
  h.destroy();
});
/** Ordinary orthographic width updates are motion,while explicit invalidate changes a generation without allocation. */
test('TemporalHistory preserves orthographic width motion and explicit reset storage', () => {
  const f = _owner();
  const h = new TemporalHistory(f.owner, { width: 640, height: 360 });
  const camera = _camera(true);
  h.beginFrame(camera.frameView, new Float64Array(2), 0, 15, 1, 1000);
  h.settleFrame(true);
  const generation = h.generation;
  const frames = h.frames;
  camera.moveRight(12000);
  h.beginFrame(camera.frameView, new Float64Array(2), 16, 15, 1, 1000);
  assert.equal(h.valid, true);
  assert.equal(h.generation, generation);
  h.settleFrame(true);
  h.invalidate('camera-cut');
  assert.equal(h.valid, false);
  assert.equal(h.generation, generation + 1);
  assert.equal(h.resetReason, 'camera-cut');
  assert.equal(h.frames, frames);
  assert.equal(f.requests.length, 6);
  h.destroy();
});
/** A view failure still leaves its parent in the actual owner rollback list. */
test('TemporalHistory releases every partially created parent on native view failure', () => {
  const f = _owner();
  const create = f.owner.createTextureView;
  let index = 0;
  f.owner.createTextureView = (texture) => {
    if (++index === 3) {
      throw new Error('intentional history view failure');
    }
    return create(texture);
  };
  assert.throws(() => new TemporalHistory(f.owner, { width: 640, height: 360 }), /intentional/);
  assert.equal(f.requests.length, 3);
  assert.equal(f.released.length, 3);
});
/** Parent allocation can fail independently; the prior successfully created parents are retired once. */
test('TemporalHistory partial allocation rollback and creation boundary', () => {
  const f = _owner();
  const allocate = f.owner.createTextureResource;
  let index = 0;
  f.owner.createTextureResource = (descriptor) => {
    if (++index === 4) {
      throw new Error('intentional history allocation failure');
    }
    return allocate(descriptor);
  };
  assert.throws(() => new TemporalHistory(f.owner, { width: 640, height: 360 }), /intentional/);
  assert.equal(f.requests.length, 3);
  assert.equal(f.released.length, 3);
  for (const extent of [
    { width: 0, height: 1 },
    { width: 1.2, height: 1 },
    { width: 1, height: 8193 },
  ]) {
    assert.throws(() => new TemporalHistory(_owner().owner, extent), RangeError);
  }
});
/** Actual retirement/device generation are mutable ownership,not a frame-time parameter Schema. */
test('TemporalHistory rejects retired owner and unmatched settlement', () => {
  const f = _owner();
  const h = new TemporalHistory(f.owner, { width: 2, height: 2 });
  const camera = _camera();
  assert.throws(() => h.settleFrame(false), /transaction/);
  h.destroy();
  assert.throws(() => h.beginFrame(camera.frameView, new Float64Array(2), 0, 15, 1, undefined), /retired/);
  const next = _owner();
  const other = new TemporalHistory(next.owner, { width: 2, height: 2 });
  (next.owner as { deviceGeneration: number }).deviceGeneration++;
  assert.throws(
    () => other.beginFrame(camera.frameView, new Float64Array(2), 0, 15, 1, undefined),
    /retired/
  );
  other.destroy();
  assert.equal(next.released.length, 6);
});
