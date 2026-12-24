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

it('lower minimumZoomRate enables smooth close-range approach without changing the default 20 floor', () => {
  const ellipsoid = Ellipsoid.WGS84;
  const targetPoint = Cartesian3.fromDegrees(116.459, 39.912, 10);
  const startOffset = new Cartesian3(2.0, 0, 0);
  const startPos = Cartesian3.add(targetPoint, startOffset, new Cartesian3());
  const dir = Cartesian3.normalize(
    Cartesian3.subtract(targetPoint, startPos, new Cartesian3()),
    new Cartesian3()
  );
  const up = Cartesian3.normalize(targetPoint, new Cartesian3());
  const depthPicker = {
    pick: (_pos: { x: number; y: number }, result: Cartesian3) => Cartesian3.clone(targetPoint, result),
  };

  const runWheelSequence = (
    cfg: CameraControllerPatch
  ): { readonly firstFrameStep: number; readonly distances: readonly number[] } => {
    const camera = new Camera(
      1280,
      800,
      {
        view: { destination: startPos, orientation: { direction: dir, up } },
        projection: { kind: 'perspective', fov: Math.PI / 3, near: 0.1, far: 5e8 },
      },
      ellipsoid
    );
    const controller = new CameraController(camera, { ellipsoid, depthPicker, configuration: cfg });
    const distances: number[] = [];
    let firstFrameStep = 0;
    let t = 1000;
    for (let notch = 0; notch < 4; notch++) {
      controller.receiveInput({ kind: 'wheel', position: { x: 640, y: 400 }, delta: 120, timestamp: t });
      for (let f = 0; f < 25; f++) {
        controller.update(t);
        if (notch === 0 && f === 0) {
          firstFrameStep = 2.0 - Cartesian3.distance(camera.positionWC, targetPoint);
        }
        t += 16;
      }
      distances.push(Cartesian3.distance(camera.positionWC, targetPoint));
    }
    controller.destroy();
    return { firstFrameStep, distances };
  };

  const coarse = runWheelSequence({});
  const fine = runWheelSequence({ minimumZoomRate: 1, minimumZoomDistance: 0.25 });

  // Default minimumZoomRate=20 jumps ~0.39m on frame 1 and stalls above the 1m stop wall across subsequent notches.
  assert.ok(
    fine.firstFrameStep < coarse.firstFrameStep * 0.6,
    `expected fine first-frame step (${fine.firstFrameStep.toFixed(3)}m) < 0.6x coarse (${coarse.firstFrameStep.toFixed(3)}m)`
  );
  assert.ok(
    coarse.distances[3]! > 1.0 && Math.abs(coarse.distances[3]! - coarse.distances[1]!) < 1e-6,
    `expected default floor to stall above 1.0m, got ${coarse.distances.map((d) => d.toFixed(3)).join(',')}`
  );

  // Lower minimumZoomRate=1 scales proportionally with remaining distance (diminishing steps) and approaches < 0.5m.
  const fineSteps = [
    2.0 - fine.distances[0]!,
    fine.distances[0]! - fine.distances[1]!,
    fine.distances[1]! - fine.distances[2]!,
    fine.distances[2]! - fine.distances[3]!,
  ];
  assert.ok(
    fineSteps[0]! > fineSteps[1]! &&
      fineSteps[1]! > fineSteps[2]! &&
      fineSteps[2]! > fineSteps[3]! &&
      fineSteps[3]! > 0,
    `expected smooth diminishing close steps, got ${fineSteps.map((s) => s.toFixed(3)).join(', ')}`
  );
  assert.ok(
    fine.distances[3]! < 0.5 && fine.distances[3]! > 0.05,
    `expected smooth close approach in (0.05, 0.5)m, got ${fine.distances[3]!.toFixed(3)}m`
  );
});

it('does not bounce backward when zooming forward from inside minimumZoomDistance (P2-3)', () => {
  const ellipsoid = Ellipsoid.WGS84;
  const targetPoint = Cartesian3.fromDegrees(116.459, 39.912, 10);
  const startPos = Cartesian3.add(targetPoint, new Cartesian3(0.4, 0, 0), new Cartesian3());
  const dir = Cartesian3.normalize(
    Cartesian3.subtract(targetPoint, startPos, new Cartesian3()),
    new Cartesian3()
  );
  const up = Cartesian3.normalize(targetPoint, new Cartesian3());
  const depthPicker = {
    pick: (_pos: { x: number; y: number }, result: Cartesian3) => Cartesian3.clone(targetPoint, result),
  };
  const camera = new Camera(
    1280,
    800,
    {
      view: { destination: startPos, orientation: { direction: dir, up } },
      projection: { kind: 'perspective', fov: Math.PI / 3, near: 0.1, far: 5e8 },
    },
    ellipsoid
  );
  // minimumZoomDistance = 5.0m >> initial 0.4m distanceMeasure
  const controller = new CameraController(camera, {
    ellipsoid,
    depthPicker,
    configuration: { minimumZoomDistance: 5.0, minimumZoomRate: 2 },
  });
  const distBefore = Cartesian3.distance(camera.positionWC, targetPoint);
  controller.receiveInput({ kind: 'wheel', position: { x: 640, y: 400 }, delta: 120, timestamp: 1000 });
  for (let f = 0; f < 10; f++) {
    controller.update(1000 + f * 16);
  }
  const distAfterForward = Cartesian3.distance(camera.positionWC, targetPoint);
  assert.ok(
    distAfterForward <= distBefore + 1e-6,
    `Forward wheel inside minimumZoomDistance must not push camera backward (${distBefore.toFixed(4)} -> ${distAfterForward.toFixed(4)})`
  );

  // Zooming outward must still be allowed.
  controller.receiveInput({ kind: 'wheel', position: { x: 640, y: 400 }, delta: -120, timestamp: 1300 });
  for (let f = 0; f < 10; f++) {
    controller.update(1300 + f * 16);
  }
  const distAfterBackward = Cartesian3.distance(camera.positionWC, targetPoint);
  assert.ok(
    distAfterBackward > distAfterForward + 0.05,
    `Backward wheel inside minimumZoomDistance must still move outward (${distAfterForward.toFixed(4)} -> ${distAfterBackward.toFixed(4)})`
  );
  controller.destroy();
});
