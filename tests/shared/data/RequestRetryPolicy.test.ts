import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_TRANSIENT_RETRY_ATTEMPTS,
  DEFAULT_TRANSIENT_RETRY_POLICY,
  isAbortError,
  isPermanentHttpFailure,
  isTransientHttpStatus,
  isTransientRequestError,
  readErrorHttpStatus,
  sleepWithAbort,
  transientRetryDelayMs,
} from '../../../src/shared/data/RequestRetryPolicy.js';
import { ResourceRequestError } from '../../../src/shared/data/ResourceRequest.js';

test('RequestRetryPolicy classifies transient vs permanent HTTP statuses and AbortErrors', () => {
  assert.equal(DEFAULT_TRANSIENT_RETRY_ATTEMPTS, 2);
  assert.equal(isTransientHttpStatus(undefined), true);
  assert.equal(isTransientHttpStatus(408), true);
  assert.equal(isTransientHttpStatus(429), true);
  assert.equal(isTransientHttpStatus(500), true);
  assert.equal(isTransientHttpStatus(503), true);
  assert.equal(isTransientHttpStatus(400), false);
  assert.equal(isTransientHttpStatus(403), false);
  assert.equal(isTransientHttpStatus(404), false);
  assert.equal(isTransientHttpStatus(410), false);
  assert.equal(isTransientHttpStatus(416), false);

  const abortErr = new DOMException('Cancelled', 'AbortError');
  const err404 = new ResourceRequestError(404);
  const err403 = new ResourceRequestError(403);
  const err408 = new ResourceRequestError(408);
  const err429 = new ResourceRequestError(429);
  const err503 = new ResourceRequestError(503);
  const netErr = new ResourceRequestError(undefined);
  const formatted404 = new Error('MZN fetch failed (404): https://example.test/p.bin');

  assert.equal(isAbortError(abortErr), true);
  assert.equal(isAbortError(err404), false);

  assert.equal(readErrorHttpStatus(err404), 404);
  assert.equal(readErrorHttpStatus(formatted404), 404);
  assert.equal(readErrorHttpStatus(netErr), undefined);

  assert.equal(isPermanentHttpFailure(err404), true);
  assert.equal(isPermanentHttpFailure(err403), true);
  assert.equal(isPermanentHttpFailure(formatted404), true);
  assert.equal(isPermanentHttpFailure(err408), false);
  assert.equal(isPermanentHttpFailure(err429), false);
  assert.equal(isPermanentHttpFailure(err503), false);
  assert.equal(isPermanentHttpFailure(netErr), false);
  assert.equal(isPermanentHttpFailure(abortErr), false);

  assert.equal(isTransientRequestError(err503), true);
  assert.equal(isTransientRequestError(err429), true);
  assert.equal(isTransientRequestError(err408), true);
  assert.equal(isTransientRequestError(netErr), true);
  assert.equal(isTransientRequestError(new TypeError('Failed to fetch')), true);
  assert.equal(isTransientRequestError(err404), false);
  assert.equal(isTransientRequestError(err403), false);
  assert.equal(isTransientRequestError(abortErr), false);
});

test('RequestRetryPolicy backoff schedule, abortable sleep, and frozen ResourceRetryPolicy behave as expected', async () => {
  assert.equal(transientRetryDelayMs(0), 200);
  assert.equal(transientRetryDelayMs(1), 600);
  assert.equal(transientRetryDelayMs(2), 1800);

  assert.equal(await sleepWithAbort(0), true);
  assert.equal(await sleepWithAbort(5), true);

  const preAborted = new AbortController();
  preAborted.abort();
  assert.equal(await sleepWithAbort(5000, preAborted.signal), false);

  const midAbort = new AbortController();
  const sleepPromise = sleepWithAbort(5000, midAbort.signal);
  midAbort.abort();
  assert.equal(await sleepPromise, false);

  assert.equal(Object.isFrozen(DEFAULT_TRANSIENT_RETRY_POLICY), true);
  assert.equal(DEFAULT_TRANSIENT_RETRY_POLICY.retryAttempts, 2);

  const ctx = { url: 'https://example.test/page.bin', retryCount: 0, retryAttempts: 2 };
  assert.equal(DEFAULT_TRANSIENT_RETRY_POLICY.retryCallback(ctx, new ResourceRequestError(404)), false);
  assert.equal(
    DEFAULT_TRANSIENT_RETRY_POLICY.retryCallback(ctx, new DOMException('Aborted', 'AbortError')),
    false
  );
  assert.equal(
    await DEFAULT_TRANSIENT_RETRY_POLICY.retryCallback(ctx, new ResourceRequestError(503)),
    true
  );
});
