import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readNativeGeometryPages } from '../../../src/resource/loaders/nanite/readNativeGeometryPages.js';
import {
  readNativeGeometryRequest,
  readNativeGeometryData,
} from '../../../src/shared/nanite/NativeGeometry.js';
const directory =
  'D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-streaming-format-full03/raw/';
/**
 * @private Own the actual frozen unmodified native bulk.
 */
function _bytes(file: string): ArrayBuffer {
  return new Uint8Array(readFileSync(directory + file)).buffer;
}
test('three-cluster native root installs parent data but selects only its two root leaves', () => {
  const data = readNativeGeometryPages(
    [{ pageIndex: 0, bytes: _bytes('mesh96.root.bin'), dependencies: [] }],
    'root'
  );
  assert.equal(data.clusterCount, 3);
  assert.equal(data.vertexCount, 287);
  assert.equal(data.referenceCount, 148);
  assert.equal(data.triangleCount, 132);
  assert.equal(data.parameters[24], 0xffffffff);
  assert.equal(data.parameters[64 + 24], 0);
  assert.equal(data.parameters[128 + 24], 198);
  assert.equal(data.parameters.length, 3 * 64 + 287);
  assert.equal(readNativeGeometryData(data).source, data.source);
  // The same-page source can be a fine cluster too. Every resolved target must be NON-reference, whatever its cluster.
  const table = data.parameters.subarray(3 * 64);
  const view = new DataView(data.source);
  for (const target of table) {
    const cluster = target < 131 ? 0 : target < 208 ? 1 : 2;
    const local = target - data.parameters[cluster * 64 + 23]!;
    assert.equal(
      (view.getUint32(data.parameters[cluster * 64 + 22]! + (local >>> 5) * 4, true) >>> (local & 31)) & 1,
      0
    );
  }
});
test('unaligned detail fixups and real cross-page references produce one full native cut', () => {
  const pages = [
    { pageIndex: 0, bytes: _bytes('mesh90.root.bin'), dependencies: [] },
    { pageIndex: 1, bytes: _bytes('mesh90.stream.bin'), dependencies: [0] },
  ];
  const data = readNativeGeometryPages(pages, 'full');
  assert.equal(data.clusterCount, 84);
  assert.equal(data.referenceCount, 5619);
  assert.equal(data.triangleCount, 3500);
  assert.equal(data.pageCount, 2);
  assert.equal(data.source.byteLength, 116332);
  const firstDetail = 23 * 64;
  assert.equal(data.parameters[firstDetail + 30], 1);
  assert.equal(data.parameters[firstDetail + 22]! % 4, 1);
  assert.equal(readNativeGeometryData(data).vertexCount, data.vertexCount);
});
test('missing native parent page never becomes a partial successful geometry', () => {
  assert.throws(
    () =>
      readNativeGeometryPages(
        [{ pageIndex: 1, bytes: _bytes('mesh90.stream.bin'), dependencies: [0] }],
        'full'
      ),
    /Missing native reference page/
  );
});
test('resident details cannot leak into the coarse root cut through their bit1 flags', () => {
  const root = { pageIndex: 0, bytes: _bytes('mesh90.root.bin'), dependencies: [] };
  const coarse = readNativeGeometryPages([root], 'root');
  const loaded = readNativeGeometryPages(
    [root, { pageIndex: 1, bytes: _bytes('mesh90.stream.bin'), dependencies: [0] }],
    'root'
  );
  assert.equal(loaded.triangleCount, coarse.triangleCount);
  for (let c = 23; c < loaded.clusterCount; c++) {
    assert.equal(loaded.parameters[c * 64 + 24], 0xffffffff);
  }
});
test('root-only cut excludes the root-page part of an incomplete cross-page group', () => {
  const data = readNativeGeometryPages(
    [{ pageIndex: 0, bytes: _bytes('mesh90.root.bin'), dependencies: [] }],
    'root'
  );
  const selected: number[] = [];
  for (let c = 0; c < data.clusterCount; c++) {
    if (data.parameters[c * 64 + 24] !== 0xffffffff) {
      selected.push(c);
    }
  }
  // Native root fixup group0 names hierarchy(0,0), canonical firstCluster6 and part size8.
  // Group at hierarchy(1,2) starts at14 but requires pages0+1: its9 root clusters are not a complete cover.
  assert.deepEqual(selected, [6, 7, 8, 9, 10, 11, 12, 13]);
  assert.equal(data.triangleCount, 504);
  for (let c = 14; c < 23; c++) {
    assert.equal(data.parameters[c * 64 + 24], 0xffffffff);
  }
});
test('corrupt native map indices are rejected before any GPU resource allocation', () => {
  const source = _bytes('mesh96.root.bin');
  const v = new DataView(source);
  v.setUint32(88 + 784, 0x100, true);
  assert.throws(
    () => readNativeGeometryPages([{ pageIndex: 0, bytes: source, dependencies: [] }], 'root'),
    /Missing native reference page/
  );
});
test('closure admission bounds Range data and requires complete full cuts', () => {
  const root = {
    url: 'http://127.0.0.1/root',
    byteLength: 708,
    storedByteLength: 446,
    sha256: 'a'.repeat(64),
    crc32: 1,
  };
  assert.equal(readNativeGeometryRequest({ root, details: [], pageCount: 1, cut: 'full' }).pageCount, 1);
  assert.throws(
    () => readNativeGeometryRequest({ root, details: [], pageCount: 2, cut: 'full' }),
    /requires all/
  );
  const detail = {
    ...root,
    url: 'http://127.0.0.1/details',
    byteLength: 707,
    paddedByteLength: 708,
    pageIndex: 1,
    storedByteOffset: 100,
    containerByteLength: 1000,
    dependencyPageIndices: [0],
  };
  assert.equal(
    readNativeGeometryRequest({ root, details: [detail], pageCount: 2, cut: 'full' }).details[0]!.byteLength,
    707
  );
  for (const patch of [
    { dependencyPageIndices: [2] },
    { url: 'http://another.invalid/details' },
    { storedByteOffset: 999 },
    { paddedByteLength: 704 },
  ]) {
    assert.throws(() =>
      readNativeGeometryRequest({ root, details: [{ ...detail, ...patch }], pageCount: 2, cut: 'full' })
    );
  }
});
