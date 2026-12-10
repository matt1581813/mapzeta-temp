import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { NativeGeometryPool } from '../../src/render/features/virtualGeometry/NativeGeometryPool.js';
import { NativePageStore } from '../../src/resource/loaders/nanite/NativePageStore.js';
import { readNativeLodDirectory } from '../../src/shared/nanite/NativeLodDirectory.js';
import { readNativeStreamRequest } from '../../src/shared/nanite/NativeStream.js';
import { readNativeGeometryRequest } from '../../src/shared/nanite/NativeGeometry.js';
import { readNativePageInstallation } from '../../src/resource/loaders/nanite/readNativeGeometryPages.js';
import { createNativeGeometryBackingFixture } from './nativeGeometryBackingFixture.js';
import type { NativePageAddressMetadata } from '../../src/resource/loaders/nanite/readNativeGeometryPages.js';

const dataRoot = 'D:/aitmp/mapzeta-nanite/artifacts/migration/naniteWebFull03Data/';
const rawRoot =
  'D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-streaming-format-full03/raw/';

test('all173 real full03 catalogs and LOD directories fit the bounded static profile without changing page bytes', async () => {
  const catalog = JSON.parse(await readFile(dataRoot + 'catalog.json', 'utf8'));
  let totalPages = 0;
  let clusters = 0;
  for (const resource of catalog.resources) {
    const request = readNativeStreamRequest(resource.open);
    assert.equal(request.action, 'open');
    const directory = readNativeLodDirectory(JSON.parse(await readFile(resource.directoryFile, 'utf8')));
    assert.equal(directory.resource, resource.id);
    if (request.action === 'open') {
      assert.equal(directory.pages.length, request.geometry.pageCount);
    }
    totalPages += directory.pages.length;
    clusters += directory.pages.reduce((sum, page) => sum + page.clusters.length, 0);
  }
  assert.equal(catalog.resources.length, 173);
  assert.equal(catalog.glass.length, 24);
  assert.equal(totalPages, 2944);
  assert.equal(clusters, 281998);
  const largest = catalog.resources.find((row: { id: string }) => row.id === 'mesh51');
  assert.throws(() => readNativeGeometryRequest(largest.open.geometry), /closure/);
  assert.throws(() =>
    readNativeStreamRequest({
      action: 'page',
      key: largest.open.directory.sha256,
      pageIndex: 64,
      url: 'http://full03.invalid/page',
    })
  );
});

test('largest real52-page resource keeps incremental flattened address graphs valid beyond the old512-cluster extent', async () => {
  const catalog = JSON.parse(await readFile(dataRoot + 'catalog.json', 'utf8'));
  const row = catalog.resources.find((row: { id: string }) => row.id === 'mesh51');
  const directory = readNativeLodDirectory(JSON.parse(await readFile(row.directoryFile, 'utf8')));
  const raw = JSON.parse(await readFile(rawRoot + 'manifest.json', 'utf8'));
  const states = await readFile(
    rawRoot + raw.blocks.find((block: { id: string }) => block.id === row.mesh.PageStreamingStates).file
  );
  const root = await readFile(rawRoot + 'mesh51.root.bin');
  const stream = await readFile(rawRoot + 'mesh51.stream.bin');
  const graphs = new Map<number, NativePageAddressMetadata>();
  let vertices = 0;
  let constantAxes = 0;
  for (let pageIndex = 0; pageIndex < directory.pages.length; pageIndex++) {
    const page = directory.pages[pageIndex]!;
    const offset = states.readUInt32LE(pageIndex * 20);
    const length = states.readUInt32LE(pageIndex * 20 + 4);
    const source = pageIndex === 0 ? root : stream;
    const result = readNativePageInstallation(
      {
        pageIndex,
        bytes: new Uint8Array(source.subarray(offset, offset + length)).buffer,
        dependencies: Array.from(page.dependencies),
      },
      graphs,
      page.vertexBase,
      page.indexBase
    );
    assert.equal(result.data.vertexCount, page.vertexCount);
    assert.equal(result.data.triangleCount, page.triangleCount);
    for (let cluster = 0; cluster < result.data.clusterCount; cluster++) {
      for (let axis = 0; axis < 3; axis++) {
        if (result.data.parameters[cluster * 64 + 17 + axis] === 0) {
          constantAxes++;
        }
      }
    }
    graphs.set(pageIndex, result.metadata);
    vertices += result.data.vertexCount;
  }
  assert.equal(vertices, directory.vertexCount);
  assert.equal(graphs.size, 52);
  assert.ok(constantAxes > 0, 'Actual planar clusters require zero-bit axes.');
});

test('Nanite logical storage automatically adapts physical buffers to different device limits with the same caller budget', async () => {
  const catalog = JSON.parse(await readFile(dataRoot + 'catalog.json', 'utf8'));
  const row = catalog.resources.find((row: { id: string }) => row.id === 'mesh51');
  const directory = readNativeLodDirectory(JSON.parse(await readFile(row.directoryFile, 'utf8')));
  const counts: number[] = [];
  for (const binding of [256 * 1024, 512 * 1024]) {
    const native = await createNativeGeometryBackingFixture({
      maxBufferSize: 2 * 1024 * 1024,
      managerOptions: { budgetBytes: 3 * 1024 * 1024, maximumBackings: 64 },
    });
    try {
      // Simulated native capability only;the production Manager/adapter decide all capacities and ownership.
      Object.assign(native.backend.device.limits, { maxStorageBufferBindingSize: binding });
      const pool = NativeGeometryPool.createManaged(native.backend, [directory], {
        budgetBytes: 3 * 1024 * 1024,
      });
      counts.push(pool.state.bankCount);
      assert.ok(pool.capacityBytes > binding);
      assert.ok(pool.capacityBytes <= 3 * 1024 * 1024);
      for (const descriptor of native.descriptors) {
        assert.ok(descriptor.size <= binding);
      }
      assert.equal(native.stats().backingBytes, pool.capacityBytes);
      pool.destroy();
      assert.equal(native.stats().backingBytes, 0);
    } finally {
      native.close();
    }
  }
  assert.ok(counts[0]! > counts[1]!);
});

test('Resource metadata capacity is creation-time configuration and all173 real directories close to zero', async (t) => {
  const catalog = JSON.parse(await readFile(dataRoot + 'catalog.json', 'utf8'));
  const routes = new Map<string, string>(
    catalog.transport
      .filter((row: { path: string }) => row.path.endsWith('/directory'))
      .map((row: { path: string; file: string }) => [row.path, row.file])
  );
  const original = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const path = new URL(String(input)).pathname;
    const body = new Uint8Array(await readFile(routes.get(path)!));
    return new Response(body, { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  const store = new NativePageStore({ maximumResources: 256, maximumBytes: 256 * 1024 * 1024 });
  t.after(() => store.destroy());
  for (const row of catalog.resources) {
    const opened = await store.execute(readNativeStreamRequest(row.open), new AbortController().signal);
    assert.equal(opened.kind, 'opened');
  }
  assert.equal(store.diagnostics.entries, 173);
  assert.ok(store.diagnostics.reservedBytes < 256 * 1024 * 1024);
  assert.ok(store.diagnostics.reservedBytes > 8 * 1024 * 1024);
  store.destroy();
  assert.deepEqual(store.diagnostics, { entries: 0, pages: 0, pending: 0, reservedBytes: 0 });
  assert.doesNotThrow(() => new NativePageStore({ maximumResources: 1819 }));
  assert.throws(() => new NativePageStore({ maximumResources: 4097 }));
  assert.throws(() => new NativePageStore({ maximumBytes: 256 * 1024 * 1024 + 1 }));
});
