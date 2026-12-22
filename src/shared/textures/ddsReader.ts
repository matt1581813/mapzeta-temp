import type { DecodedTexturePayload } from './DecodedTexturePayload.js';
import { computeTextureMipLayout, isZstdFrame, type TextureGpuFormat } from './TextureFormat.js';

/** Parsed BC1/BC4/BC5/BC6H/BC7 DDS mip payload ready for direct zero-transcode `queue.writeTexture`. */
export interface ParsedDdsLevel {
  readonly width: number;
  readonly height: number;
  readonly bytesPerRow: number;
  readonly rowsPerImage: number;
  readonly data: Uint8Array<ArrayBuffer>;
}

export interface ParsedDdsPayload {
  readonly width: number;
  readonly height: number;
  readonly dxgiFormat: number;
  readonly format: TextureGpuFormat;
  readonly levels: readonly ParsedDdsLevel[];
}

export interface ParseDdsOptions {
  /** Apply sRGB format when a legacy FourCC (such as DXT1) carries no explicit DX10 color-space header. */
  readonly srgbHint?: boolean;
}

const DDS_MAGIC = 0x20534444; // 'DDS '
const FOURCC_DX10 = 0x30315844; // 'DX10'
const FOURCC_DXT1 = 0x31545844; // 'DXT1' (BC1)
const FOURCC_ATI1 = 0x31495441; // 'ATI1' (BC4U)
const FOURCC_BC4U = 0x55344342; // 'BC4U'
const FOURCC_BC4S = 0x53344342; // 'BC4S'
const FOURCC_ATI2 = 0x32495441; // 'ATI2' (BC5U)
const FOURCC_BC5U = 0x55354342; // 'BC5U'
const FOURCC_BC5S = 0x53354342; // 'BC5S'

const DXGI_FORMAT_BC1_UNORM = 71;
const DXGI_FORMAT_BC1_UNORM_SRGB = 72;
const DXGI_FORMAT_BC4_UNORM = 80;
const DXGI_FORMAT_BC4_SNORM = 81;
const DXGI_FORMAT_BC5_UNORM = 83;
const DXGI_FORMAT_BC5_SNORM = 84;
const DXGI_FORMAT_BC6H_UF16 = 95;
const DXGI_FORMAT_BC6H_SF16 = 96;
const DXGI_FORMAT_BC7_UNORM = 98;
const DXGI_FORMAT_BC7_UNORM_SRGB = 99;

function dxgiToTextureFormat(dxgiFormat: number): TextureGpuFormat | undefined {
  switch (dxgiFormat) {
    case DXGI_FORMAT_BC1_UNORM:
      return 'bc1-rgba-unorm';
    case DXGI_FORMAT_BC1_UNORM_SRGB:
      return 'bc1-rgba-unorm-srgb';
    case DXGI_FORMAT_BC4_UNORM:
      return 'bc4-r-unorm';
    case DXGI_FORMAT_BC4_SNORM:
      return 'bc4-r-snorm';
    case DXGI_FORMAT_BC5_UNORM:
      return 'bc5-rg-unorm';
    case DXGI_FORMAT_BC5_SNORM:
      return 'bc5-rg-snorm';
    case DXGI_FORMAT_BC6H_UF16:
      return 'bc6h-rgb-ufloat';
    case DXGI_FORMAT_BC6H_SF16:
      return 'bc6h-rgb-float';
    case DXGI_FORMAT_BC7_UNORM:
      return 'bc7-rgba-unorm';
    case DXGI_FORMAT_BC7_UNORM_SRGB:
      return 'bc7-rgba-unorm-srgb';
    default:
      return undefined;
  }
}

/**
 * Parse a BC1 / BC4 / BC5 / BC6H / BC7 DDS container (single-mip or multi-mip) into zero-copy subarray slices.
 */
export function parseBcDds(buffer: ArrayBuffer, options?: ParseDdsOptions): ParsedDdsPayload {
  if (isZstdFrame(buffer)) {
    throw new TypeError(
      'DDS payload is Zstd-supercompressed; decompress with Zstd before calling parseBcDds.'
    );
  }
  if (buffer.byteLength < 128) {
    throw new RangeError('DDS payload is shorter than the 128-byte header.');
  }
  const view = new DataView(buffer);
  if (view.getUint32(0, true) !== DDS_MAGIC) {
    throw new TypeError('Invalid DDS magic header.');
  }
  const height = view.getUint32(12, true);
  const width = view.getUint32(16, true);
  if (width === 0 || height === 0) {
    throw new RangeError(`Invalid DDS dimensions ${width}x${height}.`);
  }
  const mipCount = Math.max(1, view.getUint32(28, true));
  const fourCC = view.getUint32(84, true);

  let offset = 128;
  let dxgiFormat = 0;
  if (fourCC === FOURCC_DX10) {
    if (buffer.byteLength < 148) {
      throw new RangeError('DDS DX10 payload is shorter than 148 bytes.');
    }
    dxgiFormat = view.getUint32(128, true);
    offset = 148;
  } else if (fourCC === FOURCC_DXT1) {
    dxgiFormat = options?.srgbHint ? DXGI_FORMAT_BC1_UNORM_SRGB : DXGI_FORMAT_BC1_UNORM;
  } else if (fourCC === FOURCC_ATI1 || fourCC === FOURCC_BC4U) {
    dxgiFormat = DXGI_FORMAT_BC4_UNORM;
  } else if (fourCC === FOURCC_BC4S) {
    dxgiFormat = DXGI_FORMAT_BC4_SNORM;
  } else if (fourCC === FOURCC_ATI2 || fourCC === FOURCC_BC5U) {
    dxgiFormat = DXGI_FORMAT_BC5_UNORM;
  } else if (fourCC === FOURCC_BC5S) {
    dxgiFormat = DXGI_FORMAT_BC5_SNORM;
  } else {
    throw new TypeError(`Unsupported legacy DDS FourCC: 0x${fourCC.toString(16)}`);
  }

  const format = dxgiToTextureFormat(dxgiFormat);
  if (format === undefined) {
    throw new TypeError(`Unsupported DDS DXGI format ${dxgiFormat}; expected BC1, BC4, BC5, BC6H, or BC7.`);
  }

  const levels: ParsedDdsLevel[] = [];
  for (let m = 0; m < mipCount; m++) {
    const mw = Math.max(1, width >>> m);
    const mh = Math.max(1, height >>> m);
    const layout = computeTextureMipLayout(format, mw, mh);
    if (offset + layout.byteLength > buffer.byteLength) {
      if (levels.length > 0) {
        break;
      }
      throw new RangeError(
        `DDS mip ${m} (${layout.byteLength} B) exceeds buffer size (${buffer.byteLength} B).`
      );
    }
    levels.push({
      width: Math.max(4, mw),
      height: Math.max(4, mh),
      bytesPerRow: layout.bytesPerRow,
      rowsPerImage: layout.rowsPerImage,
      data: new Uint8Array(buffer, offset, layout.byteLength),
    });
    offset += layout.byteLength;
    if (mw <= 4 && mh <= 4) {
      break;
    }
  }

  return { width, height, dxgiFormat, format, levels };
}

/** Convert a parsed DDS container into the engine's unified zero-copy DecodedTexturePayload. */
export function ddsToDecodedTexturePayload(parsed: ParsedDdsPayload): DecodedTexturePayload {
  return {
    width: parsed.width,
    height: parsed.height,
    format: parsed.format,
    levels: parsed.levels,
    sourceKind: 'dds',
  };
}
