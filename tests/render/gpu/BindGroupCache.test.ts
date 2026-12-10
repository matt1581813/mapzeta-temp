import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { BindGroupCache } from '../../../src/render/gpu/shaders/BindGroupCache.js';
import type { BindGroupCacheBackend } from '../../../src/render/gpu/shaders/BindGroupCache.js';
import { BindGroupLayoutCache } from '../../../src/render/gpu/shaders/BindGroupLayoutCache.js';
import { GpuResourceRegistry } from '../../../src/render/gpu/GpuResourceRegistry.js';

/** Native layout/bind-group factories and opaque GPU identities are the only doubles. */
class Backend implements BindGroupCacheBackend {
  deviceGeneration = 7;
  destroyed = false;
  creates = 0;
  lastDescriptor: GPUBindGroupDescriptor | undefined;
  readonly resources = new GpuResourceRegistry(7);
  readonly layouts = new BindGroupLayoutCache({ backend: this });
  native: () => GPUBindGroup | Promise<GPUBindGroup> = () => ({}) as GPUBindGroup;
  /** Return an external native layout; preparation and identity use the real product cache. */
  createBindGroupLayout(): GPUBindGroupLayout {
    return {} as GPUBindGroupLayout;
  }
  /** Native pipeline layout is not needed by this cache's ownership contract. */
  createPipelineLayout(): GPUPipelineLayout {
    return {} as GPUPipelineLayout;
  }
  /** Native binding creation may be asynchronous because product validation is asynchronous. */
  createBindGroup(descriptor: GPUBindGroupDescriptor): GPUBindGroup | Promise<GPUBindGroup> {
    this.creates++;
    this.lastDescriptor = descriptor;
    return this.native();
  }
}
/** Prepare an actual owned layout and resource; no fake product registry/draw compiler is used. */
async function _fixture(options: { empty?: boolean; maximumEntries?: number } = {}) {
  const backend = new Backend();
  const layout = await backend.layouts.getOrCreate({
    entries: options.empty
      ? []
      : [
          {
            binding: 0,
            visibility: 4,
            buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 16 },
          },
        ],
  });
  const cache = new BindGroupCache({ backend, maximumEntries: options.maximumEntries ?? 512 });
  const native = {} as GPUBuffer;
  const resource = backend.resources.registerBuffer(native, 1024, 64);
  return {
    backend,
    cache,
    layout,
    native,
    resource,
    request: { layout, bindings: options.empty ? [] : [{ binding: 0, resource, staticSize: 16 }] },
  };
}
/** Control the actual external hash/native completion without polling timers. */
function _deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** The old remote preparation seam is replaced by Scene-local capture; arbitrary worker/key overrides cannot enter the new owner. */
test('rejects caller preparation callbacks and keys at the request boundary', async () => {
  const f = await _fixture();
  for (const field of ['prepareBindingKey', 'prepareBindingDescriptor', 'dependencies', 'key']) {
    await assert.rejects(f.cache.getOrCreate({ ...f.request, [field]: () => 'forged' }), /unsupported field/);
  }
  assert.equal(f.backend.creates, 0);
});
/** Old frozen/mutable layout capture cases now use actual immutable layout-factory identities; copies cannot substitute native/layout keys. */
test('uses original prepared layout identity and rejects mutable copies', async () => {
  const f = await _fixture();
  assert.equal(Object.isFrozen(f.layout), true);
  await assert.rejects(
    f.cache.getOrCreate({ ...f.request, layout: { ...f.layout } }),
    /original prepared layout/
  );
  const a = await f.cache.getOrCreate(f.request);
  const b = await f.cache.getOrCreate(f.request);
  assert.equal(a, b);
  assert.equal(a.layoutKey, f.layout.key);
  f.cache.release(a);
  f.cache.release(b);
});
/** A mutable caller array/resource binding is detached before asynchronous hashing; subsequent requests observe their own updated state. */
test('captures mutable binding containers before the hash await', async () => {
  const f = await _fixture();
  const bindings = [{ binding: 0, resource: f.resource, staticSize: 16 }];
  const pending = f.cache.getOrCreate({ layout: f.layout, bindings });
  bindings[0]!.staticSize = 32;
  const first = await pending;
  const second = await f.cache.getOrCreate({ layout: f.layout, bindings });
  assert.notEqual(first.key, second.key);
  assert.equal(first.bindings[0]!.staticSize, 16);
  assert.equal(Object.isFrozen(first.bindings), true);
  f.cache.release(first);
  f.cache.release(second);
});
/** Old capture hits cannot bypass current resource retirement, including the same frozen input object. */
test('checks current resource liveness on memo hits and frozen captures', async () => {
  const f = await _fixture();
  const request = Object.freeze({
    layout: f.layout,
    bindings: Object.freeze([Object.freeze({ binding: 0, resource: f.resource, staticSize: 16 })]),
  });
  const first = await f.cache.getOrCreate(request);
  f.backend.resources.retireResource(f.native);
  await assert.rejects(f.cache.getOrCreate(request), /retired or foreign/);
  assert.equal(f.backend.creates, 1);
  f.cache.release(first);
});
/** Device generations are checked before a cached empty/non-empty key can grant reuse. */
for (const empty of [false, true]) {
  test(`rejects foreign layout generations before native ${empty ? 'empty' : 'resource'} creation`, async () => {
    const f = await _fixture({ empty });
    const other = await _fixture({ empty });
    other.backend.deviceGeneration++;
    await assert.rejects(f.cache.getOrCreate({ ...f.request, layout: other.layout }));
    f.backend.deviceGeneration++;
    await assert.rejects(f.cache.getOrCreate(f.request), /destroyed or stale/);
    assert.equal(f.backend.creates, 0);
  });
}
/** Canonical identity depends on native resources and static ranges, while command offsets/order/labels do not create native churn. */
test('ignores binding order, dynamic command offsets and diagnostic labels', async () => {
  const f = await _fixture();
  const sampler = f.backend.resources.registerSampler({} as GPUSampler);
  const layout = await f.backend.layouts.getOrCreate({
    entries: [
      {
        binding: 0,
        visibility: 4,
        buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 16 },
      },
      { binding: 1, visibility: 4, sampler: {} },
    ],
  });
  const a = await f.cache.getOrCreate({
    layout,
    bindings: [
      { binding: 1, resource: sampler },
      { binding: 0, resource: f.resource, staticSize: 16, dynamicOffset: 256 },
    ],
    label: 'a',
  });
  const b = await f.cache.getOrCreate({
    layout,
    bindings: [
      { binding: 0, resource: f.resource, staticSize: 16, dynamicOffset: 512 },
      { binding: 1, resource: sampler },
    ],
    label: 'b',
  });
  assert.equal(a, b);
  assert.match(a.key, /^[a-f0-9-]{36}$/);
  assert.deepEqual(
    f.backend.lastDescriptor!.entries.map((entry) => entry.binding),
    [0, 1]
  );
  assert.equal(Object.hasOwn(a.bindings[0]!, 'dynamicOffset'), false);
  assert.equal(f.backend.creates, 1);
  f.cache.release(a);
  f.cache.release(b);
});
/** Empty and non-empty identities use one bounded hash memo instead of a separate native owner or a WeakMap tree. */
for (const empty of [true, false]) {
  test(`reuses ${empty ? 'empty' : 'resource'} hashes and preserves consumer reference counts`, async () => {
    const f = await _fixture({ empty });
    const digest = mock.method(crypto.subtle, 'digest');
    try {
      const [a, b] = await Promise.all([f.cache.getOrCreate(f.request), f.cache.getOrCreate(f.request)]);
      assert.equal(a, b);
      assert.equal(digest.mock.callCount(), 0);
      assert.equal(f.cache.getReferenceCount(a.key), 2);
      f.cache.release(a);
      f.cache.release(b);
      assert.equal(f.cache.invalidate(a.key), true);
      const c = await f.cache.getOrCreate(f.request);
      assert.notEqual(a, c);
      assert.equal(a.key, c.key);
      assert.equal(digest.mock.callCount(), 0);
      f.cache.release(c);
      f.cache.clear();
      const d = await f.cache.getOrCreate(f.request);
      assert.equal(digest.mock.callCount(), 0);
      f.cache.release(d);
    } finally {
      digest.mock.restore();
    }
  });
}
/** Original clear/loss during native preparation cases must reject every waiter, including empty groups. */
for (const transition of ['clear', 'destroy', 'generation'] as const) {
  test(`does not publish after ${transition} during native preparation`, async () => {
    const f = await _fixture({ empty: true });
    const gate = _deferred<GPUBindGroup>();
    f.backend.native = () => gate.promise;
    try {
      const a = f.cache.getOrCreate(f.request);
      const b = f.cache.getOrCreate(f.request);
      if (transition === 'clear') {
        f.cache.clear();
      } else if (transition === 'destroy') {
        f.cache.destroy();
      } else {
        f.backend.deviceGeneration++;
      }
      gate.resolve({} as GPUBindGroup);
      const results = await Promise.allSettled([a, b]);
      assert.deepEqual(
        results.map((result) => result.status),
        ['rejected', 'rejected']
      );
      assert.equal(f.backend.creates, 1);
      assert.equal(f.cache.getStats().size, 0);
    } finally {
      gate.resolve({} as GPUBindGroup);
    }
  });
}
/** The producer owns captured empty storage; caller mutation cannot grow cached records or change their identity. */
test('detaches and freezes empty bindings across caller mutation and cache reset', async () => {
  const f = await _fixture({ empty: true });
  const bindings: unknown[] = [];
  const pending = f.cache.getOrCreate({ layout: f.layout, bindings });
  bindings.push({ binding: 99 });
  const a = await pending;
  assert.equal(a.bindings.length, 0);
  assert.equal(Object.isFrozen(a.bindings), true);
  f.cache.clear();
  const b = await f.cache.getOrCreate(f.request);
  assert.notEqual(a, b);
  assert.equal(a.bindGroup, undefined);
  f.cache.release(a);
  f.cache.release(b);
});
/** Different layout/static range/native resource identities must prepare distinct groups. */
test('changes identity for layout, replacement resources and static ranges', async () => {
  const f = await _fixture();
  const otherLayout = await f.backend.layouts.getOrCreate({
    entries: [
      {
        binding: 0,
        visibility: 1,
        buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 16 },
      },
    ],
  });
  const replacement = f.backend.resources.registerBuffer({} as GPUBuffer, 1024, 64);
  const inputs = [
    f.request,
    { ...f.request, layout: otherLayout },
    { layout: f.layout, bindings: [{ binding: 0, resource: replacement, staticSize: 16 }] },
    {
      layout: f.layout,
      bindings: [{ binding: 0, resource: f.resource, staticOffset: 256, staticSize: 16 }],
    },
    { layout: f.layout, bindings: [{ binding: 0, resource: f.resource, staticSize: 32 }] },
  ];
  const records = await Promise.all(inputs.map((input) => f.cache.getOrCreate(input)));
  assert.equal(new Set(records.map((record) => record.key)).size, inputs.length);
  assert.equal(f.backend.creates, inputs.length);
  for (const record of records) {
    f.cache.release(record);
  }
});
/** Two distinct native views remain distinct even when their default descriptors are equivalent. */
test('keys actual texture view and sampler identities', async () => {
  const f = await _fixture();
  const texture = {} as GPUTexture;
  f.backend.resources.registerTexture(texture);
  const a = f.backend.resources.registerTextureView(texture, {} as GPUTextureView);
  const b = f.backend.resources.registerTextureView(texture, {} as GPUTextureView);
  const sa = f.backend.resources.registerSampler({} as GPUSampler);
  const sb = f.backend.resources.registerSampler({} as GPUSampler);
  const layout = await f.backend.layouts.getOrCreate({
    entries: [
      { binding: 0, visibility: 4, texture: {} },
      { binding: 1, visibility: 4, sampler: {} },
    ],
  });
  const first = await f.cache.getOrCreate({
    layout,
    bindings: [
      { binding: 0, resource: a },
      { binding: 1, resource: sa },
    ],
  });
  const second = await f.cache.getOrCreate({
    layout,
    bindings: [
      { binding: 0, resource: b },
      { binding: 1, resource: sa },
    ],
  });
  const third = await f.cache.getOrCreate({
    layout,
    bindings: [
      { binding: 0, resource: a },
      { binding: 1, resource: sb },
    ],
  });
  assert.equal(new Set([first.key, second.key, third.key]).size, 3);
  for (const record of [first, second, third]) {
    f.cache.release(record);
  }
});
/** The old explicit viewKey seam is replaced with opaque references; a copied/guessed identity cannot resolve a view. */
test('rejects guessed native resource IDs, kinds and view keys', async () => {
  const f = await _fixture();
  await assert.rejects(
    f.cache.getOrCreate({ layout: f.layout, bindings: [{ binding: 0, resource: { ...f.resource } }] }),
    /retired or foreign/
  );
  await assert.rejects(
    f.cache.getOrCreate({
      layout: f.layout,
      bindings: [{ binding: 0, resource: f.resource, viewKey: 'guessed' }],
    }),
    /unsupported field/
  );
  await assert.rejects(
    f.cache.getOrCreate({
      layout: f.layout,
      bindings: [{ binding: 0, resource: f.resource, kind: 'sampler' }],
    }),
    /unsupported field/
  );
  assert.equal(f.backend.creates, 0);
});
/** Pending native validation is shared, but only a successful live outcome may acquire consumer references. */
test('deduplicates pending native bind-group validation', async () => {
  const f = await _fixture();
  const native = _deferred<GPUBindGroup>();
  const started = _deferred<void>();
  f.backend.native = () => {
    started.resolve();
    return native.promise;
  };
  const a = f.cache.getOrCreate(f.request);
  const b = f.cache.getOrCreate(f.request);
  await started.promise;
  native.resolve({} as GPUBindGroup);
  const [first, second] = await Promise.all([a, b]);
  assert.equal(first, second);
  assert.equal(f.backend.creates, 1);
  assert.equal(f.cache.getReferenceCount(first.key), 2);
  f.cache.release(first);
  f.cache.release(second);
});
/** Native validation failure is retained as bounded CPU evidence rather than silently retried. */
test('negative-caches native failures and allows explicit retry', async () => {
  const f = await _fixture();
  f.backend.native = () => {
    throw new Error('native binding failed');
  };
  await assert.rejects(f.cache.getOrCreate(f.request), /native binding failed/);
  await assert.rejects(f.cache.getOrCreate(f.request), /negative/);
  assert.equal(f.backend.creates, 1);
  assert.equal(f.cache.getStats().failedNegativeHitCount, 1);
  const key = await f.cache.prepareKey(f.request);
  assert.equal(f.cache.invalidate(key), true);
  f.backend.native = () => ({}) as GPUBindGroup;
  const record = await f.cache.getOrCreate(f.request);
  assert.equal(f.backend.creates, 2);
  f.cache.release(record);
});
/** Capacity/alignment/ownership are actual request-boundary contracts; native group creation must not run for impossible static buffer ranges. */
test('rejects missing, retired, foreign and out-of-range resources', async () => {
  const f = await _fixture();
  const foreign = new GpuResourceRegistry(8).registerBuffer({} as GPUBuffer, 16, 64);
  for (const binding of [
    { binding: 0, resource: {} },
    { binding: 0, resource: foreign },
    { binding: 0, resource: f.resource, staticOffset: 1024, staticSize: 16 },
    { binding: 0, resource: f.resource, staticOffset: 2, staticSize: 16 },
    { binding: 0, resource: f.resource, staticSize: 0 },
  ]) {
    await assert.rejects(f.cache.getOrCreate({ layout: f.layout, bindings: [binding] }));
  }
  f.backend.resources.retireResource(f.native);
  await assert.rejects(f.cache.getOrCreate(f.request), /retired or foreign/);
  assert.equal(f.backend.creates, 0);
});
/** An invalidation of one resource clears ready and pending groups without affecting unrelated live bindings. */
test('invalidates all groups of exactly one retired resource', async () => {
  const f = await _fixture();
  const a = await f.cache.getOrCreate(f.request);
  const other = f.backend.resources.registerBuffer({} as GPUBuffer, 1024, 64);
  const b = await f.cache.getOrCreate({
    layout: f.layout,
    bindings: [{ binding: 0, resource: other, staticSize: 16 }],
  });
  assert.equal(f.cache.invalidateResource(f.resource), 1);
  assert.equal(a.bindGroup, undefined);
  assert.equal(f.cache.get(a.key), undefined);
  assert.equal(f.cache.get(b.key), b);
  assert.equal(f.cache.release(a), true);
  assert.equal(f.cache.release(a), false);
  f.cache.release(b);
});
/** One native cache entry needs one eviction node, even after repeated zero-reference reuse. */
test('keeps one eviction node over 1000 zero-reference reuses', async () => {
  const f = await _fixture();
  for (let i = 0; i < 1000; i++) {
    const record = await f.cache.getOrCreate(f.request);
    assert.equal(f.cache.release(record), true);
  }
  assert.equal(f.backend.creates, 1);
  assert.equal(f.cache.getStats().size, 1);
  assert.equal(f.cache.getStats().evictableCount, 1);
});
/** Indexed eviction removes nodes directly; explicit invalidation must not accumulate stale token/compaction work. */
test('removes eviction nodes and resource indexes during repeated invalidation', async () => {
  const f = await _fixture();
  for (let i = 0; i < 200; i++) {
    const record = await f.cache.getOrCreate(f.request);
    f.cache.release(record);
    f.cache.invalidate(record.key);
    assert.equal(record.bindGroup, undefined);
  }
  const stats = f.cache.getStats();
  assert.equal(stats.size, 0);
  assert.equal(stats.evictableCount, 0);
  assert.equal(stats.resourceIndexSize, 0);
  assert.equal(stats.keyMemoSize, 1);
});
/** Preserve original creation-order eviction while protecting referenced groups; no stale-token compaction is needed. */
test('evicts by creation order and protects referenced groups', async () => {
  const f = await _fixture();
  const records = [];
  for (let i = 0; i < 3; i++) {
    const resource = f.backend.resources.registerBuffer({} as GPUBuffer, 16, 64);
    const record = await f.cache.getOrCreate({
      layout: f.layout,
      bindings: [{ binding: 0, resource, staticSize: 16 }],
    });
    f.cache.release(record);
    records.push(record);
  }
  const referenced = await f.cache.getOrCreate({ layout: f.layout, bindings: records[0]!.bindings });
  f.cache.setMaximumEntries(2);
  assert.equal(f.cache.get(records[1]!.key), undefined);
  assert.equal(f.cache.get(records[2]!.key), records[2]);
  assert.equal(f.cache.get(referenced.key), referenced);
  f.cache.release(referenced);
  f.cache.setMaximumEntries(1);
  assert.equal(f.cache.get(referenced.key), undefined);
  assert.equal(f.cache.get(records[2]!.key), records[2]);
  assert.equal(f.cache.getStats().evictableCount, 1);
});
/** The ready, failed and preparation-key budgets are independently bounded; active consumer references remain protected. */
test('bounds ready idle entries, failure reports and key memos', async () => {
  const f = await _fixture({ maximumEntries: 2 });
  for (let i = 0; i < 8; i++) {
    const resource = f.backend.resources.registerBuffer({} as GPUBuffer, 16, 64);
    const record = await f.cache.getOrCreate({
      layout: f.layout,
      bindings: [{ binding: 0, resource, staticSize: 16 }],
    });
    f.cache.release(record);
  }
  assert.equal(f.cache.getStats().size, 2);
  assert.ok(f.cache.getStats().keyMemoSize <= 2);
  f.backend.native = () => {
    throw new Error('bounded failure');
  };
  for (let i = 0; i < 8; i++) {
    const resource = f.backend.resources.registerBuffer({} as GPUBuffer, 16, 64);
    await assert.rejects(
      f.cache.getOrCreate({ layout: f.layout, bindings: [{ binding: 0, resource, staticSize: 16 }] })
    );
  }
  assert.equal(f.cache.getStats().failedSize, 2);
  assert.ok(f.cache.getStats().keyMemoSize <= 2);
  assert.ok(f.cache.getStats().resourceIndexSize <= 4);
});
/** An old native completion cannot publish under a replacement operation with exactly the same key. */
test('does not publish invalidated pending work over its replacement', async () => {
  const f = await _fixture();
  const native = _deferred<GPUBindGroup>();
  const started = _deferred<void>();
  f.backend.native = () => {
    started.resolve();
    return native.promise;
  };
  const pending = f.cache.getOrCreate(f.request);
  await started.promise;
  const key = await f.cache.prepareKey(f.request);
  f.cache.invalidate(key);
  f.backend.native = () => ({}) as GPUBindGroup;
  const replacement = await f.cache.getOrCreate(f.request);
  native.resolve({} as GPUBindGroup);
  await assert.rejects(pending, /stale|invalidated/);
  assert.equal(f.cache.get(key), replacement);
  assert.equal(f.cache.getStats().failedSize, 0);
  f.cache.release(replacement);
});
/** Destroy/clear during native validation leaves no new strong GPU or negative-cache ownership. */
for (const transition of ['clear', 'destroy', 'resource'] as const) {
  test(`rejects native completion after ${transition}`, async () => {
    const f = await _fixture();
    const native = _deferred<GPUBindGroup>();
    const started = _deferred<void>();
    f.backend.native = () => {
      started.resolve();
      return native.promise;
    };
    const pending = f.cache.getOrCreate(f.request);
    await started.promise;
    if (transition === 'clear') {
      f.cache.clear();
    } else if (transition === 'destroy') {
      f.cache.destroy();
    } else {
      f.backend.resources.retireResource(f.native);
      f.cache.invalidateResource(f.resource);
    }
    native.resolve({} as GPUBindGroup);
    await assert.rejects(pending);
    assert.equal(f.cache.getStats().size, 0);
    assert.equal(f.cache.getStats().failedSize, 0);
  });
}
/** Typed preparation records cannot read accessors, accept duplicate bindings or silently drop required layout entries. */
test('rejects executable fields, duplicate slots and layout/resource mismatches', async () => {
  const f = await _fixture();
  let reads = 0;
  await assert.rejects(
    f.cache.getOrCreate({
      get layout() {
        reads++;
        return f.layout;
      },
      bindings: [],
    })
  );
  await assert.rejects(
    f.cache.getOrCreate({
      layout: f.layout,
      bindings: [
        {
          get binding() {
            reads++;
            return 0;
          },
          resource: f.resource,
        },
      ],
    })
  );
  for (const bindings of [
    [],
    [
      { binding: 0, resource: f.resource },
      { binding: 0, resource: f.resource },
    ],
    [{ binding: 1, resource: f.resource }],
    [{ binding: 0, resource: f.backend.resources.registerSampler({} as GPUSampler) }],
  ]) {
    await assert.rejects(f.cache.getOrCreate({ layout: f.layout, bindings }));
  }
  assert.equal(reads, 0);
  assert.equal(f.backend.creates, 0);
});

/** Resource dependency indexing must allow the same native parent at multiple binding indices without duplicate cleanup. */
test('removes a shared native buffer dependency at several binding slots', async () => {
  const f = await _fixture();
  const layout = await f.backend.layouts.getOrCreate({
    entries: [
      { binding: 0, visibility: 4, buffer: { type: 'uniform' } },
      { binding: 1, visibility: 4, buffer: { type: 'uniform' } },
    ],
  });
  const record = await f.cache.getOrCreate({
    layout,
    bindings: [
      { binding: 0, resource: f.resource, staticSize: 16 },
      { binding: 1, resource: f.resource, staticOffset: 256, staticSize: 16 },
    ],
  });
  assert.equal(f.cache.invalidateResource(f.resource), 1);
  assert.equal(record.bindGroup, undefined);
  assert.equal(f.cache.getStats().resourceIndexSize, 0);
  f.cache.release(record);
});

/** Empty-layout memo hits never grant preparation rights after actual cache loss/destruction. */
test('rejects new empty and resource work after device loss or destruction', async () => {
  for (const empty of [false, true]) {
    for (const transition of ['loss', 'destroy']) {
      const f = await _fixture({ empty });
      const old = await f.cache.getOrCreate(f.request);
      if (transition === 'loss') {
        f.cache.markDeviceLost({ message: 'test loss' });
      } else {
        f.cache.destroy();
      }
      await assert.rejects(f.cache.getOrCreate(f.request), /destroyed or stale/);
      await assert.rejects(f.cache.prepareKey(f.request), /destroyed or stale/);
      assert.equal(old.bindGroup, undefined);
      assert.equal(f.backend.creates, 1);
      assert.equal(f.cache.release(old), true);
    }
  }
});

/** A successful empty capture does not weaken admission for later non-empty requests on the same owner. */
test('keeps stale resource checks after preparing an empty group', async () => {
  const f = await _fixture({ empty: true });
  const empty = await f.cache.getOrCreate(f.request);
  const layout = await f.backend.layouts.getOrCreate({
    entries: [{ binding: 0, visibility: 4, buffer: {} }],
  });
  f.backend.resources.retireResource(f.native);
  await assert.rejects(
    f.cache.getOrCreate({ layout, bindings: [{ binding: 0, resource: f.resource, staticSize: 16 }] }),
    /retired or foreign/
  );
  assert.equal(f.backend.creates, 1);
  f.cache.release(empty);
});

/** Clearing logical publication cannot make a still-running native validation disappear from the actual in-flight budget. */
test('bounds actual native validation across clear and retries after settlement', async () => {
  const f = await _fixture({ maximumEntries: 1 });
  const native = _deferred<GPUBindGroup>();
  const started = _deferred<void>();
  f.backend.native = () => {
    if (f.backend.creates === 1) {
      started.resolve();
      return native.promise;
    }
    return {} as GPUBindGroup;
  };
  const first = f.cache.getOrCreate(f.request);
  await started.promise;
  f.cache.clear();
  const firstRejection = assert.rejects(first);
  const replacement = f.backend.resources.registerBuffer({} as GPUBuffer, 16, 64);
  const request = { layout: f.layout, bindings: [{ binding: 0, resource: replacement, staticSize: 16 }] };
  const [blocked] = await Promise.allSettled([f.cache.getOrCreate(request)]);
  native.resolve({} as GPUBindGroup);
  await firstRejection;
  assert.equal(blocked!.status, 'rejected');
  assert.equal(f.backend.creates, 1);
  const record = await f.cache.getOrCreate(request);
  assert.equal(f.backend.creates, 2);
  assert.equal(f.cache.getStats().nativeInFlightCount, 0);
  f.cache.release(record);
});
