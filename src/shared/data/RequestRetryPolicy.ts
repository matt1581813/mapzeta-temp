import { ResourceRequestError } from './ResourceRequest.js';
import type { ResourceRetryContext, ResourceRetryPolicy } from './ResourceRequest.js';

/** Default bounded retries for transient network / 408 / 429 / 5xx failures. */
export const DEFAULT_TRANSIENT_RETRY_ATTEMPTS = 2;

/**
 * Determine whether an HTTP status (or undefined for a network drop/timeout) is transient and retryable.
 * Permanent client errors (400..407, 409..428, 430..499, including 404/403/410/416) return false.
 */
export function isTransientHttpStatus(status: number | undefined): boolean {
  return status === undefined || status === 408 || status === 429 || status >= 500;
}

/**
 * Return true when an error represents caller/teardown cancellation (`AbortError`).
 * Aborts must never be retried or counted against streaming circuit-breakers.
 */
export function isAbortError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'AbortError') {
    return true;
  }
  return error instanceof Error && error.name === 'AbortError';
}

/**
 * Extract an HTTP status code from a `ResourceRequestError`, structured worker error, or formatted HTTP message.
 */
export function readErrorHttpStatus(error: unknown): number | undefined {
  if (error instanceof ResourceRequestError) {
    return error.statusCode;
  }
  if (typeof error === 'object' && error !== null && 'statusCode' in error) {
    const code = (error as { readonly statusCode?: unknown }).statusCode;
    if (typeof code === 'number' && Number.isInteger(code) && code >= 100 && code <= 599) {
      return code;
    }
  }
  if (error instanceof Error) {
    const match = /\bHTTP\s+(\d{3})\b|\((\d{3})\)/.exec(error.message);
    if (match !== null) {
      const parsed = Number(match[1] ?? match[2]);
      if (Number.isInteger(parsed) && parsed >= 100 && parsed <= 599) {
        return parsed;
      }
    }
  }
  return undefined;
}

/**
 * Return true for permanent client HTTP failures (4xx excluding 408 Request Timeout and 429 Too Many Requests,
 * e.g. 404 Not Found, 403 Forbidden, 410 Gone, 416 Range Not Satisfiable) that should trip circuit-breakers immediately.
 */
export function isPermanentHttpFailure(error: unknown): boolean {
  if (isAbortError(error)) {
    return false;
  }
  const status = readErrorHttpStatus(error);
  return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/**
 * Return true when a request error looks like a transient network drop, timeout, rate limit, or 5xx failure.
 */
export function isTransientRequestError(error: unknown): boolean {
  if (isAbortError(error)) {
    return false;
  }
  if (error instanceof ResourceRequestError) {
    return isTransientHttpStatus(error.statusCode);
  }
  const status = readErrorHttpStatus(error);
  if (status !== undefined) {
    return isTransientHttpStatus(status);
  }
  if (error instanceof TypeError) {
    return true;
  }
  return error instanceof Error && error.name === 'ResourceRequestError';
}

/**
 * Abort-aware timer delay for bounded backoff retries; resolves false immediately if aborted (no dangling timers).
 */
export function sleepWithAbort(delayMs: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) {
    return Promise.resolve(false);
  }
  if (delayMs <= 0) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const onAbort = (): void => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(false);
      }
    };
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        resolve(true);
      }
    }, delayMs);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Compute short bounded retry delay in milliseconds (attempt 0 -> 200ms, attempt 1 -> 600ms, ...).
 */
export function transientRetryDelayMs(retryIndex: number, baseDelayMs = 200): number {
  return retryIndex <= 0 ? baseDelayMs : baseDelayMs * 3 ** Math.min(retryIndex, 3);
}

/**
 * Single frozen `ResourceRetryPolicy` instance shared across loaders (preserving `ResourceClient` shared-blob coalescing).
 * Retries transient network / 408 / 429 / 5xx failures up to 2 times with 200ms / 600ms backoff; never retries 404/403.
 */
export const DEFAULT_TRANSIENT_RETRY_POLICY: ResourceRetryPolicy = Object.freeze({
  retryAttempts: DEFAULT_TRANSIENT_RETRY_ATTEMPTS,
  retryCallback(context: ResourceRetryContext, error: unknown): boolean | Promise<boolean> {
    if (!isTransientRequestError(error)) {
      return false;
    }
    const delayMs = transientRetryDelayMs(context.retryCount);
    return new Promise((resolve) => setTimeout(() => resolve(true), delayMs));
  },
});
