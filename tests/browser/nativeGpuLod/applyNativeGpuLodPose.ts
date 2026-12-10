import { Cartesian3, Matrix4 } from '@cesium/core';
import type { Camera } from '../../../src/render/scene/Camera.js';

export interface NativeGpuLodPose {
  distance: number;
  side?: boolean;
  width?: number;
  ready: boolean;
  away?: boolean;
  hysteresis?: number;
}

/** Actual native test pose setup, shared with CPU regressions so the tested call order cannot drift. */
export function applyNativeGpuLodPose(
  camera: Camera,
  placement: Matrix4,
  up: Cartesian3,
  pose: NativeGpuLodPose
): void {
  const eye = Matrix4.multiplyByPoint(
    placement,
    new Cartesian3(pose.side ? pose.distance * 0.65 : 0, -pose.distance, pose.distance * 0.12),
    new Cartesian3()
  );
  const direction = Cartesian3.normalize(
    Cartesian3.subtract(Matrix4.getTranslation(placement, new Cartesian3()), eye, new Cartesian3()),
    new Cartesian3()
  );
  if (pose.away) {
    Cartesian3.negate(direction, direction);
  }
  camera.setView({ destination: eye, orientation: { direction, up } });
  // Native setView adjusts an existing orthographic width from ground distance; publish the requested test projection last.
  camera.setProjection(
    pose.width === undefined
      ? { kind: 'perspective', fov: Math.PI / 3, near: 0.1, far: 10000 }
      : { kind: 'orthographic', width: pose.width, near: 0.1, far: 10000 }
  );
}
