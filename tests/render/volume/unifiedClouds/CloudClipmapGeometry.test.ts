import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLOUD_V2_MAX_ALTITUDE_METRES,
  CLOUD_V2_NEAR_GRID_XY,
  CLOUD_V2_NEAR_HALF_SPAN_METRES,
  CLOUD_V2_REANCHOR_PREWARM_METRES,
  CloudClipmapAnchorController,
  cloudHeightMetresToW,
  computeExactGnomonicBrickExit,
  createInitialGnomonicFrame,
  gnomonicToSpherePosition,
  intersectSphereShellCitardauq,
  snapTargetUpToNearVoxelGrid,
  spherePositionToGnomonic,
  transportGnomonicFrame,
  wToCloudHeightMetres,
  type Vec3Tuple,
} from '../../../../src/render/features/volume/unifiedClouds/geometry/CloudClipmapGeometry.js';

const R = 6371000.0;

function dot3(a: Vec3Tuple, b: Vec3Tuple): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

test('non-uniform vertical height mapping covers 0..19,968 m with LCL refinement and exact inverse', () => {
  assert.equal(wToCloudHeightMetres(0), 0);
  assert.equal(wToCloudHeightMetres(1), CLOUD_V2_MAX_ALTITUDE_METRES);

  // Near LCL (first 88-layer voxel spacing) stays ~65 m while top reaches 19,968 m.
  const dzBase = wToCloudHeightMetres(1 / 88) - wToCloudHeightMetres(0);
  assert.ok(dzBase > 50 && dzBase < 120, `Expected LCL spacing ~65..110 m, got ${dzBase}`);

  for (const h of [0, 120, 1150, 2800, 6500, 12000, 18000, 19968]) {
    const w = cloudHeightMetresToW(h);
    const back = wToCloudHeightMetres(w);
    assert.ok(Math.abs(back - h) < 1e-9, `Roundtrip failed at h=${h}: got ${back}`);
  }
});

test('Rodrigues parallel transport crosses North Pole with zero 180-deg flip and machine-epsilon orthogonality', () => {
  // Start at 85 deg N (outside polar seed guard) where east=[0,1,0] is perpendicular to the meridian,
  // then march straight across the exact North Pole (90 deg N) to 85 deg N on the opposite meridian.
  const startLat = (85.0 * Math.PI) / 180;
  const halfAngle = Math.PI / 2 - startLat;
  let frame = createInitialGnomonicFrame([Math.cos(startLat), 0, Math.sin(startLat)], R);
  const initialEast = frame.east;

  let maxSpuriousTwistDeg = 0;
  let maxOrthoErr = 0;
  const steps = 400;
  for (let i = 1; i <= steps; i++) {
    const theta = halfAngle * (1 - (2 * i) / steps);
    const nextUp: Vec3Tuple = [Math.sin(theta), 0, Math.cos(theta)];
    const stepArcDeg = (Math.acos(Math.max(-1, Math.min(1, dot3(frame.up, nextUp)))) * 180) / Math.PI;
    const next = transportGnomonicFrame(frame, nextUp);

    const eastTurnDeg = (Math.acos(Math.max(-1, Math.min(1, dot3(frame.east, next.east)))) * 180) / Math.PI;
    const northTurnDeg =
      (Math.acos(Math.max(-1, Math.min(1, dot3(frame.north, next.north)))) * 180) / Math.PI;
    maxSpuriousTwistDeg = Math.max(maxSpuriousTwistDeg, eastTurnDeg, Math.abs(northTurnDeg - stepArcDeg));
    maxOrthoErr = Math.max(
      maxOrthoErr,
      Math.abs(dot3(next.east, next.north)),
      Math.abs(dot3(next.east, next.up)),
      Math.abs(dot3(next.north, next.up))
    );
    frame = next;
  }

  // East axis stayed completely locked across the North Pole (no 180-deg ENU flip).
  assert.ok(dot3(initialEast, frame.east) > 1 - 1e-14, 'East axis must not flip across the pole');
  assert.ok(maxSpuriousTwistDeg < 1e-6, `Spurious polar twist ${maxSpuriousTwistDeg} deg`);
  assert.ok(maxOrthoErr < 1e-14, `Orthonormality drift ${maxOrthoErr}`);
});

test('shell-aligned Gnomonic roundtrip has zero curvature droop at 160 km', () => {
  const frame = createInitialGnomonicFrame([0.3, -0.5, 0.812403840463596], R);
  const pt = { x: 145000, y: -112000, altitudeMetres: 18000 };
  const ecef = gnomonicToSpherePosition(pt, frame);
  const actualRadius = Math.hypot(ecef[0], ecef[1], ecef[2]);
  assert.ok(Math.abs(actualRadius - (R + 18000)) < 1e-6, 'Zero curvature droop on 18 km shell');

  const back = spherePositionToGnomonic(ecef, frame);
  assert.ok(Math.abs(back.x - pt.x) < 1e-6);
  assert.ok(Math.abs(back.y - pt.y) < 1e-6);
  assert.ok(Math.abs(back.altitudeMetres - pt.altitudeMetres) < 1e-6);
});

test('Citardauq sphere-shell roots and exact Gnomonic brick DDA match analytical exit boundary', () => {
  const frame = createInitialGnomonicFrame([0, 0, 1], R);
  const origin = gnomonicToSpherePosition({ x: 0, y: 0, altitudeMetres: 2000 }, frame);
  const rayDir: Vec3Tuple = [1, 0, 0]; // grazing horizontal ray
  const roots = intersectSphereShellCitardauq(origin, rayDir, R + 19968);
  const expected = Math.sqrt((R + 19968) ** 2 - (R + 2000) ** 2);
  assert.ok(Math.abs(roots[1] - expected) < 1e-3, `Expected ${expected}, got ${roots[1]}`);

  const xBounds: readonly [number, number] = [-2050, 2050];
  const yBounds: readonly [number, number] = [-2050, 2050];
  const hBounds: readonly [number, number] = [1000, 3000];
  const tExit = computeExactGnomonicBrickExit(origin, rayDir, frame, xBounds, yBounds, hBounds);
  assert.ok(tExit > 0 && tExit < 2200, `Unexpected exit ${tExit}`);

  // Verify the hit point sits right on the X = +2050 Gnomonic plane (strictly conservative).
  const hitPos: Vec3Tuple = [
    origin[0] + rayDir[0] * tExit,
    origin[1] + rayDir[1] * tExit,
    origin[2] + rayDir[2] * tExit,
  ];
  const hitGn = spherePositionToGnomonic(hitPos, frame);
  assert.ok(Math.abs(hitGn.x - 2050) < 1e-4, `Expected hit on X=2050 plane, got ${hitGn.x}`);
});

test('dual-generation anchor controller prewarms on integer Near-voxel snap and swaps atomically', () => {
  const controller = new CloudClipmapAnchorController([0, 0, 1], R);
  assert.equal(controller.state.activeGeneration, 0);
  assert.equal(controller.state.prewarmActive, false);

  // Move 20 km east (< 48 km prewarm threshold): no prewarm yet.
  const ang20 = 20000 / R;
  controller.updateObserver([Math.sin(ang20), 0, Math.cos(ang20)]);
  assert.equal(controller.state.prewarmActive, false);

  // Move 50 km east (>= 48 km prewarm threshold): Gen B prewarm starts on exact voxel grid.
  const ang50 = (CLOUD_V2_REANCHOR_PREWARM_METRES + 2000) / R;
  const obs50: Vec3Tuple = [Math.sin(ang50), 0, Math.cos(ang50)];
  const activeFrameBefore = controller.state.activeFrame;
  const snapped = snapTargetUpToNearVoxelGrid(activeFrameBefore, obs50);
  const snappedGn = spherePositionToGnomonic(
    [snapped[0] * R, snapped[1] * R, snapped[2] * R],
    activeFrameBefore
  );
  const voxelM = (2 * CLOUD_V2_NEAR_HALF_SPAN_METRES) / CLOUD_V2_NEAR_GRID_XY;
  assert.ok(Math.abs(snappedGn.x / voxelM - Math.round(snappedGn.x / voxelM)) < 1e-6);

  const prewarmed = controller.updateObserver(obs50);
  assert.equal(prewarmed.prewarmActive, true);
  assert.equal(prewarmed.activeGeneration, 0);
  assert.equal(prewarmed.buildGeneration, 1);

  assert.equal(controller.commitPendingGeneration(), true);
  assert.equal(controller.state.activeGeneration, 1);
  assert.equal(controller.state.prewarmActive, false);
  assert.equal(controller.state.swapCount, 1);
});
