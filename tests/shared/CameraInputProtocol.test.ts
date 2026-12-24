import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  readCameraControllerConfiguration,
  readCameraControllerPatch,
  readCameraInput,
} from '../../src/shared/protocol/CameraInputProtocol.js';
it('preserves original zoom defaults and explicitly represents unbounded maximum distance', () => {
  const c = readCameraControllerConfiguration({});
  assert.equal(c.enableInputs, true);
  assert.equal(c.enableZoom, true);
  assert.equal(c.inertiaZoom, 0.8);
  assert.equal(c.zoomFactor, 5);
  assert.equal(c.minimumZoomRate, 20);
  assert.equal(c.maximumMovementRatio, 0.1);
  assert.equal(c.minimumZoomDistance, 1);
  assert.equal(c.maximumZoomDistance, null);
  assert.equal(c.enableCollisionDetection, true);
  assert.equal(c.minimumPickingTerrainHeight, 150000);
  assert.equal(c.minimumPickingTerrainDistanceWithInertia, 4000);
  assert.ok(Object.isFrozen(c));
});
it('captures controller patches once and preserves omitted settings', () => {
  const first = readCameraControllerConfiguration({ zoomFactor: 2, minimumZoomRate: 1.5 });
  const raw = { enableZoom: false };
  const patch = readCameraControllerPatch(raw);
  raw.enableZoom = true;
  const c = readCameraControllerConfiguration(patch, first);
  assert.equal(c.enableZoom, false);
  assert.equal(c.zoomFactor, 2);
  assert.equal(c.minimumZoomRate, 1.5);
  assert.equal(
    readCameraControllerConfiguration({ maximumZoomDistance: Infinity }).maximumZoomDistance,
    null
  );
});
it('rejects unsupported or invalid new controller configuration', () => {
  for (const value of [
    { inertiaZoom: -1 },
    { inertiaZoom: 1.1 },
    { zoomFactor: NaN },
    { minimumZoomRate: 0 },
    { minimumZoomRate: -1 },
    { minimumZoomRate: NaN },
    { minimumZoomRate: Infinity },
    { enableZoom: 1 },
    { maximumMovementRatio: 0 },
    { minimumZoomDistance: -1 },
    { minimumZoomDistance: 10, maximumZoomDistance: 5 },
    { minimumPickingTerrainHeight: Infinity },
    { flyTo: true },
  ]) {
    assert.throws(() => readCameraControllerConfiguration(value), TypeError);
  }
});
it('admits only finite cloned input and an explicit reset', () => {
  assert.deepEqual(
    readCameraInput({ kind: 'wheel', position: { x: 10, y: 20 }, delta: 120, timestamp: 1000 }),
    { kind: 'wheel', position: { x: 10, y: 20 }, delta: 120, timestamp: 1000 }
  );
  assert.deepEqual(readCameraInput({ kind: 'reset' }), { kind: 'reset' });
  for (const input of [
    { kind: 'wheel', position: { x: NaN, y: 0 }, delta: 1, timestamp: 0 },
    { kind: 'wheel', position: { x: 0, y: 0 }, delta: Infinity, timestamp: 0 },
    { kind: 'wheel', position: { x: 0, y: 0 }, delta: 1, timestamp: -1 },
    { kind: 'unknown' },
  ]) {
    assert.throws(() => readCameraInput(input), TypeError);
  }
});
it('admits left drag control/movement separately from wheel without an RPC identity', () => {
  for (const input of [
    { kind: 'pointerDown', button: 0, modifiers: 0, position: { x: 10, y: 20 }, timestamp: 1000 },
    {
      kind: 'pointerMove',
      modifiers: 0,
      timestamp: 1000,
      startPosition: { x: 10, y: 20 },
      endPosition: { x: 30, y: 40 },
    },
    { kind: 'pointerUp', button: 0, timestamp: 1020 },
  ]) {
    assert.equal(readCameraInput(input), input);
  }
  assert.throws(() =>
    readCameraInput({
      kind: 'pointerMove',
      modifiers: 0,
      timestamp: 1000,
      startPosition: { x: 0, y: 0 },
      endPosition: { x: Infinity, y: 0 },
    })
  );
});
it('retains original rotation defaults and admits a separate left-drag switch', () => {
  const c = readCameraControllerConfiguration({});
  assert.equal(c.enableRotate, true);
  assert.equal(c.inertiaSpin, 0.9);
  assert.equal(c.navigationMode, 'cesium');
  assert.equal(readCameraControllerConfiguration({ navigationMode: 'maplibre' }).navigationMode, 'maplibre');
  assert.throws(() => readCameraControllerConfiguration({ navigationMode: 'orbit' }), /navigationMode/);
  assert.equal(c.minimumTrackBallHeight, 7500000);
  assert.equal(readCameraControllerConfiguration({ enableRotate: false }).enableRotate, false);
  for (const patch of [{ inertiaSpin: 2 }, { enableRotate: 1 }, { minimumTrackBallHeight: -1 }]) {
    assert.throws(() => readCameraControllerConfiguration(patch), TypeError);
  }
});
it('admits right and Shift facts while rejecting malformed modifiers only at ingress', () => {
  assert.equal(readCameraControllerConfiguration({}).enableLook, true);
  assert.equal(readCameraControllerConfiguration({ enableLook: false }).enableLook, false);
  assert.throws(() => readCameraControllerConfiguration({ enableLook: 1 }), TypeError);
  const input = { kind: 'pointerDown', button: 2, modifiers: 1, position: { x: 10, y: 20 }, timestamp: 1000 };
  assert.equal(readCameraInput(input), input);
  for (const modifiers of [-1, 8, 0.5, '1', NaN]) {
    assert.throws(() => readCameraInput({ ...input, modifiers }), TypeError);
  }
});
it('preserves native tilt defaults and validates the explicit optional radian cap at configuration ingress', () => {
  const c = readCameraControllerConfiguration({});
  assert.equal(c.enableTilt, true);
  assert.equal(c.maximumTiltAngle, null);
  assert.equal(readCameraControllerConfiguration({ maximumTiltAngle: 0 }).maximumTiltAngle, 0);
  assert.equal(readCameraControllerConfiguration({ maximumTiltAngle: Math.PI }).maximumTiltAngle, Math.PI);
  assert.equal(
    readCameraControllerConfiguration(
      { maximumTiltAngle: null },
      readCameraControllerConfiguration({ maximumTiltAngle: 0.5 })
    ).maximumTiltAngle,
    null
  );
  for (const patch of [
    { enableTilt: 1 },
    { maximumTiltAngle: -1 },
    { maximumTiltAngle: Math.PI + 0.01 },
    { maximumTiltAngle: NaN },
    { maximumTiltAngle: Infinity },
  ]) {
    assert.throws(() => readCameraControllerConfiguration(patch), TypeError);
  }
});
it('admits only finite typed touch identity/position batches at the receiving boundary', () => {
  const down = { kind: 'touchDown', id: 1, position: { x: 100, y: 200 }, modifiers: 0, timestamp: 1000 };
  const move = {
    kind: 'touchMove',
    points: [
      { id: 1, x: 110, y: 210 },
      { id: 2, x: 200, y: 300 },
    ],
    modifiers: 0,
    timestamp: 1017,
  };
  const up = { kind: 'touchUp', id: 1, modifiers: 0, timestamp: 1020 };
  for (const input of [down, move, up]) {
    assert.equal(readCameraInput(input), input);
  }
  for (const input of [
    { ...down, id: 1.5 },
    { ...down, id: '1' },
    { ...move, points: [] },
    { ...move, points: [{ id: 1, x: Infinity, y: 0 }] },
    { ...move, points: [{ id: NaN, x: 0, y: 0 }] },
    { ...up, modifiers: 8 },
  ]) {
    assert.throws(() => readCameraInput(input), TypeError);
  }
});

it('rejects minimumZoomRate above the 5906376272000 clamp ceiling (P2-3)', () => {
  assert.equal(readCameraControllerPatch({ minimumZoomRate: 5906376272000 }).minimumZoomRate, 5906376272000);
  assert.throws(() => readCameraControllerPatch({ minimumZoomRate: 5906376272001 }), TypeError);
});
