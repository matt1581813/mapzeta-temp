import assert from 'node:assert/strict';
import { afterEach, it, mock } from 'node:test';
import { ResourceWorkerRuntime } from '../../src/resource/ResourceWorkerRuntime.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../src/shared/protocol/ResourceProtocol.js';
import { readFile } from 'node:fs/promises';

interface BitmapBoundary {
  closes: number;
  close(): void;
}
interface Fixture {
  readonly runtime: ResourceWorkerRuntime;
  readonly peer: MessagePort;
  readonly port: MessagePort;
  next(): Promise<unknown>;
  readonly hostErrors: unknown[];
  readonly closing: Promise<void>;
  readonly closes: number;
}
const fixtures: Fixture[] = [];
const originalDecode = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
/** Close actual native channels and restore only native HTTP/bitmap seams. */
afterEach(() => {
  for (const f of fixtures) {
    f.runtime.destroy();
    f.peer.close();
  }
  fixtures.length = 0;
  mock.restoreAll();
  if (originalDecode === undefined) {
    Reflect.deleteProperty(globalThis, 'createImageBitmap');
  } else {
    Object.defineProperty(globalThis, 'createImageBitmap', originalDecode);
  }
});

/**
 * @param limit Native execution capacity.
 * @returns Real runtime on a native MessageChannel; only Worker close/reportError effects are captured.
 */
function fixture(limit = 1): Fixture {
  const channel = new MessageChannel();
  const messages: unknown[] = [];
  const waiting: ((value: unknown) => void)[] = [];
  const hostErrors: unknown[] = [];
  let closes = 0;
  let closed!: () => void;
  const closing = new Promise<void>((resolve) => {
    closed = resolve;
  });
  const runtime = new ResourceWorkerRuntime({
    close() {
      closes++;
      closed();
    },
    reportError(error) {
      hostErrors.push(error);
    },
  });
  channel.port1.onmessage = (event) => {
    const waiter = waiting.shift();
    if (waiter !== undefined) {
      waiter(event.data);
    } else {
      messages.push(event.data);
    }
  };
  /** Await actual port events; no runtime state polling or fake result protocol. */
  function next(): Promise<unknown> {
    return messages.length === 0
      ? new Promise((resolve) => {
          waiting.push(resolve);
        })
      : Promise.resolve(messages.shift());
  }
  const f = {
    runtime,
    peer: channel.port1,
    port: channel.port2,
    next,
    hostErrors,
    closing,
    get closes() {
      return closes;
    },
  };
  fixtures.push(f);
  runtime.initialize({
    type: 'initialize',
    version: RESOURCE_PROTOCOL_VERSION,
    port: channel.port2,
    maximumInFlight: limit,
  });
  return f;
}

/** Model CPU jobs release their native slot between discovery and preparation, and transfer aliased accessors once. */
it('transfers actual ellipsoid CPU vertices/source channels and detaches every native sender allocation', async () => {
  const f = fixture();
  await f.next();
  const post = f.port.postMessage.bind(f.port);
  let lengths: number[] = [];
  /** Observe real native transfer after execution; the producer and MessageChannel remain the production implementations. */
  mock.method(f.port, 'postMessage', (value: unknown, transfers: Transferable[] = []) => {
    post(value, transfers);
    lengths = transfers
      .filter((value): value is ArrayBuffer => value instanceof ArrayBuffer)
      .map((buffer) => buffer.byteLength);
  });
  f.peer.postMessage({
    type: 'request',
    version: RESOURCE_PROTOCOL_VERSION,
    id: 1,
    operation: 'ellipsoid',
    options: { x: 0, y: 0, level: 0 },
  });
  const reply = (await f.next()) as {
    success: boolean;
    result: {
      vertices: Float32Array;
      heights: Float32Array;
      webMercatorT: Float32Array;
      center: number[];
      skirtHeight: number;
    };
  };
  assert.equal(reply.success, true);
  assert.equal(reply.result.vertices.length, 1600);
  assert.ok(reply.result.vertices.every(Number.isFinite));
  assert.equal(reply.result.center[1], -6378137);
  assert.equal(reply.result.skirtHeight, 1000);
  assert.ok(reply.result.heights instanceof Float32Array);
  assert.equal(reply.result.heights.length, 320);
  assert.ok(reply.result.webMercatorT instanceof Float32Array);
  assert.equal(reply.result.webMercatorT.length, 320);
  assert.deepEqual(lengths, [0, 0, 0]);
  assert.equal(f.runtime.diagnostics.inFlight, 0);
  assert.deepEqual(f.hostErrors, []);
});

/** Model CPU jobs release their native slot between discovery and preparation, and transfer aliased accessors once. */
it('prepares real model metadata/geometry on the native channel and detaches each unique sender allocation', async () => {
  const f = fixture();
  await f.next();
  const document = JSON.parse(await readFile('tests/browser/gltfAsset/fixtures/Box.gltf', 'utf8'));
  const binary = Buffer.from(document.buffers[0].uri.split(',')[1], 'base64');
  document.buffers[0].uri = 'geometry.bin';
  document.meshes[0].primitives.push(structuredClone(document.meshes[0].primitives[0]));
  const source = new Blob([JSON.stringify(document)]);
  f.peer.postMessage({
    type: 'request',
    version: RESOURCE_PROTOCOL_VERSION,
    id: 1,
    operation: 'model',
    options: { source },
  });
  const discovery = (await f.next()) as {
    success: boolean;
    result: { kind: string; dependencies: unknown[] };
  };
  assert.equal(discovery.success, true);
  assert.deepEqual(discovery.result, {
    kind: 'dependencies',
    dependencies: [{ index: 0, uri: 'geometry.bin' }],
  });
  assert.equal(f.runtime.diagnostics.inFlight, 0);
  const post = f.port.postMessage.bind(f.port);
  let senderLengths: number[] = [];
  /** Observe the real transfer boundary after native postMessage, without substituting geometry preparation. */
  mock.method(f.port, 'postMessage', (value: unknown, transfers: Transferable[] = []) => {
    post(value, transfers);
    senderLengths = transfers
      .filter((value): value is ArrayBuffer => value instanceof ArrayBuffer)
      .map((buffer) => buffer.byteLength);
  });
  f.peer.postMessage({
    type: 'request',
    version: RESOURCE_PROTOCOL_VERSION,
    id: 2,
    operation: 'model',
    options: { source, buffers: [new Blob([binary])] },
  });
  const prepared = (await f.next()) as {
    success: boolean;
    result: {
      kind: string;
      asset: { geometries: { positions: Float32Array; indices: Uint16Array }[]; draws: unknown[] };
    };
  };
  assert.equal(prepared.success, true);
  assert.equal(prepared.result.kind, 'asset');
  assert.equal(prepared.result.asset.draws.length, 2);
  assert.equal(prepared.result.asset.geometries[0]!.positions.length, 72);
  assert.equal(
    prepared.result.asset.geometries[0]!.positions,
    prepared.result.asset.geometries[1]!.positions
  );
  assert.equal(prepared.result.asset.geometries[0]!.indices, prepared.result.asset.geometries[1]!.indices);
  assert.deepEqual(senderLengths, [0, 0, 0, 0]);
  assert.equal(f.runtime.diagnostics.inFlight, 0);
  assert.deepEqual(f.hostErrors, []);
});

/** Cancellation cannot replace real Blob completion with a fictitious free slot or start a late parse. */
it('retains model native credit through an uncancellable byte read and rejects cancellation before parsing', async () => {
  const f = fixture();
  await f.next();
  const read = Blob.prototype.arrayBuffer;
  let entered!: () => void;
  let release!: () => Promise<void>;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  /** Hold only the native byte-read effect; the eventual bytes still come from the original Blob API. */
  mock.method(Blob.prototype, 'arrayBuffer', function (this: Blob): Promise<ArrayBuffer> {
    const blob = this;
    entered();
    return new Promise<ArrayBuffer>((resolve, reject) => {
      release = async () => {
        try {
          resolve(await read.call(blob));
        } catch (error) {
          reject(error);
        }
      };
    });
  });
  f.peer.postMessage({
    type: 'request',
    version: RESOURCE_PROTOCOL_VERSION,
    id: 1,
    operation: 'model',
    options: { source: new Blob(['not valid JSON']) },
  });
  await started;
  f.peer.postMessage({ type: 'cancel', version: RESOURCE_PROTOCOL_VERSION, id: 1 });
  // Ordered port messages make the over-capacity response a causal barrier after cancellation was processed.
  f.peer.postMessage({
    type: 'request',
    version: RESOURCE_PROTOCOL_VERSION,
    id: 2,
    operation: 'fetch',
    options: { url: 'data:text/plain,blocked' },
  });
  const blocked = (await f.next()) as { id: number; error: { name: string } };
  assert.equal(blocked.id, 2);
  assert.equal(blocked.error.name, 'ResourceCapacityError');
  assert.equal(f.runtime.diagnostics.inFlight, 1);
  await release();
  const cancelled = (await f.next()) as { id: number; success: boolean; error: { name: string } };
  assert.equal(cancelled.id, 1);
  assert.equal(cancelled.success, false);
  assert.equal(cancelled.error.name, 'AbortError');
  assert.equal(f.runtime.diagnostics.inFlight, 0);
  assert.deepEqual(f.hostErrors, []);
});

/** Native request over-capacity and cancellation must preserve the actual execution slot until its task ends. */
it('bounds actual resource tasks and aborts the correct native controller', async () => {
  const f = fixture();
  const ready = (await f.next()) as { maximumInFlight: number };
  assert.equal(ready.maximumInFlight, 1);
  let started!: () => void;
  const starting = new Promise<void>((resolve) => {
    started = resolve;
  });
  mock.method(
    globalThis,
    'fetch',
    (_url: unknown, options?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        options!.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
          once: true,
        });
        started();
      })
  );
  f.peer.postMessage({
    type: 'request',
    version: RESOURCE_PROTOCOL_VERSION,
    id: 1,
    operation: 'fetch',
    options: { url: 'https://example.com/one' },
  });
  await starting;
  f.peer.postMessage({
    type: 'request',
    version: RESOURCE_PROTOCOL_VERSION,
    id: 2,
    operation: 'fetch',
    options: { url: 'https://example.com/two' },
  });
  const over = (await f.next()) as { id: number; success: boolean; error: { name: string } };
  assert.equal(over.id, 2);
  assert.equal(over.success, false);
  assert.equal(over.error.name, 'ResourceCapacityError');
  assert.equal(f.runtime.diagnostics.inFlight, 1);
  f.peer.postMessage({ type: 'cancel', version: RESOURCE_PROTOCOL_VERSION, id: 1 });
  const cancelled = (await f.next()) as { id: number; success: boolean; error: { name: string } };
  assert.equal(cancelled.id, 1);
  assert.equal(cancelled.success, false);
  assert.equal(cancelled.error.name, 'AbortError');
  assert.equal(f.runtime.diagnostics.inFlight, 0);
  assert.deepEqual(f.hostErrors, []);
});

/** Metadata body buffers use native transfer too; the service does not keep a second live ArrayBuffer. */
it('transfers real response buffers nested in metadata envelopes', async () => {
  const f = fixture();
  await f.next();
  const response = new Response(new Uint8Array([1, 2, 3]), { status: 200 });
  const read = response.arrayBuffer.bind(response);
  let source: ArrayBuffer | undefined;
  mock.method(response, 'arrayBuffer', async () => {
    source = await read();
    return source;
  });
  mock.method(globalThis, 'fetch', async () => response);
  f.peer.postMessage({
    type: 'request',
    version: RESOURCE_PROTOCOL_VERSION,
    id: 1,
    operation: 'fetch',
    options: { url: 'https://example.com/data', responseType: 'arraybuffer', includeResponseMetadata: true },
  });
  const result = (await f.next()) as { success: boolean; result: { body: ArrayBuffer; status: number } };
  assert.equal(result.success, true);
  assert.equal(result.result.status, 200);
  assert.deepEqual([...new Uint8Array(result.result.body)], [1, 2, 3]);
  assert.equal(source!.byteLength, 0);
  assert.equal(f.runtime.diagnostics.inFlight, 0);
});

/** Native image decode may finish after controller abort; explicit late cleanup must still run if the realm remains alive. */
it('closes an image produced after resource-owner destruction', async () => {
  const f = fixture();
  await f.next();
  let finish!: (value: BitmapBoundary) => void;
  let entered!: () => void;
  const decoding = new Promise<BitmapBoundary>((resolve) => {
    finish = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  Object.defineProperty(globalThis, 'createImageBitmap', {
    configurable: true,
    value: () => {
      entered();
      return decoding;
    },
  });
  mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array([1, 2])));
  f.peer.postMessage({
    type: 'request',
    version: RESOURCE_PROTOCOL_VERSION,
    id: 1,
    operation: 'image',
    options: {
      request: { url: 'https://example.com/image', responseType: 'blob' },
      bitmap: { imageOrientation: 'none', premultiplyAlpha: 'none', colorSpaceConversion: 'default' },
    },
  });
  await started;
  f.runtime.destroy();
  assert.equal(f.runtime.diagnostics.inFlight, 1);
  const image = {
    closes: 0,
    close() {
      this.closes++;
    },
  };
  finish(image);
  await Promise.resolve();
  assert.equal(image.closes, 1);
  assert.equal(f.runtime.diagnostics.inFlight, 0);
  assert.equal(f.closes, 1);
});

/** Real native send failures must close all work and remain observable through the original Worker error capability. */
it('reports a failed result and fault post before closing execution ownership', async () => {
  const f = fixture();
  await f.next();
  mock.method(globalThis, 'fetch', async () => new Response('ok'));
  mock.method(f.port, 'postMessage', () => {
    throw new Error('post failed');
  });
  f.peer.postMessage({
    type: 'request',
    version: RESOURCE_PROTOCOL_VERSION,
    id: 1,
    operation: 'fetch',
    options: { url: 'https://example.com/data' },
  });
  await f.closing;
  assert.equal(f.runtime.diagnostics.inFlight, 0);
  assert.equal(f.closes, 1);
  assert.equal((f.hostErrors[0] as Error).message, 'post failed');
});
