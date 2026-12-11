import test from 'node:test';
import assert from 'node:assert/strict';
import { Matrix4, Cartesian4, Ellipsoid } from '@cesium/core';
import { Camera } from '../../../src/render/scene/Camera.js';
import { TemporalJitter } from '../../../src/render/features/temporalReconstruction/TemporalJitter.js';
import { captureAtmosphereView } from '../../../src/render/features/environment/atmosphere/AtmosphereCoordinates.js';
import type { AtmosphereViewSource } from '../../../src/render/features/environment/atmosphere/AtmosphereView.js';
import type { FrameView } from '../../../src/render/pipeline/contracts/FrameView.js';

/**
 * @private Actual Camera depth math,with the original near/far,extent and both native Reverse-Z conventions.
 */
function _camera(orthographic = false): Camera {
  return new Camera(640, 360, {
    view: {
      destination: { x: 0, y: 0, z: 7000000 },
      orientation: { direction: { x: 0, y: 0, z: -1 }, up: { x: 0, y: 1, z: 0 } },
    },
    projection: orthographic
      ? { kind: 'orthographic', width: 20, near: 1, far: 1000 }
      : { kind: 'perspective', fov: Math.PI / 3, near: 1, far: 1000 },
  });
}
/**
 * @private Borrow real prepared Camera fields in the existing atmosphere port; no reconstructed or copied view algorithm.
 */
function _source(view: FrameView): AtmosphereViewSource {
  return {
    positionWC: view.positionWC,
    viewMatrix: view.viewMatrix,
    inverseProjection: view.inverseProjection,
    projectionKind: view.depthConvention === 'reverse-z-finite-orthographic' ? 'orthographic' : 'perspective',
    viewRevision: view.viewRevision,
    projectionRevision: view.projectionRevision,
    viewport: { x: 0, y: 0, width: 640, height: 360 },
  };
}
for (const orthographic of [false, true]) {
  /** Original first two cases retain exact private inverse and unmodified public projection for all eight phases. */
  test(`original TemporalJitter private inverse and public projection (${orthographic})`, () => {
    const camera = _camera(orthographic);
    const base = camera.frameView;
    const before = Matrix4.clone(base.projection);
    const jitter = new TemporalJitter({ width: 640, height: 360 });
    const product = new Matrix4();
    for (let phase = 0; phase < 8; phase++) {
      const depth = jitter.prepare(base);
      assert.equal(depth.jitterUv, jitter.uv);
      assert.equal(base.jitterUv, undefined);
      assert.ok(Matrix4.equals(base.projection, before));
      Matrix4.multiply(depth.projection, depth.inverseProjection, product);
      assert.ok(Matrix4.equalsEpsilon(product, Matrix4.IDENTITY, 1e-12));
      const point = new Cartesian4(2, 1, -20, 1);
      const a = Matrix4.multiplyByVector(base.projection, point, new Cartesian4());
      const b = Matrix4.multiplyByVector(depth.projection, point, new Cartesian4());
      assert.ok(Math.abs(b.x / b.w / 2 - jitter.uv[0]! - a.x / a.w / 2) < 0.5e-12);
      assert.ok(Math.abs(-b.y / b.w / 2 - jitter.uv[1]! + a.y / a.w / 2) < 0.5e-12);
      jitter.commit();
    }
    assert.equal(jitter.index, 0);
  });
}
/** Original third case repeats a discarded phase and retains its output/array identity,then resets exactly. */
test('original TemporalJitter discard,reuse and reset behavior', () => {
  const camera = _camera();
  const jitter = new TemporalJitter({ width: 640, height: 360 });
  const snapshot = jitter.prepare(camera.frameView);
  const uv = Array.from(jitter.uv);
  assert.equal(jitter.prepare(camera.frameView), snapshot);
  assert.deepEqual(Array.from(jitter.uv), uv);
  jitter.commit();
  jitter.prepare(camera.frameView);
  assert.notDeepEqual(Array.from(jitter.uv), uv);
  jitter.reset();
  jitter.prepare(camera.frameView);
  assert.deepEqual(Array.from(jitter.uv), uv);
});
/** Original fourth case exercises the actual atmosphere capture against mutable borrowed matrices and real authoritative Camera movement. */
test('original TemporalJitter invalidates actual atmosphere capture on borrowed changes', () => {
  const camera = _camera();
  const jitter = new TemporalJitter({ width: 640, height: 360 });
  const view = jitter.prepare(camera.frameView);
  const source = _source(view);
  const medium = { bottomRadius: 6360 };
  const before = captureAtmosphereView(source, Ellipsoid.WGS84, medium);
  jitter.commit();
  jitter.prepare(camera.frameView);
  source.projectionRevision = view.projectionRevision;
  const next = captureAtmosphereView(source, Ellipsoid.WGS84, medium, before);
  assert.notEqual(next, before);
  assert.notDeepEqual(next.inverseProjection, before.inverseProjection);
  camera.moveRight(1000);
  jitter.prepare(camera.frameView);
  source.positionWC = view.positionWC;
  source.viewRevision = view.viewRevision;
  source.projectionRevision = view.projectionRevision;
  const moved = captureAtmosphereView(source, Ellipsoid.WGS84, medium, next);
  assert.equal(moved.ecef[0], 1000);
  assert.equal(next.ecef[0], 0);
});
/** Complete frame assembly keeps exact public Camera/halves and all current inverse matrices valid. */
test('TemporalJitter keeps unjittered Camera authority and complete frame inverse', () => {
  const camera = _camera();
  const base = camera.frameView;
  const jitter = new TemporalJitter({ width: 640, height: 360 });
  const projection = Matrix4.clone(base.projection);
  const vp = Matrix4.clone(base.viewProjection);
  const low = [...base.positionLow];
  for (let phase = 0; phase < 8; phase++) {
    const view = jitter.prepare(base);
    assert.equal(view.positionWC, base.positionWC);
    assert.equal(view.positionHigh, base.positionHigh);
    assert.equal(view.positionLow, base.positionLow);
    assert.equal(view.viewMatrix, base.viewMatrix);
    assert.equal(view.inverseViewMatrix, base.inverseViewMatrix);
    assert.equal(view.relativeViewMatrix, base.relativeViewMatrix);
    assert.ok(Matrix4.equals(base.projection, projection));
    assert.ok(Matrix4.equals(base.viewProjection, vp));
    assert.deepEqual(Array.from(base.positionLow), low);
    const identity = Matrix4.multiply(view.viewProjection, view.inverseViewProjection, new Matrix4());
    assert.ok(Matrix4.equalsEpsilon(identity, Matrix4.IDENTITY, 1e-9));
    const relative = Matrix4.multiply(view.projection, base.relativeViewMatrix, new Matrix4());
    assert.ok(Matrix4.equalsEpsilon(relative, view.relativeViewProjection, 1e-12));
    jitter.commit();
  }
});
/** All output matrices are retained workspaces; frames need neither a snapshot nor a new projection object. */
test('TemporalJitter reuses the entire FrameView workspace over phases and Camera changes', () => {
  const camera = _camera();
  const jitter = new TemporalJitter({ width: 640, height: 360 });
  const view = jitter.prepare(camera.frameView);
  const projection = view.projection;
  const inverse = view.inverseProjection;
  const vp = view.viewProjection;
  const relative = view.relativeViewProjection;
  const inverseVp = view.inverseViewProjection;
  const uv = jitter.uv;
  const pixels = jitter.pixels;
  for (let i = 0; i < 24; i++) {
    if (i === 8) {
      camera.moveRight(0.01);
    }
    assert.equal(jitter.prepare(camera.frameView), view);
    jitter.commit();
  }
  assert.equal(view.projection, projection);
  assert.equal(view.inverseProjection, inverse);
  assert.equal(view.viewProjection, vp);
  assert.equal(view.relativeViewProjection, relative);
  assert.equal(view.inverseViewProjection, inverseVp);
  assert.equal(jitter.uv, uv);
  assert.equal(jitter.pixels, pixels);
});

for (const orthographic of [false, true]) {
  /** An independent homogeneous-coordinate oracle includes background depth zero;
   * it proves the consumer's UV translation using actual core matrices,without
   * copying the production jitter implementation or inventing finite far points.
   */
  test(`stable atmosphere UV reconstructs the actual jittered ray/depth (${orthographic})`, () => {
    const base = _camera(orthographic).frameView;
    const jitter = new TemporalJitter({ width: 640, height: 360 });
    for (let phase = 0; phase < 8; phase++) {
      const raster = jitter.prepare(base);
      for (const [u, v] of [
        [0.5 / 640, 0.5 / 360],
        [0.5, 0.5],
        [639.5 / 640, 359.5 / 360],
      ]) {
        for (const depth of [0, 0.1, 1]) {
          const actual = Matrix4.multiplyByVector(
            raster.inverseProjection,
            new Cartesian4(2 * u! - 1, 1 - 2 * v!, depth, 1),
            new Cartesian4()
          );
          const stable = Matrix4.multiplyByVector(
            base.inverseProjection,
            new Cartesian4(2 * (u! - jitter.uv[0]!) - 1, 1 - 2 * (v! - jitter.uv[1]!), depth, 1),
            new Cartesian4()
          );
          for (const component of ['x', 'y', 'z', 'w'] as const) {
            assert.ok(
              Math.abs(actual[component] - stable[component]) <=
                1e-12 * Math.max(1, Math.abs(actual[component])),
              `${phase}/${u}/${v}/${depth}/${component}`
            );
          }
        }
      }
      jitter.commit();
    }
  });
}
