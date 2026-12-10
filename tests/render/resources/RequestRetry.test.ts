import assert from 'node:assert/strict';
import { afterEach, it } from 'node:test';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { ResourceOperation, ResourcePort } from '../../../src/render/resources/ResourceClient.js';
import { ResourceRequestError } from '../../../src/shared/data/ResourceRequest.js';
import { RESOURCE_PROTOCOL_VERSION as version } from '../../../src/shared/protocol/ResourceProtocol.js';

/** External wire boundary only; retry decisions, identity and capacity execute in product code. */
class Port implements ResourcePort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  readonly sent: { type: string; id: number; operation?: string; options?: Record<string, unknown> }[] = [];
  postMessage(value: unknown): void {
    this.sent.push(structuredClone(value) as (typeof this.sent)[number]);
  }
  start(): void {}
  close(): void {}
  /** Deliver an actual external native result envelope. */
  emit(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent<unknown>);
  }
}
interface Context {
  readonly url: string;
  readonly retryCount: number;
  readonly retryAttempts: number;
}
const clients: ResourceClient[] = [];
/** Stop actual owners after each intentionally rejected request has an observer. */
afterEach(() => {
  for (const client of clients) {
    client.destroy();
  }
  clients.length = 0;
});
/**
 * @returns A ready actual client with explicitly bounded native/server queues.
 */
async function fixture(scheduling: unknown = {}) {
  const port = new Port();
  const opening = ResourceClient.connect(port, { scheduling });
  port.emit({ type: 'ready', version, maximumInFlight: 1 });
  const client = await opening;
  clients.push(client);
  return { client, port };
}
/** Retain the actual returned operation while observing intentional failure. */
function watch<T>(operation: ResourceOperation<T>): ResourceOperation<T> {
  void operation.promise.catch(() => {});
  return operation;
}
/**
 * @returns Real native sends, excluding local policy/cancel/teardown messages.
 */
function sent(f: Awaited<ReturnType<typeof fixture>>) {
  return f.port.sent.filter((packet) => packet.type === 'request');
}
/** Deliver one HTTP failure; neither the port nor this test performs retry. */
function fail(f: Awaited<ReturnType<typeof fixture>>, id: number): void {
  f.port.emit({
    type: 'result',
    version,
    id,
    operation: 'fetch',
    success: false,
    error: {
      name: 'ResourceRequestError',
      message: 'HTTP 503',
      statusCode: 503,
      response: 'busy',
      responseHeaders: { 'retry-after': '1' },
    },
  });
}
/** Deliver actual response bytes/facts to the latest native attempt. */
function finish(f: Awaited<ReturnType<typeof fixture>>, id: number, result: unknown = 'ok'): void {
  f.port.emit({ type: 'result', version, id, operation: 'fetch', success: true, result });
}
/** Cross one ordinary event turn so native completion/async callback continuations have actually run. */
async function turn(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

it('keeps retry disabled by default or without a callback', async () => {
  const f = await fixture();
  const a = watch(f.client.fetch({ url: 'https://a.example/plain' }));
  fail(f, a.id);
  await assert.rejects(a.promise, ResourceRequestError);
  const b = watch(f.client.fetch({ url: 'https://a.example/noCallback', retryAttempts: 3 }));
  fail(f, b.id);
  await assert.rejects(b.promise, ResourceRequestError);
  assert.equal(sent(f).length, 2);
});
it('preserves the original callback budget and native failure facts', async () => {
  const f = await fixture();
  const contexts: Context[] = [];
  const errors: unknown[] = [];
  const operation = watch(
    f.client.fetch({
      url: 'https://a.example/a',
      retryAttempts: 3,
      /** Original retry callback approves at most the configured three retries. */
      retryCallback(context: Context, error: unknown) {
        contexts.push(context);
        errors.push(error);
        return true;
      },
    })
  );
  for (let i = 0; i < 4; i++) {
    fail(f, sent(f).at(-1)!.id);
    await turn();
  }
  await assert.rejects(operation.promise, ResourceRequestError);
  assert.deepEqual(
    contexts.map((context) => context.retryCount),
    [0, 1, 2]
  );
  assert.ok(
    contexts.every((context) => context.url === 'https://a.example/a' && context.retryAttempts === 3)
  );
  assert.ok(
    errors.every(
      (error) =>
        error instanceof ResourceRequestError &&
        error.statusCode === 503 &&
        error.response === 'busy' &&
        error.responseHeaders!['retry-after'] === '1'
    )
  );
  assert.equal(new Set(sent(f).map((packet) => packet.id)).size, 4);
  assert.equal(f.client.diagnostics.pending, 0);
});
it('rejects after the original callback returns false without replaying work', async () => {
  const f = await fixture();
  let calls = 0;
  const operation = watch(
    f.client.fetch({
      url: 'https://a.example/a',
      retryAttempts: 2,
      /** A refusal consumes this decision and ends the current operation. */
      retryCallback() {
        calls++;
        return false;
      },
    })
  );
  fail(f, operation.id);
  await assert.rejects(operation.promise, ResourceRequestError);
  assert.equal(calls, 1);
  assert.equal(sent(f).length, 1);
});
it('resolves after one approved retry with immutable prepared transport', async () => {
  const f = await fixture();
  const headers = { X: 'before' };
  const operation = watch(
    f.client.fetch({
      url: 'https://a.example/a',
      headers,
      retryAttempts: 1,
      /** Approve this genuine HTTP failure. */
      retryCallback: async () => true,
    })
  );
  headers.X = 'after';
  fail(f, operation.id);
  await turn();
  const retry = sent(f).at(-1)!;
  assert.notEqual(retry.id, operation.id);
  assert.deepEqual(retry.options!.headers, { X: 'before' });
  assert.equal(Object.hasOwn(retry.options!, 'retryCallback'), false);
  assert.equal(Object.hasOwn(retry.options!, 'retryAttempts'), false);
  finish(f, retry.id, 'recovered');
  assert.equal(await operation.promise, 'recovered');
  assert.equal(f.client.diagnostics.remoteInFlight, 0);
  assert.equal(f.client.diagnostics.serverAdmission.serverGroups, 0);
});
it('preserves callback failure instead of reporting a successful resource', async () => {
  const f = await fixture();
  const reason = new Error('decision failed');
  const operation = watch(
    f.client.fetch({
      url: 'https://a.example/a',
      retryAttempts: 1,
      /** The application policy itself failed; this error must remain visible. */
      retryCallback: async () => {
        throw reason;
      },
    })
  );
  fail(f, operation.id);
  await assert.rejects(operation.promise, (error) => error === reason);
  assert.equal(sent(f).length, 1);
  assert.equal(f.client.diagnostics.pending, 0);
});
it('does not restart a cancelled operation after an asynchronous retry approval', async () => {
  const f = await fixture();
  let decide!: (retry: boolean) => void;
  const operation = watch(
    f.client.fetch({
      url: 'https://a.example/a',
      retryAttempts: 1,
      /** Hold an actual outstanding external decision across cancellation. */
      retryCallback: () =>
        new Promise<boolean>((resolve) => {
          decide = resolve;
        }),
    })
  );
  fail(f, operation.id);
  operation.cancel();
  await assert.rejects(operation.promise, { name: 'AbortError' });
  decide(true);
  await turn();
  assert.equal(sent(f).length, 1);
  assert.equal(f.port.sent.filter((packet) => packet.type === 'cancel').length, 0);
  assert.equal(f.client.diagnostics.pending, 0);
  assert.equal(f.client.diagnostics.serverAdmission.serverGroups, 0);
});
it('keeps pending decisions in the logical owner budget and retires them on destroy', async () => {
  const port = new Port();
  const connecting = ResourceClient.connect(port, { maximumRequests: 1 });
  port.emit({ type: 'ready', version, maximumInFlight: 1 });
  const client = await connecting;
  clients.push(client);
  let decide!: (retry: boolean) => void;
  const operation = watch(
    client.fetch({
      url: 'https://a.example/a',
      retryAttempts: 1,
      /** No native job exists while this bounded logical owner awaits its policy. */
      retryCallback: () =>
        new Promise<boolean>((resolve) => {
          decide = resolve;
        }),
    })
  );
  fail({ client, port }, operation.id);
  assert.equal(client.diagnostics.remoteInFlight, 0);
  assert.equal(client.diagnostics.ownedRequests, 1);
  assert.throws(() => client.fetch({ url: 'https://a.example/b' }), { name: 'ResourceCapacityError' });
  client.destroy();
  await assert.rejects(operation.promise, /destroyed/);
  decide(true);
  await turn();
  assert.equal(sent({ client, port }).length, 1);
  assert.equal(client.diagnostics.ownedRequests, 0);
});
it('readmits retries through current server policy and changed priority', async () => {
  const f = await fixture();
  let decide!: (retry: boolean) => void;
  const operation = watch(
    f.client.fetch(
      {
        url: 'https://a.example/retry',
        retryAttempts: 1,
        /** The server policy and desired priority change while the decision is pending. */
        retryCallback: () =>
          new Promise<boolean>((resolve) => {
            decide = resolve;
          }),
      },
      10
    )
  );
  f.client.configureScheduling({ maximumRequestsPerServer: 0 });
  fail(f, operation.id);
  const other = watch(f.client.fetch({ url: 'https://a.example/other' }, 2));
  operation.setPriority(1);
  decide(true);
  await turn();
  assert.equal(sent(f).length, 1);
  f.client.configureScheduling({ maximumRequestsPerServer: 1 });
  const retry = sent(f).at(-1)!;
  assert.equal(retry.options!.url, 'https://a.example/retry');
  finish(f, retry.id);
  assert.equal(sent(f).at(-1)!.id, other.id);
  finish(f, other.id);
  await Promise.all([operation.promise, other.promise]);
});
it('does not automatically retry local capacity rejection', async () => {
  const f = await fixture({ maximumRequestsPerServer: 0, maximumQueuedRequests: 0 });
  let calls = 0;
  const operation = watch(
    f.client.fetch({
      url: 'https://a.example/a',
      retryAttempts: 100,
      /** This must never run for a request that did not execute natively. */
      retryCallback() {
        calls++;
        return true;
      },
    })
  );
  await assert.rejects(operation.promise, { name: 'ResourceAdmissionError' });
  await turn();
  assert.equal(calls, 0);
  assert.equal(sent(f).length, 0);
});
it('never retries an explicitly aborted native request', async () => {
  const f = await fixture();
  let calls = 0;
  const operation = watch(
    f.client.fetch({
      url: 'https://a.example/a',
      retryAttempts: 1,
      /** Explicit cancellation is terminal even if this policy would approve failures. */
      retryCallback() {
        calls++;
        return true;
      },
    })
  );
  operation.cancel();
  await assert.rejects(operation.promise, { name: 'AbortError' });
  fail(f, operation.id);
  await turn();
  assert.equal(calls, 0);
  assert.equal(sent(f).length, 1);
  assert.equal(f.client.diagnostics.remoteInFlight, 0);
});
it('cancels the actual retried native id and retains its credit until completion', async () => {
  const f = await fixture();
  const controller = new AbortController();
  const operation = watch(
    f.client.fetch({
      url: 'https://a.example/a',
      signal: controller.signal,
      retryAttempts: 1,
      /** One new native attempt follows the first failure. */
      retryCallback: () => true,
    })
  );
  fail(f, operation.id);
  await turn();
  const retry = sent(f).at(-1)!;
  const waiting = watch(f.client.fetch({ url: 'https://a.example/b' }));
  controller.abort();
  await assert.rejects(operation.promise, { name: 'AbortError' });
  assert.equal(f.port.sent.find((packet) => packet.type === 'cancel')!.id, retry.id);
  assert.equal(f.client.diagnostics.remoteInFlight, 1);
  assert.equal(sent(f).length, 2);
  fail(f, retry.id);
  assert.equal(sent(f).at(-1)!.id, waiting.id);
  finish(f, waiting.id);
  await waiting.promise;
  assert.equal(f.client.diagnostics.remoteInFlight, 0);
});
it('cannot settle a newer attempt with an earlier result and reports invalid callback output', async () => {
  const f = await fixture();
  const operation = watch(
    f.client.fetch({
      url: 'https://a.example/a',
      retryAttempts: 1,
      /** Approve one attempt with a fresh native identity. */
      retryCallback: () => true,
    })
  );
  fail(f, operation.id);
  await turn();
  const retry = sent(f).at(-1)!;
  finish(f, operation.id, 'obsolete');
  assert.equal(f.client.diagnostics.remoteInFlight, 1);
  finish(f, retry.id, 'current');
  assert.equal(await operation.promise, 'current');
  const invalid = watch(
    f.client.fetch({
      url: 'https://a.example/invalid',
      retryAttempts: 1,
      /** Unknown application output crosses a runtime boundary; a string must not approve retry. */
      retryCallback: () => 'true',
    })
  );
  fail(f, invalid.id);
  await assert.rejects(invalid.promise, TypeError);
  assert.equal(sent(f).length, 3);
});
it('shares retry work only for equivalent explicit policies and independent subscribers', async () => {
  const f = await fixture();
  let calls = 0;
  /** Equal explicit policy identity allows one canonical retry, not one retry per caller. */
  const callback = () => {
    calls++;
    return true;
  };
  const options = {
    url: 'https://a.example/blob',
    responseType: 'blob',
    shareKey: 'revision',
    retryAttempts: 1,
    retryCallback: callback,
  };
  const a = watch(f.client.fetch(options));
  const b = watch(f.client.fetch(options));
  fail(f, sent(f).at(-1)!.id);
  await turn();
  assert.equal(calls, 1);
  assert.equal(sent(f).length, 2);
  a.cancel();
  await assert.rejects(a.promise, { name: 'AbortError' });
  finish(f, sent(f).at(-1)!.id, new Blob(['recovered']));
  assert.equal(await ((await b.promise) as Blob).text(), 'recovered');
  assert.equal(f.client.diagnostics.sharedSubscribers, 0);
  assert.equal(f.client.diagnostics.sharedEntries, 0);
});
it('isolates different retry policies and rejects malformed input before native execution', async () => {
  const f = await fixture({ maximumRequestsPerServer: 0 });
  /** These policies have different ownership/decisions even with the same source revision. */
  const yes = () => true;
  const no = () => false;
  watch(
    f.client.fetch({
      url: 'https://a.example/blob',
      responseType: 'blob',
      shareKey: 'revision',
      retryAttempts: 1,
      retryCallback: yes,
    })
  );
  watch(
    f.client.fetch({
      url: 'https://a.example/blob',
      responseType: 'blob',
      shareKey: 'revision',
      retryAttempts: 1,
      retryCallback: no,
    })
  );
  assert.equal(f.client.diagnostics.sharedEntries, 2);
  for (const retryAttempts of [-1, 1.5, Infinity, '1']) {
    assert.throws(() => f.client.fetch({ url: 'https://a.example/bad', retryAttempts }), TypeError);
  }
  assert.throws(() => f.client.fetch({ url: 'https://a.example/bad', retryCallback: true }), TypeError);
  assert.equal(sent(f).length, 0);
});
