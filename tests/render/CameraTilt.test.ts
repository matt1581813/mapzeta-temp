import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { Cartesian3, Ellipsoid, IntersectionTests, Ray } from '@cesium/core';
import { Camera } from '../../src/render/scene/Camera.js';
import { CameraController } from '../../src/render/scene/CameraController.js';
import { SceneGroundState } from '../../src/render/scene/SceneGroundState.js';
import type { CameraProjection } from '../../src/shared/protocol/CameraProtocol.js';
interface Pose {
  position: [number, number, number];
  direction: [number, number, number];
  up: [number, number, number];
  right: [number, number, number];
  projection: CameraProjection;
  counts: { ground: number; depth: number };
}
type Action = 'rotate' | 'zoom' | 'look' | 'tilt' | 'ctrlTilt' | 'ctrlRightTilt';
interface Event {
  kind: 'start' | 'move' | 'end' | 'wheel';
  action?: Action;
  position?: [number, number];
  from?: [number, number];
  to?: [number, number];
  delta?: number;
  time?: number;
}
interface Sample {
  input: {
    name: string;
    surface: 'none' | 'miss' | 'ellipsoid';
    width?: number;
    height?: number;
    radii?: [number, number, number];
    depthDistance?: number;
    enableCollisionDetection?: boolean;
    maximumMovementRatio?: number;
    maximumZoomDistance?: number;
    minimumZoomDistance?: number;
    maximumTiltAngle?: number;
  };
  initial: Pose;
  steps: { frame: { time: number; events: Event[] }; state: Pose }[];
}
const original = JSON.parse(readFileSync('tests/fixtures/cameraTilt/nativeTilt.json', 'utf8')) as {
  samples: Sample[];
};
/** Compare original native world coordinates without evaluating the control algorithm in the expected path. */
function vector(actual: Readonly<Cartesian3>, expected: [number, number, number], epsilon: number): void {
  assert.ok(Cartesian3.distance(actual, new Cartesian3(...expected)) < epsilon, `${actual} != ${expected}`);
}
for (const sample of original.samples) {
  it(`original full tilt control turn: ${sample.input.name}`, () => {
    const source = sample.input;
    const initial = sample.initial;
    const ellipsoid = source.radii === undefined ? Ellipsoid.WGS84 : new Ellipsoid(...source.radii);
    const camera = new Camera(
      source.width ?? 800,
      source.height ?? 600,
      {
        view: {
          destination: new Cartesian3(...initial.position),
          orientation: {
            direction: new Cartesian3(...initial.direction),
            up: new Cartesian3(...initial.up),
          },
        },
        projection: initial.projection,
      },
      ellipsoid
    );
    const counts = { ground: 0, depth: 0 };
    const surface =
      source.surface === 'none'
        ? undefined
        : {
            pick(ray: Ray, result: Cartesian3) {
              counts.ground++;
              if (source.surface === 'miss') {
                return undefined;
              }
              const interval = IntersectionTests.rayEllipsoid(ray, ellipsoid);
              return interval === undefined
                ? undefined
                : Ray.getPoint(ray, interval.start > 0 ? interval.start : interval.stop, result);
            },
          };
    const depthPoint = Cartesian3.add(
      camera.positionWC,
      Cartesian3.multiplyByScalar(camera.directionWC, source.depthDistance ?? 0, new Cartesian3()),
      new Cartesian3()
    );
    const depthPicker =
      source.depthDistance === undefined
        ? undefined
        : {
            pick(_point: { x: number; y: number }, result: Cartesian3) {
              counts.depth++;
              return Cartesian3.clone(depthPoint, result);
            },
          };
    const ground = new SceneGroundState(camera);
    if (surface !== undefined) {
      ground.setSurface({
        ellipsoid,
        show: true,
        heightRevision: 0,
        getCameraCollisionHeight() {
          return 0;
        },
      });
    }
    camera.setSurfacePicker(surface);
    const controller = new CameraController(camera, {
      ellipsoid,
      ground,
      surface,
      depthPicker,
      configuration: {
        enableTilt: true,
        ...(source.maximumTiltAngle === undefined ? {} : { maximumTiltAngle: source.maximumTiltAngle }),
        ...(source.enableCollisionDetection === undefined
          ? {}
          : { enableCollisionDetection: source.enableCollisionDetection }),
        ...(source.maximumMovementRatio === undefined
          ? {}
          : { maximumMovementRatio: source.maximumMovementRatio }),
        ...(source.maximumZoomDistance === undefined
          ? {}
          : { maximumZoomDistance: source.maximumZoomDistance }),
        ...(source.minimumZoomDistance === undefined
          ? {}
          : { minimumZoomDistance: source.minimumZoomDistance }),
      },
    });
    for (const step of sample.steps) {
      for (const event of step.frame.events) {
        const timestamp = event.time ?? step.frame.time;
        const button =
          event.action === 'tilt' ? 1 : event.action === 'zoom' || event.action === 'ctrlRightTilt' ? 2 : 0;
        const modifiers =
          event.action === 'ctrlTilt' || event.action === 'ctrlRightTilt'
            ? 2
            : event.action === 'look'
              ? 1
              : 0;
        if (event.kind === 'wheel') {
          controller.receiveInput({
            kind: 'wheel',
            position: { x: event.position![0], y: event.position![1] },
            delta: event.delta!,
            timestamp,
          });
        } else if (event.kind === 'start') {
          controller.receiveInput({
            kind: 'pointerDown',
            button,
            modifiers,
            position: { x: event.position![0], y: event.position![1] },
            timestamp,
          });
        } else if (event.kind === 'move') {
          controller.receiveInput({
            kind: 'pointerMove',
            modifiers,
            startPosition: { x: event.from![0], y: event.from![1] },
            endPosition: { x: event.to![0], y: event.to![1] },
            timestamp,
          });
        } else {
          controller.receiveInput({ kind: 'pointerUp', button, timestamp });
        }
      }
      controller.update(step.frame.time);
      vector(camera.positionWC, step.state.position, 1e-5);
      vector(camera.directionWC, step.state.direction, 1e-9);
      vector(camera.upWC, step.state.up, 1e-9);
      vector(camera.rightWC, step.state.right, 1e-9);
      const state = camera.snapshot();
      assert.equal(state.projection.kind, step.state.projection.kind);
      if (state.projection.kind === 'orthographic' && step.state.projection.kind === 'orthographic') {
        assert.ok(Math.abs(state.projection.width - step.state.projection.width) < 1e-5);
      }
      assert.equal(counts.ground, step.state.counts.ground - initial.counts.ground);
      assert.equal(counts.depth, step.state.counts.depth - initial.counts.depth);
    }
    controller.destroy();
  });
}

it('disabling tilt revokes a held gesture and cannot resume old inertia after reenable', () => {
  const camera = new Camera(800, 600, {
    view: {
      destination: new Cartesian3(Ellipsoid.WGS84.maximumRadius + 2000000, 0, 0),
      orientation: { direction: new Cartesian3(-1, 0, 0), up: new Cartesian3(0, 0, 1) },
    },
  });
  const controller = new CameraController(camera, { ellipsoid: Ellipsoid.WGS84 });
  controller.receiveInput({
    kind: 'pointerDown',
    button: 1,
    modifiers: 0,
    position: { x: 400, y: 300 },
    timestamp: 1000,
  });
  controller.receiveInput({
    kind: 'pointerMove',
    modifiers: 0,
    startPosition: { x: 400, y: 300 },
    endPosition: { x: 410, y: 285 },
    timestamp: 1000,
  });
  controller.update(1000);
  controller.receiveInput({
    kind: 'pointerMove',
    modifiers: 0,
    startPosition: { x: 410, y: 285 },
    endPosition: { x: 420, y: 270 },
    timestamp: 1017,
  });
  controller.update(1017);
  controller.configure({ enableTilt: false });
  const disabled = camera.snapshot();
  controller.receiveInput({
    kind: 'pointerMove',
    modifiers: 0,
    startPosition: { x: 420, y: 270 },
    endPosition: { x: 430, y: 250 },
    timestamp: 1034,
  });
  controller.receiveInput({ kind: 'pointerUp', button: 1, timestamp: 1035 });
  controller.update(1051);
  assert.deepEqual(camera.snapshot(), disabled);
  controller.configure({ enableTilt: true });
  controller.update(1100);
  assert.deepEqual(camera.snapshot(), disabled);
  controller.destroy();
});
