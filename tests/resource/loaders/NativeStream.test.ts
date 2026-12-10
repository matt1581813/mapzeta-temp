import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, open } from 'node:fs/promises';
import { createServer } from 'node:http';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { ResourceWorkerRuntime } from '../../../src/resource/ResourceWorkerRuntime.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
import { readNativeStreamRequest } from '../../../src/shared/nanite/NativeStream.js';
import { NativePageStore } from '../../../src/resource/loaders/nanite/NativePageStore.js';
import type { NativeStreamRequest } from '../../../src/shared/nanite/NativeStream.js';
const encoded =
  'D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-streaming-format-chunks/encoded/';
const sidecars =
  'D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-13-native-incremental/sidecars/';
/**
 * @private Serve only the finite real codec/root/detail data; a whole details.bin read is forbidden.
 */
async function _fixture() {
  const manifest = JSON.parse(await readFile(encoded + 'manifest.json', 'utf8'));
  const directory = JSON.parse(await readFile(sidecars + 'manifest.json', 'utf8')).resources[0];
  const root = manifest.blocks.find((x: { id: string }) => x.id === 'mesh90.root');
  const stream = manifest.blocks.find((x: { id: string }) => x.id === 'mesh90.stream');
  const segment = stream.segments[0];
  const container = manifest.containers.find((x: { file: string }) => x.file === stream.file);
  const rootBytes = await readFile(encoded + root.file);
  const lod = await readFile(sidecars + directory.file);
  const handle = await open(encoded + stream.file, 'r');
  const detail = Buffer.alloc(segment.storedByteLength);
  try {
    await handle.read(detail, 0, detail.length, segment.storedByteOffset);
  } finally {
    await handle.close();
  }
  const counts = { directory: 0, root: 0, range: 0 };
  const mode = { value: 'normal' };
  let started!: () => void;
  const slow = new Promise<void>((resolve) => {
    started = resolve;
  });
  const server = createServer((request, response) => {
    if (request.url === '/directory') {
      counts.directory++;
      response.writeHead(200, { 'Content-Length': lod.length });
      if (mode.value === 'slowDirectory') {
        response.write(lod.subarray(0, 1));
        started();
        return;
      }
      response.end(lod);
      return;
    }
    if (request.url === '/root') {
      counts.root++;
      response.writeHead(200, { 'Content-Length': rootBytes.length });
      response.end(rootBytes);
      return;
    }
    counts.range++;
    assert.equal(
      request.headers.range,
      `bytes=${segment.storedByteOffset}-${segment.storedByteOffset + detail.length - 1}`
    );
    response.writeHead(mode.value === 'fallback' ? 200 : 206, {
      'Content-Length': detail.length,
      'Content-Range': `bytes ${segment.storedByteOffset}-${segment.storedByteOffset + detail.length - 1}/${container.byteLength}`,
    });
    if (mode.value === 'slow') {
      response.write(detail.subarray(0, 1));
      started();
      return;
    }
    response.end(detail);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}`;
  const descriptor = {
    url: origin + '/directory',
    byteLength: directory.byteLength,
    storedByteLength: directory.storedByteLength,
    sha256: directory.sha256,
    crc32: directory.crc32,
  };
  const request = readNativeStreamRequest({
    action: 'open',
    directory: descriptor,
    geometry: {
      root: {
        url: origin + '/root',
        byteLength: root.byteLength,
        storedByteLength: root.storedByteLength,
        sha256: root.sha256,
        crc32: root.crc32,
      },
      details: [
        {
          url: origin + '/detail',
          pageIndex: segment.pageIndex,
          byteLength: segment.byteLength,
          paddedByteLength: segment.paddedByteLength,
          storedByteLength: segment.storedByteLength,
          storedByteOffset: segment.storedByteOffset,
          sha256: segment.sha256,
          crc32: segment.crc32,
          dependencyPageIndices: segment.dependencyPageIndices,
          containerByteLength: container.byteLength,
        },
      ],
      pageCount: 2,
      cut: 'root',
    },
  }) as Extract<NativeStreamRequest, { action: 'open' }>;
  return {
    request,
    key: directory.sha256 as string,
    counts,
    mode,
    slow,
    root: { action: 'page', key: directory.sha256, pageIndex: 0, url: origin + '/root' } as const,
    detail: { action: 'page', key: directory.sha256, pageIndex: 1, url: origin + '/detail' } as const,
    /** Close actual fixture sockets, including an intentionally unfinished response. */ async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
test('real direct-port stream opens metadata before geometry, fetches each page once, and detaches page storage', async () => {
  const f = await _fixture();
  const channel = new MessageChannel();
  const detached: number[] = [];
  const faults: unknown[] = [];
  const post = channel.port2.postMessage.bind(channel.port2);
  /** Observe actual transfer without replacing Resource work. */ channel.port2.postMessage = (
    value: unknown,
    options: Transferable[] | StructuredSerializeOptions = []
  ) => {
    const transfers = Array.isArray(options) ? options : (options.transfer ?? []);
    post(value, transfers);
    for (const buffer of transfers) {
      if (buffer instanceof ArrayBuffer) {
        detached.push(buffer.byteLength);
      }
    }
  };
  const runtime = new ResourceWorkerRuntime({
    /** No dedicated Worker in this native-channel unit gate. */ close() {},
    /** Keep native errors visible. */ reportError(e) {
      faults.push(e);
    },
  });
  const connecting = ResourceClient.connect(channel.port1);
  runtime.initialize({
    type: 'initialize',
    version: RESOURCE_PROTOCOL_VERSION,
    port: channel.port2,
    maximumInFlight: 1,
  });
  const client = await connecting;
  try {
    const opened = await client.requestNativeStream(f.request).promise;
    assert.equal(opened.kind, 'opened');
    assert.deepEqual(f.counts, { directory: 1, root: 0, range: 0 });
    await assert.rejects(client.requestNativeStream(f.detail).promise, /Missing native reference/);
    await client.requestNativeStream(f.root).promise;
    const result = await client.requestNativeStream(f.detail).promise;
    assert.equal(result.kind, 'page');
    if (result.kind === 'page') {
      assert.equal(result.data.clusterCount, 61);
    }
    assert.deepEqual(f.counts, { directory: 1, root: 1, range: 1 });
    assert.deepEqual(detached, [0, 0, 0, 0]);
    assert.equal(runtime.nativePageDiagnostics.pages, 2);
    await client.requestNativeStream({ action: 'close', key: f.key }).promise;
    assert.deepEqual(runtime.nativePageDiagnostics, { entries: 0, pages: 0, pending: 0, reservedBytes: 0 });
    assert.deepEqual(faults, []);
  } finally {
    client.destroy();
    runtime.destroy();
    await f.close();
  }
});
test('cancel an unfinished detail Range and revisit without downloading or reparsing root', async () => {
  const f = await _fixture();
  const store = new NativePageStore();
  try {
    await store.execute(f.request, new AbortController().signal);
    await store.execute(f.root, new AbortController().signal);
    f.mode.value = 'slow';
    const controller = new AbortController();
    const loading = store.execute(f.detail, controller.signal);
    await f.slow;
    controller.abort();
    await assert.rejects(loading, { name: 'AbortError' });
    assert.equal(store.diagnostics.pages, 1);
    f.mode.value = 'normal';
    const result = await store.execute(f.detail, new AbortController().signal);
    assert.equal(result.kind, 'page');
    assert.deepEqual(f.counts, { directory: 1, root: 1, range: 2 });
  } finally {
    store.destroy();
    assert.equal(store.diagnostics.reservedBytes, 0);
    await f.close();
  }
});
test('close aborts pending geometry and a fresh open can revisit the same content key', async () => {
  const f = await _fixture();
  const store = new NativePageStore();
  try {
    await store.execute(f.request, new AbortController().signal);
    await store.execute(f.root, new AbortController().signal);
    f.mode.value = 'slow';
    const loading = store.execute(f.detail, new AbortController().signal);
    await f.slow;
    store.close(f.key);
    await assert.rejects(loading, { name: 'AbortError' });
    assert.equal(store.diagnostics.entries, 0);
    f.mode.value = 'normal';
    await store.execute(f.request, new AbortController().signal);
    await store.execute(f.root, new AbortController().signal);
    assert.equal(store.diagnostics.pages, 1);
  } finally {
    store.destroy();
    await f.close();
  }
});
test('full-file fallback remains a failure and explicit close releases metadata', async () => {
  const f = await _fixture();
  const store = new NativePageStore();
  try {
    await store.execute(f.request, new AbortController().signal);
    await store.execute(f.root, new AbortController().signal);
    f.mode.value = 'fallback';
    await assert.rejects(store.execute(f.detail, new AbortController().signal), /HTTP 200/);
    assert.equal(store.diagnostics.pages, 1);
  } finally {
    store.destroy();
    await f.close();
  }
});
test('four pending directory opens consume capacity before HTTP completion and destroy releases every reservation', async () => {
  const f = await _fixture();
  const store = new NativePageStore();
  f.mode.value = 'slowDirectory';
  const pending = ['a', 'b', 'c', 'd'].map((hash) =>
    store.execute(
      { ...f.request, directory: { ...f.request.directory, sha256: hash.repeat(64) } },
      new AbortController().signal
    )
  );
  const settled = Promise.allSettled(pending);
  try {
    await f.slow;
    assert.equal(store.diagnostics.entries, 4);
    await assert.rejects(
      store.execute(
        { ...f.request, directory: { ...f.request.directory, sha256: 'e'.repeat(64) } },
        new AbortController().signal
      ),
      /capacity is full/
    );
    store.destroy();
    for (const result of await settled) {
      assert.equal(result.status, 'rejected');
      if (result.status === 'rejected') {
        assert.equal(result.reason.name, 'AbortError');
      }
    }
    assert.deepEqual(store.diagnostics, { entries: 0, pages: 0, pending: 0, reservedBytes: 0 });
  } finally {
    store.destroy();
    await settled;
    await f.close();
  }
});
test('immediate revisit after cancellation cannot be rejected or cleared by the older page preparation', async () => {
  const f = await _fixture();
  const store = new NativePageStore();
  try {
    await store.execute(f.request, new AbortController().signal);
    await store.execute(f.root, new AbortController().signal);
    f.mode.value = 'slow';
    const controller = new AbortController();
    const old = store.execute(f.detail, controller.signal);
    const failure = assert.rejects(old, { name: 'AbortError' });
    await f.slow;
    controller.abort();
    f.mode.value = 'normal';
    const revisiting = store.execute(f.detail, new AbortController().signal);
    await failure;
    assert.equal((await revisiting).kind, 'page');
    assert.equal(store.diagnostics.pending, 0);
    assert.equal(store.diagnostics.pages, 2);
    assert.deepEqual(f.counts, { directory: 1, root: 1, range: 2 });
  } finally {
    store.destroy();
    await f.close();
  }
});
