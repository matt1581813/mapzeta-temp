import assert from 'node:assert/strict';
import { it } from 'node:test';
import { BoundingSphere, Cartesian3, Ellipsoid, OrthographicFrustum, PerspectiveFrustum } from '@cesium/core';
import { Camera } from '../../../src/render/scene/Camera.js';
import { GlobeView } from '../../../src/render/features/globe/GlobeView.js';
import { TileBoundingRegion } from '../../../src/render/features/globe/TileBoundingRegion.js';
import { GeographicTilingScheme } from '../../../src/shared/tiling/GeographicTilingScheme.js';

/** Construct a real camera looking along -X, without a camera-state substitute or screenshot-derived projection. */
function fixture(width = 512, height = 384) {
  const camera = new Camera(width, height, {
    view: {
      destination: { x: 3 * 6378137, y: 0, z: 0 },
      orientation: { direction: { x: -1, y: 0, z: 0 }, up: { x: 0, y: 0, z: 1 } },
    },
  });
  const view = new GlobeView(Ellipsoid.WGS84);
  return { camera, view };
}
it('uses the original perspective SSE scale with physical size and explicit pixel ratio', () => {
  const f = fixture();
  f.view.prepare(f.camera, 512, 384, 1);
  const native = new PerspectiveFrustum({ fov: Math.PI / 3, aspectRatio: 512 / 384, near: 1, far: 5e8 });
  assert.equal(f.view.screenSpaceError(1000, 5000), (1000 * 384) / (5000 * native.sseDenominator));
  f.camera.resize(1024, 768);
  f.view.prepare(f.camera, 1024, 768, 2);
  assert.equal(f.view.screenSpaceError(1000, 5000), (1000 * 384) / (5000 * native.sseDenominator));
});
it('uses original orthographic pixel size independently of distance', () => {
  const f = fixture();
  f.camera.setProjection({ kind: 'orthographic', width: 500000, near: 1, far: 1e9 });
  f.view.prepare(f.camera, 512, 384, 1);
  assert.equal(f.view.screenSpaceError(1000, 1), (1000 * 512) / 500000);
  assert.equal(f.view.screenSpaceError(1000, 1e8), (1000 * 512) / 500000);
});
it('prepares native culling and geodetic containers once for an unchanged view', () => {
  const f = fixture();
  f.view.prepare(f.camera, 512, 384, 1);
  const volume = f.view.cullingVolume;
  const position = f.view.cameraPositionCartographic;
  for (let i = 0; i < 20; i++) {
    f.view.prepare(f.camera, 512, 384, 1);
  }
  assert.equal(f.view.cullingVolume, volume);
  assert.equal(f.view.cameraPositionCartographic, position);
  const bounds = new TileBoundingRegion({
    rectangle: new GeographicTilingScheme().tileXYToRectangle(8, 4, 3),
  });
  assert.ok(f.view.distance(bounds) > 0);
  assert.equal(volume.computeVisibility(new BoundingSphere(new Cartesian3(4 * 6378137, 0, 0), 1000)), -1);
});
it('uses a native horizon point for perspective and skips horizon rejection for orthographic', () => {
  const f = fixture();
  f.view.prepare(f.camera, 512, 384, 1);
  assert.equal(f.view.horizonVisible(new Cartesian3(-1.1, 0, 0)), false);
  assert.equal(f.view.horizonVisible(new Cartesian3(1.1, 0, 0)), true);
  f.camera.setProjection({ kind: 'orthographic', width: 2e7, near: 1, far: 1e9 });
  f.view.prepare(f.camera, 512, 384, 1);
  assert.equal(f.view.horizonVisible(new Cartesian3(-1.1, 0, 0)), true);
});
it('prepares the current camera frustum after a projection replacement', () => {
  const f = fixture();
  f.view.prepare(f.camera, 512, 384, 1);
  const old = f.view.cullingVolume;
  f.camera.setProjection({ kind: 'orthographic', width: 2e7, near: 1, far: 1e9 });
  f.view.prepare(f.camera, 512, 384, 1);
  const native = new OrthographicFrustum({
    width: 2e7,
    aspectRatio: 512 / 384,
    near: 1,
    far: 1e9,
  }).computeCullingVolume(f.camera.positionWC, f.camera.directionWC, f.camera.upWC);
  assert.notEqual(f.view.cullingVolume, old);
  assert.deepEqual(f.view.cullingVolume.planes, native.planes);
});
it('does not reuse a previous geodetic position when the camera is at the ellipsoid center', () => {
  const f = fixture();
  f.view.prepare(f.camera, 512, 384, 1);
  f.camera.setView({
    destination: { x: 0, y: 0, z: 0 },
    orientation: { direction: { x: 1, y: 0, z: 0 }, up: { x: 0, y: 0, z: 1 } },
  });
  f.view.prepare(f.camera, 512, 384, 1);
  assert.equal(f.view.cameraPositionCartographic, undefined);
  assert.equal(f.view.horizonVisible(new Cartesian3(-1.1, 0, 0)), true);
});
