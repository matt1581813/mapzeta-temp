import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { readNativeRootPage } from '../../../src/resource/loaders/nanite/readNativeRootPage.js';
import { readNativeRootRequest, readNativeRootData } from '../../../src/shared/nanite/NativeRoot.js';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { ResourceWorkerRuntime } from '../../../src/resource/ResourceWorkerRuntime.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
const input = 'D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-streaming-format-full03/raw/';
/**
 * @private Own a fresh copy of frozen native bytes for each malformed-input case.
 */
function _root(): ArrayBuffer {
  return new Uint8Array(readFileSync(input + 'mesh93.root.bin')).buffer;
}

test('real UE root produces GPU metadata, not CPU geometry', () => {
  const source = _root();
  const data = readNativeRootPage(source);
  assert.equal(data.source, source);
  assert.equal(data.vertexCount, 44);
  assert.equal(data.triangleCount, 32);
  assert.deepEqual(
    Array.from(data.parameters.slice(0, 14)),
    [44, 32, 276, 276, 0, 46182444, 356, 576, 708, 2, 488, 708, 708, 1]
  );
  assert.deepEqual(
    Array.from(new Int32Array(data.parameters.buffer).slice(14, 22)),
    [-25600, -800, -4120, 16, 11, 14, 4, 8]
  );
  assert.equal(readNativeRootData(data).source, source);
});
test('reject truncated native ranges before GPU access', () => {
  assert.throws(() => readNativeRootPage(_root().slice(0, 707)), /truncated/);
  const source = _root();
  new DataView(source).setUint32(56 + 20 + 16, 0xfffffffc, true);
  assert.throws(() => readNativeRootPage(source), /truncated/);
});
test('real multi-cluster root stays unsupported rather than silently drawing cluster zero', () => {
  const source = new Uint8Array(readFileSync(input + 'mesh96.root.bin')).buffer;
  assert.throws(() => readNativeRootPage(source), /Only one independent root cluster/);
});
test('reject actual unsupported references and attributes', () => {
  const reference = _root();
  new DataView(reference).setUint32(324, 1, true);
  assert.throws(() => readNativeRootPage(reference), /vertex references/);
  const tangent = _root();
  const v = new DataView(tangent);
  v.setUint32(132 + 21 * 4, v.getUint32(132 + 21 * 4, true) | 0x400000, true);
  assert.throws(() => readNativeRootPage(tangent), /Unsupported/);
});
test('external descriptors enforce finite byte budgets and fixed hash identity', () => {
  const request = {
    url: 'http://127.0.0.1/root',
    byteLength: 708,
    storedByteLength: 446,
    sha256: 'a'.repeat(64),
    crc32: 3582468930,
  };
  assert.equal(readNativeRootRequest(request).byteLength, 708);
  for (const patch of [
    { byteLength: 1048580 },
    { storedByteLength: -1 },
    { sha256: 'a' },
    { url: 'file:///C:/private' },
    { unexpected: 1 },
  ]) {
    assert.throws(() => readNativeRootRequest({ ...request, ...patch }));
  }
});
test('direct-port result rejects inconsistent typed ownership', () => {
  const data = readNativeRootPage(_root());
  assert.throws(() => readNativeRootData({ ...data, vertexCount: 45 }), /Invalid/);
  assert.throws(() => readNativeRootData({ ...data, source: new Uint8Array(data.source) }), /Invalid/);
});
test('real client/runtime fetch and meshopt transfer detach both native sender allocations', async () => {
  const encoded = readFileSync(
    'D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-streaming-format-chunks/encoded/mesh93.root.meshopt'
  );
  let gets = 0;
  const server = createServer((_request, response) => {
    gets++;
    response.writeHead(200, { 'Content-Length': encoded.byteLength });
    response.end(encoded);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const channel = new MessageChannel();
  const detached: number[] = [];
  const hostErrors: unknown[] = [];
  const post = channel.port2.postMessage.bind(channel.port2);
  /** Observe actual native transfer; preserve production CPU decoding and protocol behavior. */
  channel.port2.postMessage = (value: unknown, options: Transferable[] | StructuredSerializeOptions = []) => {
    const transfers = Array.isArray(options) ? options : (options.transfer ?? []);
    post(value, transfers);
    for (const buffer of transfers) {
      if (buffer instanceof ArrayBuffer) {
        detached.push(buffer.byteLength);
      }
    }
  };
  const runtime = new ResourceWorkerRuntime({
    /** Native-channel fixture has no Worker thread to close. */ close() {},
    /** Actual runtime faults fail this test. */ reportError(error) {
      hostErrors.push(error);
    },
  });
  const connecting = ResourceClient.connect(channel.port1);
  runtime.initialize({
    type: 'initialize',
    version: RESOURCE_PROTOCOL_VERSION,
    maximumInFlight: 1,
    port: channel.port2,
  });
  const client = await connecting;
  try {
    const data = await client.loadNativeRoot({
      url: `http://127.0.0.1:${address.port}/root`,
      byteLength: 708,
      storedByteLength: 446,
      sha256: '4573dba34d3ad1e747dad1defce06c678c1f0e8eb061e6566d04f3bf6786edaa',
      crc32: 3582468930,
    }).promise;
    assert.equal(data.source.byteLength, 708);
    assert.equal(data.parameters.byteLength, 128);
    assert.equal(data.vertexCount, 44);
    assert.deepEqual(detached, [0, 0]);
    assert.equal(gets, 1);
    assert.equal(client.diagnostics.pending, 0);
    assert.deepEqual(hostErrors, []);
  } finally {
    client.destroy();
    runtime.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
