import { MeshoptDecoder } from '../../codecs/meshopt/meshopt_decoder.mjs';
import { loadNativeBlock } from '../../loaders/nanite/loadNativeRoot.js';
import { loadNativePreparedBlock } from '../../loaders/nanite/loadPreparedRootBatch.js';
import { NativeRootCatalog } from '../../loaders/nanite/NativeRootCatalog.js';
import type { MzftReader } from '../../loaders/nanite/mztt/MzftReader.js';
import { readNativeLodBinaryDirectory } from '../../../shared/nanite/NativeLodBinaryDirectory.js';
import {
  nativeLodClusterCount,
  nativeLodClusterStride,
  readNativeLodDirectory,
} from '../../../shared/nanite/NativeLodDirectory.js';
import type { NativeLodDirectory } from '../../../shared/nanite/NativeLodDirectory.js';
import type { DecodedFeaturePage, FractureMzttFeatureRequest } from '../../../shared/nanite/NativeStream.js';

const NONE = 0xffffffff;
const MAX_CACHED_TILES = 16;
const MAX_CACHED_CATALOGS = 16;
const FULL_LEAF_FLAG = 4;

interface ParsedMzttHeader {
  readonly url: string;
  readonly headerWords: Uint32Array;
  readonly rootBytesOffset: number;
  readonly geomFirstPage: Uint32Array;
  readonly geomInlinePageCount: Uint32Array;
  readonly pageRowOffset: Uint32Array;
  readonly pageRowStored: Uint32Array;
  readonly pageRowDecoded: Uint32Array;
  readonly pageRowFormat: Uint32Array;
  readonly fineRowByGeometry: Map<number, number>;
}

interface ExtractedFeatureMesh {
  readonly positions: Float32Array<ArrayBuffer>;
  readonly indices: Uint32Array<ArrayBuffer>;
  readonly extractMs: number;
}

function popcount32(v: number): number {
  let x = v >>> 0;
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24) & 0xff;
}

async function fetchRange(
  url: string,
  offset: number,
  length: number,
  signal: AbortSignal
): Promise<Uint8Array<ArrayBuffer>> {
  const response = await fetch(url, {
    headers: { Range: `bytes=${offset}-${offset + length - 1}` },
    signal,
  });
  if (response.status !== 206 && response.status !== 200) {
    throw new Error(`Range fetch failed (${response.status}) for ${url}`);
  }
  const buf = await response.arrayBuffer();
  if (response.status === 200) {
    return new Uint8Array(buf.slice(offset, offset + length));
  }
  if (buf.byteLength !== length) {
    throw new RangeError(`Truncated range read for ${url}: got ${buf.byteLength}, expected ${length}.`);
  }
  return new Uint8Array(buf);
}

interface DecodedPageCluster {
  readonly vertices: number;
  readonly tris: number;
  readonly stripAddr: number;
  readonly indexAddr: number;
  readonly refPrefixes: number;
  readonly newPrefixes: number;
  readonly positions: Float32Array;
}

interface DecodedNativePage {
  readonly sourceWords: Uint32Array;
  readonly clusters: readonly DecodedPageCluster[];
}

/**
 * Streaming per-page CPU port of UE5.9 NaniteTranscode.usf (nativePageDecode.wgsl).
 * Decodes arbitrarily many dependency-ordered pages without concatenating buffers or hitting the 512-cluster root cap.
 */
function decodeNativePagesStreaming(
  orderedInputs: readonly {
    readonly pageIndex: number;
    readonly bytes: ArrayBuffer;
    readonly dependencies: readonly number[];
  }[],
  targetsByPageCluster: ReadonlyMap<string, ClusterFeatureFilter | null>
): { readonly positions: Float32Array<ArrayBuffer>; readonly indices: Uint32Array<ArrayBuffer> } {
  const zigzag = (v: number): number => (v >>> 1) ^ -(v & 1);
  const decodedPages = new Map<number, DecodedNativePage>();

  const outPositions: number[] = [];
  const outIndices: number[] = [];

  for (const input of orderedInputs) {
    const rawBuf = input.bytes;
    const paddedLen = Math.ceil(rawBuf.byteLength / 4) * 4;
    const buf =
      paddedLen === rawBuf.byteLength
        ? rawBuf
        : (() => {
            const copy = new ArrayBuffer(paddedLen);
            new Uint8Array(copy).set(new Uint8Array(rawBuf));
            return copy;
          })();
    const bytes = new Uint8Array(buf);
    const view = new DataView(buf);
    const sourceWords = new Uint32Array(buf);
    if (view.getUint16(0, true) !== 0x464e) {
      throw new RangeError('Invalid native fixup magic.');
    }
    const data =
      24 +
      view.getUint16(2, true) * 16 +
      view.getUint16(4, true) * 12 +
      view.getUint32(12, true) * 10 +
      view.getUint32(16, true) * 4 +
      view.getUint16(8, true) * 2 +
      view.getUint32(20, true);
    const count = view.getUint32(data, true);
    const totalRefs = view.getUint32(data + 8, true);
    const stripTableBase = data + view.getUint32(data + 12, true);
    const maskTableBase = data + view.getUint32(data + 16, true);
    const raw = data + 20 + count * 40;

    interface RefLink {
      readonly dstCluster: number;
      readonly dstVertex: number;
      readonly targetPageId: number;
      readonly targetCluster: number;
      readonly targetVertex: number;
    }

    const clusters: DecodedPageCluster[] = new Array(count);
    const refLinks: RefLink[] = [];
    const resolvedFlags: Uint8Array[] = new Array(count);

    // Pass 1: decode every non-reference vertex for every cluster on this page and record ref edges.
    for (let local = 0; local < count; local++) {
      const readWord = (i: number): number =>
        view.getUint32(raw + 16 + Math.floor(i / 4) * count * 16 + local * 16 + (i & 3) * 4, true);
      const readDisk = (i: number): number => view.getUint32(data + 20 + local * 40 + i * 4, true);

      const w0 = readWord(0);
      const w1 = readWord(1);
      const ox = readWord(4) | 0;
      const oy = readWord(5) | 0;
      const oz = readWord(6) | 0;
      const w7 = readWord(7);
      const vertices = w0 & 16383;
      const tris = w1 & 255;
      const precision = ((w7 >>> 3) & 63) - 20;
      const bx = (w7 >>> 9) & 31;
      const by = (w7 >>> 14) & 31;
      const bz = (w7 >>> 19) & 31;
      const posBytes = Math.ceil(Math.max(bx, by, bz) / 8);
      const scale = 2 ** -precision * 0.01;
      const maskX = bx > 0 ? ((1 << bx) - 1) >>> 0 : 0;
      const maskY = by > 0 ? ((1 << by) - 1) >>> 0 : 0;
      const maskZ = bz > 0 ? ((1 << bz) - 1) >>> 0 : 0;
      const biasX = bx > 0 ? (1 << bx) >>> 1 : 0;
      const biasY = by > 0 ? (1 << by) >>> 1 : 0;
      const biasZ = bz > 0 ? (1 << bz) >>> 1 : 0;

      const d1 = readDisk(1);
      const d2 = readDisk(2);
      const d3 = readDisk(3);
      const d4 = readDisk(4);
      const d5 = readDisk(5);
      const d6 = readDisk(6);
      const d7 = readDisk(7);
      const d8 = readDisk(8);
      const d9 = readDisk(9);

      const low = data + d4;
      const mid = data + d5;
      const high = data + d6;
      const maskOff = maskTableBase + local * 32;

      const pos = new Float32Array(vertices * 3);
      const resolved = new Uint8Array(vertices);
      const references: number[] = [];

      let nr = 0;
      let accX = 0;
      let accY = 0;
      let accZ = 0;
      for (let v = 0; v < vertices; v++) {
        const isRef = (view.getUint32(maskOff + (v >>> 5) * 4, true) >>> (v & 31)) & 1;
        if (isRef !== 0) {
          references.push(v);
          continue;
        }
        if (posBytes > 0) {
          let vx = bytes[low + nr * 3]!;
          let vy = bytes[low + nr * 3 + 1]!;
          let vz = bytes[low + nr * 3 + 2]!;
          if (posBytes >= 2) {
            vx |= bytes[mid + nr * 3]! << 8;
            vy |= bytes[mid + nr * 3 + 1]! << 8;
            vz |= bytes[mid + nr * 3 + 2]! << 8;
          }
          if (posBytes >= 3) {
            vx |= bytes[high + nr * 3]! << 16;
            vy |= bytes[high + nr * 3 + 1]! << 16;
            vz |= bytes[high + nr * 3 + 2]! << 16;
          }
          accX = (accX + zigzag(vx)) | 0;
          accY = (accY + zigzag(vy)) | 0;
          accZ = (accZ + zigzag(vz)) | 0;
        }
        const qx = bx > 0 ? ((accX + biasX) & maskX) >>> 0 : 0;
        const qy = by > 0 ? ((accY + biasY) & maskY) >>> 0 : 0;
        const qz = bz > 0 ? ((accZ + biasZ) & maskZ) >>> 0 : 0;
        pos[v * 3] = (ox + qx) * scale;
        pos[v * 3 + 1] = (oy + qy) * scale;
        pos[v * 3 + 2] = (oz + qz) * scale;
        resolved[v] = 1;
        nr++;
      }

      let previous = 0;
      const refCount = Math.min(d7, references.length);
      for (let r = 0; r < refCount; r++) {
        const mapIndex = bytes[data + d3 + r]!;
        const mapping = view.getUint32(data + d2 + mapIndex * 4, true);
        const dependency = mapping >>> 8;
        const targetPageId = dependency === 0 ? input.pageIndex : input.dependencies[dependency - 1]!;
        const targetCluster = mapping & 255;
        const delta = bytes[data + d3 + totalRefs + r]!;
        previous += zigzag(delta);
        const targetVertex = previous & 255;
        refLinks.push({
          dstCluster: local,
          dstVertex: references[r]!,
          targetPageId,
          targetCluster,
          targetVertex,
        });
      }

      clusters[local] = {
        vertices,
        tris,
        stripAddr: stripTableBase + local * 48,
        indexAddr: data + d1,
        refPrefixes: d8,
        newPrefixes: d9,
        positions: pos,
      };
      resolvedFlags[local] = resolved;
    }

    // Pass 2: iteratively resolve intra-page and cross-page reference vertices (acyclic DAG).
    let remaining = refLinks;
    let guard = 16;
    while (remaining.length > 0 && guard-- > 0) {
      const next: RefLink[] = [];
      for (const link of remaining) {
        const dstPos = clusters[link.dstCluster]!.positions;
        if (link.targetPageId === input.pageIndex) {
          if (resolvedFlags[link.targetCluster]?.[link.targetVertex] === 1) {
            const srcPos = clusters[link.targetCluster]!.positions;
            dstPos[link.dstVertex * 3] = srcPos[link.targetVertex * 3]!;
            dstPos[link.dstVertex * 3 + 1] = srcPos[link.targetVertex * 3 + 1]!;
            dstPos[link.dstVertex * 3 + 2] = srcPos[link.targetVertex * 3 + 2]!;
            resolvedFlags[link.dstCluster]![link.dstVertex] = 1;
          } else {
            next.push(link);
          }
        } else {
          const depPage = decodedPages.get(link.targetPageId);
          const srcCluster = depPage?.clusters[link.targetCluster];
          if (srcCluster !== undefined && link.targetVertex < srcCluster.vertices) {
            const srcPos = srcCluster.positions;
            dstPos[link.dstVertex * 3] = srcPos[link.targetVertex * 3]!;
            dstPos[link.dstVertex * 3 + 1] = srcPos[link.targetVertex * 3 + 1]!;
            dstPos[link.dstVertex * 3 + 2] = srcPos[link.targetVertex * 3 + 2]!;
            resolvedFlags[link.dstCluster]![link.dstVertex] = 1;
          }
        }
      }
      if (next.length === remaining.length) {
        break;
      }
      remaining = next;
    }

    decodedPages.set(input.pageIndex, { sourceWords, clusters });

    // Pass 3: emit filtered feature triangles for any target clusters on this page.
    for (let local = 0; local < count; local++) {
      const key = `${input.pageIndex}:${local}`;
      if (!targetsByPageCluster.has(key)) {
        continue;
      }
      const filter = targetsByPageCluster.get(key) ?? null;
      const cl = clusters[local]!;
      const remap = new Map<number, number>();
      const emitVertex = (lv: number): number => {
        let outId = remap.get(lv);
        if (outId === undefined) {
          outId = outPositions.length / 3;
          outPositions.push(cl.positions[lv * 3]!, cl.positions[lv * 3 + 1]!, cl.positions[lv * 3 + 2]!);
          remap.set(lv, outId);
        }
        return outId;
      };
      for (let t = 0; t < cl.tris; t++) {
        const [lv0, lv1, lv2] = decodeStripTriangle(
          sourceWords,
          cl.stripAddr,
          cl.indexAddr,
          cl.refPrefixes,
          cl.newPrefixes,
          t
        );
        if (filter !== null && filter.mode !== 0) {
          const idx = filter.mode === 1 ? t : lv0;
          if (idx >= filter.elemCount) {
            continue;
          }
          const posOff = filter.base + idx * filter.widthBytes;
          if (posOff + filter.widthBytes > filter.dataView.byteLength) {
            continue;
          }
          const val =
            filter.widthBytes === 1
              ? filter.dataView.getUint8(posOff)
              : filter.widthBytes === 2
                ? filter.dataView.getUint16(posOff, true)
                : filter.dataView.getUint32(posOff, true);
          if (val !== filter.localId || val === filter.emptySentinel) {
            continue;
          }
        }
        outIndices.push(emitVertex(lv0), emitVertex(lv1), emitVertex(lv2));
      }
    }
  }

  const posBuf = new Float32Array(new ArrayBuffer(outPositions.length * 4));
  posBuf.set(outPositions);
  const idxBuf = new Uint32Array(new ArrayBuffer(outIndices.length * 4));
  idxBuf.set(outIndices);
  return { positions: posBuf, indices: idxBuf };
}

/** Exact CPU port of UE5.9 NaniteTranscode.usf strip(triangle) matching nativePageDecode.wgsl bit-for-bit. */
function decodeStripTriangle(
  sourceWords: Uint32Array,
  stripAddr: number,
  indexAddr: number,
  refPrefixes: number,
  newPrefixes: number,
  triangle: number
): readonly [number, number, number] {
  const wordAt = (address: number): number => {
    const idx = address >>> 2;
    const shift = (address & 3) * 8;
    const lo = sourceWords[idx] ?? 0;
    if (shift === 0) {
      return lo >>> 0;
    }
    const hi = sourceWords[idx + 1] ?? 0;
    return ((lo >>> shift) | (hi << (32 - shift))) >>> 0;
  };
  const bit = (value: number, index: number): number => -(((value >>> (index & 31)) & 1) | 0);
  const indexBits = (offset: number): number => {
    const address = (indexAddr + (offset >> 5) * 4) >>> 0;
    const shift = offset & 31;
    const lo = wordAt(address);
    if (shift === 0) {
      return lo;
    }
    return ((lo >>> shift) | (wordAt((address + 4) >>> 0) << (32 - shift))) >>> 0;
  };

  const dword = triangle >>> 5;
  const b = triangle & 31;
  const base = stripAddr + dword * 12;
  const s = wordAt(base);
  const l = wordAt(base + 4);
  const w = wordAt(base + 8);
  const sl = (s & l) >>> 0;
  const heads = ((sl | ~s) & w) >>> 0;
  const before = b === 0 ? 0 : ((1 << b) - 1) >>> 0;
  let refBefore = 0;
  let newBefore = 0;
  if (dword !== 0) {
    refBefore = (refPrefixes >>> ((dword - 1) * 10)) & 1023;
    newBefore = (newPrefixes >>> ((dword - 1) * 10)) & 1023;
  }
  const refs = (refBefore + popcount32(sl & before) * 2 + popcount32(w & before)) >>> 0;
  const news = (newBefore + popcount32(s & before) * 2 + b - (refs - refBefore)) >>> 0;
  const start = bit(s, b);
  const left = bit(l, b);
  const reference = bit(w, b);
  const previous = (news - 1) >>> 0;
  let data = indexBits(((refs | 0) + ~start) * 5);
  let rx = 0;
  let ry = 0;
  let rz = 0;
  if (start !== 0) {
    const minus = (left << 1) + reference;
    let next = news;
    if (minus <= -1) {
      rx = (previous - (data & 31)) >>> 0;
      data >>>= 5;
    } else {
      rx = next;
      next = (next + 1) >>> 0;
    }
    if (minus <= -2) {
      ry = (previous - (data & 31)) >>> 0;
      data >>>= 5;
    } else {
      ry = next;
      next = (next + 1) >>> 0;
    }
    if (minus <= -3) {
      rz = (previous - (data & 31)) >>> 0;
    } else {
      rz = next;
    }
  } else {
    const prev = (b - 1) >>> 0;
    const prevStart = bit(s, prev);
    const prevHead = bit(heads, prev);
    const prevNew = prevStart & (3 - ((((l >>> prev) & 1) * 2) | ((w >>> prev) & 1)));
    ry = ((previous | 0) + (prevHead & (prevNew - (data & 31)))) >>> 0;
    rz = ((news | 0) + (reference & (-1 - ((data >>> 5) & 31)))) >>> 0;
    const search = ((s | (l ^ (left >>> 0))) & before) >>> 0;
    const found = (31 - Math.clz32(search)) >>> 0;
    const foundStart = bit(s, found);
    const foundBefore = found === 0 ? 0 : ((1 << found) - 1) >>> 0;
    const foundRefs = (refBefore + popcount32(sl & foundBefore) * 2 + popcount32(w & foundBefore)) >>> 0;
    const foundNews = (newBefore + popcount32(s & foundBefore) * 2 + found - (foundRefs - refBefore)) >>> 0;
    const foundCount = (((l >>> found) & 1) * 2 + ((w >>> found) & 1)) >>> 0;
    const readOffset = foundStart !== 0 ? left : 1;
    const foundIndex = (foundNews - 1 - (indexBits(((foundRefs | 0) - readOffset) * 5) & 31)) >>> 0;
    const condition = foundStart !== 0 ? (foundCount | 0) >= 1 - left : bit(heads, (found - 1) >>> 0) !== 0;
    const foundNew = (foundNews | 0) + (foundStart !== 0 ? left & (foundCount === 0 ? 1 : 0) : -1);
    rx = condition ? foundIndex : foundNew >>> 0;
    if (left !== 0) {
      const tmp = ry;
      ry = rz;
      rz = tmp;
    }
  }
  if (ry < Math.min(rx, rz)) {
    return [ry, rz, rx];
  }
  if (rz < Math.min(rx, ry)) {
    return [rz, rx, ry];
  }
  return [rx, ry, rz];
}

interface ClusterFeatureFilter {
  readonly mode: 0 | 1 | 2;
  readonly localId: number;
  readonly base: number;
  readonly elemCount: number;
  readonly widthBytes: 1 | 2 | 4;
  readonly emptySentinel: number;
  readonly dataView: DataView;
}

/** Parse one decoded MZFT page and return matching cluster filters for the requested localId. */
function findMatchingClustersInMzftPage(
  page: DecodedFeaturePage,
  targetLocalId: number,
  allowedClusters?: ReadonlySet<number>
): Map<number, ClusterFeatureFilter> {
  const matches = new Map<number, ClusterFeatureFilter>();
  if (page.bytes === undefined) {
    if (page.constantLocalId === targetLocalId && allowedClusters !== undefined) {
      const emptyDv = new DataView(new ArrayBuffer(0));
      for (const cid of allowedClusters) {
        matches.set(cid, {
          mode: 0,
          localId: targetLocalId,
          base: targetLocalId,
          elemCount: 0,
          widthBytes: 4,
          emptySentinel: NONE,
          dataView: emptyDv,
        });
      }
    }
    return matches;
  }
  const dv = new DataView(page.bytes);
  const isV2Plus = page.version >= 2;
  const stride = isV2Plus ? 20 : 16;
  const count = dv.getUint32(0, true);
  const widthBytes: 1 | 2 | 4 =
    page.version === 1 ? 4 : page.localCount <= 255 ? 1 : page.localCount <= 65535 ? 2 : 4;
  const emptySentinel = widthBytes === 1 ? 0xff : widthBytes === 2 ? 0xffff : NONE;
  const readVal = (pos: number) =>
    widthBytes === 1
      ? dv.getUint8(pos)
      : widthBytes === 2
        ? dv.getUint16(pos, true)
        : dv.getUint32(pos, true);

  for (let i = 0; i < count; i++) {
    const at = 4 + i * stride;
    if (at + stride > dv.byteLength) {
      break;
    }
    const cid = dv.getUint32(at, true);
    if (allowedClusters !== undefined && !allowedClusters.has(cid)) {
      continue;
    }
    const tris = dv.getUint32(at + 4, true);
    const mode = dv.getUint32(at + 8, true);
    const base = dv.getUint32(at + 12, true);
    const elemCount = isV2Plus ? dv.getUint32(at + 16, true) : tris;

    if (mode === 0) {
      if (base === targetLocalId) {
        matches.set(cid, {
          mode: 0,
          localId: targetLocalId,
          base,
          elemCount: 0,
          widthBytes,
          emptySentinel,
          dataView: dv,
        });
      }
    } else if (mode === 1 || (isV2Plus && mode === 2)) {
      let found = false;
      for (let e = 0; e < elemCount; e++) {
        const pos = base + e * widthBytes;
        if (pos + widthBytes > dv.byteLength) {
          break;
        }
        if (readVal(pos) === targetLocalId) {
          found = true;
          break;
        }
      }
      if (found) {
        matches.set(cid, {
          mode: mode as 1 | 2,
          localId: targetLocalId,
          base,
          elemCount,
          widthBytes,
          emptySentinel,
          dataView: dv,
        });
      }
    }
  }
  return matches;
}

/**
 * Resource Worker extractor for single-feature local triangle geometry from MZTT tiles
 * (supports inline raw glass meshes, boot-only native roots, and multi-page fine FULL_LEAF cuts).
 */
export class MzttFeatureExtractor {
  private readonly _tiles = new Map<string, ParsedMzttHeader>();
  private readonly _catalogs = new Map<string, NativeRootCatalog>();

  clear(): void {
    this._tiles.clear();
    this._catalogs.clear();
  }

  private async _getTileHeader(tileUrl: string, signal: AbortSignal): Promise<ParsedMzttHeader> {
    const existing = this._tiles.get(tileUrl);
    if (existing !== undefined) {
      this._tiles.delete(tileUrl);
      this._tiles.set(tileUrl, existing);
      return existing;
    }
    // Read the first 192 bytes (48 u32 words) to discover directory table extent, then fetch metadata tables.
    const prefix = await fetchRange(tileUrl, 0, 192, signal);
    const pw = new Uint32Array(prefix.buffer, prefix.byteOffset, 48);
    // Slot 12 starts the inline root binary payload; everything before Slot 12 is compact metadata tables.
    const rootBytesOffset = pw[16 + 12 * 2]!;
    const fineOffset = pw[16 + 13 * 2]!;
    const fineCount = pw[16 + 13 * 2 + 1]!;
    const metaEnd = Math.max(rootBytesOffset, fineOffset + fineCount * 80);
    // Fetch only the needed table ranges (or compact metadata header up to rootBytesOffset + fine table).
    const geomOff = pw[16 + 0 * 2]!;
    const geomCount = pw[16 + 0 * 2 + 1]!;
    const pageOff = pw[16 + 8 * 2]!;
    const pageCount = pw[16 + 8 * 2 + 1]!;

    const readTableWords = async (offset: number, bytes: number): Promise<Uint32Array> => {
      if (bytes === 0) {
        return new Uint32Array(0);
      }
      const raw = await fetchRange(tileUrl, offset, bytes, signal);
      return new Uint32Array(raw.buffer, raw.byteOffset, bytes >>> 2);
    };

    const [geomWords, pageWords, fineWords] = await Promise.all([
      readTableWords(geomOff, geomCount * 96),
      readTableWords(pageOff, pageCount * 80),
      readTableWords(fineOffset, fineCount * 80),
    ]);

    const geomFirstPage = new Uint32Array(geomCount);
    const geomInlinePageCount = new Uint32Array(geomCount);
    for (let g = 0; g < geomCount; g++) {
      geomFirstPage[g] = geomWords[g * 24 + 20]!;
      geomInlinePageCount[g] = geomWords[g * 24 + 21]!;
    }
    const pageRowOffset = new Uint32Array(pageCount);
    const pageRowStored = new Uint32Array(pageCount);
    const pageRowDecoded = new Uint32Array(pageCount);
    const pageRowFormat = new Uint32Array(pageCount);
    for (let i = 0; i < pageCount; i++) {
      pageRowOffset[i] = pageWords[i * 20 + 1]!;
      pageRowStored[i] = pageWords[i * 20 + 2]!;
      pageRowDecoded[i] = pageWords[i * 20 + 3]!;
      pageRowFormat[i] = pageWords[i * 20 + 10]!;
    }
    const fineRowByGeometry = new Map<number, number>();
    for (let row = 0; row < fineCount; row++) {
      fineRowByGeometry.set(fineWords[row * 20 + 4]!, row);
    }

    const parsed: ParsedMzttHeader = {
      url: tileUrl,
      headerWords: pw,
      rootBytesOffset: rootBytesOffset > 0 ? rootBytesOffset : metaEnd,
      geomFirstPage,
      geomInlinePageCount,
      pageRowOffset,
      pageRowStored,
      pageRowDecoded,
      pageRowFormat,
      fineRowByGeometry,
    };
    if (this._tiles.size >= MAX_CACHED_TILES) {
      const oldest = this._tiles.keys().next().value;
      if (oldest !== undefined) {
        this._tiles.delete(oldest);
      }
    }
    this._tiles.set(tileUrl, parsed);
    return parsed;
  }

  private async _decodeInlinePage(
    tile: ParsedMzttHeader,
    pageRow: number,
    signal: AbortSignal
  ): Promise<Uint8Array<ArrayBuffer>> {
    const offset = tile.rootBytesOffset + tile.pageRowOffset[pageRow]!;
    const storedLen = tile.pageRowStored[pageRow]!;
    const decodedLen = tile.pageRowDecoded[pageRow]!;
    const format = tile.pageRowFormat[pageRow]!;
    const codec = format & 0xffff;
    const layout = format >>> 16;
    const stored = await fetchRange(tile.url, offset, storedLen, signal);
    if (codec === 0) {
      return stored;
    }
    await MeshoptDecoder.ready;
    const stride = layout === 2 ? 12 : 4;
    const out = new Uint8Array(new ArrayBuffer(decodedLen));
    if (layout === 3) {
      MeshoptDecoder.decodeIndexSequence(out, decodedLen / stride, stride, stored);
    } else {
      MeshoptDecoder.decodeVertexBuffer(out, decodedLen / stride, stride, stored);
    }
    return out;
  }

  private async _getCatalog(
    catalogBlock: NonNullable<FractureMzttFeatureRequest['catalog']>,
    mountedCatalog: NativeRootCatalog | undefined,
    signal: AbortSignal
  ): Promise<NativeRootCatalog> {
    if (mountedCatalog !== undefined) {
      return mountedCatalog;
    }
    const key = catalogBlock.url;
    const existing = this._catalogs.get(key);
    if (existing !== undefined) {
      this._catalogs.delete(key);
      this._catalogs.set(key, existing);
      return existing;
    }
    const bytes = await loadNativePreparedBlock(catalogBlock, signal);
    const origin = new URL(catalogBlock.url).origin;
    const created = new NativeRootCatalog(bytes, origin, key);
    if (this._catalogs.size >= MAX_CACHED_CATALOGS) {
      const oldest = this._catalogs.keys().next().value;
      if (oldest !== undefined) {
        this._catalogs.delete(oldest);
      }
    }
    this._catalogs.set(key, created);
    return created;
  }

  /**
   * Extract the exact local-space triangles for one MZTT feature (leaf LOD cut for fine multi-page
   * geometries, inline mesh for raw glass or boot-only geometries).
   */
  async extract(
    request: FractureMzttFeatureRequest,
    mzft: MzftReader,
    mountedCatalog: NativeRootCatalog | undefined,
    signal: AbortSignal
  ): Promise<ExtractedFeatureMesh> {
    const t0 = performance.now();
    const tile = await this._getTileHeader(request.tileUrl, signal);
    const geom = request.geometry;
    if (geom >= tile.geomFirstPage.length) {
      throw new RangeError(`MZTT geometry ${geom} out of range.`);
    }
    const firstPage = tile.geomFirstPage[geom]!;
    const inlinePageCount = tile.geomInlinePageCount[geom]!;

    // Case 1: Inline raw glass mesh (positions + indices directly stored in tile.mztt).
    if (inlinePageCount === 2) {
      const [posBytes, idxBytes] = await Promise.all([
        this._decodeInlinePage(tile, firstPage, signal),
        this._decodeInlinePage(tile, firstPage + 1, signal),
      ]);
      const positions = new Float32Array(posBytes.buffer);
      const idxLayout = tile.pageRowFormat[firstPage + 1]! >>> 16;
      let indices: Uint32Array<ArrayBuffer>;
      if (idxLayout === 1 || idxBytes.byteLength % 4 !== 0) {
        const u16 = new Uint16Array(idxBytes.buffer);
        indices = new Uint32Array(new ArrayBuffer(u16.length * 4));
        indices.set(u16);
      } else {
        indices = new Uint32Array(idxBytes.buffer);
      }
      return { positions, indices, extractMs: performance.now() - t0 };
    }

    const fineRow = tile.fineRowByGeometry.get(geom);

    // Case 2: Multi-page fine native geometry via routes.mzct + MZLD FULL_LEAF + MZFT filter.
    if (fineRow !== undefined && request.catalog !== undefined) {
      const catalog = await this._getCatalog(request.catalog, mountedCatalog, signal);
      const open = catalog.read(fineRow);
      const dirBytes = await loadNativeBlock(open.directory, signal);
      const dirMagic = dirBytes.byteLength >= 4 ? new DataView(dirBytes).getUint32(0, true) : 0;
      const directory: NativeLodDirectory =
        dirMagic === 0x444c5a4d
          ? readNativeLodBinaryDirectory(dirBytes)
          : readNativeLodDirectory(JSON.parse(new TextDecoder('utf-8').decode(dirBytes)));

      // Collect FULL_LEAF clusters per page (guaranteed zero cross-LOD overlap).
      const leafClustersByPage = new Map<number, Set<number>>();
      for (let pageIdx = 0; pageIdx < directory.pages.length; pageIdx++) {
        const page = directory.pages[pageIdx]!;
        const cCount = nativeLodClusterCount(page.clusters);
        for (let c = 0; c < cCount; c++) {
          const flags =
            page.clusters instanceof Uint32Array
              ? page.clusters[c * nativeLodClusterStride + 2]!
              : page.clusters[c]!.flags;
          if ((flags & FULL_LEAF_FLAG) !== 0) {
            let set = leafClustersByPage.get(pageIdx);
            if (set === undefined) {
              set = new Set();
              leafClustersByPage.set(pageIdx, set);
            }
            set.add(c);
          }
        }
      }
      // Fallback if a root-only directory did not set FULL_LEAF bits.
      if (leafClustersByPage.size === 0 && directory.pages.length > 0) {
        const set = new Set<number>();
        const cCount = nativeLodClusterCount(directory.pages[0]!.clusters);
        for (let c = 0; c < cCount; c++) {
          set.add(c);
        }
        leafClustersByPage.set(0, set);
      }

      const targetsByPageCluster = new Map<string, ClusterFeatureFilter | null>();
      const neededPages = new Set<number>();

      if (request.feature !== undefined) {
        const pageList = [...leafClustersByPage.keys()];
        const decodedMzft = await mzft.readPages(
          {
            action: 'readFeaturePages',
            ...request.feature,
            pages: pageList.map((page) => ({ geometry: geom, page, set: request.set })),
          },
          signal
        );
        for (const dp of decodedMzft) {
          const allowed = leafClustersByPage.get(dp.page);
          if (allowed === undefined) {
            continue;
          }
          const matched = findMatchingClustersInMzftPage(dp, request.localId, allowed);
          for (const [cid, filter] of matched) {
            targetsByPageCluster.set(`${dp.page}:${cid}`, filter);
            neededPages.add(dp.page);
          }
        }
      } else {
        // Unlabeled geometry: include all FULL_LEAF clusters.
        for (const [pageIdx, cSet] of leafClustersByPage) {
          neededPages.add(pageIdx);
          for (const cid of cSet) {
            targetsByPageCluster.set(`${pageIdx}:${cid}`, null);
          }
        }
      }

      // If feature was picked on a non-leaf LOD cluster and leaf lookup found nothing, fall back to hintPage.
      if (
        neededPages.size === 0 &&
        request.hintPage !== undefined &&
        request.hintPage < directory.pages.length
      ) {
        if (request.feature !== undefined) {
          const [dp] = await mzft.readPages(
            {
              action: 'readFeaturePages',
              ...request.feature,
              pages: [{ geometry: geom, page: request.hintPage, set: request.set }],
            },
            signal
          );
          if (dp !== undefined) {
            const matched = findMatchingClustersInMzftPage(dp, request.localId);
            for (const [cid, filter] of matched) {
              targetsByPageCluster.set(`${dp.page}:${cid}`, filter);
              neededPages.add(dp.page);
            }
          }
        }
      }

      // Some converted tiles (e.g. RVT bottom sections) only emit MZFT cluster labels on root +
      // early detail pages rather than deep FULL_LEAF pages. When programmatic/volume fracture has
      // no hintPage, scan remaining pages and pick the finest labeled page tier without cross-LOD
      // duplication (preferring detail pages > 0 over root page 0).
      if (neededPages.size === 0 && request.feature !== undefined) {
        const remainingPages: number[] = [];
        for (let pageIdx = 0; pageIdx < directory.pages.length; pageIdx++) {
          if (!leafClustersByPage.has(pageIdx) && pageIdx !== request.hintPage) {
            remainingPages.push(pageIdx);
          }
        }
        if (remainingPages.length > 0) {
          const decodedRem = await mzft.readPages(
            {
              action: 'readFeaturePages',
              ...request.feature,
              pages: remainingPages.map((page) => ({ geometry: geom, page, set: request.set })),
            },
            signal
          );
          let bestDetailPage = -1;
          const detailMatches = new Map<number, Map<number, ClusterFeatureFilter>>();
          let rootMatches: Map<number, ClusterFeatureFilter> | undefined;
          for (const dp of decodedRem) {
            const matched = findMatchingClustersInMzftPage(dp, request.localId);
            if (matched.size === 0) {
              continue;
            }
            if (dp.page === 0) {
              rootMatches = matched;
            } else {
              detailMatches.set(dp.page, matched);
              if (dp.page > bestDetailPage) {
                bestDetailPage = dp.page;
              }
            }
          }
          if (bestDetailPage > 0) {
            const picked = detailMatches.get(bestDetailPage)!;
            for (const [cid, filter] of picked) {
              targetsByPageCluster.set(`${bestDetailPage}:${cid}`, filter);
              neededPages.add(bestDetailPage);
            }
          } else if (rootMatches !== undefined) {
            for (const [cid, filter] of rootMatches) {
              targetsByPageCluster.set(`0:${cid}`, filter);
              neededPages.add(0);
            }
          }
        }
      }

      if (neededPages.size === 0) {
        return {
          positions: new Float32Array(new ArrayBuffer(0)),
          indices: new Uint32Array(new ArrayBuffer(0)),
          extractMs: performance.now() - t0,
        };
      }

      // Expand transitive page dependencies in topological order so reference vertices resolve cleanly.
      const orderedPages: number[] = [];
      const visited = new Set<number>();
      const visit = (pageIdx: number): void => {
        if (visited.has(pageIdx)) {
          return;
        }
        visited.add(pageIdx);
        const pageMeta = directory.pages[pageIdx];
        if (pageMeta !== undefined) {
          for (const dep of pageMeta.dependencies) {
            visit(dep);
          }
        }
        orderedPages.push(pageIdx);
      };
      for (const pageIdx of neededPages) {
        visit(pageIdx);
      }

      // Fetch and decode only the required pages in parallel.
      const pageBuffers = await Promise.all(
        orderedPages.map((pageIdx) => {
          if (pageIdx === 0) {
            return loadNativeBlock(open.geometry.root, signal);
          }
          const detail = open.geometry.details[pageIdx - 1]!;
          return loadNativeBlock(detail, signal, detail);
        })
      );
      const inputs = orderedPages.map((pageIdx, i) => {
        const deps = directory.pages[pageIdx]!.dependencies;
        return {
          pageIndex: pageIdx,
          bytes: pageBuffers[i]!,
          dependencies: deps instanceof Uint32Array ? Array.from(deps) : deps,
        };
      });
      const mesh = decodeNativePagesStreaming(inputs, targetsByPageCluster);
      return { ...mesh, extractMs: performance.now() - t0 };
    }

    // Case 3: Boot-only native geometry (single inline page 0 stored in tile.mztt).
    const rootRaw = await this._decodeInlinePage(tile, firstPage, signal);
    const targetsByPageCluster = new Map<string, ClusterFeatureFilter | null>();
    if (request.feature !== undefined) {
      const [dp] = await mzft.readPages(
        {
          action: 'readFeaturePages',
          ...request.feature,
          pages: [{ geometry: geom, page: 0, set: request.set }],
        },
        signal
      );
      if (dp !== undefined) {
        const matched = findMatchingClustersInMzftPage(dp, request.localId);
        for (const [cid, filter] of matched) {
          targetsByPageCluster.set(`0:${cid}`, filter);
        }
      }
    }
    if (targetsByPageCluster.size === 0) {
      const rootDv = new DataView(rootRaw.buffer);
      const dataOff =
        24 +
        rootDv.getUint16(2, true) * 16 +
        rootDv.getUint16(4, true) * 12 +
        rootDv.getUint32(12, true) * 10 +
        rootDv.getUint32(16, true) * 4 +
        rootDv.getUint16(8, true) * 2 +
        rootDv.getUint32(20, true);
      const rootClusterCount = rootDv.getUint32(dataOff, true);
      for (let c = 0; c < rootClusterCount; c++) {
        targetsByPageCluster.set(`0:${c}`, null);
      }
    }
    const mesh = decodeNativePagesStreaming(
      [{ pageIndex: 0, bytes: rootRaw.buffer, dependencies: [] }],
      targetsByPageCluster
    );
    return { ...mesh, extractMs: performance.now() - t0 };
  }
}
