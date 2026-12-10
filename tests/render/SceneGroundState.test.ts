import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Ellipsoid } from '@cesium/core';
import { Camera } from '../../src/render/scene/Camera.js';
import { SceneGroundState } from '../../src/render/scene/SceneGroundState.js';

/** External height source with explicit publication identity; geometry correctness has independent native mesh tests. */
function fixture() {
  const camera = new Camera(800, 600, { view: { destination: { x: 6378137 + 100, y: 0, z: 0 } } });
  const surface = {
    ellipsoid: Ellipsoid.WGS84,
    show: true,
    heightRevision: 0,
    calls: 0,
    value: 150 as number | undefined,
    getCameraCollisionHeight() {
      this.calls++;
      return this.value;
    },
  };
  const ground = new SceneGroundState(camera);
  ground.setSurface(surface);
  return { camera, surface, ground };
}
it('ground state prepares one retained value for an unchanged position and mesh revision', () => {
  const { camera, surface, ground } = fixture();
  ground.update();
  assert.equal(ground.height, 150);
  assert.ok(Math.abs(ground.cameraHeight! - 100) < 1e-6);
  assert.equal(ground.underground, true);
  const point = ground.cartographic;
  const revision = ground.revision;
  for (let i = 0; i < 20; i++) {
    ground.update();
  }
  assert.equal(surface.calls, 1);
  assert.equal(ground.cartographic, point);
  assert.equal(ground.revision, revision);
  camera.setProjection({ kind: 'perspective', fov: 0.8, near: 1, far: 1e9 });
  ground.update();
  assert.equal(surface.calls, 1);
});
it('an orientation-only camera update does not invalidate ground geometry', () => {
  const { camera, surface, ground } = fixture();
  ground.update();
  const revision = camera.positionRevision;
  camera.setView({ orientation: { heading: 0.1, pitch: -1, roll: 0 } });
  ground.update();
  assert.equal(camera.positionRevision, revision);
  assert.equal(surface.calls, 1);
});
it('actual position changes and mesh publications each invalidate the sampled height', () => {
  const { camera, surface, ground } = fixture();
  ground.update();
  camera.moveUp(10);
  ground.update();
  assert.equal(surface.calls, 2);
  surface.value = 50;
  surface.heightRevision++;
  ground.update();
  assert.equal(surface.calls, 3);
  assert.equal(ground.height, 50);
  assert.equal(ground.underground, false);
  surface.value = undefined;
  surface.heightRevision++;
  ground.update();
  assert.equal(ground.height, undefined);
});
it('hidden and removed surfaces release height and original 3D underground state', () => {
  const { camera, surface, ground } = fixture();
  ground.update();
  surface.show = false;
  surface.heightRevision++;
  ground.update();
  assert.equal(ground.height, undefined);
  assert.equal(surface.calls, 1);
  surface.show = true;
  surface.heightRevision++;
  ground.update();
  assert.equal(ground.height, 150);
  ground.setSurface(undefined);
  ground.update();
  assert.equal(ground.height, undefined);
  camera.setView({ destination: { x: 6378137 - 10, y: 0, z: 0 } });
  ground.update();
  assert.equal(ground.underground, false);
});
it('a camera at the ellipsoid center cannot retain previous height or underground state', () => {
  const { camera, ground } = fixture();
  ground.update();
  camera.setView({
    destination: { x: 0, y: 0, z: 0 },
    orientation: { direction: { x: 1, y: 0, z: 0 }, up: { x: 0, y: 0, z: 1 } },
  });
  ground.update();
  assert.equal(ground.height, undefined);
  assert.equal(ground.cameraHeight, undefined);
  assert.equal(ground.cartographic, undefined);
  assert.equal(ground.underground, false);
});
