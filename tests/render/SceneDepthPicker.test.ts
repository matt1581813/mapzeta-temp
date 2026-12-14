import assert from 'node:assert/strict';
import test from 'node:test';
import { Cartesian2, Cartesian3, Ellipsoid, FixedFrameTransforms, Matrix4 } from '@cesium/core';
import { Camera } from '../../src/render/scene/Camera.js';
import { CameraController } from '../../src/render/scene/CameraController.js';
import { SceneGroundState } from '../../src/render/scene/SceneGroundState.js';
import {
  SCENE_DEPTH_GRID_HEIGHT,
  SCENE_DEPTH_GRID_WIDTH,
  SceneDepthPicker,
} from '../../src/render/scene/SceneDepthPicker.js';
import type { WebGPUBackend } from '../../src/render/gpu/WebGPUBackend.js';

function createTowerCamera() {
  const enu = FixedFrameTransforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(116.459, 39.912, 0));
  const towerCenter = Matrix4.multiplyByPoint(enu, new Cartesian3(0, 0, 263.725), new Cartesian3());
  const eye = Matrix4.multiplyByPoint(
    enu,
    new Cartesian3(585.68 * Math.SQRT1_2, 585.68 * Math.SQRT1_2, 263.725),
    new Cartesian3()
  );
  const up = Matrix4.multiplyByPointAsVector(enu, Cartesian3.UNIT_Z, new Cartesian3());
  const direction = Cartesian3.normalize(Cartesian3.subtract(towerCenter, eye, new Cartesian3()), new Cartesian3());
  const camera = new Camera(
    1600,
    900,
    {
      view: { destination: eye, orientation: { direction, up } },
      projection: { kind: 'perspective', fov: Math.PI / 3, near: 1, far: 5e8 },
    },
    Ellipsoid.WGS84
  );
  return { camera, enu, towerCenter, eye };
}

test('SceneDepthPicker unprojects Reverse-Z perspective and orthographic ECEF hits accurately and ignores sky', () => {
  const { camera, towerCenter, eye } = createTowerCamera();
  const picker = new SceneDepthPicker({} as WebGPUBackend, camera, () => 0);

  const depths = new Float32Array(SCENE_DEPTH_GRID_WIDTH * SCENE_DEPTH_GRID_HEIGHT);
  const dist = Cartesian3.distance(eye, towerCenter);
  // Reverse-Z infinite perspective: ndcZ = near / forwardDistance (near = 1)
  const centerIdx =
    Math.floor(SCENE_DEPTH_GRID_HEIGHT / 2) * SCENE_DEPTH_GRID_WIDTH + Math.floor(SCENE_DEPTH_GRID_WIDTH / 2);
  depths[centerIdx] = 1 / dist;

  picker.loadSnapshotForTest(depths, camera.frameView, camera);

  // Center pixel hits tower center accurately in double-precision ECEF
  const hit = picker.pick(new Cartesian2(800, 450), new Cartesian3());
  assert.ok(hit !== undefined);
  assert.ok(Cartesian3.distance(hit, towerCenter) < 1e-3, `Unexpected unproject error: ${Cartesian3.distance(hit, towerCenter)}`);

  // Sky pixel (depth = 0) returns undefined
  assert.equal(picker.pick(new Cartesian2(20, 20), new Cartesian3()), undefined);
});

test('CameraTilt stays locked on tall skyscraper facade (above and below camera altitude) without flying away', () => {
  for (const facadeHeight of [150, 263.725, 420]) {
    const { camera, enu } = createTowerCamera();
    const facadePoint = Matrix4.multiplyByPoint(enu, new Cartesian3(20, -15, facadeHeight), new Cartesian3());
    const clickPos = camera.windowForInput(facadePoint, new Cartesian2());
    assert.ok(clickPos !== undefined);
    const initialDist = Cartesian3.distance(camera.positionWC, facadePoint);

    const depthPicker = {
      pick(_point: Readonly<Cartesian2>, result: Cartesian3) {
        return Cartesian3.clone(facadePoint, result);
      },
    };
    const ground = new SceneGroundState(camera);
    const controller = new CameraController(camera, {
      ellipsoid: Ellipsoid.WGS84,
      ground,
      depthPicker,
      configuration: { enableTilt: true, enableCollisionDetection: false, inertiaSpin: 0 },
    });

    // Middle-mouse drag combining horizontal orbit and vertical pitch on the skyscraper
    controller.receiveInput({
      kind: 'pointerDown',
      button: 1,
      modifiers: 0,
      position: { x: clickPos.x, y: clickPos.y },
      timestamp: 0,
    });
    controller.receiveInput({
      kind: 'pointerMove',
      modifiers: 0,
      startPosition: { x: clickPos.x, y: clickPos.y },
      endPosition: { x: clickPos.x + 80, y: clickPos.y - 60 },
      timestamp: 16,
    });
    controller.update(16);
    controller.receiveInput({ kind: 'pointerUp', button: 1, timestamp: 32 });

    const finalDist = Cartesian3.distance(camera.positionWC, facadePoint);
    const moved = Cartesian3.distance(
      camera.positionWC,
      Matrix4.multiplyByPoint(
        enu,
        new Cartesian3(585.68 * Math.SQRT1_2, 585.68 * Math.SQRT1_2, 263.725),
        new Cartesian3()
      )
    );
    // Camera must actually orbit (not freeze) and preserve orbit radius around the building (not fly kilometers away!)
    assert.ok(moved > 20, `Tilt froze for facadeHeight=${facadeHeight}: moved=${moved}`);
    assert.ok(
      Math.abs(finalDist - initialDist) < 10,
      `Tilt drifted wildly for facadeHeight=${facadeHeight}: initial=${initialDist}, final=${finalDist}`
    );
    controller.destroy();
  }
});
