import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, open } from 'node:fs/promises';
import { createServer } from 'node:http';
import { readNativeGeometryRequest } from '../../../src/shared/nanite/NativeGeometry.js';
import { loadNativeGeometry } from '../../../src/resource/loaders/nanite/loadNativeGeometry.js';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { ResourceWorkerRuntime } from '../../../src/resource/ResourceWorkerRuntime.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
const directory =
  'D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-streaming-format-chunks/encoded/';
interface Block {
  id: string;
  file: string;
  byteLength: number;
  storedByteLength: number;
  sha256: string;
  crc32: number;
  segments: Segment[];
}
interface Segment {
  pageIndex: number;
  byteLength: number;
  paddedByteLength: number;
  storedByteOffset: number;
  storedByteLength: number;
  sha256: string;
  crc32: number;
  dependencyPageIndices: number[];
}
/**
 * @private Serve only the frozen requested range: never read the complete details.bin into Node memory.
 */
async function _fixture() {
  const manifest = JSON.parse(await readFile(directory + 'manifest.json', 'utf8')) as {
    blocks: Block[];
    containers: { file: string; byteLength: number }[];
  };
  const root = manifest.blocks.find((x) => x.id === 'mesh90.root')!;
  const stream = manifest.blocks.find((x) => x.id === 'mesh90.stream')!;
  const segment = stream.segments[0]!;
  const container = manifest.containers.find((x) => x.file === stream.file)!;
  const rootBytes = await readFile(directory + root.file);
  const handle = await open(directory + stream.file, 'r');
  const detail = Buffer.alloc(segment.storedByteLength);
  try {
    const read = await handle.read(detail, 0, detail.length, segment.storedByteOffset);
    assert.equal(read.bytesRead, detail.length);
  } finally {
    await handle.close();
  }
  const mode = { value: 'range' };
  const counts = { root: 0, range: 0, bytes: 0 };
  const headers: string[] = [];
  let began!: () => void;
  const slowStarted = new Promise<void>((resolve) => {
    began = resolve;
  });
  const server = createServer((request, response) => {
    if (request.url === '/root') {
      counts.root++;
      response.writeHead(200, { 'Content-Length': rootBytes.length });
      response.end(rootBytes);
      return;
    }
    counts.range++;
    headers.push(request.headers.range!);
    counts.bytes += detail.length;
    response.writeHead(mode.value === 'full' ? 200 : 206, {
      'Content-Length': detail.length,
      'Content-Range':
        mode.value === 'badRange'
          ? 'bytes 0-1/2'
          : `bytes ${segment.storedByteOffset}-${segment.storedByteOffset + detail.length - 1}/${container.byteLength}`,
    });
    if (mode.value === 'slow') {
      response.write(detail.subarray(0, 1));
      began();
      return;
    }
    response.end(detail);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}`;
  let request;
  try {
    request = readNativeGeometryRequest({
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
          storedByteOffset: segment.storedByteOffset,
          storedByteLength: segment.storedByteLength,
          sha256: segment.sha256,
          crc32: segment.crc32,
          dependencyPageIndices: segment.dependencyPageIndices,
          containerByteLength: container.byteLength,
        },
      ],
      pageCount: 2,
      cut: 'full',
    });
  } catch (error) {
    // A malformed fixture previously rejected after listen and leaked the server; initialization failure owns that cleanup.
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw error;
  }
  return {
    request,
    mode,
    counts,
    headers,
    slowStarted,
    segment,
    /** Close sockets only belonging to this finite fixture. */ async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
test('actual client/runtime closure performs one bounded HTTP Range and detaches installation storage', async () => {
  const f = await _fixture();
  const channel = new MessageChannel();
  const detached: number[] = [];
  const post = channel.port2.postMessage.bind(channel.port2);
  const faults: unknown[] = [];
  /** Observe native transfer without replacing HTTP, meshopt, graph parsing or protocol. */ channel.port2.postMessage =
    (value: unknown, options: Transferable[] | StructuredSerializeOptions = []) => {
      const transfer = Array.isArray(options) ? options : (options.transfer ?? []);
      post(value, transfer);
      for (const item of transfer) {
        if (item instanceof ArrayBuffer) {
          detached.push(item.byteLength);
        }
      }
    };
  const runtime = new ResourceWorkerRuntime({
    /** No dedicated Worker exists in this native-channel test. */ close() {},
    /** Preserve native faults. */ reportError(error) {
      faults.push(error);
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
    const data = await client.loadNativeGeometry(f.request).promise;
    assert.equal(data.clusterCount, 84);
    assert.equal(data.triangleCount, 3500);
    assert.deepEqual(detached, [0, 0]);
    assert.deepEqual(f.counts, { root: 1, range: 1, bytes: f.segment.storedByteLength });
    assert.deepEqual(f.headers, [
      `bytes=${f.segment.storedByteOffset}-${f.segment.storedByteOffset + f.segment.storedByteLength - 1}`,
    ]);
    assert.equal(client.diagnostics.pending, 0);
    assert.deepEqual(faults, []);
  } finally {
    client.destroy();
    runtime.destroy();
    await f.close();
  }
});
test('Range fallback and wrong Content-Range remain observable failures', async () => {
  const f = await _fixture();
  try {
    f.mode.value = 'full';
    await assert.rejects(loadNativeGeometry(f.request, new AbortController().signal), /HTTP 200/);
    f.mode.value = 'badRange';
    await assert.rejects(
      loadNativeGeometry(f.request, new AbortController().signal),
      /Content-Range mismatch/
    );
  } finally {
    await f.close();
  }
});
test('cancel an actual unfinished Range body, then revisit from a new finite request', async () => {
  const f = await _fixture();
  try {
    f.mode.value = 'slow';
    const controller = new AbortController();
    const loading = loadNativeGeometry(f.request, controller.signal);
    await f.slowStarted;
    controller.abort();
    await assert.rejects(loading, { name: 'AbortError' });
    f.mode.value = 'range';
    const data = await loadNativeGeometry(f.request, new AbortController().signal);
    assert.equal(data.triangleCount, 3500);
    assert.equal(data.referenceCount, 5619);
  } finally {
    await f.close();
  }
});
