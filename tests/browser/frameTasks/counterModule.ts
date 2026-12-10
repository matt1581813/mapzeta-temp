import type { WorkerTaskModule } from '../../../src/shared/protocol/FrameTaskProtocol.js';

/** Test-only application module: modify a real Scene value visible through GPU clear output. */
export const createTask: WorkerTaskModule['createTask'] = (options) => {
  const parameters = options as { channel: 'red' | 'green'; increment: number };
  const increment = parameters.increment;
  if (parameters.channel === 'red') {
    return {
      /** Worker-owned synchronous user task, with no main-thread closure transfer. */ execute(
        _timestamp,
        scene
      ) {
        scene.backgroundColor.r += increment;
      },
    };
  }
  return {
    /** Separate explicit field access for the one-shot green-channel assertion. */ execute(
      _timestamp,
      scene
    ) {
      scene.backgroundColor.g += increment;
    },
  };
};
