/**
 * Canonical GPU texture formats supported across MapZeta's shared parsers, Resource Worker codecs,
 * and Scene Worker GPU uploaders (zero dependency on `@webgpu/types` so `shared` compiles in all workers).
 */
export type TextureGpuFormat =
  | 'rgba8unorm'
  | 'rgba8unorm-srgb'
  | 'rg11b10ufloat'
  | 'rgba16float'
  | 'bc1-rgba-unorm'
  | 'bc1-rgba-unorm-srgb'
  | 'bc4-r-unorm'
  | 'bc4-r-snorm'
  | 'bc5-rg-unorm'
  | 'bc5-rg-snorm'
  | 'bc6h-rgb-ufloat'
  | 'bc6h-rgb-float'
  | 'bc7-rgba-unorm'
  | 'bc7-rgba-unorm-srgb'
  | 'astc-4x4-unorm'
  | 'astc-4x4-unorm-srgb'
  | 'astc-6x6-unorm'
  | 'astc-6x6-unorm-srgb'
  | 'astc-8x8-unorm'
  | 'astc-8x8-unorm-srgb'
  | 'etc2-rgb8unorm'
  | 'etc2-rgb8unorm-srgb'
  | 'etc2-rgba8unorm'
  | 'etc2-rgba8unorm-srgb'
  | 'eac-r11unorm'
  | 'eac-rg11unorm';

export type TextureCompressionFamily = 'bc' | 'astc' | 'etc2';

export interface TextureFormatDescriptor {
  readonly format: TextureGpuFormat;
  readonly blockWidth: number;
  readonly blockHeight: number;
  readonly bytesPerBlock: number;
  readonly compressed: boolean;
  readonly srgb: boolean;
  readonly channels: 1 | 2 | 3 | 4;
  readonly requiredFeature: TextureCompressionFamily | undefined;
}

export interface TextureMipLayout {
  readonly width: number;
  readonly height: number;
  readonly physicalWidth: number;
  readonly physicalHeight: number;
  readonly blocksX: number;
  readonly blocksY: number;
  readonly bytesPerRow: number;
  readonly rowsPerImage: number;
  readonly byteLength: number;
}

const FORMAT_TABLE: Readonly<Record<TextureGpuFormat, TextureFormatDescriptor>> = {
  rgba8unorm: {
    format: 'rgba8unorm',
    blockWidth: 1,
    blockHeight: 1,
    bytesPerBlock: 4,
    compressed: false,
    srgb: false,
    channels: 4,
    requiredFeature: undefined,
  },
  'rgba8unorm-srgb': {
    format: 'rgba8unorm-srgb',
    blockWidth: 1,
    blockHeight: 1,
    bytesPerBlock: 4,
    compressed: false,
    srgb: true,
    channels: 4,
    requiredFeature: undefined,
  },
  rg11b10ufloat: {
    format: 'rg11b10ufloat',
    blockWidth: 1,
    blockHeight: 1,
    bytesPerBlock: 4,
    compressed: false,
    srgb: false,
    channels: 3,
    requiredFeature: undefined,
  },
  rgba16float: {
    format: 'rgba16float',
    blockWidth: 1,
    blockHeight: 1,
    bytesPerBlock: 8,
    compressed: false,
    srgb: false,
    channels: 4,
    requiredFeature: undefined,
  },
  'bc1-rgba-unorm': {
    format: 'bc1-rgba-unorm',
    blockWidth: 4,
    blockHeight: 4,
    bytesPerBlock: 8,
    compressed: true,
    srgb: false,
    channels: 4,
    requiredFeature: 'bc',
  },
  'bc1-rgba-unorm-srgb': {
    format: 'bc1-rgba-unorm-srgb',
    blockWidth: 4,
    blockHeight: 4,
    bytesPerBlock: 8,
    compressed: true,
    srgb: true,
    channels: 4,
    requiredFeature: 'bc',
  },
  'bc4-r-unorm': {
    format: 'bc4-r-unorm',
    blockWidth: 4,
    blockHeight: 4,
    bytesPerBlock: 8,
    compressed: true,
    srgb: false,
    channels: 1,
    requiredFeature: 'bc',
  },
  'bc4-r-snorm': {
    format: 'bc4-r-snorm',
    blockWidth: 4,
    blockHeight: 4,
    bytesPerBlock: 8,
    compressed: true,
    srgb: false,
    channels: 1,
    requiredFeature: 'bc',
  },
  'bc5-rg-unorm': {
    format: 'bc5-rg-unorm',
    blockWidth: 4,
    blockHeight: 4,
    bytesPerBlock: 16,
    compressed: true,
    srgb: false,
    channels: 2,
    requiredFeature: 'bc',
  },
  'bc5-rg-snorm': {
    format: 'bc5-rg-snorm',
    blockWidth: 4,
    blockHeight: 4,
    bytesPerBlock: 16,
    compressed: true,
    srgb: false,
    channels: 2,
    requiredFeature: 'bc',
  },
  'bc6h-rgb-ufloat': {
    format: 'bc6h-rgb-ufloat',
    blockWidth: 4,
    blockHeight: 4,
    bytesPerBlock: 16,
    compressed: true,
    srgb: false,
    channels: 3,
    requiredFeature: 'bc',
  },
  'bc6h-rgb-float': {
    format: 'bc6h-rgb-float',
    blockWidth: 4,
    blockHeight: 4,
    bytesPerBlock: 16,
    compressed: true,
    srgb: false,
    channels: 3,
    requiredFeature: 'bc',
  },
  'bc7-rgba-unorm': {
    format: 'bc7-rgba-unorm',
    blockWidth: 4,
    blockHeight: 4,
    bytesPerBlock: 16,
    compressed: true,
    srgb: false,
    channels: 4,
    requiredFeature: 'bc',
  },
  'bc7-rgba-unorm-srgb': {
    format: 'bc7-rgba-unorm-srgb',
    blockWidth: 4,
    blockHeight: 4,
    bytesPerBlock: 16,
    compressed: true,
    srgb: true,
    channels: 4,
    requiredFeature: 'bc',
  },
  'astc-4x4-unorm': {
    format: 'astc-4x4-unorm',
    blockWidth: 4,
    blockHeight: 4,
    bytesPerBlock: 16,
    compressed: true,
    srgb: false,
    channels: 4,
    requiredFeature: 'astc',
  },
  'astc-4x4-unorm-srgb': {
    format: 'astc-4x4-unorm-srgb',
    blockWidth: 4,
    blockHeight: 4,
    bytesPerBlock: 16,
    compressed: true,
    srgb: true,
    channels: 4,
    requiredFeature: 'astc',
  },
  'astc-6x6-unorm': {
    format: 'astc-6x6-unorm',
    blockWidth: 6,
    blockHeight: 6,
    bytesPerBlock: 16,
    compressed: true,
    srgb: false,
    channels: 4,
    requiredFeature: 'astc',
  },
  'astc-6x6-unorm-srgb': {
    format: 'astc-6x6-unorm-srgb',
    blockWidth: 6,
    blockHeight: 6,
    bytesPerBlock: 16,
    compressed: true,
    srgb: true,
    channels: 4,
    requiredFeature: 'astc',
  },
  'astc-8x8-unorm': {
    format: 'astc-8x8-unorm',
    blockWidth: 8,
    blockHeight: 8,
    bytesPerBlock: 16,
    compressed: true,
    srgb: false,
    channels: 4,
    requiredFeature: 'astc',
  },
  'astc-8x8-unorm-srgb': {
    format: 'astc-8x8-unorm-srgb',
    blockWidth: 8,
    blockHeight: 8,
    bytesPerBlock: 16,
    compressed: true,
    srgb: true,
    channels: 4,
    requiredFeature: 'astc',
  },
  'etc2-rgb8unorm': {
    format: 'etc2-rgb8unorm',
    blockWidth: 4,
    blockHeight: 4,
    bytesPerBlock: 8,
    compressed: true,
    srgb: false,
    channels: 3,
    requiredFeature: 'etc2',
  },
  'etc2-rgb8unorm-srgb': {
    format: 'etc2-rgb8unorm-srgb',
    blockWidth: 4,
    blockHeight: 4,
    bytesPerBlock: 8,
    compressed: true,
    srgb: true,
    channels: 3,
    requiredFeature: 'etc2',
  },
  'etc2-rgba8unorm': {
    format: 'etc2-rgba8unorm',
    blockWidth: 4,
    blockHeight: 4,
    bytesPerBlock: 16,
    compressed: true,
    srgb: false,
    channels: 4,
    requiredFeature: 'etc2',
  },
  'etc2-rgba8unorm-srgb': {
    format: 'etc2-rgba8unorm-srgb',
    blockWidth: 4,
    blockHeight: 4,
    bytesPerBlock: 16,
    compressed: true,
    srgb: true,
    channels: 4,
    requiredFeature: 'etc2',
  },
  'eac-r11unorm': {
    format: 'eac-r11unorm',
    blockWidth: 4,
    blockHeight: 4,
    bytesPerBlock: 8,
    compressed: true,
    srgb: false,
    channels: 1,
    requiredFeature: 'etc2',
  },
  'eac-rg11unorm': {
    format: 'eac-rg11unorm',
    blockWidth: 4,
    blockHeight: 4,
    bytesPerBlock: 16,
    compressed: true,
    srgb: false,
    channels: 2,
    requiredFeature: 'etc2',
  },
};

export const ZSTD_FRAME_MAGIC = 0xfd2fb528;

export function describeTextureFormat(format: TextureGpuFormat): TextureFormatDescriptor {
  return FORMAT_TABLE[format];
}

export function isCompressedTextureFormat(format: TextureGpuFormat): boolean {
  return FORMAT_TABLE[format].compressed;
}

export function isSrgbTextureFormat(format: TextureGpuFormat): boolean {
  return FORMAT_TABLE[format].srgb;
}

export function requiredCompressionFeature(format: TextureGpuFormat): TextureCompressionFamily | undefined {
  return FORMAT_TABLE[format].requiredFeature;
}

export function computeTextureMipLayout(
  format: TextureGpuFormat,
  width: number,
  height: number
): TextureMipLayout {
  const desc = FORMAT_TABLE[format];
  const w = Math.max(1, width | 0);
  const h = Math.max(1, height | 0);
  const blocksX = Math.max(1, Math.ceil(w / desc.blockWidth));
  const blocksY = Math.max(1, Math.ceil(h / desc.blockHeight));
  const physicalWidth = blocksX * desc.blockWidth;
  const physicalHeight = blocksY * desc.blockHeight;
  const bytesPerRow = blocksX * desc.bytesPerBlock;
  const rowsPerImage = blocksY;
  return {
    width: w,
    height: h,
    physicalWidth,
    physicalHeight,
    blocksX,
    blocksY,
    bytesPerRow,
    rowsPerImage,
    byteLength: bytesPerRow * rowsPerImage,
  };
}

/** Detect standard Zstd frame magic (0x28 0xB5 0x2F 0xFD little-endian). */
export function isZstdFrame(input: ArrayBuffer | Uint8Array): boolean {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < 4) {
    return false;
  }
  const magic = (bytes[0]! | (bytes[1]! << 8) | (bytes[2]! << 16) | (bytes[3]! << 24)) >>> 0;
  return magic === ZSTD_FRAME_MAGIC;
}

/** Detect standard Gzip frame magic (0x1F 0x8B). */
export function isGzipFrame(input: ArrayBuffer | Uint8Array): boolean {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  return bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}
