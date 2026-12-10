import assert from 'node:assert/strict';
import { afterEach, it } from 'node:test';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { ResourceOperation, ResourcePort } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION as version } from '../../../src/shared/protocol/ResourceProtocol.js';

/** Native port effect seam only; priority ordering and sharing use actual product implementations. */
class Port implements ResourcePort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  readonly sent: {
    type: string;
    id: number;
    operation?: string;
    options?: Record<string, unknown>;
    notice?: string;
    cancelled?: boolean;
  }[] = [];
  postMessage(value: unknown): void {
    this.sent.push(structuredClone(value) as (typeof this.sent)[number]);
  }
  start(): void {}
  close(): void {}
  /** Supply external native completion facts, never a parallel scheduler. */
  emit(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent<unknown>);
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
/** Close actual request owners after each bounded case. */
afterEach(() => {
  for (const client of clients) {
    client.destroy();
  }
  clients.length = 0;
});
/**
 * @returns Actual client with native and server limits chosen by the test contract.
 */
async function fixture(limit = 1, serverLimit = 18) {
  const port = new Port();
  const opening = ResourceClient.connect(port, { scheduling: { maximumRequestsPerServer: serverLimit } });
  port.emit({ type: 'ready', version, maximumInFlight: limit });
  const client = await opening;
  clients.push(client);
  return { client, port };
}
/** Observe expected teardown rejection while retaining the actual returned Promise. */
function watch<T>(operation: ResourceOperation<T>): ResourceOperation<T> {
  void operation.promise.catch(() => {});
  return operation;
}
/**
 * @returns Native request packets in their actual send order.
 */
function sent(f: Awaited<ReturnType<typeof fixture>>) {
  return f.port.sent.filter((packet) => packet.type === 'request');
}
/** Deliver actual fetch bytes/facts to a known native ID. */
function finish(
  f: Awaited<ReturnType<typeof fixture>>,
  id: number,
  value: unknown = 'ok',
  operation = 'fetch'
): void {
  f.port.emit({ type: 'result', version, id, operation, success: true, result: value });
}
/**
 * @returns Actual cache facade with only native open facts supplied by the external seam.
 */
async function cacheFixture() {
  const f = await fixture();
  const opening = f.client.openCache({ applicationId: 'priority', partitionId: 'test' });
  const id = sent(f).at(-1)!.id;
  finish(f, id, { cacheId: id, stats }, 'cache');
  return { ...f, cache: await opening };
}

it('preserves ascending priority order for waiting native work', async () => {
  const f = await fixture();
  const block = watch(f.client.fetch({ url: 'https://a.example/block' }));
  const low = watch(f.client.fetch({ url: 'https://a.example/low' }, 3));
  const high = watch(f.client.fetch({ url: 'https://a.example/high' }, 1));
  const middle = watch(f.client.fetch({ url: 'https://a.example/middle' }, 2));
  finish(f, block.id);
  assert.equal(sent(f).at(-1)!.id, high.id);
  finish(f, high.id);
  assert.equal(sent(f).at(-1)!.id, middle.id);
  finish(f, middle.id);
  assert.equal(sent(f).at(-1)!.id, low.id);
  finish(f, low.id);
  await Promise.all([block.promise, low.promise, high.promise, middle.promise]);
});
it('maps the original twenty-request ascending and inversion update without polling callbacks', async () => {
  const f = await fixture(50, 0);
  const original = Array.from({ length: 20 }, (_, index) =>
    watch(f.client.fetch({ url: `https://a.example/original/${index}` }, index / 19))
  );
  f.client.configureScheduling({ maximumRequestsPerServer: 20 });
  assert.deepEqual(
    sent(f).map((packet) => packet.id),
    original.map((operation) => operation.id)
  );
  for (const operation of original) {
    finish(f, operation.id);
  }
  await Promise.all(original.map((operation) => operation.promise));
  f.client.configureScheduling({ maximumRequestsPerServer: 0 });
  const operations = Array.from({ length: 20 }, (_, index) =>
    watch(f.client.fetch({ url: `https://a.example/inverted/${index}` }, index / 19))
  );
  for (let index = 0; index < operations.length; index++) {
    operations[index]!.setPriority(1 - index / 19);
  }
  assert.equal(sent(f).length, 20);
  f.client.configureScheduling({ maximumRequestsPerServer: 20 });
  assert.deepEqual(
    sent(f)
      .slice(20)
      .map((packet) => packet.id),
    operations.map((operation) => operation.id).reverse()
  );
  for (const operation of operations) {
    finish(f, operation.id);
  }
  await Promise.all(operations.map((operation) => operation.promise));
});
it('keeps same-priority FIFO within one host and round-robin fairness between ready hosts', async () => {
  const f = await fixture(1, 2);
  const block = watch(f.client.fetch({ url: 'https://a.example/block' }));
  const a = watch(f.client.fetch({ url: 'https://a.example/a' }));
  const b = watch(f.client.fetch({ url: 'https://b.example/b' }));
  const later = watch(f.client.fetch({ url: 'https://a.example/later' }));
  finish(f, block.id);
  assert.equal(sent(f).at(-1)!.id, a.id);
  finish(f, a.id);
  assert.equal(sent(f).at(-1)!.id, b.id);
  finish(f, b.id);
  assert.equal(sent(f).at(-1)!.id, later.id);
  finish(f, later.id);
  await Promise.all([block.promise, a.promise, b.promise, later.promise]);
});
it('compares the best eligible work across hosts without a saturated host blocking another', async () => {
  const f = await fixture(2, 1);
  const a = watch(f.client.fetch({ url: 'https://a.example/block' }));
  const second = watch(f.client.fetch({ url: 'https://b.example/block' }));
  const blocked = watch(f.client.fetch({ url: 'https://a.example/high' }, -100));
  const ready = watch(f.client.fetch({ url: 'https://c.example/ready' }, 3));
  finish(f, second.id);
  assert.equal(sent(f).at(-1)!.id, ready.id);
  finish(f, ready.id);
  assert.equal(sent(f).length, 3);
  finish(f, a.id);
  assert.equal(sent(f).at(-1)!.id, blocked.id);
  finish(f, blocked.id);
  await Promise.all([a.promise, second.promise, blocked.promise, ready.promise]);
});
it('updates a waiting priority in place without any control RPC or active-task replay', async () => {
  const f = await fixture();
  const block = watch(f.client.fetch({ url: 'https://a.example/block' }));
  const a = watch(f.client.fetch({ url: 'https://a.example/a' }, 3));
  const b = watch(f.client.fetch({ url: 'https://a.example/b' }, 2));
  const messages = f.port.sent.length;
  a.setPriority(1);
  a.setPriority(1);
  block.setPriority(-10);
  assert.equal(f.port.sent.length, messages);
  assert.throws(() => a.setPriority(NaN), TypeError);
  finish(f, block.id);
  assert.equal(sent(f).at(-1)!.id, a.id);
  finish(f, a.id);
  finish(f, b.id);
  await Promise.all([block.promise, a.promise, b.promise]);
});
it('uses the highest live Blob subscriber priority and lowers it after that subscriber cancels', async () => {
  const f = await fixture();
  const block = watch(f.client.fetch({ url: 'https://a.example/block' }));
  const options = { url: 'https://a.example/shared', responseType: 'blob', shareKey: 'shared' };
  const low = watch(f.client.fetch(options, 5));
  const high = watch(f.client.fetch(options, 1));
  const other = watch(f.client.fetch({ url: 'https://a.example/other' }, 3));
  high.cancel();
  await assert.rejects(high.promise, { name: 'AbortError' });
  finish(f, block.id);
  assert.equal(sent(f).at(-1)!.id, other.id);
  finish(f, other.id);
  assert.equal(sent(f).at(-1)!.options!.url, options.url);
  finish(f, sent(f).at(-1)!.id, new Blob(['bytes']));
  assert.equal(await ((await low.promise) as Blob).text(), 'bytes');
  await Promise.all([block.promise, other.promise]);
  assert.equal(f.client.diagnostics.sharedEntries, 0);
});
it('promotes a canonical Blob when a subscriber changes its priority', async () => {
  const f = await fixture();
  const block = watch(f.client.fetch({ url: 'https://a.example/block' }));
  const options = { url: 'https://a.example/shared', responseType: 'blob', shareKey: 'shared' };
  const a = watch(f.client.fetch(options, 9));
  const b = watch(f.client.fetch(options, 8));
  const other = watch(f.client.fetch({ url: 'https://a.example/other' }, 3));
  b.setPriority(1);
  finish(f, block.id);
  assert.equal(sent(f).at(-1)!.options!.url, options.url);
  finish(f, sent(f).at(-1)!.id, new Blob(['bytes']));
  const [first, second] = await Promise.all([a.promise, b.promise]);
  assert.notEqual(first, second);
  finish(f, other.id);
  await Promise.all([block.promise, other.promise]);
});
it('updates shared image priority before native decode without adding a second download', async () => {
  const f = await fixture();
  const block = watch(f.client.fetch({ url: 'https://a.example/block' }));
  const options = { url: 'https://a.example/image', shareKey: 'image' };
  const a = watch(f.client.image(options, 9));
  const b = watch(f.client.image(options, 8));
  const other = watch(f.client.fetch({ url: 'https://a.example/other' }, 3));
  a.setPriority(1);
  finish(f, block.id);
  assert.equal(sent(f).at(-1)!.operation, 'image');
  assert.equal((sent(f).at(-1)!.options!.request as { url: string }).url, options.url);
  assert.equal(sent(f).length, 2);
  b.cancel();
  a.cancel();
  other.cancel();
  await Promise.all([
    assert.rejects(a.promise),
    assert.rejects(b.promise),
    assert.rejects(other.promise),
    block.promise,
  ]);
});
it('keeps cache control ahead of arbitrary numeric business priority', async () => {
  const f = await cacheFixture();
  const block = watch(f.client.fetch({ url: 'https://a.example/block' }));
  const business = watch(f.client.fetch({ url: 'https://a.example/business' }, -100));
  const checking = f.cache.getStats();
  finish(f, block.id);
  const control = sent(f).at(-1)!;
  assert.equal(control.operation, 'cache');
  assert.equal(control.options!.action, 'stats');
  finish(f, control.id, stats, 'cache');
  await checking;
  assert.equal(sent(f).at(-1)!.id, business.id);
  finish(f, business.id);
  await Promise.all([block.promise, business.promise]);
});
it('supports cached byte operation priorities while preserving the Promise request API', async () => {
  const f = await cacheFixture();
  const binding = f.cache.createSourceBinding('a');
  const block = watch(f.client.fetch({ url: 'https://a.example/block' }));
  const a = watch(binding.requestOperation({ url: 'https://a.example/shared', shareKey: 'shared' }, 9));
  const b = watch(binding.requestOperation({ url: 'https://a.example/shared', shareKey: 'shared' }, 8));
  const other = watch(f.client.fetch({ url: 'https://a.example/other' }, 3));
  b.setPriority(1);
  finish(f, block.id);
  const native = sent(f).at(-1)!;
  assert.equal(native.options!.action, 'request');
  finish(f, native.id, { blob: new Blob(['bytes']), requestId: native.id, tracked: false }, 'cache');
  const [first, second] = await Promise.all([a.promise, b.promise]);
  assert.notEqual(first, second);
  finish(f, other.id);
  await Promise.all([block.promise, other.promise]);
  assert.equal(f.cache.diagnostics.owners, 0);
  const legacy = binding.request({ url: 'https://a.example/legacy' }, 2);
  const last = sent(f).at(-1)!;
  finish(f, last.id, { blob: new Blob(['legacy']), requestId: last.id, tracked: false }, 'cache');
  assert.equal(await (await legacy).text(), 'legacy');
});
it('retires a cached byte operation cancelled after delivery exactly once', async () => {
  const f = await cacheFixture();
  const binding = f.cache.createSourceBinding('a');
  const operation = watch(binding.requestOperation({ url: 'https://a.example/bytes' }, 1));
  const native = sent(f).at(-1)!;
  finish(
    f,
    native.id,
    {
      blob: new Blob(['bytes']),
      requestId: native.id,
      tracked: true,
      ticketIdentity: [1, 'hash', 1, 1, 1, 0],
    },
    'cache'
  );
  const blob = await operation.promise;
  operation.cancel();
  operation.cancel();
  assert.equal(await binding.current(blob), false);
  assert.equal(f.cache.diagnostics.owners, 0);
  assert.equal(
    f.port.sent.filter((packet) => packet.type === 'cacheNotice' && packet.notice === 'release').length,
    1
  );
});
it('rejects invalid new priorities before allocation and keeps configured queues unchanged', async () => {
  const f = await fixture();
  const before = f.port.sent.length;
  assert.throws(() => f.client.fetch({ url: 'https://a.example/invalid' }, Infinity), TypeError);
  assert.throws(() => f.client.image({ url: 'https://a.example/invalid' }, NaN), TypeError);
  assert.equal(f.port.sent.length, before);
  assert.equal(f.client.diagnostics.ownedRequests, 0);
});
it('repairs arbitrary removal and both update directions using actual pending owners', async () => {
  const f = await fixture(50, 0);
  const priorities = [4, 1, 7, 2, 5, 3, 6];
  const operations = priorities.map((priority, index) =>
    watch(f.client.fetch({ url: `https://a.example/${index}` }, priority))
  );
  operations[4]!.cancel();
  await assert.rejects(operations[4]!.promise, { name: 'AbortError' });
  operations[2]!.setPriority(0);
  operations[1]!.setPriority(8);
  f.client.configureScheduling({ maximumRequestsPerServer: 20 });
  const expected = [2, 3, 5, 0, 6, 1].map((index) => operations[index]!);
  assert.deepEqual(
    sent(f).map((packet) => packet.id),
    expected.map((operation) => operation.id)
  );
  for (const operation of expected) {
    finish(f, operation.id);
  }
  await Promise.all(expected.map((operation) => operation.promise));
  assert.equal(f.port.sent.filter((packet) => packet.type === 'cancel').length, 0);
  assert.equal(f.client.diagnostics.serverAdmission.serverGroups, 0);
});
it('repairs ready-host priorities globally while preserving actual native capacity', async () => {
  const f = await fixture();
  const block = watch(f.client.fetch({ url: 'https://block.example/active' }));
  const a = watch(f.client.fetch({ url: 'https://a.example/a' }, 3));
  const b = watch(f.client.fetch({ url: 'https://b.example/b' }, 1));
  const c = watch(f.client.fetch({ url: 'https://c.example/c' }, 2));
  c.setPriority(0);
  b.setPriority(4);
  finish(f, block.id);
  assert.equal(sent(f).at(-1)!.id, c.id);
  finish(f, c.id);
  assert.equal(sent(f).at(-1)!.id, a.id);
  finish(f, a.id);
  assert.equal(sent(f).at(-1)!.id, b.id);
  finish(f, b.id);
  await Promise.all([block.promise, a.promise, b.promise, c.promise]);
  assert.equal(f.client.diagnostics.remoteInFlight, 0);
});
