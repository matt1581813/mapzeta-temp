import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, open } from 'node:fs/promises';
import { MeshoptDecoder } from '../../../src/resource/codecs/meshopt/meshopt_decoder.mjs';
import {
  packMeshoptGpuMetadata,
  expandMeshoptGpuMetadata,
} from '../../../src/shared/data/CompactMeshoptGpuMetadata.js';
import { readMeshoptGpuMetadata } from '../../../src/shared/data/MeshoptGpuData.js';

/** Read one frozen original metadata range, never the geometry payload container. */
async function _source(id = 'mesh24', page = 0) {
  const catalog = JSON.parse(
    await readFile('D:/aitmp/mapzeta-nanite/artifacts/migration/naniteGpuAssets03/catalog.json', 'utf8')
  );
  const row = catalog.resources.find((row: { id: string }) => row.id === id);
  const descriptor = row.open.geometry.gpuPages[page].metadata;
  const route = catalog.transport.find(
    (route: { path: string }) => route.path === new URL(descriptor.url).pathname
  );
  const file = await open(route.file, 'r');
  const encoded = new Uint8Array(descriptor.storedByteLength);
  try {
    assert.equal(
      (await file.read(encoded, 0, encoded.length, descriptor.storedByteOffset)).bytesRead,
      encoded.length
    );
  } finally {
    await file.close();
  }
  await MeshoptDecoder.ready;
  const bytes = new Uint8Array(descriptor.byteLength);
  MeshoptDecoder.decodeVertexBuffer(bytes, bytes.length / 4, 4, encoded);
  return {
    bytes: bytes.buffer,
    row,
    page,
    sourceBytes: row.open.geometry.gpuPages[page].source.byteLength,
    original: page === 0 ? row.open.geometry.root : row.open.geometry.details[page - 1],
  };
}

test('compact real root/detail data restores exact v1 installation ABI, chunk hashes and provenance', async () => {
  for (const [id, page] of [
    ['mesh24', 0],
    ['mesh24', 1],
    ['mesh51', 2],
    ['mesh90', 0],
  ] as const) {
    const input = await _source(id, page);
    const packed = packMeshoptGpuMetadata(input.bytes);
    assert.equal(new Uint32Array(packed)[1], 2);
    assert.ok(packed.byteLength < input.bytes.byteLength);
    assert.deepEqual(new Uint8Array(expandMeshoptGpuMetadata(packed)), new Uint8Array(input.bytes));
    assert.deepEqual(
      readMeshoptGpuMetadata(packed, input.sourceBytes, input.original),
      readMeshoptGpuMetadata(input.bytes, input.sourceBytes, input.original)
    );
  }
});

test('changed-column delta coding preserves unsigned wraparound and nonzero reserved words', async () => {
  const input = await _source();
  const bytes = input.bytes.slice(0);
  const words = new Uint32Array(bytes);
  words[32 + 32] = 0xffffffff;
  words[32 + 64 + 32] = 0x80000000;
  words[32 + 128 + 32] = 1;
  assert.deepEqual(
    new Uint8Array(expandMeshoptGpuMetadata(packMeshoptGpuMetadata(bytes))),
    new Uint8Array(bytes)
  );
});

test('unknown compact blocks reject oversized allocation, truncated masks, malformed varints and wrong reference count', async () => {
  const input = await _source();
  const packed = packMeshoptGpuMetadata(input.bytes);
  const allocation = packed.slice(0);
  new Uint32Array(allocation)[10] = 0xffffffff;
  assert.throws(() => expandMeshoptGpuMetadata(allocation), /header|layout/);
  const extent = packed.slice(0);
  new Uint32Array(extent)[15] = 4;
  assert.throws(() => expandMeshoptGpuMetadata(extent), /extent/);
  const varint = packed.slice(0);
  new Uint8Array(varint).set([255, 255, 255, 255, 16], 136);
  assert.throws(() => expandMeshoptGpuMetadata(varint), /varint/);
  const references = packed.slice(0);
  const words = new Uint32Array(references);
  words[9] = words[9]! + 1;
  assert.throws(() => expandMeshoptGpuMetadata(references), /reference count/);
  const brokenOriginal = input.bytes.slice(0);
  new Uint32Array(brokenOriginal)[15] = 1;
  assert.throws(() => packMeshoptGpuMetadata(brokenOriginal), /v1/);
});

test('compact decoder rejects unconsumed payload bytes while keeping original chunk descriptors in range', async () => {
  const input = await _source();
  const packed = packMeshoptGpuMetadata(input.bytes);
  const header = new Uint32Array(packed);
  const oldAligned = Math.ceil(header[15]! / 4) * 4;
  const expandedPayload = new Uint8Array(packed.byteLength + 4);
  expandedPayload.set(new Uint8Array(packed, 0, 128 + oldAligned));
  expandedPayload.set(new Uint8Array(packed, 128 + oldAligned), 128 + oldAligned + 4);
  new Uint32Array(expandedPayload.buffer)[15] = header[15]! + 4;
  assert.throws(() => expandMeshoptGpuMetadata(expandedPayload.buffer), /trailing bytes/);
});
