import '../performance/disableGpuFactoryObservation.js';
import { Cartesian3 } from '@cesium/core';
import { FrameTasksRuntime } from '../../../src/render/runtime/FrameTasksRuntime.js';
import type { Scene } from '../../../src/render/scene/Scene.js';
import { measurePerformance } from '../performance/sceneWorker.js';
export { exportPerformance, finishStartupObservation } from '../performance/sceneWorker.js';

const before = FrameTasksRuntime.prototype.beforeFrame;
const position = new Cartesian3();
const base = new Cartesian3();
const right = new Cartesian3();
const up = new Cartesian3();
let scene: Scene;
let moving = false;
let motionStart = 0;
let periodMs = 10000;
let horizontal = 5;
let vertical = 2;

/** Apply the frozen local camera path before the existing frame tasks using only retained Cartesian containers. */
FrameTasksRuntime.prototype.beforeFrame = function (timestamp: number): void {
  scene = (this as unknown as { _scene: Scene })._scene;
  if (moving) {
    const angle = ((performance.now() - motionStart) / periodMs) * 2 * Math.PI;
    const x = Math.sin(angle) * horizontal;
    const y = Math.sin(angle * 2) * vertical;
    position.x = base.x + right.x * x + up.x * y;
    position.y = base.y + right.y * x + up.y * y;
    position.z = base.z + right.z * x + up.z * y;
    // Use the same admitted-input operation as the production controller;no public setView parsing or fresh view object per frame.
    scene.camera.positionForInput(position, false);
  }
  before.call(this, timestamp);
};

/** Capture the actual ready camera basis once,outside measurement.
 * @param options Frozen local path in metres and milliseconds.
 * @returns Initial ECEF pose plus the exact time-based path definition.
 * @throws A genuine not-yet-initialized Scene error;the host waits for actual HDR/TAA readiness first.
 */
export function preparePerformanceMotion(options: {
  periodMs: number;
  horizontalMeters: number;
  verticalMeters: number;
}) {
  Cartesian3.clone(scene.camera.positionWC, base);
  Cartesian3.clone(scene.camera.rightWC, right);
  Cartesian3.clone(scene.camera.upWC, up);
  periodMs = options.periodMs;
  horizontal = options.horizontalMeters;
  vertical = options.verticalMeters;
  return {
    position: { x: base.x, y: base.y, z: base.z },
    right: { x: right.x, y: right.y, z: right.z },
    up: { x: up.x, y: up.y, z: up.z },
    periodMs,
    horizontalMeters: horizontal,
    verticalMeters: vertical,
  };
}

/** Arm the existing numeric observer on actual future native frames;never submit or request an extra frame.
 * @param options Frozen window duration and stationary/moving phase.
 * @returns Completion at the existing FramePipeline observer's real submitted-frame boundary.
 * @throws Actual production frame/observer failure through the existing observer Promise.
 */
export async function measureDisplayWindow(options: {
  durationMs: number;
  phase: 'stationary' | 'moving';
}): Promise<void> {
  moving = options.phase === 'moving';
  motionStart = performance.now();
  try {
    await measurePerformance(options.durationMs, options.phase);
  } finally {
    moving = false;
  }
}

/** Restore the prepared ECEF pose while the production scheduler continues to deliver fresh frames.
 * @returns No value;does not reset history,advance its roles or force GPU-idle.
 * @throws A genuine Scene-lifecycle error.
 */
export function restorePerformancePose(): void {
  moving = false;
  scene.camera.positionForInput(base, false);
}
