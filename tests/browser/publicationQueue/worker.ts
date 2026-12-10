/// <reference types="@webgpu/types" />
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { PublicationQueue } from '../../../src/render/resources/PublicationQueue.js';
interface TestScope {
  onmessage: ((event: MessageEvent<{ canvas: OffscreenCanvas }>) => void) | null;
  postMessage(value: unknown): void;
  close(): void;
  requestAnimationFrame(callback: (time: number) => void): number;
}
const scope = self as unknown as TestScope;

/**
 * @param canvas Actually transferred visible surface.
 * @returns Real publication order, resource closing and native-frame evidence.
 */
async function run(canvas: OffscreenCanvas): Promise<unknown> {
  const color = { r: 0, g: 0, b: 0, a: 1 };
  const backend = await WebGPUBackend.create(
    canvas,
    { width: 16, height: 16, clearColor: [0, 0, 0, 1] },
    color
  );
  const queue = new PublicationQueue();
  const errors: string[] = [];
  const publishedAt: { key: string; serial: number }[] = [];
  /** Retain all native validation errors independently of queue diagnostics. */
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  backend.device.pushErrorScope('validation');
  let scopeActive = true;
  try {
    const info = backend.adapterInfo;
    const adapter = {
      vendor: info.vendor,
      architecture: info.architecture,
      device: info.device,
      description: info.description,
    };
    queue.setFramePending(true);
    queue.enqueue({
      key: 'first',
      commit() {
        publishedAt.push({ key: 'first', serial: backend.frameSubmissionSerial });
        color.r = 0.25;
      },
    });
    queue.enqueue({
      key: 'second',
      commit() {
        publishedAt.push({ key: 'second', serial: backend.frameSubmissionSerial });
        color.r = 0.75;
      },
    });
    await new Promise<void>((resolve, reject) => {
      /** Each marker follows an actual accepted fresh frame; no timer generates frames or polls the Worker. */
      function frame(): void {
        try {
          queue.setFramePending(false);
          queue.beginFrame();
          backend.draw();
          queue.setFrameDeadline(performance.now() - 0.5);
          queue.endFrame(true);
          if (publishedAt.length === 2) {
            resolve();
            return;
          }
          if (backend.frameSubmissionSerial >= 64) {
            throw new Error('Publication did not converge within 64 actual frames.');
          }
          queue.setFramePending(true);
          scope.requestAnimationFrame(frame);
        } catch (error) {
          reject(error);
        }
      }
      scope.requestAnimationFrame(frame);
    });
    await queue.drain();
    const diagnostics = queue.diagnostics;
    const timerQueue = new PublicationQueue();
    let nativeTimerCommits = 0;
    timerQueue.enqueue({
      commit() {
        nativeTimerCommits++;
      },
    });
    await timerQueue.drain();
    timerQueue.destroy();
    const imageCanvas = new OffscreenCanvas(2, 2);
    const context = imageCanvas.getContext('2d')!;
    context.fillRect(0, 0, 2, 2);
    const image = await createImageBitmap(await imageCanvas.convertToBlob({ type: 'image/png' }));
    const imageQueue = new PublicationQueue();
    let closes = 0;
    imageQueue.setFramePending(true);
    imageQueue.enqueue({
      key: 'image',
      commit() {
        throw new Error('Cancelled image must not publish.');
      },
      cancel() {
        image.close();
        closes++;
      },
    });
    const drained = imageQueue.drain();
    imageQueue.destroy();
    await drained;
    imageQueue.destroy();
    const validation = await backend.device.popErrorScope();
    scopeActive = false;
    if (validation !== null) {
      errors.push(validation.message);
    }
    return {
      adapter,
      publishedAt,
      submissions: backend.frameSubmissionSerial,
      diagnostics,
      nativeTimerCommits,
      image: { closes, width: image.width, height: image.height },
      dimensions: [backend.width, backend.height],
      errors,
    };
  } finally {
    queue.destroy();
    if (scopeActive) {
      const error = await backend.device.popErrorScope();
      if (error !== null) {
        errors.push(error.message);
      }
    }
    backend.destroy();
  }
}
/** Send actual Worker/native evidence or the concrete failure to the host. */
scope.onmessage = async (event): Promise<void> => {
  try {
    scope.postMessage({ type: 'result', result: await run(event.data.canvas) });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.message : String(error) });
  } finally {
    scope.close();
  }
};
