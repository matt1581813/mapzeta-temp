import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { ResourceRequestError } from '../../../src/shared/data/ResourceRequest.js';
import type { ResourcePort, ResourceOperation } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { Scene } from '../../../src/render/scene/Scene.js';
import { FrameTasksRuntime } from '../../../src/render/runtime/FrameTasksRuntime.js';

/** Native ImageBitmap lifetime boundary only; actual image decoding/transfer also runs in the browser gate. */
class Bitmap {
  width = 2;
  height = 2;
  closes = 0;
  close() {
    this.closes++;
    this.width = 0;
    this.height = 0;
  }
}
/** Native MessagePort effects only; no request, admission or publication logic lives in this test seam. */
class Port implements ResourcePort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  readonly sent: unknown[] = [];
  closed = 0;
  failPost = false;
  /** Native send can actually fail; capture the typed product packet for original request-count assertions. */
  postMessage(message: unknown): void {
    if (this.failPost) {
      throw new Error('closed port');
    }
    this.sent.push(message);
  }
  /** Native delivery is controlled without implementing a fake Worker algorithm. */
  emit(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent<unknown>);
  }
  start(): void {}
  close(): void {
    this.closed++;
  }
}
interface Timer {
  callback: () => void;
}
const originalBitmap = Object.getOwnPropertyDescriptor(globalThis, 'ImageBitmap');
const originalDecode = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
const clients: ResourceClient[] = [];
/** Restore only native global test seams and close every real client. */
afterEach(() => {
  for (const client of clients) {
    client.destroy();
  }
  clients.length = 0;
  mock.restoreAll();
  if (originalBitmap === undefined) {
    Reflect.deleteProperty(globalThis, 'ImageBitmap');
  } else {
    Object.defineProperty(globalThis, 'ImageBitmap', originalBitmap);
  }
  if (originalDecode === undefined) {
    Reflect.deleteProperty(globalThis, 'createImageBitmap');
  } else {
    Object.defineProperty(globalThis, 'createImageBitmap', originalDecode);
  }
});

/**
 * @param capacity Original publication admission limit.
 * @param network Native Worker request capacity.
 * @returns Actual client and controllable native boundaries.
 */
async function fixture(capacity = 2, network = 8, publicationOverrides: Record<string, unknown> = {}) {
  Object.defineProperty(globalThis, 'ImageBitmap', { configurable: true, writable: true, value: Bitmap });
  Object.defineProperty(globalThis, 'createImageBitmap', {
    configurable: true,
    writable: true,
    value: async () => new Bitmap(),
  });
  const port = new Port();
  const timers: Timer[] = [];
  const opening = ResourceClient.connect(port, {
    publication: {
      maxPending: capacity,
      now: () => 0,
      /** Native event-loop callback storage. */
      schedule(callback: () => void) {
        const timer = { callback };
        timers.push(timer);
        return timer;
      },
      /** Native timer cancellation. */
      cancel(timer: Timer) {
        const index = timers.indexOf(timer);
        if (index !== -1) {
          timers.splice(index, 1);
        }
      },
      ...publicationOverrides,
    },
  });
  port.emit({ type: 'ready', version: RESOURCE_PROTOCOL_VERSION, maximumInFlight: network });
  const client = await opening;
  clients.push(client);
  return { client, port, timers };
}
/** Observe all intentional teardown rejections, while cases still assert the original returned Promise. */
function watch<T>(operation: ResourceOperation<T>): ResourceOperation<T> {
  void operation.promise.catch(() => {});
  return operation;
}
/**
 * @returns Only native operation packet IDs, ignoring connection teardown.
 */
function ids(port: Port, type = 'request'): number[] {
  return (port.sent as { type: string; id: number }[])
    .filter((message) => message.type === type)
    .map((message) => message.id);
}
/**
 * @param f Native fixture.
 * @param operation Actual client operation.
 * @param value Native image/fetch output.
 * @returns Nothing; receiver owns protocol admission.
 */
function deliver(
  f: Awaited<ReturnType<typeof fixture>>,
  operation: ResourceOperation<unknown>,
  value: unknown,
  kind: 'image' | 'fetch' = 'image'
): void {
  f.port.emit({
    type: 'result',
    version: RESOURCE_PROTOCOL_VERSION,
    id: operation.id,
    operation: kind,
    success: true,
    ...(kind === 'image' ? { opaque: false } : {}),
    result: value,
  });
}
/**
 * @param f Native fixture.
 * @param operation Actual pending job.
 * @param message Native failure text.
 */
function fail(
  f: Awaited<ReturnType<typeof fixture>>,
  operation: ResourceOperation<unknown>,
  message: string
): void {
  f.port.emit({
    type: 'result',
    version: RESOURCE_PROTOCOL_VERSION,
    id: operation.id,
    operation: 'image',
    success: false,
    error: { name: 'Error', message },
  });
}
/** Run only product-scheduled native timers and Promise continuations, preserving the original bounded test budget. */
/** Successful local decodes also read the encoded header for opacity, which completes on a later turn than the native decode. */
async function localPublished(f: Awaited<ReturnType<typeof fixture>>, pending: number): Promise<void> {
  for (let turn = 0; turn < 64 && f.client.publications.diagnostics.pending < pending; turn++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(f.client.publications.diagnostics.pending, pending);
}
/** Waits the few turns a late local decode needs to finish its header read and native cleanup. */
async function lateClosed(bitmap: Bitmap): Promise<void> {
  for (let turn = 0; turn < 64 && bitmap.closes === 0; turn++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(bitmap.closes, 1);
}
async function drain(f: Awaited<ReturnType<typeof fixture>>): Promise<void> {
  for (let turn = 0; turn < 64 && f.timers.length > 0; turn++) {
    f.timers.shift()!.callback();
    await Promise.resolve();
    await Promise.resolve();
  }
}

describe('ResourceClient: original admission and publication behavior', () => {
  it('holds published operations beyond capacity unsent and admits FIFO', async () => {
    const f = await fixture(2);
    const operations = [0, 1, 2, 3].map(() => watch(f.client.image({ url: 'https://example.com/tile.png' })));
    assert.deepEqual(ids(f.port), [operations[0]!.id, operations[1]!.id]);
    assert.deepEqual(f.client.diagnostics.waitingPublishedIds, [operations[2]!.id, operations[3]!.id]);
    fail(f, operations[1]!, 'network');
    await drain(f);
    await assert.rejects(operations[1]!.promise, /network/);
    assert.deepEqual(ids(f.port), [operations[0]!.id, operations[1]!.id, operations[2]!.id]);
    assert.equal(f.client.diagnostics.admissionOutstanding, 2);
    assert.deepEqual(f.client.diagnostics.waitingPublishedIds, [operations[3]!.id]);
  });
  it('never delivers more results than the publication queue can hold', async () => {
    const f = await fixture(2);
    const operations = [0, 1, 2, 3, 4].map(() =>
      watch(f.client.image({ url: 'https://example.com/tile.png' }))
    );
    const delivered = new Set<number>();
    for (let round = 0; round < 8 && delivered.size < 5; round++) {
      for (const id of ids(f.port)) {
        if (!delivered.has(id)) {
          delivered.add(id);
          deliver(
            f,
            operations.find((item) => item.id === id)!,
            new Bitmap()
          );
        }
      }
      assert.ok(f.client.publications.diagnostics.pending <= 2);
      await drain(f);
    }
    const values = await Promise.all(operations.map((operation) => operation.promise));
    assert.equal(values.length, 5);
    for (const value of values) {
      value.close();
    }
    assert.equal(f.client.publications.diagnostics.rejected, 0);
    assert.equal(f.client.diagnostics.admissionOutstanding, 0);
    assert.deepEqual(f.client.diagnostics.waitingPublishedIds, []);
  });
  it('cancels a waiting operation locally without a child CANCEL or a slot', async () => {
    const f = await fixture(1);
    const first = watch(f.client.image({ url: 'https://example.com/a.png' }));
    const waiting = watch(f.client.image({ url: 'https://example.com/b.png' }));
    const next = watch(f.client.image({ url: 'https://example.com/c.png' }));
    waiting.cancel();
    await assert.rejects(waiting.promise, /aborted/);
    assert.deepEqual(ids(f.port, 'cancel'), []);
    assert.equal(f.client.diagnostics.admissionOutstanding, 1);
    assert.deepEqual(f.client.diagnostics.waitingPublishedIds, [next.id]);
    fail(f, first, 'done');
    await drain(f);
    await assert.rejects(first.promise);
    assert.deepEqual(ids(f.port), [first.id, next.id]);
  });
  it('settles a waiting operation when its AbortSignal aborts', async () => {
    const f = await fixture(1);
    watch(f.client.image({ url: 'https://example.com/first.png' }));
    const controller = new AbortController();
    const waiting = watch(f.client.image({ url: 'https://example.com/a.png', signal: controller.signal }));
    controller.abort();
    await assert.rejects(waiting.promise, /aborted/);
    assert.deepEqual(f.client.diagnostics.waitingPublishedIds, []);
    assert.equal(ids(f.port).length, 1);
  });
  it('does not hold ordinary fetches behind the publication admission queue', async () => {
    const f = await fixture(1);
    watch(f.client.image({ url: 'https://example.com/a.png' }));
    const fetching = watch(f.client.fetch({ url: 'https://example.com/b.bin', responseType: 'arraybuffer' }));
    assert.ok(ids(f.port).includes(fetching.id));
    assert.equal(f.client.diagnostics.admissionOutstanding, 1);
  });
  it('rejects waiting operations on destroy and resets admission', async () => {
    const f = await fixture(1);
    const first = watch(f.client.image({ url: 'https://example.com/a.png' }));
    const waiting = watch(f.client.image({ url: 'https://example.com/b.png' }));
    f.client.destroy();
    await assert.rejects(first.promise, /destroyed/);
    await assert.rejects(waiting.promise, /destroyed/);
    assert.equal(f.client.diagnostics.admissionOutstanding, 0);
    assert.deepEqual(f.client.diagnostics.waitingPublishedIds, []);
    assert.deepEqual(ids(f.port), [first.id]);
  });
  it('decodes locally without a child message but keeps admission and publication', async () => {
    const f = await fixture(1);
    const blob = new Blob(['native fixture']);
    const first = watch(f.client.decodeImage(blob, {}));
    const second = watch(f.client.decodeImage(blob, {}));
    assert.deepEqual(ids(f.port), []);
    assert.equal(f.client.diagnostics.admissionOutstanding, 1);
    assert.deepEqual(f.client.diagnostics.waitingPublishedIds, [second.id]);
    await localPublished(f, 1);
    await drain(f);
    const image = await first.promise;
    assert.equal(image.width, 2);
    image.close();
    await Promise.resolve();
    await drain(f);
    (await second.promise).close();
    assert.deepEqual(ids(f.port), []);
    assert.equal(f.client.diagnostics.admissionOutstanding, 0);
  });
  it('cancels a local decode without child CANCEL and closes the late bitmap', async () => {
    const f = await fixture(1);
    let finish!: (bitmap: Bitmap) => void;
    Object.defineProperty(globalThis, 'createImageBitmap', {
      configurable: true,
      value: () =>
        new Promise<Bitmap>((resolve) => {
          finish = resolve;
        }),
    });
    const operation = watch(f.client.decodeImage(new Blob(['native fixture']), {}));
    operation.cancel();
    await assert.rejects(operation.promise, /aborted/);
    const bitmap = new Bitmap();
    finish(bitmap);
    await lateClosed(bitmap);
    assert.deepEqual(ids(f.port, 'cancel'), []);
    assert.equal(f.client.diagnostics.admissionOutstanding, 0);
  });
  it('propagates local decode failure through the published-result path', async () => {
    const f = await fixture(1);
    Object.defineProperty(globalThis, 'createImageBitmap', {
      configurable: true,
      value: async () => {
        throw new Error('decode failed');
      },
    });
    const operation = watch(f.client.decodeImage(new Blob(['not an image']), {}));
    await Promise.resolve();
    assert.equal(f.client.publications.diagnostics.pending, 1);
    await drain(f);
    await assert.rejects(operation.promise, /decode failed/);
    assert.equal(f.client.diagnostics.admissionOutstanding, 0);
  });
  it('closes a local bitmap that finishes after the client is destroyed', async () => {
    const f = await fixture(1);
    let finish!: (bitmap: Bitmap) => void;
    Object.defineProperty(globalThis, 'createImageBitmap', {
      configurable: true,
      value: () =>
        new Promise<Bitmap>((resolve) => {
          finish = resolve;
        }),
    });
    const operation = watch(f.client.decodeImage(new Blob(['native fixture']), {}));
    f.client.destroy();
    await assert.rejects(operation.promise, /destroyed/);
    const image = new Bitmap();
    finish(image);
    await lateClosed(image);
    assert.equal(f.client.diagnostics.localInFlight, 0);
  });
  it('closes a queued local bitmap when destroyed before publication', async () => {
    const f = await fixture(1);
    const image = new Bitmap();
    Object.defineProperty(globalThis, 'createImageBitmap', { configurable: true, value: async () => image });
    const operation = watch(f.client.decodeImage(new Blob(['native fixture']), {}));
    await localPublished(f, 1);
    f.client.destroy();
    await assert.rejects(operation.promise, /destroyed/);
    assert.equal(image.closes, 1);
  });
  it('defers an Image Worker result until the render gate opens', async () => {
    const f = await fixture();
    const operation = watch(f.client.image({ url: 'https://example.com/tile.png' }));
    let settled = false;
    void operation.promise.then(() => {
      settled = true;
    });
    f.client.setFramePending(true);
    const image = new Bitmap();
    deliver(f, operation, image);
    assert.equal(settled, false);
    assert.equal(f.client.publications.diagnostics.pending, 1);
    assert.equal(f.timers.length, 0);
    f.client.setFramePending(false);
    assert.equal(f.timers.length, 1);
    await drain(f);
    assert.equal(await operation.promise, image);
    assert.equal(image.closes, 0);
    image.close();
  });
  it('forwards the actual successful and failed frame boundaries', async () => {
    const f = await fixture();
    const scene = new Scene([0, 0, 0, 1]);
    const tasks = new FrameTasksRuntime(scene, { sendMainFrameSignal() {} });
    const end = mock.method(f.client.publications, 'endFrame');
    const backend = { draw() {} };
    const pipeline = new FramePipeline(backend, scene, tasks, f.client);
    pipeline.render(0);
    mock.method(backend, 'draw', () => {
      throw new Error('submit failed');
    });
    assert.throws(() => pipeline.render(1), /submit failed/);
    assert.deepEqual(
      end.mock.calls.map((call) => call.arguments),
      [[true], [false]]
    );
    assert.equal(scene.frameNumber, 1);
    tasks.destroy();
  });
});

describe('ResourceClient: actual credit, ownership and protocol failure', () => {
  it('keeps remote capacity until cancellation actually completes', async () => {
    const f = await fixture(2, 1);
    const first = watch(f.client.fetch({ url: 'https://example.com/a' }));
    const second = watch(f.client.fetch({ url: 'https://example.com/b' }));
    first.cancel();
    await assert.rejects(first.promise, /aborted/);
    assert.deepEqual(ids(f.port), [first.id]);
    assert.equal(f.client.diagnostics.remoteInFlight, 1);
    f.port.emit({
      type: 'result',
      version: RESOURCE_PROTOCOL_VERSION,
      id: first.id,
      operation: 'fetch',
      success: false,
      error: { name: 'AbortError', message: 'aborted' },
    });
    assert.deepEqual(ids(f.port), [first.id, second.id]);
    deliver(f, second, 'ok', 'fetch');
    assert.equal(await second.promise, 'ok');
  });
  it('retains publication admission for a cancelled queued result', async () => {
    const f = await fixture(1);
    const first = watch(f.client.image({ url: 'https://example.com/a' }));
    const image = new Bitmap();
    f.client.setFramePending(true);
    deliver(f, first, image);
    first.cancel();
    await assert.rejects(first.promise, /aborted/);
    assert.equal(image.closes, 1);
    const second = watch(f.client.image({ url: 'https://example.com/b' }));
    assert.deepEqual(ids(f.port), [first.id]);
    f.client.setFramePending(false);
    await drain(f);
    assert.deepEqual(ids(f.port), [first.id, second.id]);
    assert.equal(image.closes, 1);
    assert.equal(f.client.publications.diagnostics.rejected, 0);
  });
  it('closes duplicate images without replacing the first result owner', async () => {
    const f = await fixture(1);
    const operation = watch(f.client.image({ url: 'https://example.com/a' }));
    const first = new Bitmap();
    const duplicate = new Bitmap();
    deliver(f, operation, first);
    deliver(f, operation, duplicate);
    assert.equal(duplicate.closes, 1);
    await drain(f);
    assert.equal(await operation.promise, first);
    assert.equal(first.closes, 0);
    first.close();
  });
  it('treats failed cancellation posts as connection failure', async () => {
    const f = await fixture();
    const first = watch(f.client.fetch({ url: 'https://example.com/a' }));
    const second = watch(f.client.fetch({ url: 'https://example.com/b' }));
    f.port.failPost = true;
    first.cancel();
    await assert.rejects(first.promise, /aborted/);
    await assert.rejects(second.promise, /closed port/);
    assert.equal(f.client.active, false);
    assert.equal(f.client.diagnostics.pending, 0);
  });
  it('captures request data and retains HTTP failure facts', async () => {
    const f = await fixture();
    const headers = { X: 'before' };
    const operation = watch(f.client.fetch({ url: 'https://example.com/a', headers }));
    headers.X = 'after';
    const packet = (f.port.sent as { type: string; options?: { headers?: unknown } }[]).find(
      (packet) => packet.type === 'request'
    )!;
    assert.deepEqual(packet.options!.headers, { X: 'before' });
    f.port.emit({
      type: 'result',
      version: RESOURCE_PROTOCOL_VERSION,
      id: operation.id,
      operation: 'fetch',
      success: false,
      error: {
        name: 'ResourceRequestError',
        message: 'HTTP 404',
        statusCode: 404,
        response: 'missing',
        responseHeaders: { etag: '"missing"' },
        stack: 'worker stack',
      },
    });
    await assert.rejects(operation.promise, (error: unknown) => {
      assert.ok(error instanceof ResourceRequestError);
      assert.equal(error.statusCode, 404);
      assert.equal(error.response, 'missing');
      assert.equal(error.responseHeaders!.etag, '"missing"');
      assert.equal(error.stack, 'worker stack');
      return true;
    });
  });
  it('sends XML as text and parses the receiving Scene-local result', async () => {
    const f = await fixture();
    const operation = watch(f.client.fetch({ url: 'https://example.com/a.xml', responseType: 'document' }));
    const packet = (f.port.sent as { type: string; options?: { responseType: string } }[]).find(
      (packet) => packet.type === 'request'
    )!;
    assert.equal(packet.options!.responseType, 'text');
    deliver(f, operation, '<root />', 'fetch');
    const value = (await operation.promise) as { documentElement: { nodeName: string } };
    assert.equal(value.documentElement.nodeName, 'root');
  });
  it('rejects malformed replies and all pending owners', async () => {
    const f = await fixture();
    const operation = watch(f.client.fetch({ url: 'https://example.com/a' }));
    f.port.emit({
      type: 'result',
      version: 0,
      id: operation.id,
      operation: 'fetch',
      success: true,
      result: 'bad',
    });
    await assert.rejects(operation.promise, /version/);
    assert.equal(f.client.active, false);
    assert.equal(f.client.diagnostics.pending, 0);
  });
  it('transfers a real ArrayBuffer over a native MessageChannel', async () => {
    const channel = new MessageChannel();
    const connecting = ResourceClient.connect(channel.port1);
    channel.port2.postMessage({ type: 'ready', version: RESOURCE_PROTOCOL_VERSION, maximumInFlight: 1 });
    const client = await connecting;
    clients.push(client);
    let sent: ArrayBuffer | undefined;
    channel.port2.onmessage = (event) => {
      if (event.data.type === 'request') {
        sent = new Uint8Array([1, 2, 3]).buffer;
        channel.port2.postMessage(
          {
            type: 'result',
            version: RESOURCE_PROTOCOL_VERSION,
            id: event.data.id,
            operation: 'fetch',
            success: true,
            result: sent,
          },
          [sent]
        );
      }
    };
    const value = await client.fetch({ url: 'https://example.com/data', responseType: 'arraybuffer' })
      .promise;
    assert.ok(value instanceof ArrayBuffer);
    assert.deepEqual([...new Uint8Array(value)], [1, 2, 3]);
    assert.equal(sent!.byteLength, 0);
    client.destroy();
    channel.port2.close();
  });
  it('snapshots mutable byte bodies before waiting and keeps caller bytes owned', async () => {
    const f = await fixture(2, 1);
    const first = watch(f.client.fetch({ url: 'https://example.com/a' }));
    const bytes = new Uint8Array([1, 2, 3]);
    const second = watch(f.client.fetch({ url: 'https://example.com/b', method: 'POST', body: bytes }));
    bytes[0] = 9;
    deliver(f, first, 'ok', 'fetch');
    await first.promise;
    const packet = (f.port.sent as { id: number; options?: { body: Blob } }[]).find(
      (packet) => packet.id === second.id
    )!;
    assert.deepEqual([...new Uint8Array(await packet.options!.body.arrayBuffer())], [1, 2, 3]);
    assert.equal(bytes.byteLength, 3);
    assert.equal(bytes[0], 9);
  });
  it('settles local decode owners if the native publication scheduler fails', async () => {
    const f = await fixture(1, 8, {
      schedule() {
        throw new Error('publication scheduling failed');
      },
    });
    const operation = watch(f.client.decodeImage(new Blob(['native fixture']), {}));
    await assert.rejects(operation.promise, /publication scheduling failed/);
    assert.equal(f.client.active, false);
    assert.equal(f.client.diagnostics.pending, 0);
  });
  it('bounds all queued owners and keeps cancellation from bypassing the total budget', async () => {
    const port = new Port();
    const opening = ResourceClient.connect(port, { maximumRequests: 1 });
    port.emit({ type: 'ready', version: RESOURCE_PROTOCOL_VERSION, maximumInFlight: 1 });
    const client = await opening;
    clients.push(client);
    const first = watch(client.fetch({ url: 'https://example.com/a' }));
    assert.throws(() => client.fetch({ url: 'https://example.com/b' }), { name: 'ResourceCapacityError' });
    first.cancel();
    await assert.rejects(first.promise, /aborted/);
    assert.throws(() => client.fetch({ url: 'https://example.com/c' }), { name: 'ResourceCapacityError' });
    port.emit({
      type: 'result',
      version: RESOURCE_PROTOCOL_VERSION,
      id: first.id,
      operation: 'fetch',
      success: false,
      error: { name: 'AbortError', message: 'aborted' },
    });
    const next = watch(client.fetch({ url: 'https://example.com/d' }));
    port.emit({
      type: 'result',
      version: RESOURCE_PROTOCOL_VERSION,
      id: next.id,
      operation: 'fetch',
      success: true,
      result: 'ok',
    });
    assert.equal(await next.promise, 'ok');
    assert.equal(client.diagnostics.pending, 0);
  });
  it('publishes preparePages directly without queuing in PublicationQueue', async () => {
    const f = await fixture();
    f.client.setFramePending(true);
    const operation = watch(
      f.client.requestNativeStream({
        action: 'preparePages',
        pages: [{ action: 'page', key: 'k1', pageIndex: 1, url: 'https://example.com/detail.bin' }],
      })
    );
    f.port.emit({
      type: 'result',
      version: RESOURCE_PROTOCOL_VERSION,
      id: operation.id,
      operation: 'nativeStream',
      success: true,
      result: {
        kind: 'preparedPages',
        rows: [{ kind: 'pageError', message: 'missing' }],
      },
    });
    assert.equal(f.client.publications.diagnostics.pending, 0);
    const result = await operation.promise;
    assert.equal(result.kind, 'preparedPages');
  });
  it('publishes mzttFine directly without queuing in PublicationQueue and invokes onReceive on reply', async () => {
    const f = await fixture();
    f.client.setFramePending(true);
    let received = 0;
    const operation = watch(
      f.client.requestMzttFine(
        {
          tile: { url: 'https://example.com/tile.mztt', byteLength: 4096 },
          catalog: {
            url: 'https://example.com/routes.mzct',
            byteLength: 1024,
            sha256: 'a'.repeat(64),
          },
          row: 0,
          key: 'fine-key',
        },
        new AbortController().signal,
        () => {
          received++;
        }
      )
    );
    f.port.emit({
      type: 'result',
      version: RESOURCE_PROTOCOL_VERSION,
      id: operation.id,
      operation: 'mzttFine',
      success: true,
      result: { kind: 'closed', key: 'fine-key' },
    });
    assert.equal(received, 1);
    assert.equal(f.client.publications.diagnostics.pending, 0);
    assert.deepEqual(await operation.promise, { kind: 'closed', key: 'fine-key' });
    assert.equal(received, 1);
  });
});
