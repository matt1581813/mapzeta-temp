import assert from 'node:assert/strict';
import test from 'node:test';
import { ShaderModuleHandle } from '../../../src/render/gpu/shaders/ShaderModuleHandle.js';
import { ShaderModuleCache } from '../../../src/render/gpu/shaders/ShaderModuleCache.js';
import { createCompilationReport } from '../../../src/render/gpu/shaders/CompilationReport.js';
import { ShaderCompilationError } from '../../../src/render/gpu/shaders/CompilationReport.js';
import { createShaderDiagnostic } from '../../../src/render/gpu/shaders/ShaderDiagnostic.js';

/** Native module identities are the only doubles; all handle/cache state transitions are production. */
function _native(): GPUShaderModule {
  return {} as GPUShaderModule;
}
/** Control a native asynchronous boundary without timer-based polling. */
function _deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** Original handle case 1 forbids duplicate compilation results and resolves readiness to the handle. */
test('rejects duplicate module resolution and failure outside compiling', async () => {
  const handle = new ShaderModuleHandle({ moduleKey: 'transition-key', deviceGeneration: 2 });
  assert.throws(() => handle.resolve(_native()), /resolution cannot start from queued/);
  handle.beginCompilation();
  handle.resolve(_native());
  assert.throws(() => handle.resolve(_native()), /resolution cannot start from ready/);
  assert.throws(() => handle.fail(new Error('duplicate')), /failure cannot start from ready/);
  assert.equal(await handle.ready, handle);
});
/** Original handle case 2 ensures a settled readiness Promise never retains the native module after final release. */
test('tracks module lifecycle and reclaims the final native reference', async () => {
  const handle = new ShaderModuleHandle({ moduleKey: 'module-key', deviceGeneration: 1 });
  assert.equal(handle.state, 'queued');
  assert.equal(handle.refCount, 0);
  handle.acquire();
  handle.beginCompilation();
  const module = _native();
  handle.resolve(module);
  assert.equal(handle.state, 'ready');
  assert.equal(await handle.ready, handle);
  assert.equal(handle.module, module);
  assert.equal(handle.release(), 0);
  assert.equal(handle.module, undefined);
  assert.equal((await handle.ready).module, undefined);
  assert.equal(handle.isDestroyed(), false);
});
/** Original handle case 3 rejects a late native result after its logical lifetime ended. */
test('prevents a stale asynchronous module result from becoming ready', () => {
  const handle = new ShaderModuleHandle({ moduleKey: 'stale-key', deviceGeneration: 2 });
  handle.beginCompilation();
  handle.markStale();
  assert.equal(handle.state, 'stale');
  assert.equal(handle.resolve(_native()), false);
});
/** Original module cache case 1: identical pending requests share one native compile and one refcounted result. */
test('deduplicates pending module compilation and reuses a ready handle', async () => {
  const cache = new ShaderModuleCache({ deviceGeneration: 3 });
  const native = _deferred<{ module: GPUShaderModule }>();
  let calls = 0;
  /** Hold native creation until the actual cache has registered both callers. */
  function compile() {
    calls++;
    return native.promise;
  }
  const first = cache.acquireModule({
    moduleKey: 'pending-key',
    deviceGeneration: 3,
    stage: 'vertex',
    compile,
  });
  const second = cache.acquireModule({
    moduleKey: 'pending-key',
    deviceGeneration: 3,
    stage: 'vertex',
    compile,
  });
  native.resolve({ module: _native() });
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a, b);
  assert.equal(a.refCount, 2);
  assert.equal(calls, 1);
  assert.equal(cache.getStatistics().pending, 1);
  assert.equal(cache.getStatistics().compileSuccess, 1);
  const ready = await cache.acquireModule({ moduleKey: 'pending-key', deviceGeneration: 3, compile });
  assert.equal(ready, a);
  assert.equal(cache.getStatistics().hit, 1);
  cache.release(ready);
  cache.release(a);
  cache.release(b);
  assert.equal(cache.size, 0);
});
/** Original module cache case 2 retains a CPU-only failure report instead of recompiling the same failed module. */
test('negative-caches a module failure without retrying its compiler', async () => {
  const cache = new ShaderModuleCache({ deviceGeneration: 4 });
  let calls = 0;
  /** Native boundary failure is deliberately injected. */
  function compile(): never {
    calls++;
    throw new Error('fake compile failure');
  }
  await assert.rejects(
    cache.acquireModule({ moduleKey: 'negative-key', deviceGeneration: 4, stage: 'fragment', compile })
  );
  await assert.rejects(
    cache.acquireModule({ moduleKey: 'negative-key', deviceGeneration: 4, stage: 'fragment', compile })
  );
  assert.equal(calls, 1);
  assert.equal(cache.getStatistics().negativeHit, 1);
});
/** Original cache case 3 permits an explicit retry by invalidating the negative entry. */
test('invalidates a negative module entry so acquisition retries', async () => {
  const cache = new ShaderModuleCache({ deviceGeneration: 5 });
  let calls = 0;
  /** First native creation fails, the explicit retry returns a native identity. */
  function compile() {
    if (++calls === 1) {
      throw new Error('retryable module failure');
    }
    return { module: _native() };
  }
  await assert.rejects(cache.acquireModule({ moduleKey: 'retryable-module', deviceGeneration: 5, compile }));
  assert.equal(cache.invalidate('retryable-module'), true);
  const handle = await cache.acquireModule({ moduleKey: 'retryable-module', deviceGeneration: 5, compile });
  assert.equal(calls, 2);
  cache.release(handle);
});
/** Original cache case 4 invalidates ready data while allowing the caller's remaining logical reference to release. */
test('invalidates ready modules and clears their retained native identity', async () => {
  const cache = new ShaderModuleCache({ deviceGeneration: 5 });
  const handle = await cache.acquireModule({
    moduleKey: 'invalidate-ready',
    deviceGeneration: 5,
    compile: () => ({ module: _native() }),
  });
  assert.ok(handle.module);
  assert.equal(handle.refCount, 1);
  assert.equal(cache.invalidate('invalidate-ready'), true);
  assert.equal(handle.state, 'stale');
  assert.equal(handle.module, undefined);
  assert.equal(cache.size, 0);
  assert.equal(cache.release(handle), 0);
  assert.equal(cache.isDestroyed(), false);
});
/** Original cache case 5 protects a replacement entry from an old operation completing under the same key. */
test("does not republish a stale module's late result over its replacement", async () => {
  const cache = new ShaderModuleCache({ deviceGeneration: 6 });
  const native = _deferred<{ module: GPUShaderModule }>();
  const pending = cache.acquireModule({
    moduleKey: 'invalidate-pending',
    deviceGeneration: 6,
    compile: () => native.promise,
  });
  const handle = cache.getHandle('invalidate-pending');
  assert.ok(handle);
  assert.equal(cache.invalidate('invalidate-pending'), true);
  assert.equal(handle.state, 'stale');
  const replacement = await cache.acquireModule({
    moduleKey: 'invalidate-pending',
    deviceGeneration: 6,
    compile: () => ({ module: _native() }),
  });
  native.resolve({ module: _native() });
  await assert.rejects(pending);
  assert.equal(cache.getHandle('invalidate-pending'), replacement);
  assert.equal(cache.getStatistics().negativeSize, 0);
  cache.release(replacement);
});
/** Original cache case 6 releases an early-canceled consumer while native compilation still owns the operation. */
test('does not retain a result after its pending module reference was released', async () => {
  const cache = new ShaderModuleCache({ deviceGeneration: 8 });
  const native = _deferred<{ module: GPUShaderModule }>();
  const pending = cache.acquireModule({
    moduleKey: 'released-pending',
    deviceGeneration: 8,
    stage: 'vertex',
    compile: () => native.promise,
  });
  const handle = cache.getHandle('released-pending');
  assert.ok(handle);
  assert.equal(cache.release(handle), 0);
  native.resolve({ module: _native() });
  const result = await pending;
  assert.equal(result.refCount, 0);
  assert.equal(result.module, undefined);
  assert.equal(cache.size, 0);
});
/** Original cache case 7 retires every failed acquisition's logical reference count. */
test('does not retain failed module reference counts', async () => {
  const cache = new ShaderModuleCache({ deviceGeneration: 9 });
  let failed: ShaderModuleHandle | undefined;
  await assert.rejects(
    cache.acquireModule({
      moduleKey: 'failed-ref',
      deviceGeneration: 9,
      stage: 'fragment',
      compile(handle) {
        failed = handle;
        throw new Error('failure after acquire');
      },
    })
  );
  assert.ok(failed);
  assert.equal(failed.refCount, 0);
  assert.equal(failed.state, 'failed');
});
/** Original cache case 8 leaves caller references releasable even after cache destruction cleared all GPU identities. */
test('releases a retained module handle after cache destruction', async () => {
  const cache = new ShaderModuleCache({ deviceGeneration: 9 });
  const handle = await cache.acquireModule({
    moduleKey: 'destroyed-module',
    deviceGeneration: 9,
    compile: () => ({ module: _native() }),
  });
  cache.destroy();
  assert.equal(handle.state, 'destroyed');
  assert.equal(handle.refCount, 1);
  assert.equal(cache.release(handle), 0);
  assert.equal(handle.refCount, 0);
});
/** Original cache case 9 never rebinds an existing cache to another device generation. */
test('permanently retires a module cache on generation replacement', async () => {
  const cache = new ShaderModuleCache({ deviceGeneration: 10 });
  assert.equal(cache.invalidateGeneration(11), 0);
  assert.equal(cache.isDestroyed(), true);
  await assert.rejects(
    cache.acquireModule({
      moduleKey: 'old-owner',
      deviceGeneration: 11,
      compile: () => ({ module: _native() }),
    })
  );
});
/** Original cache case 10 cannot turn an old asynchronous native failure into a new negative entry after device loss. */
test('does not negative-cache a late failure after device loss', async () => {
  const cache = new ShaderModuleCache({ deviceGeneration: 11 });
  const native = _deferred<{ module: GPUShaderModule }>();
  const pending = cache.acquireModule({
    moduleKey: 'late-failure',
    deviceGeneration: 11,
    stage: 'vertex',
    compile: () => native.promise,
  });
  const handle = cache.getHandle('late-failure');
  assert.ok(handle);
  assert.equal(cache.markDeviceLost({ message: 'lost before callback failure' }), 1);
  native.reject(new Error('late callback failure'));
  await assert.rejects(pending);
  assert.equal(handle.state, 'stale');
  assert.equal(cache.isDestroyed(), true);
  assert.equal(cache.getStatistics().negativeSize, 0);
});
/** A successful callback report is already admitted immutable data and must not be cloned or normalized again. */
test('retains admitted immutable reports without recapturing their diagnostics', async () => {
  const cache = new ShaderModuleCache({ deviceGeneration: 1 });
  const report = createCompilationReport({
    status: 'ready',
    moduleKey: 'report',
    deviceGeneration: 1,
    stage: 'compute',
  });
  const handle = await cache.acquireModule({
    moduleKey: 'report',
    deviceGeneration: 1,
    compile: () => ({ module: _native(), report }),
  });
  assert.equal(handle.compilationReport, report);
  cache.release(handle);
});

/** A ready observer can retire its Scene before acquireModule's own await resumes; every waiting acquisition must reject that terminal handle. */
test('rejects module acquisitions retired by a readiness observer', async () => {
  for (const transition of ['destroy', 'deviceLoss'] as const) {
    const cache = new ShaderModuleCache({ deviceGeneration: 1 });
    const native = _deferred<{ module: GPUShaderModule }>();
    const options = { moduleKey: 'ready-retirement', deviceGeneration: 1, compile: () => native.promise };
    const first = cache.acquireModule(options);
    const second = cache.acquireModule(options);
    const handle = cache.getHandle(options.moduleKey)!;
    // This is the public Promise lifecycle, not a mock of the production state algorithm.
    void handle.ready.then(() => {
      if (transition === 'destroy') {
        cache.destroy();
      } else {
        cache.markDeviceLost({ message: 'Scene retired at readiness' });
      }
    });
    native.resolve({ module: _native() });
    const results = await Promise.allSettled([first, second]);
    assert.deepEqual(
      results.map((result) => result.status),
      ['rejected', 'rejected']
    );
    assert.equal(handle.module, undefined);
    assert.equal(handle.refCount, 0);
  }
});

/** Explicitly bound failed reports without retaining a growing history of arbitrary bad assets. */
test('bounds negative module reports while allowing an evicted request to retry', async () => {
  const cache = new ShaderModuleCache({ deviceGeneration: 1, maximumNegativeEntries: 2 });
  let calls = 0;
  /** Count only the injected external native compilation attempt. */
  function compile(): never {
    calls++;
    throw new Error('bounded native failure');
  }
  for (const moduleKey of ['one', 'two', 'three']) {
    await assert.rejects(cache.acquireModule({ moduleKey, deviceGeneration: 1, compile }));
  }
  assert.equal(cache.getStatistics().negativeSize, 2);
  assert.equal(cache.size, 0);
  await assert.rejects(cache.acquireModule({ moduleKey: 'one', deviceGeneration: 1, compile }));
  assert.equal(calls, 4);
  assert.equal(cache.getStatistics().negativeSize, 2);
});

/** Native reports can contain warnings before errors; the negative cause must still identify the actual failure. */
test('retains the error cause when a failed native report starts with a warning', async () => {
  const cache = new ShaderModuleCache({ deviceGeneration: 1 });
  const report = createCompilationReport({
    status: 'failed',
    moduleKey: 'mixed-messages',
    deviceGeneration: 1,
    stage: 'compute',
    diagnostics: [
      createShaderDiagnostic({ code: 'warning', message: 'nonfatal warning', severity: 'warning' }),
      createShaderDiagnostic({ code: 'error', message: 'actual native failure', severity: 'error' }),
    ],
  });
  /** A real compiler failure carries its already captured CPU report. */
  function compile(): never {
    throw new ShaderCompilationError('actual native failure', report);
  }
  await assert.rejects(
    cache.acquireModule({ moduleKey: 'mixed-messages', deviceGeneration: 1, compile }),
    /actual native failure/
  );
  await assert.rejects(
    cache.acquireModule({ moduleKey: 'mixed-messages', deviceGeneration: 1, compile }),
    /actual native failure/
  );
});
