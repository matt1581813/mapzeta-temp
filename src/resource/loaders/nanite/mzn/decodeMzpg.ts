/**
 * Resource Worker `MZPG v1` decoder and 16 KiB `ChunkBank` bit-packer.
 *
 * Supports `raw` (0), `meshopt` (1), and `meshopt-zstd` (2) self-contained pages with
 * crack-free global integer grid positions (`!F32_POS`), octahedral normals, order-preserving
 * raw triangle tuples (`RAW_TRIS`), and `0..4` Mesh-grid quantized UV channels (`UV0..UV3`).
 */

import { MeshoptDecoder } from '../../../codecs/meshopt/meshopt_decoder.mjs';
import { decodeBoundedZstd } from '../../../codecs/zstd/boundedZstd.js';
import {
  crc32Ieee,
  decodeStripTriangleCpu,
  MZN_CLUSTER_FLAG_RAW_TRIS,
  MZPG_FLAG_STRIP_TRIS,
  MZPG_FLAG_WIDE_POS_DELTA,
  MZPG_HEADER_BYTES,
  MZPG_MAGIC,
  MZPG_VERSION,
  MZN_MAX_GPU_CHUNKS_PER_PAGE,
  MZN_MAX_UV_SETS,
  MZRT_FLAG_BODY_ZSTD,
  MZRT_HEADER_BYTES,
  MZRT_MAGIC,
  MZRT_MAX_BYTES,
  MZRT_VERSION,
  type MznPrepackedPage,
} from '../../../../shared/nanite/MznFormat.js';

const CHUNK_WORDS = 4096;
const CLUSTER_HEADER_WORDS = 8;
const FLAG_HAS_UV = 2;
const FLAG_RAW_TRIS = 4;
const UV_COUNT_SHIFT = 25;
const MAX_MZPG_UNCOMPRESSED_BYTES = 16 * 1024 * 1024;

export interface DecodedMzpgRawCluster {
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly positions: Float32Array<ArrayBuffer>;
  readonly indices: Uint32Array<ArrayBuffer>;
  readonly lodLevel: number;
  readonly fullLeaf: boolean;
}

export interface DecodedMzpgRawPage {
  readonly uvSetCount: number;
  readonly normBits: number;
  readonly posStepMeters: number;
  readonly uvStep: number;
  readonly clusters: readonly DecodedMzpgRawCluster[];
}

interface ParsedMzpgStreams {
  readonly uvSetCount: number;
  readonly widePosDelta: boolean;
  readonly hasStripTris: boolean;
  readonly normBits: number;
  readonly clusterCount: number;
  readonly totalVertices: number;
  readonly totalTriangles: number;
  readonly posStepMeters: number;
  readonly uvStep: number;
  readonly tocBytes: number;
  readonly body: Uint8Array;
  readonly bodyDv: DataView;
  readonly posU16: Uint16Array | undefined;
  readonly posU32: Uint32Array | undefined;
  readonly normU32: Uint32Array;
  readonly triU32: Uint32Array;
  readonly uvU32: readonly Uint32Array[];
}

async function decodeMzpgStreams(
  wireBytes: Uint8Array,
  signal?: AbortSignal,
  verifyCrc = false
): Promise<ParsedMzpgStreams> {
  signal?.throwIfAborted();
  if (wireBytes.byteLength < MZPG_HEADER_BYTES) {
    throw new RangeError(`MZPG page truncated (${wireBytes.byteLength} B).`);
  }
  const hdrDv = new DataView(wireBytes.buffer, wireBytes.byteOffset, MZPG_HEADER_BYTES);
  const magic = hdrDv.getUint32(0, true);
  if (magic !== MZPG_MAGIC) {
    throw new RangeError(`Invalid MZPG magic 0x${magic.toString(16)}.`);
  }
  const version = hdrDv.getUint32(4, true);
  if (version !== MZPG_VERSION) {
    throw new RangeError(`Unsupported MZPG version ${version}.`);
  }
  const codecId = hdrDv.getUint32(8, true);
  if (codecId !== 0 && codecId !== 1 && codecId !== 2) {
    throw new RangeError(`Unsupported MZPG codecId ${codecId}.`);
  }
  const flags = hdrDv.getUint32(12, true);
  const uvSetCount = flags & 7;
  if (uvSetCount > MZN_MAX_UV_SETS) {
    throw new RangeError(`Invalid MZPG uvSetCount ${uvSetCount}.`);
  }
  const widePosDelta = (flags & MZPG_FLAG_WIDE_POS_DELTA) !== 0;
  const hasStripTris = (flags & MZPG_FLAG_STRIP_TRIS) !== 0;
  const normBits = Math.max(1, Math.min(16, (flags >>> 8) & 0xff));
  const clusterCount = hdrDv.getUint32(16, true);
  const totalVertices = hdrDv.getUint32(20, true);
  const totalTriangles = hdrDv.getUint32(24, true);
  const posStepMeters = hdrDv.getFloat32(28, true);
  const uvStep = hdrDv.getFloat32(32, true);
  const tocBytes = hdrDv.getUint32(36, true);
  const payloadBytes = hdrDv.getUint32(40, true);
  const expectedCrc = hdrDv.getUint32(44, true);

  if (clusterCount < 1 || clusterCount > 512) {
    throw new RangeError(`Invalid MZPG clusterCount ${clusterCount}.`);
  }
  const wireBody = wireBytes.subarray(MZPG_HEADER_BYTES);
  if (verifyCrc && expectedCrc !== 0) {
    const actualCrc = crc32Ieee(wireBody);
    if (actualCrc !== expectedCrc) {
      throw new RangeError(
        `MZPG CRC-32 mismatch: expected 0x${expectedCrc.toString(16)}, got 0x${actualCrc.toString(16)}.`
      );
    }
  }

  const logicalLen = tocBytes + payloadBytes;
  if (logicalLen > MAX_MZPG_UNCOMPRESSED_BYTES) {
    throw new RangeError(`MZPG logical body (${logicalLen} B) exceeds bound.`);
  }

  let body: Uint8Array;
  if (codecId === 2) {
    body = await decodeBoundedZstd(wireBody, {
      expectedByteLength: logicalLen,
      maxByteLength: MAX_MZPG_UNCOMPRESSED_BYTES,
      ...(signal === undefined ? {} : { signal }),
    });
  } else {
    if (wireBody.byteLength !== logicalLen) {
      throw new RangeError(`MZPG body length ${wireBody.byteLength} mismatches expected ${logicalLen}.`);
    }
    body = wireBody;
  }
  signal?.throwIfAborted();

  const expectedToc = clusterCount * 24 + clusterCount * uvSetCount * 12;
  if (tocBytes !== expectedToc) {
    throw new RangeError(`MZPG tocBytes ${tocBytes} mismatches expected ${expectedToc}.`);
  }

  const bodyDv = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const streamCount = 3 + uvSetCount;
  let cursor = tocBytes;
  const streamLens: number[] = new Array(streamCount);
  for (let i = 0; i < streamCount; i++) {
    streamLens[i] = bodyDv.getUint32(cursor, true);
    cursor += 4;
  }

  const take = (len: number): Uint8Array => {
    if (cursor + len > body.byteLength) {
      throw new RangeError('MZPG stream slice out of bounds.');
    }
    const slice = body.subarray(cursor, cursor + len);
    cursor += len;
    return slice;
  };

  const posSlice = take(streamLens[0]!);
  const normSlice = take(streamLens[1]!);
  const triSlice = take(streamLens[2]!);
  const uvSlices: Uint8Array[] = new Array(uvSetCount);
  for (let s = 0; s < uvSetCount; s++) {
    uvSlices[s] = take(streamLens[3 + s]!);
  }

  const useMeshopt = codecId !== 0;
  if (useMeshopt) {
    await MeshoptDecoder.ready;
    signal?.throwIfAborted();
  }

  const decodeVerts = (src: Uint8Array, count: number, stride: number): ArrayBuffer => {
    const byteLen = count * stride;
    const out = new Uint8Array(new ArrayBuffer(byteLen));
    if (useMeshopt) {
      MeshoptDecoder.decodeVertexBuffer(out, count, stride, src);
    } else {
      if (src.byteLength !== byteLen) {
        throw new RangeError(`Raw MZPG stream size ${src.byteLength} !== expected ${byteLen}.`);
      }
      out.set(src);
    }
    return out.buffer;
  };

  let posU16: Uint16Array | undefined;
  let posU32: Uint32Array | undefined;
  if (widePosDelta) {
    posU32 = new Uint32Array(decodeVerts(posSlice, totalVertices, 12));
  } else {
    posU16 = new Uint16Array(decodeVerts(posSlice, totalVertices, 8));
  }
  const normU32 = new Uint32Array(decodeVerts(normSlice, totalVertices, 4));
  let triU32: Uint32Array;
  if (hasStripTris) {
    let totalTriWords = 0;
    for (let c = 0; c < clusterCount; c++) {
      totalTriWords += (bodyDv.getUint32(c * 24 + 20, true) >>> 16) & 0xffff;
    }
    if (triSlice.byteLength !== totalTriWords * 4) {
      throw new RangeError(
        `MZPG strip triangle stream size ${triSlice.byteLength} !== expected ${totalTriWords * 4}.`
      );
    }
    const copied = new Uint8Array(new ArrayBuffer(triSlice.byteLength));
    copied.set(triSlice);
    triU32 = new Uint32Array(copied.buffer);
  } else {
    triU32 = new Uint32Array(decodeVerts(triSlice, totalTriangles, 4));
  }
  const uvU32: Uint32Array[] = new Array(uvSetCount);
  for (let s = 0; s < uvSetCount; s++) {
    uvU32[s] = new Uint32Array(decodeVerts(uvSlices[s]!, totalVertices, 4));
  }

  return {
    uvSetCount,
    widePosDelta,
    hasStripTris,
    normBits,
    clusterCount,
    totalVertices,
    totalTriangles,
    posStepMeters,
    uvStep,
    tocBytes,
    body,
    bodyDv,
    posU16,
    posU32,
    normU32,
    triU32,
    uvU32,
  };
}

/**
 * Decode an `MZPG v1` wire page in Resource Worker and directly pre-pack all clusters into
 * 16 KiB GPU `ChunkBank` bins ready for zero-copy `MessagePort` transfer to Scene Worker.
 */
export async function decodeAndPrepackMzpgPage(
  wireBytes: Uint8Array,
  meta: {
    readonly globalPageId: number;
    readonly meshIndex: number;
    readonly localPageIndex: number;
    readonly fromCache: boolean;
    readonly verifyCrc?: boolean;
  },
  signal?: AbortSignal
): Promise<MznPrepackedPage> {
  const t0 = performance.now();
  // Runtime streaming relies on TCP/TLS, strict HTTP 206 byte-range verification, and Zstd/Meshopt
  // framing checks; JS CRC-32 remains opt-in via `verifyCrc: true` for explicit integrity audits.
  const st = await decodeMzpgStreams(wireBytes, signal, meta.verifyCrc === true);
  const {
    uvSetCount,
    widePosDelta,
    hasStripTris,
    normBits,
    clusterCount,
    totalVertices,
    totalTriangles,
    posStepMeters,
    uvStep,
    bodyDv,
    posU16,
    posU32,
    normU32,
    triU32,
    uvU32,
  } = st;

  const uvOriginBase = clusterCount * 24;

  // Pass 1: Read cluster TOCs and compute exact 16 KiB chunk packing (greedy first-fit matching Rust & NanitePagePool).
  const vcArr = new Uint16Array(new ArrayBuffer(clusterCount * 2));
  const tcArr = new Uint16Array(new ArrayBuffer(clusterCount * 2));
  const lodArr = new Uint8Array(new ArrayBuffer(clusterCount));
  const boundsArr = new Float32Array(new ArrayBuffer(clusterCount * 6 * 4));
  const clChunkIdx = new Uint16Array(new ArrayBuffer(clusterCount * 2));
  const clWordOff = new Uint16Array(new ArrayBuffer(clusterCount * 2));

  const bxArr = new Uint8Array(clusterCount);
  const byArr = new Uint8Array(clusterCount);
  const bzArr = new Uint8Array(clusterCount);
  const oxArr = new Int32Array(clusterCount);
  const oyArr = new Int32Array(clusterCount);
  const ozArr = new Int32Array(clusterCount);
  const normalOffArr = new Uint16Array(clusterCount);
  const stripOffArr = new Uint16Array(clusterCount);
  const triWordsArr = new Uint16Array(clusterCount);
  const rawTrisArr = new Uint8Array(clusterCount);
  const uvOffArr = new Uint16Array(clusterCount);

  const chunkUsedList: number[] = [];

  for (let c = 0; c < clusterCount; c++) {
    const base = c * 24;
    const vc = bodyDv.getUint16(base, true);
    const tc = bodyDv.getUint16(base + 2, true);
    const ox = bodyDv.getInt32(base + 4, true);
    const oy = bodyDv.getInt32(base + 8, true);
    const oz = bodyDv.getInt32(base + 12, true);
    const bx = bodyDv.getUint8(base + 16);
    const by = bodyDv.getUint8(base + 17);
    const bz = bodyDv.getUint8(base + 18);
    const lodLevel = bodyDv.getUint8(base + 19);
    const clFlags = bodyDv.getUint32(base + 20, true);
    const isRawTris = !hasStripTris || (clFlags & MZN_CLUSTER_FLAG_RAW_TRIS) !== 0;
    const triWords = hasStripTris ? (clFlags >>> 16) & 0xffff : tc;
    if (triWords < 1 || triWords > 256) {
      throw new RangeError(`MZPG cluster ${c} invalid triangle word count ${triWords}.`);
    }

    vcArr[c] = vc;
    tcArr[c] = tc;
    lodArr[c] = lodLevel;
    oxArr[c] = ox;
    oyArr[c] = oy;
    ozArr[c] = oz;
    bxArr[c] = bx;
    byArr[c] = by;
    bzArr[c] = bz;
    triWordsArr[c] = triWords;
    rawTrisArr[c] = isRawTris ? 1 : 0;

    const sumPosBits = bx + by + bz;
    const posWords = Math.ceil((vc * sumPosBits) / 32);
    const normalWordOffset = CLUSTER_HEADER_WORDS + posWords;
    const normWords = Math.ceil((vc * normBits * 2) / 32);
    const stripWordOffset = normalWordOffset + normWords;
    const uvWordOffset = uvSetCount > 0 ? stripWordOffset + triWords : 0;
    const uvWords = uvSetCount * (4 + vc);
    const totalWords = stripWordOffset + triWords + uvWords;

    if (totalWords > CHUNK_WORDS || uvWordOffset > 0x7ff) {
      throw new RangeError(
        `MZPG cluster ${c} (${totalWords} words, uvOff=${uvWordOffset}) exceeds GPU ChunkBank limits.`
      );
    }
    normalOffArr[c] = normalWordOffset;
    stripOffArr[c] = stripWordOffset;
    uvOffArr[c] = uvWordOffset;

    let placedChunk = -1;
    let placedOff = 0;
    for (let k = 0; k < chunkUsedList.length; k++) {
      if (chunkUsedList[k]! + totalWords <= CHUNK_WORDS) {
        placedChunk = k;
        placedOff = chunkUsedList[k]!;
        chunkUsedList[k] = placedOff + totalWords;
        break;
      }
    }
    if (placedChunk === -1) {
      placedChunk = chunkUsedList.length;
      placedOff = 0;
      chunkUsedList.push(totalWords);
    }
    clChunkIdx[c] = placedChunk;
    clWordOff[c] = placedOff;
  }

  const chunkCount = chunkUsedList.length;
  if (chunkCount > MZN_MAX_GPU_CHUNKS_PER_PAGE) {
    throw new RangeError(
      `MZPG page requires ${chunkCount} GPU chunks exceeding cap ${MZN_MAX_GPU_CHUNKS_PER_PAGE}.`
    );
  }

  const chunkWords = new Uint32Array(new ArrayBuffer(chunkCount * CHUNK_WORDS * 4));
  const chunkFloats = new Float32Array(chunkWords.buffer);
  const chunkUsedWords = new Uint32Array(new ArrayBuffer(chunkCount * 4));
  for (let k = 0; k < chunkCount; k++) {
    chunkUsedWords[k] = chunkUsedList[k]!;
  }

  // Pass 2: Bit-pack every cluster directly into its pre-allocated 16 KiB chunk slot.
  const uvFlagBit = uvSetCount > 0 ? FLAG_HAS_UV : 0;
  let vCursor = 0;
  let tWordCursor = 0;

  for (let c = 0; c < clusterCount; c++) {
    const vc = vcArr[c]!;
    const tc = tcArr[c]!;
    const ox = oxArr[c]!;
    const oy = oyArr[c]!;
    const oz = ozArr[c]!;
    const bx = bxArr[c]!;
    const by = byArr[c]!;
    const bz = bzArr[c]!;
    const sumPosBits = bx + by + bz;
    const normalWordOffset = normalOffArr[c]!;
    const stripWordOffset = stripOffArr[c]!;
    const triWords = triWordsArr[c]!;
    const clusterFlagsGpu = (rawTrisArr[c] !== 0 ? FLAG_RAW_TRIS : 0) | uvFlagBit;
    const uvWordOffset = uvOffArr[c]!;

    const wBase = clChunkIdx[c]! * CHUNK_WORDS + clWordOff[c]!;

    // Header words 0..7 matching naniteVisDecode.wgsl & naniteClusterDecode.wgsl verbatim.
    chunkWords[wBase + 0] =
      ((vc & 0x1ff) |
        ((tc & 0xff) << 9) |
        ((clusterFlagsGpu & 7) << 17) |
        ((normBits & 0x1f) << 20) |
        ((uvSetCount & 7) << UV_COUNT_SHIFT)) >>>
      0;
    chunkWords[wBase + 1] = ox >>> 0;
    chunkWords[wBase + 2] = oy >>> 0;
    chunkWords[wBase + 3] = oz >>> 0;
    chunkFloats[wBase + 4] = posStepMeters;
    chunkWords[wBase + 5] =
      ((bx & 0x1f) |
        ((by & 0x1f) << 5) |
        ((bz & 0x1f) << 10) |
        ((sumPosBits & 0x3f) << 15) |
        ((uvWordOffset & 0x7ff) << 21)) >>>
      0;
    chunkWords[wBase + 6] = normalWordOffset;
    chunkWords[wBase + 7] = stripWordOffset;

    // Quantized integer positions + tight AABB derivation via zero-RMW sequential 32-bit word stream.
    let maxDx = 0;
    let maxDy = 0;
    let maxDz = 0;
    let pWord = wBase + CLUSTER_HEADER_WORDS;
    let pAcc = 0;
    let pBits = 0;
    const maskX = bx === 32 ? 0xffffffff : ((1 << bx) - 1) >>> 0;
    const maskY = by === 32 ? 0xffffffff : ((1 << by) - 1) >>> 0;
    const maskZ = bz === 32 ? 0xffffffff : ((1 << bz) - 1) >>> 0;

    let nWord = wBase + normalWordOffset;
    let nAcc = 0;
    let nBits = 0;
    const nMask = normBits === 16 ? 0xffff : ((1 << normBits) - 1) >>> 0;
    const nPairBits = normBits * 2;

    if (widePosDelta) {
      const src = posU32!;
      for (let v = 0; v < vc; v++) {
        const gi = vCursor + v;
        const dx = src[gi * 3]!;
        const dy = src[gi * 3 + 1]!;
        const dz = src[gi * 3 + 2]!;
        if (dx > maxDx) {
          maxDx = dx;
        }
        if (dy > maxDy) {
          maxDy = dy;
        }
        if (dz > maxDz) {
          maxDz = dz;
        }
        if (bx > 0) {
          const val = (dx & maskX) >>> 0;
          pAcc = (pAcc | (val << pBits)) >>> 0;
          pBits += bx;
          if (pBits >= 32) {
            chunkWords[pWord++] = pAcc;
            pBits -= 32;
            pAcc = pBits > 0 ? val >>> (bx - pBits) : 0;
          }
        }
        if (by > 0) {
          const val = (dy & maskY) >>> 0;
          pAcc = (pAcc | (val << pBits)) >>> 0;
          pBits += by;
          if (pBits >= 32) {
            chunkWords[pWord++] = pAcc;
            pBits -= 32;
            pAcc = pBits > 0 ? val >>> (by - pBits) : 0;
          }
        }
        if (bz > 0) {
          const val = (dz & maskZ) >>> 0;
          pAcc = (pAcc | (val << pBits)) >>> 0;
          pBits += bz;
          if (pBits >= 32) {
            chunkWords[pWord++] = pAcc;
            pBits -= 32;
            pAcc = pBits > 0 ? val >>> (bz - pBits) : 0;
          }
        }
        const nPacked = normU32[gi]!;
        if (normBits === 16) {
          chunkWords[nWord++] = nPacked;
        } else {
          const nVal = ((nPacked & nMask) | (((nPacked >>> 16) & nMask) << normBits)) >>> 0;
          nAcc = (nAcc | (nVal << nBits)) >>> 0;
          nBits += nPairBits;
          if (nBits >= 32) {
            chunkWords[nWord++] = nAcc;
            nBits -= 32;
            nAcc = nBits > 0 ? nVal >>> (nPairBits - nBits) : 0;
          }
        }
      }
    } else {
      const src = posU16!;
      for (let v = 0; v < vc; v++) {
        const gi = vCursor + v;
        const dx = src[gi * 4]!;
        const dy = src[gi * 4 + 1]!;
        const dz = src[gi * 4 + 2]!;
        if (dx > maxDx) {
          maxDx = dx;
        }
        if (dy > maxDy) {
          maxDy = dy;
        }
        if (dz > maxDz) {
          maxDz = dz;
        }
        if (bx > 0) {
          const val = (dx & maskX) >>> 0;
          pAcc = (pAcc | (val << pBits)) >>> 0;
          pBits += bx;
          if (pBits >= 32) {
            chunkWords[pWord++] = pAcc;
            pBits -= 32;
            pAcc = pBits > 0 ? val >>> (bx - pBits) : 0;
          }
        }
        if (by > 0) {
          const val = (dy & maskY) >>> 0;
          pAcc = (pAcc | (val << pBits)) >>> 0;
          pBits += by;
          if (pBits >= 32) {
            chunkWords[pWord++] = pAcc;
            pBits -= 32;
            pAcc = pBits > 0 ? val >>> (by - pBits) : 0;
          }
        }
        if (bz > 0) {
          const val = (dz & maskZ) >>> 0;
          pAcc = (pAcc | (val << pBits)) >>> 0;
          pBits += bz;
          if (pBits >= 32) {
            chunkWords[pWord++] = pAcc;
            pBits -= 32;
            pAcc = pBits > 0 ? val >>> (bz - pBits) : 0;
          }
        }
        const nPacked = normU32[gi]!;
        if (normBits === 16) {
          chunkWords[nWord++] = nPacked;
        } else {
          const nVal = ((nPacked & nMask) | (((nPacked >>> 16) & nMask) << normBits)) >>> 0;
          nAcc = (nAcc | (nVal << nBits)) >>> 0;
          nBits += nPairBits;
          if (nBits >= 32) {
            chunkWords[nWord++] = nAcc;
            nBits -= 32;
            nAcc = nBits > 0 ? nVal >>> (nPairBits - nBits) : 0;
          }
        }
      }
    }
    if (pBits > 0) {
      chunkWords[pWord] = pAcc;
    }
    if (nBits > 0) {
      chunkWords[nWord] = nAcc;
    }

    const bBase = c * 6;
    boundsArr[bBase + 0] = ox * posStepMeters;
    boundsArr[bBase + 1] = oy * posStepMeters;
    boundsArr[bBase + 2] = oz * posStepMeters;
    boundsArr[bBase + 3] = (ox + maxDx) * posStepMeters;
    boundsArr[bBase + 4] = (oy + maxDy) * posStepMeters;
    boundsArr[bBase + 5] = (oz + maxDz) * posStepMeters;

    // UE 5.9 native strip words or raw triangle tuples (bulk word copy).
    chunkWords.set(triU32.subarray(tWordCursor, tWordCursor + triWords), wBase + stripWordOffset);

    // 0..4 Mesh-grid UV channels (bulk copy of packed u16x2 UV deltas!).
    if (uvSetCount > 0) {
      const uvSetStride = 4 + vc;
      for (let s = 0; s < uvSetCount; s++) {
        const uvBase = wBase + uvWordOffset + s * uvSetStride;
        const origOff = uvOriginBase + (c * uvSetCount + s) * 12;
        const originU = bodyDv.getInt32(origOff, true);
        const originV = bodyDv.getInt32(origOff + 4, true);
        const shiftU = bodyDv.getUint16(origOff + 8, true);
        const shiftV = bodyDv.getUint16(origOff + 10, true);
        chunkFloats[uvBase + 0] = originU * uvStep;
        chunkFloats[uvBase + 1] = originV * uvStep;
        chunkFloats[uvBase + 2] = (1 << shiftU) * uvStep;
        chunkFloats[uvBase + 3] = (1 << shiftV) * uvStep;
        chunkWords.set(uvU32[s]!.subarray(vCursor, vCursor + vc), uvBase + 4);
      }
    }

    vCursor += vc;
    tWordCursor += triWords;
  }

  return {
    globalPageId: meta.globalPageId,
    meshIndex: meta.meshIndex,
    localPageIndex: meta.localPageIndex,
    chunkCount,
    clusterCount,
    totalVertices,
    totalTriangles,
    compressedBytes: wireBytes.byteLength,
    fromCache: meta.fromCache,
    decodeMs: performance.now() - t0,
    chunkWords,
    chunkUsedWords,
    clusterChunkIndex: clChunkIdx,
    clusterWordOffset: clWordOff,
    clusterVertexCount: vcArr,
    clusterTriangleCount: tcArr,
    clusterLodLevel: lodArr,
    clusterBounds: boundsArr,
  };
}

/**
 * Decode an `MZPG v1` wire page to plain `Float32Array` positions & `Uint32Array` indices
 * per cluster (reused by BIM feature/fracture extractors and round-trip unit tests).
 */
export async function decodeMzpgToRawClusters(
  wireBytes: Uint8Array,
  signal?: AbortSignal,
  verifyCrc = false
): Promise<DecodedMzpgRawPage> {
  const st = await decodeMzpgStreams(wireBytes, signal, verifyCrc);
  const clusters: DecodedMzpgRawCluster[] = new Array(st.clusterCount);
  let vCursor = 0;
  let tCursor = 0;

  for (let c = 0; c < st.clusterCount; c++) {
    const base = c * 24;
    const vc = st.bodyDv.getUint16(base, true);
    const tc = st.bodyDv.getUint16(base + 2, true);
    const ox = st.bodyDv.getInt32(base + 4, true);
    const oy = st.bodyDv.getInt32(base + 8, true);
    const oz = st.bodyDv.getInt32(base + 12, true);
    const lodLevel = st.bodyDv.getUint8(base + 19);
    const clFlags = st.bodyDv.getUint32(base + 20, true);

    const positions = new Float32Array(new ArrayBuffer(vc * 3 * 4));
    for (let v = 0; v < vc; v++) {
      const gi = vCursor + v;
      const dx = st.widePosDelta ? st.posU32![gi * 3]! : st.posU16![gi * 4]!;
      const dy = st.widePosDelta ? st.posU32![gi * 3 + 1]! : st.posU16![gi * 4 + 1]!;
      const dz = st.widePosDelta ? st.posU32![gi * 3 + 2]! : st.posU16![gi * 4 + 2]!;
      positions[v * 3] = (ox + dx) * st.posStepMeters;
      positions[v * 3 + 1] = (oy + dy) * st.posStepMeters;
      positions[v * 3 + 2] = (oz + dz) * st.posStepMeters;
    }

    const indices = new Uint32Array(new ArrayBuffer(tc * 3 * 4));
    const isRawTris = !st.hasStripTris || (clFlags & MZN_CLUSTER_FLAG_RAW_TRIS) !== 0;
    const triWords = st.hasStripTris ? (clFlags >>> 16) & 0xffff : tc;
    if (isRawTris) {
      for (let t = 0; t < tc; t++) {
        const packed = st.triU32[tCursor + t]!;
        indices[t * 3] = packed & 0xff;
        indices[t * 3 + 1] = (packed >>> 8) & 0xff;
        indices[t * 3 + 2] = (packed >>> 16) & 0xff;
      }
    } else {
      for (let t = 0; t < tc; t++) {
        const [i0, i1, i2] = decodeStripTriangleCpu(st.triU32, tCursor, tc, t);
        indices[t * 3] = i0;
        indices[t * 3 + 1] = i1;
        indices[t * 3 + 2] = i2;
      }
    }

    clusters[c] = {
      vertexCount: vc,
      triangleCount: tc,
      positions,
      indices,
      lodLevel,
      fullLeaf: (clFlags & 4) !== 0,
    };
    vCursor += vc;
    tCursor += triWords;
  }

  return {
    uvSetCount: st.uvSetCount,
    normBits: st.normBits,
    posStepMeters: st.posStepMeters,
    uvStep: st.uvStep,
    clusters,
  };
}

/** Expand a Zstd-framed `MZRT` root body (`MZRT_FLAG_BODY_ZSTD`) into its canonical uncompressed layout. */
export async function expandMzrtRootBuffer(
  wireBuffer: ArrayBuffer,
  signal?: AbortSignal
): Promise<ArrayBuffer> {
  if (wireBuffer.byteLength < MZRT_HEADER_BYTES) {
    throw new RangeError(`Invalid MZRT wire buffer size: ${wireBuffer.byteLength}.`);
  }
  const hdr = new Uint32Array(wireBuffer, 0, 16);
  if (hdr[0] !== MZRT_MAGIC || hdr[1] !== MZRT_VERSION) {
    throw new RangeError('Invalid MZRT header magic or version.');
  }
  const flags = hdr[3]!;
  if ((flags & MZRT_FLAG_BODY_ZSTD) === 0) {
    return wireBuffer;
  }
  const uncompressedTotal = hdr[2]!;
  if (
    uncompressedTotal < MZRT_HEADER_BYTES ||
    uncompressedTotal > MZRT_MAX_BYTES ||
    uncompressedTotal % 16 !== 0
  ) {
    throw new RangeError(`Invalid compressed MZRT uncompressed totalBytes: ${uncompressedTotal}.`);
  }
  if (wireBuffer.byteLength < MZRT_HEADER_BYTES + 4) {
    throw new RangeError('Truncated compressed MZRT body length prefix.');
  }
  const compressedLen = new DataView(wireBuffer, MZRT_HEADER_BYTES, 4).getUint32(0, true);
  if (MZRT_HEADER_BYTES + 4 + compressedLen > wireBuffer.byteLength) {
    throw new RangeError(
      `Compressed MZRT frame (${compressedLen} B) exceeds wire buffer (${wireBuffer.byteLength} B).`
    );
  }
  const expectedBodyLen = uncompressedTotal - MZRT_HEADER_BYTES;
  const zstdOptions =
    signal !== undefined
      ? { expectedByteLength: expectedBodyLen, maxByteLength: MZRT_MAX_BYTES, signal }
      : { expectedByteLength: expectedBodyLen, maxByteLength: MZRT_MAX_BYTES };
  const decompressedBody = await decodeBoundedZstd(
    new Uint8Array(wireBuffer, MZRT_HEADER_BYTES + 4, compressedLen),
    zstdOptions
  );
  signal?.throwIfAborted();
  const out = new ArrayBuffer(uncompressedTotal);
  const outBytes = new Uint8Array(out);
  outBytes.set(new Uint8Array(wireBuffer, 0, MZRT_HEADER_BYTES), 0);
  outBytes.set(decompressedBody, MZRT_HEADER_BYTES);
  const outHdr = new Uint32Array(out, 0, 16);
  outHdr[3] = (flags & ~MZRT_FLAG_BODY_ZSTD) >>> 0;
  return out;
}
