import type { DecodedTextureMipLevel, DecodedTexturePayload } from './DecodedTexturePayload.js';
import { computeTextureMipLayout, type TextureGpuFormat } from './TextureFormat.js';

/** Official 12-byte Khronos KTX2 file identifier. */
export const KTX2_IDENTIFIER = new Uint8Array([
  0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
]);

export const KTX2_SUPERCOMPRESSION_NONE = 0;
export const KTX2_SUPERCOMPRESSION_BASIS_LZ = 1;
export const KTX2_SUPERCOMPRESSION_ZSTD = 2;
export const KTX2_SUPERCOMPRESSION_ZLIB = 3;

export const KTX2_DFD_COLOR_MODEL_ETC1S = 163;
export const KTX2_DFD_COLOR_MODEL_UASTC = 166;
export const KTX2_DFD_COLOR_MODEL_UASTC_HDR_4X4 = 167;
export const KTX2_DFD_COLOR_MODEL_UASTC_HDR_6X6 = 168;

export const KTX2_DFD_TRANSFER_LINEAR = 1;
export const KTX2_DFD_TRANSFER_SRGB = 2;

export interface Ktx2LevelIndexEntry {
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly uncompressedByteLength: number;
}

export interface Ktx2BasicDfd {
  readonly colorModel: number;
  readonly colorPrimaries: number;
  readonly transferFunction: number;
  readonly flags: number;
  readonly texelBlockDimension: readonly [number, number, number, number];
}

export type Ktx2PayloadKind = 'raw' | 'basisu';

export interface ParsedKtx2Container {
  readonly kind: Ktx2PayloadKind;
  readonly vkFormat: number;
  readonly format: TextureGpuFormat | undefined;
  readonly typeSize: number;
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly layerCount: number;
  readonly faceCount: number;
  readonly levelCount: number;
  readonly supercompressionScheme: number;
  readonly dfd: Ktx2BasicDfd | undefined;
  readonly srgb: boolean;
  readonly levels: readonly Ktx2LevelIndexEntry[];
  readonly bytes: Uint8Array<ArrayBuffer>;
}

const VK_FORMAT_TO_GPU: Readonly<Record<number, TextureGpuFormat>> = {
  37: 'rgba8unorm', // VK_FORMAT_R8G8B8A8_UNORM
  43: 'rgba8unorm-srgb', // VK_FORMAT_R8G8B8A8_SRGB
  97: 'rgba16float', // VK_FORMAT_R16G16B16A16_SFLOAT
  122: 'rg11b10ufloat', // VK_FORMAT_B10G11R11_UFLOAT_PACK32
  131: 'bc1-rgba-unorm', // VK_FORMAT_BC1_RGB_UNORM_BLOCK
  132: 'bc1-rgba-unorm-srgb', // VK_FORMAT_BC1_RGB_SRGB_BLOCK
  133: 'bc1-rgba-unorm', // VK_FORMAT_BC1_RGBA_UNORM_BLOCK
  134: 'bc1-rgba-unorm-srgb', // VK_FORMAT_BC1_RGBA_SRGB_BLOCK
  139: 'bc4-r-unorm', // VK_FORMAT_BC4_UNORM_BLOCK
  140: 'bc4-r-snorm', // VK_FORMAT_BC4_SNORM_BLOCK
  141: 'bc5-rg-unorm', // VK_FORMAT_BC5_UNORM_BLOCK
  142: 'bc5-rg-snorm', // VK_FORMAT_BC5_SNORM_BLOCK
  143: 'bc6h-rgb-ufloat', // VK_FORMAT_BC6H_UFLOAT_BLOCK
  144: 'bc6h-rgb-float', // VK_FORMAT_BC6H_SFLOAT_BLOCK
  145: 'bc7-rgba-unorm', // VK_FORMAT_BC7_UNORM_BLOCK
  146: 'bc7-rgba-unorm-srgb', // VK_FORMAT_BC7_SRGB_BLOCK
  147: 'etc2-rgb8unorm', // VK_FORMAT_ETC2_R8G8B8_UNORM_BLOCK
  148: 'etc2-rgb8unorm-srgb', // VK_FORMAT_ETC2_R8G8B8_SRGB_BLOCK
  151: 'etc2-rgba8unorm', // VK_FORMAT_ETC2_R8G8B8A8_UNORM_BLOCK
  152: 'etc2-rgba8unorm-srgb', // VK_FORMAT_ETC2_R8G8B8A8_SRGB_BLOCK
  153: 'eac-r11unorm', // VK_FORMAT_EAC_R11_UNORM_BLOCK
  155: 'eac-rg11unorm', // VK_FORMAT_EAC_R11G11_UNORM_BLOCK
  157: 'astc-4x4-unorm', // VK_FORMAT_ASTC_4x4_UNORM_BLOCK
  158: 'astc-4x4-unorm-srgb', // VK_FORMAT_ASTC_4x4_SRGB_BLOCK
  165: 'astc-6x6-unorm', // VK_FORMAT_ASTC_6x6_UNORM_BLOCK
  166: 'astc-6x6-unorm-srgb', // VK_FORMAT_ASTC_6x6_SRGB_BLOCK
  171: 'astc-8x8-unorm', // VK_FORMAT_ASTC_8x8_UNORM_BLOCK
  172: 'astc-8x8-unorm-srgb', // VK_FORMAT_ASTC_8x8_SRGB_BLOCK
};

/** Fast 12-byte magic test for Khronos KTX2 containers. */
export function isKtx2Container(input: ArrayBuffer | Uint8Array): boolean {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < KTX2_IDENTIFIER.byteLength) {
    return false;
  }
  for (let i = 0; i < KTX2_IDENTIFIER.byteLength; i++) {
    if (bytes[i] !== KTX2_IDENTIFIER[i]) {
      return false;
    }
  }
  return true;
}

function readUint64Safe(view: DataView, offset: number, label: string): number {
  const lo = view.getUint32(offset, true);
  const hi = view.getUint32(offset + 4, true);
  const value = hi * 0x100000000 + lo;
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`KTX2 ${label} exceeds JS safe integer range.`);
  }
  return value;
}

function parseBasicDfd(
  view: DataView,
  dfdOffset: number,
  dfdLength: number,
  totalLength: number
): Ktx2BasicDfd | undefined {
  if (dfdOffset === 0 || dfdLength < 28 || dfdOffset + dfdLength > totalLength) {
    return undefined;
  }
  // 4 bytes totalSize, then DFD block: 4B vendor/type, 4B version/size, 4B model/primaries/transfer/flags, 4B blockDims
  const blockStart = dfdOffset + 4;
  const descriptorType = (view.getUint32(blockStart, true) >>> 17) & 0x7fff;
  if (descriptorType !== 0) {
    return undefined;
  }
  const colorModel = view.getUint8(blockStart + 8);
  const colorPrimaries = view.getUint8(blockStart + 9);
  const transferFunction = view.getUint8(blockStart + 10);
  const flags = view.getUint8(blockStart + 11);
  const texelBlockDimension: readonly [number, number, number, number] = [
    view.getUint8(blockStart + 12) + 1,
    view.getUint8(blockStart + 13) + 1,
    view.getUint8(blockStart + 14) + 1,
    view.getUint8(blockStart + 15) + 1,
  ];
  return { colorModel, colorPrimaries, transferFunction, flags, texelBlockDimension };
}

/**
 * Parse a Khronos KTX2 binary header, Data Format Descriptor, and Level Index with zero copy.
 * Distinguishes direct GPU formats (`kind: 'raw'`, optionally Zstd/Zlib supercompressed) from
 * Basis Universal universal payloads (`kind: 'basisu'`, ETC1S or UASTC LDR/HDR).
 */
export function parseKtx2Container(input: ArrayBuffer | Uint8Array<ArrayBuffer>): ParsedKtx2Container {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < 80) {
    throw new RangeError('KTX2 payload is shorter than the 80-byte header.');
  }
  if (!isKtx2Container(bytes)) {
    throw new TypeError('Invalid KTX2 file identifier.');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const vkFormat = view.getUint32(12, true);
  const typeSize = view.getUint32(16, true);
  const width = view.getUint32(20, true);
  const height = Math.max(1, view.getUint32(24, true));
  const depth = Math.max(1, view.getUint32(28, true));
  const layerCount = Math.max(1, view.getUint32(32, true));
  const faceCount = Math.max(1, view.getUint32(36, true));
  const levelCount = Math.max(1, view.getUint32(40, true));
  const supercompressionScheme = view.getUint32(44, true);
  const dfdByteOffset = view.getUint32(48, true);
  const dfdByteLength = view.getUint32(52, true);

  if (width === 0) {
    throw new RangeError('KTX2 pixelWidth must be > 0.');
  }
  const indexEnd = 80 + levelCount * 24;
  if (indexEnd > bytes.byteLength) {
    throw new RangeError('KTX2 level index exceeds buffer bounds.');
  }

  const levels: Ktx2LevelIndexEntry[] = [];
  for (let i = 0; i < levelCount; i++) {
    const off = 80 + i * 24;
    const byteOffset = readUint64Safe(view, off, `level[${i}].byteOffset`);
    const byteLength = readUint64Safe(view, off + 8, `level[${i}].byteLength`);
    const uncompressedByteLength = readUint64Safe(view, off + 16, `level[${i}].uncompressedByteLength`);
    if (byteOffset + byteLength > bytes.byteLength) {
      throw new RangeError(`KTX2 level ${i} range [${byteOffset}, +${byteLength}) exceeds buffer length.`);
    }
    levels.push({ byteOffset, byteLength, uncompressedByteLength });
  }

  const dfd = parseBasicDfd(view, dfdByteOffset, dfdByteLength, bytes.byteLength);
  const isBasis =
    vkFormat === 0 ||
    supercompressionScheme === KTX2_SUPERCOMPRESSION_BASIS_LZ ||
    dfd?.colorModel === KTX2_DFD_COLOR_MODEL_ETC1S ||
    dfd?.colorModel === KTX2_DFD_COLOR_MODEL_UASTC ||
    dfd?.colorModel === KTX2_DFD_COLOR_MODEL_UASTC_HDR_4X4 ||
    dfd?.colorModel === KTX2_DFD_COLOR_MODEL_UASTC_HDR_6X6;

  const format = isBasis ? undefined : VK_FORMAT_TO_GPU[vkFormat];
  if (!isBasis && format === undefined) {
    throw new TypeError(`Unsupported KTX2 vkFormat ${vkFormat}.`);
  }

  const srgb =
    format !== undefined ? format.endsWith('-srgb') : dfd?.transferFunction === KTX2_DFD_TRANSFER_SRGB;

  return {
    kind: isBasis ? 'basisu' : 'raw',
    vkFormat,
    format,
    typeSize,
    width,
    height,
    depth,
    layerCount,
    faceCount,
    levelCount,
    supercompressionScheme,
    dfd,
    srgb,
    levels,
    bytes,
  };
}

export type Ktx2SupercompressionDecompressor = (
  compressed: Uint8Array<ArrayBuffer>,
  scheme: number,
  expectedUncompressedBytes: number
) => Promise<Uint8Array<ArrayBuffer>>;

/**
 * Extract all 2D mip levels from a direct (`kind === 'raw'`) KTX2 container into a DecodedTexturePayload,
 * invoking `decompress` when the container uses Zstd or Zlib supercompression.
 */
export async function extractRawKtx2Payload(
  container: ParsedKtx2Container,
  decompress?: Ktx2SupercompressionDecompressor
): Promise<DecodedTexturePayload> {
  if (container.kind !== 'raw' || container.format === undefined) {
    throw new TypeError('extractRawKtx2Payload only accepts direct GPU format (vkFormat != 0) KTX2 files.');
  }
  if (container.layerCount > 1 || container.faceCount > 1 || container.depth > 1) {
    throw new TypeError('extractRawKtx2Payload currently supports single-layer 2D KTX2 textures.');
  }

  const format = container.format;
  const levels: DecodedTextureMipLevel[] = [];

  for (let m = 0; m < container.levels.length; m++) {
    const entry = container.levels[m]!;
    const mw = Math.max(1, container.width >>> m);
    const mh = Math.max(1, container.height >>> m);
    const layout = computeTextureMipLayout(format, mw, mh);

    const rawSlice = container.bytes.subarray(entry.byteOffset, entry.byteOffset + entry.byteLength);
    let mipBytes: Uint8Array<ArrayBuffer>;
    if (container.supercompressionScheme === KTX2_SUPERCOMPRESSION_NONE) {
      mipBytes = rawSlice;
    } else {
      if (decompress === undefined) {
        throw new Error(
          `KTX2 uses supercompression scheme ${container.supercompressionScheme}; supply a decompressor.`
        );
      }
      const expected = entry.uncompressedByteLength || layout.byteLength;
      mipBytes = await decompress(rawSlice, container.supercompressionScheme, expected);
    }

    if (mipBytes.byteLength < layout.byteLength) {
      throw new RangeError(
        `KTX2 mip ${m} byte length ${mipBytes.byteLength} is smaller than required ${layout.byteLength}.`
      );
    }
    const levelData =
      mipBytes.byteLength === layout.byteLength ? mipBytes : mipBytes.subarray(0, layout.byteLength);
    levels.push({
      width: mw,
      height: mh,
      bytesPerRow: layout.bytesPerRow,
      rowsPerImage: layout.rowsPerImage,
      data: levelData,
    });
  }

  return {
    width: container.width,
    height: container.height,
    format,
    levels,
    sourceKind: 'ktx2',
  };
}
