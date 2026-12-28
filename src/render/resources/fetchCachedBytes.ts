import type { CacheBinding } from './CacheByteClient.js';
import type { ResourceClient } from './ResourceClient.js';
import {
  DEFAULT_TRANSIENT_RETRY_ATTEMPTS,
  DEFAULT_TRANSIENT_RETRY_POLICY,
  isTransientRequestError,
  sleepWithAbort,
  transientRetryDelayMs,
} from '../../shared/data/RequestRetryPolicy.js';

const MAX_CACHE_KEY_LENGTH = 256;

function fnv1aHex(input: string, seed: number): string {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * Construct a deterministic cache identifier guaranteed to satisfy `readCacheIdentifier` (<= 256 chars)
 * while preserving the entire trailing suffix (such as `#bytes=start-end`) verbatim.
 */
export function buildBoundedCacheKey(base: string, suffix = ''): string {
  const full = suffix.length > 0 ? `${base}${suffix}` : base;
  if (full.length <= MAX_CACHE_KEY_LENGTH) {
    return full;
  }
  const digest = `${fnv1aHex(base, 0x811c9dc5)}${fnv1aHex(base, 0x9e3779b9)}`;
  const tail = `~${digest}${suffix}`;
  if (tail.length >= MAX_CACHE_KEY_LENGTH) {
    return `${fnv1aHex(full, 0x811c9dc5)}${fnv1aHex(full, 0x9e3779b9)}`.slice(0, MAX_CACHE_KEY_LENGTH);
  }
  const maxPrefix = MAX_CACHE_KEY_LENGTH - tail.length;
  return `${base.slice(0, maxPrefix)}${tail}`;
}

export interface FetchCachedOptions {
  readonly resources: ResourceClient;
  readonly cacheBinding?: CacheBinding | undefined;
  readonly url: string;
  readonly signal?: AbortSignal | undefined;
  readonly priority?: number | undefined;
  /** Optional explicit cache key (<= 256 chars). Leave undefined on whole-file fetches to let native cache derive it. */
  readonly cacheKey?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly responseType?: 'arraybuffer' | 'blob' | undefined;
  readonly onProgress?: ((loadedBytes: number, totalBytes: number) => void) | undefined;
  readonly onSettled?: ((stats: { readonly bytes: number; readonly fromCache: boolean; readonly ok: boolean }) => void) | undefined;
}

export interface FetchCachedRangeOptions extends Omit<FetchCachedOptions, 'headers' | 'responseType'> {
  readonly startByte: number;
  readonly endByteExclusive: number;
}

export interface CachedResourceHandle {
  readonly fromCache: boolean;
  toArrayBuffer(): Promise<ArrayBuffer>;
  toImageBitmap(): Promise<ImageBitmap>;
  release(): void;
}

export interface CachedBytesResult {
  readonly buffer: ArrayBuffer;
  readonly fromCache: boolean;
}

export interface CachedBitmapResult {
  readonly bitmap: ImageBitmap;
  readonly fromCache: boolean;
}

/**
 * Two-stage cached resource acquisition separating download completion from payload materialization.
 * Callers that fetch multiple large buffers concurrently can materialize and parse one channel at a time
 * while guaranteeing exact accept/reject/release semantics on `CacheBinding`.
 */
export async function fetchCachedResourceHandle(options: FetchCachedOptions): Promise<CachedResourceHandle> {
  const {
    resources,
    cacheBinding,
    url,
    signal,
    priority = 15,
    cacheKey,
    headers,
    responseType = 'arraybuffer',
    onProgress,
    onSettled,
  } = options;

  let settled = false;
  const notifySettled = (bytes: number, fromCache: boolean, ok: boolean): void => {
    if (!settled) {
      settled = true;
      onSettled?.({ bytes, fromCache, ok });
    }
  };

  try {
    if (cacheBinding !== undefined) {
      const req: Record<string, unknown> = { url };
      if (cacheKey !== undefined) {
        req.cacheKey = cacheKey;
      }
      if (headers !== undefined) {
        req.headers = headers;
      }
      if (signal !== undefined) {
        req.signal = signal;
      }
      let blob!: Blob;
      for (let attempt = 0; ; attempt++) {
        try {
          const op = cacheBinding.requestOperation(req, priority, onProgress);
          blob = await op.promise;
          break;
        } catch (error) {
          if (
            attempt >= DEFAULT_TRANSIENT_RETRY_ATTEMPTS ||
            signal?.aborted ||
            !isTransientRequestError(error)
          ) {
            throw error;
          }
          const okToRetry = await sleepWithAbort(transientRetryDelayMs(attempt), signal);
          if (!okToRetry) {
            throw error;
          }
        }
      }
      const fromCache = cacheBinding.isCacheHit?.(blob) === true;
      let released = false;
      let accepted = false;

      const acceptOnce = (): void => {
        if (!accepted) {
          cacheBinding.accept(blob);
          accepted = true;
        }
      };
      const rejectIfUnaccepted = (): void => {
        if (!accepted) {
          cacheBinding.reject(blob);
        }
      };

      return {
        fromCache,
        toArrayBuffer: async () => {
          try {
            const buf = await blob.arrayBuffer();
            acceptOnce();
            notifySettled(buf.byteLength, fromCache, true);
            return buf;
          } catch (error) {
            rejectIfUnaccepted();
            notifySettled(0, fromCache, false);
            throw error;
          }
        },
        toImageBitmap: async () => {
          try {
            const bmp = await createImageBitmap(blob);
            acceptOnce();
            notifySettled(blob.size, fromCache, true);
            return bmp;
          } catch (error) {
            rejectIfUnaccepted();
            notifySettled(0, fromCache, false);
            throw error;
          }
        },
        release: () => {
          if (!released) {
            released = true;
            notifySettled(0, fromCache, false);
            cacheBinding.release(blob);
          }
        },
      };
    }

    const fetchReq: {
      url: string;
      responseType: 'arraybuffer' | 'blob';
      headers?: Readonly<Record<string, string>>;
      signal?: AbortSignal;
      retryAttempts: number;
      retryCallback: typeof DEFAULT_TRANSIENT_RETRY_POLICY.retryCallback;
    } = {
      url,
      responseType,
      retryAttempts: DEFAULT_TRANSIENT_RETRY_POLICY.retryAttempts,
      retryCallback: DEFAULT_TRANSIENT_RETRY_POLICY.retryCallback,
    };
    if (headers !== undefined) {
      fetchReq.headers = headers;
    }
    if (signal !== undefined) {
      fetchReq.signal = signal;
    }
    const op = resources.fetch(fetchReq, priority, onProgress);
    const result = (await op.promise) as ArrayBuffer | Blob | { readonly blob: Blob };

    return {
      fromCache: false,
      toArrayBuffer: async () => {
        try {
          let buf: ArrayBuffer;
          if (result instanceof ArrayBuffer) {
            buf = result;
          } else {
            const blob = result instanceof Blob ? result : result.blob;
            buf = await blob.arrayBuffer();
          }
          notifySettled(buf.byteLength, false, true);
          return buf;
        } catch (error) {
          notifySettled(0, false, false);
          throw error;
        }
      },
      toImageBitmap: async () => {
        try {
          const blob =
            result instanceof Blob
              ? result
              : result instanceof ArrayBuffer
                ? new Blob([result])
                : result.blob;
          signal?.throwIfAborted();
          const bmp = await createImageBitmap(blob);
          notifySettled(blob.size, false, true);
          return bmp;
        } catch (error) {
          notifySettled(0, false, false);
          throw error;
        }
      },
      release: () => {
        notifySettled(0, false, false);
      },
    };
  } catch (error) {
    notifySettled(0, false, false);
    throw error;
  }
}

/** One-shot cached ArrayBuffer fetch with automatic CacheBinding accept/reject/release handling. */
export async function fetchCachedBytes(options: FetchCachedOptions): Promise<CachedBytesResult> {
  const handle = await fetchCachedResourceHandle(options);
  try {
    const buffer = await handle.toArrayBuffer();
    return { buffer, fromCache: handle.fromCache };
  } finally {
    handle.release();
  }
}

/** One-shot cached ImageBitmap fetch with automatic CacheBinding accept/reject/release handling. */
export async function fetchCachedImageBitmap(options: FetchCachedOptions): Promise<CachedBitmapResult> {
  const handle = await fetchCachedResourceHandle({ ...options, responseType: 'blob' });
  try {
    const bitmap = await handle.toImageBitmap();
    return { bitmap, fromCache: handle.fromCache };
  } finally {
    handle.release();
  }
}

/**
 * Cached HTTP Range fetch with bounded deterministic cache key (`<= 256` chars preserving `#bytes=start-end`)
 * and graceful 200 OK full-body slicing fallback.
 */
export async function fetchCachedRangeBytes(options: FetchCachedRangeOptions): Promise<CachedBytesResult> {
  const { startByte, endByteExclusive, url, cacheKey, ...rest } = options;
  const endInclusive = Math.max(startByte, endByteExclusive - 1);
  const expectedLen = endByteExclusive - startByte;
  const rangeHeader = `bytes=${startByte}-${endInclusive}`;
  const boundedKey = cacheKey ?? buildBoundedCacheKey(url, `#${rangeHeader}`);

  const { buffer, fromCache } = await fetchCachedBytes({
    ...rest,
    url,
    cacheKey: boundedKey,
    headers: { Range: rangeHeader },
    responseType: 'arraybuffer',
  });

  if (buffer.byteLength > expectedLen && startByte + expectedLen <= buffer.byteLength) {
    return { buffer: buffer.slice(startByte, endByteExclusive), fromCache };
  }
  return { buffer, fromCache };
}
