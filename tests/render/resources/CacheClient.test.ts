import assert from 'node:assert/strict';
import { afterEach, it } from 'node:test';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { CacheClient } from '../../../src/render/resources/CacheClient.js';
import type { ResourcePort } from '../../../src/render/resources/ResourceClient.js';
import {
  RESOURCE_PROTOCOL_VERSION as version,
  readResourceReply,
} from '../../../src/shared/protocol/ResourceProtocol.js';
import { readCacheCommand } from '../../../src/shared/protocol/CacheProtocol.js';

/** A native-port effect seam; cache policy/storage are never implemented here. */
class Port implements ResourcePort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  readonly sent: { type: string; id: number; operation?: string; options?: Record<string, unknown> }[] = [];
  postMessage(message: unknown): void {
    this.sent.push(structuredClone(message) as (typeof this.sent)[number]);
  }
  start(): void {}
  close(): void {}
  /** Deliver facts from the native side to the real protocol owner. */
  emit(value: unknown): void {
    this.onmessage?.({ data: value } as MessageEvent<unknown>);
  }
}
const clients: ResourceClient[] = [];
const control = {
  enabled: false,
  epoch: 0,
  ttlMs: 86400000,
  maxBytes: 67108864,
  maxEntries: 4096,
  maxEntryBytes: 33554432,
  categories: {},
};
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
  control,
};
const record = {
  sourceId: 'a',
  authPartition: 'public',
  contentRevision: '1',
  enabled: true,
  epoch: 0,
  policyEpoch: 1,
};
/** Teardown observes actual ResourceClient cancellation rather than emitting invented successful results. */
afterEach(() => {
  for (const client of clients) {
    client.destroy();
  }
  clients.length = 0;
});
/**
 * @returns Actual client with bounded native port; optional cache opening remains a real pending operation.
 */
async function fixture(limit = 4) {
  const port = new Port();
  const opening = ResourceClient.connect(port);
  port.emit({ type: 'ready', version, maximumInFlight: limit });
  const client = await opening;
  clients.push(client);
  return { client, port };
}
/**
 * @param f Port fixture.
 * @param id Actual native request.
 * @param result Native completion facts.
 */
function result(f: Awaited<ReturnType<typeof fixture>>, id: number, value: unknown): void {
  f.port.emit({ type: 'result', version, id, operation: 'cache', success: true, result: value });
}
/**
 * @returns Ready actual facade; only the external native result is supplied by this unit seam.
 */
async function opened(limit = 4) {
  const f = await fixture(limit);
  const opening = f.client.openCache({ applicationId: 'test', partitionId: 'p' });
  const id = f.port.sent.at(-1)!.id;
  result(f, id, { cacheId: id, stats });
  return { ...f, cache: await opening };
}

it('requires the current cache-capable protocol version and rejects old peers', () => {
  assert.equal(version, 12);
  assert.throws(() => readResourceReply({ type: 'ready', version: 11, maximumInFlight: 1 }), /version/);
  assert.throws(() => readResourceReply({ type: 'ready', version: 10, maximumInFlight: 1 }));
  assert.throws(() => readResourceReply({ type: 'ready', version: 9, maximumInFlight: 1 }), /version/);
  assert.throws(() => readResourceReply({ type: 'ready', version: 8, maximumInFlight: 1 }), /version/);
  assert.throws(() => readResourceReply({ type: 'ready', version: 7, maximumInFlight: 1 }), /version/);
  assert.throws(() => readResourceReply({ type: 'ready', version: 6, maximumInFlight: 1 }), /version/);
  assert.throws(() => readResourceReply({ type: 'ready', version: 2, maximumInFlight: 1 }), /version/);
  assert.throws(() => readResourceReply({ type: 'ready', version: 3, maximumInFlight: 1 }), /version/);
  assert.throws(() => readResourceReply({ type: 'ready', version: 4, maximumInFlight: 1 }), /version/);
  assert.throws(() => readResourceReply({ type: 'ready', version: 5, maximumInFlight: 1 }), /version/);
});
it('keeps initialization pending until real child open completes, outside publication', async () => {
  const f = await fixture();
  f.client.setFramePending(true);
  const opening = f.client.openCache({ applicationId: 'test', partitionId: 'p' });
  let settled = false;
  void opening.then(() => {
    settled = true;
  });
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(f.client.diagnostics.admissionOutstanding, 0);
  const id = f.port.sent.at(-1)!.id;
  assert.deepEqual(f.port.sent.at(-1)!.options, {
    action: 'initialize',
    options: { applicationId: 'test', partitionId: 'p' },
  });
  result(f, id, { cacheId: id, stats });
  const cache = await opening;
  assert.ok(cache instanceof CacheClient);
  assert.equal(cache.id, id);
  assert.equal(cache.active, true);
  assert.equal(f.client.diagnostics.pending, 0);
});
it('rejects a second partition while initialization or an active connection owns it', async () => {
  const f = await fixture();
  const opening = f.client.openCache({ applicationId: 'test', partitionId: 'p' });
  await assert.rejects(f.client.openCache({ applicationId: 'test', partitionId: 'q' }), /already/);
  const id = f.port.sent.at(-1)!.id;
  result(f, id, { cacheId: id, stats });
  await opening;
  await assert.rejects(f.client.openCache({ applicationId: 'test', partitionId: 'q' }), /already/);
  assert.equal(f.port.sent.length, 1);
});
it('retains original registration objects locally and never clones provider functions', async () => {
  const f = await opened();
  const provider = { cannotClone() {} };
  const registration = { ...record, provider, policy: { ttlMs: 10 } };
  const events: unknown[] = [];
  const order: string[] = [];
  f.cache.sourceRegistered.addEventListener((options, source) => {
    events.push(options, source);
    order.push('registered');
  });
  f.cache.invalidated.addEventListener(() => order.push('invalidated'));
  const registering = f.cache.registerSource(registration);
  const packet = f.port.sent.at(-1)!;
  assert.deepEqual(packet.options, {
    action: 'register',
    cacheId: f.cache.id,
    registration: { sourceId: 'a', authPartition: 'public', contentRevision: '1', policy: { ttlMs: 10 } },
  });
  f.port.emit({
    type: 'cacheEvent',
    version,
    event: 'registered',
    cacheId: f.cache.id,
    requestId: packet.id,
    record,
  });
  f.port.emit({ type: 'cacheEvent', version, event: 'invalidated', cacheId: f.cache.id, sourceId: 'a' });
  result(f, packet.id, record);
  assert.deepEqual(await registering, record);
  assert.equal(events[0], registration);
  assert.deepEqual(order, ['registered', 'invalidated']);
  assert.equal(f.cache.diagnostics.registrations, 0);
});
it('captures mutable policy and invalidation arrays before any native wait', async () => {
  const f = await opened();
  const policy = { enabled: true, ttlMs: 10 };
  const changing = f.cache.configure(policy);
  policy.ttlMs = 99;
  assert.deepEqual(f.port.sent.at(-1)!.options, {
    action: 'configure',
    cacheId: f.cache.id,
    policy: { enabled: true, ttlMs: 10 },
  });
  result(f, f.port.sent.at(-1)!.id, { ...control, enabled: true, ttlMs: 10, epoch: 1 });
  await changing;
  const keys = ['a'.repeat(64)];
  const invalidating = f.cache.invalidate({ sourceId: 'a', keys });
  keys[0] = 'b'.repeat(64);
  assert.deepEqual(f.port.sent.at(-1)!.options, {
    action: 'invalidate',
    cacheId: f.cache.id,
    scope: { sourceId: 'a', keys: ['a'.repeat(64)] },
  });
  result(f, f.port.sent.at(-1)!.id, { applied: true, deleted: 0, physicalComplete: true });
  await invalidating;
});
it('preserves original source policy restrictions without sending invalid options', async () => {
  const f = await opened();
  const before = f.port.sent.length;
  await assert.rejects(f.cache.configure({ session: true }), TypeError);
  await assert.rejects(f.cache.configureSource('a', { maxBytes: 10 }), TypeError);
  await assert.rejects(f.cache.invalidate({ keys: ['bad'] }), TypeError);
  assert.equal(f.port.sent.length, before);
  assert.equal(f.client.active, true);
});
it('uses the existing native request limit for controls and returns no publication credit', async () => {
  const f = await opened(1);
  const a = f.cache.getStats();
  const b = f.cache.getStats();
  const id = f.port.sent.at(-1)!.id;
  assert.equal(f.client.diagnostics.remoteInFlight, 1);
  assert.equal(f.client.diagnostics.admissionOutstanding, 0);
  assert.equal(f.port.sent.length, 2);
  result(f, id, stats);
  await a;
  const next = f.port.sent.at(-1)!;
  assert.notEqual(next.id, id);
  result(f, next.id, stats);
  await b;
  assert.equal(f.client.diagnostics.remoteInFlight, 0);
  assert.equal(f.cache.diagnostics.pending, 0);
});
it('propagates child initialization failure and allows a new distinct connection', async () => {
  const f = await fixture();
  const first = f.client.openCache({ applicationId: 'test', partitionId: 'p' });
  const old = f.port.sent.at(-1)!.id;
  f.port.emit({
    type: 'result',
    version,
    id: old,
    operation: 'cache',
    success: false,
    error: { name: 'Error', message: 'native open failed' },
  });
  await assert.rejects(first, /native open failed/);
  const next = f.client.openCache({ applicationId: 'test', partitionId: 'p' });
  const id = f.port.sent.at(-1)!.id;
  assert.notEqual(id, old);
  result(f, id, { cacheId: id, stats });
  assert.equal((await next).active, true);
});
it('retires a cache without destroying the resource channel and ignores old events', async () => {
  const f = await opened();
  const old = f.cache.id;
  const closing = f.cache.destroy();
  assert.equal(f.cache.active, false);
  const packet = f.port.sent.at(-1)!;
  assert.deepEqual(packet.options, { action: 'destroy', cacheId: old });
  result(f, packet.id, undefined);
  await closing;
  await assert.rejects(f.cache.getStats(), /closed|destroyed/);
  const next = f.client.openCache({ applicationId: 'test', partitionId: 'p' });
  const id = f.port.sent.at(-1)!.id;
  result(f, id, { cacheId: id, stats });
  const cache = await next;
  let changed = 0;
  cache.invalidated.addEventListener(() => {
    changed++;
  });
  f.port.emit({ type: 'cacheEvent', version, event: 'invalidated', cacheId: old, sourceId: 'a' });
  assert.equal(changed, 0);
  assert.equal(f.client.active, true);
  assert.notEqual(id, old);
});
it('fails all waiting controls on a child failure without local cache fallback', async () => {
  const f = await opened();
  const a = f.cache.getStats();
  const b = f.cache.registerSource({ sourceId: 'a', authPartition: 'public', contentRevision: '1' });
  f.port.emit({ type: 'fault', version, error: { name: 'Error', message: 'child crashed' } });
  await assert.rejects(a, /child crashed/);
  await assert.rejects(b, /child crashed/);
  await assert.rejects(f.cache.getStats(), /child crashed/);
  assert.equal(f.cache.active, false);
  assert.equal(f.cache.diagnostics.registrations, 0);
  assert.equal(f.cache.diagnostics.pending, 0);
});
it('closes malformed cache events rather than reporting success', async () => {
  const f = await opened();
  const pending = f.cache.getStats();
  f.port.emit({
    type: 'cacheEvent',
    version,
    event: 'registered',
    cacheId: f.cache.id,
    requestId: 1,
    record: { ...record, epoch: -1 },
  });
  await assert.rejects(pending, /epoch/);
  assert.equal(f.client.active, false);
  assert.equal(f.cache.active, false);
});
it('rejects invalid command actions and partition identities at the direct receive boundary', () => {
  assert.throws(() => readCacheCommand({ action: 'execute', cacheId: 1 }), TypeError);
  assert.throws(() => readCacheCommand({ action: 'stats', cacheId: 0 }), TypeError);
  assert.throws(() => readCacheCommand({ action: 'stats', cacheId: 1, provider() {} }), TypeError);
  assert.deepEqual(readCacheCommand({ action: 'clear', cacheId: 1, scope: {} }), {
    action: 'clear',
    cacheId: 1,
    scope: {},
  });
});
