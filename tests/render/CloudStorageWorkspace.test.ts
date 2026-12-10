import test from 'node:test';
import assert from 'node:assert/strict';
import { CloudStorageWorkspace } from '../../src/render/features/volume/clouds/CloudStorageWorkspace.js';
import { CloudKernel } from '../../src/render/features/volume/clouds/CloudKernel.js';
import type { CloudTextureSet } from '../../src/render/features/volume/clouds/CloudTextureSet.js';
import { captureCloudParameters } from '../../src/render/features/volume/clouds/CloudParameters.js';
import { createNativeGeometryBackingFixture } from './nativeGeometryBackingFixture.js';
import type { GpuBufferPool, GpuBufferAllocation } from '../../src/render/gpu/buffers/GpuBufferPool.js';

/** Native-only fixture around the actual shared Backend/Manager/Registry and transaction. */
async function _native(budgetBytes = 8192) {
  return createNativeGeometryBackingFixture({ managerOptions: { budgetBytes, maximumBackings: 16 } });
}
/** Require an actual published Pool allocation, never a duplicated allocation algorithm. */
function _allocate(pool: GpuBufferPool, bytes: number): GpuBufferAllocation {
  const value = pool.tryAllocate(bytes);
  assert.ok('slot' in value);
  return value;
}
/** Two independent read/write parents; both have a nonzero allocation at byte256. */
function _ranges(n: Awaited<ReturnType<typeof _native>>) {
  const manager = n.backend.buffers!;
  const profile = {
    label: 'cloud ranges',
    usage: 128 | 8 | 4,
    preferredBankBytes: 1024,
    budgetBytes: 1024,
    maximumAllocations: 4,
    allocationAlignment: 4,
    bindingMode: 'range' as const,
  };
  const input = manager.createPool(profile);
  const output = manager.createPool(profile);
  const prefixA = _allocate(input, 256);
  const prefixB = _allocate(output, 256);
  const a = _allocate(input, 16);
  const b = _allocate(output, 16);
  return {
    input,
    output,
    a,
    b,
    prefixA,
    prefixB,
    close() {
      input.free(a);
      output.free(b);
      input.free(prefixA);
      output.free(prefixB);
      input.destroy();
      output.destroy();
    },
  };
}

test('dedicated cloud storage uses exact Manager backing and requires explicit initialization', async (t) => {
  const n = await _native();
  t.after(n.close);
  const workspace = CloudStorageWorkspace.create(n.backend, {
    label: 'cloud',
    inputBytes: 16,
    outputBytes: 64,
  });
  assert.equal(n.stats().backingBytes, 80);
  assert.deepEqual(
    n.descriptors.map((d) => [d.size, d.usage]),
    [
      [16, 136],
      [64, 132],
    ]
  );
  assert.equal(workspace.input.resource, n.backend.resources.get(n.buffers[0] as unknown as GPUBuffer));
  assert.equal(workspace.input.offset, 0);
  workspace.destroy();
  workspace.destroy();
  assert.equal(n.stats().backingBytes, 0);
  for (const bytes of [0, 3, 17, 33 * 1024 * 1024]) {
    assert.throws(
      () => CloudStorageWorkspace.create(n.backend, { label: 'bad', inputBytes: bytes, outputBytes: 16 }),
      /binding limit/
    );
  }
  assert.equal(n.creates, 2);
});

test('second backing failure rolls back this request and preserves another owner and old workspace', async (t) => {
  const n = await _native(128);
  t.after(n.close);
  const old = CloudStorageWorkspace.create(n.backend, { label: 'old', inputBytes: 16, outputBytes: 16 });
  assert.throws(
    () => CloudStorageWorkspace.create(n.backend, { label: 'replacement', inputBytes: 64, outputBytes: 64 }),
    /budget-exhausted/
  );
  assert.equal(n.stats().backingBytes, 32);
  assert.equal(old.input.resource.live, true);
  assert.equal(old.output.resource.live, true);
  n.state.failAt = n.creates + 2;
  assert.throws(
    () => CloudStorageWorkspace.create(n.backend, { label: 'fault', inputBytes: 16, outputBytes: 16 }),
    /native allocation failure/
  );
  assert.equal(n.stats().backingBytes, 32);
  old.destroy();
  assert.equal(n.stats().backingBytes, 0);
});

test('dedicated destruction retains charge until actual original submit or discard', async (t) => {
  const n = await _native();
  t.after(n.close);
  for (const submitted of [false, true]) {
    const storage = CloudStorageWorkspace.create(n.backend, {
      label: 'held',
      inputBytes: 16,
      outputBytes: 16,
    });
    n.backend.beginFrame();
    storage.destroy();
    assert.equal(storage.input.resource.live, false);
    assert.equal(n.stats().retiringBackingBytes, 32);
    if (submitted) {
      n.backend.endFrame();
    } else {
      n.backend.abortFrame();
    }
    assert.equal(n.stats().backingBytes, 0);
  }
});

test('Pool workspace preserves nonzero windows and pins until consumers and encoder settle', async (t) => {
  const n = await _native();
  t.after(n.close);
  const r = _ranges(n);
  const workspace = CloudStorageWorkspace.borrow(
    n.backend,
    { pool: r.input, allocation: r.a },
    { pool: r.output, allocation: r.b }
  );
  assert.equal(workspace.input.offset, 256);
  assert.equal(workspace.output.offset, 256);
  assert.equal(workspace.input.byteLength, 16);
  assert.equal(r.input.free(r.a), false);
  workspace.retain(n.backend);
  assert.throws(() => workspace.destroy(), /Retire cloud kernels/);
  workspace.release();
  n.backend.beginFrame();
  assert.throws(() => workspace.destroy(), /Settle the active encoder/);
  assert.equal(r.input.free(r.a), false);
  n.backend.abortFrame();
  workspace.destroy();
  r.close();
  assert.equal(n.stats().backingBytes, 0);
});

test('admission refuses padding, same-parent roles and foreign resources without leaking pins', async (t) => {
  const n = await _native();
  t.after(n.close);
  const r = _ranges(n);
  assert.throws(
    () =>
      CloudStorageWorkspace.borrow(
        n.backend,
        { pool: r.input, allocation: r.a },
        { pool: r.input, allocation: r.a }
      ),
    /distinct storage parents/
  );
  const padded = _allocate(r.input, 1);
  assert.throws(
    () =>
      CloudStorageWorkspace.borrow(
        n.backend,
        { pool: r.input, allocation: padded },
        { pool: r.output, allocation: r.b }
      ),
    /padding/
  );
  r.input.free(padded);
  const other = await _native();
  try {
    assert.throws(
      () =>
        CloudStorageWorkspace.borrow(
          other.backend,
          { pool: r.input, allocation: r.a },
          { pool: r.output, allocation: r.b }
        ),
      /foreign/
    );
  } finally {
    other.close();
  }
  r.close();
  assert.equal(n.stats().backingBytes, 0);
});

test('one externally retired parent does not strand the other allocation pin', async (t) => {
  const n = await _native();
  t.after(n.close);
  const r = _ranges(n);
  const storage = CloudStorageWorkspace.borrow(
    n.backend,
    { pool: r.input, allocation: r.a },
    { pool: r.output, allocation: r.b }
  );
  n.backend.releaseBufferResource(storage.input.resource.resource!);
  storage.destroy();
  assert.equal(r.output.free(r.b), true);
  r.output.free(r.prefixB);
  r.output.destroy();
  r.input.destroy();
  assert.equal(n.stats().backingBytes, 0);
});

test('a dynamic Pool window is captured as a fixed native offset outside the frame loop', async (t) => {
  const n = await _native();
  t.after(n.close);
  const r = _ranges(n);
  r.input.free(r.a);
  const large = _allocate(r.input, 768);
  const window = { offset: 256, dynamicOffset: 256, byteLength: 16 };
  const storage = CloudStorageWorkspace.borrow(
    n.backend,
    { pool: r.input, allocation: large, window },
    { pool: r.output, allocation: r.b }
  );
  assert.equal(storage.input.offset, 768);
  window.offset = 0;
  window.byteLength = 4;
  assert.equal(storage.input.offset, 768);
  assert.equal(storage.input.byteLength, 16);
  storage.destroy();
  r.input.free(large);
  r.input.free(r.prefixA);
  r.output.free(r.b);
  r.output.free(r.prefixB);
  r.input.destroy();
  r.output.destroy();
  assert.equal(n.stats().backingBytes, 0);
});

test('actual CloudKernel cancellation releases its preparation hold', async (t) => {
  const n = await _native();
  t.after(n.close);
  const storage = CloudStorageWorkspace.create(n.backend, {
    label: 'cancel',
    inputBytes: 16,
    outputBytes: 16,
  });
  const controller = new AbortController();
  const reason = new Error('cancel before preparation');
  controller.abort(reason);
  const textures = {
    backend: n.backend,
    isDestroyed() {
      return false;
    },
  } as unknown as CloudTextureSet;
  await assert.rejects(
    CloudKernel.prepare(n.backend, textures, captureCloudParameters(), {
      consumerCode: '',
      entryPoint: 'main',
      storage,
      workgroups: 1,
      signal: controller.signal,
    }),
    (error) => error === reason
  );
  storage.destroy();
  assert.equal(n.stats().backingBytes, 0);
});

test('device loss revokes dedicated and borrowed storage without a new owner', async (t) => {
  const n = await _native();
  t.after(n.close);
  const r = _ranges(n);
  const storage = CloudStorageWorkspace.borrow(
    n.backend,
    { pool: r.input, allocation: r.a },
    { pool: r.output, allocation: r.b }
  );
  n.backend.invalidateDevice();
  assert.throws(() => storage.retain(n.backend), /retired/);
  assert.throws(
    () => CloudStorageWorkspace.create(n.backend, { label: 'lost', inputBytes: 16, outputBytes: 16 }),
    /inactive/
  );
  storage.destroy();
  r.input.destroy();
  r.output.destroy();
  assert.equal(n.stats().backingBytes, 0);
});

test('missing manager is rejected without silently creating a global budget', async (t) => {
  const n = await createNativeGeometryBackingFixture();
  t.after(n.close);
  assert.throws(
    () => CloudStorageWorkspace.create(n.backend, { label: 'absent', inputBytes: 16, outputBytes: 16 }),
    /explicitly initialized/
  );
  assert.equal(n.backend.buffers, undefined);
  assert.equal(n.creates, 0);
});
