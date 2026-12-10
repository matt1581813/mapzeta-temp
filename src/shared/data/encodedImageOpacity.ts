/** Leading encoded bytes read once per decoded image. Ordinary tile PNGs place IHDR and any tRNS well before IDAT within this range. */
export const ENCODED_IMAGE_OPACITY_HEADER_BYTES = 4096;

const pngIhdr = 0x49484452;
const pngTrns = 0x74524e53;
const pngIdat = 0x49444154;
const riff = 0x52494646;
const webp = 0x57454250;
const vp8Lossy = 0x56503820;
const vp8Extended = 0x56503858;

/**
 * Prove from container headers alone that every decoded pixel has alpha 255.
 * Proven: JPEG; PNG gray/RGB/palette without a tRNS chunk before IDAT; still lossy WebP (VP8); extended WebP whose alpha and animation flags are clear.
 * Lossless WebP stays unknown because its alpha_is_used bit is only a hint by specification; GIF, PNG with an alpha channel and every other format stay unknown.
 * @param bytes Leading encoded bytes, possibly truncated to {@link ENCODED_IMAGE_OPACITY_HEADER_BYTES}.
 * @returns True only for a header proof. False means unknown, not transparent; a truncated PNG chunk list is unknown.
 */
export function isEncodedImageOpaque(bytes: Uint8Array): boolean {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return true;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= 33 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a) {
    return _isOpaquePng(view);
  }
  if (bytes.length >= 21 && view.getUint32(0) === riff && view.getUint32(8) === webp) {
    const chunk = view.getUint32(12);
    if (chunk === vp8Lossy) {
      return true;
    }
    if (chunk === vp8Extended) {
      return (bytes[20]! & 0x12) === 0;
    }
  }
  return false;
}

/**
 * @private Color types 4/6 carry alpha; for 0/2/3 only a tRNS chunk, which must precede IDAT, can add transparency.
 */
function _isOpaquePng(view: DataView): boolean {
  if (view.getUint32(12) !== pngIhdr) {
    return false;
  }
  const colorType = view.getUint8(25);
  if (colorType !== 0 && colorType !== 2 && colorType !== 3) {
    return false;
  }
  for (let offset = 8; offset + 8 <= view.byteLength; offset += 12 + view.getUint32(offset)) {
    const type = view.getUint32(offset + 4);
    if (type === pngTrns) {
      return false;
    }
    if (type === pngIdat) {
      return true;
    }
  }
  return false;
}
