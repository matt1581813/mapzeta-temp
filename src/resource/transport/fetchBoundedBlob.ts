import { ResourceRequestError } from '../../shared/data/ResourceRequest.js';
import type { FetchRequest, ResponseMetadata } from '../../shared/data/ResourceRequest.js';

export interface BoundedBlobBody {
  readonly byteLength: number;
  readonly range?: { readonly offset: number; readonly total: number };
}

/** Receives an already admitted immutable object or exact range, bounding allocation before reading the response. */
export async function fetchBoundedBlob(
  request: FetchRequest,
  expected: BoundedBlobBody
): Promise<ResponseMetadata<Blob>> {
  const { byteLength, range } = expected;
  const headers = new Headers(request.headers);
  const interval = range === undefined ? undefined : `${range.offset}-${range.offset + byteLength - 1}`;
  if (interval !== undefined) {
    headers.set('Range', `bytes=${interval}`);
  }
  const response = await fetch(request.url, {
    headers,
    credentials: request.credentials,
    ...(request.cache === undefined ? {} : { cache: request.cache }),
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  });
  const responseHeaders = Object.fromEntries(response.headers);
  if (response.status !== (range === undefined ? 200 : 206) || response.body === null) {
    await response.body?.cancel();
    throw new ResourceRequestError(response.status, undefined, responseHeaders);
  }
  if (range !== undefined && response.headers.get('Content-Range') !== `bytes ${interval}/${range.total}`) {
    await response.body.cancel();
    throw new RangeError('Resource Content-Range mismatch.');
  }
  const bytes = new Uint8Array(byteLength);
  const reader = response.body.getReader();
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (received + value.byteLength > byteLength) {
        throw new RangeError('Resource encoded length mismatch.');
      }
      bytes.set(value, received);
      received += value.byteLength;
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  if (received !== byteLength) {
    throw new RangeError('Resource encoded length mismatch.');
  }
  return { body: new Blob([bytes]), status: response.status, headers: responseHeaders };
}
