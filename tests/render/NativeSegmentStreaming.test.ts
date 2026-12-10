import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { NativePageStore } from '../../src/resource/loaders/nanite/NativePageStore.js';
import { readNativeStreamRequest } from '../../src/shared/nanite/NativeStream.js';
import { readNativeLodDirectory } from '../../src/shared/nanite/NativeLodDirectory.js';
import { prepareNativeStorage } from '../../src/render/features/virtualGeometry/prepareNativeStorage.js';
import { NativeGeometryPool } from '../../src/render/features/virtualGeometry/NativeGeometryPool.js';
import { createNativeGeometryBackingFixture } from './nativeGeometryBackingFixture.js';
import type { NativeLodDirectory } from '../../src/shared/nanite/NativeLodDirectory.js';

const catalogPath = 'D:/aitmp/mapzeta-nanite/artifacts/migration/naniteSegmentStreaming/catalog-03-04.json';

test('real03+04 admits322 unique native directories within the unchanged256MiB byte budget and closes all', async (t) => {
  const catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
  assert.equal(catalog.resources.length, 322);
  assert.equal(catalog.glass.length, 48);
  assert.deepEqual(
    catalog.segments.map((row: { name: string }) => row.name),
    ['03', '04']
  );
  const routes = new Map<string, string>(
    catalog.transport.map((row: { path: string; file: string }) => [row.path, row.file])
  );
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  globalThis.fetch = async (input) => {
    const body = new Uint8Array(await readFile(routes.get(new URL(String(input)).pathname)!));
    return new Response(body, { status: 200 });
  };
  const store = new NativePageStore({ maximumResources: 322, maximumBytes: 256 * 1024 * 1024 });
  t.after(() => store.destroy());
  const keys = new Set<string>();
  const directories: NativeLodDirectory[] = [];
  let directoryBytes = 0;
  for (const row of catalog.resources) {
    const request = readNativeStreamRequest(row.open);
    const result = await store.execute(request, new AbortController().signal);
    assert.equal(result.kind, 'opened');
    if (result.kind !== 'opened') {
      throw new Error('Expected real admitted directory.');
    }
    keys.add(result.key);
    directoryBytes += row.open.directory.byteLength;
    directories.push(readNativeLodDirectory(JSON.parse(await readFile(row.directoryFile, 'utf8'))));
  }
  assert.equal(keys.size, 322);
  assert.equal(store.diagnostics.entries, 322);
  assert.equal(store.diagnostics.reservedBytes, directoryBytes);
  assert.ok(directoryBytes < 256 * 1024 * 1024);
  const plan = prepareNativeStorage(
    directories,
    { budgetBytes: 208666624 },
    { maxBufferSize: 256 * 1024 * 1024, maxStorageBufferBindingSize: 128 * 1024 * 1024 }
  );
  assert.ok(plan.capacityBytes <= 208666624);
  assert.ok(plan.vertices * 12 <= 128 * 1024 * 1024);
  assert.ok(plan.indices * 4 <= 128 * 1024 * 1024);
  assert.equal(
    directories.reduce((sum, row) => sum + row.pages.length, 0),
    5721
  );
  assert.equal(plan.maximumPages, 4096);
  const native = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 208666624, maximumBackings: 64 },
  });
  try {
    const pool = NativeGeometryPool.createManaged(native.backend, directories, { budgetBytes: 208666624 });
    assert.equal(pool.state.maximumPages, 4096);
    assert.equal(pool.capacityBytes, plan.capacityBytes);
    pool.destroy();
    assert.equal(native.stats().backingBytes, 0);
    // Explicit limits retain their original reject semantics instead of being silently clamped.
    assert.throws(
      () =>
        NativeGeometryPool.createManaged(native.backend, directories, {
          budgetBytes: 208666624,
          maximumResidentPages: 4097,
        }),
      /residency capacity/
    );
    assert.equal(native.stats().backingBytes, 0);
  } finally {
    native.close();
  }
  store.destroy();
  assert.deepEqual(store.diagnostics, { entries: 0, pages: 0, pending: 0, reservedBytes: 0 });

  // A larger identity allowance never bypasses the independent byte-admission boundary.
  const first = catalog.resources[0];
  const bounded = new NativePageStore({
    maximumResources: 4096,
    maximumBytes: first.open.directory.byteLength - 1,
  });
  await assert.rejects(
    bounded.execute(readNativeStreamRequest(first.open), new AbortController().signal),
    /capacity/
  );
  assert.deepEqual(bounded.diagnostics, { entries: 0, pages: 0, pending: 0, reservedBytes: 0 });
});
