import { captureResourceFields } from '../data/ResourceRequest.js';
import type { SvtTailDimension } from '../textures/SvtTypes.js';

/** Maximum PBR materials held in the @group(3) uniform table (256 * 64 B = 16 KiB, zero storage buffers). */
export const NANITE_PBR_MAX_MATERIALS = 256;

export const NANITE_PBR_MATERIAL_FLAG_HAS_ALBEDO = 1;
export const NANITE_PBR_MATERIAL_FLAG_HAS_ARM = 2;
export const NANITE_PBR_MATERIAL_FLAG_HAS_NORMAL = 4;
export const NANITE_PBR_MATERIAL_FLAG_BC5_NORMAL = 8;
export const NANITE_PBR_MATERIAL_FLAG_DOUBLE_SIDED = 16;
export const NANITE_PBR_MATERIAL_FLAG_ACTIVE = 32;
export const NANITE_PBR_MATERIAL_FLAG_SVT_OWNED = 64;
export const NANITE_PBR_MATERIAL_FLAG_NTC_OWNED = 128;
export const NANITE_PBR_MATERIAL_FLAG_ALPHA_MASK = 16384;

export type NanitePbrTextureCompression =
  'bc7-srgb' | 'bc7-linear' | 'bc5-linear' | 'image-srgb' | 'image-linear';

export interface NanitePbrTextureMipEntry {
  readonly mip: number;
  readonly width: number;
  readonly height: number;
  readonly url: string;
  readonly format: NanitePbrTextureCompression;
  readonly byteLength?: number;
}

export type NanitePbrNtcMode = 'off' | 'sample' | 'decode';

export type NaniteGeometryVisMode = 'lit' | 'clusters' | 'triangles' | 'lod' | 'pages';

export interface NaniteGeometryDebugOptions {
  readonly visMode?: NaniteGeometryVisMode;
  readonly wireframe?: boolean;
  readonly streamPaused?: boolean;
  readonly evictDetailPages?: boolean;
}

export interface NaniteSvtControlOptions {
  readonly heatmapOverlay?: boolean;
  readonly paused?: boolean;
  readonly clearPool?: boolean;
}

export interface NaniteSvtMaterialPageTableSnapshot {
  readonly name: string;
  readonly slot: number;
  readonly virtualDimension?: number;
  readonly tiles8k?: number;
  readonly tiles4k: number;
  readonly tiles2k: number;
  readonly tiles1k: number;
  readonly tiles512: number;
  readonly tiles256?: number;
  readonly gpuVisible: boolean;
  readonly gpuDemandedDimension: number;
  readonly gpuRequiredTexels: number;
  /** 1024-char 32x32 virtual page map: charCode - 48 => bits 0..2 = tier (0=tail, 1=256, 2=512, 3=1K, 4=2K, 5=4K), bit 3 = visible. */
  readonly grid32: string;
  /** Optional 4096-char 64x64 8K virtual page map: charCode - 48 => bits 0..2 = tier (0=tail, 1=256, 2=512, 3=1K, 4=2K, 5=4K, 6=8K), bit 3 = visible. */
  readonly grid64?: string;
}

export interface NaniteSvtDiagnostics {
  readonly heatmapOverlay: boolean;
  readonly paused: boolean;
  readonly poolFormat: 'bc7-bc5' | 'rgba8';
  readonly sourceFormat: 'bc7-bc5' | 'rgba8' | 'ntc-decode';
  readonly virtualDimension?: number;
  readonly tailDimension?: SvtTailDimension;
  readonly poolSlotsUsed: number;
  readonly poolSlotsAllocated: number;
  readonly poolSlotsMax: number;
  readonly poolAtlasDim: number;
  readonly tailLayers: number;
  readonly hotLockedSlots: number;
  readonly vtMipBias: number;
  readonly tiles8k?: number;
  readonly tiles4k: number;
  readonly tiles2k: number;
  readonly tiles1k: number;
  readonly tiles512: number;
  readonly tiles256?: number;
  readonly totalVirtualTiles8k?: number;
  readonly totalVirtualTiles4k: number;
  readonly tileRequestCount: number;
  readonly materials: readonly NaniteSvtMaterialPageTableSnapshot[];
}

export interface NanitePbrMaterialTextureManifest {
  readonly materialName: string;
  readonly baseColorFactor?: readonly [number, number, number, number];
  readonly roughnessFactor?: number;
  readonly metallicFactor?: number;
  readonly albedo?: readonly NanitePbrTextureMipEntry[];
  readonly arm?: readonly NanitePbrTextureMipEntry[];
  readonly normal?: readonly NanitePbrTextureMipEntry[];
  readonly fallbackAlbedoUrl?: string;
  readonly fallbackArmUrl?: string;
  readonly fallbackNormalUrl?: string;
  readonly ntcUrl?: string;
  readonly ntcByteLength?: number;
  readonly svtTileUrlTemplate?: string;
  readonly svtImageTileUrlTemplate?: string;
  readonly svtNtcTileUrlTemplate?: string;
}

export interface NanitePbrTextureManifest {
  readonly version: 1;
  readonly materials: readonly NanitePbrMaterialTextureManifest[];
}

export interface NanitePbrModelDescriptor {
  readonly textureManifestUrl?: string;
  readonly geometryStreamUrl?: string;
  /** Runtime HTTP Range coalescing target in bytes (131072 = 128 KiB, 262144 = 256 KiB). */
  readonly coalesceTargetBytes?: number;
  readonly preferCompressedTextures?: boolean;
  readonly ntcMode?: NanitePbrNtcMode;
  readonly svtEnabled?: boolean;
  readonly svtHeatmapOverlay?: boolean;
  readonly svtTailDimension?: SvtTailDimension;
  readonly streaming?: boolean;
  readonly initialMaxDimension?: number;
  readonly targetMaxDimension?: number;
  readonly lodBias?: number;
}

export interface NanitePbrMaterialStreamSnapshot {
  readonly name: string;
  readonly slot: number;
  readonly residentDimension: number;
  readonly targetDimension: number;
  readonly residentMip: number;
  readonly targetMip: number;
  readonly requiredTexels: number;
  readonly texelFactor: number;
  readonly visible: boolean;
  readonly format: 'bc7-bc5' | 'rgba8' | 'ntc-sample' | 'ntc-decode' | 'svt' | 'untextured';
  readonly loading: boolean;
}

export type NaniteDownloadItemKind = 'svt-tile' | 'mip-bc' | 'mip-image' | 'ntc-range' | 'tail';

export interface NaniteActiveDownloadItem {
  readonly id: number;
  readonly label: string;
  readonly kind: NaniteDownloadItemKind;
  readonly receivedBytes: number;
  readonly expectedBytes: number;
  readonly elapsedMs: number;
}

export interface NaniteCompletedDownloadItem {
  readonly id: number;
  readonly label: string;
  readonly kind: NaniteDownloadItemKind;
  readonly bytes: number;
  readonly durationMs: number;
  readonly fromCache: boolean;
  readonly ok: boolean;
}

export interface NaniteDownloadMonitorDiagnostics {
  readonly activeCount: number;
  readonly activeReceivedBytes: number;
  readonly activeExpectedBytes: number;
  readonly peakActiveExpectedBytes: number;
  readonly currentNetworkBytesPerSec: number;
  readonly currentCacheBytesPerSec: number;
  readonly peakNetworkBytesPerSec: number;
  readonly totalNetworkBytes: number;
  readonly totalCacheBytes: number;
  readonly totalCompleted: number;
  /** Last 24 x 250ms (6s) network throughput samples in MB/s for live sparkline rendering. */
  readonly speedHistoryMBps: readonly number[];
  readonly inFlight: readonly NaniteActiveDownloadItem[];
  readonly recent: readonly NaniteCompletedDownloadItem[];
}

export interface NanitePbrTextureDiagnostics {
  readonly activeMaterials: number;
  readonly arrayDimension: number;
  readonly arrayLayers: number;
  readonly compressionMode: 'bc7-bc5' | 'rgba8' | 'ntc-sample' | 'ntc-decode' | 'svt';
  readonly gpuTextureBytes: number;
  readonly peakGpuTextureBytes: number;
  readonly full4kGpuBytes: number;
  readonly full4kDownloadBytes: number;
  readonly cpuMemoryBytes: number;
  readonly peakCpuMemoryBytes: number;
  readonly downloadedBytes: number;
  readonly cachedHits: number;
  readonly networkFetches: number;
  readonly promotionCount: number;
  readonly demotionCount: number;
  readonly activePromotions: number;
  readonly materials: readonly NanitePbrMaterialStreamSnapshot[];
  readonly svt?: NaniteSvtDiagnostics;
  readonly downloads?: NaniteDownloadMonitorDiagnostics;
}

/** Per-page metadata for the Nanite geometry page-table debug widget. */
export interface NaniteGeometryStreamPageMeta {
  readonly pageIndex: number;
  readonly clusterCount: number;
  readonly triangleCount: number;
  readonly byteLength: number;
  readonly lodMin: number;
  readonly lodMax: number;
}

/** Per-primitive live page residency snapshot for geometry debug visualization. */
export interface NaniteGeometryStreamPrimitiveSnapshot {
  readonly key: string;
  readonly materialName: string;
  readonly sourceTriangles: number;
  readonly rootTriangles: number;
  readonly levelCount: number;
  readonly pageCount: number;
  readonly residentCount: number;
  /**
   * 1 char per page (`pageIndex = 0..pageCount-1`):
   * `'0'`=unloaded, `'1'`=fetching, `'2'`=resident-hot, `'3'`=resident-cold, `'4'`=root-pinned, `'5'`=cooldown.
   */
  readonly pageStates: string;
  readonly pageMeta: readonly NaniteGeometryStreamPageMeta[];
}

/** Recent HTTP Range geometry page transfer record for the geometry streaming monitor. */
export interface NaniteGeometryTransferItem {
  readonly label: string;
  readonly pageIndex: number;
  readonly lodMin: number;
  readonly lodMax: number;
  readonly bytes: number;
  readonly durationMs: number;
  readonly fromCache: boolean;
  readonly ok: boolean;
}

/** Read-only telemetry snapshot for multi-level MZNP/MZCP PBR geometry page streaming. */
export interface NaniteGeometryStreamDiagnostics {
  readonly streamingModels: number;
  readonly streamingPrimitives: number;
  readonly rootPages: number;
  readonly residentPages: number;
  readonly totalPages: number;
  readonly inFlightPages: number;
  readonly pageLoads: number;
  readonly pageEvictions: number;
  readonly rootPageBytes: number;
  readonly residentPageBytes: number;
  readonly totalPageBytes: number;
  readonly downloadedGeometryBytes: number;
  readonly cachedPageHits: number;
  readonly networkPageFetches: number;
  readonly sourceTriangles: number;
  readonly rootTriangles: number;
  readonly maxLevels: number;
  readonly visMode: NaniteGeometryVisMode;
  readonly wireframe: boolean;
  readonly streamPaused: boolean;
  readonly poolUsedChunks: number;
  readonly poolTotalChunks: number;
  readonly poolUsedBytes: number;
  readonly poolBackingBytes: number;
  readonly primitives: readonly NaniteGeometryStreamPrimitiveSnapshot[];
  readonly recentTransfers: readonly NaniteGeometryTransferItem[];
}

const descriptorFields = new Set([
  'textureManifestUrl',
  'geometryStreamUrl',
  'coalesceTargetBytes',
  'preferCompressedTextures',
  'ntcMode',
  'svtEnabled',
  'svtHeatmapOverlay',
  'svtTailDimension',
  'streaming',
  'initialMaxDimension',
  'targetMaxDimension',
  'lodBias',
]);

const manifestFields = new Set(['version', 'materials']);

const materialFields = new Set([
  'materialName',
  'baseColorFactor',
  'roughnessFactor',
  'metallicFactor',
  'albedo',
  'arm',
  'normal',
  'fallbackAlbedoUrl',
  'fallbackArmUrl',
  'fallbackNormalUrl',
  'ntcUrl',
  'ntcByteLength',
  'svtTileUrlTemplate',
  'svtImageTileUrlTemplate',
  'svtNtcTileUrlTemplate',
]);

const mipFields = new Set(['mip', 'width', 'height', 'url', 'format', 'byteLength']);

const validCompressions = new Set<NanitePbrTextureCompression>([
  'bc7-srgb',
  'bc7-linear',
  'bc5-linear',
  'image-srgb',
  'image-linear',
]);

function _readPositivePow2(value: unknown, label: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 4 ||
    value > 16384 ||
    (value & (value - 1)) !== 0
  ) {
    throw new TypeError(`${label} must be a power-of-two integer in [4, 16384].`);
  }
  return value;
}

function _readOptionalUrl(value: unknown, label: string, baseUrl?: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty URL string.`);
  }
  if (baseUrl !== undefined) {
    return new URL(value, baseUrl).href;
  }
  return value;
}

function _readMipList(
  value: unknown,
  label: string,
  baseUrl?: string
): readonly NanitePbrTextureMipEntry[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.length === 0 || value.length > 32) {
    throw new TypeError(`${label} must contain 1..32 mip entries.`);
  }
  const entries = value.map((item) => {
    const raw = captureResourceFields(item, mipFields, label);
    const mip = raw.mip;
    if (typeof mip !== 'number' || !Number.isInteger(mip) || mip < 0 || mip > 15) {
      throw new TypeError(`${label}.mip must be an integer in 0..15.`);
    }
    const width = _readPositivePow2(raw.width, `${label}.width`);
    const height = _readPositivePow2(raw.height, `${label}.height`);
    const url = _readOptionalUrl(raw.url, `${label}.url`, baseUrl);
    if (url === undefined) {
      throw new TypeError(`${label}.url is required.`);
    }
    const format = raw.format as NanitePbrTextureCompression;
    if (!validCompressions.has(format)) {
      throw new TypeError(`Unsupported ${label}.format: ${String(raw.format)}`);
    }
    let byteLength: number | undefined;
    if (raw.byteLength !== undefined) {
      if (
        typeof raw.byteLength !== 'number' ||
        !Number.isSafeInteger(raw.byteLength) ||
        raw.byteLength <= 0
      ) {
        throw new TypeError(`${label}.byteLength must be a positive safe integer.`);
      }
      byteLength = raw.byteLength;
    }
    return Object.freeze({
      mip,
      width,
      height,
      url,
      format,
      ...(byteLength === undefined ? {} : { byteLength }),
    });
  });
  entries.sort((a, b) => a.mip - b.mip);
  return Object.freeze(entries);
}

/** Validate and freeze a Nanite PBR model configuration descriptor at the protocol boundary. */
export function readNanitePbrDescriptor(value: unknown): NanitePbrModelDescriptor {
  const raw = captureResourceFields(value, descriptorFields, 'nanitePbr');
  const textureManifestUrl = _readOptionalUrl(raw.textureManifestUrl, 'nanitePbr.textureManifestUrl');
  const geometryStreamUrl = _readOptionalUrl(raw.geometryStreamUrl, 'nanitePbr.geometryStreamUrl');
  let coalesceTargetBytes: number | undefined;
  if (raw.coalesceTargetBytes !== undefined) {
    if (
      typeof raw.coalesceTargetBytes !== 'number' ||
      !Number.isFinite(raw.coalesceTargetBytes) ||
      raw.coalesceTargetBytes < 65536
    ) {
      throw new RangeError('nanitePbr.coalesceTargetBytes must be a finite number >= 65536.');
    }
    coalesceTargetBytes = Math.floor(raw.coalesceTargetBytes);
  }
  if (raw.preferCompressedTextures !== undefined && typeof raw.preferCompressedTextures !== 'boolean') {
    throw new TypeError('nanitePbr.preferCompressedTextures must be a boolean.');
  }
  let ntcMode: NanitePbrNtcMode | undefined;
  if (raw.ntcMode !== undefined) {
    if (raw.ntcMode !== 'off' && raw.ntcMode !== 'sample' && raw.ntcMode !== 'decode') {
      throw new TypeError("nanitePbr.ntcMode must be 'off', 'sample', or 'decode'.");
    }
    ntcMode = raw.ntcMode;
  }
  if (raw.svtEnabled !== undefined && typeof raw.svtEnabled !== 'boolean') {
    throw new TypeError('nanitePbr.svtEnabled must be a boolean.');
  }
  if (raw.svtHeatmapOverlay !== undefined && typeof raw.svtHeatmapOverlay !== 'boolean') {
    throw new TypeError('nanitePbr.svtHeatmapOverlay must be a boolean.');
  }
  if (raw.svtTailDimension !== undefined && raw.svtTailDimension !== 128 && raw.svtTailDimension !== 256) {
    throw new TypeError('nanitePbr.svtTailDimension must be 128 or 256.');
  }
  if (raw.streaming !== undefined && typeof raw.streaming !== 'boolean') {
    throw new TypeError('nanitePbr.streaming must be a boolean.');
  }
  const initialMaxDimension =
    raw.initialMaxDimension === undefined
      ? undefined
      : _readPositivePow2(raw.initialMaxDimension, 'nanitePbr.initialMaxDimension');
  const targetMaxDimension =
    raw.targetMaxDimension === undefined
      ? undefined
      : _readPositivePow2(raw.targetMaxDimension, 'nanitePbr.targetMaxDimension');
  let lodBias: number | undefined;
  if (raw.lodBias !== undefined) {
    if (
      typeof raw.lodBias !== 'number' ||
      !Number.isFinite(raw.lodBias) ||
      raw.lodBias < -4 ||
      raw.lodBias > 8
    ) {
      throw new TypeError('nanitePbr.lodBias must be a finite number in [-4, 8].');
    }
    lodBias = raw.lodBias;
  }
  return Object.freeze({
    ...(textureManifestUrl === undefined ? {} : { textureManifestUrl }),
    ...(geometryStreamUrl === undefined ? {} : { geometryStreamUrl }),
    ...(coalesceTargetBytes === undefined ? {} : { coalesceTargetBytes }),
    ...(raw.preferCompressedTextures === undefined
      ? {}
      : { preferCompressedTextures: raw.preferCompressedTextures }),
    ...(ntcMode === undefined ? {} : { ntcMode }),
    ...(raw.svtEnabled === undefined ? {} : { svtEnabled: raw.svtEnabled }),
    ...(raw.svtHeatmapOverlay === undefined ? {} : { svtHeatmapOverlay: raw.svtHeatmapOverlay }),
    ...(raw.svtTailDimension === undefined
      ? {}
      : { svtTailDimension: raw.svtTailDimension as SvtTailDimension }),
    ...(raw.streaming === undefined ? {} : { streaming: raw.streaming }),
    ...(initialMaxDimension === undefined ? {} : { initialMaxDimension }),
    ...(targetMaxDimension === undefined ? {} : { targetMaxDimension }),
    ...(lodBias === undefined ? {} : { lodBias }),
  });
}

/** Parse and validate an external PBR texture manifest JSON resolved against `baseUrl`. */
export function readNanitePbrTextureManifest(value: unknown, baseUrl?: string): NanitePbrTextureManifest {
  const raw = captureResourceFields(value, manifestFields, 'nanitePbr manifest');
  if (raw.version !== 1) {
    throw new TypeError('Nanite PBR texture manifest version must be 1.');
  }
  if (!Array.isArray(raw.materials) || raw.materials.length > NANITE_PBR_MAX_MATERIALS) {
    throw new TypeError(
      `Nanite PBR texture manifest supports at most ${NANITE_PBR_MAX_MATERIALS} materials.`
    );
  }
  const materials = raw.materials.map((item) => {
    const m = captureResourceFields(item, materialFields, 'nanitePbr material');
    if (typeof m.materialName !== 'string' || m.materialName.length === 0) {
      throw new TypeError('nanitePbr materialName must be a non-empty string.');
    }
    let baseColorFactor: readonly [number, number, number, number] | undefined;
    if (m.baseColorFactor !== undefined) {
      if (
        !Array.isArray(m.baseColorFactor) ||
        m.baseColorFactor.length !== 4 ||
        m.baseColorFactor.some((v) => typeof v !== 'number' || !Number.isFinite(v))
      ) {
        throw new TypeError('nanitePbr baseColorFactor must be 4 finite numbers.');
      }
      baseColorFactor = Object.freeze([
        m.baseColorFactor[0] as number,
        m.baseColorFactor[1] as number,
        m.baseColorFactor[2] as number,
        m.baseColorFactor[3] as number,
      ]);
    }
    let roughnessFactor: number | undefined;
    if (m.roughnessFactor !== undefined) {
      if (typeof m.roughnessFactor !== 'number' || !Number.isFinite(m.roughnessFactor)) {
        throw new TypeError('nanitePbr roughnessFactor must be finite.');
      }
      roughnessFactor = m.roughnessFactor;
    }
    let metallicFactor: number | undefined;
    if (m.metallicFactor !== undefined) {
      if (typeof m.metallicFactor !== 'number' || !Number.isFinite(m.metallicFactor)) {
        throw new TypeError('nanitePbr metallicFactor must be finite.');
      }
      metallicFactor = m.metallicFactor;
    }
    const albedo = _readMipList(m.albedo, `${m.materialName}.albedo`, baseUrl);
    const arm = _readMipList(m.arm, `${m.materialName}.arm`, baseUrl);
    const normal = _readMipList(m.normal, `${m.materialName}.normal`, baseUrl);
    const fallbackAlbedoUrl = _readOptionalUrl(
      m.fallbackAlbedoUrl,
      `${m.materialName}.fallbackAlbedoUrl`,
      baseUrl
    );
    const fallbackArmUrl = _readOptionalUrl(m.fallbackArmUrl, `${m.materialName}.fallbackArmUrl`, baseUrl);
    const fallbackNormalUrl = _readOptionalUrl(
      m.fallbackNormalUrl,
      `${m.materialName}.fallbackNormalUrl`,
      baseUrl
    );
    const ntcUrl = _readOptionalUrl(m.ntcUrl, `${m.materialName}.ntcUrl`, baseUrl);
    let ntcByteLength: number | undefined;
    if (m.ntcByteLength !== undefined) {
      if (
        typeof m.ntcByteLength !== 'number' ||
        !Number.isSafeInteger(m.ntcByteLength) ||
        m.ntcByteLength <= 0
      ) {
        throw new TypeError(`${m.materialName}.ntcByteLength must be a positive safe integer.`);
      }
      ntcByteLength = m.ntcByteLength;
    }
    const parseSvtTemplate = (val: unknown, field: string): string | undefined => {
      if (val === undefined) {
        return undefined;
      }
      if (typeof val !== 'string' || val.length === 0) {
        throw new TypeError(`${m.materialName}.${field} must be a non-empty string.`);
      }
      if (baseUrl === undefined) {
        return val;
      }
      return new URL(val, baseUrl).href
        .replace(/%7Bmip%7D/gi, '{mip}')
        .replace(/%7Btx%7D/gi, '{tx}')
        .replace(/%7Bty%7D/gi, '{ty}');
    };
    const svtTileUrlTemplate = parseSvtTemplate(m.svtTileUrlTemplate, 'svtTileUrlTemplate');
    const svtImageTileUrlTemplate = parseSvtTemplate(m.svtImageTileUrlTemplate, 'svtImageTileUrlTemplate');
    const svtNtcTileUrlTemplate = parseSvtTemplate(m.svtNtcTileUrlTemplate, 'svtNtcTileUrlTemplate');
    return Object.freeze({
      materialName: m.materialName,
      ...(baseColorFactor === undefined ? {} : { baseColorFactor }),
      ...(roughnessFactor === undefined ? {} : { roughnessFactor }),
      ...(metallicFactor === undefined ? {} : { metallicFactor }),
      ...(albedo === undefined ? {} : { albedo }),
      ...(arm === undefined ? {} : { arm }),
      ...(normal === undefined ? {} : { normal }),
      ...(fallbackAlbedoUrl === undefined ? {} : { fallbackAlbedoUrl }),
      ...(fallbackArmUrl === undefined ? {} : { fallbackArmUrl }),
      ...(fallbackNormalUrl === undefined ? {} : { fallbackNormalUrl }),
      ...(ntcUrl === undefined ? {} : { ntcUrl }),
      ...(ntcByteLength === undefined ? {} : { ntcByteLength }),
      ...(svtTileUrlTemplate === undefined ? {} : { svtTileUrlTemplate }),
      ...(svtImageTileUrlTemplate === undefined ? {} : { svtImageTileUrlTemplate }),
      ...(svtNtcTileUrlTemplate === undefined ? {} : { svtNtcTileUrlTemplate }),
    });
  });
  return Object.freeze({ version: 1, materials: Object.freeze(materials) });
}
