import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { afterEach, it } from 'node:test';
import { ModelSourceLoader } from '../../../src/render/resources/ModelSourceLoader.js';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { ResourcePort } from '../../../src/render/resources/ResourceClient.js';
import { GltfAsset } from '../../../src/resource/loaders/GltfAsset.js';
import {
  RESOURCE_PROTOCOL_VERSION as version,
  readResourceReady,
} from '../../../src/shared/protocol/ResourceProtocol.js';

/** Only native port effects are supplied; coordination, scheduling and publication run production code. */
class Port implements ResourcePort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  readonly sent: { type: string; id: number; operation: string; options: Record<string, unknown> }[] = [];
  postMessage(value: unknown): void {
    this.sent.push(structuredClone(value) as (typeof this.sent)[number]);
  }
  start(): void {}
  close(): void {}
  /** Deliver actual native result facts, without coordinating another implementation. */
  emit(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent<unknown>);
  }
}
const input = await readFile('tests/browser/gltfAsset/fixtures/Box.gltf');
const source = new Blob([input]);
const asset = GltfAsset.parse(new TextEncoder().encode(input.toString()).buffer).prepare();
const owners: { client: ResourceClient; models: ModelSourceLoader }[] = [];
/** Stop actual owners after their expected failures have an observer. */
afterEach(() => {
  for (const { client, models } of owners) {
    models.destroy();
    client.destroy();
  }
  owners.length = 0;
});
/**
 * @returns Ready bounded native client and its actual content loader; no Scene/provider substitute.
 */
async function fixture(maximumRequests = 4096, maxPending = 2) {
  const port = new Port();
  const opening = ResourceClient.connect(port, {
    maximumRequests,
    publication: { maxPending },
    environment: { pageBaseUrl: 'https://app.example/view/index.html' },
  });
  port.emit({ type: 'ready', version, maximumInFlight: 1 });
  const client = await opening;
  const models = new ModelSourceLoader(client);
  owners.push({ client, models });
  return { client, models, port };
}
/** Observe intentional rejection without replacing its actual operation. */
function watch<T extends { promise: Promise<unknown> }>(operation: T): T {
  void operation.promise.catch(() => {});
  return operation;
}
/**
 * @returns Actual native sends only, excluding local drops/cancellation.
 */
function sent(f: Awaited<ReturnType<typeof fixture>>) {
  return f.port.sent.filter((packet) => packet.type === 'request');
}
/** Cross one event turn after external result/publication continuations. */
async function turn(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}
/** Complete one native job and its real publication turn. */
async function finish(
  f: Awaited<ReturnType<typeof fixture>>,
  result: unknown,
  operation = 'fetch',
  id = sent(f).at(-1)!.id
): Promise<void> {
  f.port.emit({ type: 'result', version, id, operation, success: true, result });
  await f.client.publications.drain();
  await turn();
}

it('loads inline data through actual fetch/model stages and resolves relative root addresses once', async () => {
  const f = await fixture();
  const operation = watch(f.models.load({ url: '../models/Box.gltf' }));
  assert.equal(sent(f)[0]!.options.url, 'https://app.example/models/Box.gltf');
  assert.equal(sent(f)[0]!.options.responseType, 'blob');
  await finish(f, source);
  const prepare = sent(f).at(-1)!;
  assert.equal(prepare.operation, 'model');
  assert.ok(prepare.options.source instanceof Blob);
  await finish(f, { kind: 'asset', asset }, 'model');
  assert.equal((await operation.promise).draws.length, 1);
  assert.equal(f.models.diagnostics.pending, 0);
  assert.equal(f.client.diagnostics.pending, 0);
  assert.equal(f.client.diagnostics.serverAdmission.serverGroups, 0);
});
it('resolves external buffers against the model URL and fetches duplicate addresses once', async () => {
  const f = await fixture();
  const operation = watch(
    f.models.load({
      url: 'https://assets.example/parts/Box.gltf',
      headers: { X: 'model' },
      credentials: 'include',
    })
  );
  await finish(f, source);
  await finish(
    f,
    {
      kind: 'dependencies',
      dependencies: [
        { index: 0, uri: 'mesh/geometry.bin' },
        { index: 1, uri: 'mesh/geometry.bin' },
      ],
    },
    'model'
  );
  const dependency = sent(f).at(-1)!;
  assert.equal(dependency.options.url, 'https://assets.example/parts/mesh/geometry.bin');
  assert.deepEqual(dependency.options.headers, { X: 'model' });
  assert.equal(dependency.options.credentials, 'include');
  await finish(f, new Blob(['geometry bytes']));
  const prepared = sent(f).at(-1)!;
  assert.equal(prepared.operation, 'model');
  const buffers = prepared.options.buffers as Blob[];
  assert.equal(buffers[0], buffers[1]);
  await finish(f, { kind: 'asset', asset }, 'model');
  await operation.promise;
  assert.equal(sent(f).filter((packet) => packet.operation === 'fetch').length, 2);
  assert.equal(f.models.diagnostics.pending, 0);
});
it('updates waiting dependency priority through the existing scheduler', async () => {
  const f = await fixture();
  const operation = watch(f.models.load({ url: 'https://a.example/Box.gltf' }, 10));
  await finish(f, source);
  f.client.configureScheduling({ maximumRequestsPerServer: 0 });
  await finish(f, { kind: 'dependencies', dependencies: [{ index: 0, uri: 'geometry.bin' }] }, 'model');
  const other = watch(f.client.fetch({ url: 'https://a.example/other' }, 2));
  operation.setPriority(1);
  f.client.configureScheduling({ maximumRequestsPerServer: 1 });
  assert.equal(sent(f).at(-1)!.options.url, 'https://a.example/geometry.bin');
  await finish(f, new Blob(['geometry']));
  assert.equal(sent(f).at(-1)!.id, other.id);
  await finish(f, 'ok');
  await other.promise;
  await finish(f, { kind: 'asset', asset }, 'model');
  await operation.promise;
});
it('cancels the live root operation and retains actual native credit until its late result', async () => {
  const f = await fixture();
  const operation = watch(f.models.load({ url: 'https://a.example/Box.gltf' }));
  const root = sent(f)[0]!;
  operation.cancel();
  await assert.rejects(operation.promise, { name: 'AbortError' });
  assert.equal(f.models.diagnostics.pending, 0);
  assert.equal(f.client.diagnostics.remoteInFlight, 1);
  assert.equal(f.port.sent.filter((packet) => packet.type === 'cancel').length, 1);
  assert.equal(f.port.sent.find((packet) => packet.type === 'cancel')!.id, root.id);
  await finish(f, source, 'fetch', root.id);
  assert.equal(sent(f).length, 1);
  assert.equal(f.client.diagnostics.remoteInFlight, 0);
});
it('does not publish a cancelled model held behind the real frame publication gate', async () => {
  const f = await fixture();
  const operation = watch(f.models.load({ url: 'https://a.example/Box.gltf' }));
  await finish(f, source);
  f.client.setFramePending(true);
  const current = sent(f).at(-1)!;
  f.port.emit({
    type: 'result',
    version,
    id: current.id,
    operation: 'model',
    success: true,
    result: { kind: 'asset', asset },
  });
  operation.cancel();
  await assert.rejects(operation.promise, { name: 'AbortError' });
  assert.equal(f.client.diagnostics.admissionOutstanding, 1);
  f.client.setFramePending(false);
  await f.client.publications.drain();
  await turn();
  assert.equal(f.client.diagnostics.admissionOutstanding, 0);
  assert.equal(f.client.diagnostics.pending, 0);
  assert.equal(f.models.diagnostics.pending, 0);
});
it('source destruction cancels its dependency while the shared resource connection remains usable', async () => {
  const f = await fixture();
  const operation = watch(f.models.load({ url: 'https://a.example/Box.gltf' }));
  await finish(f, source);
  await finish(f, { kind: 'dependencies', dependencies: [{ index: 0, uri: 'geometry.bin' }] }, 'model');
  const dependency = sent(f).at(-1)!;
  f.models.destroy();
  await assert.rejects(operation.promise, /destroyed/);
  await finish(f, new Blob(['late']), 'fetch', dependency.id);
  assert.equal(f.client.active, true);
  assert.throws(() => f.models.load({ url: 'https://a.example/late' }), /destroyed|closed/);
  const next = watch(f.client.fetch({ url: 'https://a.example/health' }));
  await finish(f, 'healthy');
  assert.equal(await next.promise, 'healthy');
});
it('preserves actual HTTP and unsupported asset failures without retrying preparation', async () => {
  const f = await fixture();
  const failed = watch(f.models.load({ url: 'https://a.example/missing' }));
  const root = sent(f).at(-1)!;
  f.port.emit({
    type: 'result',
    version,
    id: root.id,
    operation: 'fetch',
    success: false,
    error: { name: 'ResourceRequestError', message: 'missing', statusCode: 404 },
  });
  await assert.rejects(failed.promise, { name: 'ResourceRequestError', statusCode: 404 });
  const unsupported = watch(f.models.load({ url: 'https://a.example/unsupported' }));
  await finish(f, source);
  const prepare = sent(f).at(-1)!;
  f.port.emit({
    type: 'result',
    version,
    id: prepare.id,
    operation: 'model',
    success: false,
    error: { name: 'Error', message: 'Only opaque baseColorFactor is supported' },
  });
  await f.client.publications.drain();
  await assert.rejects(unsupported.promise, /baseColorFactor/);
  assert.equal(f.models.diagnostics.pending, 0);
  assert.equal(f.client.active, true);
});
it('bounds loading coordinators and rejects empty HTTP model bodies', async () => {
  const f = await fixture(1);
  const operation = watch(f.models.load({ url: 'https://a.example/Box.gltf' }));
  assert.throws(() => f.models.load({ url: 'https://a.example/other' }), { name: 'ResourceCapacityError' });
  await finish(f, undefined);
  await assert.rejects(operation.promise, /Blob|body|bytes/);
  assert.equal(f.models.diagnostics.pending, 0);
});
it('shares explicit immutable root downloads while preparing independent asset outputs', async () => {
  const f = await fixture();
  const options = { url: 'https://a.example/Box.gltf', shareKey: 'revision' };
  const a = watch(f.models.load(options));
  const b = watch(f.models.load(options));
  assert.equal(sent(f).length, 1);
  await finish(f, source);
  assert.equal(sent(f).at(-1)!.operation, 'model');
  await finish(f, { kind: 'asset', asset }, 'model');
  await finish(f, { kind: 'asset', asset }, 'model');
  const values = await Promise.all([a.promise, b.promise]);
  assert.equal(values.length, 2);
  assert.equal(sent(f).filter((packet) => packet.operation === 'fetch').length, 1);
  assert.equal(f.client.diagnostics.sharedSubscribers, 0);
  assert.equal(f.models.diagnostics.pending, 0);
});
it('keeps model preparation under the existing publication admission capacity', async () => {
  const f = await fixture(4096, 1);
  const a = watch(f.client.prepareModel({ source }));
  const b = watch(f.client.prepareModel({ source }));
  assert.equal(sent(f).length, 1);
  f.client.setFramePending(true);
  const first = sent(f)[0]!;
  f.port.emit({
    type: 'result',
    version,
    id: first.id,
    operation: 'model',
    success: true,
    result: { kind: 'asset', asset },
  });
  assert.equal(f.client.publications.diagnostics.pending, 1);
  assert.equal(sent(f).length, 1);
  f.client.setFramePending(false);
  await f.client.publications.drain();
  await a.promise;
  assert.equal(sent(f).length, 2);
  await finish(f, { kind: 'asset', asset }, 'model');
  await b.promise;
  assert.equal(f.client.publications.diagnostics.rejected, 0);
  assert.equal(f.client.diagnostics.admissionOutstanding, 0);
});
it('validates new preparation/result boundaries and rejects old v4 peers', async () => {
  assert.equal(version, 23);
  assert.throws(() => readResourceReady({ type: 'ready', version: 22, maximumInFlight: 1 }), TypeError);
  assert.throws(() => readResourceReady({ type: 'ready', version: 11, maximumInFlight: 1 }), TypeError);
  assert.throws(() => readResourceReady({ type: 'ready', version: 10, maximumInFlight: 1 }));
  assert.throws(() => readResourceReady({ type: 'ready', version: 4, maximumInFlight: 1 }), TypeError);
  const f = await fixture();
  assert.throws(() => f.client.prepareModel({ source: 'not Blob' }), TypeError);
  const operation = watch(f.models.load({ url: 'https://a.example/Box.gltf' }));
  await finish(f, source);
  const prepare = sent(f).at(-1)!;
  f.port.emit({
    type: 'result',
    version,
    id: prepare.id,
    operation: 'model',
    success: true,
    result: {
      kind: 'asset',
      asset: { geometries: [{ positions: [0, 0, 0], indices: [0, 1, 2] }], draws: [] },
    },
  });
  await assert.rejects(operation.promise, /position|geometry|Float32/i);
  assert.equal(f.client.active, false);
  assert.equal(f.models.diagnostics.pending, 0);
});
it('keeps retry policy local and cancels a shared root without aborting another model', async () => {
  const f = await fixture();
  let calls = 0;
  /** Retry policy is the owning Scene function, never part of a native model/fetch packet. */
  const retryCallback = () => {
    calls++;
    return true;
  };
  const options = {
    url: 'https://a.example/Box.gltf',
    shareKey: 'revision',
    retryAttempts: 1,
    retryCallback,
  };
  const a = watch(f.models.load(options));
  const b = watch(f.models.load(options));
  const root = sent(f)[0]!;
  a.cancel();
  await assert.rejects(a.promise, { name: 'AbortError' });
  assert.equal(f.port.sent.filter((packet) => packet.type === 'cancel').length, 0);
  f.port.emit({
    type: 'result',
    version,
    id: root.id,
    operation: 'fetch',
    success: false,
    error: { name: 'ResourceRequestError', message: 'HTTP 503', statusCode: 503 },
  });
  await turn();
  assert.equal(calls, 1);
  assert.equal(sent(f).at(-1)!.operation, 'fetch');
  assert.equal(Object.hasOwn(sent(f).at(-1)!.options, 'retryCallback'), false);
  await finish(f, source);
  await finish(f, { kind: 'asset', asset }, 'model');
  await b.promise;
  assert.equal(f.models.diagnostics.pending, 0);
});
