import { FetchTransport } from '../../../src/resource/transport/FetchTransport.js';
import { ResourceRequestError } from '../../../src/shared/data/ResourceRequest.js';
import type { ResponseMetadata } from '../../../src/shared/data/ResourceRequest.js';
import type { Document as XmlDocument } from '@xmldom/xmldom';
interface TestScope {
  onmessage: ((event: MessageEvent<{ origin: string }>) => void) | null;
  postMessage(value: unknown): void;
  close(): void;
}
const scope = self as unknown as TestScope;

/**
 * @param origin Actual local HTTP fixture server.
 * @returns Native request/decoding/error/cancellation evidence from this Worker.
 */
async function run(origin: string): Promise<unknown> {
  const echo = await FetchTransport.request({
    url: `${origin}/echo`,
    method: 'POST',
    headers: { 'X-Test': 'value' },
    body: 'payload',
    credentials: 'include',
    responseType: 'json',
  });
  const binary = (await FetchTransport.request({
    url: `${origin}/binary`,
    responseType: 'arraybuffer',
  })) as ArrayBuffer;
  const blob = (await FetchTransport.request({
    url: `${origin}/binary`,
    responseType: 'blob',
    overrideMimeType: 'application/custom',
    includeResponseMetadata: true,
  })) as ResponseMetadata;
  const charset = await FetchTransport.request({
    url: `${origin}/charset`,
    overrideMimeType: 'text/plain; charset=utf-16le',
  });
  const document = (await FetchTransport.request({
    url: `${origin}/xml`,
    responseType: 'document',
    overrideMimeType: 'text/xml',
  })) as XmlDocument;
  const head = await FetchTransport.request({ url: `${origin}/headers`, method: 'HEAD' });
  const options = await FetchTransport.request({ url: `${origin}/headers`, method: 'OPTIONS' });
  const empty = await FetchTransport.request({ url: `${origin}/empty` });
  const notModified = await FetchTransport.request({
    url: `${origin}/notModified`,
    responseType: 'blob',
    includeResponseMetadata: true,
    cache: 'no-cache',
  });
  let http: unknown;
  let network: unknown;
  let abort: unknown;
  try {
    await FetchTransport.request({ url: `${origin}/missing` });
  } catch (error) {
    if (!(error instanceof ResourceRequestError)) {
      throw error;
    }
    http = { statusCode: error.statusCode, response: error.response, etag: error.responseHeaders!.etag };
  }
  try {
    await FetchTransport.request({ url: `${origin}/disconnect` });
  } catch (error) {
    if (!(error instanceof ResourceRequestError)) {
      throw error;
    }
    network = {
      name: error.name,
      statusCode: error.statusCode,
      response: error.response,
      headers: error.responseHeaders,
    };
  }
  const controller = new AbortController();
  const loading = FetchTransport.request({ url: `${origin}/slow`, signal: controller.signal });
  /** Cancel only this real HTTP operation; this timer never drives or substitutes a render frame. */
  const cancellation = setTimeout(() => controller.abort(), 100);
  try {
    await loading;
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error;
    }
    abort = { name: error.name };
  } finally {
    clearTimeout(cancellation);
  }
  return {
    echo,
    binary: [...new Uint8Array(binary)],
    blob: {
      status: blob.status,
      type: (blob.body as Blob).type,
      bytes: [...new Uint8Array(await (blob.body as Blob).arrayBuffer())],
      serverType: blob.headers['content-type'],
    },
    charset,
    xml: document.documentElement!.nodeName,
    head,
    options,
    empty,
    notModified,
    http,
    network,
    abort,
  };
}
/** Retain actual request failures instead of converting them into empty successful data. */
scope.onmessage = async (event): Promise<void> => {
  try {
    scope.postMessage({ type: 'result', result: await run(event.data.origin) });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) });
  } finally {
    scope.close();
  }
};
