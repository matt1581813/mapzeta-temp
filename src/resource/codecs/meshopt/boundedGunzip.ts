interface HuffmanTable {
  readonly width: number;
  readonly mask: number;
  readonly symbols: Uint16Array;
}

const crcTable = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let value = i;
  for (let bit = 0; bit < 8; bit++) {
    value = (value >>> 1) ^ ((value & 1) !== 0 ? 0xedb88320 : 0);
  }
  crcTable[i] = value;
}

function crc32(bytes: Uint8Array, end: number): number {
  let crc = 0xffffffff;
  for (let i = 0; i < end; i++) {
    crc = crcTable[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return ~crc >>> 0;
}

function invalidGzip(): never {
  throw new TypeError('Invalid gzip data.');
}

function lengthMismatch(): never {
  throw new RangeError('GPU metadata decompressed length mismatch.');
}

function buildAlphabet(lengths: Uint8Array, kind: 'lengths' | 'literal' | 'distance'): HuffmanTable {
  const counts = new Uint16Array(16);
  const next = new Uint16Array(16);
  let width = 0;
  for (let i = 0; i < lengths.length; i++) {
    const bitLength = lengths[i]!;
    if (bitLength !== 0) {
      counts[bitLength] = counts[bitLength]! + 1;
      if (bitLength > width) {
        width = bitLength;
      }
    }
  }
  if (width === 0) {
    if (kind === 'distance') {
      return { width: 0, mask: 0, symbols: new Uint16Array(1) };
    }
    invalidGzip();
  }
  let left = 1;
  let code = 0;
  for (let bitLength = 1; bitLength <= width; bitLength++) {
    left = (left << 1) - counts[bitLength]!;
    if (left < 0) {
      invalidGzip();
    }
    code = (code + counts[bitLength - 1]!) << 1;
    next[bitLength] = code;
  }
  if (left !== 0 && (kind === 'lengths' || width !== 1)) {
    invalidGzip();
  }
  const symbols = new Uint16Array(1 << width);
  for (let symbol = 0; symbol < lengths.length; symbol++) {
    const size = lengths[symbol]!;
    if (size === 0) {
      continue;
    }
    let bits = next[size]!;
    next[size] = bits + 1;
    let reversed = 0;
    for (let n = 0; n < size; n++) {
      reversed = (reversed << 1) | (bits & 1);
      bits >>>= 1;
    }
    const entry = (symbol << 4) | size;
    const step = 1 << size;
    for (let i = reversed; i < symbols.length; i += step) {
      symbols[i] = entry;
    }
  }
  return { width, mask: symbols.length - 1, symbols };
}

const fixedLengths = new Uint8Array(288);
fixedLengths.fill(8, 0, 144);
fixedLengths.fill(9, 144, 256);
fixedLengths.fill(7, 256, 280);
fixedLengths.fill(8, 280);

const fixedLiteral = buildAlphabet(fixedLengths, 'literal');
const fixedDistance = buildAlphabet(new Uint8Array(32).fill(5), 'distance');

const codeLengthOrder = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15] as const;
const baseLength = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195,
  227, 258,
] as const;
const extraLength = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
] as const;
const baseDistance = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097,
  6145, 8193, 12289, 16385, 24577,
] as const;

/**
 * Decode one RFC 1952 single-member gzip block directly into a caller-bounded buffer.
 * Expansion is strictly bounded by RFC 1951 and the admitted output byteLength.
 */
export function decodeBoundedGzip(bytes: Uint8Array, byteLength: number, signal?: AbortSignal): ArrayBuffer {
  signal?.throwIfAborted();
  const end = bytes.length - 8;
  const flags = bytes[3] ?? 0;
  if (end < 10 || bytes[0] !== 31 || bytes[1] !== 139 || bytes[2] !== 8 || (flags & 224) !== 0) {
    invalidGzip();
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let header = 10;
  if ((flags & 4) !== 0) {
    if (header + 2 > end) {
      invalidGzip();
    }
    header += 2 + view.getUint16(header, true);
  }
  for (const flag of [8, 16]) {
    if ((flags & flag) !== 0) {
      while (header < end && bytes[header] !== 0) {
        header++;
      }
      if (header >= end) {
        invalidGzip();
      }
      header++;
    }
  }
  if ((flags & 2) !== 0) {
    if (header + 2 > end || (crc32(bytes, header) & 0xffff) !== view.getUint16(header, true)) {
      invalidGzip();
    }
    header += 2;
  }
  if (header >= end) {
    invalidGzip();
  }

  // Lookahead may inspect trailer bytes, but consuming even one trailer bit is invalid.
  let bit = header * 8;
  const limit = end * 8;

  function readBits(count: number): number {
    const position = bit >>> 3;
    const word =
      (bytes[position]! | (bytes[position + 1]! << 8) | (bytes[position + 2]! << 16)) >>> (bit & 7);
    bit += count;
    if (bit > limit) {
      invalidGzip();
    }
    return word & ((1 << count) - 1);
  }

  function readSymbol(table: HuffmanTable): number {
    const position = bit >>> 3;
    const word =
      (bytes[position]! | (bytes[position + 1]! << 8) | (bytes[position + 2]! << 16)) >>> (bit & 7);
    const entry = table.symbols[word & table.mask]!;
    if (entry === 0) {
      invalidGzip();
    }
    bit += entry & 15;
    if (bit > limit) {
      invalidGzip();
    }
    return entry >>> 4;
  }

  const output = new Uint8Array(byteLength);
  let written = 0;
  let isLastBlock = 0;
  do {
    isLastBlock = readBits(1);
    const blockType = readBits(2);
    if (blockType === 0) {
      bit = Math.ceil(bit / 8) * 8;
      const length = readBits(16);
      const inverse = readBits(16);
      if ((length ^ inverse) !== 0xffff || bit + length * 8 > limit) {
        invalidGzip();
      }
      if (written + length > byteLength) {
        lengthMismatch();
      }
      const byteStart = bit / 8;
      output.set(bytes.subarray(byteStart, byteStart + length), written);
      written += length;
      bit += length * 8;
      continue;
    }
    if (blockType === 3) {
      invalidGzip();
    }
    let literals = fixedLiteral;
    let distances = fixedDistance;
    if (blockType === 2) {
      const literalCount = 257 + readBits(5);
      const distanceCount = 1 + readBits(5);
      const codeLengthCount = 4 + readBits(4);
      if (literalCount > 286 || distanceCount > 30) {
        invalidGzip();
      }
      const codeLengths = new Uint8Array(19);
      for (let i = 0; i < codeLengthCount; i++) {
        codeLengths[codeLengthOrder[i]!] = readBits(3);
      }
      const codeLengthTable = buildAlphabet(codeLengths, 'lengths');
      const allLengths = new Uint8Array(literalCount + distanceCount);
      for (let i = 0; i < allLengths.length;) {
        const value = readSymbol(codeLengthTable);
        if (value < 16) {
          allLengths[i++] = value;
          continue;
        }
        if (value === 16 && i === 0) {
          invalidGzip();
        }
        const repeat = value === 16 ? readBits(2) + 3 : value === 17 ? readBits(3) + 3 : readBits(7) + 11;
        if (i + repeat > allLengths.length) {
          invalidGzip();
        }
        if (value === 16) {
          allLengths.fill(allLengths[i - 1]!, i, i + repeat);
        }
        i += repeat;
      }
      if (allLengths[256] === 0) {
        invalidGzip();
      }
      literals = buildAlphabet(allLengths.subarray(0, literalCount), 'literal');
      distances = buildAlphabet(allLengths.subarray(literalCount), 'distance');
    }

    for (;;) {
      const symbol = readSymbol(literals);
      if (symbol < 256) {
        if (written === byteLength) {
          lengthMismatch();
        }
        output[written++] = symbol;
        continue;
      }
      if (symbol === 256) {
        break;
      }
      if (symbol > 285) {
        invalidGzip();
      }
      const lengthIndex = symbol - 257;
      const length = baseLength[lengthIndex]! + readBits(extraLength[lengthIndex]!);
      const distanceCode = readSymbol(distances);
      if (distanceCode > 29) {
        invalidGzip();
      }
      const extraDistBits = distanceCode < 4 ? 0 : (distanceCode >>> 1) - 1;
      const distance = baseDistance[distanceCode]! + readBits(extraDistBits);
      if (distance > written) {
        invalidGzip();
      }
      if (written + length > byteLength) {
        lengthMismatch();
      }
      if (distance === 1) {
        output.fill(output[written - 1]!, written, written + length);
        written += length;
        continue;
      }
      if (length >= 16 && distance >= length) {
        output.copyWithin(written, written - distance, written - distance + length);
        written += length;
        continue;
      }
      for (let i = 0; i < length; i++) {
        output[written] = output[written - distance]!;
        written++;
      }
    }
  } while (isLastBlock === 0);

  if (
    Math.ceil(bit / 8) !== end ||
    view.getUint32(end + 4, true) !== written >>> 0 ||
    crc32(output, written) !== view.getUint32(end, true)
  ) {
    invalidGzip();
  }
  if (written !== byteLength) {
    lengthMismatch();
  }
  signal?.throwIfAborted();
  return output.buffer;
}
