import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { ResourceWorkerRuntime } from '../../../src/resource/ResourceWorkerRuntime.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
import { readMeshoptGeometryRequest } from '../../../src/shared/data/MeshoptGeometry.js';

const inputRoot = 'D:/aitmp/mapzeta-nanite/artifacts/migration/naniteWebFull03Data/';
const rawRoot =
  'D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-streaming-format-full03/raw/';

test('all24 real glass meshes use actual Resource codecs and detach original position/index transfers', async (t) => {
  const catalog = JSON.parse(await readFile(inputRoot + 'catalog.json', 'utf8'));
  const routes = new Map<string, string>(
    catalog.transport
      .filter((row: { path: string }) => row.path.endsWith('/positions') || row.path.endsWith('/indices'))
      .map((row: { path: string; file: string }) => [row.path, row.file])
  );
  const failures: unknown[] = [];
  const server = createServer((request, response) => {
    void readFile(routes.get(request.url!)!).then(
      (bytes) => {
        response.writeHead(200, { 'Content-Length': bytes.length });
        response.end(bytes);
      },
      (error) => {
        failures.push(error);
        response.destroy(error);
      }
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  const channel = new MessageChannel();
  const detached: number[] = [];
  const post = channel.port2.postMessage.bind(channel.port2);
  channel.port2.postMessage = (
    value: unknown,
    transfer: Transferable[] | StructuredSerializeOptions = []
  ) => {
    const buffers = Array.isArray(transfer) ? transfer : (transfer.transfer ?? []);
    post(value, buffers);
    for (const buffer of buffers) {
      if (buffer instanceof ArrayBuffer) {
        detached.push(buffer.byteLength);
      }
    }
  };
  const runtime = new ResourceWorkerRuntime({
    close() {},
    reportError(error) {
      failures.push(error);
    },
  });
  const connecting = ResourceClient.connect(channel.port1);
  runtime.initialize({
    type: 'initialize',
    version: RESOURCE_PROTOCOL_VERSION,
    maximumInFlight: 2,
    port: channel.port2,
  });
  const client = await connecting;
  t.after(async () => {
    client.destroy();
    runtime.destroy();
    channel.port1.close();
    channel.port2.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  let triangles = 0;
  for (const row of catalog.glass) {
    const request = readMeshoptGeometryRequest({
      positions: { ...row.request.positions, url: origin + new URL(row.request.positions.url).pathname },
      indices: { ...row.request.indices, url: origin + new URL(row.request.indices.url).pathname },
    });
    const geometry = await client.loadMeshoptGeometry(request).promise;
    assert.deepEqual(
      Buffer.from(geometry.positions.buffer),
      await readFile(rawRoot + row.id + '.positions.bin')
    );
    assert.deepEqual(Buffer.from(geometry.indices.buffer), await readFile(rawRoot + row.id + '.indices.bin'));
    triangles += geometry.indices.length / 3;
    if (row === catalog.glass[0]) {
      await assert.rejects(
        client.loadMeshoptGeometry({
          ...request,
          positions: { ...request.positions, sha256: '0'.repeat(64) },
        }).promise,
        /integrity/
      );
    }
  }
  assert.equal(triangles, 61152);
  assert.equal(detached.length, 48);
  assert.ok(detached.every((bytes) => bytes === 0));
  assert.deepEqual(failures, []);
  assert.equal(client.diagnostics.pending, 0);
});

test('ordinary codec layout is admitted before scheduling and preserves same-origin triangle bounds', async () => {
  const catalog = JSON.parse(await readFile(inputRoot + 'catalog.json', 'utf8'));
  const request = catalog.glass[0].request;
  assert.throws(() =>
    readMeshoptGeometryRequest({ ...request, positions: { ...request.positions, byteLength: 4 } })
  );
  assert.throws(() =>
    readMeshoptGeometryRequest({ ...request, indices: { ...request.indices, byteLength: 16 } })
  );
  assert.throws(() =>
    readMeshoptGeometryRequest({
      ...request,
      indices: { ...request.indices, url: 'http://other.invalid/file' },
    })
  );
});
