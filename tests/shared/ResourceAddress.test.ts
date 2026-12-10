import assert from 'node:assert/strict';
import { afterEach, it } from 'node:test';
import {
  readResourceEnvironment,
  resolveResourceUrl,
  getResourceServerKey,
} from '../../src/shared/data/ResourceAddress.js';
import { ResourceClient } from '../../src/render/resources/ResourceClient.js';
import type { ResourcePort } from '../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION as version } from '../../src/shared/protocol/ResourceProtocol.js';

/** Native port seam; address preparation, cache key preparation and request lifetime remain production behavior. */
class Port implements ResourcePort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  readonly sent: { type: string; id: number; operation?: string; options?: Record<string, unknown> }[] = [];
  postMessage(value: unknown): void {
    this.sent.push(structuredClone(value) as (typeof this.sent)[number]);
  }
  start(): void {}
  close(): void {}
  /** Supply only actual native response fields. */
  emit(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent<unknown>);
  }
}
const clients: ResourceClient[] = [];
/** Dispose real owners; every pending caller in the tests explicitly observes teardown. */
afterEach(() => {
  for (const client of clients) {
    client.destroy();
  }
  clients.length = 0;
});
/**
 * @returns Actual client on a native effect seam, with a connection-scoped page environment.
 */
async function fixture(pageBaseUrl: string) {
  const port = new Port();
  const connecting = ResourceClient.connect(port, { environment: { pageBaseUrl } });
  port.emit({ type: 'ready', version, maximumInFlight: 4 });
  const client = await connecting;
  clients.push(client);
  return { port, client };
}

it('preserves original normalized/frozen page URL facts', () => {
  const value = readResourceEnvironment({ pageBaseUrl: 'https://example.com/app/index.html' });
  assert.deepEqual(value, {
    pageBaseUrl: 'https://example.com/app/index.html',
    pageOrigin: 'https://example.com',
    pageProtocol: 'https:',
  });
  assert.ok(Object.isFrozen(value));
});
it('preserves default-port canonicalization and rejects inconsistent facts', () => {
  assert.equal(
    readResourceEnvironment({
      pageBaseUrl: 'https://example.com:443/app/',
      pageOrigin: 'https://example.com',
      pageProtocol: 'https:',
    }).pageBaseUrl,
    'https://example.com/app/'
  );
  assert.throws(
    () =>
      readResourceEnvironment({
        pageBaseUrl: 'https://example.com/app/',
        pageOrigin: 'http://example.com',
        pageProtocol: 'https:',
      }),
    TypeError
  );
  assert.throws(() => readResourceEnvironment({ pageBaseUrl: 'relative/path' }), TypeError);
});
it('isolates page facts per connection instead of retaining global generations', async () => {
  const first = await fixture('https://first.example/app/');
  const second = await fixture('https://second.example/app/');
  const snapshot = second.client.environment;
  first.client.destroy();
  assert.equal(second.client.environment, snapshot);
  assert.equal(second.client.environment!.pageOrigin, 'https://second.example');
  const next = await fixture('https://next.example/');
  assert.equal(next.client.environment!.pageOrigin, 'https://next.example');
});
it('preserves original http/https and Worker-relative server keys', () => {
  assert.equal(getResourceServerKey('https://test.invalid/1'), 'test.invalid:443');
  assert.equal(getResourceServerKey('http://test.invalid/1'), 'test.invalid:80');
  assert.equal(
    getResourceServerKey(
      'tiles/0/0/0.png',
      readResourceEnvironment({ pageBaseUrl: 'https://page.example/app/index.html' })
    ),
    'page.example:443'
  );
  assert.equal(
    getResourceServerKey(
      'tiles/0/0/0.png',
      readResourceEnvironment({ pageBaseUrl: 'http://page.example/app/index.html' })
    ),
    'page.example:80'
  );
});
it('handles explicit ports, IPv6, data/blob local sources and rejects unbased relative input', () => {
  assert.equal(getResourceServerKey('https://example.com:8443/tile'), 'example.com:8443');
  assert.equal(getResourceServerKey('https://[::1]/tile'), '[::1]:443');
  assert.equal(getResourceServerKey('data:text/plain,x'), undefined);
  assert.equal(getResourceServerKey('blob:https://example.com/id'), undefined);
  assert.throws(() => resolveResourceUrl('tile'), TypeError);
});
it('resolves once at the fetch ingress and shares relative/absolute Blob work', async () => {
  const f = await fixture('https://example.com/app/index.html');
  const a = f.client.fetch({ url: 'tiles/a', responseType: 'blob', shareKey: 'image' });
  const b = f.client.fetch({
    url: 'https://example.com/app/tiles/a',
    responseType: 'blob',
    shareKey: 'image',
  });
  const packet = f.port.sent.at(-1)!;
  assert.equal(packet.options!.url, 'https://example.com/app/tiles/a');
  assert.equal(f.port.sent.length, 1);
  f.port.emit({
    type: 'result',
    version,
    id: packet.id,
    operation: 'fetch',
    success: true,
    result: new Blob(['bytes']),
  });
  const [x, y] = await Promise.all([a.promise, b.promise]);
  assert.notEqual(x, y);
});
it('resolves image transport before native execution and rejects a missing page base', async () => {
  const f = await fixture('https://example.com/app/index.html');
  const image = f.client.image({ url: '../tile.png' });
  void image.promise.catch(() => {});
  const packet = f.port.sent.at(-1)!;
  assert.equal((packet.options!.request as { url: string }).url, 'https://example.com/tile.png');
  image.cancel();
  await assert.rejects(image.promise, { name: 'AbortError' });
  const port = new Port();
  const connecting = ResourceClient.connect(port);
  port.emit({ type: 'ready', version, maximumInFlight: 1 });
  const direct = await connecting;
  clients.push(direct);
  assert.throws(() => direct.fetch({ url: 'tile' }), TypeError);
  assert.equal(port.sent.length, 0);
});
