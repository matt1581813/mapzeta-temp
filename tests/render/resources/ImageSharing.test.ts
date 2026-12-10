import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { ResourceOperation, ResourcePort } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';

/** Native image lifetime seam; browser acceptance uses actual native images and pixel reads. */
class Bitmap {
  width = 2;
  height = 2;
  closes = 0;
  constructor(readonly source: unknown = undefined) {}
  close(): void {
    this.closes++;
    this.width = 0;
    this.height = 0;
  }
}
interface Packet {
  type: string;
  id: number;
  operation: 'fetch' | 'image';
  options: unknown;
}
/** Only native port effects are controlled; no sharing, cancellation or queue algorithm is mocked. */
class Port implements ResourcePort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  readonly sent: Packet[] = [];
  postMessage(value: unknown): void {
    this.sent.push(value as Packet);
  }
  emit(value: unknown): void {
    this.onmessage?.({ data: value } as MessageEvent<unknown>);
  }
  start(): void {}
  close(): void {}
}
interface Fixture {
  client: ResourceClient;
  port: Port;
  timers: (() => void)[];
  calls: unknown[];
}
const originalBitmap = Object.getOwnPropertyDescriptor(globalThis, 'ImageBitmap');
const originalDecode = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
const clients: ResourceClient[] = [];
/** Restore native seams and teardown actual product clients after every assertion group. */
afterEach(() => {
  for (const client of clients) {
    client.destroy();
  }
  clients.length = 0;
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
 * @param capacity Actual publication/native-local admission.
 * @param maximum Total logical/native-record bound.
 * @returns Real client and controlled native effects.
 */
async function _fixture(capacity = 4, maximum = 16): Promise<Fixture> {
  const port = new Port();
  const timers: (() => void)[] = [];
  const calls: unknown[] = [];
  Object.defineProperty(globalThis, 'ImageBitmap', { configurable: true, writable: true, value: Bitmap });
  Object.defineProperty(globalThis, 'createImageBitmap', {
    configurable: true,
    writable: true,
    value: async (source: unknown) => {
      calls.push(source);
      return new Bitmap(source);
    },
  });
  const opening = ResourceClient.connect(port, {
    maximumRequests: maximum,
    publication: {
      maxPending: capacity,
      now: () => 0,
      schedule(callback: () => void) {
        timers.push(callback);
        return callback;
      },
      cancel(callback: () => void) {
        const index = timers.indexOf(callback);
        if (index !== -1) {
          timers.splice(index, 1);
        }
      },
    },
  });
  port.emit({ type: 'ready', version: RESOURCE_PROTOCOL_VERSION, maximumInFlight: 8 });
  const client = await opening;
  clients.push(client);
  return { client, port, timers, calls };
}
/** Observe teardown rejection without changing the operation under test. */
function _watch<T>(operation: ResourceOperation<T>): ResourceOperation<T> {
  void operation.promise.catch(() => {});
  return operation;
}
/**
 * @returns Only actual child work, excluding cancels/teardown.
 */
function _requests(f: Fixture): Packet[] {
  return f.port.sent.filter((packet) => packet.type === 'request');
}
/**
 * @param f Native port fixture.
 * @param image Actual native image seam result.
 * @param index Actual child request ordinal.
 */
function _image(f: Fixture, image: Bitmap, index = 0): void {
  const packet = _requests(f)[index]!;
  f.port.emit({
    type: 'result',
    version: RESOURCE_PROTOCOL_VERSION,
    id: packet.id,
    operation: 'image',
    success: true,
    opaque: false,
    result: image,
  });
}
/** Run only native timers scheduled by the product plus bounded Promise continuations. */
async function _drain(f: Fixture): Promise<void> {
  for (let i = 0; i < 48; i++) {
    f.timers.shift()?.();
    await Promise.resolve();
    await Promise.resolve();
  }
}
/** Supply a controlled native decoding/clone completion, preserving real product lifetime decisions. */
function _deferredDecode(): { sources: unknown[]; finish: (image: Bitmap) => void } {
  const sources: unknown[] = [];
  let finish!: (image: Bitmap) => void;
  Object.defineProperty(globalThis, 'createImageBitmap', {
    configurable: true,
    writable: true,
    value: (source: unknown) => {
      sources.push(source);
      return new Promise<Bitmap>((resolve) => {
        finish = resolve;
      });
    },
  });
  return {
    sources,
    finish(image) {
      finish(image);
    },
  };
}

describe('ImageSharing: original canonical/independent-clone behavior and native lifetime', () => {
  it('decodes one canonical bitmap and creates an independent native clone per local subscriber', async () => {
    const f = await _fixture();
    const blob = new Blob(['one']);
    const options = {
      shareKey: 'source/tile',
      flipY: false,
      premultiplyAlpha: false,
      skipColorSpaceConversion: false,
    };
    const first = _watch(f.client.decodeImage(blob, options));
    const second = _watch(f.client.decodeImage(blob.slice(), options));
    await _drain(f);
    const [a, b] = (await Promise.all([first.promise, second.promise])) as unknown as Bitmap[];
    assert.equal(_requests(f).length, 0);
    assert.equal(f.calls.filter((source) => source instanceof Blob).length, 1);
    assert.equal(f.calls.filter((source) => source instanceof Bitmap).length, 2);
    assert.notEqual(a, b);
    assert.equal(a!.source, b!.source);
    const canonical = a!.source as Bitmap;
    assert.equal(canonical.closes, 1);
    assert.equal(a!.closes, 0);
    assert.equal(b!.closes, 0);
    a!.close();
    b!.close();
  });
  it('keeps different keys, Blob/image/decode operations and decode flags independent', async () => {
    const f = await _fixture();
    const url = 'https://example.com/tile';
    const fetching = _watch(f.client.fetch({ url, responseType: 'blob', shareKey: 'a' }));
    const remote = _watch(f.client.image({ url, shareKey: 'a' }));
    const first = _watch(f.client.decodeImage(new Blob(['a']), { shareKey: 'a' }));
    const second = _watch(f.client.decodeImage(new Blob(['a']), { shareKey: 'a', flipY: true }));
    const third = _watch(f.client.decodeImage(new Blob(['b']), { shareKey: 'b' }));
    assert.equal(_requests(f).length, 2);
    const packet = _requests(f)[0]!;
    f.port.emit({
      type: 'result',
      version: RESOURCE_PROTOCOL_VERSION,
      id: packet.id,
      operation: 'fetch',
      success: true,
      result: new Blob(['a']),
    });
    _image(f, new Bitmap(), 1);
    await _drain(f);
    const values = await Promise.all([
      fetching.promise,
      remote.promise,
      first.promise,
      second.promise,
      third.promise,
    ]);
    for (const value of values) {
      if (value instanceof Bitmap) {
        value.close();
      }
    }
    assert.equal(f.calls.filter((source) => source instanceof Blob).length, 3);
  });
  it('shares remote IMAGE once and never sends the Scene-local share key', async () => {
    const f = await _fixture();
    const options = { url: 'https://example.com/tile', shareKey: 'tile', flipY: true };
    const first = _watch(f.client.image(options));
    const second = _watch(f.client.image(options));
    const canonical = new Bitmap();
    assert.equal(_requests(f).length, 1);
    const request = _requests(f)[0]!.options as { request: object; bitmap: object };
    assert.equal(Object.hasOwn(request.request, 'shareKey'), false);
    assert.equal(Object.hasOwn(request, 'shareKey'), false);
    _image(f, canonical);
    await _drain(f);
    const images = (await Promise.all([first.promise, second.promise])) as unknown as Bitmap[];
    assert.equal(f.calls.length, 2);
    assert.ok(f.calls.every((source) => source === canonical));
    assert.equal(canonical.closes, 1);
    for (const image of images) {
      image.close();
    }
  });
  it('separates all native decode flags without serializing request keys', async () => {
    const f = await _fixture();
    const blob = new Blob(['one']);
    const base = { shareKey: 'same' };
    const original = JSON.stringify;
    let operations: ResourceOperation<ImageBitmap>[] = [];
    try {
      JSON.stringify = () => {
        throw new Error('no JSON key');
      };
      operations = [
        base,
        { ...base, flipY: true },
        { ...base, premultiplyAlpha: true },
        { ...base, skipColorSpaceConversion: true },
      ].map((options) => _watch(f.client.decodeImage(blob, options)));
    } finally {
      JSON.stringify = original;
    }
    await _drain(f);
    for (const image of await Promise.all(operations.map((operation) => operation.promise))) {
      image.close();
    }
    assert.equal(f.calls.filter((source) => source instanceof Blob).length, 4);
  });
  it('cancels one subscriber without cancelling canonical work or cloning for the cancelled caller', async () => {
    const f = await _fixture();
    const options = { url: 'https://example.com/tile', shareKey: 'tile' };
    const first = _watch(f.client.image(options));
    const second = _watch(f.client.image(options));
    first.cancel();
    await assert.rejects(first.promise, { name: 'AbortError' });
    assert.equal(f.port.sent.filter((packet) => packet.type === 'cancel').length, 0);
    const canonical = new Bitmap();
    _image(f, canonical);
    await _drain(f);
    (await second.promise).close();
    assert.equal(f.calls.length, 1);
    assert.equal(canonical.closes, 1);
  });
  it('cancels canonical once when everyone leaves and closes its late image once', async () => {
    const f = await _fixture();
    const options = { url: 'https://example.com/tile', shareKey: 'tile' };
    const first = _watch(f.client.image(options));
    const second = _watch(f.client.image(options));
    first.cancel();
    second.cancel();
    await Promise.all([assert.rejects(first.promise), assert.rejects(second.promise)]);
    assert.equal(f.port.sent.filter((packet) => packet.type === 'cancel').length, 1);
    assert.equal(f.client.diagnostics.remoteInFlight, 1);
    const canonical = new Bitmap();
    _image(f, canonical);
    await _drain(f);
    assert.equal(canonical.closes, 1);
    assert.equal(f.calls.length, 0);
    assert.equal(f.client.diagnostics.remoteInFlight, 0);
  });
  it('pins canonical through a cancelled native clone and closes the late clone exactly once', async () => {
    const f = await _fixture();
    const decode = _deferredDecode();
    const operation = _watch(f.client.image({ url: 'https://example.com/tile', shareKey: 'tile' }));
    const canonical = new Bitmap();
    _image(f, canonical);
    await _drain(f);
    assert.deepEqual(decode.sources, [canonical]);
    operation.cancel();
    await assert.rejects(operation.promise, { name: 'AbortError' });
    await _drain(f);
    assert.equal(canonical.closes, 0);
    assert.equal(f.client.diagnostics.localInFlight, 1);
    const late = new Bitmap();
    decode.finish(late);
    await _drain(f);
    assert.equal(late.closes, 1);
    assert.equal(canonical.closes, 1);
    assert.equal(f.client.diagnostics.localInFlight, 0);
    assert.equal(f.client.diagnostics.ownedRequests, 0);
  });
  it('keeps an active clone source pinned across Scene destruction until native completion', async () => {
    const f = await _fixture();
    const decode = _deferredDecode();
    const operation = _watch(f.client.image({ url: 'https://example.com/tile', shareKey: 'tile' }));
    const canonical = new Bitmap();
    _image(f, canonical);
    await _drain(f);
    f.client.destroy(new Error('scene ended'));
    await assert.rejects(operation.promise, /scene ended/);
    await _drain(f);
    assert.equal(canonical.closes, 0);
    const late = new Bitmap();
    decode.finish(late);
    await _drain(f);
    assert.equal(late.closes, 1);
    assert.equal(canonical.closes, 1);
    assert.equal(f.client.diagnostics.localInFlight, 0);
  });
  it('bounds clone admission, cancels a queued clone and never starts it', async () => {
    const f = await _fixture(1);
    const decode = _deferredDecode();
    const options = { url: 'https://example.com/tile', shareKey: 'tile' };
    const first = _watch(f.client.image(options));
    const second = _watch(f.client.image(options));
    const canonical = new Bitmap();
    _image(f, canonical);
    await _drain(f);
    assert.equal(decode.sources.length, 1);
    assert.equal(f.client.diagnostics.admissionOutstanding, 1);
    assert.equal(f.client.diagnostics.waitingPublishedIds.length, 1);
    second.cancel();
    await assert.rejects(second.promise);
    await _drain(f);
    assert.equal(canonical.closes, 0);
    decode.finish(new Bitmap());
    await _drain(f);
    (await first.promise).close();
    assert.equal(decode.sources.length, 1);
    assert.equal(canonical.closes, 1);
    assert.equal(f.client.diagnostics.admissionOutstanding, 0);
  });
  it('does not begin clones while canonical publication is gated', async () => {
    const f = await _fixture(1);
    const options = { url: 'https://example.com/tile', shareKey: 'tile' };
    const first = _watch(f.client.image(options));
    const second = _watch(f.client.image(options));
    f.client.setFramePending(true);
    const canonical = new Bitmap();
    _image(f, canonical);
    await _drain(f);
    assert.equal(f.calls.length, 0);
    assert.equal(f.client.publications.diagnostics.pending, 1);
    f.client.setFramePending(false);
    await _drain(f);
    for (const image of await Promise.all([first.promise, second.promise])) {
      image.close();
    }
    assert.equal(canonical.closes, 1);
    assert.equal(f.client.publications.diagnostics.rejected, 0);
  });
  it('bounds shared image callers in the same logical budget as Blob and ordinary requests', async () => {
    const f = await _fixture(4, 2);
    const options = { url: 'https://example.com/tile', shareKey: 'tile' };
    const first = _watch(f.client.image(options));
    const second = _watch(f.client.image(options));
    assert.equal(_requests(f).length, 1);
    assert.throws(() => f.client.image(options), { name: 'ResourceCapacityError' });
    assert.throws(
      () => f.client.fetch({ url: 'https://example.com/blob', shareKey: 'blob', responseType: 'blob' }),
      { name: 'ResourceCapacityError' }
    );
    _image(f, new Bitmap());
    await _drain(f);
    for (const image of await Promise.all([first.promise, second.promise])) {
      image.close();
    }
    assert.equal(f.client.diagnostics.ownedRequests, 0);
    assert.equal(f.client.diagnostics.pending, 0);
  });
  it('isolates clone failure while releasing canonical after the remaining native clone completes', async () => {
    const f = await _fixture();
    const options = { url: 'https://example.com/tile', shareKey: 'tile' };
    const first = _watch(f.client.image(options));
    const second = _watch(f.client.image(options));
    const canonical = new Bitmap();
    let calls = 0;
    Object.defineProperty(globalThis, 'createImageBitmap', {
      configurable: true,
      writable: true,
      value: async (source: unknown) => {
        if (++calls === 1) {
          throw new Error('native clone failed');
        }
        return new Bitmap(source);
      },
    });
    _image(f, canonical);
    await _drain(f);
    await assert.rejects(first.promise, /native clone failed/);
    (await second.promise).close();
    assert.equal(canonical.closes, 1);
    assert.equal(f.client.diagnostics.ownedRequests, 0);
  });
  it('allows a late subscriber to clone a still-owned ready canonical and cleans all records', async () => {
    const f = await _fixture(1);
    const decode = _deferredDecode();
    const options = { url: 'https://example.com/tile', shareKey: 'tile' };
    const first = _watch(f.client.image(options));
    const canonical = new Bitmap();
    _image(f, canonical);
    await _drain(f);
    const second = _watch(f.client.image(options));
    assert.equal(_requests(f).length, 1);
    decode.finish(new Bitmap());
    await _drain(f);
    (await first.promise).close();
    assert.equal(decode.sources.length, 2);
    assert.equal(canonical.closes, 0);
    decode.finish(new Bitmap());
    await _drain(f);
    (await second.promise).close();
    assert.equal(canonical.closes, 1);
    assert.equal(f.client.diagnostics.pending, 0);
    assert.equal(f.client.diagnostics.sharedEntries, 0);
  });
  it('does not lose admitted clone subscribers behind a cancelled native request record', async () => {
    const f = await _fixture(1, 2);
    const old = _watch(
      f.client.fetch({ url: 'https://example.com/old', responseType: 'blob', shareKey: 'old' })
    );
    old.cancel();
    await assert.rejects(old.promise);
    const options = { url: 'https://example.com/tile', shareKey: 'live' };
    const first = _watch(f.client.image(options));
    const second = _watch(f.client.image(options));
    _image(f, new Bitmap(), 1);
    await _drain(f);
    for (const image of await Promise.all([first.promise, second.promise])) {
      image.close();
    }
    assert.equal(f.client.diagnostics.pending, 1);
    f.port.emit({
      type: 'result',
      version: RESOURCE_PROTOCOL_VERSION,
      id: _requests(f)[0]!.id,
      operation: 'fetch',
      success: false,
      error: { name: 'AbortError', message: 'aborted' },
    });
    assert.equal(f.client.diagnostics.pending, 0);
  });
  it('keeps native tails bounded when many shared local owners cancel before admission', async () => {
    const f = await _fixture(1, 1);
    const decode = _deferredDecode();
    const blob = new Blob(['native']);
    const old = _watch(f.client.decodeImage(blob, { shareKey: 'old' }));
    old.cancel();
    await assert.rejects(old.promise);
    for (let index = 0; index < 32; index++) {
      const operation = _watch(f.client.decodeImage(blob, { shareKey: `next/${index}` }));
      operation.cancel();
      await assert.rejects(operation.promise);
      assert.equal(f.client.diagnostics.pending, 1);
      assert.equal(f.client.diagnostics.ownedRequests, 0);
      assert.equal(f.client.diagnostics.admissionOutstanding, 1);
    }
    assert.equal(decode.sources.length, 1);
    const late = new Bitmap();
    decode.finish(late);
    await _drain(f);
    assert.equal(late.closes, 1);
    assert.equal(f.client.diagnostics.pending, 0);
    assert.equal(f.client.diagnostics.admissionOutstanding, 0);
  });
});
