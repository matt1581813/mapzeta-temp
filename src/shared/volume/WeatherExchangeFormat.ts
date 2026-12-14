/**
 * Compact network binary container (`MZWX v1`) for MapZeta stratified global & regional weather states.
 *
 * Pure shared module (zero DOM, WebGPU, or network dependencies):
 *   - 40-byte little-endian self-describing header with strict bounds & integrity validation.
 *   - Plane-separated channels (4 = L0 only, 8 = L0 + L1) with zero cross-channel bleed and zero
 *     premultiplied-alpha ambiguity.
 *   - Per-channel uniform bit-depth quantization (`0` = constant plane stored inline in header, `1..8` bits),
 *     2D spatial prediction (`None / Sub / Avg / Paeth`), optional inter-frame quantized delta (`IS_DELTA`),
 *     and native browser/Node `DecompressionStream('deflate-raw')` decoding.
 */

export const WEATHER_EXCHANGE_MAGIC = 0x58575a4d; // ASCII "MZWX" little-endian
export const WEATHER_EXCHANGE_VERSION = 1;
export const WEATHER_EXCHANGE_HEADER_BYTES = 40;
export const WEATHER_EXCHANGE_MAX_DIMENSION = 16384;
export const WEATHER_EXCHANGE_MAX_PIXELS = 4096 * 4096;

export const WEATHER_EXCHANGE_FLAG_HAS_LAYER1 = 1 << 0;
export const WEATHER_EXCHANGE_FLAG_IS_DELTA = 1 << 1;
export const WEATHER_EXCHANGE_FLAG_PLANAR_PREDICTOR = 1 << 2;
export const WEATHER_EXCHANGE_FLAG_DEFLATE_RAW = 1 << 3;

export const WEATHER_EXCHANGE_PREDICTOR_NONE = 0;
export const WEATHER_EXCHANGE_PREDICTOR_SUB = 1;
export const WEATHER_EXCHANGE_PREDICTOR_AVG = 2;
export const WEATHER_EXCHANGE_PREDICTOR_PAETH = 3;

export type WeatherExchangePredictor = 0 | 1 | 2 | 3;

/** Validated immutable 40-byte `MZWX v1` binary header. */
export interface WeatherExchangeHeader {
  readonly version: typeof WEATHER_EXCHANGE_VERSION;
  readonly flags: number;
  readonly hasLayer1: boolean;
  readonly isDelta: boolean;
  readonly usesPredictor: boolean;
  readonly usesDeflateRaw: boolean;
  readonly predictor: WeatherExchangePredictor;
  readonly channelCount: 4 | 8;
  readonly width: number;
  readonly height: number;
  readonly quantBits: readonly number[];
  readonly constValues: readonly number[];
  readonly payloadBytes: number;
}

/** Raw non-premultiplied RGBA8 raster ready for direct `GPUQueue.writeTexture` upload. */
export interface WeatherStateRaster {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array<ArrayBuffer>;
}

/** Decoded weather exchange frame containing RGBA8 GPU rasters plus optional quantized planes for P-frame delta bases. */
export interface DecodedWeatherExchangePackage {
  readonly header: WeatherExchangeHeader;
  readonly layer0: WeatherStateRaster;
  readonly layer1: WeatherStateRaster | undefined;
  /** Unscaled quantized planes (one per channel; length 0 for constant planes) retained when this frame serves as a delta base. */
  readonly quantizedPlanes: readonly Uint8Array<ArrayBuffer>[];
}

// Precomputed 256-entry lookup tables mapping quantized integer q in [0, (1<<b)-1] -> u8 [0, 255].
const DEQUANT_LUTS: readonly Uint8Array[] = Array.from({ length: 9 }, (_, bits) => {
  const lut = new Uint8Array(256);
  if (bits === 0) {
    return lut;
  }
  const levels = (1 << bits) - 1;
  for (let q = 0; q < 256; q++) {
    const clamped = q <= levels ? q : levels;
    lut[q] = Math.round((clamped * 255) / levels);
  }
  return lut;
});

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) {
    return a;
  }
  return pb <= pc ? b : c;
}

/**
 * Parse and strictly validate the 40-byte `MZWX v1` container header at the untrusted network boundary.
 * @throws TypeError on malformed magic, version, flags, dimensions, bit depths, or truncated payload.
 */
export function parseWeatherExchangeHeader(source: ArrayBuffer | Uint8Array): WeatherExchangeHeader {
  const bytes = source instanceof Uint8Array ? source : new Uint8Array(source);
  if (bytes.byteLength < WEATHER_EXCHANGE_HEADER_BYTES) {
    throw new TypeError(
      `MZWX buffer too small (${bytes.byteLength} bytes; expected at least ${WEATHER_EXCHANGE_HEADER_BYTES}).`
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== WEATHER_EXCHANGE_MAGIC) {
    throw new TypeError(
      `Invalid MZWX magic 0x${magic.toString(16)}; expected 0x${WEATHER_EXCHANGE_MAGIC.toString(16)}.`
    );
  }
  const version = view.getUint8(4);
  if (version !== WEATHER_EXCHANGE_VERSION) {
    throw new TypeError(`Unsupported MZWX version ${version}; expected ${WEATHER_EXCHANGE_VERSION}.`);
  }
  const flags = view.getUint8(5);
  const knownMask =
    WEATHER_EXCHANGE_FLAG_HAS_LAYER1 |
    WEATHER_EXCHANGE_FLAG_IS_DELTA |
    WEATHER_EXCHANGE_FLAG_PLANAR_PREDICTOR |
    WEATHER_EXCHANGE_FLAG_DEFLATE_RAW;
  if ((flags & ~knownMask) !== 0) {
    throw new TypeError(`Unsupported MZWX flags bitmask 0x${flags.toString(16)}.`);
  }
  const predictor = view.getUint8(6);
  if (predictor > WEATHER_EXCHANGE_PREDICTOR_PAETH) {
    throw new TypeError(`Unsupported MZWX spatial predictor ${predictor}.`);
  }
  const channelCount = view.getUint8(7);
  const hasLayer1 = (flags & WEATHER_EXCHANGE_FLAG_HAS_LAYER1) !== 0;
  const expectedChannels = hasLayer1 ? 8 : 4;
  if (channelCount !== expectedChannels) {
    throw new TypeError(
      `MZWX channelCount ${channelCount} mismatches HAS_LAYER1 flag (expected ${expectedChannels}).`
    );
  }
  const width = view.getUint32(8, true);
  const height = view.getUint32(12, true);
  if (
    width < 2 ||
    height < 2 ||
    width > WEATHER_EXCHANGE_MAX_DIMENSION ||
    height > WEATHER_EXCHANGE_MAX_DIMENSION ||
    width * height > WEATHER_EXCHANGE_MAX_PIXELS
  ) {
    throw new TypeError(`Invalid MZWX dimensions ${width}x${height}.`);
  }
  const quantBits: number[] = [];
  const constValues: number[] = [];
  for (let c = 0; c < 8; c++) {
    const bits = view.getUint8(16 + c);
    if (bits > 8) {
      throw new TypeError(`Invalid MZWX quantBits[${c}]=${bits}; must be in [0, 8].`);
    }
    quantBits.push(bits);
    constValues.push(view.getUint8(24 + c));
  }
  const payloadBytes = view.getUint32(32, true);
  if (WEATHER_EXCHANGE_HEADER_BYTES + payloadBytes !== bytes.byteLength) {
    throw new TypeError(
      `MZWX payload size mismatch: header declares ${payloadBytes} bytes, buffer has ${bytes.byteLength - WEATHER_EXCHANGE_HEADER_BYTES}.`
    );
  }
  const reserved = view.getUint32(36, true);
  if (reserved !== 0) {
    throw new TypeError(`Unsupported non-zero MZWX reserved header field ${reserved}.`);
  }
  return Object.freeze({
    version: WEATHER_EXCHANGE_VERSION,
    flags,
    hasLayer1,
    isDelta: (flags & WEATHER_EXCHANGE_FLAG_IS_DELTA) !== 0,
    usesPredictor: (flags & WEATHER_EXCHANGE_FLAG_PLANAR_PREDICTOR) !== 0,
    usesDeflateRaw: (flags & WEATHER_EXCHANGE_FLAG_DEFLATE_RAW) !== 0,
    predictor: predictor as WeatherExchangePredictor,
    channelCount: expectedChannels,
    width,
    height,
    quantBits: Object.freeze(quantBits),
    constValues: Object.freeze(constValues),
    payloadBytes,
  });
}

/**
 * Inflate a `deflate-raw` buffer via the platform native `DecompressionStream` with a hard output byte cap.
 */
async function inflateDeflateRawBounded(
  compressed: Uint8Array<ArrayBuffer>,
  expectedBytes: number
): Promise<Uint8Array<ArrayBuffer>> {
  if (expectedBytes === 0) {
    return new Uint8Array(new ArrayBuffer(0));
  }
  if (typeof DecompressionStream !== 'function') {
    throw new Error('Native DecompressionStream is required to decode compressed MZWX weather packages.');
  }
  const stream = new DecompressionStream('deflate-raw');
  const writer = stream.writable.getWriter();
  const writePromise = writer
    .write(compressed)
    .then(() => writer.close())
    .catch((err) => {
      // Surface decompression errors from the reader side cleanly.
      void err;
    });
  const reader = stream.readable.getReader();
  const out = new Uint8Array(new ArrayBuffer(expectedBytes));
  let offset = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      if (value === undefined || value.byteLength === 0) {
        continue;
      }
      if (offset + value.byteLength > expectedBytes) {
        throw new TypeError(
          `MZWX decompressed payload exceeded expected ${expectedBytes} bytes (zip-bomb guard triggered).`
        );
      }
      out.set(value, offset);
      offset += value.byteLength;
    }
  } finally {
    reader.releaseLock();
    await writePromise;
  }
  if (offset !== expectedBytes) {
    throw new TypeError(
      `MZWX decompressed payload truncated: got ${offset} bytes, expected ${expectedBytes}.`
    );
  }
  return out;
}

function unfilterPlaneInPlace(
  plane: Uint8Array<ArrayBuffer>,
  width: number,
  height: number,
  predictor: WeatherExchangePredictor
): void {
  if (predictor === WEATHER_EXCHANGE_PREDICTOR_NONE) {
    return;
  }
  if (predictor === WEATHER_EXCHANGE_PREDICTOR_SUB) {
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 1; x < width; x++) {
        plane[row + x] = (plane[row + x]! + plane[row + x - 1]!) & 0xff;
      }
    }
    return;
  }
  if (predictor === WEATHER_EXCHANGE_PREDICTOR_AVG) {
    // Row 0: left-only prediction.
    for (let x = 1; x < width; x++) {
      plane[x] = (plane[x]! + plane[x - 1]!) & 0xff;
    }
    for (let y = 1; y < height; y++) {
      const row = y * width;
      const prevRow = row - width;
      plane[row] = (plane[row]! + plane[prevRow]!) & 0xff;
      for (let x = 1; x < width; x++) {
        const pred = (plane[row + x - 1]! + plane[prevRow + x]!) >> 1;
        plane[row + x] = (plane[row + x]! + pred) & 0xff;
      }
    }
    return;
  }
  // Paeth predictor.
  for (let x = 1; x < width; x++) {
    plane[x] = (plane[x]! + plane[x - 1]!) & 0xff;
  }
  for (let y = 1; y < height; y++) {
    const row = y * width;
    const prevRow = row - width;
    plane[row] = (plane[row]! + plane[prevRow]!) & 0xff;
    for (let x = 1; x < width; x++) {
      const pred = paethPredictor(plane[row + x - 1]!, plane[prevRow + x]!, plane[prevRow + x - 1]!);
      plane[row + x] = (plane[row + x]! + pred) & 0xff;
    }
  }
}

/**
 * Decode a `MZWX v1` binary buffer into non-premultiplied RGBA8 GPU rasters (L0 and optional L1).
 * For P-frame deltas (`header.isDelta === true`), supply the decoded keyframe `deltaBase`.
 */
export async function decodeWeatherExchangePackage(
  source: ArrayBuffer | Uint8Array,
  deltaBase?: DecodedWeatherExchangePackage
): Promise<DecodedWeatherExchangePackage> {
  const bytes = source instanceof Uint8Array ? source : new Uint8Array(source);
  const header = parseWeatherExchangeHeader(bytes);
  const {
    width,
    height,
    channelCount,
    quantBits,
    constValues,
    isDelta,
    usesPredictor,
    usesDeflateRaw,
    predictor,
  } = header;
  const pixelCount = width * height;

  if (isDelta) {
    if (deltaBase === undefined) {
      throw new TypeError('MZWX delta frame requires a decoded keyframe deltaBase.');
    }
    if (deltaBase.header.isDelta) {
      throw new TypeError('MZWX deltaBase must be a keyframe (nested delta chains are forbidden).');
    }
    if (
      deltaBase.header.width !== width ||
      deltaBase.header.height !== height ||
      deltaBase.header.channelCount !== channelCount
    ) {
      throw new TypeError(
        `MZWX delta dimensions/channels (${width}x${height}x${channelCount}) do not match deltaBase (${deltaBase.header.width}x${deltaBase.header.height}x${deltaBase.header.channelCount}).`
      );
    }
  }

  let activePlanes = 0;
  for (let c = 0; c < channelCount; c++) {
    if (quantBits[c]! > 0) {
      activePlanes += 1;
    }
  }
  const expectedRawBytes = activePlanes * pixelCount;
  const payloadCopy = new Uint8Array(new ArrayBuffer(header.payloadBytes));
  payloadCopy.set(
    bytes.subarray(WEATHER_EXCHANGE_HEADER_BYTES, WEATHER_EXCHANGE_HEADER_BYTES + header.payloadBytes)
  );

  let rawPlanes: Uint8Array<ArrayBuffer>;
  if (usesDeflateRaw) {
    rawPlanes = await inflateDeflateRawBounded(payloadCopy, expectedRawBytes);
  } else {
    if (payloadCopy.byteLength !== expectedRawBytes) {
      throw new TypeError(
        `Uncompressed MZWX payload length ${payloadCopy.byteLength} mismatches expected ${expectedRawBytes} bytes.`
      );
    }
    rawPlanes = payloadCopy;
  }

  const l0Data = new Uint8Array(new ArrayBuffer(pixelCount * 4));
  const l1Data = header.hasLayer1 ? new Uint8Array(new ArrayBuffer(pixelCount * 4)) : undefined;
  const quantizedPlanes: Uint8Array<ArrayBuffer>[] = [];
  let rawOffset = 0;

  for (let c = 0; c < channelCount; c++) {
    const bits = quantBits[c]!;
    const targetData = c < 4 ? l0Data : l1Data!;
    const lane = c & 3;
    if (bits === 0) {
      const fill = constValues[c]!;
      quantizedPlanes.push(new Uint8Array(new ArrayBuffer(0)));
      if (fill !== 0) {
        for (let i = 0, dst = lane; i < pixelCount; i++, dst += 4) {
          targetData[dst] = fill;
        }
      }
      continue;
    }
    const plane = new Uint8Array(new ArrayBuffer(pixelCount));
    plane.set(rawPlanes.subarray(rawOffset, rawOffset + pixelCount));
    rawOffset += pixelCount;

    if (usesPredictor && predictor !== WEATHER_EXCHANGE_PREDICTOR_NONE) {
      unfilterPlaneInPlace(plane, width, height, predictor);
    }
    if (isDelta && deltaBase !== undefined) {
      const baseBits = deltaBase.header.quantBits[c]!;
      if (baseBits === bits) {
        const basePlane = deltaBase.quantizedPlanes[c]!;
        for (let i = 0; i < pixelCount; i++) {
          plane[i] = (plane[i]! + basePlane[i]!) & 0xff;
        }
      } else if (baseBits === 0) {
        const baseLevels = (1 << bits) - 1;
        const baseQ = Math.round((deltaBase.header.constValues[c]! * baseLevels) / 255);
        for (let i = 0; i < pixelCount; i++) {
          plane[i] = (plane[i]! + baseQ) & 0xff;
        }
      } else {
        throw new TypeError(
          `MZWX delta channel ${c} quantBits=${bits} does not match keyframe quantBits=${baseBits}.`
        );
      }
    }
    quantizedPlanes.push(plane);

    if (bits === 8) {
      for (let i = 0, dst = lane; i < pixelCount; i++, dst += 4) {
        targetData[dst] = plane[i]!;
      }
    } else {
      const lut = DEQUANT_LUTS[bits]!;
      for (let i = 0, dst = lane; i < pixelCount; i++, dst += 4) {
        targetData[dst] = lut[plane[i]!]!;
      }
    }
  }

  return Object.freeze({
    header,
    layer0: Object.freeze({ width, height, data: l0Data }),
    layer1: l1Data !== undefined ? Object.freeze({ width, height, data: l1Data }) : undefined,
    quantizedPlanes: Object.freeze(quantizedPlanes),
  });
}

/**
 * Pure reference encoder (used by unit tests & tooling verification; production encoding runs offline in Python).
 */
export async function encodeWeatherExchangePackage(options: {
  readonly width: number;
  readonly height: number;
  readonly layer0: Uint8Array;
  readonly layer1?: Uint8Array | undefined;
  readonly quantBits?: readonly number[] | undefined;
  readonly predictor?: WeatherExchangePredictor | undefined;
  readonly deflate?: boolean | undefined;
  readonly deltaBase?: DecodedWeatherExchangePackage | undefined;
}): Promise<Uint8Array<ArrayBuffer>> {
  const { width, height, layer0, layer1 } = options;
  const pixelCount = width * height;
  if (layer0.byteLength !== pixelCount * 4) {
    throw new TypeError(`layer0 length ${layer0.byteLength} does not match ${width}x${height}x4.`);
  }
  if (layer1 !== undefined && layer1.byteLength !== pixelCount * 4) {
    throw new TypeError(`layer1 length ${layer1.byteLength} does not match ${width}x${height}x4.`);
  }
  const hasLayer1 = layer1 !== undefined;
  const channelCount: 4 | 8 = hasLayer1 ? 8 : 4;
  const predictor: WeatherExchangePredictor = options.predictor ?? WEATHER_EXCHANGE_PREDICTOR_AVG;
  const useDeflate = options.deflate ?? true;
  const isDelta = options.deltaBase !== undefined;
  const defaultBits = [6, 6, 6, 5, 6, 6, 6, 6];
  const reqBits = options.quantBits ?? defaultBits;

  const finalBits = new Uint8Array(8);
  const constValues = new Uint8Array(8);
  const encodedPlanes: Uint8Array[] = [];

  for (let c = 0; c < channelCount; c++) {
    const src = c < 4 ? layer0 : layer1!;
    const lane = c & 3;
    const firstVal = src[lane]!;
    let isConstant = true;
    for (let i = 1, p = lane + 4; i < pixelCount; i++, p += 4) {
      if (src[p] !== firstVal) {
        isConstant = false;
        break;
      }
    }
    if (isConstant) {
      finalBits[c] = 0;
      constValues[c] = firstVal;
      continue;
    }
    const bits = reqBits[c] ?? 8;
    if (bits < 1 || bits > 8) {
      throw new TypeError(`Invalid quantBits[${c}]=${bits}.`);
    }
    finalBits[c] = bits;
    const levels = (1 << bits) - 1;
    const qPlane = new Uint8Array(pixelCount);
    if (bits === 8) {
      for (let i = 0, p = lane; i < pixelCount; i++, p += 4) {
        qPlane[i] = src[p]!;
      }
    } else {
      const scale = levels / 255;
      for (let i = 0, p = lane; i < pixelCount; i++, p += 4) {
        qPlane[i] = Math.round(src[p]! * scale);
      }
    }
    if (isDelta && options.deltaBase !== undefined) {
      const baseBits = options.deltaBase.header.quantBits[c]!;
      if (baseBits === bits) {
        const basePlane = options.deltaBase.quantizedPlanes[c]!;
        for (let i = 0; i < pixelCount; i++) {
          qPlane[i] = (qPlane[i]! - basePlane[i]!) & 0xff;
        }
      } else if (baseBits === 0) {
        const baseQ = Math.round((options.deltaBase.header.constValues[c]! * levels) / 255);
        for (let i = 0; i < pixelCount; i++) {
          qPlane[i] = (qPlane[i]! - baseQ) & 0xff;
        }
      } else {
        throw new TypeError(
          `Delta encode channel ${c} quantBits=${bits} mismatches base quantBits=${baseBits}.`
        );
      }
    }
    const filtered = new Uint8Array(pixelCount);
    if (predictor === WEATHER_EXCHANGE_PREDICTOR_NONE) {
      filtered.set(qPlane);
    } else if (predictor === WEATHER_EXCHANGE_PREDICTOR_SUB) {
      for (let y = 0; y < height; y++) {
        const row = y * width;
        filtered[row] = qPlane[row]!;
        for (let x = 1; x < width; x++) {
          filtered[row + x] = (qPlane[row + x]! - qPlane[row + x - 1]!) & 0xff;
        }
      }
    } else if (predictor === WEATHER_EXCHANGE_PREDICTOR_AVG) {
      filtered[0] = qPlane[0]!;
      for (let x = 1; x < width; x++) {
        filtered[x] = (qPlane[x]! - qPlane[x - 1]!) & 0xff;
      }
      for (let y = 1; y < height; y++) {
        const row = y * width;
        const prevRow = row - width;
        filtered[row] = (qPlane[row]! - qPlane[prevRow]!) & 0xff;
        for (let x = 1; x < width; x++) {
          const pred = (qPlane[row + x - 1]! + qPlane[prevRow + x]!) >> 1;
          filtered[row + x] = (qPlane[row + x]! - pred) & 0xff;
        }
      }
    } else {
      filtered[0] = qPlane[0]!;
      for (let x = 1; x < width; x++) {
        filtered[x] = (qPlane[x]! - qPlane[x - 1]!) & 0xff;
      }
      for (let y = 1; y < height; y++) {
        const row = y * width;
        const prevRow = row - width;
        filtered[row] = (qPlane[row]! - qPlane[prevRow]!) & 0xff;
        for (let x = 1; x < width; x++) {
          const pred = paethPredictor(qPlane[row + x - 1]!, qPlane[prevRow + x]!, qPlane[prevRow + x - 1]!);
          filtered[row + x] = (qPlane[row + x]! - pred) & 0xff;
        }
      }
    }
    encodedPlanes.push(filtered);
  }

  const rawConcat = new Uint8Array(new ArrayBuffer(encodedPlanes.length * pixelCount));
  for (let i = 0; i < encodedPlanes.length; i++) {
    rawConcat.set(encodedPlanes[i]!, i * pixelCount);
  }

  let payload: Uint8Array<ArrayBuffer>;
  if (useDeflate && rawConcat.byteLength > 0) {
    const cs = new CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    const wp = writer.write(rawConcat).then(() => writer.close());
    const reader = cs.readable.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      if (value !== undefined && value.byteLength > 0) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
    reader.releaseLock();
    await wp;
    payload = new Uint8Array(new ArrayBuffer(total));
    let off = 0;
    for (const ch of chunks) {
      payload.set(ch, off);
      off += ch.byteLength;
    }
  } else {
    payload = rawConcat;
  }

  const out = new Uint8Array(new ArrayBuffer(WEATHER_EXCHANGE_HEADER_BYTES + payload.byteLength));
  const view = new DataView(out.buffer);
  let flags = 0;
  if (hasLayer1) {
    flags |= WEATHER_EXCHANGE_FLAG_HAS_LAYER1;
  }
  if (isDelta) {
    flags |= WEATHER_EXCHANGE_FLAG_IS_DELTA;
  }
  if (predictor !== WEATHER_EXCHANGE_PREDICTOR_NONE) {
    flags |= WEATHER_EXCHANGE_FLAG_PLANAR_PREDICTOR;
  }
  if (useDeflate && rawConcat.byteLength > 0) {
    flags |= WEATHER_EXCHANGE_FLAG_DEFLATE_RAW;
  }
  view.setUint32(0, WEATHER_EXCHANGE_MAGIC, true);
  view.setUint8(4, WEATHER_EXCHANGE_VERSION);
  view.setUint8(5, flags);
  view.setUint8(6, predictor);
  view.setUint8(7, channelCount);
  view.setUint32(8, width, true);
  view.setUint32(12, height, true);
  out.set(finalBits, 16);
  out.set(constValues, 24);
  view.setUint32(32, payload.byteLength, true);
  view.setUint32(36, 0, true);
  out.set(payload, WEATHER_EXCHANGE_HEADER_BYTES);
  return out;
}
