const magic = 0x4d5a4750;
const maximumParameters = 512 * 320;

/** Lossless disk layout v2. Resource expands this once per load into the unchanged v1 GPU installation ABI.
 * Cluster words use changed-column masks and signed deltas; only non-self vertex addresses are stored.
 * The fixed header and per-chunk SHA/CRC descriptors remain byte-identical apart from version/payload length.
 */
export function packMeshoptGpuMetadata(bytes: ArrayBuffer): ArrayBuffer {
  const header = _header(bytes);
  const words = header.words;
  if (words[1] !== 1 || words[15] !== 0 || words.length !== 32 + header.parameters + header.chunks * 13) {
    throw new TypeError('Compact metadata requires an exact v1 layout.');
  }
  if (header.parameters === 0) {
    return bytes;
  }
  const vertices = words[6]!;
  const clusters = words[8]!;
  const writer = new ByteWriter(header.parameters * 5 + clusters * 8 + Math.ceil(vertices / 8));
  const previous = new Uint32Array(64);
  for (let cluster = 0; cluster < clusters; cluster++) {
    const masks = writer.reserve(8);
    let low = 0;
    let high = 0;
    for (let word = 0; word < 64; word++) {
      const value = words[32 + cluster * 64 + word]!;
      const delta = (value - previous[word]!) | 0;
      if (delta !== 0) {
        if (word < 32) {
          low |= 1 << word;
        } else {
          high |= 1 << (word - 32);
        }
        writer.uint(((delta << 1) ^ (delta >> 31)) >>> 0);
      }
      previous[word] = value;
    }
    writer.view.setUint32(masks, low >>> 0, true);
    writer.view.setUint32(masks + 4, high >>> 0, true);
  }
  const bitmap = writer.reserve(Math.ceil(vertices / 8));
  const base = words[4]!;
  const table = 32 + clusters * 64;
  let previousTarget = base;
  let references = 0;
  for (let vertex = 0; vertex < vertices; vertex++) {
    const address = words[table + vertex]!;
    if (address !== base + vertex) {
      writer.bytes[bitmap + (vertex >>> 3)]! |= 1 << (vertex & 7);
      const delta = (address - previousTarget) | 0;
      writer.uint(((delta << 1) ^ (delta >> 31)) >>> 0);
      previousTarget = address;
      references++;
    }
  }
  if (references !== words[9]) {
    throw new TypeError('Compact metadata reference count differs from v1.');
  }
  const aligned = Math.ceil(writer.offset / 4) * 4;
  // Tiny/irregular pages can legitimately encode larger; retain their exact v1 representation.
  if (128 + aligned + header.chunks * 52 >= bytes.byteLength) {
    return bytes;
  }
  const output = new ArrayBuffer(128 + aligned + header.chunks * 52);
  const result = new Uint32Array(output);
  result.set(words.subarray(0, 32));
  result[1] = 2;
  result[15] = writer.offset;
  new Uint8Array(output, 128, writer.offset).set(writer.bytes.subarray(0, writer.offset));
  result.set(words.subarray(32 + header.parameters), 32 + aligned / 4);
  return output;
}

/** Admit unknown compact disk bytes and reconstruct exact v1 storage, never raw geometry.
 * Size/varint bounds protect the binary input boundary; this function is not called by frame preparation.
 */
export function expandMeshoptGpuMetadata(bytes: ArrayBuffer): ArrayBuffer {
  const header = _header(bytes);
  const words = header.words;
  if (words[1] === 1) {
    return bytes;
  }
  const payloadBytes = words[15]!;
  const aligned = Math.ceil(payloadBytes / 4) * 4;
  if (words[1] !== 2 || bytes.byteLength !== 128 + aligned + header.chunks * 52) {
    throw new TypeError('Invalid compact metadata payload extent.');
  }
  const output = new ArrayBuffer((32 + header.parameters + header.chunks * 13) * 4);
  const result = new Uint32Array(output);
  result.set(words.subarray(0, 32));
  result[1] = 1;
  result[15] = 0;
  const reader = new ByteReader(new Uint8Array(bytes, 128, payloadBytes));
  const previous = new Uint32Array(64);
  const clusters = words[8]!;
  const vertices = words[6]!;
  for (let cluster = 0; cluster < clusters; cluster++) {
    const masks = reader.reserve(8);
    const low = reader.view.getUint32(masks, true);
    const high = reader.view.getUint32(masks + 4, true);
    for (let word = 0; word < 64; word++) {
      const changed = word < 32 ? (low >>> word) & 1 : (high >>> (word - 32)) & 1;
      if (changed !== 0) {
        const zigzag = reader.uint();
        previous[word] = (previous[word]! + ((zigzag >>> 1) ^ -(zigzag & 1))) >>> 0;
      }
      result[32 + cluster * 64 + word] = previous[word]!;
    }
  }
  if (header.parameters !== 0) {
    const bitmap = reader.reserve(Math.ceil(vertices / 8));
    const base = words[4]!;
    const table = 32 + clusters * 64;
    let previousTarget = base;
    let references = 0;
    for (let vertex = 0; vertex < vertices; vertex++) {
      let address = base + vertex;
      if ((reader.bytes[bitmap + (vertex >>> 3)]! & (1 << (vertex & 7))) !== 0) {
        const zigzag = reader.uint();
        address = (previousTarget + ((zigzag >>> 1) ^ -(zigzag & 1))) >>> 0;
        previousTarget = address;
        references++;
      }
      result[table + vertex] = address;
    }
    if (references !== words[9]) {
      throw new TypeError('Invalid compact metadata reference count.');
    }
  }
  if (reader.offset !== payloadBytes) {
    throw new TypeError('Unexpected compact metadata trailing bytes.');
  }
  const inputBytes = new Uint8Array(bytes);
  for (let index = payloadBytes; index < aligned; index++) {
    if (inputBytes[128 + index] !== 0) {
      throw new TypeError('Invalid compact metadata padding.');
    }
  }
  result.set(words.subarray(32 + aligned / 4), 32 + header.parameters);
  return output;
}

/** @private Bound all allocation sizes before interpreting variable-width disk fields. */
function _header(bytes: ArrayBuffer) {
  if (bytes.byteLength < 128 || bytes.byteLength > 1048576 || bytes.byteLength % 4 !== 0) {
    throw new TypeError('Invalid compact metadata size.');
  }
  const words = new Uint32Array(bytes);
  const parameters = words[10]!;
  const chunks = words[11]!;
  if (words[0] !== magic || words[2]! > 2 || parameters > maximumParameters || chunks < 1 || chunks > 2048) {
    throw new TypeError('Invalid compact metadata header.');
  }
  if (
    (words[2] === 0 && (words[8]! < 1 || words[8]! > 512 || parameters !== words[8]! * 64 + words[6]!)) ||
    (words[2] !== 0 && (parameters !== 0 || words[8] !== 0)) ||
    words[9]! > words[6]!
  ) {
    throw new TypeError('Invalid compact metadata parameter layout.');
  }
  return { words, parameters, chunks };
}

class ByteWriter {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly view: DataView<ArrayBuffer>;
  offset = 0;
  constructor(size: number) {
    this.bytes = new Uint8Array(size);
    this.view = new DataView(this.bytes.buffer);
  }
  reserve(bytes: number): number {
    const offset = this.offset;
    this.offset += bytes;
    return offset;
  }
  uint(value: number): void {
    while (value >= 128) {
      this.bytes[this.offset++] = (value & 127) | 128;
      value >>>= 7;
    }
    this.bytes[this.offset++] = value;
  }
}

class ByteReader {
  readonly view: DataView<ArrayBuffer>;
  offset = 0;
  constructor(readonly bytes: Uint8Array<ArrayBuffer>) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  reserve(bytes: number): number {
    const offset = this.offset;
    if (offset + bytes > this.bytes.byteLength) {
      throw new TypeError('Truncated compact metadata.');
    }
    this.offset += bytes;
    return offset;
  }
  uint(): number {
    let value = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      if (this.offset === this.bytes.byteLength) {
        throw new TypeError('Truncated compact metadata varint.');
      }
      const byte = this.bytes[this.offset++]!;
      if (shift === 28 && byte > 15) {
        throw new TypeError('Overflowed compact metadata varint.');
      }
      value |= (byte & 127) << shift;
      if (byte < 128) {
        return value >>> 0;
      }
    }
    throw new TypeError('Invalid compact metadata varint.');
  }
}
