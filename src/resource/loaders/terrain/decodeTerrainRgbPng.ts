import {
  MAPBOX_TERRAIN_RGB_ENCODING,
  decodeRgb24Height,
  decodeRgba32Height,
} from '../../../shared/terrain/TerrainHeightEncoding.js';
import type { TerrainHeightEncoding } from '../../../shared/terrain/TerrainHeightEncoding.js';

/** Untransformed numeric Terrain-RGB raster. Alpha zero / noDataCode is retained as NaN/NoData. */
export interface TerrainRgbPng {
  readonly width: number;
  /** Absolute Float32 metre heights (retained for compatibility with existing callers). */
  readonly heights: Float32Array<ArrayBuffer>;
  /** Double-precision tile reference elevation in metres for sub-millimetre relative reconstruction. */
  readonly referenceHeight: number;
  /** Float32 elevations relative to referenceHeight (NaN for NoData). Exact height = referenceHeight + relativeHeights[i]. */
  readonly relativeHeights: Float32Array<ArrayBuffer>;
}
const crcTable = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let bit = 0; bit < 8; bit++) {
    c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  crcTable[i] = c;
}

/** Decode PNG sample bytes directly; gAMA/iCCP/sRGB never transform DEM channels.
 * @param blob Bounded PNG Blob from the resource transport.
 * @param expectedSize Admitted square source size, at most 1024.
 * @param encoding Admitted height encoding (default Mapbox rgb24: base=-10000, interval=0.1).
 * @returns Float32 absolute heights plus Float64 referenceHeight + Float32 relativeHeights, with NoData as NaN.
 * @throws Error for invalid PNG/CRC, unsupported sample formats or oversized/truncated deflate output.
 */
export async function decodeTerrainRgbPng(
  blob: Blob,
  expectedSize: number,
  encoding: TerrainHeightEncoding = MAPBOX_TERRAIN_RGB_ENCODING
): Promise<TerrainRgbPng> {
  if (encoding.kind === 'float32') {
    throw new Error('Terrain-RGB PNG decoder supports rgb24 and rgba32 encodings only.');
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(bytes.buffer);
  if (bytes.length < 45 || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a) {
    throw new Error('Terrain-RGB requires PNG bytes.');
  }
  let channels = 0;
  let width = 0;
  let height = 0;
  let offset = 8;
  let total = 0;
  let ended = false;
  const parts: Uint8Array<ArrayBuffer>[] = [];
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset);
    const end = offset + 8 + length;
    if (end + 4 > bytes.length) {
      throw new Error('Truncated Terrain-RGB PNG chunk.');
    }
    let crc = 0xffffffff;
    for (let i = offset + 4; i < end; i++) {
      crc = crcTable[(crc ^ bytes[i]!) & 255]! ^ (crc >>> 8);
    }
    if ((crc ^ 0xffffffff) >>> 0 !== view.getUint32(end)) {
      throw new Error('Terrain-RGB PNG CRC mismatch.');
    }
    const type = view.getUint32(offset + 4);
    if (type === 0x49484452) {
      if (offset !== 8 || length !== 13) {
        throw new Error('Invalid Terrain-RGB IHDR.');
      }
      width = view.getUint32(offset + 8);
      height = view.getUint32(offset + 12);
      const color = bytes[offset + 17];
      channels = color === 2 ? 3 : color === 6 ? 4 : 0;
      if (
        width !== expectedSize ||
        height !== expectedSize ||
        bytes[offset + 16] !== 8 ||
        channels === 0 ||
        bytes[offset + 18] !== 0 ||
        bytes[offset + 19] !== 0 ||
        bytes[offset + 20] !== 0
      ) {
        throw new Error('Terrain-RGB requires the declared square 8-bit noninterlaced RGB/RGBA PNG.');
      }
      if (encoding.kind === 'rgba32' && channels !== 4) {
        throw new Error('Terrain rgba32 encoding requires a 4-channel RGBA PNG.');
      }
    } else if (type === 0x49444154) {
      parts.push(bytes.subarray(offset + 8, end));
      total += length;
    } else if (type === 0x49454e44) {
      ended = true;
      offset = end + 4;
      break;
    } else if (type === 0x74524e53 || (bytes[offset + 4]! & 32) === 0) {
      throw new Error('Unsupported Terrain-RGB PNG transparency or critical chunk.');
    }
    offset = end + 4;
  }
  if (!ended || offset !== bytes.length || channels === 0 || total === 0) {
    throw new Error('Incomplete Terrain-RGB PNG.');
  }
  const compressed = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    compressed.set(part, cursor);
    cursor += part.length;
  }
  const stride = width * channels;
  const raw = new Uint8Array((stride + 1) * height);
  const reader = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
  cursor = 0;
  try {
    for (;;) {
      const block = await reader.read();
      if (block.done) {
        break;
      }
      if (cursor + block.value.length > raw.length) {
        throw new Error('Terrain-RGB deflate exceeds declared dimensions.');
      }
      raw.set(block.value, cursor);
      cursor += block.value.length;
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  if (cursor !== raw.length) {
    throw new Error('Truncated Terrain-RGB scanlines.');
  }
  const pixels = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    if (filter > 4) {
      throw new Error('Invalid Terrain-RGB PNG filter.');
    }
    for (let x = 0; x < stride; x++) {
      const at = y * stride + x;
      const a = x >= channels ? pixels[at - channels]! : 0;
      const b = y > 0 ? pixels[at - stride]! : 0;
      const c = y > 0 && x >= channels ? pixels[at - stride - channels]! : 0;
      let predictor = 0;
      if (filter === 1) {
        predictor = a;
      } else if (filter === 2) {
        predictor = b;
      } else if (filter === 3) {
        predictor = (a + b) >>> 1;
      } else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        predictor = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      pixels[at] = (raw[y * (stride + 1) + 1 + x]! + predictor) & 255;
    }
  }
  const pixelCount = width * height;
  const heights = new Float32Array(pixelCount);
  const relativeHeights = new Float32Array(pixelCount);

  // Pass 1: find finite double-precision bounds so tile referenceHeight centres relative Float32 precision.
  let minFinite = Infinity;
  let maxFinite = -Infinity;
  if (encoding.kind === 'rgb24') {
    for (let i = 0; i < pixelCount; i++) {
      const p = i * channels;
      if (channels === 4 && pixels[p + 3] === 0) {
        continue;
      }
      const h = decodeRgb24Height(pixels[p]!, pixels[p + 1]!, pixels[p + 2]!, encoding);
      if (h < minFinite) {
        minFinite = h;
      }
      if (h > maxFinite) {
        maxFinite = h;
      }
    }
  } else {
    for (let i = 0; i < pixelCount; i++) {
      const p = i * 4;
      const h = decodeRgba32Height(pixels[p]!, pixels[p + 1]!, pixels[p + 2]!, pixels[p + 3]!, encoding);
      if (!Number.isFinite(h)) {
        continue;
      }
      if (h < minFinite) {
        minFinite = h;
      }
      if (h > maxFinite) {
        maxFinite = h;
      }
    }
  }
  const referenceHeight = Number.isFinite(minFinite) ? (minFinite + maxFinite) * 0.5 : 0;

  // Pass 2: write absolute Float32 (compat) and sub-millimetre relative Float32 heights.
  if (encoding.kind === 'rgb24') {
    for (let i = 0; i < pixelCount; i++) {
      const p = i * channels;
      if (channels === 4 && pixels[p + 3] === 0) {
        heights[i] = NaN;
        relativeHeights[i] = NaN;
      } else {
        const h = decodeRgb24Height(pixels[p]!, pixels[p + 1]!, pixels[p + 2]!, encoding);
        heights[i] = h;
        relativeHeights[i] = h - referenceHeight;
      }
    }
  } else {
    for (let i = 0; i < pixelCount; i++) {
      const p = i * 4;
      const h = decodeRgba32Height(pixels[p]!, pixels[p + 1]!, pixels[p + 2]!, pixels[p + 3]!, encoding);
      if (!Number.isFinite(h)) {
        heights[i] = NaN;
        relativeHeights[i] = NaN;
      } else {
        heights[i] = h;
        relativeHeights[i] = h - referenceHeight;
      }
    }
  }
  return { width, heights, referenceHeight, relativeHeights };
}
