import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { Cartesian3, Ellipsoid, IntersectionTests, Ray } from '@cesium/core';
import { Camera } from '../../src/render/scene/Camera.js';
import { CameraController } from '../../src/render/scene/CameraController.js';
import { SceneGroundState } from '../../src/render/scene/SceneGroundState.js';
import type { CameraControllerPatch } from '../../src/shared/protocol/CameraInputProtocol.js';

interface Pose {
  position: [number, number, number];
  direction: [number, number, number];
  up: [number, number, number];
  right: [number, number, number];
  projection:
    | { kind: 'perspective'; fov: number; near: number; far: number }
    | { kind: 'orthographic'; width: number; near: number; far: number };
  anchor: [number, number, number] | null;
  counts: { ground: number; depth: number };
}
interface Case {
  input: {
    name: string;
    surface: 'none' | 'miss' | 'ellipsoid';
    altitude: number;
    delta: number;
    width?: number;
    height?: number;
    cursor?: [number, number];
    radii?: [number, number, number];
    depthDistance?: number;
    minimumPickingTerrainHeight?: number;
    minimumZoomDistance?: number;
    maximumZoomDistance?: number;
    zoomFactor?: number;
    maximumMovementRatio?: number;
    enableCollisionDetection?: boolean;
    inertiaZoom?: number;
  };
  initial: Pose;
  steps: { time: number; state: Pose }[];
}
const oracle = JSON.parse(readFileSync('tests/fixtures/cameraInput/nativeZoom.json', 'utf8')) as {
  samples: Case[];
};
/** Compare independent original world coordinates, not an implementation-derived expected formula. */
function vector(actual: Readonly<Cartesian3>, expected: [number, number, number], epsilon: number): void {
  assert.ok(Cartesian3.distance(actual, new Cartesian3(...expected)) < epsilon, `${actual} != ${expected}`);
}

for (const sample of oracle.samples) {
  it(`retains original screen-space 3D zoom: ${sample.input.name}`, () => {
    const source = sample.input;
    const initial = sample.initial;
    const counts = { ground: 0, depth: 0 };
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
    const surface =
      source.surface === 'none'
        ? undefined
        : {
            /** External geometry boundary uses the same controlled mathematical surface as the original oracle. */ pick(
              ray: Ray,
              result: Cartesian3
            ) {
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
            /** The depth producer is controlled; both original and product zoom algorithms are real. */ pick(
              _position: { x: number; y: number },
              result: Cartesian3
            ) {
              counts.depth++;
              return Cartesian3.clone(depthPoint, result);
            },
          };
    camera.setSurfacePicker(surface);
    const configuration: CameraControllerPatch = {
      ...(source.minimumPickingTerrainHeight === undefined
        ? {}
        : { minimumPickingTerrainHeight: source.minimumPickingTerrainHeight }),
      ...(source.minimumZoomDistance === undefined
        ? {}
        : { minimumZoomDistance: source.minimumZoomDistance }),
      ...(source.maximumZoomDistance === undefined
        ? {}
        : { maximumZoomDistance: source.maximumZoomDistance }),
      ...(source.zoomFactor === undefined ? {} : { zoomFactor: source.zoomFactor }),
      ...(source.maximumMovementRatio === undefined
        ? {}
        : { maximumMovementRatio: source.maximumMovementRatio }),
      ...(source.enableCollisionDetection === undefined
        ? {}
        : { enableCollisionDetection: source.enableCollisionDetection }),
      ...(source.inertiaZoom === undefined ? {} : { inertiaZoom: source.inertiaZoom }),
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
    const controller = new CameraController(camera, {
      ellipsoid,
      surface,
      depthPicker,
      ground,
      configuration,
    });
    controller.receiveInput({
      kind: 'wheel',
      position: {
        x: source.cursor?.[0] ?? (source.width ?? 800) / 2,
        y: source.cursor?.[1] ?? (source.height ?? 600) / 2,
      },
      delta: source.delta,
      timestamp: 1000,
    });
    for (const step of sample.steps) {
      controller.update(step.time);
      const actual = camera.snapshot();
      vector(camera.positionWC, step.state.position, 1e-5);
      vector(camera.directionWC, step.state.direction, 1e-9);
      vector(camera.upWC, step.state.up, 1e-9);
      vector(camera.rightWC, step.state.right, 1e-9);
      assert.equal(actual.projection.kind, step.state.projection.kind);
      if (actual.projection.kind === 'orthographic' && step.state.projection.kind === 'orthographic') {
        assert.ok(Math.abs(actual.projection.width - step.state.projection.width) < 1e-5);
      }
      assert.equal(counts.ground, step.state.counts.ground - initial.counts.ground);
      assert.equal(counts.depth, step.state.counts.depth - initial.counts.depth);
    }
    controller.destroy();
  });
}

it('disabled or reset input cannot resume a stale wheel movement', () => {
  const camera = new Camera(800, 600);
  const controller = new CameraController(camera, {
    ellipsoid: Ellipsoid.WGS84,
    configuration: { enableInputs: false },
  });
  const input = { kind: 'wheel' as const, position: { x: 400, y: 300 }, delta: 120, timestamp: 1000 };
  const before = camera.snapshot();
  controller.receiveInput(input);
  controller.update(1000);
  assert.deepEqual(camera.snapshot(), before);
  controller.configure({ enableInputs: true });
  controller.receiveInput(input);
  controller.receiveInput({ kind: 'reset' });
  controller.update(1016);
  assert.deepEqual(camera.snapshot(), before);
  controller.destroy();
});
it('one consumer update uses the last wheel delta just as the original aggregator', () => {
  const a = new Camera(800, 600);
  const b = new Camera(800, 600);
  const ca = new CameraController(a, { ellipsoid: Ellipsoid.WGS84 });
  const cb = new CameraController(b, { ellipsoid: Ellipsoid.WGS84 });
  for (const delta of [120, 240, -60]) {
    ca.receiveInput({ kind: 'wheel', position: { x: 400, y: 300 }, delta, timestamp: 1000 });
  }
  cb.receiveInput({ kind: 'wheel', position: { x: 400, y: 300 }, delta: -60, timestamp: 1000 });
  ca.update(1000);
  cb.update(1000);
  assert.deepEqual(a.snapshot(), b.snapshot());
  ca.destroy();
  cb.destroy();
});

const collisions = JSON.parse(readFileSync('tests/fixtures/cameraInput/nativeCollision.json', 'utf8')) as {
  samples: {
    name: string;
    steps: { time: number; groundHeight: number | null; position: [number, number, number] }[];
  }[];
};
for (const sample of collisions.samples) {
  it(`original collision-height convergence: ${sample.name}`, () => {
    const camera = new Camera(800, 600, {
      view: {
        destination: { x: 6378147, y: 0, z: 0 },
        orientation: { direction: { x: -1, y: 0, z: 0 }, up: { x: 0, y: 0, z: 1 } },
      },
    });
    const source = {
      ellipsoid: Ellipsoid.WGS84,
      show: true,
      heightRevision: 0,
      height: undefined as number | undefined,
      getCameraCollisionHeight() {
        return this.height;
      },
    };
    const ground = new SceneGroundState(camera);
    ground.setSurface(source);
    const controller = new CameraController(camera, { ellipsoid: Ellipsoid.WGS84, ground });
    for (const step of sample.steps) {
      source.height = step.groundHeight ?? undefined;
      source.heightRevision++;
      controller.update(step.time);
      vector(camera.positionWC, step.position, 1e-5);
    }
    controller.destroy();
  });
}
