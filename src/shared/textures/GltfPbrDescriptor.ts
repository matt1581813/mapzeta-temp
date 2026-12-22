import { captureResourceFields } from '../data/ResourceRequest.js';

export type GltfPbrTextureCodecMode =
  'auto' | 'image' | 'dds' | 'ktx2' | 'ntc-decode' | 'ntc-sample' | 'jpeg-block';

export interface GltfPbrMaterialOverride {
  /** Exact material name, substring, or '*' for all materials. */
  readonly materialName?: string;
  readonly codec?: GltfPbrTextureCodecMode;
  readonly albedoUrl?: string;
  readonly armUrl?: string;
  readonly normalUrl?: string;
  readonly ntcUrl?: string;
  readonly jpegMipUrls?: readonly string[];
  readonly preferCompactBc1?: boolean;
}

export interface GltfPbrModelDescriptor {
  readonly textureMode?: GltfPbrTextureCodecMode;
  readonly preferCompactBc1?: boolean;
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
}

const VALID_MODES = new Set<GltfPbrTextureCodecMode>([
  'auto',
  'image',
  'dds',
  'ktx2',
  'ntc-decode',
  'ntc-sample',
  'jpeg-block',
]);
const DESCRIPTOR_FIELDS = new Set(['textureMode', 'preferCompactBc1', 'materialOverrides']);
const OVERRIDE_FIELDS = new Set([
  'materialName',
  'codec',
  'albedoUrl',
  'armUrl',
  'normalUrl',
  'ntcUrl',
  'jpegMipUrls',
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
      return Object.freeze({
        ...(ov.materialName === undefined ? {} : { materialName: ov.materialName }),
        ...(ov.codec === undefined ? {} : { codec: ov.codec as GltfPbrTextureCodecMode }),
        ...(albedoUrl === undefined ? {} : { albedoUrl }),
        ...(armUrl === undefined ? {} : { armUrl }),
        ...(normalUrl === undefined ? {} : { normalUrl }),
        ...(ntcUrl === undefined ? {} : { ntcUrl }),
        ...(jpegMipUrls === undefined ? {} : { jpegMipUrls }),
        ...(ov.preferCompactBc1 === undefined ? {} : { preferCompactBc1: ov.preferCompactBc1 }),
      });
    });
  }
  return Object.freeze({
    ...(raw.textureMode === undefined ? {} : { textureMode: raw.textureMode as GltfPbrTextureCodecMode }),
    ...(raw.preferCompactBc1 === undefined ? {} : { preferCompactBc1: raw.preferCompactBc1 }),
    ...(overrides === undefined ? {} : { materialOverrides: Object.freeze(overrides) }),
  });
}
