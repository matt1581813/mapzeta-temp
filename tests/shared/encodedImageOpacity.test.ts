import { it } from 'node:test';
import assert from 'node:assert/strict';
import { isEncodedImageOpaque } from '../../src/shared/data/encodedImageOpacity.js';

const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** One PNG chunk with a dummy CRC; the header proof reads layout only. */
function chunk(type: string, data: number[]): number[] {
  const length = data.length;
  return [
    (length >>> 24) & 255,
    (length >>> 16) & 255,
    (length >>> 8) & 255,
    length & 255,
    ...[...type].map((c) => c.charCodeAt(0)),
    ...data,
    0,
    0,
    0,
    0,
  ];
}
function png(colorType: number, ...chunks: number[][]): Uint8Array {
  return new Uint8Array([
    ...pngSignature,
    ...chunk('IHDR', [0, 0, 1, 0, 0, 0, 1, 0, 8, colorType, 0, 0, 0]),
    ...chunks.flat(),
  ]);
}
function webp(fourcc: string, payload: number[]): Uint8Array {
  return new Uint8Array([
    ...[...'RIFF'].map((c) => c.charCodeAt(0)),
    0,
    0,
    0,
    0,
    ...[...'WEBP'].map((c) => c.charCodeAt(0)),
    ...[...fourcc].map((c) => c.charCodeAt(0)),
    0,
    0,
    0,
    0,
    ...payload,
  ]);
}

it('proves JPEG and alpha-free PNG color types opaque', () => {
  assert.equal(isEncodedImageOpaque(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10])), true);
  for (const type of [0, 2, 3]) {
    assert.equal(
      isEncodedImageOpaque(png(type, chunk('PLTE', [0, 0, 0]), chunk('IDAT', [1, 2, 3]))),
      true,
      `color type ${type}`
    );
  }
});
it('keeps PNG with an alpha channel, a tRNS chunk or a truncated chunk list unknown', () => {
  for (const type of [4, 6]) {
    assert.equal(isEncodedImageOpaque(png(type, chunk('IDAT', [1]))), false, `color type ${type}`);
  }
  assert.equal(isEncodedImageOpaque(png(2, chunk('tRNS', [0, 0, 0, 0, 0, 0]), chunk('IDAT', [1]))), false);
  assert.equal(
    isEncodedImageOpaque(png(3, chunk('PLTE', [0, 0, 0]), chunk('tRNS', [0]), chunk('IDAT', [1]))),
    false
  );
  const full = png(2, chunk('tEXt', new Array(40).fill(65)), chunk('IDAT', [1]));
  assert.equal(isEncodedImageOpaque(full), true);
  assert.equal(isEncodedImageOpaque(full.subarray(0, 60)), false);
});
it('proves only still lossy or flag-clear extended WebP opaque', () => {
  assert.equal(isEncodedImageOpaque(webp('VP8 ', [0, 0, 0, 0, 0])), true);
  assert.equal(isEncodedImageOpaque(webp('VP8X', [0x00, 0, 0, 0])), true);
  assert.equal(isEncodedImageOpaque(webp('VP8X', [0x10, 0, 0, 0])), false);
  assert.equal(isEncodedImageOpaque(webp('VP8X', [0x02, 0, 0, 0])), false);
  assert.equal(isEncodedImageOpaque(webp('VP8L', [0x2f, 0, 0, 0, 0])), false);
});
it('treats other or empty content as unknown', () => {
  for (const bytes of [
    new Uint8Array(),
    new TextEncoder().encode('GIF89a......'),
    new TextEncoder().encode('<svg></svg>'),
    new Uint8Array([0xff, 0xd8]),
  ]) {
    assert.equal(isEncodedImageOpaque(bytes), false);
  }
});
