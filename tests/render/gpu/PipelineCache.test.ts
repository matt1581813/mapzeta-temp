import assert from 'node:assert/strict';
import test from 'node:test';
import { PipelineHandle } from '../../../src/render/gpu/shaders/PipelineHandle.js';
import { PipelineCache } from '../../../src/render/gpu/shaders/PipelineCache.js';

/** Only native GPU pipeline identities/completion are replaced; every lifecycle operation is production code. */
function _native(): GPURenderPipeline {
  return {} as GPURenderPipeline;
}
/** Resolve/reject native compilation at a deterministic external completion boundary. */
function _deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** Original handle case rejects resolution/failure outside the compiling state and resolves ready to its own handle. */
test('enforces one-shot pipeline handle transitions', async () => {
  const handle = new PipelineHandle<GPURenderPipeline>({ pipelineKey: 'transition', deviceGeneration: 2 });
  assert.throws(() => handle.resolve(_native()), /resolution cannot start from queued/);
  handle.beginCompilation();
  handle.resolve(_native());
  assert.throws(() => handle.resolve(_native()), /resolution cannot start from ready/);
  assert.throws(() => handle.fail(new Error('duplicate')), /failure cannot start from ready/);
  assert.equal(await handle.ready, handle);
});
/** Original cache case coalesces native preparation and reclaims the native object at final consumer release. */
test('deduplicates pending pipelines and reclaims after final release', async () => {
  const cache = new PipelineCache<GPURenderPipeline>({ deviceGeneration: 2 });
  const native = _deferred<{ pipeline: GPURenderPipeline }>();
  let creates = 0;
  const options = {
    pipelineKey: 'pending',
    deviceGeneration: 2,
    compile: () => {
      creates++;
      return native.promise;
    },
  };
  const first = cache.acquirePipeline(options);
  const second = cache.acquirePipeline(options);
  native.resolve({ pipeline: _native() });
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a, b);
  assert.equal(creates, 1);
  assert.equal(a.refCount, 2);
  cache.release(a);
  cache.release(b);
  assert.equal(a.pipeline, undefined);
  assert.equal(cache.size, 0);
  assert.equal((await a.ready).pipeline, undefined);
});
/** Original cache case keeps native failures while preventing an old owner from rebinding another device. */
test('negative-caches pipeline failure and blocks generation rebinding', async () => {
  const cache = new PipelineCache<GPURenderPipeline>({ deviceGeneration: 3 });
  let calls = 0;
  const options = {
    pipelineKey: 'bad',
    deviceGeneration: 3,
    compile(): never {
      calls++;
      throw new Error('pipeline failure');
    },
  };
  await assert.rejects(cache.acquirePipeline(options), /pipeline failure/);
  await assert.rejects(cache.acquirePipeline(options));
  assert.equal(calls, 1);
  assert.equal(cache.getStatistics().negativeHit, 1);
  cache.invalidateGeneration(4);
  assert.equal(cache.isDestroyed(), true);
});
/** Original cache case permits an explicit failed-entry invalidation to retry real native work. */
test('invalidates negative entries before a requested retry', async () => {
  const cache = new PipelineCache<GPURenderPipeline>({ deviceGeneration: 6 });
  let calls = 0;
  const options = {
    pipelineKey: 'retry',
    deviceGeneration: 6,
    compile() {
      calls++;
      if (calls === 1) {
        throw new Error('retryable');
      }
      return { pipeline: _native() };
    },
  };
  await assert.rejects(cache.acquirePipeline(options));
  assert.equal(cache.invalidate('retry'), true);
  const handle = await cache.acquirePipeline(options);
  assert.equal(calls, 2);
  cache.release(handle);
});
/** Original cache case leaves outstanding logical references releasable after native ownership is cleared. */
test('releases retained pipeline handles after cache destruction', async () => {
  const cache = new PipelineCache<GPURenderPipeline>({ deviceGeneration: 6 });
  const handle = await cache.acquirePipeline({
    pipelineKey: 'destroy',
    deviceGeneration: 6,
    compile: () => ({ pipeline: _native() }),
  });
  cache.destroy();
  assert.equal(handle.state, 'destroyed');
  assert.equal(handle.refCount, 1);
  assert.equal(handle.pipeline, undefined);
  assert.equal(cache.release(handle), 0);
});
/** Original cache case makes invalidation observable immediately without destroying the still-current device owner. */
test('invalidates a ready entry and drops its native pipeline', async () => {
  const cache = new PipelineCache<GPURenderPipeline>({ deviceGeneration: 6 });
  const handle = await cache.acquirePipeline({
    pipelineKey: 'ready',
    deviceGeneration: 6,
    compile: () => ({ pipeline: _native() }),
  });
  assert.equal(cache.invalidate('ready'), true);
  assert.equal(handle.state, 'stale');
  assert.equal(handle.pipeline, undefined);
  assert.equal(cache.size, 0);
  assert.equal(cache.release(handle), 0);
  assert.equal(cache.isDestroyed(), false);
});
/** Original cache case protects a replacement from an older native operation finishing with the same key. */
test('does not republish an invalidated pipeline over its replacement', async () => {
  const cache = new PipelineCache<GPURenderPipeline>({ deviceGeneration: 7 });
  const native = _deferred<{ pipeline: GPURenderPipeline }>();
  const pending = cache.acquirePipeline({
    pipelineKey: 'replace',
    deviceGeneration: 7,
    compile: () => native.promise,
  });
  assert.equal(cache.invalidate('replace'), true);
  const replacement = await cache.acquirePipeline({
    pipelineKey: 'replace',
    deviceGeneration: 7,
    compile: () => ({ pipeline: _native() }),
  });
  native.resolve({ pipeline: _native() });
  await assert.rejects(pending);
  assert.equal(cache.getHandle('replace'), replacement);
  assert.equal(cache.getStatistics().negativeSize, 0);
  cache.release(replacement);
});
/** Original cache case prevents a callback rejection from repopulating failures after the device was lost. */
test('does not negative-cache late failure after device loss', async () => {
  const cache = new PipelineCache<GPURenderPipeline>({ deviceGeneration: 4 });
  const native = _deferred<{ pipeline: GPURenderPipeline }>();
  const pending = cache.acquirePipeline({
    pipelineKey: 'late',
    deviceGeneration: 4,
    compile: () => native.promise,
  });
  const handle = cache.getHandle('late')!;
  assert.equal(cache.markDeviceLost({ message: 'lost' }), 1);
  native.reject(new Error('late native failure'));
  await assert.rejects(pending);
  assert.equal(handle.state, 'stale');
  assert.equal(handle.refCount, 0);
  assert.equal(cache.getStatistics().negativeSize, 0);
});
/** Every readiness waiter crossed an asynchronous boundary and can observe a Scene retired by a ready observer. */
test('rejects all pipeline acquisitions retired by their readiness observer', async () => {
  const cache = new PipelineCache<GPURenderPipeline>({ deviceGeneration: 1 });
  const native = _deferred<{ pipeline: GPURenderPipeline }>();
  const options = { pipelineKey: 'observer', deviceGeneration: 1, compile: () => native.promise };
  const first = cache.acquirePipeline(options);
  const second = cache.acquirePipeline(options);
  const handle = cache.getHandle('observer')!;
  void handle.ready.then(() => cache.destroy());
  native.resolve({ pipeline: _native() });
  const results = await Promise.allSettled([first, second]);
  assert.deepEqual(
    results.map((result) => result.status),
    ['rejected', 'rejected']
  );
  assert.equal(handle.refCount, 0);
  assert.equal(handle.pipeline, undefined);
});
/** Failed asset churn has a configured CPU-report bound, and failed acquisitions leave no logical references behind. */
test('bounds pipeline failure history and releases failed consumers', async () => {
  const cache = new PipelineCache<GPURenderPipeline>({ deviceGeneration: 1, maximumNegativeEntries: 2 });
  let failed: PipelineHandle<GPURenderPipeline> | undefined;
  let calls = 0;
  const compile = (handle: PipelineHandle<GPURenderPipeline>): never => {
    calls++;
    failed = handle;
    throw new Error('native failure');
  };
  for (const pipelineKey of ['a', 'b', 'c', 'a']) {
    await assert.rejects(cache.acquirePipeline({ pipelineKey, deviceGeneration: 1, compile }));
    assert.equal(failed!.refCount, 0);
  }
  assert.equal(calls, 4);
  assert.equal(cache.getStatistics().negativeSize, 2);
  assert.equal(cache.size, 0);
});
