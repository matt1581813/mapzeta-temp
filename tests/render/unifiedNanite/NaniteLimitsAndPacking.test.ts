import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NANITE_CHUNK_BYTES,
  NANITE_CLUSTER_HEADER_WORDS,
  NANITE_MAX_BANKS,
  computeBankGeometry,
  computeClusterLayout,
  countClusterStripRefs,
  estimateMaxClusterStripRefs,
  packClusterHeaderWord0,
  packPosBits,
  readBitField,
  triangleBandIndex,
  unpackBitOctNormal,
  unpackPosBits,
  writeBitField,
} from '../../../src/render/features/virtualGeometry/unified/NaniteLimits.js';

test('computeBankGeometry selects mobile-safe 32 MiB banks for <=512 MiB and 128 MiB above', () => {
  const desktopLimits = { maxBufferSize: 256 * 1024 * 1024, maxStorageBufferBindingSize: 128 * 1024 * 1024 };

  const mobileDefault = computeBankGeometry(desktopLimits);
  assert.equal(mobileDefault.maxBytes, 512 * 1024 * 1024);
  assert.equal(mobileDefault.bankBytes, 32 * 1024 * 1024);
  assert.equal(mobileDefault.maxBanks, 16);
  assert.equal(mobileDefault.chunksPerBank, 2048);
  assert.equal(mobileDefault.initialBanks, 1);

  const largePool = computeBankGeometry(desktopLimits, { maxBytes: 1024 * 1024 * 1024 });
  assert.equal(largePool.bankBytes, 128 * 1024 * 1024);
  assert.equal(largePool.maxBanks, 8);
  assert.equal(largePool.chunksPerBank, 8192);

  const clamped = computeBankGeometry(
    { maxBufferSize: 48 * 1024 * 1024, maxStorageBufferBindingSize: 64 * 1024 * 1024 },
    {
      maxBytes: 1024 * 1024 * 1024,
    }
  );
  assert.equal(clamped.bankBytes, 48 * 1024 * 1024);
  assert.equal(clamped.maxBanks, 21);
  assert.equal(NANITE_MAX_BANKS, 24);

  const autoScaled = computeBankGeometry(
    { maxBufferSize: 256 * 1024 * 1024, maxStorageBufferBindingSize: 256 * 1024 * 1024 },
    { maxBytes: 4 * 1024 * 1024 * 1024 }
  );
  assert.ok(autoScaled.maxBanks <= NANITE_MAX_BANKS);
  assert.ok(autoScaled.bankBytes > 128 * 1024 * 1024);

  assert.throws(
    () =>
      computeBankGeometry(desktopLimits, {
        maxBytes: 1024 * 1024 * 1024,
        bankBytes: 32 * 1024 * 1024,
      }),
    RangeError
  );
  assert.throws(() => computeBankGeometry(desktopLimits, { maxBytes: 1024 }), RangeError);
  assert.throws(() => computeBankGeometry(desktopLimits, { idleReclaimMs: -1 }), RangeError);
  assert.throws(
    () => computeBankGeometry({ maxBufferSize: 8 * 1024, maxStorageBufferBindingSize: 128 * 1024 * 1024 }),
    RangeError
  );
});

test('cluster layout and word0 header handle tight bitpos, bitnorm, native strip, and f32 fallback', () => {
  const tight = computeClusterLayout(256, 128, 10, 10, 9, 8, 110, false);
  assert.equal(tight.forceF32, false);
  assert.equal(tight.posWords, Math.ceil((256 * 29) / 32));
  assert.equal(tight.normalWordOffset, NANITE_CLUSTER_HEADER_WORDS + tight.posWords);
  assert.equal(tight.normWords, 128);
  assert.equal(tight.stripWordOffset, tight.normalWordOffset + 128);
  assert.equal(tight.stripDwords, 4);
  assert.equal(tight.indexDataWords, Math.floor((110 * 5) / 32) + 2);
  assert.equal(tight.stripWords, 2 + 12 + tight.indexDataWords);
  assert.equal(tight.totalWords, tight.stripWordOffset + tight.stripWords);

  const zeroPos = computeClusterLayout(32, 16, 0, 0, 0, 8, 20, false);
  assert.equal(zeroPos.forceF32, false);
  assert.equal(zeroPos.posWords, 0);
  assert.equal(zeroPos.normalWordOffset, NANITE_CLUSTER_HEADER_WORDS);

  const autoF32 = computeClusterLayout(64, 32, 22, 12, 12, 8, 40, false);
  assert.equal(autoF32.forceF32, true);
  assert.equal(autoF32.posWords, 64 * 3);

  const noTris = computeClusterLayout(64, 0, 8, 8, 8, 8, 0, false);
  assert.equal(noTris.stripWordOffset, 0);
  assert.equal(noTris.stripWords, 0);
  assert.equal(noTris.totalWords, NANITE_CLUSTER_HEADER_WORDS + 48 + 32);

  assert.throws(() => computeClusterLayout(64, 32, 8, 8, 8, 17, 0, false), RangeError);

  const w0 = packClusterHeaderWord0(256, 128, 1, 16);
  assert.equal(w0 & 0x1ff, 256);
  assert.equal((w0 >>> 9) & 0xff, 128);
  assert.equal((w0 >>> 17) & 0x7, 1);
  assert.equal((w0 >>> 20) & 0x1f, 16);

  assert.equal(triangleBandIndex(1), 0);
  assert.equal(triangleBandIndex(32), 0);
  assert.equal(triangleBandIndex(33), 1);
  assert.equal(triangleBandIndex(64), 1);
  assert.equal(triangleBandIndex(65), 2);
  assert.equal(triangleBandIndex(128), 2);
  assert.equal(NANITE_CHUNK_BYTES, 16384);
});

test('bit-field helpers, posBits, octahedral normal, and strip reference counts round-trip cleanly', () => {
  const packed = packPosBits(9, 13, 21);
  assert.deepEqual(unpackPosBits(packed), [9, 13, 21, 43]);

  const words = new Uint32Array(16);
  const writes: readonly [number, number, number][] = [
    [0, 0, 999],
    [12, 1, 1],
    [13, 13, 0x1a5b],
    [27, 21, 0x1c3d5e],
    [59, 8, 0xa7],
  ];
  for (const [offset, width, val] of writes) {
    writeBitField(words, 2, offset, width, val);
  }
  assert.equal(readBitField(words, 2, 0, 0), 0);
  assert.equal(readBitField(words, 2, 12, 1), 1);
  assert.equal(readBitField(words, 2, 13, 13), 0x1a5b);
  assert.equal(readBitField(words, 2, 27, 21), 0x1c3d5e);
  assert.equal(readBitField(words, 2, 59, 8), 0xa7);

  const normWords = new Uint32Array(4);
  writeBitField(normWords, 1, 16, 8, 127);
  writeBitField(normWords, 1, 24, 8, 64);
  const [nx, ny, nz] = unpackBitOctNormal(normWords, 1, 1, 8);
  assert.ok(Math.abs(Math.hypot(nx, ny, nz) - 1) < 1e-6);
  assert.deepEqual(unpackBitOctNormal(normWords, 1, 0, 0), [0, 0, 1]);

  const buf = new ArrayBuffer(24);
  const dv = new DataView(buf);
  dv.setUint32(0, 0b1011, true); // s (3 bits)
  dv.setUint32(4, 0b0011, true); // l -> sl = 0b0011 (2 bits -> 4 refs)
  dv.setUint32(8, 0b0101, true); // w (2 bits -> 2 refs)
  dv.setUint32(12, 0x1, true); // dword 1: s&l=1 -> 2 refs
  dv.setUint32(16, 0x1, true);
  dv.setUint32(20, 0x2, true); // w=1 -> 1 ref
  assert.equal(countClusterStripRefs(dv, 0, 40), 9);
  assert.equal(estimateMaxClusterStripRefs(6, 40), 6 + 8 * 3);
});
