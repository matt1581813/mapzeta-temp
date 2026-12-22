/**
 * Pure CPU baseline JPEG (4:2:0 / 4:2:2 / 4:4:4) MCU bitstream indexer for GPU on-demand block decoding.
 * Adapted from `jpeg_textures/webgpu-demo/src/jpeg/jpeg-indexer.ts` with zero DOM/GPU dependencies
 * so it can execute in either Resource Worker or Scene Worker.
 */

export type JpegChromaSampling = '420' | '422' | '444';

export interface JpegHuffmanTableData {
  readonly counts: Uint32Array<ArrayBuffer>;
  readonly values: Uint32Array<ArrayBuffer>;
  readonly keys: Uint32Array<ArrayBuffer>;
  readonly codeLengths: Uint32Array<ArrayBuffer>;
  readonly valueCount: number;
}

export interface IndexedJpegMip {
  readonly width: number;
  readonly height: number;
  readonly sampling: JpegChromaSampling;
  readonly mcuPixelWidth: number;
  readonly mcuPixelHeight: number;
  readonly lumaBlocksWide: number;
  readonly lumaBlocksHigh: number;
  readonly blocksPerMcu: number;
  readonly mcuGridWidth: number;
  readonly mcuGridHeight: number;
  readonly mcuIndex: Uint32Array<ArrayBuffer>;
  readonly onlyAcData: Uint8Array<ArrayBuffer>;
  readonly quantTables: readonly [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>];
  readonly huffmanTables: readonly [
    JpegHuffmanTableData,
    JpegHuffmanTableData,
    JpegHuffmanTableData,
    JpegHuffmanTableData,
    JpegHuffmanTableData,
    JpegHuffmanTableData,
  ];
}

export const JPEG_HUFFMAN_VALUES_OFFSET = 16;
export const JPEG_HUFFMAN_KEYS_OFFSET = 272;
export const JPEG_HUFFMAN_CODE_LENGTHS_OFFSET = 528;
export const JPEG_HUFFMAN_VALUE_COUNT_OFFSET = 784;
export const JPEG_HUFFMAN_FAST_LUT_BITS = 8;
export const JPEG_HUFFMAN_FAST_LUT_SIZE = 1 << JPEG_HUFFMAN_FAST_LUT_BITS;
export const JPEG_HUFFMAN_FAST_LUT_OFFSET = 788;
export const JPEG_HUFFMAN_TABLE_STRIDE = JPEG_HUFFMAN_FAST_LUT_OFFSET + JPEG_HUFFMAN_FAST_LUT_SIZE;
export const JPEG_QUANT_TABLE_STRIDE = 64;

interface ComponentInfo {
  readonly id: number;
  readonly hSampling: number;
  readonly vSampling: number;
  readonly quantTableId: number;
  dcTableId: number;
  acTableId: number;
}

const CPU_FAST_LUT_BITS = 10;
const CPU_FAST_LUT_SIZE = 1 << CPU_FAST_LUT_BITS;
const CPU_FAST_LUT_SHIFT = 32 - CPU_FAST_LUT_BITS;

interface ParsedHuffmanTable {
  /** 10-bit prefix fast LUT: `(codeLen << 8) | value`, or `-1` if codeLen > 10. */
  readonly fastLut: Int32Array;
  readonly minCode: Int32Array;
  readonly maxCode: Int32Array;
  readonly valPtr: Int32Array;
  readonly data: JpegHuffmanTableData;
}

type TableSet = Map<number, ParsedHuffmanTable>;

interface ParsedJpeg {
  readonly width: number;
  readonly height: number;
  readonly components: readonly ComponentInfo[];
  readonly dcTables: TableSet;
  readonly acTables: TableSet;
  readonly quantTables: Map<number, Float32Array<ArrayBuffer>>;
  readonly compressedData: Uint8Array;
}

interface SupportedSamplingInfo {
  readonly sampling: JpegChromaSampling;
  readonly mcuPixelWidth: number;
  readonly mcuPixelHeight: number;
  readonly lumaBlocksWide: number;
  readonly lumaBlocksHigh: number;
  readonly blocksPerMcu: number;
}

const MARKER_SOI = 0xffd8;
const MARKER_EOI = 0xffd9;
const MARKER_SOF0 = 0xffc0;
const MARKER_DHT = 0xffc4;
const MARKER_DQT = 0xffdb;
const MARKER_SOS = 0xffda;

/** Build an 8-bit single-cycle fast Huffman lookup table for GPU compute decoding. */
export function buildJpegHuffmanFastLut(table: JpegHuffmanTableData): Uint32Array<ArrayBuffer> {
  const fastLut = new Uint32Array(new ArrayBuffer(JPEG_HUFFMAN_FAST_LUT_SIZE * 4));
  for (let entryIndex = 0; entryIndex < table.valueCount; entryIndex += 1) {
    const codeLength = table.codeLengths[entryIndex] ?? 0;
    if (codeLength === 0 || codeLength > JPEG_HUFFMAN_FAST_LUT_BITS) {
      continue;
    }
    const key = table.keys[entryIndex] ?? 0;
    const value = table.values[entryIndex] ?? 0;
    const suffixCount = 1 << (JPEG_HUFFMAN_FAST_LUT_BITS - codeLength);
    const lutBase = key << (JPEG_HUFFMAN_FAST_LUT_BITS - codeLength);
    const packedEntry = (0x80000000 | ((codeLength & 31) << 8) | (value & 0xff)) >>> 0;
    for (let suffix = 0; suffix < suffixCount; suffix += 1) {
      fastLut[lutBase | suffix] = packedEntry;
    }
  }
  return fastLut;
}

/** Pack a single Huffman table into the 1044-u32 GPU layout expected by `jpegBlockDecode.wgsl`. */
export function writeJpegHuffmanTableWords(
  dst: Uint32Array,
  wordOffset: number,
  table: JpegHuffmanTableData
): void {
  dst.set(table.counts, wordOffset);
  dst.set(table.values, wordOffset + JPEG_HUFFMAN_VALUES_OFFSET);
  dst.set(table.keys, wordOffset + JPEG_HUFFMAN_KEYS_OFFSET);
  dst.set(table.codeLengths, wordOffset + JPEG_HUFFMAN_CODE_LENGTHS_OFFSET);
  dst[wordOffset + JPEG_HUFFMAN_VALUE_COUNT_OFFSET] = table.valueCount >>> 0;
  dst.set(buildJpegHuffmanFastLut(table), wordOffset + JPEG_HUFFMAN_FAST_LUT_OFFSET);
}

/** Pack `onlyAcData` bytes little-endian into u32 words for GPU storage buffers. */
export function packJpegOnlyAcWords(bytes: Uint8Array): Uint32Array<ArrayBuffer> {
  const wordCount = Math.max(1, Math.ceil(bytes.length / 4));
  const buffer = new ArrayBuffer(wordCount * 4);
  new Uint8Array(buffer).set(bytes);
  return new Uint32Array(buffer);
}

/** Index a baseline 8-bit 3-component JPEG (4:2:0 / 4:2:2 / 4:4:4) into GPU-decodable MCU bit offsets. */
export function indexJpegTexture(input: ArrayBuffer | Uint8Array): IndexedJpegMip {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const parsed = parseBaselineJpeg(bytes);
  const sampling = validateSupportedSampling(parsed);
  const { onlyAcData, mcuIndex } = buildMcuIndex(parsed);
  const c0 = parsed.components[0]!;
  const c1 = parsed.components[1]!;
  const c2 = parsed.components[2]!;

  return {
    width: parsed.width,
    height: parsed.height,
    sampling: sampling.sampling,
    mcuPixelWidth: sampling.mcuPixelWidth,
    mcuPixelHeight: sampling.mcuPixelHeight,
    lumaBlocksWide: sampling.lumaBlocksWide,
    lumaBlocksHigh: sampling.lumaBlocksHigh,
    blocksPerMcu: sampling.blocksPerMcu,
    mcuGridWidth: Math.max(1, Math.ceil(parsed.width / sampling.mcuPixelWidth)),
    mcuGridHeight: Math.max(1, Math.ceil(parsed.height / sampling.mcuPixelHeight)),
    mcuIndex,
    onlyAcData,
    quantTables: [requireQuantTable(parsed, c0.quantTableId), requireQuantTable(parsed, c1.quantTableId)],
    huffmanTables: [
      requireHuffmanTable(parsed.dcTables, c0.dcTableId),
      requireHuffmanTable(parsed.dcTables, c1.dcTableId),
      requireHuffmanTable(parsed.dcTables, c2.dcTableId),
      requireHuffmanTable(parsed.acTables, c0.acTableId),
      requireHuffmanTable(parsed.acTables, c1.acTableId),
      requireHuffmanTable(parsed.acTables, c2.acTableId),
    ],
  };
}

export function collectIndexedJpegTransferables(mip: IndexedJpegMip): ArrayBuffer[] {
  const seen = new Set<ArrayBuffer>();
  const out: ArrayBuffer[] = [];
  const add = (buf: ArrayBuffer): void => {
    if (!seen.has(buf)) {
      seen.add(buf);
      out.push(buf);
    }
  };
  add(mip.mcuIndex.buffer);
  add(mip.onlyAcData.buffer);
  add(mip.quantTables[0].buffer);
  add(mip.quantTables[1].buffer);
  for (const ht of mip.huffmanTables) {
    add(ht.counts.buffer);
    add(ht.values.buffer);
    add(ht.keys.buffer);
    add(ht.codeLengths.buffer);
  }
  return out;
}

export interface IndexedJpegBatchRequest {
  readonly urls?: readonly string[];
  readonly bytesList?: readonly ArrayBuffer[];
}

export interface IndexedJpegBatchResult {
  readonly mips: readonly IndexedJpegMip[];
}

export function readIndexedJpegBatchRequest(value: unknown): IndexedJpegBatchRequest {
  if (value === null || typeof value !== 'object') {
    throw new TypeError('indexJpeg request must be an object.');
  }
  const raw = value as Record<string, unknown>;
  const urlsRaw = raw.urls;
  const bytesRaw = raw.bytesList;
  let urls: string[] | undefined;
  let bytesList: ArrayBuffer[] | undefined;
  if (urlsRaw !== undefined) {
    if (!Array.isArray(urlsRaw) || urlsRaw.length === 0) {
      throw new TypeError('indexJpeg.urls must be a non-empty array of strings.');
    }
    urls = urlsRaw.map((u) => {
      if (typeof u !== 'string' || u.length === 0) {
        throw new TypeError('indexJpeg.urls entries must be non-empty strings.');
      }
      return u;
    });
  }
  if (bytesRaw !== undefined) {
    if (!Array.isArray(bytesRaw) || bytesRaw.length === 0) {
      throw new TypeError('indexJpeg.bytesList must be a non-empty array of ArrayBuffers.');
    }
    bytesList = bytesRaw.map((b) => {
      if (!(b instanceof ArrayBuffer)) {
        throw new TypeError('indexJpeg.bytesList entries must be ArrayBuffers.');
      }
      return b;
    });
  }
  if (urls === undefined && bytesList === undefined) {
    throw new TypeError('indexJpeg request requires either urls or bytesList.');
  }
  return Object.freeze({
    ...(urls === undefined ? {} : { urls: Object.freeze(urls) }),
    ...(bytesList === undefined ? {} : { bytesList: Object.freeze(bytesList) }),
  });
}

export function readIndexedJpegBatchResult(value: unknown): IndexedJpegBatchResult {
  if (value === null || typeof value !== 'object') {
    throw new TypeError('indexJpeg result must be an object.');
  }
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.mips) || raw.mips.length === 0) {
    throw new TypeError('indexJpeg result must contain a non-empty mips array.');
  }
  return { mips: raw.mips as readonly IndexedJpegMip[] };
}

export function collectIndexedJpegBatchTransferables(result: IndexedJpegBatchResult): ArrayBuffer[] {
  const seen = new Set<ArrayBuffer>();
  const out: ArrayBuffer[] = [];
  for (const mip of result.mips) {
    for (const buf of collectIndexedJpegTransferables(mip)) {
      if (!seen.has(buf)) {
        seen.add(buf);
        out.push(buf);
      }
    }
  }
  return out;
}

function parseBaselineJpeg(data: Uint8Array): ParsedJpeg {
  let index = 0;
  let width = 0;
  let height = 0;
  const components: ComponentInfo[] = [];
  const dcTables: TableSet = new Map();
  const acTables: TableSet = new Map();
  const quantTables = new Map<number, Float32Array<ArrayBuffer>>();
  let compressedDataStart = -1;

  while (index + 1 < data.length) {
    const marker = (data[index]! << 8) | data[index + 1]!;
    index += 2;
    if (marker === MARKER_SOI) {
      continue;
    }
    if (marker === MARKER_EOI) {
      break;
    }
    if (marker === 0xff01 || (marker >= 0xffd0 && marker <= 0xffd7)) {
      continue;
    }
    if (index + 1 >= data.length) {
      break;
    }
    const segmentStart = index;
    const length = (data[index]! << 8) | data[index + 1]!;
    switch (marker) {
      case MARKER_SOF0: {
        const frameStart = segmentStart + 2;
        const precision = data[frameStart]!;
        if (precision !== 8) {
          throw new TypeError(`Unsupported JPEG precision ${precision}; expected 8-bit baseline.`);
        }
        height = (data[frameStart + 1]! << 8) | data[frameStart + 2]!;
        width = (data[frameStart + 3]! << 8) | data[frameStart + 4]!;
        const componentCount = data[frameStart + 5]!;
        let cursor = frameStart + 6;
        components.length = 0;
        for (let c = 0; c < componentCount; c += 1) {
          const id = data[cursor]!;
          const sampling = data[cursor + 1]!;
          const quantTableId = data[cursor + 2]!;
          components.push({
            id,
            hSampling: (sampling >> 4) & 0x0f,
            vSampling: sampling & 0x0f,
            quantTableId,
            dcTableId: 0,
            acTableId: 0,
          });
          cursor += 3;
        }
        index = segmentStart + length;
        break;
      }
      case MARKER_DHT:
        index = parseHuffmanTables(data, segmentStart, dcTables, acTables);
        break;
      case MARKER_DQT:
        index = parseQuantTables(data, segmentStart, quantTables);
        break;
      case MARKER_SOS: {
        const scanCount = data[segmentStart + 2]!;
        let cursor = segmentStart + 3;
        for (let s = 0; s < scanCount; s += 1) {
          const componentId = data[cursor]!;
          const tableAssign = data[cursor + 1]!;
          const comp = components.find((entry) => entry.id === componentId);
          if (comp === undefined) {
            throw new TypeError('JPEG SOS component was not declared in SOF0.');
          }
          comp.dcTableId = (tableAssign >> 4) & 0x0f;
          comp.acTableId = tableAssign & 0x0f;
          cursor += 2;
        }
        compressedDataStart = segmentStart + length;
        index = data.length;
        break;
      }
      default:
        index = segmentStart + length;
        break;
    }
  }

  if (width === 0 || height === 0 || compressedDataStart < 0) {
    throw new TypeError('Input is not a valid baseline JPEG (SOF0/SOS missing).');
  }
  return {
    width,
    height,
    components,
    dcTables,
    acTables,
    quantTables,
    compressedData: data.subarray(compressedDataStart),
  };
}

function parseHuffmanTables(
  data: Uint8Array,
  segmentStart: number,
  dcTables: TableSet,
  acTables: TableSet
): number {
  const length = (data[segmentStart]! << 8) | data[segmentStart + 1]!;
  const segmentEnd = segmentStart + length;
  let index = segmentStart + 2;

  while (index < segmentEnd) {
    const tableInfo = data[index]!;
    const tableClass = (tableInfo >> 4) & 0x0f;
    const tableId = tableInfo & 0x0f;
    index += 1;

    const counts = new Uint32Array(new ArrayBuffer(16 * 4));
    let valueCount = 0;
    for (let i = 0; i < 16; i += 1) {
      counts[i] = data[index + i]!;
      valueCount += counts[i]!;
    }
    index += 16;

    const values = new Uint32Array(new ArrayBuffer(256 * 4));
    const keys = new Uint32Array(new ArrayBuffer(256 * 4));
    const codeLengths = new Uint32Array(new ArrayBuffer(256 * 4));
    const fastLut = new Int32Array(CPU_FAST_LUT_SIZE);
    fastLut.fill(-1);
    const minCode = new Int32Array(17);
    const maxCode = new Int32Array(17);
    maxCode.fill(-1);
    const valPtr = new Int32Array(17);

    let code = 0;
    let cursor = index;
    let valueIndex = 0;

    for (let bitLength = 1; bitLength <= 16; bitLength += 1) {
      const count = counts[bitLength - 1]!;
      if (count > 0) {
        valPtr[bitLength] = valueIndex;
        minCode[bitLength] = code;
        maxCode[bitLength] = code + count - 1;
      }
      for (let i = 0; i < count; i += 1) {
        const value = data[cursor + i]!;
        values[valueIndex] = value;
        keys[valueIndex] = code;
        codeLengths[valueIndex] = bitLength;
        if (bitLength <= CPU_FAST_LUT_BITS) {
          const shift = CPU_FAST_LUT_BITS - bitLength;
          const lutBase = code << shift;
          const lutCount = 1 << shift;
          const packed = (bitLength << 8) | value;
          for (let s = 0; s < lutCount; s += 1) {
            fastLut[lutBase | s] = packed;
          }
        }
        code += 1;
        valueIndex += 1;
      }
      cursor += count;
      code <<= 1;
    }

    const parsedTable: ParsedHuffmanTable = {
      fastLut,
      minCode,
      maxCode,
      valPtr,
      data: { counts, values, keys, codeLengths, valueCount },
    };
    if (tableClass === 0) {
      dcTables.set(tableId, parsedTable);
    } else {
      acTables.set(tableId, parsedTable);
    }
    index = cursor;
  }

  return segmentStart + length;
}

function parseQuantTables(
  data: Uint8Array,
  segmentStart: number,
  quantTables: Map<number, Float32Array<ArrayBuffer>>
): number {
  const length = (data[segmentStart]! << 8) | data[segmentStart + 1]!;
  const segmentEnd = segmentStart + length;
  let index = segmentStart + 2;

  while (index < segmentEnd) {
    const info = data[index]!;
    const precision = info >> 4;
    const tableId = info & 0x0f;
    index += 1;
    if (precision !== 0) {
      throw new TypeError('16-bit JPEG quantization tables are not supported.');
    }
    const table = new Float32Array(new ArrayBuffer(64 * 4));
    for (let i = 0; i < 64; i += 1) {
      table[i] = data[index + i]!;
    }
    quantTables.set(tableId, table);
    index += 64;
  }
  return segmentStart + length;
}

function validateSupportedSampling(parsed: ParsedJpeg): SupportedSamplingInfo {
  if (parsed.components.length !== 3) {
    throw new TypeError(`Expected 3-component YCbCr JPEG, got ${parsed.components.length}.`);
  }
  const [y, cb, cr] = parsed.components;
  if (
    y!.hSampling === 2 &&
    y!.vSampling === 2 &&
    cb!.hSampling === 1 &&
    cb!.vSampling === 1 &&
    cr!.hSampling === 1 &&
    cr!.vSampling === 1
  ) {
    return {
      sampling: '420',
      mcuPixelWidth: 16,
      mcuPixelHeight: 16,
      lumaBlocksWide: 2,
      lumaBlocksHigh: 2,
      blocksPerMcu: 6,
    };
  }
  if (
    y!.hSampling === 2 &&
    y!.vSampling === 1 &&
    cb!.hSampling === 1 &&
    cb!.vSampling === 1 &&
    cr!.hSampling === 1 &&
    cr!.vSampling === 1
  ) {
    return {
      sampling: '422',
      mcuPixelWidth: 16,
      mcuPixelHeight: 8,
      lumaBlocksWide: 2,
      lumaBlocksHigh: 1,
      blocksPerMcu: 4,
    };
  }
  if (
    y!.hSampling === 1 &&
    y!.vSampling === 1 &&
    cb!.hSampling === 1 &&
    cb!.vSampling === 1 &&
    cr!.hSampling === 1 &&
    cr!.vSampling === 1
  ) {
    return {
      sampling: '444',
      mcuPixelWidth: 8,
      mcuPixelHeight: 8,
      lumaBlocksWide: 1,
      lumaBlocksHigh: 1,
      blocksPerMcu: 3,
    };
  }
  throw new TypeError('Unsupported JPEG chroma subsampling factors.');
}

function buildMcuIndex(parsed: ParsedJpeg): {
  readonly onlyAcData: Uint8Array<ArrayBuffer>;
  readonly mcuIndex: Uint32Array<ArrayBuffer>;
} {
  const encodedStream = removeStuffedBytes(parsed.compressedData);
  const streamLen = encodedStream.length;
  const totalBits = streamLen * 8;

  const compCount = parsed.components.length;
  const compDcTables: ParsedHuffmanTable[] = [];
  const compAcTables: ParsedHuffmanTable[] = [];
  const compBlockCounts = new Int32Array(compCount);
  let maxH = 1;
  let maxV = 1;
  let blocksPerMcu = 0;
  for (let c = 0; c < compCount; c += 1) {
    const comp = parsed.components[c]!;
    if (comp.hSampling > maxH) {
      maxH = comp.hSampling;
    }
    if (comp.vSampling > maxV) {
      maxV = comp.vSampling;
    }
    const blkCnt = comp.hSampling * comp.vSampling;
    compBlockCounts[c] = blkCnt;
    blocksPerMcu += blkCnt;
    const dcT = parsed.dcTables.get(comp.dcTableId);
    if (dcT === undefined) {
      throw new Error(`Missing JPEG DC Huffman table ${comp.dcTableId}.`);
    }
    const acT = parsed.acTables.get(comp.acTableId);
    if (acT === undefined) {
      throw new Error(`Missing JPEG AC Huffman table ${comp.acTableId}.`);
    }
    compDcTables.push(dcT);
    compAcTables.push(acT);
  }

  const previousDcValues = new Int32Array(compCount);
  const expectedMcuCount = Math.max(
    1,
    Math.ceil(parsed.width / (maxH * 8)) * Math.ceil(parsed.height / (maxV * 8))
  );
  const onlyAcCapacityBytes = Math.ceil((streamLen * 8 + expectedMcuCount * blocksPerMcu * 12) / 8) + 8;
  const onlyAcBytes = new Uint8Array(new ArrayBuffer(onlyAcCapacityBytes));
  const mcuIndexWords = new Uint32Array(new ArrayBuffer((expectedMcuCount + 2) * 4));
  let mcuIndexWordCount = 0;
  let onlyAcBitCount = 0;
  let packedOffset = 0;
  let relativeOffsetsCount = 0;
  let lastAbsoluteOffset = 0;
  let offsetCounter = 0;

  // 32-bit MSB-aligned input bit reader state (zero object allocations in hot loop).
  let bytePos = 0;
  let bitBuf = 0;
  let bitCount = 0;
  let bitsRead = 0;

  // 32-bit MSB-aligned output bit writer state (outBits invariant: 0..7 after every write).
  let outBuf = 0;
  let outBits = 0;
  let outBytePos = 0;

  const writeBitsSmall = (val: number, count: number): void => {
    const mask = (1 << count) - 1;
    outBuf = (outBuf | ((val & mask) << (32 - outBits - count))) >>> 0;
    outBits += count;
    onlyAcBitCount += count;
    while (outBits >= 8) {
      onlyAcBytes[outBytePos++] = outBuf >>> 24;
      outBuf = (outBuf << 8) >>> 0;
      outBits -= 8;
    }
  };

  const appendBits = (startBit: number, count: number): void => {
    if (count <= 0) {
      return;
    }
    let pos = startBit;
    let rem = count;
    const bitInByte = pos & 7;
    if (bitInByte !== 0) {
      const lead = Math.min(8 - bitInByte, rem);
      const b = encodedStream[pos >>> 3]!;
      const extracted = (b >>> (8 - bitInByte - lead)) & ((1 << lead) - 1);
      writeBitsSmall(extracted, lead);
      pos += lead;
      rem -= lead;
    }
    let srcByte = pos >>> 3;
    if (outBits === 0) {
      const wholeBytes = rem >>> 3;
      if (wholeBytes > 0) {
        onlyAcBytes.set(encodedStream.subarray(srcByte, srcByte + wholeBytes), outBytePos);
        outBytePos += wholeBytes;
        srcByte += wholeBytes;
        const copiedBits = wholeBytes << 3;
        onlyAcBitCount += copiedBits;
        rem -= copiedBits;
      }
    } else {
      const shiftRight = outBits;
      const shiftLeft = 8 - outBits;
      let carry = outBuf >>> 24;
      while (rem >= 8) {
        const b = encodedStream[srcByte++]!;
        onlyAcBytes[outBytePos++] = carry | (b >>> shiftRight);
        carry = (b << shiftLeft) & 0xff;
        onlyAcBitCount += 8;
        rem -= 8;
      }
      outBuf = (carry << 24) >>> 0;
    }
    if (rem > 0) {
      const b = encodedStream[srcByte]!;
      const tail = b >>> (8 - rem);
      writeBitsSmall(tail, rem);
    }
  };

  const decodeSymbol = (table: ParsedHuffmanTable): number => {
    while (bitCount <= 24) {
      const b = bytePos < streamLen ? encodedStream[bytePos++]! : 0;
      bitBuf = (bitBuf | (b << (24 - bitCount))) >>> 0;
      bitCount += 8;
    }
    const fast = table.fastLut[bitBuf >>> CPU_FAST_LUT_SHIFT]!;
    if (fast >= 0) {
      const len = fast >>> 8;
      if (bitsRead + len > totalBits) {
        throw new Error('Unexpected end of JPEG Huffman stream.');
      }
      bitBuf = (bitBuf << len) >>> 0;
      bitCount -= len;
      bitsRead += len;
      return fast & 0xff;
    }
    const maxC = table.maxCode;
    for (let len = CPU_FAST_LUT_BITS + 1; len <= 16; len += 1) {
      const code = bitBuf >>> (32 - len);
      if (code <= maxC[len]!) {
        if (bitsRead + len > totalBits) {
          throw new Error('Unexpected end of JPEG Huffman stream.');
        }
        const sym = table.data.values[table.valPtr[len]! + (code - table.minCode[len]!)]!;
        bitBuf = (bitBuf << len) >>> 0;
        bitCount -= len;
        bitsRead += len;
        return sym;
      }
    }
    throw new Error('Unexpected end of JPEG Huffman stream.');
  };

  const readBitsFast = (count: number): number => {
    if (count === 0) {
      return 0;
    }
    if (bitsRead + count > totalBits) {
      throw new Error('End of JPEG bitstream reached.');
    }
    while (bitCount < count) {
      const b = bytePos < streamLen ? encodedStream[bytePos++]! : 0;
      bitBuf = (bitBuf | (b << (24 - bitCount))) >>> 0;
      bitCount += 8;
    }
    const val = bitBuf >>> (32 - count);
    bitBuf = (bitBuf << count) >>> 0;
    bitCount -= count;
    bitsRead += count;
    return val;
  };

  const skipBitsFast = (count: number): void => {
    if (count === 0) {
      return;
    }
    if (bitsRead + count > totalBits) {
      throw new Error('End of JPEG bitstream reached.');
    }
    while (bitCount < count) {
      const b = bytePos < streamLen ? encodedStream[bytePos++]! : 0;
      bitBuf = (bitBuf | (b << (24 - bitCount))) >>> 0;
      bitCount += 8;
    }
    bitBuf = (bitBuf << count) >>> 0;
    bitCount -= count;
    bitsRead += count;
  };

  try {
    outer: for (let mcu = 0; mcu < expectedMcuCount && bitsRead < totalBits; mcu += 1) {
      const currentAcOffset = onlyAcBitCount;
      if (offsetCounter % 9 === 0) {
        lastAbsoluteOffset = currentAcOffset;
        mcuIndexWords[mcuIndexWordCount++] = lastAbsoluteOffset >>> 0;
        packedOffset = 0;
        relativeOffsetsCount = 0;
      } else {
        const rel = currentAcOffset - lastAbsoluteOffset;
        packedOffset |= (rel & 0xffff) << (16 * (1 - relativeOffsetsCount));
        relativeOffsetsCount += 1;
        if (relativeOffsetsCount === 2) {
          mcuIndexWords[mcuIndexWordCount++] = packedOffset >>> 0;
          packedOffset = 0;
          relativeOffsetsCount = 0;
        }
      }
      offsetCounter += 1;

      for (let cIdx = 0; cIdx < compCount; cIdx += 1) {
        const blockCount = compBlockCounts[cIdx]!;
        const dcTable = compDcTables[cIdx]!;
        const acTable = compAcTables[cIdx]!;
        let prevDc = previousDcValues[cIdx]!;
        for (let bIdx = 0; bIdx < blockCount; bIdx += 1) {
          if (bitsRead >= totalBits) {
            previousDcValues[cIdx] = prevDc;
            break outer;
          }
          const dcLen = decodeSymbol(dcTable);
          let dcDiff = 0;
          if (dcLen !== 0) {
            const raw = readBitsFast(dcLen);
            const thresh = 1 << (dcLen - 1);
            dcDiff = raw < thresh ? raw - ((1 << dcLen) - 1) : raw;
          }
          prevDc += dcDiff;
          writeBitsSmall((prevDc + 2048) & 0x0fff, 12);

          const acStart = bitsRead;
          let coeffIdx = 0;
          while (coeffIdx < 63) {
            const acCode = decodeSymbol(acTable);
            if (acCode === 0) {
              break;
            }
            let size = acCode;
            if (acCode > 15) {
              coeffIdx += acCode >> 4;
              size = acCode & 0x0f;
              if (coeffIdx > 63) {
                break;
              }
            }
            if (size !== 0) {
              skipBitsFast(size);
            }
            coeffIdx += 1;
          }
          appendBits(acStart, bitsRead - acStart);
        }
        previousDcValues[cIdx] = prevDc;
      }
    }
  } catch {
    // Graceful stream truncation matches native jpeg_textures policy.
  }

  if (outBits > 0) {
    onlyAcBytes[outBytePos++] = outBuf >>> 24;
  }
  if (packedOffset !== 0) {
    mcuIndexWords[mcuIndexWordCount++] = packedOffset >>> 0;
  }

  const finalAcBytes = Math.max(1, Math.ceil(onlyAcBitCount / 8));
  const trimmedAc = new Uint8Array(new ArrayBuffer(finalAcBytes));
  trimmedAc.set(onlyAcBytes.subarray(0, finalAcBytes));
  const trimmedIdx = new Uint32Array(new ArrayBuffer(Math.max(1, mcuIndexWordCount) * 4));
  trimmedIdx.set(mcuIndexWords.subarray(0, mcuIndexWordCount));

  return { onlyAcData: trimmedAc, mcuIndex: trimmedIdx };
}

function removeStuffedBytes(data: Uint8Array): Uint8Array {
  const len = data.length;
  const cleaned = new Uint8Array(len);
  let out = 0;
  let i = 0;
  while (i < len) {
    const v = data[i]!;
    if (v !== 0xff) {
      cleaned[out++] = v;
      i += 1;
      continue;
    }
    const next = data[i + 1];
    if (next === 0x00) {
      cleaned[out++] = 0xff;
      i += 2;
      continue;
    }
    if (next === 0xd9) {
      break;
    }
    cleaned[out++] = v;
    i += 1;
  }
  return cleaned.subarray(0, out);
}

function requireQuantTable(parsed: ParsedJpeg, id: number): Float32Array<ArrayBuffer> {
  const t = parsed.quantTables.get(id);
  if (t === undefined) {
    throw new Error(`Missing JPEG quantization table ${id}.`);
  }
  return t;
}

function requireHuffmanTable(tables: TableSet, id: number): JpegHuffmanTableData {
  const t = tables.get(id);
  if (t === undefined) {
    throw new Error(`Missing JPEG Huffman table ${id}.`);
  }
  return t.data;
}
