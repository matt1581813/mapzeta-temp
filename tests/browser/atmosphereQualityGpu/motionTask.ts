import { Cartesian3 } from '@cesium/core';
import type { WorkerTaskScene } from '../../../src/shared/protocol/FrameTaskProtocol.js';

/** Create the fixed small-angle comparison motion on the existing Worker60Hz queue.
 * @param options Test-owned longitude/latitude in degrees and ellipsoid altitude in metres.
 * @returns A synchronous task retaining its camera vectors/orientation; no per-turn object allocation.
 * @throws None for the fixed admitted test configuration.
 */
export function createTask(options: unknown) {
  const pose = options as { longitude: number; latitude: number; altitude: number };
  const view = {
    destination: Cartesian3.fromDegrees(pose.longitude, pose.latitude, pose.altitude),
    orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 },
  };
  let start: number | undefined;
  return {
    /** Rotate the real camera; a five-second cycle is identical for all three quality settings. */ execute(
      timestamp: number,
      scene: WorkerTaskScene
    ): void {
      start ??= timestamp;
      const phase = ((timestamp - start) * 2 * Math.PI) / 5000;
      view.orientation.heading = (Math.sin(phase) * Math.PI) / 90;
      view.orientation.pitch = -Math.PI / 2 + 0.01 * Math.sin(phase * 2);
      scene.camera.setView(view);
    },
  };
}
