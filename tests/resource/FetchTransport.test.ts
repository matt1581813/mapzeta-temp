import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { FetchTransport } from '../../src/resource/transport/FetchTransport.js';
import { ResourceRequestError } from '../../src/shared/data/ResourceRequest.js';
import type { ResponseMetadata } from '../../src/shared/data/ResourceRequest.js';
import type { Document as XmlDocument } from '@xmldom/xmldom';

const responseHeaders = new Headers({
  'Content-Type': 'text/plain; charset=utf-8',
  ETag: '"fixture"',
  'Content-Range': 'bytes 0-3/4',
});
/**
 * @param status Actual HTTP status.
 * @param body Fixture body.
 * @param headers Native header input.
 * @returns Native Response; no product decoding implementation in the fixture.
 */
function createResponse(status: number, body: BodyInit, headers: HeadersInit = responseHeaders): Response {
  return new Response(status === 204 ? undefined : body, { status, headers });
}
/** Restore only the external native fetch seam between migrated cases. */
afterEach(() => mock.restoreAll());

describe('FetchTransport: all 12 original response assertions', () => {
  it('passes method, headers, body, credentials, and signal to Fetch', async () => {
    const fetch = mock.method(globalThis, 'fetch', async () => createResponse(200, 'ok'));
    const controller = new AbortController();
    const headers = { 'X-Test': 'value' };
    const result = await FetchTransport.request({
      url: 'https://example.com/resource',
      method: 'POST',
      headers,
      body: 'payload',
      credentials: 'include',
      responseType: 'text',
      signal: controller.signal,
    });
    assert.equal(result, 'ok');
    const call = fetch.mock.calls[0]!.arguments as unknown as [string, RequestInit];
    assert.equal(call[0], 'https://example.com/resource');
    assert.partialDeepStrictEqual(call[1], {
      method: 'POST',
      headers,
      body: 'payload',
      credentials: 'include',
      signal: controller.signal,
    });
  });
  it('decodes arraybuffer responses', async () => {
    mock.method(globalThis, 'fetch', async () => createResponse(200, new Uint8Array([1, 2, 3])));
    const buffer = await FetchTransport.request({
      url: 'https://example.com/arraybuffer',
      responseType: 'arraybuffer',
    });
    assert.ok(buffer instanceof ArrayBuffer);
    assert.deepEqual([...new Uint8Array(buffer)], [1, 2, 3]);
  });
  it('decodes blob responses and applies overrideMimeType only to the Blob', async () => {
    mock.method(globalThis, 'fetch', async () =>
      createResponse(200, new Uint8Array([4, 5]), { 'Content-Type': 'image/png' })
    );
    const blob = await FetchTransport.request({
      url: 'https://example.com/blob',
      responseType: 'blob',
      overrideMimeType: 'application/custom',
    });
    assert.ok(blob instanceof Blob);
    assert.equal(blob.type, 'application/custom');
  });
  it('decodes empty and text responses with an optional MIME charset override', async () => {
    mock.method(globalThis, 'fetch', async (url: unknown) =>
      String(url).endsWith('override')
        ? createResponse(200, new Uint8Array([0x68, 0, 0x69, 0]), {
            'Content-Type': 'application/octet-stream',
          })
        : createResponse(200, 'text')
    );
    assert.equal(await FetchTransport.request({ url: 'https://example.com/text' }), 'text');
    assert.equal(
      await FetchTransport.request({ url: 'https://example.com/text', responseType: 'text' }),
      'text'
    );
    assert.equal(
      await FetchTransport.request({
        url: 'https://example.com/override',
        responseType: 'text',
        overrideMimeType: 'text/plain; charset=utf-16le',
      }),
      'hi'
    );
  });
  it('decodes JSON responses', async () => {
    mock.method(globalThis, 'fetch', async () => createResponse(200, '{"ok":true}'));
    assert.deepEqual(
      await FetchTransport.request({ url: 'https://example.com/json', responseType: 'json' }),
      { ok: true }
    );
  });
  it('returns response headers for HEAD without reading a body', async () => {
    const response = createResponse(200, 'ignored');
    const body = mock.method(response, 'arrayBuffer');
    mock.method(globalThis, 'fetch', async () => response);
    const headers = (await FetchTransport.request({
      url: 'https://example.com/resource',
      method: 'HEAD',
    })) as Record<string, string>;
    assert.equal(headers.etag, '"fixture"');
    assert.equal(body.mock.callCount(), 0);
  });
  it('returns response headers for OPTIONS without reading a body', async () => {
    const response = createResponse(200, 'ignored');
    const body = mock.method(response, 'arrayBuffer');
    mock.method(globalThis, 'fetch', async () => response);
    const headers = (await FetchTransport.request({
      url: 'https://example.com/resource',
      method: 'OPTIONS',
    })) as Record<string, string>;
    assert.equal(headers['content-range'], 'bytes 0-3/4');
    assert.equal(body.mock.callCount(), 0);
  });
  it('returns undefined for 204', async () => {
    mock.method(globalThis, 'fetch', async () => createResponse(204, ''));
    assert.equal(
      await FetchTransport.request({ url: 'https://example.com/empty', responseType: 'text' }),
      undefined
    );
  });
  it('preserves HTTP error status, decoded body, and response headers', async () => {
    mock.method(globalThis, 'fetch', async () =>
      createResponse(404, 'missing', { 'Content-Type': 'text/plain', ETag: '"missing"' })
    );
    await assert.rejects(
      FetchTransport.request({ url: 'https://example.com/missing', responseType: 'text' }),
      (error: unknown) => {
        assert.ok(error instanceof ResourceRequestError);
        assert.equal(error.statusCode, 404);
        assert.equal(error.response, 'missing');
        assert.equal(error.responseHeaders!.etag, '"missing"');
        return true;
      }
    );
  });
  it('maps non-abort network failures to the request error shape', async () => {
    mock.method(globalThis, 'fetch', async () => {
      throw new TypeError('offline');
    });
    await assert.rejects(FetchTransport.request({ url: 'https://example.com/offline' }), (error: unknown) => {
      assert.ok(error instanceof ResourceRequestError);
      assert.equal(error.statusCode, undefined);
      assert.equal(error.response, undefined);
      assert.equal(error.responseHeaders, undefined);
      return true;
    });
  });
  it('preserves AbortError for request cancellation', async () => {
    mock.method(globalThis, 'fetch', async () => {
      throw new DOMException('aborted', 'AbortError');
    });
    await assert.rejects(
      FetchTransport.request({ url: 'https://example.com/resource' }),
      (error: unknown) => {
        assert.ok(error instanceof DOMException);
        assert.equal(error.name, 'AbortError');
        assert.equal(error.message, 'aborted');
        return true;
      }
    );
  });
  it('decodes document responses with the approved XML parser', async () => {
    mock.method(globalThis, 'fetch', async () => createResponse(200, '<root />'));
    const document = (await FetchTransport.request({
      url: 'https://example.com/document',
      responseType: 'document',
      overrideMimeType: 'text/xml',
    })) as XmlDocument;
    assert.equal(document.documentElement!.nodeName, 'root');
  });
});

describe('FetchTransport: metadata, capture and actual native failure boundaries', () => {
  it('preserves metadata and server headers while MIME override affects only body', async () => {
    mock.method(globalThis, 'fetch', async () =>
      createResponse(200, new Uint8Array([4, 5]), { 'Content-Type': 'image/png', ETag: '"server"' })
    );
    const value = (await FetchTransport.request({
      url: 'https://example.com/tile',
      responseType: 'blob',
      overrideMimeType: 'application/custom',
      includeResponseMetadata: true,
    })) as ResponseMetadata;
    assert.equal(value.status, 200);
    assert.equal(value.headers['content-type'], 'image/png');
    assert.ok(value.body instanceof Blob);
    assert.equal(value.body.type, 'application/custom');
    assert.deepEqual([...new Uint8Array(await value.body.arrayBuffer())], [4, 5]);
  });
  it('accepts a bodyless 304 only for explicit metadata requests', async () => {
    const response = new Response(null, { status: 304, headers: { ETag: '"cached"' } });
    const body = mock.method(response, 'arrayBuffer');
    const fetch = mock.method(globalThis, 'fetch', async () => response);
    assert.deepEqual(
      await FetchTransport.request({
        url: 'https://example.com/tile',
        responseType: 'blob',
        cache: 'no-cache',
        includeResponseMetadata: true,
      }),
      { body: undefined, status: 304, headers: { etag: '"cached"' } }
    );
    assert.equal(body.mock.callCount(), 0);
    assert.equal((fetch.mock.calls[0]!.arguments as unknown as [string, RequestInit])[1].cache, 'no-cache');
    await assert.rejects(
      FetchTransport.request({ url: 'https://example.com/tile' }),
      (error: unknown) => error instanceof ResourceRequestError && error.statusCode === 304
    );
  });
  it('rejects malformed options before native fetch and never executes input getters', async () => {
    const fetch = mock.method(globalThis, 'fetch', async () => createResponse(200, 'ok'));
    for (const changes of [
      { responseType: '__proto__' },
      { cache: 'unknown' },
      { credentials: 'unknown' },
      { includeResponseMetadata: 1 },
      { url: 1 },
      { headers: { x: 1 } },
    ]) {
      await assert.rejects(FetchTransport.request({ url: 'https://example.com/', ...changes }));
    }
    let reads = 0;
    await assert.rejects(
      FetchTransport.request({
        get url() {
          reads++;
          return 'https://example.com/';
        },
      })
    );
    assert.equal(reads, 0);
    assert.equal(fetch.mock.callCount(), 0);
  });
  it('captures mutable headers/options before awaiting the native response', async () => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const fetch = mock.method(globalThis, 'fetch', () => pending);
    const headers = { X: 'before' };
    const options = { url: 'https://example.com/a', responseType: 'text', headers };
    const loading = FetchTransport.request(options);
    headers.X = 'after';
    options.responseType = 'json';
    finish(createResponse(200, 'plain text'));
    assert.equal(await loading, 'plain text');
    const actual = (fetch.mock.calls[0]!.arguments as unknown as [string, RequestInit])[1];
    assert.deepEqual(actual.headers, { X: 'before' });
    assert.equal(Object.hasOwn(actual, 'cache'), false);
  });
  it('propagates decoding failures instead of mapping them to network errors', async () => {
    mock.method(globalThis, 'fetch', async () => createResponse(200, 'bad JSON'));
    await assert.rejects(
      FetchTransport.request({ url: 'https://example.com/a', responseType: 'json' }),
      SyntaxError
    );
    await assert.rejects(
      FetchTransport.request({
        url: 'https://example.com/a',
        overrideMimeType: 'text/plain; charset=invalid-charset',
      }),
      /charset.*invalid-charset/
    );
  });
});
