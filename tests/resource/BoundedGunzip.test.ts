import assert from 'node:assert/strict';
import test from 'node:test';
import { constants, crc32, gzipSync } from 'node:zlib';
import { decodeBoundedGzip } from '../../src/resource/codecs/meshopt/boundedGunzip.js';
import { decodeMeshoptGpuMetadataBlock } from '../../src/resource/codecs/meshopt/loadMeshoptBlock.js';

const sample = Buffer.from('abcabcabcc'.repeat(263));

function flipByte(bytes: Uint8Array, index: number): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  copy[index] = copy[index]! ^ 0xff;
  return copy;
}

function toOwnedUint8Array(buffer: Buffer): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(buffer.byteLength);
  out.set(buffer);
  return out;
}

function createOptionalHeaderGzip(payload: Buffer): {
  readonly encoded: Uint8Array<ArrayBuffer>;
  readonly hcrcOffset: number;
} {
  const normal = gzipSync(payload);
  const header = Buffer.from(normal.subarray(0, 10));
  header[3] = 30; // FHCRC | FEXTRA | FNAME | FCOMMENT
  const fields = Buffer.concat([header, Buffer.from([3, 0, 1, 2, 3]), Buffer.from('meta.bin\0comment\0')]);
  const hcrc = Buffer.alloc(2);
  hcrc.writeUInt16LE(crc32(fields) & 0xffff);
  return {
    encoded: toOwnedUint8Array(Buffer.concat([fields, hcrc, normal.subarray(10)])),
    hcrcOffset: fields.length,
  };
}

test('decodeBoundedGzip decodes all RFC 1952/1951 legal block types and optional header fields', () => {
  const variants: readonly [string, Buffer, Parameters<typeof gzipSync>[1]][] = [
    ['stored', sample, { level: 0 }],
    ['fixed', sample, { strategy: constants.Z_FIXED }],
    ['dynamic', sample, { level: 9 }],
    ['empty', Buffer.alloc(0), {}],
  ];

  for (const [name, payload, options] of variants) {
    const encoded = toOwnedUint8Array(gzipSync(payload, options));
    const decoded = new Uint8Array(decodeBoundedGzip(encoded, payload.byteLength));
    assert.deepEqual(Buffer.from(decoded), payload, `mismatch for ${name}`);
  }

  const optionalHeader = createOptionalHeaderGzip(sample);
  const decoded = new Uint8Array(decodeBoundedGzip(optionalHeader.encoded, sample.byteLength));
  assert.deepEqual(Buffer.from(decoded), sample);
});

test('decodeBoundedGzip and decodeMeshoptGpuMetadataBlock reject all malformed cases and preserve abort reason', async () => {
  const normal = toOwnedUint8Array(gzipSync(sample));
  const optionalHeader = createOptionalHeaderGzip(sample);
  const concatenated = toOwnedUint8Array(Buffer.concat([normal, normal]));
  const trailing = toOwnedUint8Array(Buffer.concat([normal, Buffer.from([5])]));
  const bomb = toOwnedUint8Array(gzipSync(Buffer.alloc(4 * 1024 * 1024)));

  const cases: readonly [string, Uint8Array<ArrayBuffer>, number, 'TypeError' | 'RangeError'][] = [
    ['crc', flipByte(normal, normal.byteLength - 8), sample.byteLength, 'TypeError'],
    ['isize', flipByte(normal, normal.byteLength - 4), sample.byteLength, 'TypeError'],
    [
      'header-crc',
      flipByte(optionalHeader.encoded, optionalHeader.hcrcOffset),
      sample.byteLength,
      'TypeError',
    ],
    ['flags', flipByte(normal, 3), sample.byteLength, 'TypeError'],
    ['truncated', normal.slice(0, 12), sample.byteLength, 'TypeError'],
    ['trailing', trailing, sample.byteLength, 'TypeError'],
    ['concatenated', concatenated, 2 * sample.byteLength, 'TypeError'],
    ['underflow', normal, sample.byteLength + 1, 'RangeError'],
    ['overflow', normal, sample.byteLength - 1, 'RangeError'],
    ['expansion-bound', bomb, 64, 'RangeError'],
  ];

  const signal = new AbortController().signal;
  for (const [name, encoded, expectedLength, expectedError] of cases) {
    assert.throws(
      () => decodeBoundedGzip(encoded, expectedLength, signal),
      { name: expectedError },
      `decodeBoundedGzip failed case ${name}`
    );
    await assert.rejects(
      decodeMeshoptGpuMetadataBlock(
        encoded,
        {
          url: 'https://example.invalid/meta',
          byteLength: expectedLength,
          storedByteLength: encoded.byteLength,
          sha256: '0'.repeat(64),
          crc32: 0,
        },
        signal
      ),
      { name: expectedError },
      `decodeMeshoptGpuMetadataBlock failed case ${name}`
    );
  }

  const controller = new AbortController();
  const customReason = new DOMException('custom cancel', 'AbortError');
  controller.abort(customReason);
  let caught: unknown;
  try {
    await decodeMeshoptGpuMetadataBlock(
      normal,
      {
        url: 'https://example.invalid/meta',
        byteLength: sample.byteLength,
        storedByteLength: normal.byteLength,
        sha256: '0'.repeat(64),
        crc32: 0,
      },
      controller.signal
    );
  } catch (error) {
    caught = error;
  }
  assert.equal(caught, customReason);
});
