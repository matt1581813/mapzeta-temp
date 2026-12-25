import { captureResourceFields } from '../data/ResourceRequest.js';
import {
  readNativeLodDirectory,
  type NativeLodCluster,
  type NativeLodDirectory,
} from './NativeLodDirectory.js';
import { NANITE_PBR_MAX_MATERIALS } from './NanitePbrMaterial.js';

/** Little-endian ASCII `"MZCP"` binary page container magic. */
export const MZCP_MAGIC = 0x50435a4d;
/** Current supported `MZCP` binary compact cluster page format version. */
export const MZCP_VERSION = 1;
const MZCP_HEADER_BYTES = 16;
const MZCP_CLUSTER_HEADER_BYTES = 40;
const MAX_PRIMITIVES_PER_MANIFEST = 512;
const MAX_SPATIAL_BOUNDS_PER_PRIMITIVE = 512;

export interface NanitePbrStreamMaterial {
  readonly index: number;
  readonly name: string;
  readonly baseColorFactor: readonly [number, number, number, number];
  readonly roughnessFactor: number;
  readonly metallicFactor: number;
  readonly doubleSided: boolean;
  readonly translucent: boolean;
}

export interface NanitePbrStreamPageSpan {
  readonly pageIndex: number;
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly clusterCount: number;
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly lodMin: number;
  readonly lodMax: number;
}

export interface NanitePbrStreamSpatialBound {
  readonly center: readonly [number, number, number];
  readonly radius: number;
  readonly aabbMin: readonly [number, number, number];
  readonly aabbMax: readonly [number, number, number];
  readonly texelFactor: number;
}

export interface NanitePbrStreamPrimitiveStats {
  readonly levelCount: number;
  readonly sourceTriangles: number;
  readonly rootTriangles: number;
  readonly totalDagTriangles: number;
  readonly totalClusters: number;
  readonly totalGroups: number;
  readonly pageCount: number;
  readonly rootPageBytes: number;
  readonly totalPageBytes: number;
}

export interface NanitePbrStreamPrimitive {
  readonly key: string;
  readonly materialIndex: number;
  readonly worldMatrix: readonly number[];
  readonly localSphere: readonly [number, number, number, number];
  readonly localAabbMin: readonly [number, number, number];
  readonly localAabbMax: readonly [number, number, number];
  readonly texelFactor: number;
  readonly spatialBounds: readonly NanitePbrStreamSpatialBound[];
  readonly directory: NativeLodDirectory<readonly NativeLodCluster[]>;
  readonly pageSpans: readonly NanitePbrStreamPageSpan[];
  readonly stats: NanitePbrStreamPrimitiveStats;
}

export interface NanitePbrStreamManifest {
  readonly format: 'mznp-v1';
  readonly pagesUrl: string;
  readonly pagesByteLength: number;
  readonly localSphere: readonly [number, number, number, number];
  readonly materials: readonly NanitePbrStreamMaterial[];
  readonly primitives: readonly NanitePbrStreamPrimitive[];
}

export interface DecodedCompactCluster {
  readonly words: Uint32Array<ArrayBuffer>;
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly aabbMin: readonly [number, number, number];
  readonly aabbMax: readonly [number, number, number];
  readonly cullMode?: 0 | 1 | 2;
  readonly blend?: boolean;
  readonly lodLevel?: number;
  readonly pageIndex?: number;
}

const manifestFields = new Set([
  'format',
  'pagesUri',
  'pagesByteLength',
  'localSphere',
  'materials',
  'primitives',
]);

const materialFields = new Set([
  'index',
  'name',
  'baseColorFactor',
  'roughnessFactor',
  'metallicFactor',
  'doubleSided',
  'translucent',
]);

const primitiveFields = new Set([
  'key',
  'materialIndex',
  'worldMatrix',
  'localSphere',
  'localAabbMin',
  'localAabbMax',
  'texelFactor',
  'spatialBounds',
  'directory',
  'pageSpans',
  'stats',
]);

const pageSpanFields = new Set([
  'pageIndex',
  'byteOffset',
  'byteLength',
  'clusterCount',
  'vertexCount',
  'triangleCount',
  'lodMin',
  'lodMax',
]);

const spatialBoundFields = new Set(['center', 'radius', 'aabbMin', 'aabbMax', 'texelFactor']);

const statsFields = new Set([
  'levelCount',
  'sourceTriangles',
  'rootTriangles',
  'totalDagTriangles',
  'totalClusters',
  'totalGroups',
  'pageCount',
  'rootPageBytes',
  'totalPageBytes',
  'clustersPerLevel',
  'trianglesPerLevel',
]);

function _readFiniteNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number.`);
  }
  return value;
}

function _readNonNegativeInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative safe integer.`);
  }
  return value;
}

function _readVec3(value: unknown, label: string): readonly [number, number, number] {
  if (!Array.isArray(value) || value.length !== 3) {
    throw new TypeError(`${label} must be a 3-element numeric array.`);
  }
  return Object.freeze([
    _readFiniteNumber(value[0], `${label}[0]`),
    _readFiniteNumber(value[1], `${label}[1]`),
    _readFiniteNumber(value[2], `${label}[2]`),
  ]);
}

function _readVec4(value: unknown, label: string): readonly [number, number, number, number] {
  if (!Array.isArray(value) || value.length !== 4) {
    throw new TypeError(`${label} must be a 4-element numeric array.`);
  }
  return Object.freeze([
    _readFiniteNumber(value[0], `${label}[0]`),
    _readFiniteNumber(value[1], `${label}[1]`),
    _readFiniteNumber(value[2], `${label}[2]`),
    _readFiniteNumber(value[3], `${label}[3]`),
  ]);
}

/** Validate and normalize an `MZNP` v1 streaming PBR geometry manifest resolved against `baseUrl`. */
export function readNanitePbrStreamManifest(value: unknown, baseUrl?: string): NanitePbrStreamManifest {
  const raw = captureResourceFields(value, manifestFields, 'mznp manifest');
  if (raw.format !== 'mznp-v1') {
    throw new TypeError(`Unsupported MZNP manifest format: ${String(raw.format)}`);
  }
  if (typeof raw.pagesUri !== 'string' || raw.pagesUri.length === 0) {
    throw new TypeError('mznp manifest.pagesUri must be a non-empty string.');
  }
  const pagesUrl = baseUrl !== undefined ? new URL(raw.pagesUri, baseUrl).href : raw.pagesUri;
  const pagesByteLength = _readNonNegativeInt(raw.pagesByteLength, 'mznp.pagesByteLength');
  const localSphere = _readVec4(raw.localSphere, 'mznp.localSphere');
  if (localSphere[3] < 0) {
    throw new RangeError('mznp.localSphere radius must be non-negative.');
  }

  if (!Array.isArray(raw.materials) || raw.materials.length > NANITE_PBR_MAX_MATERIALS) {
    throw new TypeError(`mznp.materials must have at most ${NANITE_PBR_MAX_MATERIALS} entries.`);
  }
  const materials: NanitePbrStreamMaterial[] = raw.materials.map((item, idx) => {
    const m = captureResourceFields(item, materialFields, `mznp.materials[${idx}]`);
    const index = _readNonNegativeInt(m.index, `mznp.materials[${idx}].index`);
    if (typeof m.name !== 'string' || m.name.length === 0) {
      throw new TypeError(`mznp.materials[${idx}].name must be a non-empty string.`);
    }
    if (typeof m.doubleSided !== 'boolean' || typeof m.translucent !== 'boolean') {
      throw new TypeError(`mznp.materials[${idx}] boolean flags are invalid.`);
    }
    return Object.freeze({
      index,
      name: m.name,
      baseColorFactor: _readVec4(m.baseColorFactor, `mznp.materials[${idx}].baseColorFactor`),
      roughnessFactor: _readFiniteNumber(m.roughnessFactor, `mznp.materials[${idx}].roughnessFactor`),
      metallicFactor: _readFiniteNumber(m.metallicFactor, `mznp.materials[${idx}].metallicFactor`),
      doubleSided: m.doubleSided,
      translucent: m.translucent,
    });
  });

  if (
    !Array.isArray(raw.primitives) ||
    raw.primitives.length === 0 ||
    raw.primitives.length > MAX_PRIMITIVES_PER_MANIFEST
  ) {
    throw new TypeError(`mznp.primitives must contain 1..${MAX_PRIMITIVES_PER_MANIFEST} primitives.`);
  }

  const primitives: NanitePbrStreamPrimitive[] = raw.primitives.map((item, idx) => {
    const p = captureResourceFields(item, primitiveFields, `mznp.primitives[${idx}]`);
    if (typeof p.key !== 'string' || p.key.length === 0) {
      throw new TypeError(`mznp.primitives[${idx}].key must be a non-empty string.`);
    }
    if (
      typeof p.materialIndex !== 'number' ||
      !Number.isSafeInteger(p.materialIndex) ||
      p.materialIndex < -1 ||
      p.materialIndex >= materials.length
    ) {
      throw new RangeError(`mznp.primitives[${idx}].materialIndex out of bounds.`);
    }
    if (!Array.isArray(p.worldMatrix) || p.worldMatrix.length !== 16) {
      throw new TypeError(`mznp.primitives[${idx}].worldMatrix must contain 16 finite numbers.`);
    }
    const worldMatrix = Object.freeze(
      p.worldMatrix.map((v, c) => _readFiniteNumber(v, `mznp.primitives[${idx}].worldMatrix[${c}]`))
    );
    const primSphere = _readVec4(p.localSphere, `mznp.primitives[${idx}].localSphere`);
    const localAabbMin = _readVec3(p.localAabbMin, `mznp.primitives[${idx}].localAabbMin`);
    const localAabbMax = _readVec3(p.localAabbMax, `mznp.primitives[${idx}].localAabbMax`);
    const texelFactor = _readFiniteNumber(p.texelFactor, `mznp.primitives[${idx}].texelFactor`);

    if (!Array.isArray(p.spatialBounds) || p.spatialBounds.length > MAX_SPATIAL_BOUNDS_PER_PRIMITIVE) {
      throw new TypeError(`mznp.primitives[${idx}].spatialBounds is invalid.`);
    }
    const spatialBounds: NanitePbrStreamSpatialBound[] = p.spatialBounds.map((sbItem, sbIdx) => {
      const sb = captureResourceFields(
        sbItem,
        spatialBoundFields,
        `mznp.primitives[${idx}].spatialBounds[${sbIdx}]`
      );
      return Object.freeze({
        center: _readVec3(sb.center, 'spatialBound.center'),
        radius: _readFiniteNumber(sb.radius, 'spatialBound.radius'),
        aabbMin: _readVec3(sb.aabbMin, 'spatialBound.aabbMin'),
        aabbMax: _readVec3(sb.aabbMax, 'spatialBound.aabbMax'),
        texelFactor: _readFiniteNumber(sb.texelFactor, 'spatialBound.texelFactor'),
      });
    });

    const directory = readNativeLodDirectory(p.directory);
    if (!Array.isArray(p.pageSpans) || p.pageSpans.length !== directory.pages.length) {
      throw new RangeError(
        `mznp.primitives[${idx}].pageSpans length (${Array.isArray(p.pageSpans) ? p.pageSpans.length : -1}) must match directory.pages (${directory.pages.length}).`
      );
    }
    const pageSpans: NanitePbrStreamPageSpan[] = p.pageSpans.map((spanItem, pageIdx) => {
      const sp = captureResourceFields(
        spanItem,
        pageSpanFields,
        `mznp.primitives[${idx}].pageSpans[${pageIdx}]`
      );
      const pageIndex = _readNonNegativeInt(sp.pageIndex, 'pageSpan.pageIndex');
      if (pageIndex !== pageIdx) {
        throw new RangeError(`mznp.primitives[${idx}].pageSpans[${pageIdx}].pageIndex mismatch.`);
      }
      const byteOffset = _readNonNegativeInt(sp.byteOffset, 'pageSpan.byteOffset');
      const byteLength = _readNonNegativeInt(sp.byteLength, 'pageSpan.byteLength');
      if (byteLength < MZCP_HEADER_BYTES || byteOffset + byteLength > pagesByteLength) {
        throw new RangeError(
          `mznp.primitives[${idx}].pageSpans[${pageIdx}] range [${byteOffset}, ${byteOffset + byteLength}) exceeds pagesByteLength (${pagesByteLength}).`
        );
      }
      const dirPage = directory.pages[pageIdx]!;
      if (byteLength !== dirPage.byteLength) {
        throw new RangeError(
          `mznp.primitives[${idx}].pageSpans[${pageIdx}].byteLength (${byteLength}) disagrees with directory (${dirPage.byteLength}).`
        );
      }
      return Object.freeze({
        pageIndex,
        byteOffset,
        byteLength,
        clusterCount: _readNonNegativeInt(sp.clusterCount, 'pageSpan.clusterCount'),
        vertexCount: _readNonNegativeInt(sp.vertexCount, 'pageSpan.vertexCount'),
        triangleCount: _readNonNegativeInt(sp.triangleCount, 'pageSpan.triangleCount'),
        lodMin: _readNonNegativeInt(sp.lodMin, 'pageSpan.lodMin'),
        lodMax: _readNonNegativeInt(sp.lodMax, 'pageSpan.lodMax'),
      });
    });

    const rawStats = captureResourceFields(p.stats, statsFields, `mznp.primitives[${idx}].stats`);
    const stats: NanitePbrStreamPrimitiveStats = Object.freeze({
      levelCount: _readNonNegativeInt(rawStats.levelCount, 'stats.levelCount'),
      sourceTriangles: _readNonNegativeInt(rawStats.sourceTriangles, 'stats.sourceTriangles'),
      rootTriangles: _readNonNegativeInt(rawStats.rootTriangles, 'stats.rootTriangles'),
      totalDagTriangles: _readNonNegativeInt(rawStats.totalDagTriangles, 'stats.totalDagTriangles'),
      totalClusters: _readNonNegativeInt(rawStats.totalClusters, 'stats.totalClusters'),
      totalGroups: _readNonNegativeInt(rawStats.totalGroups, 'stats.totalGroups'),
      pageCount: _readNonNegativeInt(rawStats.pageCount, 'stats.pageCount'),
      rootPageBytes: _readNonNegativeInt(rawStats.rootPageBytes, 'stats.rootPageBytes'),
      totalPageBytes: _readNonNegativeInt(rawStats.totalPageBytes, 'stats.totalPageBytes'),
    });

    return Object.freeze({
      key: p.key,
      materialIndex: p.materialIndex,
      worldMatrix,
      localSphere: primSphere,
      localAabbMin,
      localAabbMax,
      texelFactor,
      spatialBounds: Object.freeze(spatialBounds),
      directory,
      pageSpans: Object.freeze(pageSpans),
      stats,
    });
  });

  return Object.freeze({
    format: 'mznp-v1',
    pagesUrl,
    pagesByteLength,
    localSphere,
    materials: Object.freeze(materials),
    primitives: Object.freeze(primitives),
  });
}

/**
 * Derive exact per-cluster DAG LOD level (`0` = finest leaf, higher = coarser ancestor) for every
 * page in a `NativeLodDirectory` directly from its group parent links (zero asset metadata change).
 */
export function computeDirectoryClusterLodLevels(directory: NativeLodDirectory): Uint8Array[] {
  const groupCount = directory.groups.length;
  const groupLevel = new Int32Array(groupCount);
  let changed = true;
  let iter = 0;
  while (changed && iter < groupCount + 2) {
    changed = false;
    iter++;
    for (let g = 0; g < groupCount; g++) {
      const childLvl = groupLevel[g]!;
      const parents = directory.groups[g]!.parents;
      for (let i = 0; i < parents.length; i++) {
        const pGroup = parents[i]!.group;
        if (pGroup >= 0 && pGroup < groupCount && childLvl + 1 > groupLevel[pGroup]!) {
          groupLevel[pGroup] = childLvl + 1;
          changed = true;
        }
      }
    }
  }
  const perPage: Uint8Array[] = directory.pages.map((p) => {
    const count = p.clusters instanceof Uint32Array ? p.clusters.length / 5 : p.clusters.length;
    return new Uint8Array(count);
  });
  for (let g = 0; g < groupCount; g++) {
    const lvl = Math.min(15, Math.max(0, groupLevel[g]!));
    const parts = directory.groups[g]!.parts;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      const dst = perPage[part.page];
      if (dst === undefined) {
        continue;
      }
      const end = Math.min(dst.length, part.firstCluster + part.numClusters);
      for (let c = part.firstCluster; c < end; c++) {
        dst[c] = lvl;
      }
    }
  }
  return perPage;
}

/**
 * Decode an `MZCP` v1 binary compact textured cluster page into ready-to-upload cluster records.
 *
 * Layout (little-endian):
 * - Header (16 B): `[magic='MZCP', version=1, clusterCount, reserved=0]`
 * - Per cluster:
 *   - `[vertexCount: u32, triangleCount: u32, wordCount: u32, reserved: u32]` (16 B)
 *   - `[aabbMin[0..3]: f32, aabbMax[0..3]: f32]` (24 B)
 *   - `words[0..wordCount]: u32` (`wordCount * 4` B)
 */
export function decodeCompactPageMzcp(
  buffer: ArrayBuffer,
  options?: {
    readonly cullMode?: 0 | 1 | 2;
    readonly blend?: boolean;
    readonly expectedClusterCount?: number;
    readonly lodLevels?: Uint8Array;
    readonly pageIndex?: number;
  }
): DecodedCompactCluster[] {
  if (buffer.byteLength < MZCP_HEADER_BYTES || (buffer.byteLength & 3) !== 0) {
    throw new RangeError(`Invalid MZCP page length: ${buffer.byteLength} bytes.`);
  }
  const view = new DataView(buffer);
  const magic = view.getUint32(0, true);
  if (magic !== MZCP_MAGIC) {
    throw new TypeError(`Invalid MZCP magic: 0x${magic.toString(16)}`);
  }
  const version = view.getUint32(4, true);
  if (version !== MZCP_VERSION) {
    throw new TypeError(`Unsupported MZCP version: ${version}`);
  }
  const clusterCount = view.getUint32(8, true);
  if (clusterCount === 0 || clusterCount > 256) {
    throw new RangeError(`MZCP clusterCount out of range: ${clusterCount}`);
  }
  if (options?.expectedClusterCount !== undefined && clusterCount !== options.expectedClusterCount) {
    throw new RangeError(
      `MZCP clusterCount (${clusterCount}) disagrees with expected (${options.expectedClusterCount}).`
    );
  }

  const tableEnd = MZCP_HEADER_BYTES + clusterCount * MZCP_CLUSTER_HEADER_BYTES;
  if (buffer.byteLength < tableEnd) {
    throw new RangeError(`MZCP page truncated before descriptor table end (${tableEnd} B).`);
  }
  const payloadWordsTotal = (buffer.byteLength - tableEnd) >>> 2;
  const payloadView = new Uint32Array(buffer, tableEnd, payloadWordsTotal);

  const cullMode = options?.cullMode;
  const blend = options?.blend;
  const lodLevels = options?.lodLevels;
  const pageIndex = options?.pageIndex;
  const out: DecodedCompactCluster[] = new Array(clusterCount);

  for (let i = 0; i < clusterCount; i++) {
    const base = MZCP_HEADER_BYTES + i * MZCP_CLUSTER_HEADER_BYTES;
    const wordOffset = view.getUint32(base, true);
    const wordCount = view.getUint32(base + 4, true);
    const vertexCount = view.getUint32(base + 8, true);
    const triangleCount = view.getUint32(base + 12, true);
    if (vertexCount === 0 || vertexCount > 256 || triangleCount === 0 || triangleCount > 128) {
      throw new RangeError(`MZCP cluster ${i} has invalid counts (v=${vertexCount}, t=${triangleCount}).`);
    }
    if (wordCount < 12 || wordCount > 4096 || wordOffset + wordCount > payloadWordsTotal) {
      throw new RangeError(
        `MZCP cluster ${i} payload slice [${wordOffset}, ${wordOffset + wordCount}) exceeds ${payloadWordsTotal} words.`
      );
    }
    const aabbMin: readonly [number, number, number] = [
      view.getFloat32(base + 16, true),
      view.getFloat32(base + 20, true),
      view.getFloat32(base + 24, true),
    ];
    const aabbMax: readonly [number, number, number] = [
      view.getFloat32(base + 28, true),
      view.getFloat32(base + 32, true),
      view.getFloat32(base + 36, true),
    ];

    // Copy into an owned Uint32Array<ArrayBuffer> so the page fetch buffer can be GC'd immediately.
    const words = new Uint32Array(wordCount);
    words.set(payloadView.subarray(wordOffset, wordOffset + wordCount));

    const lodLevel = lodLevels !== undefined && i < lodLevels.length ? lodLevels[i]! : undefined;
    out[i] = {
      words,
      vertexCount,
      triangleCount,
      aabbMin,
      aabbMax,
      ...(cullMode === undefined ? {} : { cullMode }),
      ...(blend === undefined ? {} : { blend }),
      ...(lodLevel === undefined ? {} : { lodLevel }),
      ...(pageIndex === undefined ? {} : { pageIndex }),
    };
  }

  return out;
}
