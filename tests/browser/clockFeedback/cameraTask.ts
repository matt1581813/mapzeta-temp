import type { WorkerTaskScene } from '../../../src/shared/protocol/FrameTaskProtocol.js';

/** Create one real user-task camera mutation;no native input/Clock algorithm is copied into this fixture.
 * @param options Empty application-owned test options.
 * @returns A synchronous task consumed once by the actual Worker 60Hz queue.
 */
export function createTask(_options: unknown) {
  return {
    /** Move the native camera twelve metres while unrelated main tasks are removed. */ execute(
      _timestamp: number,
      scene: WorkerTaskScene
    ): void {
      scene.camera.moveRight(12);
    },
  };
}
