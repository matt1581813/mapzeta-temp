/// <reference types="@webgpu/types" />
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { FrameScheduler } from '../../../src/render/runtime/FrameScheduler.js';
import { FrameTasksRuntime } from '../../../src/render/runtime/FrameTasksRuntime.js';
import { Scene } from '../../../src/render/scene/Scene.js';
interface Input {
  canvas: OffscreenCanvas;
  port: MessagePort;
  origin: string;
}
interface TestScope {
  onmessage: ((event: MessageEvent<Input>) => void) | null;
  postMessage(value: unknown): void;
  close(): void;
  requestAnimationFrame(callback: (time: number) => void): number;
  cancelAnimationFrame(handle: number): void;
}
const scope = self as unknown as TestScope;
/**
 * @param bitmap Actual native decoded/cloned image.
 * @returns Real independent RGBA pixels.
 */
function _pixels(bitmap: ImageBitmap): number[] {
  const canvas = new OffscreenCanvas(2, 2);
  const context = canvas.getContext('2d')!;
  context.drawImage(bitmap, 0, 0);
  return [...context.getImageData(0, 0, 2, 2).data];
}

/**
 * @param data Actual native canvas/port and HTTP source.
 * @returns Shared native download/decode/clone/lifetime and actual frame results.
 */
async function _run(data: Input): Promise<unknown> {
  const remote: ImageBitmap[] = [];
  const local: ImageBitmap[] = [];
  const closes = new Map<ImageBitmap, number>();
  const errors: string[] = [];
  data.port.addEventListener('message', (event: MessageEvent) => {
    if (event.data.type === 'result' && event.data.operation === 'image' && event.data.success) {
      remote.push(event.data.result as ImageBitmap);
    }
  });
  const nativeDecode = globalThis.createImageBitmap.bind(globalThis);
  const nativeClose = ImageBitmap.prototype.close;
  let blobDecodes = 0;
  let bitmapClones = 0;
  let watchClone = false;
  let lateClone: ImageBitmap | undefined;
  let cloneSource: ImageBitmap | undefined;
  let notifyStart!: () => void;
  let notifyDone!: () => void;
  const cloneStart = new Promise<void>((resolve) => {
    notifyStart = resolve;
  });
  const cloneDone = new Promise<void>((resolve) => {
    notifyDone = resolve;
  });
  /** Observe native work without substituting its source, returned image or async completion. */
  globalThis.createImageBitmap = (async (
    source: ImageBitmapSource,
    options?: ImageBitmapOptions
  ): Promise<ImageBitmap> => {
    const watching = watchClone && source instanceof ImageBitmap;
    if (source instanceof Blob) {
      blobDecodes++;
    } else if (source instanceof ImageBitmap) {
      bitmapClones++;
    }
    const decoding = nativeDecode(source, options);
    if (watching) {
      watchClone = false;
      cloneSource = source as ImageBitmap;
      notifyStart();
    }
    const image = await decoding;
    if (source instanceof Blob) {
      local.push(image);
    }
    if (watching) {
      lateClone = image;
      notifyDone();
    }
    return image;
  }) as typeof createImageBitmap;
  /** Count actual native closes; normal lifetime effects still happen on the original object. */
  ImageBitmap.prototype.close = function (): void {
    closes.set(this, (closes.get(this) ?? 0) + 1);
    nativeClose.call(this);
  };
  const client = await ResourceClient.connect(data.port, { publication: { maxPending: 2 } });
  const scene = new Scene([0, 0, 0, 1]);
  const backend = await WebGPUBackend.create(
    data.canvas,
    { width: 16, height: 16, clearColor: [0, 0, 0, 1] },
    scene.backgroundColor
  );
  const tasks = new FrameTasksRuntime(scene, { sendMainFrameSignal() {} });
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
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  try {
    scheduler.start();
    const options = {
      url: `${data.origin}/image`,
      shareKey: 'source/tile',
      flipY: true,
      skipColorSpaceConversion: true,
    };
    const first = client.image(options);
    const second = client.image(options);
    const [a, b] = await Promise.all([first.promise, second.promise]);
    const remoteResult = {
      independent: a !== b,
      pixels: [_pixels(a!), _pixels(b!)],
      canonicalCloses: closes.get(remote[0]!) ?? 0,
      canonicalSize: [remote[0]!.width, remote[0]!.height],
      requests: client.diagnostics.sentRequests,
    };
    a!.close();
    b!.close();
    const blob = (await client.fetch({ url: `${data.origin}/image`, responseType: 'blob' }).promise) as Blob;
    const start = client.diagnostics.sentRequests;
    const beforeBlob = blobDecodes;
    const beforeClones = bitmapClones;
    const la = client.decodeImage(blob, { shareKey: 'local', skipColorSpaceConversion: true });
    const lb = client.decodeImage(blob.slice(), { shareKey: 'local', skipColorSpaceConversion: true });
    const [av, bv] = await Promise.all([la.promise, lb.promise]);
    const localResult = {
      independent: av !== bv,
      pixels: [_pixels(av!), _pixels(bv!)],
      blobDecodes: blobDecodes - beforeBlob,
      bitmapClones: bitmapClones - beforeClones,
      requests: client.diagnostics.sentRequests - start,
      canonicalCloses: closes.get(local[0]!) ?? 0,
    };
    av!.close();
    bv!.close();
    const normal = client.decodeImage(blob, { shareKey: 'flags', skipColorSpaceConversion: true });
    const flipped = client.decodeImage(blob, {
      shareKey: 'flags',
      flipY: true,
      skipColorSpaceConversion: true,
    });
    const [n, f] = await Promise.all([normal.promise, flipped.promise]);
    const flags = { pixels: [_pixels(n!), _pixels(f!)], canonicalCount: local.length - 1 };
    n!.close();
    f!.close();
    const cancelling = client.image({ ...options, url: `${data.origin}/cancelImage`, shareKey: 'cancel' });
    watchClone = true;
    await cloneStart;
    cancelling.cancel();
    let cancelled = '';
    try {
      await cancelling.promise;
    } catch (error) {
      if (!(error instanceof Error)) {
        throw error;
      }
      cancelled = error.name;
    }
    await cloneDone;
    await Promise.resolve();
    await Promise.resolve();
    await client.publications.drain();
    const cancellation = {
      error: cancelled,
      lateCloneCloses: closes.get(lateClone!) ?? 0,
      lateCloneSize: [lateClone!.width, lateClone!.height],
      canonicalCloses: closes.get(cloneSource!) ?? 0,
      canonicalSize: [cloneSource!.width, cloneSource!.height],
    };
    scheduler.stop();
    const info = backend.adapterInfo;
    return {
      adapter: { vendor: info.vendor, architecture: info.architecture, description: info.description },
      remote: remoteResult,
      local: localResult,
      flags,
      cancellation,
      blobDecodes,
      bitmapClones,
      diagnostics: client.diagnostics,
      frames: scene.frameNumber,
      submissions: backend.frameSubmissionSerial,
      errors,
    };
  } finally {
    scheduler.destroy();
    tasks.destroy();
    client.destroy();
    backend.destroy();
    globalThis.createImageBitmap = nativeDecode;
    ImageBitmap.prototype.close = nativeClose;
  }
}
/** Return actual evidence or the concrete source/Worker/native failure. */
scope.onmessage = async (event): Promise<void> => {
  try {
    scope.postMessage({ type: 'result', result: await _run(event.data) });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) });
  } finally {
    scope.close();
  }
};
