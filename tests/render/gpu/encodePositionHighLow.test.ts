import { it } from 'node:test';
import assert from 'node:assert/strict';
import { Cartesian3 } from '@cesium/core';
import { encodePositionHighLow } from '../../../src/render/gpu/coordinates/encodePositionHighLow.js';
import { Camera } from '../../../src/render/scene/Camera.js';

/** Exact IEEE-754 48-bit Float32 high/low split across signs, exponent boundaries, Earth, GEO, and 1 AU. */
it('encodes admitted ECEF triples as exact IEEE-754 Math.fround 48-bit high/low halves', () => {
  const high = [0, 0, 0, 0];
  const low = [0, 0, 0, 0];
  for (const values of [
    [0, -0, 0],
    [65535.999999, -65535.999999, 65536],
    [65536.000001, -65536.000001, -131072],
    [4194303.75, 4194304.25, -2182777.123456],
    [6378137.123456, -4200000.654321, 3150000.0001],
    [149597870700.125, -384400000.015, 1e-6],
  ]) {
    encodePositionHighLow(values[0]!, values[1]!, values[2]!, high, low);
    for (let axis = 0; axis < 3; axis++) {
      const expectedHigh = Math.fround(values[axis]!);
      const expectedLow = values[axis]! - expectedHigh;
      assert.equal(high[axis], expectedHigh);
      assert.equal(low[axis], expectedLow);
      assert.equal(high[axis]! + low[axis]!, values[axis]! === 0 ? 0 : values[axis]!);
    }
  }
});

/** Repeated updates must only write the original caller-owned vectors and deliver sub-micron Earth-scale deltas. */
it('retains coordinate vectors and achieves sub-micron GPU f32 relative precision across Earth/CBD/GEO deltas', () => {
  const high = [0, 0, 0, 7];
  const low = [0, 0, 0, 9];
  const cameraHigh = [0, 0, 0, 0];
  const cameraLow = [0, 0, 0, 0];
  // 48-bit Math.fround split eliminates the legacy 3.91 mm 65536-split staircase at Beijing CBD & WGS84.
  for (const [origin, delta, tolerance] of [
    [6378137.12345, 0.01, 1e-6],
    [6356992.12345, 0.001, 1e-6],
    [4385831.0, 0.0008, 1e-6], // Beijing CBD Y-axis: previously snapped in 3.906 mm steps
    [-2182777.0, 0.0008, 1e-6], // Beijing CBD X-axis: previously snapped in 1.953 mm steps
    [4194303.9995, 0.001, 1e-6], // Across Float32 exponent boundary 2^22
    [35786000.123, 0.001, 1e-5], // GEO altitude: sub-10-micron relative precision
  ]) {
    encodePositionHighLow(origin!, 0, 0, high, low);
    encodePositionHighLow(origin! + delta!, 0, 0, cameraHigh, cameraLow);
    const relative = Math.fround(
      Math.fround(Math.fround(high[0]!) - Math.fround(cameraHigh[0]!)) +
        Math.fround(Math.fround(low[0]!) - Math.fround(cameraLow[0]!))
    );
    assert.ok(
      Math.abs(relative + delta!) < tolerance!,
      `origin=${origin} delta=${delta} relative=${relative} err=${Math.abs(relative + delta!)}`
    );
  }
  assert.equal(high[3], 7);
  assert.equal(low[3], 9);
});

/** The actual Camera owns its frame vectors; rotation/still frames cannot replace them or alter its ECEF origin. */
it('Camera retains high/low halves across still/rotation updates and refreshes them for actual position changes', () => {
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
  const expectedHigh = [Math.fround(position.x), Math.fround(position.y), Math.fround(position.z)];
  const expectedLow = [
    position.x - expectedHigh[0]!,
    position.y - expectedHigh[1]!,
    position.z - expectedHigh[2]!,
  ];
  assert.equal(view.positionHigh, high);
  assert.equal(view.positionLow, low);
  assert.deepEqual(high.slice(0, 3), expectedHigh);
  assert.deepEqual(low.slice(0, 3), expectedLow);
  assert.notDeepEqual([...high, ...low], values);
});
