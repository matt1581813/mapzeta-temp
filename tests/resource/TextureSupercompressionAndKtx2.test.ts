import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import zlib from 'node:zlib';
import { decodeBoundedZstd } from '../../src/resource/codecs/zstd/boundedZstd.js';
import { decodeTextureBytes } from '../../src/resource/loaders/textures/decodeTextureBytes.js';
import {
  KTX2_IDENTIFIER,
  KTX2_SUPERCOMPRESSION_NONE,
  KTX2_SUPERCOMPRESSION_ZLIB,
  KTX2_SUPERCOMPRESSION_ZSTD,
  parseKtx2Container,
} from '../../src/shared/textures/ktx2Reader.js';

function toArrayBuffer(buf: Buffer): ArrayBuffer {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

function buildDds(opts: {
  readonly width: number;
  readonly height: number;
  readonly mipCount: number;
  readonly fourCC: number;
  readonly dxgiFormat?: number;
  readonly payload: Uint8Array;
}): Uint8Array<ArrayBuffer> {
  const isDx10 = opts.fourCC === 0x30315844;
  const hdrLen = isDx10 ? 148 : 128;
  const out = new Uint8Array(new ArrayBuffer(hdrLen + opts.payload.byteLength));
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x20534444, true);
  view.setUint32(4, 124, true);
  view.setUint32(12, opts.height, true);
  view.setUint32(16, opts.width, true);
  view.setUint32(28, opts.mipCount, true);
  view.setUint32(84, opts.fourCC, true);
  if (isDx10) {
    view.setUint32(128, opts.dxgiFormat ?? 98, true);
  }
  out.set(opts.payload, hdrLen);
  return out;
}

function buildRawKtx2(opts: {
  readonly vkFormat: number;
  readonly width: number;
  readonly height: number;
  readonly supercompressionScheme: number;
  readonly levelBlobs: readonly { readonly raw: Uint8Array; readonly stored: Uint8Array }[];
}): Uint8Array<ArrayBuffer> {
  const levelCount = opts.levelBlobs.length;
  const headerAndIndex = 80 + levelCount * 24;
  let dataCursor = headerAndIndex;
  const offsets: number[] = [];
  for (const level of opts.levelBlobs) {
    offsets.push(dataCursor);
    dataCursor += level.stored.byteLength;
  }
  const out = new Uint8Array(new ArrayBuffer(dataCursor));
  const view = new DataView(out.buffer);
  out.set(KTX2_IDENTIFIER, 0);
  view.setUint32(12, opts.vkFormat, true);
  view.setUint32(16, 1, true);
  view.setUint32(20, opts.width, true);
  view.setUint32(24, opts.height, true);
  view.setUint32(28, 0, true);
  view.setUint32(32, 0, true);
  view.setUint32(36, 1, true);
  view.setUint32(40, levelCount, true);
  view.setUint32(44, opts.supercompressionScheme, true);
  for (let i = 0; i < levelCount; i++) {
    const entryOff = 80 + i * 24;
    view.setUint32(entryOff, offsets[i]!, true);
    view.setUint32(entryOff + 4, 0, true);
    view.setUint32(entryOff + 8, opts.levelBlobs[i]!.stored.byteLength, true);
    view.setUint32(entryOff + 12, 0, true);
    view.setUint32(entryOff + 16, opts.levelBlobs[i]!.raw.byteLength, true);
    view.setUint32(entryOff + 20, 0, true);
    out.set(opts.levelBlobs[i]!.stored, offsets[i]!);
  }
  return out;
}

test('decodeBoundedZstd decompresses real Zstd frames and enforces output bounds', async () => {
  const original = new Uint8Array(4096);
  for (let i = 0; i < original.length; i++) {
    original[i] = ((i >> 2) ^ (i * 13)) & 0xff;
  }
  const compressed = zlib.zstdCompressSync(original);

  const exact = await decodeBoundedZstd(toArrayBuffer(compressed), {
    expectedByteLength: original.byteLength,
  });
  assert.deepEqual(exact, original);

  const streamed = await decodeBoundedZstd(toArrayBuffer(compressed));
  assert.deepEqual(streamed, original);

  await assert.rejects(
    () => decodeBoundedZstd(toArrayBuffer(compressed), { maxByteLength: 512 }),
    /bound|exceed/i
  );
  await assert.rejects(() => decodeBoundedZstd(new Uint8Array([1, 2, 3, 4])), /Zstd/i);
});

test('decodeTextureBytes handles DDS+Zstd supercompression, DDS+Gzip, and Raw KTX2 (None/Zstd/Zlib)', async () => {
  // 1. BC7 DX10 8x8 (2 mips: 64B + 16B = 80B) compressed with Zstd (supercompressed DDS)
  const bc7Payload = new Uint8Array(80);
  for (let i = 0; i < bc7Payload.length; i++) {
    bc7Payload[i] = (i * 19 + 5) & 0xff;
  }
  const rawDds = buildDds({
    width: 8,
    height: 8,
    mipCount: 2,
    fourCC: 0x30315844,
    dxgiFormat: 99,
    payload: bc7Payload,
  });
  const ddsZst = toArrayBuffer(zlib.zstdCompressSync(rawDds));
  const decodedDdsZst = await decodeTextureBytes(ddsZst, {
    caps: { bc: true, astc: false, etc2: false },
  });
  assert.equal(decodedDdsZst.sourceKind, 'dds');
  assert.equal(decodedDdsZst.format, 'bc7-rgba-unorm-srgb');
  assert.equal(decodedDdsZst.levels.length, 2);
  assert.deepEqual(decodedDdsZst.levels[0]!.data, bc7Payload.subarray(0, 64));
  assert.deepEqual(decodedDdsZst.levels[1]!.data, bc7Payload.subarray(64, 80));

  // 2. Legacy DXT1 BC1 compressed with Gzip
  const bc1Payload = new Uint8Array(32).fill(0xab);
  const ddsGz = toArrayBuffer(
    zlib.gzipSync(buildDds({ width: 8, height: 8, mipCount: 1, fourCC: 0x31545844, payload: bc1Payload }))
  );
  const decodedDdsGz = await decodeTextureBytes(ddsGz, {
    caps: { bc: true, astc: false, etc2: false },
    srgbHint: true,
  });
  assert.equal(decodedDdsGz.format, 'bc1-rgba-unorm-srgb');
  assert.deepEqual(decodedDdsGz.levels[0]!.data, bc1Payload);

  // 3. KTX2 Raw ASTC 4x4 sRGB (vkFormat 158) with Zstd supercompression
  const astcMip0 = new Uint8Array(64);
  astcMip0.fill(0x5c);
  const astcMip1 = new Uint8Array(16);
  astcMip1.fill(0x3a);
  const ktx2AstcZstd = buildRawKtx2({
    vkFormat: 158,
    width: 8,
    height: 8,
    supercompressionScheme: KTX2_SUPERCOMPRESSION_ZSTD,
    levelBlobs: [
      { raw: astcMip0, stored: new Uint8Array(toArrayBuffer(zlib.zstdCompressSync(astcMip0))) },
      { raw: astcMip1, stored: new Uint8Array(toArrayBuffer(zlib.zstdCompressSync(astcMip1))) },
    ],
  });
  const parsedRaw = parseKtx2Container(ktx2AstcZstd);
  assert.equal(parsedRaw.kind, 'raw');
  assert.equal(parsedRaw.format, 'astc-4x4-unorm-srgb');
  const decodedRawAstc = await decodeTextureBytes(ktx2AstcZstd, {
    caps: { bc: false, astc: true, etc2: false },
  });
  assert.equal(decodedRawAstc.sourceKind, 'ktx2');
  assert.equal(decodedRawAstc.format, 'astc-4x4-unorm-srgb');
  assert.equal(decodedRawAstc.levels.length, 2);
  assert.deepEqual(decodedRawAstc.levels[0]!.data, astcMip0);
  assert.deepEqual(decodedRawAstc.levels[1]!.data, astcMip1);

  // 4. KTX2 Raw BC5 (vkFormat 141) with Zlib supercompression & None
  const bc5Mip0 = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    bc5Mip0[i] = i;
  }
  const ktx2Bc5Zlib = buildRawKtx2({
    vkFormat: 141,
    width: 8,
    height: 8,
    supercompressionScheme: KTX2_SUPERCOMPRESSION_ZLIB,
    levelBlobs: [{ raw: bc5Mip0, stored: new Uint8Array(toArrayBuffer(zlib.deflateSync(bc5Mip0))) }],
  });
  const decodedRawBc5 = await decodeTextureBytes(ktx2Bc5Zlib, {
    caps: { bc: true, astc: false, etc2: false },
  });
  assert.equal(decodedRawBc5.format, 'bc5-rg-unorm');
  assert.deepEqual(decodedRawBc5.levels[0]!.data, bc5Mip0);

  const ktx2None = buildRawKtx2({
    vkFormat: 146,
    width: 8,
    height: 8,
    supercompressionScheme: KTX2_SUPERCOMPRESSION_NONE,
    levelBlobs: [{ raw: bc5Mip0, stored: bc5Mip0 }],
  });
  const decodedRawNone = await decodeTextureBytes(ktx2None, {
    caps: { bc: true, astc: false, etc2: false },
  });
  assert.equal(decodedRawNone.format, 'bc7-rgba-unorm-srgb');
});

test('decodeTextureBytes transcodes real BasisU UASTC+Zstd and ETC1S KTX2 files across Desktop BC, Mobile ASTC/ETC2, and RGBA8', async () => {
  const basisWasmBinary = toArrayBuffer(await readFile('src/resource/codecs/basisu/basis_transcoder.wasm'));
  const uastcKtx2 = toArrayBuffer(await readFile('tests/fixtures/textures/swatch16_uastc_zstd.ktx2'));
  const etc1sKtx2 = toArrayBuffer(await readFile('tests/fixtures/textures/swatch16_etc1s.ktx2'));

  assert.equal(parseKtx2Container(uastcKtx2).kind, 'basisu');
  assert.equal(parseKtx2Container(etc1sKtx2).kind, 'basisu');

  // Desktop BC7 sRGB (16x16 with 5 mips: 256, 64, 16, 16, 16 bytes)
  const bc7 = await decodeTextureBytes(uastcKtx2, {
    caps: { bc: true, astc: false, etc2: false },
    usage: 'color',
    basisWasmBinary,
  });
  assert.equal(bc7.sourceKind, 'basisu');
  assert.equal(bc7.format, 'bc7-rgba-unorm-srgb');
  assert.equal(bc7.width, 16);
  assert.equal(bc7.height, 16);
  assert.equal(bc7.levels.length, 5);
  assert.equal(bc7.levels[0]!.data.byteLength, 256);
  assert.equal(bc7.levels[1]!.data.byteLength, 64);
  assert.equal(bc7.levels[2]!.data.byteLength, 16);

  // Desktop BC1 compact
  const bc1 = await decodeTextureBytes(etc1sKtx2, {
    caps: { bc: true, astc: false, etc2: false },
    usage: 'color',
    preferCompactBc1: true,
    basisWasmBinary,
  });
  assert.equal(bc1.format, 'bc1-rgba-unorm-srgb');
  assert.equal(bc1.levels[0]!.data.byteLength, 128);

  // Desktop normal maps:
  // - 3-channel RGB normal (no alpha) stays linear BC7 so BasisU BC5's (R,A) mapping never corrupts G with A=255.
  // - 2-channel RRRG normal (`-separate_rg_to_color_alpha`, hasAlpha=true) transcodes cleanly to BC5 RG.
  const rgbNormalBc7 = await decodeTextureBytes(uastcKtx2, {
    caps: { bc: true, astc: false, etc2: false },
    usage: 'normal',
    basisWasmBinary,
  });
  assert.equal(rgbNormalBc7.format, 'bc7-rgba-unorm');
  assert.equal(rgbNormalBc7.levels[0]!.data.byteLength, 256);

  const normalRgKtx2 = toArrayBuffer(await readFile('tests/fixtures/textures/swatch16_normal_rg_uastc.ktx2'));
  const bc5 = await decodeTextureBytes(normalRgKtx2, {
    caps: { bc: true, astc: false, etc2: false },
    usage: 'normal',
    basisWasmBinary,
  });
  assert.equal(bc5.format, 'bc5-rg-unorm');
  assert.equal(bc5.levels[0]!.data.byteLength, 256);
  // Second BC5 block channel (bytes 8..9 endpoints) must reflect real Y (~110..142), not opaque alpha 255!
  assert.ok(bc5.levels[0]!.data[8]! < 200 && bc5.levels[0]!.data[9]! < 200);

  const bc4 = await decodeTextureBytes(uastcKtx2, {
    caps: { bc: true, astc: false, etc2: false },
    usage: 'singleChannel',
    basisWasmBinary,
  });
  assert.equal(bc4.format, 'bc4-r-unorm');
  assert.equal(bc4.levels[0]!.data.byteLength, 128);

  // Mobile / Apple Silicon ASTC 4x4
  const astc = await decodeTextureBytes(uastcKtx2, {
    caps: { bc: false, astc: true, etc2: false },
    usage: 'color',
    basisWasmBinary,
  });
  assert.equal(astc.format, 'astc-4x4-unorm-srgb');
  assert.equal(astc.levels[0]!.data.byteLength, 256);

  // Mobile ETC2
  const etc2 = await decodeTextureBytes(etc1sKtx2, {
    caps: { bc: false, astc: false, etc2: true },
    usage: 'color',
    basisWasmBinary,
  });
  assert.equal(etc2.format, 'etc2-rgb8unorm-srgb');
  assert.equal(etc2.levels[0]!.data.byteLength, 128);

  // Software fallback RGBA8: verify actual decoded pixel gradient matches swatch16!
  const rgba = await decodeTextureBytes(uastcKtx2, {
    caps: { bc: false, astc: false, etc2: false },
    usage: 'color',
    basisWasmBinary,
  });
  assert.equal(rgba.format, 'rgba8unorm-srgb');
  assert.equal(rgba.levels[0]!.data.byteLength, 16 * 16 * 4);
  // Top-left (0,0) ~ (0, 0, 0, 255), bottom-right (15,15) ~ (240, 240, 0, 255)
  const px0 = rgba.levels[0]!.data;
  assert.ok(px0[0]! < 16 && px0[1]! < 16 && px0[3] === 255);
  const brOff = (15 * 16 + 15) * 4;
  assert.ok(px0[brOff]! > 220 && px0[brOff + 1]! > 220 && px0[brOff + 3] === 255);
});
