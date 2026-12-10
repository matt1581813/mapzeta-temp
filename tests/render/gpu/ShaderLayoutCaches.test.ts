import assert from 'node:assert/strict';
import test from 'node:test';
import { BindGroupLayoutCache } from '../../../src/render/gpu/shaders/BindGroupLayoutCache.js';
import {
  PipelineLayoutCache,
  isPipelineLayoutRecord,
} from '../../../src/render/gpu/shaders/PipelineLayoutCache.js';
import type { ShaderLayoutOwner } from '../../../src/render/gpu/shaders/PreparedLayoutCache.js';
import { originalResourceLayouts } from '../../fixtures/shaderContract/resourceLayouts.js';
import { originalStorageFormats } from '../../fixtures/shaderContract/storageFormats.js';

/** Original storage access,size and dynamic address mode remain independent preparation identities. */
test('original storage buffer access minimum and dynamic flag produce four distinct keys', async () => {
  const owner = new Owner();
  const cache = new BindGroupLayoutCache({ backend: owner });
  const keys = new Set<string>();
  for (const buffer of [
    { type: 'read-only-storage', hasDynamicOffset: false, minBindingSize: 16 },
    { type: 'storage', hasDynamicOffset: false, minBindingSize: 16 },
    { type: 'read-only-storage', hasDynamicOffset: true, minBindingSize: 16 },
    { type: 'read-only-storage', hasDynamicOffset: false, minBindingSize: 32 },
  ] satisfies GPUBufferBindingLayout[]) {
    keys.add((await cache.getOrCreate({ entries: [{ binding: 0, visibility: 2, buffer }] })).key);
  }
  assert.equal(keys.size, 4);
  assert.equal(owner.groupCalls, 4);
  cache.destroy();
});

/** Original texture identity changes even when device support is independently checked at native creation. */
test('original storage texture access format and dimension produce five distinct keys', async () => {
  const owner = new Owner();
  const cache = new BindGroupLayoutCache({ backend: owner });
  const keys = new Set<string>();
  for (const storageTexture of [
    { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d' },
    { access: 'read-only', format: 'rgba8unorm', viewDimension: '2d' },
    { access: 'read-write', format: 'rgba8unorm', viewDimension: '2d' },
    { access: 'write-only', format: 'rgba16float', viewDimension: '2d' },
    { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d-array' },
  ] satisfies GPUStorageTextureBindingLayout[]) {
    keys.add((await cache.getOrCreate({ entries: [{ binding: 0, visibility: 2, storageTexture }] })).key);
  }
  assert.equal(keys.size, 5);
  assert.equal(owner.groupCalls, 5);
  cache.destroy();
});

/** Native visibility is a scalar mask,captured in a frozen entry instead of a legacy mutable stage-name array. */
test('original numeric binding order is stable and captured visibility masks are frozen', async () => {
  const owner = new Owner();
  const cache = new BindGroupLayoutCache({ backend: owner });
  const entries: GPUBindGroupLayoutEntry[] = [
    { binding: 2, visibility: 1 | 2, sampler: {} },
    { binding: 0, visibility: 1 | 2, sampler: {} },
  ];
  const pending = cache.getOrCreate({ entries });
  entries[0]!.visibility = 4;
  const record = await pending;
  const reordered = await cache.getOrCreate({
    entries: [
      { binding: 0, visibility: 3, sampler: {} },
      { binding: 2, visibility: 3, sampler: {} },
    ],
  });
  assert.equal(record, reordered);
  assert.deepEqual(
    record.descriptor.entries.map((entry) => entry.binding),
    [0, 2]
  );
  assert.deepEqual(
    record.descriptor.entries.map((entry) => entry.visibility),
    [3, 3]
  );
  assert.equal(Object.isFrozen(record.descriptor.entries[0]), true);
  cache.destroy();
});

/** Trusted typed native inputs intentionally follow normal JS property reads;unknown public semantics use their separate accessor-free admission. */
test('typed native layout capture evaluates a preparation getter rather than promising legacy Manifest accessor rejection', async () => {
  const owner = new Owner();
  const cache = new BindGroupLayoutCache({ backend: owner });
  let reads = 0;
  const buffer: GPUBufferBindingLayout = {
    /** Count the one native-field capture,not a frame-time lookup. */ get type(): GPUBufferBindingType {
      reads++;
      return 'uniform';
    },
  };
  const record = await cache.getOrCreate({ entries: [{ binding: 0, visibility: 2, buffer }] });
  assert.equal(reads, 1);
  assert.equal(record.descriptor.entries[0]!.buffer!.type, 'uniform');
  cache.destroy();
});

/** Doubles native layout factories only; keying, cache identity, pending dedupe and budgets remain production. */
class Owner implements ShaderLayoutOwner {
  deviceGeneration = 1;
  destroyed = false;
  groupCalls = 0;
  pipelineCalls = 0;
  groupFailure: Error | undefined;
  pipelineFailure: Error | undefined;
  /** Native group identity and optional native-boundary failure. */
  createBindGroupLayout(descriptor: GPUBindGroupLayoutDescriptor): GPUBindGroupLayout {
    this.groupCalls++;
    if (this.groupFailure) {
      throw this.groupFailure;
    }
    return { descriptor, id: this.groupCalls } as unknown as GPUBindGroupLayout;
  }
  /** Native pipeline-layout identity and optional native-boundary failure. */
  createPipelineLayout(descriptor: GPUPipelineLayoutDescriptor): GPUPipelineLayout {
    this.pipelineCalls++;
    if (this.pipelineFailure) {
      throw this.pipelineFailure;
    }
    return { descriptor, id: this.pipelineCalls } as unknown as GPUPipelineLayout;
  }
}

/** Hold only native preparation at a controlled asynchronous boundary. */
function _deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

/** Four distinct admitted group records, replacing the old fixture's unowned fabricated layout handles. */
async function _groups(owner: Owner) {
  const cache = new BindGroupLayoutCache({ backend: owner });
  return await Promise.all([
    cache.getOrCreate({ entries: [] }),
    cache.getOrCreate({ entries: [{ binding: 0, visibility: 2, sampler: { type: 'filtering' } }] }),
    cache.getOrCreate({ entries: [{ binding: 0, visibility: 2, sampler: { type: 'comparison' } }] }),
    cache.getOrCreate({ entries: [{ binding: 0, visibility: 2, sampler: { type: 'non-filtering' } }] }),
  ]);
}

/** Original bind-group cache case 1: concurrent identical descriptors have one native result. */
test('deduplicates identical group layout creation and keeps cache counters', async () => {
  const owner = new Owner();
  const cache = new BindGroupLayoutCache({ backend: owner });
  const [a, b] = await Promise.all([cache.getOrCreate({ entries: [] }), cache.getOrCreate({ entries: [] })]);
  assert.equal(owner.groupCalls, 1);
  assert.equal(a!.layout, b!.layout);
  assert.equal(cache.getStats().createCount, 1);
  assert.ok(cache.getStats().hitCount + cache.getStats().pendingDedupeCount > 0);
});
/** Original group case 2 retains a failed native preparation rather than creating it repeatedly. */
test('negative-caches group layout creation failures', async () => {
  const owner = new Owner();
  const cache = new BindGroupLayoutCache({ backend: owner });
  owner.groupFailure = new Error('layout failure');
  await assert.rejects(cache.getOrCreate({ entries: [] }), /layout failure/);
  await assert.rejects(cache.getOrCreate({ entries: [] }), /layout failure/);
  assert.equal(cache.getStats().createCount, 1);
  assert.equal(cache.getStats().failedNegativeHitCount, 1);
});
/** Original group case 3 evicts references; layouts have no native destroy method. */
test('evicts oldest group layout references within the ready budget', async () => {
  const owner = new Owner();
  const cache = new BindGroupLayoutCache({ backend: owner, maximumEntries: 1 });
  const first = await cache.getOrCreate({ entries: [] });
  const second = await cache.getOrCreate({
    entries: [{ binding: 0, visibility: 2, sampler: { type: 'filtering' } }],
  });
  assert.notEqual(first.layout, second.layout);
  assert.equal(cache.getStats().evictionCount, 1);
  assert.equal(cache.get(first.key), undefined);
});
/** Original group case 4 requires the existing Backend owner rather than a raw GPUDevice injection. */
test('requires a Backend owner for group caches and preserves its generation', () => {
  const owner = new Owner();
  assert.throws(
    () => new BindGroupLayoutCache({ device: owner } as unknown as { backend: ShaderLayoutOwner }),
    /backend/
  );
  const cache = new BindGroupLayoutCache({ backend: owner });
  assert.equal(cache.backend, owner);
  assert.equal(cache.deviceGeneration, 1);
});
/** Original pipeline case 1: debug labels never change layout identity and the record retains its private brand. */
test('deduplicates pipeline layouts by four ordered group keys', async () => {
  const owner = new Owner();
  const cache = new PipelineLayoutCache({ backend: owner });
  const groups = await _groups(owner);
  const first = await cache.getOrCreate(groups, 'first-label');
  const second = await cache.getOrCreate(groups, 'different-label');
  assert.equal(owner.pipelineCalls, 1);
  assert.equal(first.layout, second.layout);
  assert.equal(first.deviceGeneration, 1);
  assert.equal(isPipelineLayoutRecord(first), true);
  assert.equal(first.descriptor.bindGroupLayouts.length, 4);
  assert.equal(cache.getStats().hitCount, 1);
  assert.equal(first.descriptor.label, 'first-label');
  assert.deepEqual(
    first.descriptor.bindGroupLayouts,
    groups.map((group) => group.layout)
  );
  assert.equal(Object.isFrozen(first.descriptor), true);
  assert.equal(Object.isFrozen(first.descriptor.bindGroupLayouts), true);
});
/** Original pipeline case 2 preserves bind-group order as part of the identity. */
test('creates a distinct pipeline layout when group order changes', async () => {
  const owner = new Owner();
  owner.deviceGeneration = 2;
  const cache = new PipelineLayoutCache({ backend: owner });
  const groups = await _groups(owner);
  await cache.getOrCreate(groups);
  const reordered = groups.slice();
  [reordered[0], reordered[1]] = [groups[1]!, groups[0]!];
  const second = await cache.getOrCreate(reordered);
  assert.equal(owner.pipelineCalls, 2);
  assert.equal(cache.get(second.key), second);
});
/** Original pipeline case 3 negative-caches the same concrete native failure. */
test('negative-caches pipeline layout creation failures', async () => {
  const owner = new Owner();
  const cache = new PipelineLayoutCache({ backend: owner });
  const groups = await _groups(owner);
  owner.pipelineFailure = new Error('pipeline layout failure');
  await assert.rejects(cache.getOrCreate(groups), /pipeline layout failure/);
  await assert.rejects(cache.getOrCreate(groups), /pipeline layout failure/);
  assert.equal(cache.getStats().createCount, 1);
  assert.equal(cache.getStats().failedNegativeHitCount, 1);
});
/** Original pipeline case 4 does not treat a copied record as an owned native preparation result. */
test('requires a Backend owner and keeps the pipeline record brand private', async () => {
  const owner = new Owner();
  assert.throws(
    () => new PipelineLayoutCache({ device: owner } as unknown as { backend: ShaderLayoutOwner }),
    /backend/
  );
  const cache = new PipelineLayoutCache({ backend: owner });
  const record = await cache.getOrCreate(await _groups(owner));
  assert.equal(isPipelineLayoutRecord({ ...record }), false);
  assert.equal(isPipelineLayoutRecord(record), true);
});
/** New native-descriptor API captures once before the digest await, and normalizes native default values. */
test('captures descriptors before await and canonicalizes order and defaults', async () => {
  const owner = new Owner();
  const cache = new BindGroupLayoutCache({ backend: owner });
  const descriptor: GPUBindGroupLayoutDescriptor = {
    entries: [
      { binding: 2, visibility: 4, buffer: {} },
      { binding: 0, visibility: 4, sampler: {} },
    ],
  };
  const pending = cache.getOrCreate(descriptor);
  descriptor.entries[0]!.binding = 7;
  const first = await pending;
  const equal = await cache.getOrCreate({
    entries: [
      { binding: 0, visibility: 4, sampler: { type: 'filtering' } },
      {
        binding: 2,
        visibility: 4,
        buffer: { type: 'uniform', hasDynamicOffset: false, minBindingSize: 0 },
      },
    ],
  });
  assert.equal(first, equal);
  assert.deepEqual(
    first.descriptor.entries.map((entry) => entry.binding),
    [0, 2]
  );
  assert.equal(Object.isFrozen(first.descriptor.entries), true);
  assert.match(first.key, /^[a-f0-9]{64}$/);
  assert.equal(owner.groupCalls, 1);
});
/** Original clear contract: an already-running preparation may finish, but cannot republish into a cleared cache. */
test('does not republish a pending layout after clear', async () => {
  const owner = new Owner();
  let resolveNative!: (layout: GPUBindGroupLayout) => void;
  const native = new Promise<GPUBindGroupLayout>((resolve) => {
    resolveNative = resolve;
  });
  const started = _deferred<void>();
  /** Hold only the native boundary so clear occurs after pending admission. */
  const delayed = {
    ...owner,
    createPipelineLayout: owner.createPipelineLayout,
    createBindGroupLayout(): Promise<GPUBindGroupLayout> {
      started.resolve();
      return native;
    },
  };
  const cache = new BindGroupLayoutCache({ backend: delayed });
  const pending = cache.getOrCreate({ entries: [] });
  await started.promise;
  cache.clear();
  resolveNative({} as GPUBindGroupLayout);
  const record = await pending;
  assert.equal(cache.get(record.key), undefined);
  assert.equal(cache.readyCount, 0);
});
/** Actual device generation can change across digest/native awaits, and invalidation must not publish an old handle. */
test('rejects a device invalidation during native preparation', async () => {
  const owner = new Owner();
  const started = _deferred<void>();
  const native = _deferred<GPUBindGroupLayout>();
  /** Hold actual native work across the tested generation transition. */
  const delayed = {
    ...owner,
    createPipelineLayout: owner.createPipelineLayout,
    createBindGroupLayout(): Promise<GPUBindGroupLayout> {
      started.resolve();
      return native.promise;
    },
  };
  const cache = new BindGroupLayoutCache({ backend: delayed });
  const pending = cache.getOrCreate({ entries: [] });
  await started.promise;
  delayed.deviceGeneration++;
  native.resolve({} as GPUBindGroupLayout);
  await assert.rejects(pending, /stale/);
  assert.equal(cache.readyCount, 0);
});

/** Every deduplicated caller crosses the same real async device-lifetime boundary, not only the first publisher. */
test(
  'rejects all pending deduplicated callers after device invalidation',
  { timeout: 3000 },
  async (context) => {
    const owner = new Owner();
    const native = _deferred<GPUBindGroupLayout>();
    const bothEntered = _deferred<void>();
    /** Hold only the native result while both production callers join its pending operation. */
    const delayed = {
      ...owner,
      createPipelineLayout: owner.createPipelineLayout,
      createBindGroupLayout(): Promise<GPUBindGroupLayout> {
        return native.promise;
      },
    };
    const cache = new BindGroupLayoutCache({ backend: delayed });
    const probe = cache as unknown as {
      _getOrCreate(key: string, descriptor: GPUBindGroupLayoutDescriptor): Promise<unknown>;
    };
    const original = probe._getOrCreate;
    let count = 0;
    /** Pass-through observation makes the test independent of digest/timer timing. */
    context.mock.method(
      probe,
      '_getOrCreate',
      function (this: typeof probe, key: string, descriptor: GPUBindGroupLayoutDescriptor): Promise<unknown> {
        const operation = original.call(this, key, descriptor);
        if (++count === 2) {
          bothEntered.resolve();
        }
        return operation;
      }
    );
    const first = cache.getOrCreate({ entries: [] });
    const second = cache.getOrCreate({ entries: [] });
    await bothEntered.promise;
    assert.equal(cache.getStats().pendingDedupeCount, 1);
    delayed.deviceGeneration++;
    native.resolve({} as GPUBindGroupLayout);
    const results = await Promise.allSettled([first, second]);
    assert.deepEqual(
      results.map((result) => result.status),
      ['rejected', 'rejected']
    );
    assert.equal(cache.readyCount, 0);
  }
);
/** Equal numeric device generations do not authorize borrowing a different Viewer's native layouts. */
test('rejects foreign and unbranded group records before creating a pipeline layout', async () => {
  const first = new Owner();
  const second = new Owner();
  const cache = new PipelineLayoutCache({ backend: first });
  const groups = await _groups(second);
  await assert.rejects(cache.getOrCreate(groups), /owner/);
  assert.equal(first.pipelineCalls, 0);
  const own = await _groups(first);
  own[0] = { ...own[0]! };
  await assert.rejects(cache.getOrCreate(own), /owned/);
  const forged = await _groups(first);
  forged[3] = { ...forged[3]!, key: 'bad' };
  await assert.rejects(cache.getOrCreate(forged), /owned/);
  assert.equal(first.pipelineCalls, 0);
});
/** Constructor budgets and pipeline group count are admitted at preparation, never in a draw loop. */
test('validates preparation budgets and fixed four-group pipeline shape', async () => {
  const owner = new Owner();
  assert.throws(() => new BindGroupLayoutCache({ backend: owner, maximumEntries: 0 }), /maximumEntries/);
  const cache = new PipelineLayoutCache({ backend: owner });
  await assert.rejects(cache.getOrCreate([]), /four/);
  assert.equal(owner.pipelineCalls, 0);
});
/** Failed preparations retain no more diagnostic records than the configured negative-cache budget. */
test('bounds negative layout entries and permits explicit invalidation', async () => {
  const owner = new Owner();
  const cache = new BindGroupLayoutCache({ backend: owner, maximumEntries: 1 });
  owner.groupFailure = new Error('bounded failure');
  await assert.rejects(cache.getOrCreate({ entries: [] }), /bounded failure/);
  await assert.rejects(
    cache.getOrCreate({ entries: [{ binding: 0, visibility: 4, sampler: {} }] }),
    /bounded failure/
  );
  assert.equal(cache.failedCount, 1);
  owner.groupFailure = undefined;
  const record = await cache.getOrCreate({ entries: [] });
  assert.equal(cache.invalidate(record.key), true);
  assert.equal(cache.get(record.key), undefined);
});
/** Destruction drops references and prevents any later preparation on a retired cache instance. */
test('rejects destroyed cache access and malformed inspection digests', async () => {
  const owner = new Owner();
  const cache = new BindGroupLayoutCache({ backend: owner });
  await cache.getOrCreate({ entries: [] });
  assert.throws(() => cache.get('incomplete'), /digest/);
  cache.destroy();
  cache.destroy();
  assert.equal(cache.readyCount, 0);
  await assert.rejects(cache.getOrCreate({ entries: [] }), /stale/);
});

/** Original descriptor assertions74/101:all native resource fields participate in a frozen,sorted identity;only native factories are doubled. */
test('original descriptor resource order and complete native identity are preserved', async () => {
  const owner = new Owner();
  const cache = new BindGroupLayoutCache({ backend: owner });
  const entries: GPUBindGroupLayoutEntry[] = [
    { binding: 3, visibility: 3, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 80 } },
    {
      binding: 1,
      visibility: 2,
      texture: { sampleType: 'float', viewDimension: '2d', multisampled: false },
    },
    { binding: 2, visibility: 2, sampler: { type: 'filtering' } },
  ];
  const first = await cache.getOrCreate({ entries });
  const reordered = await cache.getOrCreate({ entries: entries.slice().reverse() });
  const changed = await cache.getOrCreate({
    entries: entries.map((entry) =>
      entry.binding === 1 ? { ...entry, texture: { ...entry.texture, sampleType: 'uint' } } : entry
    ),
  });
  assert.equal(first, reordered);
  assert.notEqual(first.key, changed.key);
  assert.deepEqual(
    first.descriptor.entries.map((entry) => entry.binding),
    [1, 2, 3]
  );
  assert.equal(first.descriptor.entries[0]!.visibility, 2);
  assert.equal(first.descriptor.entries[0]!.texture!.sampleType, 'float');
  assert.equal(first.descriptor.entries[1]!.sampler!.type, 'filtering');
  assert.equal(first.descriptor.entries[2]!.buffer!.hasDynamicOffset, true);
  assert.equal(first.descriptor.entries[2]!.buffer!.minBindingSize, 80);
  assert.equal(Object.isFrozen(first.descriptor), true);
  assert.equal(Object.isFrozen(first.descriptor.entries), true);
  assert.equal(Object.isFrozen(first.descriptor.entries[2]!.buffer), true);
});

/** Original empty descriptor is unchanged;native texture:{} now intentionally expands WebGPU defaults instead of the old private format's rejection. */
test('original empty groups remain explicit while native texture defaults are captured', async () => {
  const owner = new Owner();
  const cache = new BindGroupLayoutCache({ backend: owner });
  const empty = await cache.getOrCreate({ entries: [] });
  const texture = await cache.getOrCreate({ entries: [{ binding: 0, visibility: 2, texture: {} }] });
  assert.deepEqual(empty.descriptor, { entries: [] });
  assert.equal(Object.isFrozen(empty.descriptor), true);
  assert.equal(Object.isFrozen(empty.descriptor.entries), true);
  assert.deepEqual(texture.descriptor.entries[0]!.texture, {
    sampleType: 'float',
    viewDimension: '2d',
    multisampled: false,
  });
  assert.equal(Object.isFrozen(texture.descriptor.entries[0]!.texture), true);
});

for (const fixture of originalResourceLayouts) {
  /** Original six resource layouts detach caller data before hashing and retain cloneable frozen metadata independently of native handles. */
  test(`captures immutable original resource layout ${fixture.name}`, async () => {
    const owner = new Owner();
    const cache = new BindGroupLayoutCache({ backend: owner });
    const entry = structuredClone(fixture.entry);
    const pending = cache.getOrCreate({ entries: [entry] });
    entry.binding = 7;
    entry.visibility = 4;
    if (entry.buffer !== undefined) {
      entry.buffer.type = entry.buffer.type === 'uniform' ? 'storage' : 'uniform';
    }
    if (entry.texture !== undefined) {
      entry.texture.sampleType = 'sint';
    }
    if (entry.storageTexture !== undefined) {
      entry.storageTexture.format = 'rgba16float';
    }
    if (entry.sampler !== undefined) {
      entry.sampler.type = 'comparison';
    }
    const record = await pending;
    const nested = record.descriptor.entries[0]!;
    assert.deepEqual(record.descriptor, { entries: [fixture.entry] });
    assert.equal(Object.isFrozen(record.descriptor), true);
    assert.equal(Object.isFrozen(record.descriptor.entries), true);
    assert.equal(Object.isFrozen(nested), true);
    assert.equal(
      Object.isFrozen(nested.buffer ?? nested.texture ?? nested.storageTexture ?? nested.sampler),
      true
    );
    assert.deepEqual(structuredClone(record.descriptor), record.descriptor);
    assert.equal(owner.groupCalls, 1);
  });
}

for (const fixture of originalStorageFormats) {
  /** Original format-only assertion:production capture/freeze/clone is tested with only the native factory doubled;actual support is tested separately on hardware. */
  test(`captures original storage format ${fixture.format} without claiming device support`, async () => {
    const owner = new Owner();
    const cache = new BindGroupLayoutCache({ backend: owner });
    const storageTexture: GPUStorageTextureBindingLayout = {
      access: 'write-only',
      format: fixture.format,
      viewDimension: '2d',
    };
    const descriptor: GPUBindGroupLayoutDescriptor = {
      entries: [{ binding: 0, visibility: 2, storageTexture }],
    };
    const pending = cache.getOrCreate(descriptor);
    storageTexture.format = fixture.format === 'r32float' ? 'rgba8unorm' : 'r32float';
    descriptor.entries[0]!.binding = 9;
    const record = await pending;
    assert.deepEqual(record.descriptor, {
      entries: [
        {
          binding: 0,
          visibility: 2,
          storageTexture: { access: 'write-only', format: fixture.format, viewDimension: '2d' },
        },
      ],
    });
    assert.equal(Object.isFrozen(record.descriptor.entries[0]!.storageTexture), true);
    assert.equal(Object.isFrozen(record.descriptor.entries[0]), true);
    assert.deepEqual(structuredClone(record.descriptor), record.descriptor);
    assert.equal(owner.groupCalls, 1);
    cache.destroy();
  });
}
