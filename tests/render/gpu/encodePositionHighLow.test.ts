import { it } from 'node:test';
import assert from 'node:assert/strict';
import { Cartesian3, EncodedCartesian3 } from '@cesium/core';
import { encodePositionHighLow } from '../../../src/render/gpu/coordinates/encodePositionHighLow.js';
import { Camera } from '../../../src/render/scene/Camera.js';

/** Independent original Cesium expected values,including signs and fixed-point boundaries. */
it('encodes admitted ECEF triples exactly like the pinned original Cesium implementation', () => {
  const high = [0, 0, 0, 0];
  const low = [0, 0, 0, 0];
  const original = new EncodedCartesian3();
  for (const values of [
    [0, -0, 0],
    [65535.999999, -65535.999999, 65536],
    [65536.000001, -65536.000001, -131072],
    [6378137.123456, -4200000.654321, 3150000.0001],
    [149597870700.125, -384400000.015, 1e-6],
  ]) {
    EncodedCartesian3.fromCartesian(new Cartesian3(...values), original);
    encodePositionHighLow(values[0]!, values[1]!, values[2]!, high, low);
    assert.deepEqual(high.slice(0, 3), [original.high.x, original.high.y, original.high.z]);
    assert.deepEqual(low.slice(0, 3), [original.low.x, original.low.y, original.low.z]);
    for (let axis = 0; axis < 3; axis++) {
      assert.ok(Math.abs(high[axis]! + low[axis]! - values[axis]!) === 0);
    }
  }
});
/** Repeated updates must only write the original caller-owned vectors,including neutral fourth lanes. */
it('retains coordinate vectors and the original f32 low-word precision for small Earth-scale deltas', () => {
  const high = [0, 0, 0, 7];
  const low = [0, 0, 0, 9];
  const cameraHigh = [0, 0, 0, 0];
  const cameraLow = [0, 0, 0, 0];
  // Original65536encoding has a millimetre-scale low-word quantum at WGS84;
  // require the original representable bounds,not impossible universal0.1mm.
  for (const [origin, delta, tolerance] of [
    [6378137.12345, 0.01, 0.0003],
    [6356992.12345, 0.001, 1e-8],
  ]) {
    encodePositionHighLow(origin!, 0, 0, high, low);
    encodePositionHighLow(origin! + delta!, 0, 0, cameraHigh, cameraLow);
    const relative =
      Math.fround(Math.fround(high[0]!) - Math.fround(cameraHigh[0]!)) +
      Math.fround(Math.fround(low[0]!) - Math.fround(cameraLow[0]!));
    assert.ok(Math.abs(relative + delta!) < tolerance!);
    assert.equal(Math.fround(origin!) - Math.fround(origin! + delta!), 0);
  }
  assert.equal(high[3], 7);
  assert.equal(low[3], 9);
});

/** The actual Camera owns its frame vectors; rotation/still frames cannot replace them or alter its ECEF origin. */
it('Camera retains original halves across still/rotation updates and refreshes them for actual position changes', () => {
  const position = new Cartesian3(6378137.12345, 2000000.45678, 1000000.98765);
  const camera = new Camera(256, 256, {
    view: {
      destination: position,
      orientation: { direction: { x: -1, y: 0, z: 0 }, up: { x: 0, y: 0, z: 1 } },
    },
  });
  const view = camera.frameView;
  const high = view.positionHigh;
  const low = view.positionLow;
  const values = [...high, ...low];
  for (let frame = 0; frame < 24; frame++) {
    camera.update();
    assert.equal(camera.frameView, view);
    assert.equal(view.positionHigh, high);
    assert.equal(view.positionLow, low);
    assert.deepEqual([...high, ...low], values);
  }
  camera.setView({ orientation: { direction: { x: 0, y: -1, z: 0 }, up: { x: 0, y: 0, z: 1 } } });
  camera.update();
  assert.deepEqual([...high, ...low], values);
  assert.equal(camera.positionWC.x, position.x);
  position.x += 0.01;
  camera.setView({ destination: position });
  camera.update();
  const original = EncodedCartesian3.fromCartesian(position);
  assert.equal(view.positionHigh, high);
  assert.equal(view.positionLow, low);
  assert.deepEqual(high.slice(0, 3), [original.high.x, original.high.y, original.high.z]);
  assert.deepEqual(low.slice(0, 3), [original.low.x, original.low.y, original.low.z]);
  assert.notDeepEqual([...high, ...low], values);
});
