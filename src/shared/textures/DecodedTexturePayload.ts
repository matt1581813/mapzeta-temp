import { captureResourceFields } from '../data/ResourceRequest.js';
import type { TextureGpuFormat } from './TextureFormat.js';

export type DecodedTextureSourceKind = 'dds' | 'ktx2' | 'basisu' | 'rgba8' | 'ntc';

export type DecodedTextureUsage = 'color' | 'linear' | 'normal' | 'singleChannel' | 'hdr';

export interface DecodedTextureCompressionCaps {
  readonly bc: boolean;
  readonly astc: boolean;
  readonly etc2: boolean;
}

export interface DecodedTextureRequest {
  readonly url?: string;
  readonly bytes?: ArrayBuffer;
  readonly caps: DecodedTextureCompressionCaps;
  readonly usage?: DecodedTextureUsage;
  readonly srgbHint?: boolean;
  readonly preferCompactBc1?: boolean;
  readonly maxDecompressedBytes?: number;
}

export interface DecodedTextureMipLevel {
  readonly width: number;
  readonly height: number;
  readonly bytesPerRow: number;
  readonly rowsPerImage: number;
  readonly data: Uint8Array<ArrayBuffer>;
}

/**
 * Worker-neutral GPU-ready texture mip chain (zero GPU handles).
 * Transfers cleanly across Resource Worker -> Scene Worker via `collectDecodedTextureTransferables`.
 */
export interface DecodedTexturePayload {
  readonly width: number;
  readonly height: number;
  readonly format: TextureGpuFormat;
  readonly levels: readonly DecodedTextureMipLevel[];
  readonly sourceKind: DecodedTextureSourceKind;
}

const requestFields = new Set([
  'url',
  'bytes',
  'caps',
  'usage',
  'srgbHint',
  'preferCompactBc1',
  'maxDecompressedBytes',
]);
const capsFields = new Set(['bc', 'astc', 'etc2']);
const payloadFields = new Set(['width', 'height', 'format', 'levels', 'sourceKind']);
const levelFields = new Set(['width', 'height', 'bytesPerRow', 'rowsPerImage', 'data']);
const validUsages = new Set<DecodedTextureUsage>(['color', 'linear', 'normal', 'singleChannel', 'hdr']);
const validSources = new Set<DecodedTextureSourceKind>(['dds', 'ktx2', 'basisu', 'rgba8', 'ntc']);

export function readDecodedTextureRequest(value: unknown): DecodedTextureRequest {
  const raw = captureResourceFields(value, requestFields, 'decoded texture request');
  const hasUrl = raw.url !== undefined;
  const hasBytes = raw.bytes !== undefined;
  if (hasUrl === hasBytes) {
    throw new TypeError('DecodedTextureRequest requires exactly one of url or bytes.');
  }
  if (hasUrl && (typeof raw.url !== 'string' || raw.url.length === 0)) {
    throw new TypeError('DecodedTextureRequest.url must be a non-empty string.');
  }
  if (hasBytes && !(raw.bytes instanceof ArrayBuffer)) {
    throw new TypeError('DecodedTextureRequest.bytes must be an ArrayBuffer.');
  }
  const capsRaw = captureResourceFields(raw.caps, capsFields, 'texture compression caps');
  if (
    typeof capsRaw.bc !== 'boolean' ||
    typeof capsRaw.astc !== 'boolean' ||
    typeof capsRaw.etc2 !== 'boolean'
  ) {
    throw new TypeError('DecodedTextureRequest.caps must contain boolean bc, astc, etc2 flags.');
  }
  if (raw.usage !== undefined && !validUsages.has(raw.usage as DecodedTextureUsage)) {
    throw new TypeError(`Unsupported DecodedTextureRequest.usage "${String(raw.usage)}".`);
  }
  if (raw.srgbHint !== undefined && typeof raw.srgbHint !== 'boolean') {
    throw new TypeError('DecodedTextureRequest.srgbHint must be boolean.');
  }
  if (raw.preferCompactBc1 !== undefined && typeof raw.preferCompactBc1 !== 'boolean') {
    throw new TypeError('DecodedTextureRequest.preferCompactBc1 must be boolean.');
  }
  if (
    raw.maxDecompressedBytes !== undefined &&
    (typeof raw.maxDecompressedBytes !== 'number' ||
      !Number.isSafeInteger(raw.maxDecompressedBytes) ||
      raw.maxDecompressedBytes < 1)
  ) {
    throw new TypeError('DecodedTextureRequest.maxDecompressedBytes must be a positive safe integer.');
  }
  return Object.freeze({
    ...(hasUrl ? { url: raw.url as string } : {}),
    ...(hasBytes ? { bytes: raw.bytes as ArrayBuffer } : {}),
    caps: Object.freeze({ bc: capsRaw.bc, astc: capsRaw.astc, etc2: capsRaw.etc2 }),
    ...(raw.usage === undefined ? {} : { usage: raw.usage as DecodedTextureUsage }),
    ...(raw.srgbHint === undefined ? {} : { srgbHint: raw.srgbHint }),
    ...(raw.preferCompactBc1 === undefined ? {} : { preferCompactBc1: raw.preferCompactBc1 }),
    ...(raw.maxDecompressedBytes === undefined ? {} : { maxDecompressedBytes: raw.maxDecompressedBytes }),
  });
}

export function readDecodedTexturePayload(value: unknown): DecodedTexturePayload {
  const raw = captureResourceFields(value, payloadFields, 'decoded texture payload');
  if (
    typeof raw.width !== 'number' ||
    !Number.isSafeInteger(raw.width) ||
    raw.width < 1 ||
    typeof raw.height !== 'number' ||
    !Number.isSafeInteger(raw.height) ||
    raw.height < 1 ||
    typeof raw.format !== 'string' ||
    !validSources.has(raw.sourceKind as DecodedTextureSourceKind) ||
    !Array.isArray(raw.levels) ||
    raw.levels.length === 0
  ) {
    throw new TypeError('Invalid DecodedTexturePayload.');
  }
  const levels: DecodedTextureMipLevel[] = raw.levels.map((item: unknown) => {
    const lv = captureResourceFields(item, levelFields, 'decoded texture mip level');
    if (
      typeof lv.width !== 'number' ||
      !Number.isSafeInteger(lv.width) ||
      lv.width < 1 ||
      typeof lv.height !== 'number' ||
      !Number.isSafeInteger(lv.height) ||
      lv.height < 1 ||
      typeof lv.bytesPerRow !== 'number' ||
      !Number.isSafeInteger(lv.bytesPerRow) ||
      lv.bytesPerRow < 1 ||
      typeof lv.rowsPerImage !== 'number' ||
      !Number.isSafeInteger(lv.rowsPerImage) ||
      lv.rowsPerImage < 1 ||
      !(lv.data instanceof Uint8Array)
    ) {
      throw new TypeError('Invalid DecodedTextureMipLevel.');
    }
    return {
      width: lv.width,
      height: lv.height,
      bytesPerRow: lv.bytesPerRow,
      rowsPerImage: lv.rowsPerImage,
      data: lv.data as Uint8Array<ArrayBuffer>,
    };
  });
  return {
    width: raw.width,
    height: raw.height,
    format: raw.format as TextureGpuFormat,
    levels,
    sourceKind: raw.sourceKind as DecodedTextureSourceKind,
  };
}

export function computeDecodedTexturePayloadBytes(payload: DecodedTexturePayload): number {
  let total = 0;
  for (const level of payload.levels) {
    total += level.data.byteLength;
  }
  return total;
}

/** Collect unique backing ArrayBuffers for zero-copy postMessage transfer across workers. */
export function collectDecodedTextureTransferables(payload: DecodedTexturePayload): ArrayBuffer[] {
  const seen = new Set<ArrayBuffer>();
  const out: ArrayBuffer[] = [];
  for (const level of payload.levels) {
    const buf = level.data.buffer;
    if (!seen.has(buf)) {
      seen.add(buf);
      out.push(buf);
    }
  }
  return out;
}
