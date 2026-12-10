import assert from 'node:assert/strict';
import { afterEach, it } from 'node:test';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { ResourceOperation, ResourcePort } from '../../../src/render/resources/ResourceClient.js';
import { ResourceAdmissionError } from '../../../src/shared/data/ResourceAdmissionError.js';
import { RESOURCE_PROTOCOL_VERSION as version } from '../../../src/shared/protocol/ResourceProtocol.js';

/** Native port boundary only; retained/victim selection always comes from product code. */
class Port implements ResourcePort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  readonly sent: { type: string; id: number; operation?: string; options?: Record<string, unknown> }[] = [];
  postMessage(value: unknown): void {
    this.sent.push(structuredClone(value) as (typeof this.sent)[number]);
  }
  start(): void {}
  close(): void {}
  /** Supply actual external result facts. */
  emit(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent<unknown>);
  }
}
const clients: ResourceClient[] = [];
/** Dispose actual owners after intentional rejections have been observed. */
afterEach(() => {
  for (const client of clients) {
    client.destroy();
  }
  clients.length = 0;
});
/**
 * @returns A ready client with explicit native/publication budgets and initial queue policy.
 */
async function fixture(
  scheduling: unknown = { maximumRequestsPerServer: 0 },
  limit = 50,
  maximumRequests = 4096,
  maxPending = 256
) {
  const port = new Port();
  const opening = ResourceClient.connect(port, { scheduling, maximumRequests, publication: { maxPending } });
  port.emit({ type: 'ready', version, maximumInFlight: limit });
  const client = await opening;
  clients.push(client);
  return { client, port };
}
/** Observe rejection for callers intentionally displaced later; keep actual operation identity. */
function watch<T>(operation: ResourceOperation<T>): ResourceOperation<T> {
  void operation.promise.catch(() => {});
  return operation;
}
/**
 * @returns Native sends, excluding local rejection and cancellation metadata.
 */
function sent(f: Awaited<ReturnType<typeof fixture>>) {
  return f.port.sent.filter((packet) => packet.type === 'request');
}
/** Complete one real native operation after it is sent. */
function finish(
  f: Awaited<ReturnType<typeof fixture>>,
  id: number,
  result: unknown = 'ok',
  operation = 'fetch'
): void {
  f.port.emit({ type: 'result', version, id, operation, success: true, result });
}
/** The typed admission failure is retryable; it never impersonates HTTP/decoder success. */
function admissionError(error: unknown): boolean {
  assert.ok(error instanceof ResourceAdmissionError);
  assert.equal(error.retryable, true);
  return true;
}

it('preserves default twenty and low-priority rejection/high-priority replacement', async () => {
  const f = await fixture();
  const medium = Array.from({ length: 20 }, (_, index) =>
    watch(f.client.fetch({ url: `https://a.example/medium/${index}` }, 0.5))
  );
  assert.equal(f.client.diagnostics.serverAdmission.maximumQueuedRequests, 20);
  assert.equal(f.client.diagnostics.serverAdmission.queuedBusiness, 20);
  const low = watch(f.client.fetch({ url: 'https://a.example/low' }, 1));
  await assert.rejects(low.promise, admissionError);
  const high = watch(f.client.fetch({ url: 'https://a.example/high' }, 0));
  await assert.rejects(medium[19]!.promise, admissionError);
  assert.equal(f.client.diagnostics.serverAdmission.queueDrops, 2);
  assert.equal(sent(f).length, 0);
  f.client.configureScheduling({ maximumRequestsPerServer: 50 });
  assert.deepEqual(
    sent(f).map((packet) => packet.id),
    [high.id, ...medium.slice(0, 19).map((operation) => operation.id)]
  );
  for (const packet of sent(f)) {
    finish(f, packet.id);
  }
  await Promise.all([high.promise, ...medium.slice(0, 19).map((operation) => operation.promise)]);
});
it('preserves original 1/3/2 resize including cancelling the highest queued request', async () => {
  const f = await fixture({ maximumRequestsPerServer: 0, maximumQueuedRequests: 1 });
  const first = watch(f.client.fetch({ url: 'https://a.example/first' }, 0));
  const second = watch(f.client.fetch({ url: 'https://a.example/second' }, 1));
  await assert.rejects(second.promise, admissionError);
  f.client.configureScheduling({ maximumQueuedRequests: 3 });
  const third = watch(f.client.fetch({ url: 'https://a.example/third' }, 2));
  const fourth = watch(f.client.fetch({ url: 'https://a.example/fourth' }, 3));
  const fifth = watch(f.client.fetch({ url: 'https://a.example/fifth' }, 4));
  await assert.rejects(fifth.promise, admissionError);
  f.client.configureScheduling({ maximumQueuedRequests: 2 });
  await assert.rejects(first.promise, (error) => {
    admissionError(error);
    assert.equal((error as ResourceAdmissionError).reason, 'queue-resized');
    return true;
  });
  f.client.configureScheduling({ maximumRequestsPerServer: 18 });
  assert.deepEqual(
    sent(f).map((packet) => packet.id),
    [third.id, fourth.id]
  );
  finish(f, third.id);
  finish(f, fourth.id);
  await Promise.all([third.promise, fourth.promise]);
});
it('keeps cache controls outside business waiting capacity', async () => {
  const f = await fixture({ maximumRequestsPerServer: 0, maximumQueuedRequests: 1 }, 1);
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
      enabled: false,
      epoch: 0,
      ttlMs: 60000,
      maxBytes: 67108864,
      maxEntries: 4096,
      maxEntryBytes: 33554432,
      categories: {},
    },
  };
  const opening = f.client.openCache({ applicationId: 'capacity', partitionId: 'test' });
  const init = sent(f).at(-1)!.id;
  finish(f, init, { cacheId: init, stats }, 'cache');
  const cache = await opening;
  const a = watch(f.client.fetch({ url: 'https://a.example/a' }, 1));
  const b = watch(f.client.fetch({ url: 'https://a.example/b' }, 2));
  await assert.rejects(b.promise, admissionError);
  const checking = cache.getStats();
  const control = sent(f).at(-1)!;
  assert.equal(control.options!.action, 'stats');
  finish(f, control.id, stats, 'cache');
  await checking;
  assert.equal(f.client.diagnostics.serverAdmission.queuedBusiness, 1);
  f.client.configureScheduling({ maximumRequestsPerServer: 18 });
  finish(f, a.id);
  await a.promise;
});
it('treats zero as no waiting capacity while allowing immediately executable work', async () => {
  const f = await fixture({ maximumQueuedRequests: 0 }, 1);
  const a = watch(f.client.fetch({ url: 'https://a.example/a' }));
  const b = watch(f.client.fetch({ url: 'https://a.example/b' }));
  assert.equal(sent(f)[0]!.id, a.id);
  await assert.rejects(b.promise, admissionError);
  finish(f, a.id);
  await a.promise;
  const c = watch(f.client.fetch({ url: 'https://a.example/c' }));
  assert.equal(sent(f).at(-1)!.id, c.id);
  finish(f, c.id);
  await c.promise;
  assert.equal(f.client.diagnostics.serverAdmission.queuedBusiness, 0);
});
it('does not reject a ready server just because another saturated server filled the waiting budget', async () => {
  const f = await fixture({ maximumRequestsPerServer: 1, maximumQueuedRequests: 2 }, 3);
  const a = watch(f.client.fetch({ url: 'https://a.example/active' }));
  const waiting = watch(f.client.fetch({ url: 'https://a.example/one' }, 1));
  const later = watch(f.client.fetch({ url: 'https://a.example/two' }, 2));
  const b = watch(f.client.fetch({ url: 'https://b.example/ready' }, 99));
  assert.deepEqual(
    sent(f).map((packet) => packet.id),
    [a.id, b.id]
  );
  assert.equal(f.client.diagnostics.serverAdmission.queueDrops, 0);
  finish(f, b.id);
  finish(f, a.id);
  finish(f, waiting.id);
  finish(f, later.id);
  await Promise.all([a.promise, waiting.promise, later.promise, b.promise]);
});
it('settles one thousand image drop/refill transitions iteratively with no native sends', async () => {
  const f = await fixture({ maximumRequestsPerServer: 0, maximumQueuedRequests: 2048 }, 2, 2048, 2);
  const operations = Array.from({ length: 1000 }, (_, index) =>
    watch(f.client.image({ url: `https://a.example/${index}.png` }, index))
  );
  assert.equal(f.client.diagnostics.admissionOutstanding, 2);
  assert.equal(f.client.diagnostics.waitingPublishedIds.length, 998);
  f.client.configureScheduling({ maximumQueuedRequests: 0 });
  const results = await Promise.allSettled(operations.map((operation) => operation.promise));
  assert.ok(
    results.every((result) => result.status === 'rejected' && result.reason instanceof ResourceAdmissionError)
  );
  const d = f.client.diagnostics;
  assert.equal(d.pending, 0);
  assert.equal(d.ownedRequests, 0);
  assert.equal(d.admissionOutstanding, 0);
  assert.equal(d.waitingPublishedIds.length, 0);
  assert.equal(d.serverAdmission.queuedBusiness, 0);
  assert.equal(d.serverAdmission.serverGroups, 0);
  assert.equal(d.serverAdmission.queueDrops, 1000);
  assert.equal(sent(f).length, 0);
});
it('repairs the worst-request ledger after priority changes and explicit cancellation', async () => {
  const f = await fixture({ maximumRequestsPerServer: 0, maximumQueuedRequests: 4 });
  const operations = [1, 4, 2, 3].map((priority, index) =>
    watch(f.client.fetch({ url: `https://a.example/${index}` }, priority))
  );
  operations[1]!.setPriority(0);
  const a = watch(f.client.fetch({ url: 'https://a.example/negativeOne' }, -1));
  await assert.rejects(operations[3]!.promise, admissionError);
  operations[0]!.setPriority(6);
  const b = watch(f.client.fetch({ url: 'https://a.example/negativeTwo' }, -2));
  await assert.rejects(operations[0]!.promise, admissionError);
  operations[2]!.cancel();
  await assert.rejects(operations[2]!.promise, { name: 'AbortError' });
  f.client.configureScheduling({ maximumRequestsPerServer: 18 });
  assert.deepEqual(
    sent(f).map((packet) => packet.id),
    [b.id, a.id, operations[1]!.id]
  );
  for (const packet of sent(f)) {
    finish(f, packet.id);
  }
  await Promise.all([b.promise, a.promise, operations[1]!.promise]);
  assert.equal(f.client.diagnostics.serverAdmission.queueDrops, 2);
});
it('fails all subscribers of a displaced canonical with the same typed failure and no child cancel', async () => {
  const f = await fixture({ maximumRequestsPerServer: 0, maximumQueuedRequests: 1 });
  const options = { url: 'https://a.example/shared', responseType: 'blob', shareKey: 'same' };
  const a = watch(f.client.fetch(options, 5));
  const b = watch(f.client.fetch(options, 2));
  const high = watch(f.client.fetch({ url: 'https://a.example/high' }, 1));
  await Promise.all([assert.rejects(a.promise, admissionError), assert.rejects(b.promise, admissionError)]);
  assert.equal(f.client.diagnostics.sharedSubscribers, 0);
  assert.equal(f.client.diagnostics.sharedEntries, 0);
  assert.equal(f.port.sent.filter((packet) => packet.type === 'cancel').length, 0);
  f.client.configureScheduling({ maximumRequestsPerServer: 18 });
  finish(f, high.id);
  await high.promise;
  assert.equal(f.client.diagnostics.ownedRequests, 0);
});
