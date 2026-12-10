/// <reference types="@webgpu/types" />
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { ResourceRequestError } from '../../../src/shared/data/ResourceRequest.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { FrameScheduler } from '../../../src/render/runtime/FrameScheduler.js';
import { FrameTasksRuntime } from '../../../src/render/runtime/FrameTasksRuntime.js';
import { Scene } from '../../../src/render/scene/Scene.js';

interface TestScope {
  onmessage:
    ((event: MessageEvent<{ canvas: OffscreenCanvas; port: MessagePort; origin: string }>) => void) | null;
  postMessage(value: unknown): void;
  close(): void;
  requestAnimationFrame(callback: (time: number) => void): number;
  cancelAnimationFrame(handle: number): void;
}
const scope = self as unknown as TestScope;
/**
 * @param bitmap Actual decoded/received native image.
 * @returns Its independent RGBA pixels.
 */
function pixels(bitmap: ImageBitmap): number[] {
  const canvas = new OffscreenCanvas(2, 2);
  const context = canvas.getContext('2d')!;
  context.drawImage(bitmap, 0, 0);
  return [...context.getImageData(0, 0, 2, 2).data];
}

/**
 * @param data Direct port, transferred real canvas and HTTP origin.
 * @returns Native requests, ownership, publication and actual frame evidence.
 */
async function run(data: { canvas: OffscreenCanvas; port: MessagePort; origin: string }): Promise<unknown> {
  const client = await ResourceClient.connect(data.port, { publication: { maxPending: 2 } });
  const scene = new Scene([0, 0, 0, 1]);
  const backend = await WebGPUBackend.create(
    data.canvas,
    { width: 16, height: 16, clearColor: [0, 0, 0, 1] },
    scene.backgroundColor
  );
  const errors: string[] = [];
  const seen = new Set<number>();
  const replyWaiters = new Map<number, () => void>();
  const frameWaiters: { target: number; resolve: () => void }[] = [];
  /** Passive native-port observation lives only in this test; no polling or main-thread resource relay. */
  data.port.addEventListener('message', (event: MessageEvent) => {
    if (event.data.type === 'result') {
      seen.add(event.data.id);
      replyWaiters.get(event.data.id)?.();
      replyWaiters.delete(event.data.id);
    }
  });
  /** Await real native result delivery even when the public Promise is intentionally held for publication. */
  function reply(id: number): Promise<void> {
    if (seen.has(id)) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      replyWaiters.set(id, resolve);
    });
  }
  const tasks = new FrameTasksRuntime(scene, {
    /** Actual production task notification follows accepted submit; this test consumes it locally. */
    sendMainFrameSignal() {
      for (let i = frameWaiters.length - 1; i >= 0; i--) {
        if (scene.frameNumber >= frameWaiters[i]!.target) {
          frameWaiters[i]!.resolve();
          frameWaiters.splice(i, 1);
        }
      }
    },
  });
  tasks.setMainFrameTasks(true, 1);
  const scheduler = new FrameScheduler(
    new FramePipeline(backend, scene, tasks, client),
    {
      /** Surface a stopped real frame immediately through the native Worker error channel. */
      reportFrameError(error) {
        throw error;
      },
    },
    scope,
    240
  );
  /** Await production post-submit notifications, never query the Worker on an interval. */
  function frames(target: number): Promise<void> {
    if (scene.frameNumber >= target) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      frameWaiters.push({ target, resolve });
    });
  }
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
    scheduler.start();
    client.setFramePending(true);
    const first = client.image({ url: `${data.origin}/image`, flipY: true, skipColorSpaceConversion: true });
    const second = client.image({ url: `${data.origin}/image`, flipY: true, skipColorSpaceConversion: true });
    const third = client.image({ url: `${data.origin}/image`, flipY: true, skipColorSpaceConversion: true });
    await Promise.all([reply(first.id), reply(second.id)]);
    await frames(3);
    const held = {
      sent: client.diagnostics.sentRequests,
      pending: client.publications.diagnostics.pending,
      waiting: client.diagnostics.waitingPublishedIds,
      frames: scene.frameNumber,
    };
    client.setFramePending(false);
    const images = await Promise.all([first.promise, second.promise, third.promise]);
    const imagePixels = images.map(pixels);
    for (const image of images) {
      image.close();
    }
    const binary = (await client.fetch({ url: `${data.origin}/binary`, responseType: 'arraybuffer' })
      .promise) as ArrayBuffer;
    const json = await client.fetch({ url: `${data.origin}/json`, responseType: 'json' }).promise;
    const xml = (await client.fetch({ url: `${data.origin}/xml`, responseType: 'document' }).promise) as {
      documentElement: { nodeName: string };
    };
    const blob = (await client.fetch({ url: `${data.origin}/image`, responseType: 'blob' }).promise) as Blob;
    const beforeDecode = client.diagnostics.sentRequests;
    const local = await client.decodeImage(blob, { skipColorSpaceConversion: true }).promise;
    const localPixels = pixels(local);
    local.close();
    const nativeDecode = globalThis.createImageBitmap.bind(globalThis);
    const nativeClose = ImageBitmap.prototype.close;
    let decoded: ImageBitmap | undefined;
    let notifyDecoded!: () => void;
    let closes = 0;
    let cancelError: string | undefined;
    const decodedEvent = new Promise<void>((resolve) => {
      notifyDecoded = resolve;
    });
    /** Observe actual native creation; the returned object and decoding work remain unchanged. */
    globalThis.createImageBitmap = (async (
      source: ImageBitmapSource,
      options?: ImageBitmapOptions
    ): Promise<ImageBitmap> => {
      const image = await nativeDecode(source, options);
      decoded = image;
      notifyDecoded();
      return image;
    }) as typeof createImageBitmap;
    /** Count the real lifetime call without substituting the bitmap or its native close. */
    ImageBitmap.prototype.close = function (): void {
      if (this === decoded) {
        closes++;
      }
      nativeClose.call(this);
    };
    try {
      const cancelled = client.decodeImage(blob, {});
      cancelled.cancel();
      try {
        await cancelled.promise;
      } catch (error) {
        if (!(error instanceof Error)) {
          throw error;
        }
        cancelError = error.name;
      }
      await decodedEvent;
      for (let turn = 0; turn < 64 && closes === 0; turn++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    } finally {
      globalThis.createImageBitmap = nativeDecode;
      ImageBitmap.prototype.close = nativeClose;
    }
    const localCancellation = { error: cancelError, closes, width: decoded!.width, height: decoded!.height };
    const localRequestDelta = client.diagnostics.sentRequests - beforeDecode;
    let http: unknown;
    try {
      await client.fetch({ url: `${data.origin}/missing` }).promise;
    } catch (error) {
      if (!(error instanceof ResourceRequestError)) {
        throw error;
      }
      http = { statusCode: error.statusCode, response: error.response, etag: error.responseHeaders!.etag };
    }
    const slow = client.fetch({ url: `${data.origin}/slow` });
    /** Cancel a real network operation; this timer does not drive frames. */
    const cancellation = setTimeout(() => slow.cancel(), 100);
    let aborted: string | undefined;
    try {
      await slow.promise;
    } catch (error) {
      if (!(error instanceof Error)) {
        throw error;
      }
      aborted = error.name;
    } finally {
      clearTimeout(cancellation);
    }
    await reply(slow.id);
    await frames(scene.frameNumber + 3);
    scheduler.stop();
    const diagnostics = client.diagnostics;
    const validation = await backend.device.popErrorScope();
    scopeActive = false;
    if (validation !== null) {
      errors.push(validation.message);
    }
    return {
      adapter,
      held,
      imagePixels,
      binary: [...new Uint8Array(binary)],
      json,
      xml: xml.documentElement.nodeName,
      localPixels,
      localCancellation,
      localRequestDelta,
      http,
      aborted,
      diagnostics,
      submissions: backend.frameSubmissionSerial,
      frames: scene.frameNumber,
      errors,
    };
  } finally {
    scheduler.destroy();
    tasks.destroy();
    client.destroy();
    if (scopeActive) {
      const error = await backend.device.popErrorScope();
      if (error !== null) {
        errors.push(error.message);
      }
    }
    backend.destroy();
  }
}
/** Return actual native evidence or the concrete end-to-end failure. */
scope.onmessage = async (event): Promise<void> => {
  try {
    scope.postMessage({ type: 'result', result: await run(event.data) });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) });
  } finally {
    scope.close();
  }
};
