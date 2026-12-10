import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, open } from 'node:fs/promises';
import { NativePageStore } from '../../../src/resource/loaders/nanite/NativePageStore.js';
import { readNativeStreamRequest } from '../../../src/shared/nanite/NativeStream.js';
import { loadMeshoptGpuMetadataBlock } from '../../../src/resource/codecs/meshopt/loadMeshoptBlock.js';
import { readMeshoptGpuMetadata } from '../../../src/shared/data/MeshoptGpuData.js';
import type { MeshoptGpuRange } from '../../../src/shared/data/MeshoptGpuData.js';

/** Real production CPU decode/cache with only HTTP represented by a finite local Range read. */
async function _fixture() {
  const catalog = JSON.parse(
    await readFile(
      'D:/aitmp/mapzeta-nanite/artifacts/migration/naniteCompactGpuAssets03Gzip/catalog.json',
      'utf8'
    )
  );
  const row = catalog.resources.find((row: { id: string }) => row.id === 'mesh90');
  const previous = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = async (input, options) => {
    options?.signal?.throwIfAborted();
    const path = new URL(String(input)).pathname;
    const range = new Headers(options?.headers).get('Range');
    const offset = range === null ? 0 : Number(range.match(/^bytes=(\d+)-/)![1]);
    const route = catalog.transport.find(
      (route: { path: string; storedByteOffset?: number }) =>
        route.path === path && (route.storedByteOffset ?? 0) === offset
    );
    const bytes = new Uint8Array(route.storedByteLength);
    const file = await open(route.file, 'r');
    try {
      assert.equal((await file.read(bytes, 0, bytes.length, offset)).bytesRead, bytes.length);
    } finally {
      await file.close();
    }
    requests.push(path);
    return new Response(bytes, {
      status: range === null ? 200 : 206,
      headers:
        range === null ? {} : { 'Content-Range': `${range.replace('=', ' ')}/${route.containerByteLength}` },
    });
  };
  return {
    row,
    catalog,
    requests,
    close() {
      globalThis.fetch = previous;
    },
  };
}

test('gzip metadata stays bounded, ignores legacy checksum fields and rejects cancellation or declared-size mismatch', async (t) => {
  const fixture = await _fixture();
  t.after(fixture.close);
  const descriptor: MeshoptGpuRange = fixture.row.open.geometry.gpuPages[0].metadata;
  const signal = new AbortController().signal;
  const raw = await loadMeshoptGpuMetadataBlock(descriptor, signal, descriptor);
  assert.equal(raw.byteLength, descriptor.byteLength);
  assert.equal(new Uint32Array(raw)[1], 2);
  for (const delta of [-4, 4]) {
    await assert.rejects(
      loadMeshoptGpuMetadataBlock(
        { ...descriptor, byteLength: descriptor.byteLength + delta },
        signal,
        descriptor
      ),
      /length mismatch/
    );
  }
  assert.deepEqual(await loadMeshoptGpuMetadataBlock({ ...descriptor, crc32: 0 }, signal, descriptor), raw);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(loadMeshoptGpuMetadataBlock(descriptor, controller.signal, descriptor), /abort/i);
});

test('Resource charges reconstructed cache bytes, not compact file bytes, and transfer leaves the retained cache valid', async (t) => {
  const fixture = await _fixture();
  t.after(fixture.close);
  const row = fixture.row;
  const descriptor: MeshoptGpuRange = row.open.geometry.gpuPages[0].metadata;
  const signal = new AbortController().signal;
  const parsed = readMeshoptGpuMetadata(
    await loadMeshoptGpuMetadataBlock(descriptor, signal, descriptor),
    row.open.geometry.gpuPages[0].source.byteLength,
    row.open.geometry.root
  );
  const expandedBytes = 128 + parsed.parameters.byteLength + parsed.encoding.chunks.length * 52;
  assert.ok(expandedBytes > descriptor.byteLength);
  for (const fits of [false, true]) {
    const budget = row.open.directory.byteLength + (fits ? expandedBytes : descriptor.byteLength);
    const store = new NativePageStore({ maximumBytes: budget });
    try {
      await store.execute(readNativeStreamRequest(row.open), signal);
      const request = readNativeStreamRequest({
        action: 'page',
        key: row.open.directory.sha256,
        pageIndex: 0,
        url: row.open.geometry.root.url,
      });
      const result = await store.execute(request, signal);
      assert.equal(result.kind, 'page');
      if (result.kind !== 'page') {
        throw new Error('wrong page result');
      }
      structuredClone(result, { transfer: [result.data.source, result.data.parameters.buffer] });
      assert.equal(store.diagnostics.pages, fits ? 1 : 0);
      assert.equal(
        store.diagnostics.reservedBytes,
        row.open.directory.byteLength + (fits ? expandedBytes : 0)
      );
      const before = fixture.requests.length;
      assert.equal((await store.execute(request, signal)).kind, 'page');
      assert.equal(fixture.requests.length, before + (fits ? 1 : 2));
      assert.ok(store.diagnostics.reservedBytes <= budget);
    } finally {
      store.destroy();
      assert.equal(store.diagnostics.reservedBytes, 0);
    }
  }
});
