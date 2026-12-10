/// <reference types="@webgpu/types" />
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { FrameScheduler } from '../../../src/render/runtime/FrameScheduler.js';
import { FrameTasksRuntime } from '../../../src/render/runtime/FrameTasksRuntime.js';
import { PublicationQueue } from '../../../src/render/resources/PublicationQueue.js';
import { Scene } from '../../../src/render/scene/Scene.js';
import type { AnimationFrameClock } from '../../../src/render/runtime/NativeFrameScheduler.js';
interface Scope {
  onmessage: ((event: MessageEvent<{ canvas: OffscreenCanvas }>) => void) | null;
  postMessage(value: unknown): void;
  close(): void;
  requestAnimationFrame(callback: (time: number) => void): number;
  cancelAnimationFrame(handle: number): void;
}
const scope = self as unknown as Scope;
/** Passive test-only clock observation; original native timestamp and callback are delivered unchanged. */
class ClockProbe implements AnimationFrameClock {
  readonly samples: { timestamp: number; now: number }[] = [];
  count = 0;
  private _callback: ((timestamp: number) => void) | undefined;
  requestAnimationFrame(callback: (timestamp: number) => void): number {
    this._callback = callback;
    return scope.requestAnimationFrame(this._onFrame);
  }
  cancelAnimationFrame(handle: number): void {
    scope.cancelAnimationFrame(handle);
  }
  /** Retain one native receiver; the three diagnostic samples are excluded from ordinary bundles. */
  private readonly _onFrame = (timestamp: number): void => {
    this.count++;
    if (this.samples.length < 3) {
      this.samples.push({ timestamp, now: performance.now() });
    }
    this._callback!(timestamp);
  };
}
/**
 * @param canvas Native transferred WebGPU target.
 * @returns Actual rAF, loading windows, queue publication and ongoing native submit evidence.
 */
async function _run(canvas: OffscreenCanvas): Promise<unknown> {
  const scene = new Scene([0, 0, 0, 1]);
  const backend = await WebGPUBackend.create(
    canvas,
    { width: 16, height: 16, clearColor: [0, 0, 0, 1] },
    scene.backgroundColor
  );
  const queue = new PublicationQueue();
  const clock = new ClockProbe();
  const errors: string[] = [];
  const waiters: { frame: number; resolve: () => void }[] = [];
  const commits: { key: string; serial: number; time: number; deadline: number | undefined }[] = [];
  const tasks = new FrameTasksRuntime(scene, {
    sendMainFrameSignal() {
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (scene.frameNumber >= waiters[i]!.frame) {
          waiters[i]!.resolve();
          waiters.splice(i, 1);
        }
      }
    },
  });
  tasks.setMainFrameTasks(true, 1);
  const pipeline = new FramePipeline(backend, scene, tasks, queue);
  const scheduler = new FrameScheduler(
    pipeline,
    {
      reportFrameError(error) {
        throw error;
      },
    },
    clock,
    60
  );
  /** Await actual accepted-frame notifications; no timer/query drives a frame. */
  function _frames(frame: number): Promise<void> {
    if (scene.frameNumber >= frame) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      waiters.push({ frame, resolve });
    });
  }
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  try {
    scheduler.start();
    const initialDeadline = queue.diagnostics.frameDeadline;
    for (const key of ['one', 'two', 'three']) {
      queue.enqueue({
        key,
        commit() {
          commits.push({
            key,
            serial: backend.frameSubmissionSerial,
            time: performance.now(),
            deadline: queue.diagnostics.frameDeadline,
          });
        },
      });
    }
    await Promise.all([_frames(8), queue.drain()]);
    const active = {
      budget: pipeline.loadBudget.diagnostics,
      deadline: queue.diagnostics.frameDeadline,
      rawCallbacks: clock.count,
      frames: scene.frameNumber,
    };
    scheduler.stop();
    const pausedSerial = backend.frameSubmissionSerial;
    const pausedDeadline = queue.diagnostics.frameDeadline;
    let pausedCommit = false;
    queue.enqueue({
      key: 'paused',
      commit() {
        pausedCommit = true;
      },
    });
    await queue.drain();
    const paused = {
      deadlineCleared: pausedDeadline === undefined,
      pending: queue.diagnostics.framePending,
      committed: pausedCommit,
      unchangedSerial: backend.frameSubmissionSerial === pausedSerial,
    };
    scheduler.configure(true, null);
    const resumeDeadline = queue.diagnostics.frameDeadline;
    await _frames(scene.frameNumber + 4);
    scheduler.stop();
    const info = backend.adapterInfo;
    return {
      adapter: { vendor: info.vendor, architecture: info.architecture, description: info.description },
      initialDeadline,
      commits,
      active,
      paused,
      resumeDeadline,
      clock: { origin: performance.timeOrigin, samples: clock.samples },
      diagnostics: queue.diagnostics,
      frames: scene.frameNumber,
      submissions: backend.frameSubmissionSerial,
      errors,
    };
  } finally {
    scheduler.destroy();
    tasks.destroy();
    queue.destroy();
    backend.destroy();
  }
}
/** Report the actual native result/error to the host once. */
scope.onmessage = async (event): Promise<void> => {
  try {
    scope.postMessage({ type: 'result', result: await _run(event.data.canvas) });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) });
  } finally {
    scope.close();
  }
};
