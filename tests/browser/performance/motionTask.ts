import { Cartesian3, Ellipsoid } from '@cesium/core';
import type { WorkerTaskScene } from '../../../src/shared/protocol/FrameTaskProtocol.js';
interface Options {
  readonly durationMs: number;
  readonly longitude: number;
  readonly latitude: number;
  readonly altitude: number;
}
/** Prepare one actual Worker user task;all camera containers are created before its measured execution.
 * @param options Host-owned finite path duration and starting geodetic coordinates.
 * @returns A synchronous task on the existing60Hz queue,with no extra rAF/RPC/frame driver.
 */
export function createTask(options: unknown) {
  const value = options as Options;
  const destination = new Cartesian3();
  const view = { destination, orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 } };
  let start: number | undefined;
  return {
    /** Smoothly pan/descend using real native geographic math with reusable result storage. */ execute(
      timestamp: number,
      scene: WorkerTaskScene
    ): void {
      start ??= timestamp;
      const fraction = Math.min(1, (timestamp - start) / value.durationMs);
      const smooth = fraction * fraction * (3 - 2 * fraction);
      Cartesian3.fromDegrees(
        value.longitude + 70 * smooth,
        value.latitude + 10 * smooth,
        value.altitude - 7000000 * smooth,
        Ellipsoid.WGS84,
        destination
      );
      scene.camera.setView(view);
    },
  };
}
