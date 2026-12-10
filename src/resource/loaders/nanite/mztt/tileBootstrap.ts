/** Experimental MZTT profile using UE native root pages and ordinary untextured glass. */
export const MAGIC = 0x54545a4d;
export const VERSION = 0x00010000;
export const PROFILE = 1;
export const HEADER_WORDS = 16;
export const DIRECTORY_END = 192;
export const INLINE = 0xffffffff;
export const MAXIMUM_TILE_BYTES = 16 * 1024 * 1024;
export const Slot = {
  geometry: 0,
  instance: 1,
  material: 2,
  cluster: 4,
  page: 8,
  pack: 9,
  references: 10,
  uri: 11,
  rootBytes: 12,
  fineIndex: 13,
} as const;
export const Codec = { raw: 0, meshopt: 1 } as const;
export const Layout = { native: 1, glassPosition: 2, glassIndex: 3, mzld: 4 } as const;

// A byte slot counts bytes. Numeric slots count rows of the versioned stride.
export const STRIDES = [96, 112, 32, 240, 48, 24, 24, 16, 80, 48, 4, 1, 1, 80, 32, 1] as const;
export const SECTION_ORDER = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 14, 12, 15] as const;
const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

export interface TileBootstrap {
  readonly words: Uint32Array<ArrayBuffer>;
  readonly floats: Float32Array<ArrayBuffer>;
  readonly doubles: Float64Array<ArrayBuffer>;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly usesMeshopt: boolean;
}

/** Section offsets can be hoisted once per table traversal. The on-disk unit is bytes. */
export function sectionWord(words: Uint32Array, slot: number): number {
  return words[HEADER_WORDS + slot * 2]! >>> 2;
}

export function sectionCount(words: Uint32Array, slot: number): number {
  return words[HEADER_WORDS + slot * 2 + 1]!;
}

/** Admit the packet once at Resource input. All views borrow the same immutable bytes. */
export function admitTileBootstrap(buffer: ArrayBuffer): TileBootstrap {
  if (
    !littleEndian ||
    buffer.byteLength < DIRECTORY_END ||
    buffer.byteLength > MAXIMUM_TILE_BYTES ||
    buffer.byteLength % 16 !== 0
  ) {
    throw new RangeError('Invalid MZTT size or host byte order.');
  }
  const words = new Uint32Array(buffer);
  const floats = new Float32Array(buffer);
  const doubles = new Float64Array(buffer);
  const bytes = new Uint8Array(buffer);
  if (
    words[0] !== MAGIC ||
    words[1] !== VERSION ||
    words[2] !== buffer.byteLength ||
    words[3] !== PROFILE ||
    !Number.isFinite(doubles[2]) ||
    !Number.isFinite(doubles[3]) ||
    !Number.isFinite(doubles[4]) ||
    !Number.isFinite(doubles[5]) ||
    doubles[5]! <= 0
  ) {
    throw new RangeError('Invalid MZTT header.');
  }

  // Metadata precedes payload. A monotonic end in physical order proves non-overlap.
  let end = DIRECTORY_END;
  for (const slot of SECTION_ORDER) {
    const offset = words[HEADER_WORDS + slot * 2]!;
    const count = sectionCount(words, slot);
    if (count === 0) {
      if (offset !== 0) {
        throw new RangeError('Empty MZTT section has an offset.');
      }
      continue;
    }
    const next = offset + count * STRIDES[slot]!;
    if (offset < end || offset % 16 !== 0 || next > buffer.byteLength) {
      throw new RangeError('Invalid MZTT section range.');
    }
    end = next;
  }
  const pageCount = sectionCount(words, Slot.page);
  const clusterCount = sectionCount(words, Slot.cluster);
  const rootLength = sectionCount(words, Slot.rootBytes);
  const geometryCount = sectionCount(words, Slot.geometry);
  const materialCount = sectionCount(words, Slot.material);
  const referenceCount = sectionCount(words, Slot.references);
  const instanceCount = sectionCount(words, Slot.instance);
  const packCount = sectionCount(words, Slot.pack);
  if (!pageCount || !geometryCount || !materialCount || !instanceCount) {
    throw new RangeError('MZTT has no complete coarse draw.');
  }
  let page = sectionWord(words, Slot.page);
  let payloadEnd = 0;
  let usesMeshopt = false;
  for (let index = 0; index < pageCount; index++, page += 20) {
    const offset = words[page + 1]!;
    const stored = words[page + 2]!;
    const decoded = words[page + 3]!;
    const format = words[page + 10]!;
    const codec = format & 0xffff;
    const layout = format >>> 16;
    const alignment = layout === Layout.glassPosition ? 12 : 4;
    if (
      words[page] !== INLINE ||
      offset < payloadEnd ||
      offset % 16 !== 0 ||
      stored === 0 ||
      offset + stored > rootLength ||
      decoded === 0 ||
      decoded > MAXIMUM_TILE_BYTES ||
      decoded % alignment !== 0 ||
      codec > Codec.meshopt ||
      (codec === Codec.raw && stored !== decoded) ||
      layout < Layout.native ||
      layout > Layout.glassIndex ||
      words[page + 4] !== 0 ||
      words[page + 5] !== 0 ||
      words[page + 6]! + words[page + 7]! > clusterCount
    ) {
      throw new RangeError('Invalid MZTT root page.');
    }
    usesMeshopt ||= codec === Codec.meshopt;
    payloadEnd = offset + stored;
  }
  const pageBase = sectionWord(words, Slot.page);
  let geometry = sectionWord(words, Slot.geometry);
  for (let index = 0; index < geometryCount; index++, geometry += 24) {
    const first = words[geometry + 20]!;
    const count = words[geometry + 21]!;
    if (
      first + count > pageCount ||
      words[geometry + 22] !== count ||
      words[geometry + 23] !== 1 ||
      (count === 1 && words[pageBase + first * 20 + 10]! >>> 16 !== Layout.native) ||
      (count === 2 &&
        (words[pageBase + first * 20 + 10]! >>> 16 !== Layout.glassPosition ||
          words[pageBase + (first + 1) * 20 + 10]! >>> 16 !== Layout.glassIndex)) ||
      (count !== 1 && count !== 2)
    ) {
      throw new RangeError('Invalid MZTT geometry page span.');
    }
  }
  const refs = sectionWord(words, Slot.references);
  let instance = sectionWord(words, Slot.instance);
  for (let index = 0; index < instanceCount; index++, instance += 28) {
    const mapping = words[instance + 3]!;
    if (
      words[instance + 2]! >= geometryCount ||
      mapping >= referenceCount ||
      words[refs + mapping]! >= materialCount
    ) {
      throw new RangeError('Invalid MZTT instance references.');
    }
    for (let value = instance / 2 + 2; value < instance / 2 + 14; value++) {
      if (!Number.isFinite(doubles[value])) {
        throw new RangeError('Invalid MZTT instance transform.');
      }
    }
  }
  const uriLength = sectionCount(words, Slot.uri);
  const packBase = sectionWord(words, Slot.pack);
  for (let row = 0; row < packCount; row++) {
    const pack = packBase + row * 12;
    if (words[pack + 1] === 0 || words[pack]! + words[pack + 1]! > uriLength || words[pack + 2] === 0) {
      throw new RangeError('Invalid MZTT external package.');
    }
  }
  const fineCount = sectionCount(words, Slot.fineIndex);
  const linked = new Uint8Array(geometryCount);
  const geometryBase = sectionWord(words, Slot.geometry);
  let fine = sectionWord(words, Slot.fineIndex);
  for (let row = 0; row < fineCount; row++, fine += 20) {
    const pack = words[fine]!;
    const geometry = words[fine + 4]!;
    if (
      pack >= packCount ||
      words[fine + 1]! + words[fine + 2]! > words[packBase + pack * 12 + 2]! ||
      words[fine + 2] === 0 ||
      words[fine + 3] === 0 ||
      words[fine + 3]! > MAXIMUM_TILE_BYTES ||
      words[fine + 3]! % 4 !== 0 ||
      geometry >= geometryCount ||
      linked[geometry] !== 0 ||
      words[geometryBase + geometry * 24 + 21] !== 1 ||
      !Number.isFinite(floats[fine + 6]) ||
      !Number.isFinite(floats[fine + 7]) ||
      !Number.isFinite(floats[fine + 8]) ||
      !Number.isFinite(floats[fine + 9]) ||
      !Number.isFinite(floats[fine + 10]) ||
      floats[fine + 9]! < 0 ||
      floats[fine + 10]! < 0 ||
      words[fine + 11] !== ((Layout.mzld << 16) | Codec.meshopt)
    ) {
      throw new RangeError('Invalid MZTT fine index range.');
    }
    linked[geometry] = 1;
  }
  return { words, floats, doubles, bytes, usesMeshopt };
}
