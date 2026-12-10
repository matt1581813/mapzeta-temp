import assert from 'node:assert/strict';
import test from 'node:test';
import { Cartesian3, Cartographic, Ellipsoid, Matrix4 } from '@cesium/core';
import { Camera } from '../../src/render/scene/Camera.js';

/** Preserve the original CameraSpec EPSILON6 world-vector expectation. */
function vector(actual: Readonly<Cartesian3>, expected: Cartesian3): void {
  assert.ok(Cartesian3.equalsEpsilon(actual, expected, 1e-6), `${actual} != ${expected}`);
}

/** Original 3D Cartesian setView behavior: down at the equator, north up and geographic height. */
test('sets a 3D Cartesian view with the original down/north basis', () => {
  const camera = new Camera(800, 400);
  const position = Cartesian3.fromDegrees(-75, 0, 100);
  camera.setView({ destination: position });
  vector(camera.positionWC, position);
  vector(
    camera.directionWC,
    Cartesian3.normalize(Cartesian3.negate(position, new Cartesian3()), new Cartesian3())
  );
  vector(camera.upWC, Cartesian3.UNIT_Z);
  vector(camera.rightWC, Cartesian3.cross(camera.directionWC, camera.upWC, new Cartesian3()));
  assert.ok(
    Cartographic.equalsEpsilon(
      camera.positionCartographic!,
      Ellipsoid.WGS84.cartesianToCartographic(position),
      1e-6
    )
  );
});

/** Original 3D orthographic setView fixture, with ground-independent height used to adjust width. */
test('preserves the original orthographic 3D setView width rule', () => {
  const camera = new Camera(800, 400);
  camera.setProjection({ kind: 'orthographic', width: 1000, near: 1, far: 1e9 });
  const position = Cartesian3.fromDegrees(-75, 0, 100);
  camera.setView({ destination: position });
  vector(
    camera.directionWC,
    Cartesian3.normalize(Cartesian3.negate(position, new Cartesian3()), new Cartesian3())
  );
  vector(camera.upWC, Cartesian3.UNIT_Z);
  const snapshot = camera.snapshot();
  assert.equal(snapshot.projection.kind, 'orthographic');
  if (snapshot.projection.kind !== 'orthographic') {
    throw new Error('Expected orthographic configuration');
  }
  assert.equal(snapshot.projection.width, camera.positionCartographic!.height);
});

/** Original CameraSpec rotation-order input; HPR is a geographic, not world-axis, orientation. */
test('preserves the original heading/pitch/roll rotation order', () => {
  const camera = new Camera(800, 400);
  const position = Cartesian3.fromDegrees(-117.16, 32.71, 0);
  camera.setView({ destination: position, orientation: { heading: Math.PI, pitch: 0, roll: Math.PI / 4 } });
  vector(camera.positionWC, position);
  assert.ok(Math.abs(camera.heading - Math.PI) < 1e-6);
  assert.ok(Math.abs(camera.pitch) < 1e-6);
  assert.ok(Math.abs(camera.roll - Math.PI / 4) < 1e-6);
});

for (const changed of ['heading', 'pitch', 'roll'] as const) {
  /** Original CameraSpec setView(1/2/3) keeps position while changing one orientation component. */
  test(`changes ${changed} while retaining the original Cartesian destination`, () => {
    const camera = new Camera(800, 400);
    const position = Cartesian3.fromDegrees(-117.16, 32.71, 0);
    const first = {
      heading: Math.PI / 4,
      pitch: ((changed === 'heading' ? -50 : 50) * Math.PI) / 180,
      roll: Math.PI / 4,
    };
    camera.setView({ destination: position, orientation: first });
    const next = { ...first };
    if (changed === 'heading') {
      next.heading = (200 * Math.PI) / 180;
    } else if (changed === 'pitch') {
      next.pitch = (-50 * Math.PI) / 180;
    } else {
      next.roll = (200 * Math.PI) / 180;
    }
    camera.setView({ orientation: next });
    vector(camera.positionWC, position);
    assert.ok(Math.abs(camera.heading - next.heading) < 1e-6);
    assert.ok(Math.abs(camera.pitch - next.pitch) < 1e-6);
    assert.ok(Math.abs(camera.roll - next.roll) < 1e-6);
  });
}

/** Original world direction/up setView fixture. */
test('accepts original world-space direction and up vectors', () => {
  const camera = new Camera(800, 400);
  camera.setView({
    destination: Cartesian3.fromDegrees(-117.16, 32.71, 0),
    orientation: {
      direction: Cartesian3.negate(Cartesian3.UNIT_Z, new Cartesian3()),
      up: Cartesian3.clone(Cartesian3.UNIT_Y),
    },
  });
  vector(camera.directionWC, Cartesian3.negate(Cartesian3.UNIT_Z, new Cartesian3()));
  vector(camera.upWC, Cartesian3.UNIT_Y);
});

/** The actual FrameView maps the camera origin to zero and current look direction to negative view Z. */
test('builds stable world and relative view matrices from the real Camera', () => {
  const camera = new Camera(800, 400);
  const position = Cartesian3.fromDegrees(116.3913, 39.9075, 12345);
  camera.setView({ destination: position, orientation: { heading: 0.3, pitch: -0.7, roll: 0.1 } });
  camera.update();
  const view = camera.frameView;
  const eye = Matrix4.multiplyByPoint(view.viewMatrix, position, new Cartesian3());
  assert.ok(Cartesian3.magnitude(eye) < 1e-8);
  const ahead = Cartesian3.add(
    position,
    Cartesian3.multiplyByScalar(camera.directionWC, 100, new Cartesian3()),
    new Cartesian3()
  );
  const actual = Matrix4.multiplyByPoint(view.viewMatrix, ahead, new Cartesian3());
  vector(actual, new Cartesian3(0, 0, -100));
  const matrix = view.viewMatrix;
  const projection = view.projection;
  for (let i = 0; i < 240; i++) {
    camera.update();
    assert.equal(camera.frameView, view);
    assert.equal(view.viewMatrix, matrix);
    assert.equal(view.projection, projection);
  }
  assert.equal(Matrix4.getTranslation(view.relativeViewMatrix, new Cartesian3()).x, 0);
  assert.equal(Matrix4.getTranslation(view.relativeViewMatrix, new Cartesian3()).y, 0);
  assert.equal(Matrix4.getTranslation(view.relativeViewMatrix, new Cartesian3()).z, 0);
  const relativeAhead = Cartesian3.multiplyByScalar(camera.directionWC, 100, new Cartesian3());
  vector(
    Matrix4.multiplyByPoint(view.relativeViewMatrix, relativeAhead, new Cartesian3()),
    new Cartesian3(0, 0, -100)
  );
  const depth = camera.captureDepthSnapshot();
  assert.ok(Matrix4.equals(depth.viewMatrix, view.viewMatrix));
  assert.equal(camera.captureDepthSnapshot(), depth);
});

/** Projection switching/viewport changes use actual Reverse-Z preparation, without changing public far. */
test('uses Reverse-Z for both projections and keeps public finite far', () => {
  const camera = new Camera(800, 400);
  camera.setProjection({ kind: 'perspective', fov: 1, near: 2, far: 1e9 });
  camera.update();
  const view = camera.frameView;
  assert.equal(view.depthConvention, 'reverse-z-infinite-perspective');
  assert.equal(view.projection[14], 2);
  camera.resize(1600, 400);
  camera.update();
  assert.equal(camera.snapshot().aspectRatio, 4);
  camera.setProjection({ kind: 'orthographic', width: 1000, near: 1, far: 1001 });
  camera.update();
  assert.equal(view.depthConvention, 'reverse-z-finite-orthographic');
  assert.equal(camera.snapshot().projection.far, 1001);
});

/** Invalid external vectors/parameters cannot replace an admitted Camera or its prepared projection. */
test('rejects invalid pose or projection while retaining the previous Camera state', () => {
  const camera = new Camera(800, 400);
  const before = camera.snapshot();
  assert.throws(() => camera.setView({ destination: { x: NaN, y: 0, z: 0 } }));
  assert.throws(() =>
    camera.setView({ orientation: { direction: Cartesian3.UNIT_X, up: Cartesian3.UNIT_X } })
  );
  assert.throws(() => camera.setProjection({ kind: 'perspective', fov: 0, near: 1, far: 2 }));
  assert.deepEqual(camera.snapshot(), before);
});

/** A rejected view preparation must not publish a new viewport or retire the old native frustum. */
test('retains its prepared view when resize preparation fails', () => {
  const camera = new Camera(800, 400);
  const before = camera.snapshot();
  const depth = camera.captureDepthSnapshot();
  assert.throws(() => camera.resize(0, 400));
  assert.deepEqual(camera.snapshot(), before);
  assert.equal(camera.captureDepthSnapshot(), depth);
});
