import { captureResourceFields } from '../data/ResourceRequest.js';
import type { SvtDiagnostics, SvtTailDimension, SvtTileCodec } from './SvtTypes.js';

export type GltfPbrTextureCodecMode =
  'auto' | 'image' | 'dds' | 'ktx2' | 'ntc-decode' | 'ntc-sample' | 'jpeg-block' | 'svt';

export interface GltfPbrSvtOptions {
  readonly enabled?: boolean;
  readonly tileCodec?: SvtTileCodec;
  readonly virtualDimension?: 4096 | 8192;
  readonly tailDimension?: SvtTailDimension;
  readonly heatmapOverlay?: boolean;
  readonly paused?: boolean;
}

export interface GltfPbrMaterialOverride {
  /** Exact material name, substring, or '*' for all materials. */
  readonly materialName?: string;
  readonly codec?: GltfPbrTextureCodecMode;
  readonly albedoUrl?: string;
  readonly armUrl?: string;
  readonly normalUrl?: string;
  readonly ntcUrl?: string;
  readonly jpegMipUrls?: readonly string[];
  readonly svtTileUrlTemplate?: string;
  readonly svtTileCodec?: SvtTileCodec;
  readonly svtVirtualDimension?: 4096 | 8192;
  readonly preferCompactBc1?: boolean;
}

export interface GltfPbrModelDescriptor {
  readonly textureMode?: GltfPbrTextureCodecMode;
  readonly preferCompactBc1?: boolean;
  readonly svt?: GltfPbrSvtOptions;
  readonly materialOverrides?: readonly GltfPbrMaterialOverride[];
}

export interface GltfPbrMaterialDiagnostic {
  readonly name: string;
  readonly codec: GltfPbrTextureCodecMode;
  readonly albedoFormat: string | undefined;
  readonly armFormat: string | undefined;
  readonly normalFormat: string | undefined;
  readonly width: number;
  readonly height: number;
  readonly mipCount: number;
  readonly gpuBytes: number;
  readonly decodeMs: number;
}

export interface GltfPbrDiagnostics {
  readonly modelCount: number;
  readonly drawCount: number;
  readonly triangleCount: number;
  readonly totalGpuBytes: number;
  readonly materials: readonly GltfPbrMaterialDiagnostic[];
  readonly svt?: SvtDiagnostics;
}

const VALID_MODES = new Set<GltfPbrTextureCodecMode>([
  'auto',
  'image',
  'dds',
  'ktx2',
  'ntc-decode',
  'ntc-sample',
  'jpeg-block',
  'svt',
]);
const VALID_SVT_CODECS = new Set<SvtTileCodec>(['dds', 'dds-zstd', 'ktx2-raw', 'ktx2-basisu', 'image']);
const DESCRIPTOR_FIELDS = new Set(['textureMode', 'preferCompactBc1', 'svt', 'materialOverrides']);
const SVT_OPTION_FIELDS = new Set([
  'enabled',
  'tileCodec',
  'virtualDimension',
  'tailDimension',
  'heatmapOverlay',
  'paused',
]);
const OVERRIDE_FIELDS = new Set([
  'materialName',
  'codec',
  'albedoUrl',
  'armUrl',
  'normalUrl',
  'ntcUrl',
  'jpegMipUrls',
  'svtTileUrlTemplate',
  'svtTileCodec',
  'svtVirtualDimension',
  'preferCompactBc1',
]);

function readOptionalUrl(value: unknown, label: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string.`);
  }
  return value;
}

function readSvtOptions(value: unknown): GltfPbrSvtOptions | undefined {
  if (value === undefined) {
    return undefined;
  }
  const raw = captureResourceFields(value, SVT_OPTION_FIELDS, 'gltfPbr.svt');
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    throw new TypeError('gltfPbr.svt.enabled must be boolean.');
  }
  if (raw.tileCodec !== undefined && !VALID_SVT_CODECS.has(raw.tileCodec as SvtTileCodec)) {
    throw new TypeError(`Unsupported gltfPbr.svt.tileCodec "${String(raw.tileCodec)}".`);
  }
  if (raw.virtualDimension !== undefined && raw.virtualDimension !== 4096 && raw.virtualDimension !== 8192) {
    throw new TypeError('gltfPbr.svt.virtualDimension must be 4096 or 8192.');
  }
  if (raw.tailDimension !== undefined && raw.tailDimension !== 128 && raw.tailDimension !== 256) {
    throw new TypeError('gltfPbr.svt.tailDimension must be 128 or 256.');
  }
  if (raw.heatmapOverlay !== undefined && typeof raw.heatmapOverlay !== 'boolean') {
    throw new TypeError('gltfPbr.svt.heatmapOverlay must be boolean.');
  }
  if (raw.paused !== undefined && typeof raw.paused !== 'boolean') {
    throw new TypeError('gltfPbr.svt.paused must be boolean.');
  }
  return Object.freeze({
    ...(raw.enabled === undefined ? {} : { enabled: raw.enabled }),
    ...(raw.tileCodec === undefined ? {} : { tileCodec: raw.tileCodec as SvtTileCodec }),
    ...(raw.virtualDimension === undefined ? {} : { virtualDimension: raw.virtualDimension as 4096 | 8192 }),
    ...(raw.tailDimension === undefined ? {} : { tailDimension: raw.tailDimension as SvtTailDimension }),
    ...(raw.heatmapOverlay === undefined ? {} : { heatmapOverlay: raw.heatmapOverlay }),
    ...(raw.paused === undefined ? {} : { paused: raw.paused }),
  });
}

export function readGltfPbrDescriptor(value: unknown): GltfPbrModelDescriptor {
  if (value === undefined) {
    return Object.freeze({});
  }
  const raw = captureResourceFields(value, DESCRIPTOR_FIELDS, 'gltfPbr descriptor');
  if (raw.textureMode !== undefined && !VALID_MODES.has(raw.textureMode as GltfPbrTextureCodecMode)) {
    throw new TypeError(`Unsupported gltfPbr.textureMode "${String(raw.textureMode)}".`);
  }
  if (raw.preferCompactBc1 !== undefined && typeof raw.preferCompactBc1 !== 'boolean') {
    throw new TypeError('gltfPbr.preferCompactBc1 must be boolean.');
  }
  const svt = readSvtOptions(raw.svt);
  let overrides: GltfPbrMaterialOverride[] | undefined;
  if (raw.materialOverrides !== undefined) {
    if (!Array.isArray(raw.materialOverrides)) {
      throw new TypeError('gltfPbr.materialOverrides must be an array.');
    }
    overrides = raw.materialOverrides.map((entry: unknown, idx: number) => {
      const ov = captureResourceFields(entry, OVERRIDE_FIELDS, `gltfPbr.materialOverrides[${idx}]`);
      if (ov.materialName !== undefined && typeof ov.materialName !== 'string') {
        throw new TypeError(`gltfPbr.materialOverrides[${idx}].materialName must be a string.`);
      }
      if (ov.codec !== undefined && !VALID_MODES.has(ov.codec as GltfPbrTextureCodecMode)) {
        throw new TypeError(`Unsupported gltfPbr override codec "${String(ov.codec)}".`);
      }
      if (ov.svtTileCodec !== undefined && !VALID_SVT_CODECS.has(ov.svtTileCodec as SvtTileCodec)) {
        throw new TypeError(`Unsupported gltfPbr override svtTileCodec "${String(ov.svtTileCodec)}".`);
      }
      if (
        ov.svtVirtualDimension !== undefined &&
        ov.svtVirtualDimension !== 4096 &&
        ov.svtVirtualDimension !== 8192
      ) {
        throw new TypeError(`gltfPbr.materialOverrides[${idx}].svtVirtualDimension must be 4096 or 8192.`);
      }
      if (ov.preferCompactBc1 !== undefined && typeof ov.preferCompactBc1 !== 'boolean') {
        throw new TypeError(`gltfPbr.materialOverrides[${idx}].preferCompactBc1 must be boolean.`);
      }
      let jpegMipUrls: readonly string[] | undefined;
      if (ov.jpegMipUrls !== undefined) {
        if (!Array.isArray(ov.jpegMipUrls) || ov.jpegMipUrls.length === 0) {
          throw new TypeError(`gltfPbr.materialOverrides[${idx}].jpegMipUrls must be a non-empty array.`);
        }
        jpegMipUrls = Object.freeze(ov.jpegMipUrls.map((u, m) => readOptionalUrl(u, `jpegMipUrls[${m}]`)!));
      }
      const albedoUrl = readOptionalUrl(ov.albedoUrl, 'albedoUrl');
      const armUrl = readOptionalUrl(ov.armUrl, 'armUrl');
      const normalUrl = readOptionalUrl(ov.normalUrl, 'normalUrl');
      const ntcUrl = readOptionalUrl(ov.ntcUrl, 'ntcUrl');
      const svtTileUrlTemplate = readOptionalUrl(ov.svtTileUrlTemplate, 'svtTileUrlTemplate');
      return Object.freeze({
        ...(ov.materialName === undefined ? {} : { materialName: ov.materialName }),
        ...(ov.codec === undefined ? {} : { codec: ov.codec as GltfPbrTextureCodecMode }),
        ...(albedoUrl === undefined ? {} : { albedoUrl }),
        ...(armUrl === undefined ? {} : { armUrl }),
        ...(normalUrl === undefined ? {} : { normalUrl }),
        ...(ntcUrl === undefined ? {} : { ntcUrl }),
        ...(jpegMipUrls === undefined ? {} : { jpegMipUrls }),
        ...(svtTileUrlTemplate === undefined ? {} : { svtTileUrlTemplate }),
        ...(ov.svtTileCodec === undefined ? {} : { svtTileCodec: ov.svtTileCodec as SvtTileCodec }),
        ...(ov.svtVirtualDimension === undefined
          ? {}
          : { svtVirtualDimension: ov.svtVirtualDimension as 4096 | 8192 }),
        ...(ov.preferCompactBc1 === undefined ? {} : { preferCompactBc1: ov.preferCompactBc1 }),
      });
    });
  }
  return Object.freeze({
    ...(raw.textureMode === undefined ? {} : { textureMode: raw.textureMode as GltfPbrTextureCodecMode }),
    ...(raw.preferCompactBc1 === undefined ? {} : { preferCompactBc1: raw.preferCompactBc1 }),
    ...(svt === undefined ? {} : { svt }),
    ...(overrides === undefined ? {} : { materialOverrides: Object.freeze(overrides) }),
  });
}
