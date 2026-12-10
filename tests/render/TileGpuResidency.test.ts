import assert from 'node:assert/strict';
import test from 'node:test';
import { BoundingSphere, Cartesian3 } from '@cesium/core';
import {
  TileGpuResidency,
  type ResidentTile,
} from '../../src/render/features/virtualGeometry/mztt/TileGpuResidency.js';
import { Camera } from '../../src/render/scene/Camera.js';

test('a late tile enters the next frame at the final interactive pose', async () => {
  const camera = new Camera(800, 600);
  const view = (distance: number) => ({
    destination: new Cartesian3(0, -distance, 0),
    orientation: { direction: Cartesian3.UNIT_Y, up: Cartesian3.UNIT_Z },
  });
  const tile: ResidentTile = { placements: [[]], destroy() {} };
  let resolve!: (tile: ResidentTile) => void;
  const promise = new Promise<ResidentTile>((ready) => {
    resolve = ready;
  });
  const residency = new TileGpuResidency(
    [new BoundingSphere(Cartesian3.ZERO, 10)],
    () => promise,
    (error) => {
      throw error;
    }
  );
  camera.setView(view(100));
  residency.prepareFrame(camera, camera.frameView);
  camera.setView({ ...view(90), interactive: true });
  residency.prepareFrame(camera, camera.frameView);
  assert.equal(residency.frameResident, undefined);
  resolve(tile);
  await promise;
  assert.equal(residency.resident, tile);
  residency.prepareFrame(camera, camera.frameView);
  assert.equal(residency.frameResident, tile);
  residency.prepareFrame(camera, camera.frameView);
  assert.equal(residency.frameResident, tile);
  residency.hide();
  assert.equal(residency.frameResident, undefined);
  await residency.destroy();
});
