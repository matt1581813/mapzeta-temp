import assert from 'node:assert/strict';
import { afterEach, it } from 'node:test';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { ResourcePort } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION as version } from '../../../src/shared/protocol/ResourceProtocol.js';

/** Native direct-port boundary; all lease, sharing and fence behavior uses production code. */
class Port implements ResourcePort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  readonly sent: {
    type: string;
    id: number;
    options?: Record<string, unknown>;
    notice?: string;
    cancelled?: boolean;
  }[] = [];
  postMessage(value: unknown): void {
    this.sent.push(structuredClone(value) as (typeof this.sent)[number]);
  }
  start(): void {}
  close(): void {}
  /** Deliver native-side completion facts without substituting the resource algorithms. */
  emit(value: unknown): void {
    this.onmessage?.({ data: value } as MessageEvent<unknown>);
  }
}
const clients: ResourceClient[] = [];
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
/** Tear down actual owners after each assertion, observing intended rejected callers within their cases. */
afterEach(() => {
  for (const client of clients) {
    client.destroy();
  }
  clients.length = 0;
});
/**
 * @returns Ready actual direct cache facade; only external port/result effects are controlled.
 */
async function fixture(maximumRequests = 8) {
  const port = new Port();
  const connecting = ResourceClient.connect(port, { maximumRequests });
  port.emit({ type: 'ready', version, maximumInFlight: 2 });
  const client = await connecting;
  clients.push(client);
  const opening = client.openCache({ applicationId: 'leases', partitionId: 'test' });
  const id = port.sent.at(-1)!.id;
  port.emit({
    type: 'result',
    version,
    id,
    operation: 'cache',
    success: true,
    result: { cacheId: id, stats },
  });
  const cache = await opening;
  const binding = cache.createSourceBinding('a');
  return { port, client, cache, binding };
}
/** Complete the actual remote byte request with a native Blob/receipt, optionally untracked. */
function bytes(
  f: Awaited<ReturnType<typeof fixture>>,
  id: number,
  tracked = true,
  identity: readonly unknown[] = [1, 'hash', 1, 1, 1, 0]
): void {
  f.port.emit({
    type: 'result',
    version,
    id,
    operation: 'cache',
    success: true,
    result: {
      blob: new Blob(['tile-bytes'], { type: 'image/png' }),
      requestId: id,
      tracked,
      ...(tracked ? { ticketIdentity: identity } : {}),
    },
  });
}
/** Deliver the real child's boolean validity decision; the client still performs its local lifetime/revision recheck. */
function current(f: Awaited<ReturnType<typeof fixture>>, id: number, value = true): void {
  f.port.emit({ type: 'result', version, id, operation: 'cache', success: true, result: value });
}
/**
 * @returns Native requests for one action; notices intentionally have no request ID/Promise.
 */
function requests(f: Awaited<ReturnType<typeof fixture>>, action: string) {
  return f.port.sent.filter((packet) => packet.type === 'request' && packet.options?.action === action);
}

it('pairs tracked bytes with one-shot notices and no notice response Promise', async () => {
  const f = await fixture();
  const pending = f.binding.request({ url: 'https://example.com/tile' });
  const id = requests(f, 'request').at(-1)!.id;
  bytes(f, id);
  const blob = await pending;
  assert.equal(f.cache.diagnostics.leases, 1);
  const identity = f.binding.ticketIdentity(blob);
  assert.ok(Object.isFrozen(identity));
  assert.equal(identity, f.binding.ticketIdentity(blob));
  const checking = f.binding.current(blob);
  await Promise.resolve();
  current(f, requests(f, 'current').at(-1)!.id);
  assert.equal(await checking, true);
  f.binding.accept(blob);
  f.binding.accept(blob);
  f.binding.release(blob);
  f.binding.release(blob);
  assert.deepEqual(
    f.port.sent.filter((packet) => packet.type === 'cacheNotice').map((packet) => packet.notice),
    ['accept', 'release']
  );
  assert.equal(f.cache.diagnostics.leases, 0);
  assert.equal(f.client.diagnostics.pending, 0);
  assert.equal(f.client.diagnostics.ownedRequests, 0);
  assert.equal(await f.binding.current(blob), false);
});
it('rejects and releases bytes before acceptance without a later write notice', async () => {
  const f = await fixture();
  const pending = f.binding.request({ url: 'https://example.com/tile' });
  bytes(f, requests(f, 'request').at(-1)!.id);
  const blob = await pending;
  f.binding.reject(blob);
  f.binding.accept(blob);
  assert.equal(
    f.port.sent.filter((packet) => packet.type === 'cacheNotice' && packet.notice === 'accept').length,
    0
  );
  assert.equal(await f.binding.current(blob), false);
  assert.equal(f.client.diagnostics.ownedRequests, 0);
});
it('uses no current/accept/release traffic for untracked disabled-cache responses', async () => {
  const f = await fixture();
  const pending = f.binding.request({ url: 'https://example.com/tile' });
  bytes(f, requests(f, 'request').at(-1)!.id, false);
  const blob = await pending;
  assert.equal(f.binding.ticketIdentity(blob), undefined);
  assert.equal(await f.binding.current(blob), true);
  f.binding.accept(blob);
  f.binding.release(blob);
  assert.equal(requests(f, 'current').length, 0);
  assert.equal(f.port.sent.filter((packet) => packet.type === 'cacheNotice').length, 0);
  assert.equal(f.client.diagnostics.ownedRequests, 0);
});
it('shares equal in-flight work with independent Blob owners, one current cohort and one final release', async () => {
  const f = await fixture();
  const options = { url: 'https://example.com/tile', shareKey: 'image-1' };
  const a = f.binding.request(options);
  const b = f.binding.request(options);
  assert.equal(requests(f, 'request').length, 1);
  bytes(f, requests(f, 'request')[0]!.id);
  const [first, second] = await Promise.all([a, b]);
  assert.notEqual(first, second);
  assert.equal(await second.text(), 'tile-bytes');
  assert.equal(f.binding.ticketIdentity(first), f.binding.ticketIdentity(second));
  const checks = Promise.all([f.binding.current(first), f.binding.current(second)]);
  await Promise.resolve();
  assert.equal(requests(f, 'current').length, 1);
  current(f, requests(f, 'current').at(-1)!.id);
  assert.deepEqual(await checks, [true, true]);
  const next = f.binding.current(first);
  await Promise.resolve();
  assert.equal(requests(f, 'current').length, 2);
  current(f, requests(f, 'current').at(-1)!.id);
  await next;
  f.binding.accept(first);
  f.binding.accept(second);
  f.binding.release(first);
  assert.equal(
    f.port.sent.filter((packet) => packet.type === 'cacheNotice' && packet.notice === 'release').length,
    0
  );
  f.binding.release(second);
  const notices = f.port.sent.filter((packet) => packet.type === 'cacheNotice');
  assert.equal(notices.length, 2);
  assert.equal(notices[1]!.cancelled, false);
  assert.equal(f.client.diagnostics.ownedRequests, 0);
});
it('does not join equal keys with different transport conditions or settled native work', async () => {
  const f = await fixture();
  const a = f.binding.request({ url: 'https://example.com/tile', shareKey: 'same', headers: { x: 'a' } });
  const b = f.binding.request({ url: 'https://example.com/tile', shareKey: 'same', headers: { x: 'b' } });
  assert.equal(requests(f, 'request').length, 2);
  for (const packet of requests(f, 'request')) {
    bytes(f, packet.id);
  }
  const blobs = await Promise.all([a, b]);
  for (const blob of blobs) {
    f.binding.release(blob);
  }
  const c = f.binding.request({ url: 'https://example.com/tile', shareKey: 'same', headers: { x: 'a' } });
  assert.equal(requests(f, 'request').length, 3);
  bytes(f, requests(f, 'request').at(-1)!.id);
  f.binding.release(await c);
});
it('isolates new request generations when a real invalidation arrives', async () => {
  const f = await fixture();
  const options = { url: 'https://example.com/tile', shareKey: 'image' };
  const a = f.binding.request(options);
  const old = requests(f, 'request').at(-1)!.id;
  f.port.emit({ type: 'cacheEvent', version, event: 'invalidated', cacheId: f.cache.id, sourceId: 'a' });
  const b = f.binding.request(options);
  const next = requests(f, 'request').at(-1)!.id;
  assert.notEqual(old, next);
  bytes(f, old);
  bytes(f, next, true, [1, 'hash', 1, 2, 1, 0]);
  const blobs = await Promise.all([a, b]);
  assert.notEqual(f.binding.ticketIdentity(blobs[0]!), f.binding.ticketIdentity(blobs[1]!));
  for (const blob of blobs) {
    f.binding.release(blob);
  }
});
it('rejects an old affirmative fence when invalidation occurs during its await', async () => {
  const f = await fixture();
  const pending = f.binding.request({ url: 'https://example.com/tile' });
  bytes(f, requests(f, 'request').at(-1)!.id);
  const blob = await pending;
  const checking = f.binding.current(blob);
  await Promise.resolve();
  const id = requests(f, 'current').at(-1)!.id;
  f.port.emit({ type: 'cacheEvent', version, event: 'invalidated', cacheId: f.cache.id, sourceId: 'a' });
  current(f, id);
  assert.equal(await checking, false);
  f.binding.release(blob);
});
it('cancels one shared caller without cancelling another, then cancels a delivered lease', async () => {
  const f = await fixture();
  const controller = new AbortController();
  const a = f.binding.request({
    url: 'https://example.com/tile',
    shareKey: 'image',
    signal: controller.signal,
  });
  const b = f.binding.request({ url: 'https://example.com/tile', shareKey: 'image' });
  controller.abort();
  await assert.rejects(a, { name: 'AbortError' });
  assert.equal(f.port.sent.filter((packet) => packet.type === 'cancel').length, 0);
  bytes(f, requests(f, 'request').at(-1)!.id);
  f.binding.release(await b);
  const after = new AbortController();
  const pending = f.binding.request({ url: 'https://example.com/tile', signal: after.signal });
  bytes(f, requests(f, 'request').at(-1)!.id);
  const blob = await pending;
  after.abort();
  assert.equal(await f.binding.current(blob), false);
  f.binding.accept(blob);
  assert.equal(f.cache.diagnostics.leases, 0);
  assert.equal(f.client.diagnostics.ownedRequests, 0);
});
it('immediately cancels the final logical owner but holds native credit and releases a late tracked reply', async () => {
  const f = await fixture();
  const controller = new AbortController();
  const pending = f.binding.request({ url: 'https://example.com/tile', signal: controller.signal });
  const id = requests(f, 'request').at(-1)!.id;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(f.client.diagnostics.remoteInFlight, 1);
  bytes(f, id);
  assert.equal(f.client.diagnostics.remoteInFlight, 0);
  const release = f.port.sent.find((packet) => packet.type === 'cacheNotice' && packet.notice === 'release');
  assert.equal(release?.cancelled, true);
  assert.equal(f.cache.diagnostics.leases, 0);
  assert.equal(f.client.diagnostics.ownedRequests, 0);
});
it('bounds pending and delivered subscribers by the existing logical request budget', async () => {
  const f = await fixture(2);
  const options = { url: 'https://example.com/tile', shareKey: 'image' };
  const a = f.binding.request(options);
  const b = f.binding.request(options);
  await assert.rejects(f.binding.request(options), { name: 'ResourceCapacityError' });
  bytes(f, requests(f, 'request').at(-1)!.id);
  const [first, second] = await Promise.all([a, b]);
  assert.equal(f.cache.diagnostics.owners, 2);
  await assert.rejects(f.binding.request(options), { name: 'ResourceCapacityError' });
  f.binding.release(first);
  const c = f.binding.request(options);
  bytes(f, requests(f, 'request').at(-1)!.id);
  f.binding.release(await c);
  f.binding.release(second);
  assert.equal(f.client.diagnostics.ownedRequests, 0);
});
it('fails malformed tracked identities closed and rejects pending native byte owners', async () => {
  const f = await fixture();
  const pending = f.binding.request({ url: 'https://example.com/tile' });
  bytes(f, requests(f, 'request').at(-1)!.id, true, [1, 'hash', 0, -1, 0, 0]);
  await assert.rejects(pending, /identity|epoch/);
  assert.equal(f.client.active, false);
  assert.equal(f.cache.active, false);
  assert.equal(f.cache.diagnostics.leases, 0);
});
it('retires live receipts and all shared/unshared waiters on native channel failure', async () => {
  const f = await fixture();
  const first = f.binding.request({ url: 'https://example.com/ready' });
  bytes(f, requests(f, 'request').at(-1)!.id);
  const blob = await first;
  const a = f.binding.request({ url: 'https://example.com/a' });
  const b = f.binding.request({ url: 'https://example.com/b', shareKey: 'image' });
  f.port.emit({ type: 'fault', version, error: { name: 'Error', message: 'child failed' } });
  await assert.rejects(a, /child failed/);
  await assert.rejects(b, /child failed/);
  assert.equal(await f.binding.current(blob), false);
  assert.equal(f.cache.diagnostics.leases, 0);
  assert.equal(f.cache.diagnostics.unsettled, 0);
  assert.equal(f.client.diagnostics.ownedRequests, 0);
});
it('rejects an affirmative fence after its last consumer releases and keeps controls available at byte capacity', async () => {
  const f = await fixture(1);
  const pending = f.binding.request({ url: 'https://example.com/tile' });
  bytes(f, requests(f, 'request').at(-1)!.id);
  const blob = await pending;
  assert.equal(f.cache.diagnostics.owners, 1);
  const checking = f.binding.current(blob);
  await Promise.resolve();
  const id = requests(f, 'current').at(-1)!.id;
  assert.ok(id > 0);
  f.binding.release(blob);
  current(f, id);
  assert.equal(await checking, false);
  assert.equal(f.cache.diagnostics.owners, 0);
  assert.equal(f.client.diagnostics.pending, 0);
});
