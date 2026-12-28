/**
 * MZN v1 (MapZeta Nanite Format v1) shared manifest, binary root (`MZRT`), SI-meter `f32` LOD
 * directory (`MZDR`), and self-contained geometry page (`MZPG`) descriptors & zero-copy readers.
 */

export const MZN_FORMAT = 'mzn-v1' as const;
export const MZN_VERSION = 1 as const;
export const MZRT_MAGIC = 0x54525a4d;
export const MZRT_VERSION = 0x00010000;
export const MZRT_HEADER_BYTES = 64;
export const MZRT_MAX_BYTES = 64 * 1024 * 1024;
export const MZDR_MAGIC = 0x52445a4d;
export const MZDR_VERSION = 1;
export const MZDR_HEADER_BYTES = 48;
export const MZPG_MAGIC = 0x47505a4d;
export const MZPG_VERSION = 1;
export const MZPG_HEADER_BYTES = 48;
export const MZN_PACK_INLINE_ROOT = 0xffff;
export const MZN_MAX_UV_SETS = 4;
export const MZN_MAX_GPU_CHUNKS_PER_PAGE = 64;

export const MZDR_NODE_FLAG_LEAF = 1 << 0;
export const MZDR_NODE_FLAG_INTERNAL = 1 << 1;
export const MZDR_NODE_FLAG_STOP_DESCENT = 1 << 16;
export const MZDR_CLUSTER_META_FULL_LEAF = 1 << 24;

export const MZPG_FLAG_WIDE_POS_DELTA = 1 << 3;
export const MZPG_FLAG_STRIP_TRIS = 1 << 4;
export const MZN_CLUSTER_FLAG_HAS_UV = 1 << 0;
export const MZN_CLUSTER_FLAG_RAW_TRIS = 1 << 1;
export const MZN_CLUSTER_FLAG_FULL_LEAF = 1 << 2;

export const MZRT_FLAG_HAS_TEXEL_TABLE = 1 << 0;
export const MZRT_FLAG_USES_MESHOPT = 1 << 1;
export const MZRT_FLAG_USES_ZSTD = 1 << 2;
export const MZRT_FLAG_HAS_FEATURES = 1 << 3;
export const MZRT_FLAG_BODY_ZSTD = 1 << 4;
export const MZRT_FLAG_COMPACT_INSTANCES = 1 << 5;
export const MZRT_COMPACT_FLAG_F64_TRANSLATIONS = 1 << 0;
export const MZRT_COMPACT_FLAG_MATERIAL_OVERRIDES = 1 << 1;
export const MZRT_COMPACT_FLAG_COMPONENT_IDS = 1 << 2;
export const MZRT_COMPACT_FLAG_U32_FLAGS = 1 << 3;
export const MZRT_TEXEL_FLAG_HAS_MESH_INDEX = 1 << 0;

export type MznCodecId = 0 | 1 | 2;
export type MznCodecName = 'raw' | 'meshopt' | 'meshopt-zstd';
export type MznPackModeName = 'range' | 'discrete';
export type MznAlphaMode = 'OPAQUE' | 'MASK' | 'BLEND';

export interface MznPackManifestEntry {
  readonly uri: string;
  readonly byteLength: number;
  readonly pageCount: number;
}

export interface MznMaterialManifestEntry {
  readonly name: string;
  readonly baseColorFactor: readonly [number, number, number, number];
  readonly roughnessFactor: number;
  readonly metallicFactor: number;
  readonly alphaMode: MznAlphaMode;
  readonly alphaCutoff: number;
  readonly doubleSided: boolean;
  readonly texCoord: number;
  readonly albedoTexCoord: number;
  readonly armTexCoord: number;
  readonly normalTexCoord: number;
}

export interface MznFeatureSidecarManifest {
  readonly uri: string;
  readonly totalBytes: number;
  readonly directoryBytes: number;
  readonly version: number;
}

export interface MznHlodCell {
  readonly cellId: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly proxyInstanceStart: number;
  readonly proxyInstanceCount: number;
  readonly fineInstanceStart: number;
  readonly fineInstanceCount: number;
  readonly switchScreenPixels: number;
}

export interface MznManifest {
  readonly format: 'mzn-v1';
  readonly version: 1;
  readonly coordinateSystem: {
    readonly upAxis: 'Z' | 'Y';
    readonly units: 'meters';
    readonly boundsMin: readonly [number, number, number];
    readonly boundsMax: readonly [number, number, number];
  };
  readonly streaming: {
    readonly pageBudgetBytes: number;
    readonly maxGpuChunksPerPage: number;
    readonly packMode: MznPackModeName;
    readonly codec: MznCodecName;
  };
  readonly root: {
    readonly uri: string;
    readonly byteLength: number;
    readonly crc32: number;
  };
  readonly packs: readonly MznPackManifestEntry[];
  readonly materials: readonly MznMaterialManifestEntry[];
  readonly featureSidecar: MznFeatureSidecarManifest | undefined;
  readonly hlodCells?: readonly MznHlodCell[] | undefined;
  readonly summary: {
    readonly meshCount: number;
    readonly instanceCount: number;
    readonly totalPages: number;
    readonly totalClusters: number;
    readonly sourceTriangles: number;
    readonly rootTriangles: number;
    readonly maxUvSets: number;
  };
}

export interface MznMeshRecord {
  readonly meshIndex: number;
  readonly origin: readonly [number, number, number];
  readonly aabbMin: readonly [number, number, number];
  readonly aabbMax: readonly [number, number, number];
  readonly posStepMeters: number;
  readonly uvStep: number;
  readonly materialIndex: number;
  readonly uvSetCount: number;
  readonly blend: boolean;
  readonly doubleSided: boolean;
  readonly alphaMask: boolean;
  readonly normBits: number;
  readonly globalPageStart: number;
  readonly localPageCount: number;
  readonly totalClusters: number;
  readonly nodeCount: number;
  readonly groupCount: number;
  readonly partCount: number;
  readonly mzdrByteOffset: number;
  readonly mzdrByteLength: number;
}

export interface MznInstanceRecord {
  readonly translation: readonly [number, number, number];
  readonly linearColMajor: readonly [number, number, number, number, number, number, number, number, number];
  readonly meshIndex: number;
  readonly materialOverride: number;
  readonly componentId: number;
  readonly flags: number;
}

export interface MznPageDirectoryEntry {
  readonly globalPageId: number;
  readonly meshIndex: number;
  readonly localPageIndex: number;
  readonly packIndex: number;
  readonly byteOffset: number;
  readonly compressedBytes: number;
  readonly uncompressedBytes: number;
  readonly clusterCount: number;
  readonly codecId: MznCodecId;
  readonly gpuChunkCount: number;
  readonly lodLevel: number;
  readonly mortonKey24: number;
}

export interface MznSpatialTexelCell {
  readonly aabbMin: readonly [number, number, number];
  readonly aabbMax: readonly [number, number, number];
  readonly texelFactor: number;
  readonly materialIndex: number;
  readonly meshIndex?: number | undefined;
}

/** Zero-copy TypedArray views over one mesh's SI-meter `f32` `MZDR v1` directory block. */
export interface MznMeshDirectoryView {
  readonly meshIndex: number;
  readonly nodeCount: number;
  readonly rootCount: number;
  readonly clusterCount: number;
  readonly localPageCount: number;
  readonly groupCount: number;
  readonly partCount: number;
  readonly parentCount: number;
  readonly groupPageLinkCount: number;
  readonly locationCount: number;
  readonly parentClusterCount: number;
  readonly levelCount: number;
  /** `nodeCount * 4 * 16` u32 words (same underlying bytes as `nodeFloats`). */
  readonly nodeWords: Uint32Array;
  readonly nodeFloats: Float32Array;
  readonly roots: Uint32Array;
  /** `clusterCount * 6` u32 words (`[cx, cy, cz, r, lodError, packedMeta]` in SI meters). */
  readonly clusterLodWords: Uint32Array;
  readonly clusterLodFloats: Float32Array;
  readonly pageClusterOffsets: Uint32Array;
  /** `groupCount * 6` u32: `[pageListOff, pageListCnt, partOff, partCnt, parentOff, parentCnt]`. */
  readonly groups: Uint32Array;
  readonly groupPageList: Uint32Array;
  /** `partCount * 6` u32: `[localPage, firstClusterInPage, numClusters, leafCounter, locOff, locCnt]`. */
  readonly parts: Uint32Array;
  readonly partLocations: Uint32Array;
  /** `parentCount * 4` u32: `[parentGroup, parentPart, clusterOff, clusterCnt]`. */
  readonly parents: Uint32Array;
  readonly parentClusters: Uint32Array;
}

export interface ParsedMznRoot {
  readonly buffer: ArrayBuffer;
  readonly flags: number;
  readonly totalBytes: number;
  readonly bodyCrc32: number;
  readonly meshes: readonly MznMeshRecord[];
  readonly instances: readonly MznInstanceRecord[];
  readonly directories: readonly MznMeshDirectoryView[];
  readonly pageDirectory: readonly MznPageDirectoryEntry[];
  readonly texelCells: readonly MznSpatialTexelCell[];
  readonly rootPagesOffset: number;
  readonly rootPagesBytes: number;
}

/** Prepacked GPU-ready page transferred zero-copy from Resource Worker to Scene Worker. */
export interface MznPrepackedPage {
  readonly globalPageId: number;
  readonly meshIndex: number;
  readonly localPageIndex: number;
  readonly chunkCount: number;
  readonly clusterCount: number;
  readonly totalVertices: number;
  readonly totalTriangles: number;
  readonly compressedBytes: number;
  readonly fromCache: boolean;
  readonly decodeMs: number;
  /** Tightly packed `chunkCount * 4096` u32 words (ready for coalesced `queue.writeBuffer`). */
  readonly chunkWords: Uint32Array<ArrayBuffer>;
  /** Exact used words per chunk (`len == chunkCount`). */
  readonly chunkUsedWords: Uint32Array<ArrayBuffer>;
  /** Per-cluster local chunk index (`0..chunkCount-1`). */
  readonly clusterChunkIndex: Uint16Array<ArrayBuffer>;
  /** Per-cluster word offset inside its chunk (`0..4095`). */
  readonly clusterWordOffset: Uint16Array<ArrayBuffer>;
  /** Per-cluster vertex count (`1..256`). */
  readonly clusterVertexCount: Uint16Array<ArrayBuffer>;
  /** Per-cluster triangle count (`1..128`). */
  readonly clusterTriangleCount: Uint16Array<ArrayBuffer>;
  /** Per-cluster DAG LOD level (`0..255`). */
  readonly clusterLodLevel: Uint8Array<ArrayBuffer>;
  /** Per-cluster tight local AABB `[minX, minY, minZ, maxX, maxY, maxZ] * clusterCount`. */
  readonly clusterBounds: Float32Array<ArrayBuffer>;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/** Standard IEEE 802.3 CRC-32 matching Rust `crc32_ieee`. */
export function crc32Ieee(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function _asObj(v: unknown, label: string): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    throw new TypeError(`Invalid MZN ${label}: expected object.`);
  }
  return v as Record<string, unknown>;
}

function _asFiniteNum(v: unknown, label: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`Invalid MZN ${label}: expected finite number.`);
  }
  return v;
}

function _asVec3(v: unknown, label: string): readonly [number, number, number] {
  if (!Array.isArray(v) || v.length !== 3) {
    throw new TypeError(`Invalid MZN ${label}: expected 3-tuple.`);
  }
  return [_asFiniteNum(v[0], label), _asFiniteNum(v[1], label), _asFiniteNum(v[2], label)];
}

function _asVec4(v: unknown, label: string): readonly [number, number, number, number] {
  if (!Array.isArray(v) || v.length !== 4) {
    throw new TypeError(`Invalid MZN ${label}: expected 4-tuple.`);
  }
  return [
    _asFiniteNum(v[0], label),
    _asFiniteNum(v[1], label),
    _asFiniteNum(v[2], label),
    _asFiniteNum(v[3], label),
  ];
}

/** Validate and parse an `<name>.mzn.json` manifest object. */
export function readMznManifest(raw: unknown): MznManifest {
  const obj = _asObj(raw, 'manifest');
  if (obj.format !== MZN_FORMAT || obj.version !== MZN_VERSION) {
    throw new TypeError(
      `Unsupported MZN manifest format/version: ${String(obj.format)}/${String(obj.version)}.`
    );
  }
  const cs = _asObj(obj.coordinateSystem, 'coordinateSystem');
  const upAxis = cs.upAxis === 'Y' ? 'Y' : 'Z';
  const st = _asObj(obj.streaming, 'streaming');
  const codec = st.codec;
  if (codec !== 'raw' && codec !== 'meshopt' && codec !== 'meshopt-zstd') {
    throw new TypeError(`Unsupported MZN codec: ${String(codec)}.`);
  }
  const packMode = st.packMode;
  if (packMode !== 'range' && packMode !== 'discrete') {
    throw new TypeError(`Unsupported MZN packMode: ${String(packMode)}.`);
  }
  const rootObj = _asObj(obj.root, 'root');
  if (typeof rootObj.uri !== 'string' || rootObj.uri.length === 0) {
    throw new TypeError('Invalid MZN root.uri.');
  }
  if (!Array.isArray(obj.packs)) {
    throw new TypeError('Invalid MZN packs array.');
  }
  const packs: MznPackManifestEntry[] = obj.packs.map((p, idx) => {
    const po = _asObj(p, `packs[${idx}]`);
    if (typeof po.uri !== 'string' || po.uri.length === 0) {
      throw new TypeError(`Invalid MZN packs[${idx}].uri.`);
    }
    return {
      uri: po.uri,
      byteLength: _asFiniteNum(po.byteLength, `packs[${idx}].byteLength`),
      pageCount: _asFiniteNum(po.pageCount, `packs[${idx}].pageCount`),
    };
  });
  if (!Array.isArray(obj.materials)) {
    throw new TypeError('Invalid MZN materials array.');
  }
  const materials: MznMaterialManifestEntry[] = obj.materials.map((m, idx) => {
    const mo = _asObj(m, `materials[${idx}]`);
    const alphaMode: MznAlphaMode =
      mo.alphaMode === 'BLEND' ? 'BLEND' : mo.alphaMode === 'MASK' ? 'MASK' : 'OPAQUE';
    const tc = Math.min(3, Math.max(0, Math.floor(Number(mo.texCoord ?? 0))));
    return {
      name: typeof mo.name === 'string' ? mo.name : `material_${idx}`,
      baseColorFactor: _asVec4(mo.baseColorFactor ?? [1, 1, 1, 1], `materials[${idx}].baseColorFactor`),
      roughnessFactor: _asFiniteNum(mo.roughnessFactor ?? 1, `materials[${idx}].roughnessFactor`),
      metallicFactor: _asFiniteNum(mo.metallicFactor ?? 0, `materials[${idx}].metallicFactor`),
      alphaMode,
      alphaCutoff: _asFiniteNum(mo.alphaCutoff ?? 0.5, `materials[${idx}].alphaCutoff`),
      doubleSided: mo.doubleSided === true,
      texCoord: tc,
      albedoTexCoord: Math.min(3, Math.max(0, Math.floor(Number(mo.albedoTexCoord ?? tc)))),
      armTexCoord: Math.min(3, Math.max(0, Math.floor(Number(mo.armTexCoord ?? tc)))),
      normalTexCoord: Math.min(3, Math.max(0, Math.floor(Number(mo.normalTexCoord ?? tc)))),
    };
  });

  let featureSidecar: MznFeatureSidecarManifest | undefined;
  if (obj.featureSidecar !== null && obj.featureSidecar !== undefined) {
    const fsObj = _asObj(obj.featureSidecar, 'featureSidecar');
    if (typeof fsObj.uri !== 'string' || fsObj.uri.length === 0) {
      throw new TypeError('Invalid MZN featureSidecar.uri.');
    }
    featureSidecar = {
      uri: fsObj.uri,
      totalBytes: _asFiniteNum(fsObj.totalBytes, 'featureSidecar.totalBytes'),
      directoryBytes: _asFiniteNum(fsObj.directoryBytes, 'featureSidecar.directoryBytes'),
      version: _asFiniteNum(fsObj.version ?? 3, 'featureSidecar.version'),
    };
  }

  let hlodCells: MznHlodCell[] | undefined;
  if (obj.hlodCells !== null && obj.hlodCells !== undefined) {
    if (!Array.isArray(obj.hlodCells)) {
      throw new TypeError('Invalid MZN hlodCells array.');
    }
    hlodCells = obj.hlodCells.map((c, idx) => {
      const co = _asObj(c, `hlodCells[${idx}]`);
      const cellId = Math.floor(_asFiniteNum(co.cellId, `hlodCells[${idx}].cellId`));
      const proxyInstanceStart = Math.floor(
        _asFiniteNum(co.proxyInstanceStart, `hlodCells[${idx}].proxyInstanceStart`)
      );
      const proxyInstanceCount = Math.floor(
        _asFiniteNum(co.proxyInstanceCount, `hlodCells[${idx}].proxyInstanceCount`)
      );
      const fineInstanceStart = Math.floor(
        _asFiniteNum(co.fineInstanceStart, `hlodCells[${idx}].fineInstanceStart`)
      );
      const fineInstanceCount = Math.floor(
        _asFiniteNum(co.fineInstanceCount, `hlodCells[${idx}].fineInstanceCount`)
      );
      const switchScreenPixels = _asFiniteNum(
        co.switchScreenPixels,
        `hlodCells[${idx}].switchScreenPixels`
      );
      if (
        cellId < 0 ||
        proxyInstanceStart < 0 ||
        proxyInstanceCount < 0 ||
        fineInstanceStart < 0 ||
        fineInstanceCount < 0 ||
        switchScreenPixels <= 0
      ) {
        throw new RangeError(`Invalid MZN hlodCells[${idx}] range or threshold.`);
      }
      return {
        cellId,
        boundsMin: _asVec3(co.boundsMin, `hlodCells[${idx}].boundsMin`),
        boundsMax: _asVec3(co.boundsMax, `hlodCells[${idx}].boundsMax`),
        proxyInstanceStart,
        proxyInstanceCount,
        fineInstanceStart,
        fineInstanceCount,
        switchScreenPixels,
      };
    });
  }

  const sum = _asObj(obj.summary, 'summary');
  return {
    format: MZN_FORMAT,
    version: MZN_VERSION,
    coordinateSystem: {
      upAxis,
      units: 'meters',
      boundsMin: _asVec3(cs.boundsMin, 'coordinateSystem.boundsMin'),
      boundsMax: _asVec3(cs.boundsMax, 'coordinateSystem.boundsMax'),
    },
    streaming: {
      pageBudgetBytes: _asFiniteNum(st.pageBudgetBytes, 'streaming.pageBudgetBytes'),
      maxGpuChunksPerPage: _asFiniteNum(st.maxGpuChunksPerPage ?? 64, 'streaming.maxGpuChunksPerPage'),
      packMode,
      codec,
    },
    root: {
      uri: rootObj.uri,
      byteLength: _asFiniteNum(rootObj.byteLength, 'root.byteLength'),
      crc32: _asFiniteNum(rootObj.crc32 ?? 0, 'root.crc32') >>> 0,
    },
    packs,
    materials,
    featureSidecar,
    ...(hlodCells !== undefined && hlodCells.length > 0 ? { hlodCells } : {}),
    summary: {
      meshCount: _asFiniteNum(sum.meshCount, 'summary.meshCount'),
      instanceCount: _asFiniteNum(sum.instanceCount, 'summary.instanceCount'),
      totalPages: _asFiniteNum(sum.totalPages, 'summary.totalPages'),
      totalClusters: _asFiniteNum(sum.totalClusters, 'summary.totalClusters'),
      sourceTriangles: _asFiniteNum(sum.sourceTriangles, 'summary.sourceTriangles'),
      rootTriangles: _asFiniteNum(sum.rootTriangles, 'summary.rootTriangles'),
      maxUvSets: _asFiniteNum(sum.maxUvSets ?? 0, 'summary.maxUvSets'),
    },
  };
}

/** Zero-copy view builder for one `MZDR v1` directory block inside `buffer`. */
export function parseMznMeshDirectory(
  buffer: ArrayBuffer,
  byteOffset: number,
  byteLength: number,
  meshIndex: number,
  localPageCount: number
): MznMeshDirectoryView {
  if (
    byteOffset < 0 ||
    byteLength < MZDR_HEADER_BYTES ||
    byteOffset + byteLength > buffer.byteLength ||
    byteOffset % 4 !== 0
  ) {
    throw new RangeError(`Invalid MZDR span for mesh ${meshIndex}.`);
  }
  const hdr = new Uint32Array(buffer, byteOffset, 12);
  if (hdr[0] !== MZDR_MAGIC || hdr[1] !== MZDR_VERSION) {
    throw new RangeError(`Invalid MZDR magic/version for mesh ${meshIndex}.`);
  }
  const nodeCount = hdr[2]!;
  const rootCount = hdr[3]!;
  const clusterCount = hdr[4]!;
  const groupCount = hdr[5]!;
  const partCount = hdr[6]!;
  const parentCount = hdr[7]!;
  const groupPageLinkCount = hdr[8]!;
  const locationCount = hdr[9]!;
  const parentClusterCount = hdr[10]!;
  const levelCount = hdr[11]!;

  if (nodeCount < 1 || rootCount < 1 || clusterCount < 1 || groupCount < 1 || partCount < 1) {
    throw new RangeError(`Empty MZDR table counts for mesh ${meshIndex}.`);
  }

  let cursor = byteOffset + MZDR_HEADER_BYTES;
  const takeU32 = (count: number): Uint32Array => {
    const bytes = count * 4;
    if (cursor + bytes > byteOffset + byteLength) {
      throw new RangeError(`MZDR truncated while reading ${count} u32 words for mesh ${meshIndex}.`);
    }
    const view = new Uint32Array(buffer, cursor, count);
    cursor += bytes;
    return view;
  };

  const nodeWordCount = nodeCount * 4 * 16;
  const nodeStart = cursor;
  const nodeWords = takeU32(nodeWordCount);
  const nodeFloats = new Float32Array(buffer, nodeStart, nodeWordCount);
  const roots = takeU32(rootCount);
  const clusterLodStart = cursor;
  const clusterLodWords = takeU32(clusterCount * 6);
  const clusterLodFloats = new Float32Array(buffer, clusterLodStart, clusterCount * 6);
  const pageClusterOffsets = takeU32(localPageCount + 1);
  const groups = takeU32(groupCount * 6);
  const groupPageList = takeU32(groupPageLinkCount);
  const parts = takeU32(partCount * 6);
  const partLocations = takeU32(locationCount);
  const parents = takeU32(parentCount * 4);
  const parentClusters = takeU32(parentClusterCount);

  if (pageClusterOffsets[localPageCount] !== clusterCount) {
    throw new RangeError(`MZDR pageClusterOffsets mismatch for mesh ${meshIndex}.`);
  }

  return {
    meshIndex,
    nodeCount,
    rootCount,
    clusterCount,
    localPageCount,
    groupCount,
    partCount,
    parentCount,
    groupPageLinkCount,
    locationCount,
    parentClusterCount,
    levelCount,
    nodeWords,
    nodeFloats,
    roots,
    clusterLodWords,
    clusterLodFloats,
    pageClusterOffsets,
    groups,
    groupPageList,
    parts,
    partLocations,
    parents,
    parentClusters,
  };
}

/** Validate and parse `<name>.root.bin` (`MZRT v1`) with optional CRC-32 verification. */
export function parseMznRootBin(buffer: ArrayBuffer, verifyCrc = true): ParsedMznRoot {
  if (
    buffer.byteLength < MZRT_HEADER_BYTES ||
    buffer.byteLength > MZRT_MAX_BYTES ||
    buffer.byteLength % 16 !== 0
  ) {
    throw new RangeError(`Invalid MZRT size: ${buffer.byteLength}.`);
  }
  const hdr = new Uint32Array(buffer, 0, 16);
  if (hdr[0] !== MZRT_MAGIC || hdr[1] !== MZRT_VERSION || hdr[2] !== buffer.byteLength) {
    throw new RangeError('Invalid MZRT header magic, version, or totalBytes.');
  }
  const flags = hdr[3]!;
  const sceneOff = hdr[4]!;
  const sceneLen = hdr[5]!;
  const mzdrOff = hdr[6]!;
  const mzdrLen = hdr[7]!;
  const pageDirOff = hdr[8]!;
  const pageDirLen = hdr[9]!;
  const rootPagesOff = hdr[10]!;
  const rootPagesLen = hdr[11]!;
  const texelOff = hdr[12]!;
  const texelLen = hdr[13]!;
  const totalGlobalPages = hdr[14]!;
  const bodyCrc32 = hdr[15]!;

  if (verifyCrc && bodyCrc32 !== 0) {
    const actualCrc = crc32Ieee(new Uint8Array(buffer, MZRT_HEADER_BYTES));
    if (actualCrc !== bodyCrc32) {
      throw new RangeError(
        `MZRT body CRC-32 mismatch: expected 0x${bodyCrc32.toString(16)}, got 0x${actualCrc.toString(16)}.`
      );
    }
  }

  const checkRange = (off: number, len: number, name: string): void => {
    if (len === 0) {
      return;
    }
    if (off < MZRT_HEADER_BYTES || off % 16 !== 0 || off + len > buffer.byteLength) {
      throw new RangeError(`Invalid MZRT ${name} section range (${off}..${off + len}).`);
    }
  };
  checkRange(sceneOff, sceneLen, 'SCENE_TABLE');
  checkRange(mzdrOff, mzdrLen, 'MZDR');
  checkRange(pageDirOff, pageDirLen, 'PAGE_DIRECTORY');
  checkRange(rootPagesOff, rootPagesLen, 'ROOT_PAGES');
  checkRange(texelOff, texelLen, 'SPATIAL_TEXEL_TABLE');

  const dv = new DataView(buffer);
  const meshCount = dv.getUint32(sceneOff, true);
  const instanceCount = dv.getUint32(sceneOff + 4, true);
  const isCompactInstances = (flags & MZRT_FLAG_COMPACT_INSTANCES) !== 0;
  const minSceneHeaderAndMeshes = 16 + meshCount * 96;
  if (sceneLen < minSceneHeaderAndMeshes) {
    throw new RangeError('MZRT SCENE_TABLE truncated.');
  }
  if (!isCompactInstances && sceneLen < minSceneHeaderAndMeshes + instanceCount * 80) {
    throw new RangeError('MZRT SCENE_TABLE truncated.');
  }

  const meshes: MznMeshRecord[] = new Array(meshCount);
  const directories: MznMeshDirectoryView[] = new Array(meshCount);
  let cursor = sceneOff + 16;
  for (let i = 0; i < meshCount; i++, cursor += 96) {
    const flagsAndUv = dv.getUint32(cursor + 60, true);
    const localPageCount = dv.getUint32(cursor + 68, true);
    const mzdrRelOff = dv.getUint32(cursor + 88, true);
    const mzdrRelLen = dv.getUint32(cursor + 92, true);
    const mesh: MznMeshRecord = {
      meshIndex: i,
      origin: [
        dv.getFloat64(cursor, true),
        dv.getFloat64(cursor + 8, true),
        dv.getFloat64(cursor + 16, true),
      ],
      aabbMin: [
        dv.getFloat32(cursor + 24, true),
        dv.getFloat32(cursor + 28, true),
        dv.getFloat32(cursor + 32, true),
      ],
      aabbMax: [
        dv.getFloat32(cursor + 36, true),
        dv.getFloat32(cursor + 40, true),
        dv.getFloat32(cursor + 44, true),
      ],
      posStepMeters: dv.getFloat32(cursor + 48, true),
      uvStep: dv.getFloat32(cursor + 52, true),
      materialIndex: dv.getUint32(cursor + 56, true),
      uvSetCount: flagsAndUv & 7,
      blend: (flagsAndUv & (1 << 3)) !== 0,
      doubleSided: (flagsAndUv & (1 << 4)) !== 0,
      alphaMask: (flagsAndUv & (1 << 5)) !== 0,
      normBits: (flagsAndUv >>> 8) & 0xff,
      globalPageStart: dv.getUint32(cursor + 64, true),
      localPageCount,
      totalClusters: dv.getUint32(cursor + 72, true),
      nodeCount: dv.getUint32(cursor + 76, true),
      groupCount: dv.getUint32(cursor + 80, true),
      partCount: dv.getUint32(cursor + 84, true),
      mzdrByteOffset: mzdrRelOff,
      mzdrByteLength: mzdrRelLen,
    };
    meshes[i] = mesh;
    directories[i] = parseMznMeshDirectory(buffer, mzdrOff + mzdrRelOff, mzdrRelLen, i, localPageCount);
  }

  const instances: MznInstanceRecord[] = new Array(instanceCount);
  if (isCompactInstances) {
    const sceneEnd = sceneOff + sceneLen;
    const uniqueLinearCount = dv.getUint32(sceneOff + 8, true);
    const compactFlags = dv.getUint32(sceneOff + 12, true);
    if (uniqueLinearCount === 0 && instanceCount > 0) {
      throw new RangeError('MZRT compact SCENE_TABLE uniqueLinearCount is zero.');
    }
    const needBounds = (bytes: number): void => {
      if (cursor + bytes > sceneEnd) {
        throw new RangeError('MZRT compact SCENE_TABLE truncated.');
      }
    };
    const alignCursor = (align: number): void => {
      const rem = (cursor - sceneOff) % align;
      if (rem !== 0) {
        cursor += align - rem;
      }
    };

    needBounds(32);
    const originX = dv.getFloat64(cursor, true);
    const originY = dv.getFloat64(cursor + 8, true);
    const originZ = dv.getFloat64(cursor + 16, true);
    cursor += 32;

    const linearBytes = uniqueLinearCount * 9 * 4;
    needBounds(linearBytes);
    const uniqueLinears: (readonly [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ])[] = new Array(uniqueLinearCount);
    const linFloats = new Float32Array(buffer, cursor, uniqueLinearCount * 9);
    for (let u = 0; u < uniqueLinearCount; u++) {
      uniqueLinears[u] = [
        linFloats[u]!,
        linFloats[uniqueLinearCount + u]!,
        linFloats[uniqueLinearCount * 2 + u]!,
        linFloats[uniqueLinearCount * 3 + u]!,
        linFloats[uniqueLinearCount * 4 + u]!,
        linFloats[uniqueLinearCount * 5 + u]!,
        linFloats[uniqueLinearCount * 6 + u]!,
        linFloats[uniqueLinearCount * 7 + u]!,
        linFloats[uniqueLinearCount * 8 + u]!,
      ];
    }
    cursor += linearBytes;

    const useF64T = (compactFlags & MZRT_COMPACT_FLAG_F64_TRANSLATIONS) !== 0;
    let txArr64: Float64Array | undefined;
    let tyArr64: Float64Array | undefined;
    let tzArr64: Float64Array | undefined;
    let txArr32: Float32Array | undefined;
    let tyArr32: Float32Array | undefined;
    let tzArr32: Float32Array | undefined;
    if (useF64T) {
      alignCursor(8);
      needBounds(instanceCount * 3 * 8);
      txArr64 = new Float64Array(buffer, cursor, instanceCount);
      tyArr64 = new Float64Array(buffer, cursor + instanceCount * 8, instanceCount);
      tzArr64 = new Float64Array(buffer, cursor + instanceCount * 16, instanceCount);
      cursor += instanceCount * 3 * 8;
    } else {
      needBounds(instanceCount * 3 * 4);
      txArr32 = new Float32Array(buffer, cursor, instanceCount);
      tyArr32 = new Float32Array(buffer, cursor + instanceCount * 4, instanceCount);
      tzArr32 = new Float32Array(buffer, cursor + instanceCount * 8, instanceCount);
      cursor += instanceCount * 3 * 4;
    }

    const linearIdxU16 = uniqueLinearCount <= 65535;
    let linearIdx16: Uint16Array | undefined;
    let linearIdx32: Uint32Array | undefined;
    if (linearIdxU16) {
      needBounds(instanceCount * 2);
      linearIdx16 = new Uint16Array(buffer, cursor, instanceCount);
      cursor += instanceCount * 2;
      alignCursor(4);
    } else {
      needBounds(instanceCount * 4);
      linearIdx32 = new Uint32Array(buffer, cursor, instanceCount);
      cursor += instanceCount * 4;
    }

    const meshIdxU16 = meshCount <= 65535;
    let meshIdx16: Uint16Array | undefined;
    let meshIdx32: Uint32Array | undefined;
    if (meshIdxU16) {
      needBounds(instanceCount * 2);
      meshIdx16 = new Uint16Array(buffer, cursor, instanceCount);
      cursor += instanceCount * 2;
      alignCursor(4);
    } else {
      needBounds(instanceCount * 4);
      meshIdx32 = new Uint32Array(buffer, cursor, instanceCount);
      cursor += instanceCount * 4;
    }

    let matOverrides: Uint32Array | undefined;
    if ((compactFlags & MZRT_COMPACT_FLAG_MATERIAL_OVERRIDES) !== 0) {
      needBounds(instanceCount * 4);
      matOverrides = new Uint32Array(buffer, cursor, instanceCount);
      cursor += instanceCount * 4;
    }
    let compIds: Uint32Array | undefined;
    if ((compactFlags & MZRT_COMPACT_FLAG_COMPONENT_IDS) !== 0) {
      needBounds(instanceCount * 4);
      compIds = new Uint32Array(buffer, cursor, instanceCount);
      cursor += instanceCount * 4;
    }
    let flags32: Uint32Array | undefined;
    let flags8: Uint8Array | undefined;
    if ((compactFlags & MZRT_COMPACT_FLAG_U32_FLAGS) !== 0) {
      needBounds(instanceCount * 4);
      flags32 = new Uint32Array(buffer, cursor, instanceCount);
      cursor += instanceCount * 4;
    } else {
      needBounds(instanceCount);
      flags8 = new Uint8Array(buffer, cursor, instanceCount);
      cursor += instanceCount;
    }

    for (let i = 0; i < instanceCount; i++) {
      const linIdx = linearIdxU16 ? linearIdx16![i]! : linearIdx32![i]!;
      const linearColMajor = uniqueLinears[linIdx];
      if (linearColMajor === undefined) {
        throw new RangeError(`MZRT compact instance ${i} linearIndex ${linIdx} out of bounds.`);
      }
      const meshIndex = meshIdxU16 ? meshIdx16![i]! : meshIdx32![i]!;
      if (meshIndex >= meshCount) {
        throw new RangeError(`MZRT compact instance ${i} meshIndex ${meshIndex} out of bounds.`);
      }
      instances[i] = {
        translation: useF64T
          ? [txArr64![i]!, tyArr64![i]!, tzArr64![i]!]
          : [originX + txArr32![i]!, originY + tyArr32![i]!, originZ + tzArr32![i]!],
        linearColMajor,
        meshIndex,
        materialOverride: matOverrides !== undefined ? matOverrides[i]! : 0xffffffff,
        componentId: compIds !== undefined ? compIds[i]! : i,
        flags: flags32 !== undefined ? flags32[i]! : flags8![i]!,
      };
    }
  } else {
    for (let i = 0; i < instanceCount; i++, cursor += 80) {
      instances[i] = {
        translation: [
          dv.getFloat64(cursor, true),
          dv.getFloat64(cursor + 8, true),
          dv.getFloat64(cursor + 16, true),
        ],
        linearColMajor: [
          dv.getFloat32(cursor + 24, true),
          dv.getFloat32(cursor + 28, true),
          dv.getFloat32(cursor + 32, true),
          dv.getFloat32(cursor + 36, true),
          dv.getFloat32(cursor + 40, true),
          dv.getFloat32(cursor + 44, true),
          dv.getFloat32(cursor + 48, true),
          dv.getFloat32(cursor + 52, true),
          dv.getFloat32(cursor + 56, true),
        ],
        meshIndex: dv.getUint32(cursor + 60, true),
        materialOverride: dv.getUint32(cursor + 64, true),
        componentId: dv.getUint32(cursor + 68, true),
        flags: dv.getUint32(cursor + 72, true),
      };
    }
  }

  if (pageDirLen < totalGlobalPages * 32) {
    throw new RangeError('MZRT PAGE_DIRECTORY truncated.');
  }
  const pageDirectory: MznPageDirectoryEntry[] = new Array(totalGlobalPages);
  for (let i = 0; i < totalGlobalPages; i++) {
    const base = pageDirOff + i * 32;
    const offLo = dv.getUint32(base + 8, true);
    const offHi = dv.getUint32(base + 12, true);
    const codecRaw = dv.getUint8(base + 26);
    if (codecRaw !== 0 && codecRaw !== 1 && codecRaw !== 2) {
      throw new RangeError(`Unsupported MZN codecId ${codecRaw} in pageDirectory[${i}].`);
    }
    const meta = dv.getUint32(base + 28, true);
    pageDirectory[i] = {
      globalPageId: i,
      meshIndex: dv.getUint32(base, true),
      localPageIndex: dv.getUint16(base + 4, true),
      packIndex: dv.getUint16(base + 6, true),
      byteOffset: offLo + offHi * 4294967296,
      compressedBytes: dv.getUint32(base + 16, true),
      uncompressedBytes: dv.getUint32(base + 20, true),
      clusterCount: dv.getUint16(base + 24, true),
      codecId: codecRaw,
      gpuChunkCount: dv.getUint8(base + 27),
      lodLevel: meta & 0xff,
      mortonKey24: meta >>> 8,
    };
  }

  const texelCells: MznSpatialTexelCell[] = [];
  if (texelLen >= 16) {
    const cellCount = dv.getUint32(texelOff, true);
    const texelFlags = dv.getUint32(texelOff + 4, true);
    const hasMeshIndex = (texelFlags & MZRT_TEXEL_FLAG_HAS_MESH_INDEX) !== 0;
    const minTexelBytes = 16 + cellCount * 32 + (hasMeshIndex ? cellCount * 4 : 0);
    if (texelLen < minTexelBytes) {
      throw new RangeError('MZRT SPATIAL_TEXEL_TABLE truncated.');
    }
    const meshIdxBase = texelOff + 16 + cellCount * 32;
    for (let i = 0; i < cellCount; i++) {
      const base = texelOff + 16 + i * 32;
      const meshIndex = hasMeshIndex ? dv.getUint32(meshIdxBase + i * 4, true) : undefined;
      texelCells.push({
        aabbMin: [dv.getFloat32(base, true), dv.getFloat32(base + 4, true), dv.getFloat32(base + 8, true)],
        aabbMax: [
          dv.getFloat32(base + 12, true),
          dv.getFloat32(base + 16, true),
          dv.getFloat32(base + 20, true),
        ],
        texelFactor: dv.getFloat32(base + 24, true),
        materialIndex: dv.getUint32(base + 28, true),
        ...(meshIndex === undefined ? {} : { meshIndex }),
      });
    }
  }

  return {
    buffer,
    flags,
    totalBytes: buffer.byteLength,
    bodyCrc32,
    meshes,
    instances,
    directories,
    pageDirectory,
    texelCells,
    rootPagesOffset: rootPagesOff,
    rootPagesBytes: rootPagesLen,
  };
}

function _popcount32(value: number): number {
  let x = value >>> 0;
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function _stripBitMask(value: number, index: number): number {
  return -((value >>> (index & 31)) & 1);
}

function _stripIndexBitsCpu(words: Uint32Array, indexBaseWord: number, offset: number): number {
  const wordIdx = indexBaseWord + (offset >> 5);
  const shift = offset & 31;
  const lo = words[wordIdx]! >>> 0;
  if (shift === 0) {
    return lo;
  }
  const hi = words[wordIdx + 1]! >>> 0;
  return ((lo >>> shift) | (hi << (32 - shift))) >>> 0;
}

/**
 * Decode one triangle from a UE5.9 native compressed triangle strip stored in `chunkBank` or `MZPG`.
 * Ported from Epic Games UE5.9 NaniteTranscode.usf (commit 726c6b8ecaf688541ecab4dac2c4829a86afec84).
 * Copyright Epic Games, Inc. All Rights Reserved.
 */
export function decodeStripTriangleCpu(
  words: Uint32Array,
  stripBaseWord: number,
  triCount: number,
  triangle: number
): [number, number, number] {
  const dwords = Math.ceil(triCount / 32);
  const indexBaseWord = stripBaseWord + 2 + dwords * 3;
  const refPrefixes = words[stripBaseWord]! >>> 0;
  const newPrefixes = words[stripBaseWord + 1]! >>> 0;
  const dword = triangle >>> 5;
  const b = triangle & 31;
  const maskBase = stripBaseWord + 2 + dword * 3;
  const s = words[maskBase]! >>> 0;
  const l = words[maskBase + 1]! >>> 0;
  const w = words[maskBase + 2]! >>> 0;
  const sl = (s & l) >>> 0;
  const heads = ((sl | ~s) & w) >>> 0;
  const before = b === 0 ? 0 : ((1 << b) - 1) >>> 0;
  let refBefore = 0;
  let newBefore = 0;
  if (dword !== 0) {
    refBefore = (refPrefixes >>> ((dword - 1) * 10)) & 1023;
    newBefore = (newPrefixes >>> ((dword - 1) * 10)) & 1023;
  }
  const refs = refBefore + _popcount32(sl & before) * 2 + _popcount32(w & before);
  const news = newBefore + _popcount32(s & before) * 2 + b - (refs - refBefore);
  const start = _stripBitMask(s, b);
  const left = _stripBitMask(l, b);
  const reference = _stripBitMask(w, b);
  const previous = (news - 1) >>> 0;
  let data = _stripIndexBitsCpu(words, indexBaseWord, (refs + ~start) * 5);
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
    const prev = b - 1;
    const prevStart = _stripBitMask(s, prev);
    const prevHead = _stripBitMask(heads, prev);
    const prevNew = prevStart & (3 - ((((l >>> prev) & 1) * 2) | ((w >>> prev) & 1)));
    ry = (previous + (prevHead & (prevNew - (data & 31)))) >>> 0;
    rz = (news + (reference & (-1 - ((data >>> 5) & 31)))) >>> 0;
    const search = (s | (l ^ (left >>> 0))) & before;
    const found = 31 - Math.clz32(search >>> 0);
    const foundStart = _stripBitMask(s, found);
    const foundBefore = found === 0 ? 0 : ((1 << found) - 1) >>> 0;
    const foundRefs = refBefore + _popcount32(sl & foundBefore) * 2 + _popcount32(w & foundBefore);
    const foundNews = newBefore + _popcount32(s & foundBefore) * 2 + found - (foundRefs - refBefore);
    const foundCount = ((l >>> found) & 1) * 2 + ((w >>> found) & 1);
    const readOffset = foundStart !== 0 ? left : 1;
    const foundIndex =
      (foundNews - 1 - (_stripIndexBitsCpu(words, indexBaseWord, (foundRefs - readOffset) * 5) & 31)) >>> 0;
    const condition = foundStart !== 0 ? foundCount >= 1 - left : _stripBitMask(heads, found - 1) !== 0;
    const foundNew = foundNews + (foundStart !== 0 ? left & (foundCount === 0 ? 1 : 0) : -1);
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
