import assert from 'node:assert/strict';
import test from 'node:test';
import {
  collectDecodedTextureTransferables,
  computeDecodedTexturePayloadBytes,
} from '../../../src/shared/textures/DecodedTexturePayload.js';
import {
  ZSTD_FRAME_MAGIC,
  computeTextureMipLayout,
  describeTextureFormat,
  isCompressedTextureFormat,
  isGzipFrame,
  isSrgbTextureFormat,
  isZstdFrame,
  requiredCompressionFeature,
} from '../../../src/shared/textures/TextureFormat.js';
import { ddsToDecodedTexturePayload, parseBcDds } from '../../../src/shared/textures/ddsReader.js';

function buildDds(opts: {
  readonly width: number;
  readonly height: number;
  readonly mipCount?: number;
  readonly fourCC: number;
  readonly dxgiFormat?: number;
  readonly payloadBytes: number;
}): ArrayBuffer {
  const isDx10 = opts.fourCC === 0x30315844;
  const headerBytes = isDx10 ? 148 : 128;
  const buf = new ArrayBuffer(headerBytes + opts.payloadBytes);
  const view = new DataView(buf);
  view.setUint32(0, 0x20534444, true); // 'DDS '
  view.setUint32(4, 124, true);
  view.setUint32(12, opts.height, true);
  view.setUint32(16, opts.width, true);
  view.setUint32(28, opts.mipCount ?? 1, true);
  view.setUint32(84, opts.fourCC, true);
  if (isDx10) {
    view.setUint32(128, opts.dxgiFormat ?? 98, true);
  }
  const bytes = new Uint8Array(buf, headerBytes);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = (i * 31 + 7) & 0xff;
  }
  return buf;
}

test('TextureFormat describes BC1/BC4/BC5/BC6H/BC7, ASTC, ETC2 and uncompressed mip layouts accurately', () => {
  assert.equal(describeTextureFormat('bc1-rgba-unorm-srgb').bytesPerBlock, 8);
  assert.equal(describeTextureFormat('bc4-r-unorm').bytesPerBlock, 8);
  assert.equal(describeTextureFormat('bc5-rg-unorm').bytesPerBlock, 16);
  assert.equal(describeTextureFormat('bc6h-rgb-ufloat').bytesPerBlock, 16);
  assert.equal(describeTextureFormat('bc7-rgba-unorm-srgb').bytesPerBlock, 16);
  assert.equal(describeTextureFormat('astc-6x6-unorm-srgb').blockWidth, 6);
  assert.equal(requiredCompressionFeature('bc4-r-unorm'), 'bc');
  assert.equal(requiredCompressionFeature('astc-4x4-unorm'), 'astc');
  assert.equal(requiredCompressionFeature('etc2-rgba8unorm'), 'etc2');
  assert.equal(requiredCompressionFeature('rgba8unorm'), undefined);
  assert.equal(isCompressedTextureFormat('rgba16float'), false);
  assert.equal(isSrgbTextureFormat('bc1-rgba-unorm-srgb'), true);
  assert.equal(isSrgbTextureFormat('bc6h-rgb-ufloat'), false);

  // 10x10 ASTC 6x6 -> 2x2 blocks = 12x12 physical size, 32 B/row, 64 B total.
  const astcLayout = computeTextureMipLayout('astc-6x6-unorm', 10, 10);
  assert.equal(astcLayout.blocksX, 2);
  assert.equal(astcLayout.blocksY, 2);
  assert.equal(astcLayout.physicalWidth, 12);
  assert.equal(astcLayout.physicalHeight, 12);
  assert.equal(astcLayout.bytesPerRow, 32);
  assert.equal(astcLayout.byteLength, 64);

  const zstdBytes = new Uint8Array(4);
  new DataView(zstdBytes.buffer).setUint32(0, ZSTD_FRAME_MAGIC, true);
  assert.equal(isZstdFrame(zstdBytes), true);
  assert.equal(isGzipFrame(zstdBytes), false);
  assert.equal(isGzipFrame(new Uint8Array([0x1f, 0x8b, 0x08, 0x00])), true);
});

test('parseBcDds supports full BC1/BC4/BC5/BC6H/BC7 family, srgbHint, multi-mip chains, and Zstd detection', () => {
  // BC1 legacy DXT1 (8x8 -> mip0 32B + mip1 8B = 40B)
  const dxt1 = buildDds({ width: 8, height: 8, mipCount: 2, fourCC: 0x31545844, payloadBytes: 40 });
  const parsedBc1 = parseBcDds(dxt1, { srgbHint: true });
  assert.equal(parsedBc1.format, 'bc1-rgba-unorm-srgb');
  assert.equal(parsedBc1.levels.length, 2);
  assert.equal(parsedBc1.levels[0]!.bytesPerRow, 16);
  assert.equal(parsedBc1.levels[0]!.data.byteLength, 32);
  assert.equal(parsedBc1.levels[1]!.data.byteLength, 8);

  // BC4 legacy ATI1 (8x8 -> 32B)
  const ati1 = buildDds({ width: 8, height: 8, mipCount: 1, fourCC: 0x31495441, payloadBytes: 32 });
  const parsedBc4 = parseBcDds(ati1);
  assert.equal(parsedBc4.format, 'bc4-r-unorm');
  assert.equal(parsedBc4.levels[0]!.data.byteLength, 32);

  // BC6H DX10 UF16 (4x4 -> 16B)
  const bc6h = buildDds({
    width: 4,
    height: 4,
    mipCount: 1,
    fourCC: 0x30315844,
    dxgiFormat: 95,
    payloadBytes: 16,
  });
  const parsedBc6h = parseBcDds(bc6h);
  assert.equal(parsedBc6h.format, 'bc6h-rgb-ufloat');
  assert.equal(parsedBc6h.levels[0]!.data.byteLength, 16);

  // BC7 DX10 sRGB + unified DecodedTexturePayload conversion
  const bc7 = buildDds({
    width: 8,
    height: 8,
    mipCount: 2,
    fourCC: 0x30315844,
    dxgiFormat: 99,
    payloadBytes: 64 + 16,
  });
  const payload = ddsToDecodedTexturePayload(parseBcDds(bc7));
  assert.equal(payload.format, 'bc7-rgba-unorm-srgb');
  assert.equal(payload.sourceKind, 'dds');
  assert.equal(computeDecodedTexturePayloadBytes(payload), 80);
  const xfers = collectDecodedTextureTransferables(payload);
  assert.equal(xfers.length, 1);
  assert.equal(xfers[0], bc7);

  // Zstd-supercompressed DDS rejected clearly by raw parser
  const fakeZstd = new ArrayBuffer(16);
  new DataView(fakeZstd).setUint32(0, ZSTD_FRAME_MAGIC, true);
  assert.throws(() => parseBcDds(fakeZstd), /Zstd/i);
});
