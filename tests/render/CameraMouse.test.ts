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
type Action = 'rotate' | 'zoom' | 'look';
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
  };
  initial: Pose;
  steps: { frame: { time: number; events: Event[] }; state: Pose }[];
}
const original = JSON.parse(readFileSync('tests/fixtures/cameraMouse/nativeMouse.json', 'utf8')) as {
  samples: Sample[];
};
/** Compare original native world coordinates without evaluating the control algorithm in the expected path. */
function vector(actual: Readonly<Cartesian3>, expected: [number, number, number], epsilon: number): void {
  assert.ok(Cartesian3.distance(actual, new Cartesian3(...expected)) < epsilon, `${actual} != ${expected}`);
}
for (const sample of original.samples) {
  it(`original full mouse control turn: ${sample.input.name}`, () => {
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
            button: event.action === 'zoom' ? 2 : 0,
            modifiers: event.action === 'look' ? 1 : 0,
            position: { x: event.position![0], y: event.position![1] },
            timestamp,
          });
        } else if (event.kind === 'move') {
          controller.receiveInput({
            kind: 'pointerMove',
            modifiers: event.action === 'look' ? 1 : 0,
            startPosition: { x: event.from![0], y: event.from![1] },
            endPosition: { x: event.to![0], y: event.to![1] },
            timestamp,
          });
        } else {
          controller.receiveInput({ kind: 'pointerUp', button: event.action === 'zoom' ? 2 : 0, timestamp });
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

/** Actual controller with a native camera; only its outgoing interest notifications are observed. */
function cursorFixture() {
  const notifications: boolean[] = [];
  const camera = new Camera(800, 600, {
    view: {
      destination: new Cartesian3(Ellipsoid.WGS84.maximumRadius + 2000000, 0, 0),
      orientation: { direction: new Cartesian3(-1, 0, 0), up: new Cartesian3(0, 0, 1) },
    },
  });
  const controller = new CameraController(camera, {
    ellipsoid: Ellipsoid.WGS84,
    configuration: { enableCollisionDetection: false },
    onCursorInterest(enabled) {
      notifications.push(enabled);
    },
  });
  return { controller, notifications };
}
it('wheel cursor-interest sends only start/end transitions and ends with native inertia', () => {
  const f = cursorFixture();
  f.controller.receiveInput({ kind: 'wheel', position: { x: 400, y: 300 }, delta: 120, timestamp: 1000 });
  assert.deepEqual(f.notifications, [true]);
  for (const time of [1000, 1017, 1034, 1100]) {
    f.controller.update(time);
  }
  assert.deepEqual(f.notifications, [true]);
  f.controller.receiveInput({ kind: 'wheel', position: { x: 450, y: 310 }, delta: 60, timestamp: 1101 });
  f.controller.update(1101);
  assert.deepEqual(f.notifications, [true]);
  f.controller.update(2000);
  f.controller.update(2100);
  assert.deepEqual(f.notifications, [true, false]);
  f.controller.destroy();
  assert.deepEqual(f.notifications, [true, false]);
});
it('inertia and input configuration revoke cursor-interest at the actual configuration boundary', () => {
  const f = cursorFixture();
  f.controller.configure({ inertiaZoom: 1 });
  f.controller.receiveInput({ kind: 'wheel', position: { x: 400, y: 300 }, delta: 120, timestamp: 1000 });
  f.controller.update(1000);
  assert.deepEqual(f.notifications, []);
  f.controller.configure({ inertiaZoom: 0.8 });
  assert.deepEqual(f.notifications, [true]);
  f.controller.configure({ inertiaZoom: 1 });
  assert.deepEqual(f.notifications, [true, false]);
  f.controller.configure({ inertiaZoom: 0.8 });
  f.controller.configure({ enableZoom: false });
  assert.deepEqual(f.notifications, [true, false, true, false]);
  f.controller.receiveInput({ kind: 'wheel', position: { x: 400, y: 300 }, delta: 120, timestamp: 1100 });
  assert.deepEqual(f.notifications, [true, false, true, false]);
  f.controller.configure({ enableZoom: true });
  f.controller.receiveInput({ kind: 'wheel', position: { x: 400, y: 300 }, delta: 120, timestamp: 1200 });
  f.controller.configure({ enableInputs: false });
  assert.deepEqual(f.notifications, [true, false, true, false, true, false]);
  f.controller.destroy();
});
it('explicit reset and destroy each close an active cursor subscription once', () => {
  const f = cursorFixture();
  f.controller.receiveInput({ kind: 'wheel', position: { x: 400, y: 300 }, delta: 120, timestamp: 1000 });
  f.controller.receiveInput({ kind: 'reset' });
  f.controller.reset();
  assert.deepEqual(f.notifications, [true, false]);
  f.controller.receiveInput({ kind: 'wheel', position: { x: 400, y: 300 }, delta: 120, timestamp: 1100 });
  f.controller.destroy();
  assert.deepEqual(f.notifications, [true, false, true, false]);
});

it('MapLibre desktop controls pan the center, orbit in degrees and cancel held inputs when switching', () => {
  const radius = Ellipsoid.WGS84.maximumRadius;
  const camera = new Camera(800, 600, {
    view: {
      destination: new Cartesian3(radius + 400000, 0, 0),
      orientation: { direction: new Cartesian3(-1, 0, 0), up: new Cartesian3(0, 0, 1) },
    },
  });
  const controller = new CameraController(camera, {
    ellipsoid: Ellipsoid.WGS84,
    configuration: { navigationMode: 'maplibre' },
  });
  let t = 1000;
  const start = { x: 400, y: 300 };
  function drag(button: 0 | 1 | 2, modifiers: number, dx: number, dy: number) {
    t += 20;
    controller.receiveInput({ kind: 'pointerDown', button, modifiers, position: start, timestamp: t });
    controller.receiveInput({
      kind: 'pointerMove',
      modifiers,
      startPosition: start,
      endPosition: { x: start.x + dx, y: start.y + dy },
      timestamp: t + 1,
    });
    controller.update(t + 2);
  }
  drag(2, 0, 25, 0);
  assert.ok(
    Math.abs(camera.upWC.y - Math.sin(Math.PI / 9)) < 1e-10,
    '25 pixels at 0.8 degrees per pixel gives an eastward bearing of 20 degrees'
  );
  assert.ok(Math.abs(camera.positionWC.x - radius - 400000) < 1e-7);
  const turned = camera.snapshot();
  controller.configure({ navigationMode: 'cesium' });
  controller.receiveInput({
    kind: 'pointerMove',
    modifiers: 0,
    startPosition: start,
    endPosition: { x: 450, y: 450 },
    timestamp: t + 3,
  });
  controller.update(t + 4);
  assert.deepEqual(camera.snapshot(), turned);
  controller.configure({ navigationMode: 'maplibre' });
  drag(0, 2, 0, -30);
  assert.ok(
    Math.abs(Cartesian3.angleBetween(camera.directionWC, new Cartesian3(-1, 0, 0)) - Math.PI / 12) < 1e-9,
    'Ctrl-left up 30 px pitches 15 degrees about the same map center'
  );
  assert.ok(Math.abs(Cartesian3.distance(camera.positionWC, new Cartesian3(radius, 0, 0)) - 400000) < 1e-6);
  controller.reset();
  drag(2, 0, 0, -120);
  assert.ok(
    Math.abs(Cartesian3.angleBetween(camera.directionWC, new Cartesian3(-1, 0, 0)) - (75 * Math.PI) / 180) <
      1e-9,
    'default pitch continues through the former 60 degree stop'
  );
  controller.reset();
  drag(2, 0, 0, 180);
  assert.ok(
    Cartesian3.dot(camera.directionWC, new Cartesian3(0, Math.sin(Math.PI / 9), Math.cos(Math.PI / 9))) <
      -0.25,
    'can pitch through straight down in the opposite direction'
  );
  controller.reset();
  const prior = camera.snapshot();
  drag(1, 0, 50, 30);
  assert.deepEqual(camera.snapshot(), prior);
  controller.reset();
  drag(0, 0, 75, 0);
  assert.ok(Cartesian3.distance(camera.positionWC, new Cartesian3(...prior.position)) > 1000);
  controller.receiveInput({ kind: 'pointerUp', button: 0, timestamp: t + 5 });
  controller.receiveInput({ kind: 'wheel', position: start, delta: 120, timestamp: t + 6 });
  const beforeSwitch = camera.snapshot();
  controller.configure({ navigationMode: 'cesium' });
  controller.update(t + 8);
  controller.update(t + 50);
  assert.deepEqual(camera.snapshot(), beforeSwitch, 'dropped pending wheel motion and pan inertia');
  controller.destroy();
});
