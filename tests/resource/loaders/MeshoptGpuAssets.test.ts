import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, open } from 'node:fs/promises';
import { NativePageStore } from '../../../src/resource/loaders/nanite/NativePageStore.js';
import { readNativeStreamRequest } from '../../../src/shared/nanite/NativeStream.js';
import {
  readMeshoptGpuRequest,
  readMeshoptGpuEncoding,
  readMeshoptGpuMetadata,
} from '../../../src/shared/data/MeshoptGpuData.js';
import { loadMeshoptGpuGeometry } from '../../../src/resource/loaders/loadMeshoptGpuGeometry.js';
import { readMeshoptGpuGeometryRequest } from '../../../src/shared/data/MeshoptGpuGeometry.js';
import type { MeshoptGpuRequest } from '../../../src/shared/data/MeshoptGpuData.js';
import { MeshoptDecoder } from '../../../src/resource/codecs/meshopt/meshopt_decoder.mjs';

const catalogFile = 'D:/aitmp/mapzeta-nanite/artifacts/migration/naniteGpuAssets03/catalog.json';

/** External transport only; production readers, codecs, metadata cache and ownership run unchanged. */
async function _fixture() {
  const catalog = JSON.parse(await readFile(catalogFile, 'utf8'));
  const routes = new Map<
    string,
    { file: string; storedByteOffset?: number; storedByteLength: number; containerByteLength?: number }
  >(
    catalog.transport.map((row: { path: string; storedByteOffset?: number }) => [
      row.path + '|' + (row.storedByteOffset ?? 0),
      row,
    ])
  );
  const requests: string[] = [];
  const mode = { corrupt: false, wait: false };
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const range = new Headers(init?.headers).get('Range');
    const offset = range === null ? 0 : Number(range.match(/^bytes=(\d+)-/)![1]);
    const path = new URL(String(input)).pathname;
    const route = routes.get(path + '|' + offset)!;
    requests.push(path);
    if (mode.wait) {
      await new Promise<void>((resolve, reject) => {
        init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
      });
    }
    init?.signal?.throwIfAborted();
    const file = await open(route.file, 'r');
    const bytes = new Uint8Array(route.storedByteLength);
    try {
      assert.equal((await file.read(bytes, 0, bytes.length, offset)).bytesRead, bytes.length);
    } finally {
      await file.close();
    }
    if (mode.corrupt && path.endsWith('/payload')) {
      bytes[0] = bytes[0]! ^ 1;
    }
    return new Response(bytes, {
      status: range === null ? 200 : 206,
      headers:
        range === null ? {} : { 'Content-Range': `${range.replace('=', ' ')}/${route.containerByteLength}` },
    });
  };
  return {
    catalog,
    requests,
    mode,
    close() {
      globalThis.fetch = original;
    },
  };
}

test('new GPU profile retains verified metadata after transfer and downloads only encoded geometry on revisit', async (t) => {
  const fixture = await _fixture();
  t.after(fixture.close);
  const row = fixture.catalog.resources.find((row: { id: string }) => row.id === 'mesh90');
  const store = new NativePageStore();
  t.after(() => store.destroy());
  const signal = new AbortController().signal;
  const opened = await store.execute(readNativeStreamRequest(row.open), signal);
  assert.equal(opened.kind, 'opened');
  const request = readNativeStreamRequest({
    action: 'page',
    key: row.open.directory.sha256,
    url: row.open.geometry.details[0].url,
    pageIndex: 1,
  });
  // New profile addresses are independent of CPU ancestor graphs; GPU installation still requires real dependencies.
  const first = await store.execute(request, signal);
  assert.equal(first.kind, 'page');
  if (first.kind !== 'page') {
    throw new Error('wrong result');
  }
  assert.ok(first.data.encoding);
  assert.ok(first.data.source.byteLength > 0);
  const parameters = first.data.parameters.slice();
  structuredClone(first, { transfer: [first.data.source, first.data.parameters.buffer] });
  const before = fixture.requests.length;
  const next = await store.execute(request, signal);
  assert.equal(next.kind, 'page');
  if (next.kind !== 'page') {
    throw new Error('wrong result');
  }
  assert.deepEqual(next.data.parameters, parameters);
  assert.equal(fixture.requests.length, before + 1);
  assert.match(fixture.requests.at(-1)!, /payload$/);
  store.destroy();
  assert.deepEqual(store.diagnostics, { entries: 0, pages: 0, pending: 0, reservedBytes: 0 });
});

test('encoded corruption rejects while a full retained-metadata budget still permits uncached streaming', async (t) => {
  const fixture = await _fixture();
  t.after(fixture.close);
  const row = fixture.catalog.resources.find((row: { id: string }) => row.id === 'mesh90');
  const signal = new AbortController().signal;
  for (const corrupt of [true, false]) {
    fixture.mode.corrupt = corrupt;
    const store = new NativePageStore({
      maximumBytes: corrupt ? 8 * 1024 * 1024 : row.open.directory.byteLength,
    });
    try {
      await store.execute(readNativeStreamRequest(row.open), signal);
      const request = readNativeStreamRequest({
        action: 'page',
        key: row.open.directory.sha256,
        url: row.open.geometry.root.url,
        pageIndex: 0,
      });
      if (corrupt) {
        await assert.rejects(store.execute(request, signal), /integrity/);
      } else {
        assert.equal((await store.execute(request, signal)).kind, 'page');
        const before = fixture.requests.length;
        assert.equal((await store.execute(request, signal)).kind, 'page');
        assert.equal(
          fixture.requests.length,
          before + 2,
          'Uncached metadata is re-fetched instead of exceeding retention.'
        );
      }
      assert.equal(store.diagnostics.pages, 0);
      assert.equal(store.diagnostics.pending, 0);
    } finally {
      store.destroy();
      assert.equal(store.diagnostics.reservedBytes, 0);
    }
  }
});

test('GPU metadata LRU evicts across resource owners without losing directories or requiring CPU ancestor graphs', async (t) => {
  const fixture = await _fixture();
  t.after(fixture.close);
  const rows = ['mesh90', 'mesh103'].map((id) =>
    fixture.catalog.resources.find((row: { id: string }) => row.id === id)
  );
  const budget =
    rows.reduce((sum, row) => sum + row.open.directory.byteLength, 0) +
    Math.max(...rows.map((row) => row.open.geometry.gpuPages[0].metadata.byteLength));
  const store = new NativePageStore({ maximumBytes: budget });
  t.after(() => store.destroy());
  const signal = new AbortController().signal;
  for (const row of rows) {
    await store.execute(readNativeStreamRequest(row.open), signal);
  }
  for (const row of [rows[0], rows[1], rows[0]]) {
    const before = fixture.requests.length;
    assert.equal(
      (
        await store.execute(
          readNativeStreamRequest({
            action: 'page',
            key: row.open.directory.sha256,
            url: row.open.geometry.root.url,
            pageIndex: 0,
          }),
          signal
        )
      ).kind,
      'page'
    );
    assert.equal(fixture.requests.length, before + 2);
    assert.equal(store.diagnostics.entries, 2);
    assert.equal(store.diagnostics.pages, 1);
    assert.ok(store.diagnostics.reservedBytes <= budget);
  }
  store.destroy();
  assert.equal(store.diagnostics.reservedBytes, 0);
});

test('close aborts in-flight new-profile download and allows a clean reopen', async (t) => {
  const fixture = await _fixture();
  t.after(fixture.close);
  const row = fixture.catalog.resources.find((row: { id: string }) => row.id === 'mesh90');
  const store = new NativePageStore();
  t.after(() => store.destroy());
  const signal = new AbortController().signal;
  await store.execute(readNativeStreamRequest(row.open), signal);
  fixture.mode.wait = true;
  const request = readNativeStreamRequest({
    action: 'page',
    key: row.open.directory.sha256,
    url: row.open.geometry.root.url,
    pageIndex: 0,
  });
  const pending = store.execute(request, signal);
  store.close(row.open.directory.sha256);
  await assert.rejects(pending, /abort/i);
  assert.equal(store.diagnostics.reservedBytes, 0);
  fixture.mode.wait = false;
  await store.execute(readNativeStreamRequest(row.open), signal);
  assert.equal((await store.execute(request, signal)).kind, 'page');
});

test('real glass crosses Resource as encoded chunks and rejects incompatible role/layout metadata', async (t) => {
  const fixture = await _fixture();
  t.after(fixture.close);
  const row = fixture.catalog.glass[0];
  const request = readMeshoptGpuGeometryRequest({ original: row.request, ...row.gpu });
  const data = await loadMeshoptGpuGeometry(request, new AbortController().signal);
  assert.equal(data.positionEncoding.stride, 12);
  assert.equal(data.indexEncoding.mode, 'indexSequence');
  assert.equal(data.positionEncoding.byteLength, row.request.positions.byteLength);
  await assert.rejects(
    loadMeshoptGpuGeometry({ ...request, positions: request.indices }, new AbortController().signal),
    /provenance|layout|header/
  );
});

test('GPU request/chunk boundary rejects ranges, reordered chunks and mismatched conversion provenance', async (t) => {
  const fixture = await _fixture();
  t.after(fixture.close);
  const row = fixture.catalog.resources.find((row: { id: string }) => row.id === 'mesh24');
  const request: MeshoptGpuRequest = readMeshoptGpuRequest(row.open.geometry.gpuPages[0]);
  assert.throws(
    () =>
      readMeshoptGpuRequest({
        ...request,
        source: { ...request.source, storedByteOffset: request.source.containerByteLength },
      }),
    /range/i
  );
  const route = fixture.catalog.transport.find(
    (route: { file: string; storedByteOffset: number }) =>
      route.file.endsWith('mesh24.metadata.bin') && route.storedByteOffset === 0
  );
  const encoded = (await readFile(route.file)).subarray(0, route.storedByteLength);
  await MeshoptDecoder.ready;
  const bytes = new Uint8Array(request.metadata.byteLength);
  MeshoptDecoder.decodeVertexBuffer(bytes, bytes.length / 4, 4, encoded);
  const parsed = readMeshoptGpuMetadata(bytes.buffer, request.source.byteLength, row.open.geometry.root);
  assert.throws(
    () =>
      readMeshoptGpuMetadata(bytes.buffer, request.source.byteLength, {
        ...row.open.geometry.root,
        sha256: '0'.repeat(64),
      }),
    /provenance/
  );
  assert.throws(
    () =>
      readMeshoptGpuEncoding(
        { ...parsed.encoding, chunks: [...parsed.encoding.chunks].reverse() },
        request.source.byteLength
      ),
    /layout/
  );
});

test('preparePages WASM-decodes detail pages while single page requests retain GPU encoding', async (t) => {
  const fixture = await _fixture();
  t.after(fixture.close);
  const row = fixture.catalog.resources.find((item: { id: string }) => item.id === 'mesh90');
  const store = new NativePageStore();
  t.after(() => store.destroy());
  const signal = new AbortController().signal;
  await store.execute(readNativeStreamRequest(row.open), signal);
  const detailRequest = {
    action: 'page' as const,
    key: row.open.directory.sha256,
    url: row.open.geometry.details[0].url,
    pageIndex: 1,
  };
  const encoded = await store.execute(readNativeStreamRequest(detailRequest), signal);
  assert.equal(encoded.kind, 'page');
  if (encoded.kind !== 'page' || encoded.data.encoding === undefined) {
    throw new Error('Expected encoded single detail page.');
  }
  const batched = await store.execute(
    readNativeStreamRequest({ action: 'preparePages', pages: [detailRequest] }),
    signal
  );
  assert.equal(batched.kind, 'preparedPages');
  if (batched.kind !== 'preparedPages' || batched.rows[0]?.kind !== 'page') {
    throw new Error('Expected decoded batched detail page.');
  }
  const decodedPage = batched.rows[0];
  assert.equal(decodedPage.data.encoding, undefined);
  await MeshoptDecoder.ready;
  const expectedBytes = new Uint8Array(
    encoded.data.encoding.chunks.reduce((sum, chunk) => sum + chunk.paddedByteLength, 0)
  );
  let offset = 0;
  for (const chunk of encoded.data.encoding.chunks) {
    const source = new Uint8Array(encoded.data.source, chunk.byteOffset, chunk.storedByteLength);
    MeshoptDecoder.decodeVertexBuffer(
      expectedBytes.subarray(offset, offset + chunk.paddedByteLength),
      chunk.paddedByteLength / encoded.data.encoding.stride,
      encoded.data.encoding.stride,
      source
    );
    offset += chunk.paddedByteLength;
  }
  assert.deepEqual(new Uint8Array(decodedPage.data.source), expectedBytes);
});
