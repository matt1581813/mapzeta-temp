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
interface RequestPacket {
  type: string;
  id: number;
  operation: string;
}
const scope = self as unknown as TestScope;

/**
 * @param data Actual native port/canvas and controlled HTTP source.
 * @returns Real sharing, cancellation and ongoing GPU frame results.
 */
async function _run(data: Input): Promise<unknown> {
  const nativePost = data.port.postMessage.bind(data.port);
  const sent: RequestPacket[] = [];
  const received = new Set<number>();
  const waiters = new Map<number, () => void>();
  /** Observe native sends only; every packet and transferable still goes through the real port. */
  data.port.postMessage = (
    value: unknown,
    options: Transferable[] | StructuredSerializeOptions = []
  ): void => {
    sent.push(value as RequestPacket);
    if (Array.isArray(options)) {
      nativePost(value, options);
    } else {
      nativePost(value, options);
    }
  };
  /** Native completion notification for cancelled owners, which cannot be inferred from Promise rejection. */
  data.port.addEventListener('message', (event: MessageEvent) => {
    if (event.data.type === 'result') {
      received.add(event.data.id);
      waiters.get(event.data.id)?.();
      waiters.delete(event.data.id);
    }
  });
  /** Wait once for a real RESULT, without polling the Worker or driving frames. */
  function _reply(id: number): Promise<void> {
    if (received.has(id)) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      waiters.set(id, resolve);
    });
  }
  const client = await ResourceClient.connect(data.port);
  const scene = new Scene([0, 0, 0, 1]);
  const backend = await WebGPUBackend.create(
    data.canvas,
    { width: 16, height: 16, clearColor: [0, 0, 0, 1] },
    scene.backgroundColor
  );
  const errors: string[] = [];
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
    const base = { url: `${data.origin}/tile`, responseType: 'blob', shareKey: 'source-a/tile-1' };
    const first = client.fetch(base);
    const second = client.fetch(base);
    const [a, b] = (await Promise.all([first.promise, second.promise])) as Blob[];
    const blobs = {
      independent: a !== b,
      body: [await a!.text(), await b!.text()],
      type: [a!.type, b!.type],
    };
    const startCancel = sent.filter((packet) => packet.type === 'cancel').length;
    const controller = new AbortController();
    const survivor = { ...base, url: `${data.origin}/survivor`, shareKey: 'survivor' };
    const cancelled = client.fetch({ ...survivor, signal: controller.signal });
    const kept = client.fetch(survivor);
    controller.abort();
    let cancelledName = '';
    try {
      await cancelled.promise;
    } catch (error) {
      if (!(error instanceof Error)) {
        throw error;
      }
      cancelledName = error.name;
    }
    const keptText = await ((await kept.promise) as Blob).text();
    const singleCancellation = {
      error: cancelledName,
      survivor: keptText,
      nativeCancels: sent.filter((packet) => packet.type === 'cancel').length - startCancel,
    };
    const meta = {
      ...base,
      url: `${data.origin}/metadata`,
      shareKey: 'metadata',
      includeResponseMetadata: true,
    };
    const ma = client.fetch(meta);
    const mb = client.fetch(meta);
    const [av, bv] = (await Promise.all([ma.promise, mb.promise])) as {
      body: Blob;
      status: number;
      headers: Record<string, string>;
    }[];
    const metadata = {
      independent: av !== bv && av!.body !== bv!.body && av!.headers !== bv!.headers,
      body: [await av!.body.text(), await bv!.body.text()],
      status: av!.status,
      etag: bv!.headers.etag,
    };
    const slow = { ...base, url: `${data.origin}/abort`, shareKey: 'abort' };
    const sa = client.fetch(slow);
    const sb = client.fetch(slow);
    const oldId = sent.filter((packet) => packet.type === 'request').at(-1)!.id;
    /** Controlled native HTTP arrival barrier; this request only observes the fixture server, never generates a frame. */
    await fetch(`${data.origin}/abortStarted`);
    sa.cancel();
    sb.cancel();
    const cancelledBoth = await Promise.allSettled([sa.promise, sb.promise]);
    const creditWhileCancelled = client.diagnostics.remoteInFlight;
    const next = client.fetch(slow);
    const sendsBeforeResult = sent.filter((packet) => packet.type === 'request').length;
    await _reply(oldId);
    const freshText = await ((await next.promise) as Blob).text();
    const allCancellation = {
      errors: cancelledBoth.map((result) =>
        result.status === 'rejected' ? (result.reason as Error).name : 'unexpected success'
      ),
      creditWhileCancelled,
      sendsBeforeResult,
      nativeCancels: sent.filter((packet) => packet.type === 'cancel').length,
      fresh: freshText,
    };
    scheduler.stop();
    const diagnostics = client.diagnostics;
    const info = backend.adapterInfo;
    return {
      adapter: { vendor: info.vendor, architecture: info.architecture, description: info.description },
      blobs,
      singleCancellation,
      metadata,
      allCancellation,
      diagnostics,
      requestCount: sent.filter((packet) => packet.type === 'request').length,
      frames: scene.frameNumber,
      submissions: backend.frameSubmissionSerial,
      errors,
    };
  } finally {
    scheduler.destroy();
    tasks.destroy();
    client.destroy();
    backend.destroy();
  }
}
/** Return only final evidence or the concrete native failure to the page. */
scope.onmessage = async (event): Promise<void> => {
  try {
    scope.postMessage({ type: 'result', result: await _run(event.data) });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) });
  } finally {
    scope.close();
  }
};
