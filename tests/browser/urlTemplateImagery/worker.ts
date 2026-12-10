/// <reference types="@webgpu/types" />
import { UrlTemplateImagerySource } from '../../../src/render/globe/imagery/UrlTemplateImagerySource.js';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { ResourceOperation } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { FrameScheduler } from '../../../src/render/runtime/FrameScheduler.js';
import { FrameTasksRuntime } from '../../../src/render/runtime/FrameTasksRuntime.js';
import { Scene } from '../../../src/render/scene/Scene.js';
import { GeographicTilingScheme } from '../../../src/shared/tiling/GeographicTilingScheme.js';
interface Input {
  readonly canvas: OffscreenCanvas;
  readonly origin: string;
  readonly moduleUrl: string;
}
interface TestScope {
  onmessage: ((event: MessageEvent<Input | { type: 'cancelSlow' }>) => void) | null;
  postMessage(value: unknown): void;
  close(): void;
  requestAnimationFrame(callback: (time: number) => void): number;
  cancelAnimationFrame(handle: number): void;
}
const scope = self as unknown as TestScope;
let slow: ResourceOperation<ImageBitmap> | undefined;
/** Native 2D readback observes the actual delivered bitmap; it does not replace source/decoder/render behavior. */
function pixels(bitmap: ImageBitmap): number[] {
  const canvas = new OffscreenCanvas(2, 2);
  const context = canvas.getContext('2d')!;
  context.drawImage(bitmap, 0, 0);
  return Array.from(context.getImageData(0, 0, 2, 2).data);
}
/** Exercise real source URL/module/HTTP/decode ownership under the existing fresh-frame components. */
async function run(data: Input) {
  const worker = new Worker('/dist/workers/resourceWorker.js', { type: 'module' });
  const channel = new MessageChannel();
  const connecting = ResourceClient.connect(channel.port1, {
    publication: { maxPending: 4 },
    environment: { pageBaseUrl: data.origin + '/view/index.html' },
  });
  worker.postMessage(
    { type: 'initialize', version: RESOURCE_PROTOCOL_VERSION, port: channel.port2, maximumInFlight: 2 },
    [channel.port2]
  );
  const client = await connecting;
  const scene = new Scene([0, 0, 0, 1]);
  const backend = await WebGPUBackend.create(
    data.canvas,
    { width: 32, height: 32, clearColor: [0, 0, 0, 1] },
    scene.backgroundColor
  );
  const errors: string[] = [];
  const waiters: { target: number; resolve: () => void }[] = [];
  const sources: UrlTemplateImagerySource[] = [];
  const tasks = new FrameTasksRuntime(scene, {
    sendMainFrameSignal() {
      for (let index = waiters.length - 1; index >= 0; index--) {
        if (scene.frameNumber >= waiters[index]!.target) {
          waiters[index]!.resolve();
          waiters.splice(index, 1);
        }
      }
    },
  });
  tasks.setMainFrameTasks(true, 1);
  const scheduler = new FrameScheduler(
    new FramePipeline(backend, scene, tasks, client),
    {
      reportFrameError(error) {
        throw error;
      },
    },
    scope,
    240
  );
  /** Observe only real post-submit completion; no timer produces a frame. */
  async function frames(target: number): Promise<void> {
    if (scene.frameNumber >= target) {
      return;
    }
    await new Promise<void>((resolve) => {
      waiters.push({ target, resolve });
    });
  }
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  backend.device.pushErrorScope('validation');
  let scopeActive = true;
  try {
    scheduler.start();
    await frames(3);
    const startFrame = scene.frameNumber;
    const source = await UrlTemplateImagerySource.create(client, {
      url: '../tiles/{z}/{x}/{reverseY}/{s}/{custom}.png',
      tilingScheme: new GeographicTilingScheme(),
      maximumLevel: 6,
      headers: { 'X-Source': 'captured' },
      customTagsModule: { url: data.moduleUrl, options: { prefix: 'worker' } },
    });
    sources.push(source);
    const first = source.requestImage(3, 1, 2);
    const second = source.requestImage(3, 1, 2);
    const bitmaps = await Promise.all([first.promise, second.promise]);
    const independent = bitmaps[0] !== bitmaps[1];
    const decoded = pixels(bitmaps[0]!);
    bitmaps[0]!.close();
    const survivingWidth = bitmaps[1]!.width;
    bitmaps[1]!.close();
    let retries = 0;
    const retry = await UrlTemplateImagerySource.create(client, {
      url: data.origin + '/retry/{z}/{x}/{y}.png',
      retryAttempts: 1,
      retryCallback(_context: unknown, error: { statusCode?: number }) {
        retries++;
        return error.statusCode === 503;
      },
    });
    sources.push(retry);
    const retried = await retry.requestImage(0, 0, 0).promise;
    const retryPixels = pixels(retried);
    retried.close();
    const a = await UrlTemplateImagerySource.create(client, { url: data.origin + '/shared/{z}/{x}/{y}.png' });
    const b = await UrlTemplateImagerySource.create(client, { url: data.origin + '/shared/{z}/{x}/{y}.png' });
    sources.push(a, b);
    const cancelledShared = a.requestImage(0, 0, 0);
    const survivingShared = b.requestImage(0, 0, 0);
    void cancelledShared.promise.catch(() => {});
    a.destroy();
    let sharedCancelled = 'unexpected success';
    try {
      await cancelledShared.promise;
    } catch (error) {
      sharedCancelled = error instanceof Error ? error.name : String(error);
    }
    const sharedBitmap = await survivingShared.promise;
    const sharedPixels = pixels(sharedBitmap);
    sharedBitmap.close();
    const slowSource = await UrlTemplateImagerySource.create(client, {
      url: data.origin + '/slow/{z}/{x}/{y}.png',
    });
    sources.push(slowSource);
    slow = slowSource.requestImage(0, 0, 0);
    scope.postMessage({ type: 'slowPending' });
    let cancelled = 'unexpected success';
    try {
      await slow.promise;
    } catch (error) {
      cancelled = error instanceof Error ? error.name : String(error);
    } finally {
      slow = undefined;
    }
    source.setUrl(data.origin + '/changed/{z}/{x}/{y}.png');
    const changed = await source.requestImage(0, 0, 0).promise;
    const changedPixels = pixels(changed);
    changed.close();
    for (const entry of sources) {
      entry.destroy();
    }
    const health = await client.fetch({ url: data.origin + '/health' }).promise;
    await frames(startFrame + 3);
    scheduler.stop();
    const validation = await backend.device.popErrorScope();
    scopeActive = false;
    if (validation !== null) {
      errors.push(validation.message);
    }
    return {
      decoded,
      retryPixels,
      sharedPixels,
      changedPixels,
      independent,
      survivingWidth,
      retries,
      sharedCancelled,
      cancelled,
      health,
      sourceStates: sources.map((entry) => entry.diagnostics),
      resources: client.diagnostics,
      submissions: backend.frameSubmissionSerial,
      startFrame,
      endFrame: scene.frameNumber,
      errors,
    };
  } finally {
    scheduler.destroy();
    tasks.destroy();
    for (const source of sources) {
      source.destroy();
    }
    client.destroy();
    worker.terminate();
    if (scopeActive) {
      const error = await backend.device.popErrorScope();
      if (error !== null) {
        errors.push(error.message);
      }
    }
    backend.destroy();
  }
}
/** Cancellation is an explicit host test action after observing the actual slow HTTP request. */
scope.onmessage = async (event): Promise<void> => {
  if ('type' in event.data) {
    slow?.cancel();
    return;
  }
  try {
    scope.postMessage({ type: 'result', result: await run(event.data) });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) });
  } finally {
    scope.close();
  }
};
