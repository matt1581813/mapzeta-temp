import { it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { Rectangle } from '@cesium/core';
import { UrlTemplateImagerySource } from '../../../src/render/globe/imagery/UrlTemplateImagerySource.js';
import { GeographicTilingScheme } from '../../../src/shared/tiling/GeographicTilingScheme.js';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { ResourcePort } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION as version } from '../../../src/shared/protocol/ResourceProtocol.js';

/** Native image/clone boundary only; Node tests assert lifetime and transport, never pixel correctness. */
class NativeBitmap {
  readonly width = 2;
  readonly height = 2;
  closed = false;
  close(): void {
    this.closed = true;
  }
}
let lastCloned: NativeBitmap | undefined;
Object.assign(globalThis, {
  ImageBitmap: NativeBitmap,
  createImageBitmap: async () => {
    const bitmap = new NativeBitmap();
    lastCloned = bitmap;
    return bitmap;
  },
});
/** External port records native requests; actual admission/sharing/publication are owned by ResourceClient. */
class Port implements ResourcePort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  readonly sent: { type: string; id: number; operation: string; options: Record<string, unknown> }[] = [];
  /** Capture the actual native message before the producer reuses its private request. */
  postMessage(value: unknown): void {
    this.sent.push(structuredClone(value) as (typeof this.sent)[number]);
  }
  /** Native startup has no implementation of source coordination. */
  start(): void {}
  /** Native closure has no implementation of source cancellation. */
  close(): void {}
  /** Deliver only a native completion/handshake fact. */
  emit(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent<unknown>);
  }
}
const owners: { client: ResourceClient; sources: UrlTemplateImagerySource[] }[] = [];
/** Close actual source owners before their shared native channel. */
afterEach(() => {
  for (const owner of owners) {
    for (const source of owner.sources) {
      source.destroy();
    }
    owner.client.destroy();
  }
  owners.length = 0;
});
/** Ready actual source/client fixture; no request or provider algorithm is replaced. */
async function fixture(
  options: Record<string, unknown> = { url: '../tiles/{z}/{x}/{y}.png' },
  nativeTurns?: {
    schedule: (callback: () => void, delay: number) => unknown;
    cancel: (handle: unknown) => void;
  }
) {
  lastCloned = undefined;
  const port = new Port();
  const opening = ResourceClient.connect(port, {
    publication: { maxPending: 8, ...nativeTurns },
    environment: { pageBaseUrl: 'https://app.example/view/index.html' },
  });
  port.emit({ type: 'ready', version, maximumInFlight: 2 });
  const client = await opening;
  const sources: UrlTemplateImagerySource[] = [];
  owners.push({ client, sources });
  const source = await UrlTemplateImagerySource.create(client, options);
  sources.push(source);
  return { client, port, source, sources };
}
/** Yield through the actual native-result/publication/independent-clone microtasks. */
async function settle(client: ResourceClient): Promise<void> {
  for (let turn = 0; turn < 5; turn++) {
    await client.publications.drain();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
/** Native sent requests only, excluding cancel/control notifications. */
function requests(port: Port) {
  return port.sent.filter((message) => message.type === 'request');
}
/** Observe an intentional rejection before cancellation can settle synchronously. */
function watch<T extends { promise: Promise<unknown> }>(operation: T): T {
  void operation.promise.catch(() => {});
  return operation;
}
interface NativeCase {
  name: string;
  options: Record<string, unknown>;
  address: [number, number, number];
  expectedUrl: string;
  callbackCalls: number;
}
const original = JSON.parse(readFileSync('tests/fixtures/urlTemplateImagery/nativeUrls.json', 'utf8')) as {
  cases: NativeCase[];
};
for (const item of original.cases) {
  it(`original URL source: ${item.name}`, async () => {
    let calls = 0;
    const { scheme, customKind, rectangle, ...options } = item.options;
    if (scheme === 'geographic') {
      options.tilingScheme = new GeographicTilingScheme();
    }
    if (rectangle !== undefined) {
      options.rectangle = new Rectangle(...(rectangle as [number, number, number, number]));
    }
    if (customKind === 'constants') {
      options.customTags = {
        custom1: () => {
          calls++;
          return 'foo';
        },
        custom2: () => {
          calls++;
          return 'bar';
        },
      };
    }
    if (customKind === 'counter') {
      options.customTags = { counter: () => ++calls };
    }
    if (customKind === 'builtin') {
      options.customTags = {
        x: () => {
          calls++;
          return 'wrong';
        },
        custom1: () => {
          calls++;
          return 'foo';
        },
      };
    }
    if (customKind === 'escaped') {
      options.customTags = {
        custom1: () => {
          calls++;
          return 'a b/c';
        },
        custom2: () => {
          calls++;
          return 'a+b&c=/?';
        },
      };
    }
    const f = await fixture(options);
    assert.equal(f.source.buildImageUrl(...item.address), item.expectedUrl);
    assert.equal(calls, item.callbackCalls);
    assert.equal(requests(f.port).length, 0);
  });
}
it('URL source defaults and coverage: retain provider dimensions/ranges/alpha and clipped rectangle', async () => {
  const f = await fixture();
  assert.equal(f.source.tileWidth, 256);
  assert.equal(f.source.tileHeight, 256);
  assert.equal(f.source.minimumLevel, 0);
  assert.equal(f.source.maximumLevel, undefined);
  assert.equal(f.source.hasAlphaChannel, true);
  assert.equal(f.source.credit, undefined);
  assert.equal(f.source.tilingScheme.getNumberOfXTilesAtLevel(0), 1);
  assert.equal(f.source.rectangle.north, f.source.tilingScheme.rectangle.north);
  const custom = await UrlTemplateImagerySource.create(f.client, {
    url: '/x',
    tileWidth: 512,
    tileHeight: 128,
    minimumLevel: 2,
    maximumLevel: 5,
    hasAlphaChannel: false,
    credit: 'source attribution',
    rectangle: new Rectangle(-0.1, -0.2, 0.2, 0.3),
  });
  f.sources.push(custom);
  assert.equal(custom.credit, 'source attribution');
  assert.equal(custom.hasAlphaChannel, false);
  assert.equal(custom.minimumLevel, 2);
  assert.equal(custom.maximumLevel, 5);
  assert.deepEqual(custom.rectangle, new Rectangle(-0.1, -0.2, 0.2, 0.3));
});
it('URL source template: stable requests parse once and explicit backing-URL updates replace keys', async () => {
  const f = await fixture();
  for (let index = 0; index < 100; index++) {
    assert.equal(f.source.buildImageUrl(1, 1, 2), '../tiles/2/1/1.png');
  }
  assert.equal(f.source.diagnostics.templateParses, 1);
  f.source.setUrl('https://example.test/{reverseY}/{reverseX}/{z}');
  assert.equal(f.source.buildImageUrl(1, 1, 2), 'https://example.test/2/2/2');
  assert.equal(f.source.diagnostics.templateParses, 2);
  f.source.setUrl('https://example.test/{reverseY}/{reverseX}/{z}');
  assert.equal(f.source.diagnostics.templateParses, 2);
});
it('URL source preparation: capture caller options and headers once, then reuse exact prepared transport', async () => {
  const headers = { X: 'before' };
  const subdomains = ['first', 'second'];
  const options = { url: 'https://example.test/{s}/{x}', headers, subdomains };
  const f = await fixture(options);
  headers.X = 'after';
  subdomains[0] = 'changed';
  const first = watch(f.source.requestImage(0, 0, 0));
  const second = watch(f.source.requestImage(1, 0, 1));
  assert.equal(requests(f.port).length, 2);
  assert.deepEqual((requests(f.port)[0]!.options.request as { headers: unknown }).headers, { X: 'before' });
  assert.equal((requests(f.port)[0]!.options.request as { url: string }).url, 'https://example.test/first/0');
  first.cancel();
  second.cancel();
  await Promise.allSettled([first.promise, second.promise]);
});
it('URL source actual channel: relative URL, decode flags, publication and bitmap lifetime use the existing client', async () => {
  const f = await fixture();
  const operation = f.source.requestImage(1, 1, 2);
  const message = requests(f.port)[0]!;
  assert.equal(message.operation, 'image');
  assert.equal((message.options.request as { url: string }).url, 'https://app.example/tiles/2/1/1.png');
  assert.deepEqual(message.options.bitmap, {
    imageOrientation: 'flipY',
    premultiplyAlpha: 'none',
    colorSpaceConversion: 'default',
  });
  const canonical = new NativeBitmap();
  f.port.emit({
    type: 'result',
    version,
    id: message.id,
    operation: 'image',
    success: true,
    opaque: false,
    result: canonical,
  });
  await settle(f.client);
  const bitmap = await operation.promise;
  assert.ok(bitmap instanceof NativeBitmap);
  assert.notEqual(bitmap, canonical);
  assert.equal(canonical.closed, true);
  assert.equal(f.source.diagnostics.pending, 0);
  bitmap.close();
});
it('URL source shared ownership: destroying one source keeps the other identical subscriber alive', async () => {
  const f = await fixture();
  const other = await UrlTemplateImagerySource.create(f.client, { url: '../tiles/{z}/{x}/{y}.png' });
  f.sources.push(other);
  const first = watch(f.source.requestImage(1, 1, 2));
  const second = other.requestImage(1, 1, 2);
  assert.equal(requests(f.port).length, 1);
  f.source.destroy();
  await assert.rejects(first.promise, { name: 'AbortError' });
  const message = requests(f.port)[0]!;
  const canonical = new NativeBitmap();
  f.port.emit({
    type: 'result',
    version,
    id: message.id,
    operation: 'image',
    success: true,
    opaque: false,
    result: canonical,
  });
  await settle(f.client);
  const bitmap = await second.promise;
  assert.equal(bitmap.width, 2);
  bitmap.close();
  assert.equal(f.client.active, true);
  assert.equal(other.diagnostics.pending, 0);
});
it('URL source revision: a backing-URL change cancels the old operation and closes its real late bitmap', async () => {
  const f = await fixture();
  const pending = watch(f.source.requestImage(0, 0, 0));
  const message = requests(f.port)[0]!;
  f.source.setUrl('../new/{z}/{x}/{y}.png');
  await assert.rejects(pending.promise, { name: 'AbortError' });
  assert.equal(f.source.diagnostics.pending, 0);
  assert.equal(f.client.diagnostics.remoteInFlight, 1);
  const late = new NativeBitmap();
  f.port.emit({
    type: 'result',
    version,
    id: message.id,
    operation: 'image',
    success: true,
    opaque: false,
    result: late,
  });
  await settle(f.client);
  assert.equal(late.closed, true);
  assert.equal(f.client.diagnostics.remoteInFlight, 0);
  assert.equal(f.source.buildImageUrl(0, 0, 0), '../new/0/0/0.png');
});
it(
  'URL source publication: a same-turn update after child fulfilment closes the stale bitmap before source delivery',
  { timeout: 2000 },
  async () => {
    const turns = new Map<number, () => void>();
    let serial = 0;
    const f = await fixture(undefined, {
      /** Only the external event-loop turn is controlled; the actual queue's commit/FIFO/ownership behavior is unchanged. */
      schedule(callback) {
        const id = ++serial;
        turns.set(id, callback);
        return id;
      },
      /** Native cancellation removes the exact recorded callback. */
      cancel(handle) {
        turns.delete(handle as number);
      },
    });
    const pending = watch(f.source.requestImage(0, 0, 0));
    const message = requests(f.port)[0]!;
    f.port.emit({
      type: 'result',
      version,
      id: message.id,
      operation: 'image',
      success: true,
      opaque: false,
      result: new NativeBitmap(),
    });
    const first = turns.entries().next().value!;
    turns.delete(first[0]);
    first[1]();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(lastCloned);
    const next = turns.entries().next().value!;
    turns.delete(next[0]);
    next[1]();
    // Clone publication queued the actual shared-subscriber completion. This microtask follows it but precedes the source continuation it will enqueue.
    const update = Promise.resolve().then(() => {
      assert.equal(f.client.diagnostics.sharedSubscribers, 0);
      assert.equal(f.source.diagnostics.pending, 1);
      assert.equal(lastCloned!.closed, false);
      f.source.setUrl('../new/{z}/{x}/{y}.png');
    });
    await update;
    await assert.rejects(pending.promise, { name: 'AbortError' });
    assert.equal(lastCloned.closed, true);
    assert.equal(f.source.diagnostics.pending, 0);
    assert.equal(f.client.diagnostics.ownedRequests, 0);
  }
);
it('URL source cancellation: abort before admission emits no native request', async () => {
  const f = await fixture();
  const abort = new AbortController();
  abort.abort();
  const operation = f.source.requestImage(0, 0, 0, { signal: abort.signal });
  await assert.rejects(operation.promise, { name: 'AbortError' });
  assert.equal(requests(f.port).length, 0);
  assert.equal(f.source.diagnostics.pending, 0);
});
it('URL source modules: actual imported factory receives captured options and creates worker-local callbacks', async () => {
  const f = await fixture();
  const options = { prefix: 'captured' };
  const pending = UrlTemplateImagerySource.create(f.client, {
    url: 'https://example.test/{custom}/{counter}/{counter}',
    customTagsModule: {
      url: pathToFileURL(resolve('tests/browser/urlTemplateImagery/sourceTags.mjs')).href,
      options,
    },
  });
  options.prefix = 'changed';
  const source = await pending;
  f.sources.push(source);
  assert.equal(source.buildImageUrl(1, 1, 2), 'https://example.test/captured-256-1-1-2/2/2');
});
it('URL source modules: cancellation during actual native import does not create a source', async () => {
  const f = await fixture();
  const abort = new AbortController();
  const pending = UrlTemplateImagerySource.create(
    f.client,
    {
      url: '/x',
      customTagsModule: {
        url: pathToFileURL(resolve('tests/browser/urlTemplateImagery/sourceTags.mjs')).href,
        options: { prefix: 'cancelled' },
      },
    },
    abort.signal
  );
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(requests(f.port).length, 0);
});
it('URL source invalid entry data: unsupported fields, dimensions, coverage and addresses reject before I/O', async () => {
  const f = await fixture();
  for (const options of [
    {},
    { url: '' },
    { url: '/x', tileWidth: 0 },
    { url: '/x', minimumLevel: 5, maximumLevel: 4 },
    { url: '/x', hasAlphaChannel: 1 },
    { url: '/x', subdomains: [] },
    { url: '/x', urlSchemeZeroPadding: { '{typo}': '0000' } },
    { url: '/x', customTags: { bad: 5 } },
    { url: '/x', unknown: true },
  ]) {
    await assert.rejects(UrlTemplateImagerySource.create(f.client, options));
  }
  assert.throws(() => f.source.buildImageUrl(-1, 0, 0));
  assert.throws(() => f.source.requestImage(0, 0, 31));
  f.source.destroy();
  assert.throws(() => f.source.requestImage(0, 0, 0));
  assert.equal(requests(f.port).length, 0);
});
