/** Parsed BC7/BC5 DDS mip payload ready for direct zero-transcode `queue.writeTexture`. */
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
  readonly levels: readonly ParsedDdsLevel[];
}

const DDS_MAGIC = 0x20534444;
const FOURCC_DX10 = 0x30315844;
const FOURCC_ATI2 = 0x32495441;
const FOURCC_BC5U = 0x55354342;
const DXGI_FORMAT_BC5_UNORM = 83;
const DXGI_FORMAT_BC7_UNORM = 98;
const DXGI_FORMAT_BC7_UNORM_SRGB = 99;

/**
 * Parse a 16-byte-per-block BC7 or BC5 DDS container (single-mip or multi-mip) into zero-copy subarray slices.
 */
export function parseBcDds(buffer: ArrayBuffer): ParsedDdsPayload {
  if (buffer.byteLength < 128) {
    throw new RangeError('DDS payload is shorter than the 128-byte header.');
  }
  const view = new DataView(buffer);
  if (view.getUint32(0, true) !== DDS_MAGIC) {
    throw new TypeError('Invalid DDS magic header.');
  }
  const height = view.getUint32(12, true);
  const width = view.getUint32(16, true);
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
  } else if (fourCC === FOURCC_ATI2 || fourCC === FOURCC_BC5U) {
    dxgiFormat = DXGI_FORMAT_BC5_UNORM;
  } else {
    throw new TypeError(`Unsupported legacy DDS FourCC: 0x${fourCC.toString(16)}`);
  }

  if (
    dxgiFormat !== DXGI_FORMAT_BC5_UNORM &&
    dxgiFormat !== DXGI_FORMAT_BC7_UNORM &&
    dxgiFormat !== DXGI_FORMAT_BC7_UNORM_SRGB
  ) {
    throw new TypeError(`Unsupported DDS DXGI format ${dxgiFormat}; expected BC5 or BC7.`);
  }

  const levels: ParsedDdsLevel[] = [];
  for (let m = 0; m < mipCount; m++) {
    const mw = Math.max(4, width >> m);
    const mh = Math.max(4, height >> m);
    const blocksX = Math.max(1, Math.ceil(mw / 4));
    const blocksY = Math.max(1, Math.ceil(mh / 4));
    const bytesPerRow = blocksX * 16;
    const byteLength = bytesPerRow * blocksY;
    if (offset + byteLength > buffer.byteLength) {
      if (levels.length > 0) {
        break;
      }
      throw new RangeError(`DDS mip ${m} (${byteLength} B) exceeds buffer size (${buffer.byteLength} B).`);
    }
    levels.push({
      width: mw,
      height: mh,
      bytesPerRow,
      rowsPerImage: blocksY,
      data: new Uint8Array(buffer, offset, byteLength),
    });
    offset += byteLength;
    if (mw === 4 && mh === 4) {
      break;
    }
  }

  return { width, height, dxgiFormat, levels };
}
