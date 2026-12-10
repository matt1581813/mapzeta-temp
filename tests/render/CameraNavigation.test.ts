import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Cartesian3, Cartographic, Ellipsoid, Math as CesiumMath, Ray } from '@cesium/core';
import { Camera } from '../../src/render/scene/Camera.js';

/** Original CameraSpec 3D basis and finite frustum, without a legacy Scene acting as the tested implementation. */
function camera(): Camera {
  return new Camera(400, 400, {
    view: {
      destination: { x: 0, y: 0, z: 1 },
      orientation: { direction: { x: 0, y: 0, z: -1 }, up: { x: 0, y: 1, z: 0 } },
    },
    projection: { kind: 'perspective', fov: Math.PI / 3, near: 1, far: 1e9 },
  });
}
/** Preserve the original vector epsilon rather than testing the implementation's own projection formula. */
function vector(actual: Readonly<Cartesian3>, expected: Cartesian3, epsilon = 1e-14): void {
  assert.ok(Cartesian3.equalsEpsilon(actual, expected, epsilon), `${actual} != ${expected}`);
}

it('original: perspective pick ray uses the lower-center window coordinate', () => {
  const c = camera();
  const ray = c.getPickRay({ x: 200, y: 400 });
  vector(ray.origin, new Cartesian3(0, 0, 1));
  vector(
    ray.direction,
    Cartesian3.normalize(new Cartesian3(0, -Math.tan(Math.PI / 6), -1), new Cartesian3()),
    1e-15
  );
});
it('original: orthographic 3D rays translate the origin and preserve world direction', () => {
  const c = camera();
  c.setProjection({ kind: 'orthographic', width: 20, near: 1, far: 21 });
  const ray = c.getPickRay({ x: 240, y: 160 });
  vector(ray.origin, new Cartesian3(2, 2, 1));
  vector(ray.direction, new Cartesian3(0, 0, -1));
});
it('ray results reuse caller storage and CSS coordinates stay consistent after a DPR resize', () => {
  const c = camera();
  const ray = new Ray();
  const origin = ray.origin;
  const direction = ray.direction;
  c.getPickRay({ x: 120, y: 300 }, ray);
  const before = new Ray(ray.origin, ray.direction);
  c.resize(800, 800, 2);
  assert.equal(c.getPickRay({ x: 120, y: 300 }, ray), ray);
  assert.equal(ray.origin, origin);
  assert.equal(ray.direction, direction);
  vector(ray.origin, before.origin);
  vector(ray.direction, before.direction);
  c.resize(800, 800, 1);
  c.getPickRay({ x: 240, y: 600 }, ray);
  vector(ray.direction, before.direction);
});
it('original: center ellipsoid pick is geographic zero and a corner misses', () => {
  const radius = Ellipsoid.WGS84.maximumRadius;
  const c = new Camera(400, 400, {
    view: {
      destination: { x: 2 * radius, y: 0, z: 0 },
      orientation: { direction: { x: -1, y: 0, z: 0 }, up: { x: 0, y: 0, z: 1 } },
    },
    projection: { kind: 'perspective', fov: CesiumMath.toRadians(60), near: 100, far: 60 * radius },
  });
  const p = c.pickEllipsoid({ x: 200, y: 200 }, Ellipsoid.WGS84)!;
  assert.ok(
    Cartographic.equalsEpsilon(Ellipsoid.WGS84.cartesianToCartographic(p), new Cartographic(0, 0, 0), 1e-12)
  );
  assert.equal(c.pickEllipsoid({ x: 0, y: 0 }, Ellipsoid.WGS84), undefined);
});
it('original: ellipsoid picking works ten metres above the north pole', () => {
  const minimum = Ellipsoid.WGS84.minimumRadius;
  const c = camera();
  c.setView({
    destination: { x: 0, y: 0, z: minimum + 10 },
    orientation: { direction: { x: 0, y: 0, z: -1 }, up: { x: 1, y: 0, z: 0 } },
  });
  assert.ok(Math.abs(c.pickEllipsoid({ x: 0, y: 0 }, Ellipsoid.WGS84)!.z - minimum) < 1e-4);
});
it('ellipsoid query preserves a result on miss, supports an inside origin and stable output identity', () => {
  const c = camera();
  const result = new Cartesian3(9, 8, 7);
  c.setView({
    destination: { x: 0, y: 0, z: 0 },
    orientation: { direction: { x: 1, y: 0, z: 0 }, up: { x: 0, y: 0, z: 1 } },
  });
  assert.equal(c.pickEllipsoid({ x: 200, y: 200 }, Ellipsoid.UNIT_SPHERE, result), result);
  vector(result, new Cartesian3(1, 0, 0));
  c.setView({
    destination: { x: 2, y: 0, z: 0 },
    orientation: { direction: { x: 1, y: 0, z: 0 }, up: { x: 0, y: 0, z: 1 } },
  });
  assert.equal(c.pickEllipsoid({ x: 200, y: 200 }, Ellipsoid.UNIT_SPHERE, result), undefined);
  vector(result, new Cartesian3(1, 0, 0));
});
it('new pick input is validated once at its API boundary', () => {
  const c = camera();
  assert.throws(() => c.getPickRay(undefined as never), TypeError);
  assert.throws(() => c.getPickRay({ x: NaN, y: 0 }), TypeError);
  assert.throws(() => c.pickEllipsoid({ x: 0, y: Infinity }), TypeError);
});

for (const [method, expected] of [
  ['moveForward', new Cartesian3(0, 0, -2)],
  ['moveBackward', new Cartesian3(0, 0, 4)],
  ['moveUp', new Cartesian3(0, 3, 1)],
  ['moveDown', new Cartesian3(0, -3, 1)],
  ['moveRight', new Cartesian3(3, 0, 1)],
  ['moveLeft', new Cartesian3(-3, 0, 1)],
  ['zoomIn', new Cartesian3(0, 0, -2)],
  ['zoomOut', new Cartesian3(0, 0, 4)],
] as const) {
  it(`original: ${method} moves along the current 3D basis without changing orientation`, () => {
    const c = camera();
    const view = c.frameView;
    c[method](3);
    vector(c.positionWC, expected);
    vector(c.directionWC, new Cartesian3(0, 0, -1));
    vector(c.upWC, new Cartesian3(0, 1, 0));
    assert.equal(c.frameView, view);
    assert.equal(view.viewRevision, 2);
  });
}
it('original: moving along a supplied vector preserves its scale and keeps stable matrices', () => {
  const c = camera();
  const view = c.frameView;
  const matrix = view.viewMatrix;
  c.move({ x: 2, y: 3, z: 4 }, 3);
  vector(c.positionWC, new Cartesian3(6, 9, 13));
  assert.equal(c.frameView.viewMatrix, matrix);
});
it('original: default forward and zoom amounts are 100000 metres', () => {
  const c = camera();
  c.moveForward();
  vector(c.positionWC, new Cartesian3(0, 0, -99999));
  c.zoomOut();
  vector(c.positionWC, new Cartesian3(0, 0, 1));
});
it('invalid explicit movement is rejected before the camera changes', () => {
  const c = camera();
  const before = c.snapshot();
  assert.throws(() => c.move({ x: NaN, y: 0, z: 0 }, 2), TypeError);
  assert.throws(() => c.zoomIn(Infinity), TypeError);
  assert.deepEqual(c.snapshot(), before);
});
