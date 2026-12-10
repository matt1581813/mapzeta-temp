import test from 'node:test';
import assert from 'node:assert/strict';
import { Cartesian3, Cartesian4, Matrix4 } from '@cesium/core';
import { Camera } from '../../../src/render/scene/Camera.js';
import {
  TemporalSurfaceState,
  TemporalMaterialState,
  TemporalTileState,
  TemporalRigidState,
} from '../../../src/render/features/temporalReconstruction/TemporalSurfaceState.js';

/**
 * @private Actual Camera and explicit accepted predecessor data; the state owner has no GPU allocation dependency.
 */
function _frame(orthographic = false) {
  const camera = new Camera(640, 360, {
    view: {
      destination: { x: 0, y: 0, z: 0 },
      orientation: { direction: { x: 0, y: 0, z: -1 }, up: { x: 0, y: 1, z: 0 } },
    },
    projection: orthographic
      ? { kind: 'orthographic', width: 20, near: 1, far: 1000 }
      : { kind: 'perspective', fov: Math.PI / 3, near: 1, far: 1000 },
  });
  return {
    camera,
    history: {
      id: 1,
      serial: 0,
      valid: false,
      previousRelativeViewProjection: Matrix4.clone(camera.frameView.relativeViewProjection),
      previousCameraHigh: new Float64Array(camera.frameView.positionHigh),
      previousCameraLow: new Float64Array(camera.frameView.positionLow),
      currentRelativeViewProjection: camera.frameView.relativeViewProjection,
      currentCameraHigh: camera.frameView.positionHigh,
      currentCameraLow: camera.frameView.positionLow,
      currentJitter: new Float64Array(2),
    },
  };
}

/** Original material test: a discarded capture must be rejected again,and a new history owner cannot inherit coincident serials. */
test('original reactive material changes are consumed only by accepted submit', () => {
  const state = new TemporalSurfaceState();
  const record = new TemporalMaterialState(new TemporalTileState());
  const material = {};
  const geometry = {};
  state.beginFrame(0, 1);
  assert.equal(state.captureSurface(record, geometry, material), true);
  state.settleFrame(false, 0);
  state.beginFrame(0, 1);
  assert.equal(state.captureSurface(record, geometry, material), true);
  state.settleFrame(true, 1);
  state.beginFrame(1, 1);
  assert.equal(state.captureSurface(record, geometry, material), false);
  state.settleFrame(true, 2);
  state.beginFrame(2, 1);
  assert.equal(state.captureSurface(record, geometry, {}), true);
  state.settleFrame(true, 3);
  state.beginFrame(3, 2);
  assert.equal(state.captureSurface(record, geometry, material), true);
  state.settleFrame(false, 3);
});

/** Original batch test: changed lower imagery invalidates subsequent unchanged batches of the same tile. */
test('original reactive lower batches conservatively invalidate their entire tile', () => {
  const state = new TemporalSurfaceState();
  const tile = new TemporalTileState();
  const a = new TemporalMaterialState(tile);
  const b = new TemporalMaterialState(tile);
  const material = {};
  const geometry = {};
  state.beginFrame(0, 1);
  state.captureSurface(a, geometry, material);
  state.captureSurface(b, geometry, material);
  state.settleFrame(true, 1);
  state.beginFrame(1, 1);
  assert.equal(state.captureSurface(a, geometry, {}), true);
  assert.equal(state.captureSurface(b, geometry, material), true);
  state.settleFrame(false, 1);
  assert.equal(state.participantCount, 0);
});

/** Original disappearing-tail test uses a complete publication token separate from surviving material/batch identities. */
test('original reactive composition rejects a removed tail batch through failure and retry', () => {
  const state = new TemporalSurfaceState();
  const tile = new TemporalTileState();
  const first = new TemporalMaterialState(tile);
  const tail = new TemporalMaterialState(tile);
  const material = {};
  const geometry = {};
  const complete = {};
  const shortened = {};
  state.beginFrame(0, 1);
  state.captureSurface(first, geometry, material, complete);
  state.captureSurface(tail, geometry, material, complete);
  state.settleFrame(true, 1);
  state.beginFrame(1, 1);
  assert.equal(state.captureSurface(first, geometry, material, complete), false);
  state.settleFrame(true, 2);
  for (let attempt = 0; attempt < 2; attempt++) {
    state.beginFrame(2, 1);
    assert.equal(state.captureSurface(first, geometry, material, shortened), true);
    state.settleFrame(attempt === 1, attempt === 1 ? 3 : 2);
  }
  state.beginFrame(3, 1);
  assert.equal(state.captureSurface(first, geometry, material, shortened), false);
  state.settleFrame(true, 4);
});

for (const orthographic of [false, true]) {
  /** Original rigid-pose cases retain an accepted predecessor through a rejected new pose for each projection. */
  test(`original motion retains only accepted rigid pose (${orthographic})`, () => {
    const { history, camera } = _frame(orthographic);
    const owner = new TemporalSurfaceState();
    const record = new TemporalRigidState();
    const world = Matrix4.fromTranslation(new Cartesian3(0, 0, -20));
    owner.beginFrame(0, 1);
    assert.equal(owner.captureRigid(record, world, history), false);
    owner.settleFrame(true, 1);
    history.valid = true;
    history.serial = 1;
    Matrix4.setTranslation(world, new Cartesian3(2, 0, -25), world);
    owner.beginFrame(1, 1);
    assert.equal(owner.captureRigid(record, world, history), true);
    const local = new Cartesian4(1, 2, 3, 1);
    const expected = Matrix4.multiplyByVector(
      Matrix4.multiply(camera.frameView.projection, record.previousWorld, new Matrix4()),
      local,
      new Cartesian4()
    );
    const linear = Matrix4.multiplyByVector(
      Matrix4.fromArray(Array.from(record.values.previousLinearViewProjection)),
      new Cartesian4(1, 2, 3, 0),
      new Cartesian4()
    );
    const origin = new Cartesian4(
      record.values.previousAnchorHigh[0]! + record.values.previousAnchorLow[0]!,
      record.values.previousAnchorHigh[1]! + record.values.previousAnchorLow[1]!,
      record.values.previousAnchorHigh[2]! + record.values.previousAnchorLow[2]!,
      1
    );
    const translated = Matrix4.multiplyByVector(
      Matrix4.fromArray(Array.from(record.values.previousRelativeViewProjection)),
      origin,
      new Cartesian4()
    );
    assert.ok(Cartesian4.equalsEpsilon(Cartesian4.add(linear, translated, linear), expected, 1e-12));
    owner.settleFrame(false, 1);
    assert.equal(record.previousWorld[12], 0);
    assert.equal(record.previousWorld[14], -20);
    assert.equal(owner.rigidCount, 0);
  });
}

/** Original extent replacement cannot reuse a previous owner's coincident frame/serial. */
test('original motion does not inherit a replaced history owner', () => {
  const { history } = _frame();
  const record = new TemporalRigidState();
  const world = Matrix4.clone(Matrix4.IDENTITY);
  for (let id = 1; id <= 2; id++) {
    const owner = new TemporalSurfaceState();
    history.id = id;
    history.valid = true;
    history.serial = 0;
    owner.beginFrame(0, id);
    assert.equal(owner.captureRigid(record, world, history), false);
    assert.equal(owner.rigidCount, 1);
    owner.settleFrame(true, 1);
  }
});

/** Accepted gaps,geometry swaps and material changes all reject locally without consuming the change on discard. */
test('surface continuity rejects hidden predecessor and changed geometry', () => {
  const owner = new TemporalSurfaceState();
  const record = new TemporalMaterialState(new TemporalTileState());
  const geometry = {};
  const material = {};
  owner.beginFrame(0, 1);
  owner.captureSurface(record, geometry, material);
  owner.settleFrame(true, 1);
  owner.beginFrame(1, 1);
  owner.settleFrame(true, 2);
  owner.beginFrame(2, 1);
  assert.equal(owner.captureSurface(record, geometry, material), true);
  owner.settleFrame(true, 3);
  owner.beginFrame(3, 1);
  assert.equal(owner.captureSurface(record, {}, material), true);
  owner.settleFrame(false, 3);
});

/** Real Camera halves must survive as-is,including small displacements near an ECEF encoding boundary. */
test('rigid shader values retain actual previous high-low Camera and anchor splits', () => {
  const { history, camera } = _frame();
  const owner = new TemporalSurfaceState();
  const record = new TemporalRigidState();
  const world = Matrix4.fromTranslation(new Cartesian3(6378137.001, 65536.001, -20));
  camera.setView({
    destination: { x: 6378137.002, y: 65535.999, z: 0 },
    orientation: { direction: { x: 0, y: 0, z: -1 }, up: { x: 0, y: 1, z: 0 } },
  });
  const view = camera.frameView;
  Matrix4.clone(view.relativeViewProjection, history.previousRelativeViewProjection);
  history.previousCameraHigh.set(view.positionHigh);
  history.previousCameraLow.set(view.positionLow);
  owner.beginFrame(0, 1);
  owner.captureRigid(record, world, history);
  owner.settleFrame(true, 1);
  history.serial = 1;
  history.valid = true;
  const high = Array.from(history.previousCameraHigh);
  const low = Array.from(history.previousCameraLow);
  camera.moveRight(0.01);
  Matrix4.setTranslation(world, new Cartesian3(6378137.011, 65536.001, -20), world);
  owner.beginFrame(1, 1);
  assert.equal(owner.captureRigid(record, world, history), true);
  assert.deepEqual(Array.from(record.values.previousCameraHigh), high);
  assert.deepEqual(Array.from(record.values.previousCameraLow), low);
  assert.ok(
    Math.abs(record.values.previousAnchorHigh[0]! + record.values.previousAnchorLow[0]! - 6378137.001) < 1e-9
  );
  owner.settleFrame(false, 1);
});

/** Workspaces and pending arrays are reused;one rigid captured multiple times appears once in the accepted set. */
test('rigid capture reuses numeric containers and deduplicates the same transaction', () => {
  const { history } = _frame();
  const owner = new TemporalSurfaceState();
  const record = new TemporalRigidState();
  const world = Matrix4.clone(Matrix4.IDENTITY);
  const values = record.values;
  const previous = record.previousWorld;
  for (let frame = 0; frame < 20; frame++) {
    owner.beginFrame(frame, 1);
    owner.captureRigid(record, world, history);
    owner.captureRigid(record, world, history);
    assert.equal(owner.rigidCount, 1);
    owner.settleFrame(true, frame + 1);
    history.serial = frame + 1;
    history.valid = true;
  }
  assert.equal(record.values, values);
  assert.equal(record.previousWorld, previous);
});

/** Replacing the local ledger cannot reuse a material's coincident queued frame or its tile's reactive epoch. */
test('material ownership survives a replacement ledger with coincident local frame', () => {
  const record = new TemporalMaterialState(new TemporalTileState());
  const material = {};
  const geometry = {};
  for (let id = 1; id <= 2; id++) {
    const owner = new TemporalSurfaceState();
    owner.beginFrame(0, id);
    assert.equal(owner.captureSurface(record, geometry, material), true);
    assert.equal(owner.participantCount, 1);
    owner.settleFrame(true, 1);
    owner.beginFrame(1, id);
    assert.equal(owner.captureSurface(record, geometry, material), false);
    owner.settleFrame(true, 2);
  }
});

/** An accepted frame in which a rigid body was absent cannot be silently skipped by that body's pose history. */
test('rigid continuity rejects an accepted visibility gap', () => {
  const { history } = _frame();
  const owner = new TemporalSurfaceState();
  const record = new TemporalRigidState();
  const world = Matrix4.clone(Matrix4.IDENTITY);
  owner.beginFrame(0, 1);
  owner.captureRigid(record, world, history);
  owner.settleFrame(true, 1);
  history.valid = true;
  history.serial = 1;
  owner.beginFrame(1, 1);
  owner.settleFrame(true, 2);
  history.serial = 2;
  owner.beginFrame(2, 1);
  assert.equal(owner.captureRigid(record, world, history), false);
  owner.settleFrame(false, 2);
  assert.equal(record.serial, 1);
});
