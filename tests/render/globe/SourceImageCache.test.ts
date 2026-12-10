import assert from 'node:assert/strict';
import { it, afterEach } from 'node:test';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { ResourcePort } from '../../../src/render/resources/ResourceClient.js';
import { SourceImageCache } from '../../../src/render/globe/imagery/SourceImageCache.js';
import { readImageRequest } from '../../../src/shared/data/ResourceRequest.js';
import { RESOURCE_PROTOCOL_VERSION as version } from '../../../src/shared/protocol/ResourceProtocol.js';

/** Native decoder seam only; CPU tests never use it as pixel evidence. */
class Bitmap {
  readonly width = 4;
  readonly height = 4;
  closed = false;
  close(): void {
    this.closed = true;
  }
}
let decode: () => Promise<Bitmap> = async () => new Bitmap();
Object.assign(globalThis, { ImageBitmap: Bitmap, createImageBitmap: () => decode() });
/** Real wire seam; all cache request/sharing/receipt/decoder admission logic is production code. */
class Port implements ResourcePort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  readonly sent: { type: string; id: number; options?: { action?: string }; notice?: string }[] = [];
  /** Record actual native commands. */
  postMessage(value: unknown): void {
    this.sent.push(structuredClone(value) as (typeof this.sent)[number]);
  }
  /** The test explicitly delivers native results. */
  start(): void {}
  /** The external port has no further resource side effects in Node. */
  close(): void {}
  /** Pass native completion facts to the actual ResourceClient ingress. */
  emit(value: unknown): void {
    this.onmessage?.({ data: value } as MessageEvent<unknown>);
  }
}
const owners: ResourceClient[] = [];
const caches: SourceImageCache[] = [];
const stats = {
  hits: 0,
  misses: 0,
  expired: 0,
  revalidated: 0,
  writes: 0,
  rejectedWrites: 0,
  storageErrors: 0,
  quotaErrors: 0,
  writeAdmissionDropped: 0,
  entries: 0,
  bytes: 0,
  control: {
    enabled: true,
    epoch: 1,
    ttlMs: 60000,
    maxBytes: 67108864,
    maxEntries: 4096,
    maxEntryBytes: 33554432,
    categories: {},
  },
};
/** Retire true owners after each isolated boundary test. */
afterEach(() => {
  for (const cache of caches) {
    cache.destroy();
  }
  for (const owner of owners) {
    owner.destroy();
  }
  caches.length = 0;
  owners.length = 0;
  decode = async () => new Bitmap();
});
/** Build the actual cache facade and source consumer; mock only the remote Resource Worker. */
async function fixture() {
  const port = new Port();
  const opening = ResourceClient.connect(port);
  port.emit({ type: 'ready', version, maximumInFlight: 2 });
  const resources = await opening;
  owners.push(resources);
  const pending = resources.openCache({ applicationId: 'source-images', partitionId: 'test' });
  const id = port.sent.at(-1)!.id;
  port.emit({
    type: 'result',
    version,
    id,
    operation: 'cache',
    success: true,
    result: { cacheId: id, stats },
  });
  const cache = await pending;
  const source = new SourceImageCache(resources, cache.createSourceBinding('map'));
  const prepared = readImageRequest({ url: 'https://images.test/tile.png' });
  caches.push(source);
  return { port, resources, cache, source, prepared };
}
/** Deliver actual Blob/lease facts; no source or decoder algorithm is implemented here. */
function bytes(f: Awaited<ReturnType<typeof fixture>>, tracked = true): void {
  const id = requests(f, 'request').at(-1)!.id;
  f.port.emit({
    type: 'result',
    version,
    id,
    operation: 'cache',
    success: true,
    result: {
      blob: new Blob(['encoded-png'], { type: 'image/png' }),
      requestId: id,
      tracked,
      ...(tracked ? { ticketIdentity: [1, 'hash', 1, 1, 1, 0] } : {}),
    },
  });
}
/** Inspect only native control operations of the requested action. */
function requests(f: Awaited<ReturnType<typeof fixture>>, action: string) {
  return f.port.sent.filter((packet) => packet.type === 'request' && packet.options?.action === action);
}
/** Allow actual timer-driven publication callbacks to settle. Modification: Codex, 2026-10-29; forty immediate-phase spins could finish before PublicationQueue's native zero-delay timer ran. */
async function until(condition: () => boolean): Promise<void> {
  for (let turn = 0; turn < 40; turn++) {
    if (condition()) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  assert.ok(condition(), 'Native boundary callback did not settle.');
}

it('keeps borrowed bytes through decode and transfers their lease to the GPU consumer without accepting early', async () => {
  const f = await fixture();
  const op = f.source.requestImage(f.prepared.request, f.prepared.bitmap, 0);
  bytes(f);
  const image = await op.promise;
  assert.equal(f.cache.diagnostics.leases, 1);
  assert.equal(f.port.sent.filter((packet) => packet.notice === 'accept').length, 0);
  const receipt = f.source.takeBytes(image)!;
  assert.ok(receipt.identity);
  const checking = receipt.current();
  await until(() => requests(f, 'current').length === 1);
  const id = requests(f, 'current')[0]!.id;
  f.port.emit({ type: 'result', version, id, operation: 'cache', success: true, result: true });
  assert.equal(await checking, true);
  receipt.accept();
  receipt.release();
  receipt.release();
  assert.deepEqual(
    f.port.sent.filter((packet) => packet.type === 'cacheNotice').map((packet) => packet.notice),
    ['accept', 'release']
  );
  assert.equal(f.cache.diagnostics.leases, 0);
  image.close();
});
it('returns a fresh current decision and releases stale bytes without any accept', async () => {
  const f = await fixture();
  const op = f.source.requestImage(f.prepared.request, f.prepared.bitmap, 0);
  bytes(f);
  const image = await op.promise;
  const receipt = f.source.takeBytes(image)!;
  const first = receipt.current();
  await until(() => requests(f, 'current').length === 1);
  f.port.emit({
    type: 'result',
    version,
    id: requests(f, 'current').at(-1)!.id,
    operation: 'cache',
    success: true,
    result: true,
  });
  assert.equal(await first, true);
  const second = receipt.current();
  await until(() => requests(f, 'current').length === 2);
  f.port.emit({
    type: 'result',
    version,
    id: requests(f, 'current').at(-1)!.id,
    operation: 'cache',
    success: true,
    result: false,
  });
  assert.equal(await second, false);
  receipt.release();
  assert.equal(f.port.sent.filter((packet) => packet.notice === 'accept').length, 0);
  assert.equal(f.cache.diagnostics.leases, 0);
  image.close();
});
it('retains no receipt and sends no current/terminal traffic for actual untracked disabled-cache bytes', async () => {
  const f = await fixture();
  const op = f.source.requestImage(f.prepared.request, f.prepared.bitmap, 0);
  bytes(f, false);
  const image = await op.promise;
  assert.equal(f.source.takeBytes(image), undefined);
  assert.equal(requests(f, 'current').length, 0);
  assert.equal(f.port.sent.filter((packet) => packet.type === 'cacheNotice').length, 0);
  assert.equal(f.cache.diagnostics.leases, 0);
  image.close();
});
it('releases a failed decode before the one permitted retry borrows replacement bytes', async () => {
  const f = await fixture();
  let tries = 0;
  decode = async () => {
    if (tries++ === 0) {
      throw new Error('corrupt image');
    }
    return new Bitmap();
  };
  const op = f.source.requestImage(f.prepared.request, f.prepared.bitmap, 0, {
    retryAttempts: 1,
    retryCallback: () => true,
  });
  bytes(f);
  await until(() => requests(f, 'request').length === 2);
  assert.equal(f.port.sent.filter((packet) => packet.notice === 'release').length, 1);
  bytes(f);
  const image = await op.promise;
  f.source.takeBytes(image)!.release();
  assert.equal(f.cache.diagnostics.leases, 0);
  assert.equal(f.resources.diagnostics.pending, 0);
  image.close();
});
it('cancel during an uncancellable native decode releases bytes now and closes its real late bitmap', async () => {
  const f = await fixture();
  let finish: ((image: Bitmap) => void) | undefined;
  decode = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const op = f.source.requestImage(f.prepared.request, f.prepared.bitmap, 0);
  bytes(f);
  await until(() => finish !== undefined);
  op.cancel();
  await assert.rejects(op.promise, { name: 'AbortError' });
  assert.equal(f.cache.diagnostics.leases, 0);
  assert.equal(f.resources.diagnostics.localInFlight, 1);
  const image = new Bitmap();
  finish!(image);
  await until(() => f.resources.diagnostics.localInFlight === 0);
  assert.equal(image.closed, true);
  assert.equal(f.resources.diagnostics.pending, 0);
});
it('cancel interrupts a pending user retry decision without leaving source/native ownership', async () => {
  const f = await fixture();
  let approve: ((value: boolean) => void) | undefined;
  decode = async () => {
    throw new Error('decode failed');
  };
  const op = f.source.requestImage(f.prepared.request, f.prepared.bitmap, 0, {
    retryAttempts: 1,
    retryCallback: () =>
      new Promise((resolve) => {
        approve = resolve;
      }),
  });
  bytes(f);
  await until(() => approve !== undefined);
  op.cancel();
  await assert.rejects(op.promise, { name: 'AbortError' });
  assert.equal(f.cache.diagnostics.leases, 0);
  assert.equal(f.resources.diagnostics.pending, 0);
  approve!(true);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(requests(f, 'request').length, 1);
});
it('source destroy releases delivered unclaimed bytes while bitmap close remains caller-owned', async () => {
  const f = await fixture();
  const op = f.source.requestImage(f.prepared.request, f.prepared.bitmap, 0);
  bytes(f);
  const image = await op.promise;
  f.source.destroy();
  assert.equal(f.cache.diagnostics.leases, 0);
  assert.equal((image as unknown as Bitmap).closed, false);
  assert.equal(f.source.takeBytes(image), undefined);
  image.close();
});
