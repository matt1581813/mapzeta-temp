/** Untransformed numeric Terrain-RGB raster. Alpha zero is retained as NaN/NoData. */
export interface TerrainRgbPng {
  readonly width: number;
  readonly heights: Float32Array<ArrayBuffer>;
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
 * @returns Float32 metre heights using Mapbox's exact RGB formula, with alpha-zero NoData.
 * @throws Error for invalid PNG/CRC, unsupported sample formats or oversized/truncated deflate output.
 */
export async function decodeTerrainRgbPng(blob: Blob, expectedSize: number): Promise<TerrainRgbPng> {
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
  const heights = new Float32Array(width * height);
  for (let i = 0; i < heights.length; i++) {
    const p = i * channels;
    heights[i] =
      channels === 4 && pixels[p + 3] === 0
        ? NaN
        : -10000 + (pixels[p]! * 65536 + pixels[p + 1]! * 256 + pixels[p + 2]!) * 0.1;
  }
  return { width, heights };
}
