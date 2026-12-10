import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { ResourceOperation, ResourcePort } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';

interface Packet {
  type: string;
  id: number;
  operation: 'fetch' | 'image';
  options: unknown;
}
/** Native MessagePort effect seam only; sharing/cancellation/admission all execute the product implementation. */
class Port implements ResourcePort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  readonly sent: Packet[] = [];
  /** Capture actual product packets without implementing a service or a sharing algorithm. */
  postMessage(value: unknown): void {
    this.sent.push(value as Packet);
  }
  /** Deliver a native-port event to the actual receiving boundary. */
  emit(value: unknown): void {
    this.onmessage?.({ data: value } as MessageEvent<unknown>);
  }
  start(): void {}
  close(): void {}
}
const clients: ResourceClient[] = [];
/** Close actual clients so failed assertions cannot leave owned operations alive. */
afterEach(() => {
  for (const client of clients) {
    client.destroy();
  }
  clients.length = 0;
});
/**
 * @param maximum Total caller/native-record budget.
 * @param network Actual child in-flight capacity.
 * @returns Product client and controllable native port.
 */
async function _fixture(maximum = 32, network = 8): Promise<{ client: ResourceClient; port: Port }> {
  const port = new Port();
  const opening = ResourceClient.connect(port, { maximumRequests: maximum });
  port.emit({ type: 'ready', version: RESOURCE_PROTOCOL_VERSION, maximumInFlight: network });
  const client = await opening;
  clients.push(client);
  return { client, port };
}
/** Attach a teardown rejection observer; each test still awaits/asserts the unchanged public Promise. */
function _watch<T>(operation: ResourceOperation<T>): ResourceOperation<T> {
  void operation.promise.catch(() => {});
  return operation;
}
/**
 * @returns Only actual network work, excluding cancel and teardown packets.
 */
function _requests(port: Port): Packet[] {
  return port.sent.filter((packet) => packet.type === 'request');
}
/**
 * @param port Native event source.
 * @param id Actual child operation id, distinct from subscriber ids.
 * @param value Encoded transport output.
 */
function _result(port: Port, id: number, value: unknown): void {
  port.emit({
    type: 'result',
    version: RESOURCE_PROTOCOL_VERSION,
    id,
    operation: 'fetch',
    success: true,
    result: value,
  });
}
/**
 * @param port Native event source.
 * @param id Actual child operation id.
 * @param message Native failure message.
 */
function _failure(port: Port, id: number, message = 'failed'): void {
  port.emit({
    type: 'result',
    version: RESOURCE_PROTOCOL_VERSION,
    id,
    operation: 'fetch',
    success: false,
    error: { name: 'Error', message, stack: 'native stack' },
  });
}

describe('ResourceSharing: original Blob sharing assertions and actual cancellation ownership', () => {
  it('coalesces keyed Blob work and gives each subscriber an independent wrapper', async () => {
    const { client, port } = await _fixture();
    const options = { url: 'https://example.com/tile', responseType: 'blob', shareKey: 'source-a/tile-1' };
    const first = _watch(client.fetch(options));
    const second = _watch(client.fetch(options));
    assert.equal(_requests(port).length, 1);
    assert.notEqual(first.id, second.id);
    _result(port, _requests(port)[0]!.id, new Blob(['tile'], { type: 'image/png' }));
    const [a, b] = (await Promise.all([first.promise, second.promise])) as Blob[];
    assert.notEqual(a, b);
    assert.equal(a!.type, 'image/png');
    assert.equal(await a!.text(), 'tile');
    assert.equal(await b!.text(), 'tile');
  });
  it('does not cancel shared native work when one subscriber leaves', async () => {
    const { client, port } = await _fixture();
    const firstSignal = new AbortController();
    const secondSignal = new AbortController();
    const options = { url: 'https://example.com/tile', responseType: 'blob', shareKey: 'source-a/tile-2' };
    const first = _watch(client.fetch({ ...options, signal: firstSignal.signal }));
    const second = _watch(client.fetch({ ...options, signal: secondSignal.signal }));
    firstSignal.abort();
    await assert.rejects(first.promise, { name: 'AbortError' });
    assert.equal(port.sent.filter((packet) => packet.type === 'cancel').length, 0);
    _result(port, _requests(port)[0]!.id, new Blob(['tile']));
    assert.equal(await ((await second.promise) as Blob).text(), 'tile');
    assert.equal(port.sent.filter((packet) => packet.type === 'cancel').length, 0);
  });
  it('cancels once only after the last subscriber and keeps native credit until RESULT', async () => {
    const { client, port } = await _fixture(16, 1);
    const options = { url: 'https://example.com/tile', responseType: 'blob', shareKey: 'tile' };
    const a = _watch(client.fetch(options));
    const b = _watch(client.fetch(options));
    const old = _requests(port)[0]!.id;
    a.cancel();
    a.cancel();
    b.cancel();
    await Promise.all([
      assert.rejects(a.promise, { name: 'AbortError' }),
      assert.rejects(b.promise, { name: 'AbortError' }),
    ]);
    assert.equal(port.sent.filter((packet) => packet.type === 'cancel').length, 1);
    assert.equal(client.diagnostics.remoteInFlight, 1);
    const next = _watch(client.fetch(options));
    assert.equal(_requests(port).length, 1);
    _failure(port, old, 'aborted');
    assert.equal(_requests(port).length, 2);
    assert.notEqual(_requests(port)[1]!.id, old);
    _result(port, _requests(port)[1]!.id, new Blob(['fresh']));
    assert.equal(await ((await next.promise) as Blob).text(), 'fresh');
    assert.equal(client.diagnostics.pending, 0);
  });
  it('keeps different keys, URLs, headers and metadata representations independent', async () => {
    const { client, port } = await _fixture();
    const base = {
      url: 'https://example.com/a',
      responseType: 'blob',
      shareKey: 'a',
      headers: { authorization: 'one' },
    };
    const operations = [
      base,
      { ...base, shareKey: 'b' },
      { ...base, url: 'https://example.com/b' },
      { ...base, headers: { authorization: 'two' } },
      { ...base, includeResponseMetadata: true },
    ].map((options) => _watch(client.fetch(options)));
    assert.equal(_requests(port).length, 5);
    for (const packet of _requests(port)) {
      _result(
        port,
        packet.id,
        (packet.options as { includeResponseMetadata: boolean }).includeResponseMetadata
          ? { body: new Blob(['meta']), status: 200, headers: { etag: 'v1' } }
          : new Blob(['raw'])
      );
    }
    await Promise.all(operations.map((operation) => operation.promise));
  });
  it('shares metadata fetch once but returns independent envelopes, headers and Blob bodies', async () => {
    const { client, port } = await _fixture();
    const options = {
      url: 'https://example.com/tile',
      responseType: 'blob',
      shareKey: 'tile',
      includeResponseMetadata: true,
    };
    const first = _watch(client.fetch(options));
    const second = _watch(client.fetch(options));
    assert.equal(_requests(port).length, 1);
    _result(port, _requests(port)[0]!.id, {
      body: new Blob(['cache-tile'], { type: 'image/png' }),
      status: 200,
      headers: { etag: 'version' },
    });
    const [a, b] = (await Promise.all([first.promise, second.promise])) as {
      body: Blob;
      status: number;
      headers: Record<string, string>;
    }[];
    assert.notEqual(a, b);
    assert.notEqual(a!.body, b!.body);
    assert.notEqual(a!.headers, b!.headers);
    a!.headers.etag = 'caller mutation';
    assert.equal(b!.headers.etag, 'version');
    assert.equal(a!.status, 200);
    assert.equal(await b!.body.text(), 'cache-tile');
  });
  it('does not start a canonical request for an already aborted subscriber', async () => {
    const { client, port } = await _fixture();
    const controller = new AbortController();
    controller.abort();
    const operation = client.fetch({
      url: 'https://example.com/tile',
      responseType: 'blob',
      shareKey: 'tile',
      signal: controller.signal,
    });
    await assert.rejects(operation.promise, { name: 'AbortError' });
    assert.equal(_requests(port).length, 0);
    assert.equal(client.diagnostics.pending, 0);
  });
  it('does not retain completed data or poison a new request after failure', async () => {
    const { client, port } = await _fixture();
    const options = { url: 'https://example.com/tile', responseType: 'blob', shareKey: 'tile' };
    const first = _watch(client.fetch(options));
    const second = _watch(client.fetch(options));
    _failure(port, _requests(port)[0]!.id, 'HTTP failed');
    for (const operation of [first, second]) {
      await assert.rejects(
        operation.promise,
        (error: unknown) =>
          error instanceof Error && error.message === 'HTTP failed' && error.stack === 'native stack'
      );
    }
    const fresh = _watch(client.fetch(options));
    assert.equal(_requests(port).length, 2);
    _result(port, _requests(port)[1]!.id, new Blob(['fresh']));
    await fresh.promise;
    const after = _watch(client.fetch(options));
    assert.equal(_requests(port).length, 3);
    _result(port, _requests(port)[2]!.id, new Blob(['next']));
    await after.promise;
  });
  it('bounds logical subscribers without double-charging their hidden canonical operation', async () => {
    const { client, port } = await _fixture(2);
    const options = { url: 'https://example.com/tile', responseType: 'blob', shareKey: 'tile' };
    const first = _watch(client.fetch(options));
    const second = _watch(client.fetch(options));
    assert.equal(_requests(port).length, 1);
    assert.throws(() => client.fetch(options), { name: 'ResourceCapacityError' });
    assert.throws(() => client.fetch({ url: 'https://example.com/plain' }), {
      name: 'ResourceCapacityError',
    });
    first.cancel();
    await assert.rejects(first.promise, { name: 'AbortError' });
    const plain = _watch(client.fetch({ url: 'https://example.com/plain' }));
    assert.equal(_requests(port).length, 2);
    _result(port, _requests(port)[0]!.id, new Blob(['shared']));
    _result(port, plain.id, 'ordinary');
    await Promise.all([second.promise, plain.promise]);
    assert.equal(client.diagnostics.pending, 0);
  });
  it('rejects all subscribers on connection teardown without leaving pending owners', async () => {
    const { client, port } = await _fixture();
    const options = { url: 'https://example.com/tile', responseType: 'blob', shareKey: 'tile' };
    const first = _watch(client.fetch(options));
    const second = _watch(client.fetch(options));
    client.destroy(new Error('scene ended'));
    await Promise.all([
      assert.rejects(first.promise, /scene ended/),
      assert.rejects(second.promise, /scene ended/),
    ]);
    assert.equal(client.diagnostics.pending, 0);
    assert.equal(port.sent.filter((packet) => packet.type === 'destroy').length, 1);
  });
  it('validates sharing at the new request entry and keeps side-effecting requests unshared', async () => {
    const { client, port } = await _fixture();
    const base = { url: 'https://example.com/tile', responseType: 'blob' };
    for (const options of [
      { ...base, shareKey: '' },
      { ...base, shareKey: 4 },
      { ...base, shareKey: 'tile', method: 'POST', body: 'data' },
      { ...base, shareKey: 'tile', responseType: 'arraybuffer' },
    ]) {
      assert.throws(() => client.fetch(options), TypeError);
    }
    let getterCalls = 0;
    assert.throws(
      () =>
        client.fetch({
          ...base,
          get shareKey() {
            getterCalls++;
            return 'tile';
          },
        }),
      TypeError
    );
    assert.equal(getterCalls, 0);
    assert.equal(_requests(port).length, 0);
  });
  it('keeps ordinary requests independent and never sends the Scene-local share key to the child', async () => {
    const { client, port } = await _fixture();
    const options = { url: 'https://example.com/tile', responseType: 'blob' };
    const first = _watch(client.fetch(options));
    const second = _watch(client.fetch(options));
    const shared = _watch(client.fetch({ ...options, shareKey: 'tile' }));
    assert.equal(_requests(port).length, 3);
    for (const packet of _requests(port)) {
      assert.equal(Object.hasOwn(packet.options as object, 'shareKey'), false);
      _result(port, packet.id, new Blob(['tile']));
    }
    await Promise.all([first.promise, second.promise, shared.promise]);
  });
  it('matches prepared headers without JSON keys and preserves empty-body HTTP metadata', async () => {
    const { client, port } = await _fixture();
    const headers = { a: 'one', b: 'two' };
    const options = {
      url: 'https://example.com/tile',
      responseType: 'blob',
      shareKey: 'tile',
      includeResponseMetadata: true,
    };
    const original = JSON.stringify;
    let first: ResourceOperation<unknown>;
    let second: ResourceOperation<unknown>;
    try {
      JSON.stringify = () => {
        throw new Error('no serialization for sharing');
      };
      first = _watch(client.fetch({ ...options, headers }));
      headers.a = 'mutated';
      second = _watch(client.fetch({ ...options, headers: { b: 'two', a: 'one' } }));
    } finally {
      JSON.stringify = original;
    }
    assert.equal(_requests(port).length, 1);
    _result(port, _requests(port)[0]!.id, { body: undefined, status: 204, headers: { etag: 'empty' } });
    assert.deepEqual(await first!.promise, { body: undefined, status: 204, headers: { etag: 'empty' } });
    assert.deepEqual(await second!.promise, { body: undefined, status: 204, headers: { etag: 'empty' } });
  });
  it('can join existing work when cancelled native records still occupy the full raw record count', async () => {
    const { client, port } = await _fixture(2, 2);
    const base = { url: 'https://example.com/tile', responseType: 'blob', shareKey: 'old' };
    const old = _watch(client.fetch(base));
    old.cancel();
    await assert.rejects(old.promise);
    const first = _watch(client.fetch({ ...base, shareKey: 'live' }));
    const second = _watch(client.fetch({ ...base, shareKey: 'live' }));
    assert.equal(_requests(port).length, 2);
    _failure(port, _requests(port)[0]!.id, 'aborted');
    _result(port, _requests(port)[1]!.id, new Blob(['live']));
    await Promise.all([first.promise, second.promise]);
    assert.equal(client.diagnostics.pending, 0);
  });
});
