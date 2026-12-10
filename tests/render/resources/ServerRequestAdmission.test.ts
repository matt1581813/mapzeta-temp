import assert from 'node:assert/strict';
import { afterEach, it } from 'node:test';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { ResourcePort, ResourceOperation } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION as version } from '../../../src/shared/protocol/ResourceProtocol.js';

/** Native port effects only; all scheduling, cancellation and capacity belong to ResourceClient. */
class Port implements ResourcePort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  readonly sent: { type: string; id: number; operation?: string; options?: unknown }[] = [];
  postMessage(value: unknown): void {
    this.sent.push(structuredClone(value) as (typeof this.sent)[number]);
  }
  start(): void {}
  close(): void {}
  /** Supply real wire facts without imitating the admission algorithm. */
  emit(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent<unknown>);
  }
}
const clients: ResourceClient[] = [];
/** Stop actual owners after all intentionally rejected callers have been observed. */
afterEach(() => {
  for (const client of clients) {
    client.destroy();
  }
  clients.length = 0;
});
/**
 * @returns Client with a real native capacity handshake and explicit source/server budget.
 */
async function fixture(scheduling: unknown = { maximumRequestsPerServer: 2 }, limit = 8) {
  const port = new Port();
  const opening = ResourceClient.connect(port, { scheduling });
  port.emit({ type: 'ready', version, maximumInFlight: limit });
  const client = await opening;
  clients.push(client);
  return { client, port };
}
/** Observe intentional teardown rejection while assertions still await the original Promise. */
function request(f: Awaited<ReturnType<typeof fixture>>, url: string): ResourceOperation<unknown> {
  const operation = f.client.fetch({ url });
  void operation.promise.catch(() => {});
  return operation;
}
/**
 * @returns IDs actually transferred to Resource Worker, excluding waiting owners and notices.
 */
function ids(f: Awaited<ReturnType<typeof fixture>>): number[] {
  return f.port.sent.filter((packet) => packet.type === 'request').map((packet) => packet.id);
}
/** Signal actual native completion, including the cancellation tail. */
function finish(
  f: Awaited<ReturnType<typeof fixture>>,
  operation: ResourceOperation<unknown>,
  success = true
): void {
  f.port.emit(
    success
      ? { type: 'result', version, id: operation.id, operation: 'fetch', success: true, result: 'ok' }
      : {
          type: 'result',
          version,
          id: operation.id,
          operation: 'fetch',
          success: false,
          error: { name: 'AbortError', message: 'native stopped' },
        }
  );
}

it('preserves per-server capacity and admits the next waiter only after completion', async () => {
  const f = await fixture();
  const a = request(f, 'https://a.example/1');
  const b = request(f, 'https://a.example/2');
  const c = request(f, 'https://a.example/3');
  assert.deepEqual(ids(f), [a.id, b.id]);
  assert.equal(f.client.serverHasOpenSlots('a.example:443'), false);
  finish(f, a);
  assert.deepEqual(ids(f), [a.id, b.id, c.id]);
  assert.equal(f.client.serverHasOpenSlots('a.example:443'), false);
  finish(f, b);
  finish(f, c);
  await Promise.all([a.promise, b.promise, c.promise]);
  assert.equal(f.client.diagnostics.serverAdmission.serverGroups, 0);
});
it("does not let a blocked server consume another server's free native capacity", async () => {
  const f = await fixture({ maximumRequestsPerServer: 1 }, 2);
  const a = request(f, 'https://a.example/1');
  const waiting = request(f, 'https://a.example/2');
  const b = request(f, 'https://b.example/1');
  assert.deepEqual(ids(f), [a.id, b.id]);
  finish(f, b);
  assert.deepEqual(ids(f), [a.id, b.id]);
  finish(f, a);
  assert.deepEqual(ids(f), [a.id, b.id, waiting.id]);
  finish(f, waiting);
  await Promise.all([a.promise, b.promise, waiting.promise]);
  assert.equal(f.client.diagnostics.serverAdmission.queued, 0);
});
it('retains original custom-server override 23 while respecting the real global cap', async () => {
  const f = await fixture({ maximumRequestsPerServer: 18, requestsByServer: { 'a.example:443': 23 } }, 50);
  const operations = Array.from({ length: 24 }, (_, index) => request(f, `https://a.example/${index}`));
  assert.equal(ids(f).length, 23);
  finish(f, operations[0]!);
  assert.equal(ids(f).length, 24);
  for (const operation of operations.slice(1)) {
    finish(f, operation);
  }
  await Promise.all(operations.map((operation) => operation.promise));
  assert.equal(f.client.diagnostics.serverAdmission.serverGroups, 0);
});
it('preserves single/batch slot queries and applies configuration only at its change entry', async () => {
  const f = await fixture({ maximumRequestsPerServer: 5 });
  const a = request(f, 'https://a.example/1');
  const b = request(f, 'https://a.example/2');
  assert.equal(f.client.serverHasOpenSlots('a.example:443', 3), true);
  assert.equal(f.client.serverHasOpenSlots('a.example:443', 4), false);
  f.client.configureScheduling({ maximumRequestsPerServer: 2 });
  const c = request(f, 'https://a.example/3');
  assert.deepEqual(ids(f), [a.id, b.id]);
  f.client.configureScheduling({ maximumRequestsPerServer: 3 });
  assert.deepEqual(ids(f), [a.id, b.id, c.id]);
  for (const operation of [a, b, c]) {
    finish(f, operation);
  }
  await Promise.all([a.promise, b.promise, c.promise]);
});
it('keeps server and global credit until the cancelled native task actually ends', async () => {
  const f = await fixture({ maximumRequestsPerServer: 1 }, 2);
  const a = request(f, 'https://a.example/1');
  const b = request(f, 'https://a.example/2');
  a.cancel();
  await assert.rejects(a.promise, { name: 'AbortError' });
  assert.deepEqual(ids(f), [a.id]);
  assert.equal(f.client.serverHasOpenSlots('a.example:443'), false);
  assert.equal(f.client.diagnostics.remoteInFlight, 1);
  finish(f, a, false);
  assert.deepEqual(ids(f), [a.id, b.id]);
  finish(f, b);
  await b.promise;
  assert.equal(f.client.diagnostics.serverAdmission.serverGroups, 0);
});
it('removes a queued cancelled owner without a native cancel or stale host record', async () => {
  const f = await fixture({ maximumRequestsPerServer: 0 });
  const a = request(f, 'https://a.example/1');
  assert.deepEqual(ids(f), []);
  a.cancel();
  await assert.rejects(a.promise, { name: 'AbortError' });
  assert.equal(f.port.sent.filter((packet) => packet.type === 'cancel').length, 0);
  assert.equal(f.client.diagnostics.serverAdmission.serverGroups, 0);
  assert.equal(f.client.diagnostics.serverAdmission.queued, 0);
});
it('leaves local URI work subject to global capacity with no fictitious HTTP host', async () => {
  const f = await fixture({ maximumRequestsPerServer: 0 }, 1);
  const a = request(f, 'data:text/plain,a');
  const b = request(f, 'blob:https://a.example/id');
  assert.deepEqual(ids(f), [a.id]);
  finish(f, a);
  assert.deepEqual(ids(f), [a.id, b.id]);
  finish(f, b);
  await Promise.all([a.promise, b.promise]);
  assert.equal(f.client.diagnostics.serverAdmission.serverGroups, 0);
});
it('captures override configuration and rejects malformed updates without changing the active budget', async () => {
  const overrides = { 'a.example:443': 1 };
  const f = await fixture({ maximumRequestsPerServer: 2, requestsByServer: overrides });
  overrides['a.example:443'] = 9;
  const a = request(f, 'https://a.example/1');
  const b = request(f, 'https://a.example/2');
  assert.deepEqual(ids(f), [a.id]);
  assert.throws(() => f.client.configureScheduling({ maximumRequestsPerServer: -1 }), TypeError);
  finish(f, a);
  assert.deepEqual(ids(f), [a.id, b.id]);
  finish(f, b);
  await Promise.all([a.promise, b.promise]);
});
it('applies the server gate to cached byte work while leaving cache controls available', async () => {
  const f = await fixture({ maximumRequestsPerServer: 0 });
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
  const opening = f.client.openCache({ applicationId: 'admission', partitionId: 'test' });
  const initialize = f.port.sent.at(-1)!.id;
  f.port.emit({
    type: 'result',
    version,
    id: initialize,
    operation: 'cache',
    success: true,
    result: { cacheId: initialize, stats },
  });
  const cache = await opening;
  const binding = cache.createSourceBinding('a');
  const bytes = binding.request({ url: 'https://a.example/tile' });
  assert.deepEqual(ids(f), [initialize]);
  const checking = cache.getStats();
  const control = f.port.sent.at(-1)!.id;
  f.port.emit({ type: 'result', version, id: control, operation: 'cache', success: true, result: stats });
  await checking;
  f.client.configureScheduling({ maximumRequestsPerServer: 1 });
  const native = f.port.sent.at(-1)!.id;
  assert.notEqual(native, control);
  f.port.emit({
    type: 'result',
    version,
    id: native,
    operation: 'cache',
    success: true,
    result: { blob: new Blob(['bytes']), requestId: native, tracked: false },
  });
  binding.release(await bytes);
  assert.equal(f.client.diagnostics.serverAdmission.serverGroups, 0);
  assert.equal(cache.diagnostics.owners, 0);
});
