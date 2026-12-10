import assert from 'node:assert/strict';
import test from 'node:test';
import {
  Cartesian3,
  Cartesian4,
  Matrix4,
  OrthographicFrustum,
  OrthographicOffCenterFrustum,
  PerspectiveFrustum,
  PerspectiveOffCenterFrustum,
} from '@cesium/core';
import { ViewDepthState } from '../../src/render/scene/ViewDepthState.js';
import type { ViewDepthSnapshot, SceneFrustum } from '../../src/render/scene/ViewDepthState.js';

/** Original inputs, with only the preparation method name adapted to its configuration-time responsibility. */
function fixture() {
  const state = new ViewDepthState();
  const frustum = new PerspectiveFrustum({ fov: 1, aspectRatio: 2, near: 1, far: 1e9 });
  const viewport = { x: 0, y: 0, width: 800, height: 400 };
  return { state, frustum, viewport };
}

/** Clip-depth calculation consumes the actual production projection, not a copied projection algorithm. */
function depth(snapshot: ViewDepthSnapshot, distance: number): number {
  const clip = Matrix4.multiplyByVector(
    snapshot.projection,
    new Cartesian4(0, 0, -distance, 1),
    new Cartesian4()
  );
  return clip.z / clip.w;
}

/** Preserve the original absolute decimal-place expectation. */
function close(actual: number, expected: number, digits: number): void {
  assert.ok(Math.abs(actual - expected) < 0.5 * 10 ** -digits, `${actual} != ${expected}`);
}

/** Original near/d independent reference and monotonicity assertions. */
test('maps near to one and near/d references monotonically', () => {
  const { state, frustum, viewport } = fixture();
  for (const near of [0.1, 1, 100]) {
    frustum.near = near;
    const snapshot = state.prepare({ frustum, viewMatrix: Matrix4.IDENTITY, viewport });
    let previous = 2;
    for (const distance of [near, near * 10, 1e5, 2e6, 1e12]) {
      const actual = depth(snapshot, distance);
      close(actual, near / distance, 14);
      assert.ok(actual < previous);
      previous = actual;
    }
  }
});

/** Public CPU frustum values and its cached matrix must remain untouched. */
test('preserves the original public frustum and projection matrix', () => {
  const { state, frustum, viewport } = fixture();
  const original = Matrix4.clone(frustum.projectionMatrix);
  state.prepare({ frustum, viewMatrix: Matrix4.IDENTITY, viewport });
  assert.ok(Matrix4.equals(original, frustum.projectionMatrix));
  assert.equal(frustum.near, 1);
  assert.equal(frustum.far, 1e9);
});

/** Original asymmetric XY and inverse references. */
test('preserves off-center XY and inverse round trips', () => {
  const { state, viewport } = fixture();
  const frustum = new PerspectiveOffCenterFrustum({
    left: -2,
    right: 3,
    bottom: -1,
    top: 4,
    near: 1,
    far: 1e9,
  });
  const original = frustum.projectionMatrix;
  const snapshot = state.prepare({ frustum, viewMatrix: Matrix4.IDENTITY, viewport });
  for (const index of [0, 4, 8, 12, 1, 5, 9, 13]) {
    assert.equal(snapshot.projection[index], original[index]);
  }
  const point = new Cartesian4(13, -7, -100, 1);
  const clip = Matrix4.multiplyByVector(snapshot.projection, point, new Cartesian4());
  const back = Matrix4.multiplyByVector(snapshot.inverseProjection, clip, new Cartesian4());
  close(back.x / back.w, point.x, 10);
  close(back.y / back.w, point.y, 10);
  close(back.z / back.w, point.z, 10);
});

/** Infinite perspective GPU depth ignores only public far; culling will still use that public value. */
test('retains perspective GPU identity when only public far changes', () => {
  const { state, frustum, viewport } = fixture();
  const first = state.prepare({ frustum, viewMatrix: Matrix4.IDENTITY, viewport });
  frustum.far = 2e9;
  assert.equal(state.prepare({ frustum, viewMatrix: Matrix4.IDENTITY, viewport }), first);
});

/** Original structural projection revision versus view/viewport revision distinction. */
test('changes only view revision for camera movement and viewport', () => {
  const { state, frustum, viewport } = fixture();
  const first = state.prepare({ frustum, viewMatrix: Matrix4.IDENTITY, viewport });
  const moved = Matrix4.fromTranslation(new Cartesian3(30, 0, 0));
  const second = state.prepare({ frustum, viewMatrix: moved, viewport });
  assert.equal(second.projection, first.projection);
  assert.equal(second.inverseProjection, first.inverseProjection);
  assert.equal(second.projectionRevision, first.projectionRevision);
  assert.equal(second.viewRevision, first.viewRevision + 1);
  viewport.width = 1600;
  assert.equal(state.prepare({ frustum, viewMatrix: moved, viewport }).viewRevision, second.viewRevision + 1);
});

/** Retained asynchronous consumers require immutable old matrices, not a mutable frame alias. */
test('preserves old immutable snapshots across changed projection values', () => {
  const { state, frustum, viewport } = fixture();
  const first = state.prepare({ frustum, viewMatrix: Matrix4.IDENTITY, viewport });
  frustum.near = 2;
  const second = state.prepare({ frustum, viewMatrix: Matrix4.IDENTITY, viewport });
  assert.equal(first.projection[14], 1);
  assert.equal(second.projection[14], 2);
  assert.equal(second.projectionRevision, first.projectionRevision + 1);
  assert.equal(Object.isFrozen(first.projection), true);
  assert.equal(Object.isFrozen(first.viewport), true);
});

/** Original finite orthographic references, including off-center projection. */
test('supports both native finite orthographic frustums', () => {
  const { state, viewport } = fixture();
  for (const frustum of [
    new OrthographicFrustum({ width: 10, aspectRatio: 2, near: 1, far: 1001 }),
    new OrthographicOffCenterFrustum({ left: -2, right: 3, bottom: -1, top: 4, near: 1, far: 1001 }),
  ]) {
    const snapshot = state.prepare({ frustum, viewMatrix: Matrix4.IDENTITY, viewport });
    assert.equal(snapshot.convention, 'reverse-z-finite-orthographic');
    for (const distance of [1, 100, 501, 1001]) {
      close(depth(snapshot, distance), (1001 - distance) / 1000, 14);
    }
  }
});

/** Original planetary inverse gate remains 1e-6 and is not relaxed for a generic matrix inverse. */
test('inverts planetary orthographic ranges below the generic determinant threshold', () => {
  const { state, viewport } = fixture();
  const frustum = new OrthographicFrustum({ width: 3e7, aspectRatio: 2, near: 1, far: 5e8 });
  const snapshot = state.prepare({ frustum, viewMatrix: Matrix4.IDENTITY, viewport });
  const point = new Cartesian4(1e6, -2e6, -4e7, 1);
  const clip = Matrix4.multiplyByVector(snapshot.projection, point, new Cartesian4());
  const back = Matrix4.multiplyByVector(snapshot.inverseProjection, clip, new Cartesian4());
  assert.ok(Math.abs(back.x - point.x) < 1e-6);
  assert.ok(Math.abs(back.y - point.y) < 1e-6);
  assert.ok(Math.abs(back.z - point.z) < 1e-6);
});

/** Original float32 depth-distance error budgets at 100m, 1km, 100km and 2000km. */
test('meets the frozen float32 depth-distance precision gates', () => {
  const { state, frustum, viewport } = fixture();
  const snapshot = state.prepare({ frustum, viewMatrix: Matrix4.IDENTITY, viewport });
  for (const [distance, tolerance] of [
    [100, 0.001],
    [1000, 0.005],
    [100000, 0.05],
    [2000000, 1],
  ] as const) {
    const raw = Math.fround(depth(snapshot, distance));
    const reconstructed = Math.fround(Math.fround(snapshot.renderNear) / raw);
    assert.ok(Math.abs(reconstructed - distance) <= tolerance);
  }
});

/** Original failure cases execute only at preparation ingress and preserve the previous publication. */
test('does not publish invalid near, far, viewport or matrix updates', () => {
  const { state, frustum, viewport } = fixture();
  const first = state.prepare({ frustum, viewMatrix: Matrix4.IDENTITY, viewport });
  for (const near of [0, -1, NaN, Infinity]) {
    frustum.near = near;
    assert.throws(() => state.prepare({ frustum, viewMatrix: Matrix4.IDENTITY, viewport }));
    assert.equal(state.getSnapshot(), first);
  }
  frustum.near = 1;
  frustum.far = 1;
  assert.throws(() => state.prepare({ frustum, viewMatrix: Matrix4.IDENTITY, viewport }));
  frustum.far = 1e9;
  viewport.width = 0;
  assert.throws(() => state.prepare({ frustum, viewMatrix: Matrix4.IDENTITY, viewport }));
  viewport.width = 800;
  const invalid = Matrix4.clone(Matrix4.IDENTITY);
  Matrix4.setColumn(invalid, 0, new Cartesian4(NaN, 0, 0, 0), invalid);
  assert.throws(() => state.prepare({ frustum, viewMatrix: invalid, viewport }));
  assert.equal(state.getSnapshot(), first);
});

/** Original unsupported native-frustum identity gate, instead of guessing its math from arbitrary fields. */
test('rejects unclassified frustums at preparation ingress', () => {
  const { state, viewport } = fixture();
  const frustum = { near: 1, far: 100, projectionMatrix: Matrix4.IDENTITY } as unknown as SceneFrustum;
  assert.throws(() => state.prepare({ frustum, viewMatrix: Matrix4.IDENTITY, viewport }));
  assert.equal(state.getSnapshot(), undefined);
});
